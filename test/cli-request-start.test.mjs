import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runCli } from '../src/cli.mjs';
import { initConfig } from '../src/config.mjs';
import { createMcpToolHandlers } from '../src/mcp-tools.mjs';
import { createRemoteRequest } from '../src/ntfy.mjs';
import { listPendingRequests, loadRequest } from '../src/requests.mjs';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/nofax.mjs', import.meta.url));

const config = {
  server: 'https://ntfy.example.com',
  topic: 'nofax_abcdefghijklmnopqrstuvwxyz123456',
  timeoutSeconds: 30
};

async function invoke(args, overrides = {}) {
  let stdout = '';
  let stderr = '';
  const code = await runCli(args, {
    stdout: { write: value => { stdout += value; } },
    stderr: { write: value => { stderr += value; } },
    ...overrides
  });
  return { code, stdout, stderr };
}

function startHandler(handler) {
  return (kind, input) => ({
    approval: handler.requestApproval,
    choice: handler.requestChoice,
    refinement: handler.requestRefinement
  })[kind](input);
}

for (const [kind, flags, expectedAllowed, response, exit] of [
  ['approval', [], ['allow', 'deny'], { decision: 'deny' }, 2],
  ['choice', ['--option', 'allow', '--option', 'Skip'], ['allow', 'Skip'], { decision: 'allow' }, 4],
  ['refinement', [], ['refine'], { decision: 'refine', text: 'Change the draft' }, 4]
]) {
  test(`request-start persists ${kind} before publication and resumes the exact request`, async t => {
    const home = await mkdtemp(join(tmpdir(), 'nofax-cli-start-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    let posts = 0;
    let requestId;
    const handler = createMcpToolHandlers({
      home,
      loadConfigImpl: async () => config,
      createRemoteRequestImpl: input => createRemoteRequest({
        ...input,
        fetchImpl: async (_url, init) => {
          posts += 1;
          const payload = JSON.parse(init.body);
          assert.equal(payload.title, 'Review');
          assert.equal(payload.message, 'Review the draft');
          assert.equal(payload.priority, 5);
          const actions = payload.actions;
          assert.equal(actions.length, expectedAllowed.length);
          const records = await listPendingRequests({ home });
          assert.equal(records.length, 1);
          requestId = records[0].requestId;
          assert.equal(records[0].kind, kind);
          assert.equal(records[0].status, 'pending');
          // Refinement is a shortcut view action, not an HTTP action.
          if (kind !== 'refinement') {
            assert.deepEqual(actions.map(action => JSON.parse(action.body).decision), expectedAllowed);
            assert.equal(JSON.parse(actions[0].body).requestId, requestId);
          }
          return { ok: true, status: 200 };
        }
      }),
      pollRemoteResponseImpl: async input => {
        assert.equal(input.requestId, requestId);
        return response;
      },
      sendResponseConfirmationImpl: async () => true
    });
    const output = await invoke(['request-start', kind, '--title', 'Review', '--priority', '5', ...flags, 'Review the draft'], {
      requestStartImpl: startHandler(handler)
    });
    assert.equal(output.code, 3, output.stderr);
    assert.equal(output.stderr, '');
    const pending = JSON.parse(output.stdout);
    assert.deepEqual(pending, {
      status: 'pending', requestId, kind, mustWait: true,
      instruction: `Do not infer approval or resend the request. Run nofax request-wait ${requestId} --expect-kind ${kind} until a terminal response is recorded.`
    });
    assert.equal(posts, 1);
    const durable = await loadRequest({ home, requestId });
    assert.equal(durable.kind, kind);
    assert.deepEqual(durable.allowed, expectedAllowed);
    const wait = await invoke(['request-wait', requestId, '--expect-kind', kind, '--wait-seconds', '1'], {
      waitForResponseImpl: input => handler.waitForResponse(input, { includeKind: true })
    });
    assert.equal(wait.code, exit, wait.stderr);
    assert.equal(JSON.parse(wait.stdout).decision, response.decision);
    assert.equal(JSON.parse(wait.stdout).requestId, requestId);
    assert.equal(posts, 1);
  });
}

test('ambiguous delivery preserves the exact durable handle and does not approve', async t => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-cli-start-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const handler = createMcpToolHandlers({
    home,
    loadConfigImpl: async () => config,
    createRemoteRequestImpl: async ({ beforePublish }) => {
      await beforePublish({
        requestId: 'nfx_abcdefghijklmnopqrstuv01',
        responseTopic: 'nofax_r_abcdefghijklmnopqrstuvwxyz123456',
        allowed: ['allow', 'deny']
      });
      throw Object.assign(new Error('uncertain'), { deliveryState: 'ambiguous' });
    }
  });
  const result = await invoke(['request-start', 'approval', 'Review'], {
    requestStartImpl: startHandler(handler)
  });
  assert.equal(result.code, 3, result.stderr);
  const pending = JSON.parse(result.stdout);
  assert.equal(pending.deliveryStatus, 'uncertain');
  assert.match(pending.instruction, /delivery is uncertain/i);
  assert.match(pending.instruction, /Do not infer approval or resend/);
  assert.ok(pending.instruction.includes(`nofax request-wait ${pending.requestId} --expect-kind approval`));
  assert.equal(pending.decision, undefined);
  assert.equal((await loadRequest({ home, requestId: pending.requestId })).status, 'pending');
  assert.ok(!result.stdout.includes(config.topic));
});

test('invalid request-start arguments never reach publication', async () => {
  for (const args of [
    [], ['other', 'Review'], ['approval'], ['approval', '   '],
    ['approval', '--option', 'allow', 'Review'],
    ['approval', '--labeled-option', 'allow', 'Allow', 'Review'],
    ['approval', '--allow-refine', '--allow-refine', 'Review'],
    ['choice', 'Review'], ['choice', '--option', 'timeout', 'Review'],
    ['choice', '--option', 'A', '--option', ' A ', 'Review'],
    ['choice', '--option', 'A', '--allow-refine', 'Review'],
    ['choice', '--labeled-option', 'A', 'Same', '--option', 'Same', 'Review'],
    ['choice', '--labeled-option', 'timeout', 'Try again', 'Review'],
    ['refinement', '--option', 'A', 'Review'],
    ['refinement', '--allow-refine', 'Review']
  ]) {
    let calls = 0;
    const result = await invoke(['request-start', ...args], {
      requestStartImpl: async () => { calls += 1; }
    });
    assert.equal(result.code, 1, JSON.stringify(args));
    assert.equal(result.stdout, '');
    assert.equal(calls, 0, JSON.stringify(args));
  }
});

test('request-start fails closed on transport error or unexpected terminal result', async () => {
  for (const impl of [
    async () => { throw new Error('transport failed'); },
    async () => ({ status: 'resolved', decision: 'allow' }),
    async () => ({ status: 'pending', requestId: '../unsafe', mustWait: true })
  ]) {
    const result = await invoke(['request-start', 'approval', 'Review'], { requestStartImpl: impl });
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
  }
});

async function assertCliProcessRequest(t, { kind = 'approval', flags, response, exit, expectedAllowed, expectedLabels }) {
  const home = await mkdtemp(join(tmpdir(), 'nofax-cli-start-process-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  let requestId;
  let publications = 0;
  let polls = 0;
  let pendingBeforePublish;
  let receivedMessage;
  let receivedActions;
  const server = createServer(async (req, res) => {
    try {
      if (req.method === 'POST') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (payload.actions) {
          publications += 1;
          receivedMessage = payload.message;
          receivedActions = payload.actions;
          requestId = JSON.parse(payload.actions[0].body).requestId;
          pendingBeforePublish = (await loadRequest({ home, requestId })).status;
        }
        res.writeHead(200).end('{}');
      } else {
        polls += 1;
        res.writeHead(200).end(JSON.stringify({ event: 'message',
          message: JSON.stringify({ v: 1, requestId, ...response }) }) + '\n');
      }
    } catch {
      res.writeHead(500).end();
    }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  await initConfig({ home, server: `http://127.0.0.1:${server.address().port}`, topic: config.topic });
  const env = { ...process.env, NOFAX_HOME: home };
  delete env.NOFAX_NTFY_TOKEN;
  const call = async (args, input) => {
    try {
      const processResult = exec(process.execPath, [cli, ...args], { env, timeout: 10000 });
      if (input !== undefined) processResult.child.stdin.end(input);
      return { code: 0, ...await processResult };
    } catch (error) {
      return { code: error.code, stdout: error.stdout, stderr: error.stderr };
    }
  };
  const message = 'Review the draft\nBuild succeeded';
  const started = await call(['request-start', kind, ...flags, '--stdin'], message);
  assert.equal(started.code, 3, started.stderr);
  assert.equal(JSON.parse(started.stdout).requestId, requestId);
  assert.equal(pendingBeforePublish, 'pending');
  assert.equal(receivedMessage, message);
  const durable = await loadRequest({ home, requestId });
  assert.equal(durable.kind, kind);
  assert.deepEqual(durable.allowed, expectedAllowed);
  assert.deepEqual(receivedActions.map(action => action.label),
    expectedLabels ?? expectedAllowed.map(value => ({ allow: 'Allow', deny: 'Deny', refine: 'Refine' })[value]));
  if (expectedAllowed.includes('refine')) {
    const shortcut = receivedActions.find(action => action.label === 'Refine');
    assert.equal(shortcut.action, 'view');
    const callback = new URL(shortcut.url);
    assert.equal(callback.protocol, 'shortcuts:');
    assert.equal(JSON.parse(callback.searchParams.get('text')).requestId, requestId);
  }
  assert.ok(!started.stdout.includes(durable.responseTopic));
  const recovered = await call(['request-wait', requestId, '--wait-seconds', '2']);
  assert.equal(recovered.code, exit, recovered.stderr);
  assert.equal(JSON.parse(recovered.stdout).decision, response.decision);
  assert.equal(JSON.parse(recovered.stdout).text, response.text);
  if (response.decision === 'refine') {
    assert.match(JSON.parse(recovered.stdout).instruction, /new approval request/);
  }
  assert.ok(!recovered.stdout.includes(durable.responseTopic));
  const reopened = await call(['request-wait', requestId]);
  assert.equal(reopened.code, exit, reopened.stderr);
  assert.equal(JSON.parse(reopened.stdout).decision, response.decision);
  assert.equal(JSON.parse(reopened.stdout).text, response.text);
  assert.equal(publications, 1);
  assert.equal(polls, 1);
  assert.equal((await loadRequest({ home, requestId })).decision, response.decision);
}

test('real CLI processes start a piped request and recover it against an isolated loopback transport', async t => {
  await assertCliProcessRequest(t, {
    flags: [], response: { decision: 'deny' }, exit: 2, expectedAllowed: ['allow', 'deny']
  });
});

test('real CLI processes opt into approval refinement and recover without granting approval', async t => {
  await assertCliProcessRequest(t, {
    flags: ['--allow-refine'], response: { decision: 'refine', text: 'Change the draft' },
    exit: 4, expectedAllowed: ['allow', 'refine', 'deny']
  });
});

test('real CLI processes recover labeled durable choices without granting approval', async t => {
  await assertCliProcessRequest(t, {
    kind: 'choice',
    flags: ['--labeled-option', 'allow', 'Continue draft', '--option', 'Skip'],
    response: { decision: 'allow' }, exit: 4,
    expectedAllowed: ['allow', 'Skip'], expectedLabels: ['Continue draft', 'Skip']
  });
});
