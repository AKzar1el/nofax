import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runCli } from '../src/cli.mjs';
import { createMcpToolHandlers } from '../src/mcp-tools.mjs';
import { loadRequest, savePendingRequest, resolveRequest } from '../src/requests.mjs';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/nofax.mjs', import.meta.url));
const requestId = 'nfx_abcdefghijklmnopqrstuv01';
const responseTopic = 'nofax_r_abcdefghijklmnopqrstuvwxyz123456';
const topic = 'nofax_abcdefghijklmnopqrstuvwxyz123456';
const server = 'https://ntfy.example.com';
const recoveryInstructions = {
  'approval:allow': 'Human approved this request. The caller may continue only within its existing authority.',
  'approval:deny': 'Human denied this request. Do not perform the guarded action.',
  choice: 'Human choice received. Apply only that explicit choice within the caller\'s existing authority.',
  refine: 'Apply the human refinement. If the resulting action still requires approval, create a new approval request and wait for that new terminal response before acting.'
};

async function fixture(t, kind = 'approval', allowed = ['allow', 'deny']) {
  const home = await mkdtemp(join(tmpdir(), 'nofax-cli-wait-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await savePendingRequest({ home, request: {
    version: 1, requestId, kind, allowed, responseTopic, server, topic,
    status: 'pending', createdAt: '2026-09-09T18:00:00.000Z'
  } });
  return home;
}

async function invoke(home, ...args) {
  try {
    const { stdout, stderr } = await exec(process.execPath, [cli, ...args], {
      env: { ...process.env, NOFAX_HOME: home }
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

async function runWithHandler(home, handler, args = [requestId, '--wait-seconds', '1']) {
  let stdout = '';
  let stderr = '';
  const code = await runCli(['request-wait', ...args], {
    env: { NOFAX_HOME: home },
    stdout: { write: value => { stdout += value; } },
    stderr: { write: value => { stderr += value; } },
    waitForResponseImpl: (input, options) => handler.waitForResponse(input, { includeKind: true, ...options })
  });
  return { code, stdout, stderr };
}

for (const [kind, allowed, response, exit] of [
  ['approval', ['allow', 'deny'], { decision: 'allow' }, 0],
  ['approval', ['allow', 'deny'], { decision: 'deny' }, 2],
  ['choice', ['allow'], { decision: 'allow' }, 4],
  ['choice', ['deny'], { decision: 'deny' }, 4],
  ['refinement', ['refine'], { decision: 'refine', text: 'Change the draft' }, 4],
  ['approval', ['allow', 'deny', 'refine'], { decision: 'refine', text: 'Use another option' }, 4]
]) {
  test(`request-wait recovers ${kind}:${response.decision} with exit ${exit}`, async (t) => {
    const home = await fixture(t, kind, allowed);
    await resolveRequest({ home, requestId, response, resolvedAt: '2026-09-09T18:01:00.000Z' });
    const output = await invoke(home, 'request-wait', requestId);
    assert.equal(output.code, exit, output.stderr);
    assert.equal(output.stderr, '');
    const result = JSON.parse(output.stdout);
    const instructionKey = kind === 'choice' ? 'choice'
      : response.decision === 'refine' ? 'refine' : `${kind}:${response.decision}`;
    // Compare the entire public payload so no transport authority can leak in extra fields or prose.
    assert.deepEqual(result, {
      requestId, kind, status: 'resolved', decision: response.decision,
      ...(response.text === undefined ? {} : { text: response.text }),
      instruction: `${recoveryInstructions[instructionKey]} Match this ID to the original request; never reuse a decision for a different action.`
    });
    const localOnly = await invoke(home, 'request-wait', requestId, '--local-only');
    assert.deepEqual(localOnly, output);
    assert.deepEqual(await invoke(home, 'request-wait', requestId, '--local-only', '--expect-kind', kind), output);
    const mismatch = await invoke(home, 'request-wait', requestId, '--local-only', '--expect-kind', kind === 'approval' ? 'choice' : 'approval');
    assert.equal(mismatch.code, 1);
    assert.equal(mismatch.stdout, '');
    assert.match(mismatch.stderr, /NOFAX_REQUEST_KIND_MISMATCH/);
  });
}

test('request-wait persists a new response through the existing durable claim, without resending the request', async (t) => {
  const home = await fixture(t);
  let polls = 0;
  let confirmations = 0;
  const handler = createMcpToolHandlers({
    home,
    createRemoteRequestImpl: async () => assert.fail('Unexpected new request'),
    pollRemoteResponseImpl: async (input) => {
      polls += 1;
      assert.equal(input.requestId, requestId);
      assert.equal(input.responseTopic, responseTopic);
      return { decision: 'deny' };
    },
    sendResponseConfirmationImpl: async () => { confirmations += 1; return false; }
  });
  const result = await runWithHandler(home, handler);
  assert.equal(result.code, 2, result.stderr);
  assert.equal(JSON.parse(result.stdout).confirmationStatus, 'failed');
  assert.equal((await loadRequest({ home, requestId })).decision, 'deny');
  assert.equal(polls, 1);
  assert.equal(confirmations, 1);
  const reopened = await runWithHandler(home, handler);
  assert.equal(reopened.code, 2);
  assert.equal(polls, 1);
  assert.equal(confirmations, 1);
});

test('request-wait returns pending with the exact recovery command and no approval or duplicate publication', async (t) => {
  const home = await fixture(t);
  let elapsed = 0;
  const handler = createMcpToolHandlers({
    home, elapsedNowImpl: () => elapsed,
    sleepImpl: async (ms) => { elapsed += ms; },
    pollRemoteResponseImpl: async () => null,
    createRemoteRequestImpl: async () => assert.fail('Unexpected new request'),
    sendResponseConfirmationImpl: async () => assert.fail('Unexpected confirmation')
  });
  const output = await runWithHandler(home, handler);
  assert.equal(output.code, 3, output.stderr);
  const result = JSON.parse(output.stdout);
  assert.equal(result.status, 'pending');
  assert.equal(result.kind, 'approval');
  assert.equal(result.mustWait, true);
  assert.equal(result.requestId, requestId);
  assert.equal(result.decision, undefined);
  assert.ok(result.instruction.includes(`nofax request-wait ${requestId} --wait-seconds 1`));
  assert.equal((await loadRequest({ home, requestId })).status, 'pending');
});

test('request-wait rejects invalid bounds and fails closed on transport error', async (t) => {
  const home = await fixture(t);
  const handler = createMcpToolHandlers({
    home,
    pollRemoteResponseImpl: async () => { throw new Error('simulated transport failure'); }
  });
  const output = await runWithHandler(home, handler);
  assert.equal(output.code, 1);
  assert.equal(output.stdout, '');
  assert.match(output.stderr, /simulated transport failure/);
  assert.equal((await loadRequest({ home, requestId })).status, 'pending');
  for (const args of [[requestId, '--wait-seconds', '0'], [requestId, '--wait-seconds', '241'], [requestId, '--wait-seconds', '1.5'], [], [requestId, 'extra']]) {
    let touched = false;
    const invalid = await runWithHandler(home, {
      waitForResponse: async () => { touched = true; throw new Error('Unexpected wait'); }
    }, args);
    assert.equal(invalid.code, 1);
    assert.equal(invalid.stdout, '');
    assert.equal(touched, false);
  }
  for (const [id, error] of [['../bad', /NOFAX_REQUEST_ID_INVALID/], ['nfx_abcdefghijklmnopqrstuv02', /NOFAX_REQUEST_NOT_FOUND/]]) {
    const invalid = await invoke(home, 'request-wait', id, '--wait-seconds', '1');
    assert.equal(invalid.code, 1);
    assert.equal(invalid.stdout, '');
    assert.match(invalid.stderr, error);
  }
  assert.match((await invoke(home, '--help')).stdout, /request-wait REQUEST_ID/);
});

test('request-wait --local-only reads pending state without any transport or mutation', async (t) => {
  const home = await fixture(t);
  const before = await loadRequest({ home, requestId });
  const unexpected = async () => assert.fail('Unexpected transport, configuration load, or mutation');
  const handler = createMcpToolHandlers({
    home,
    loadConfigImpl: unexpected,
    pollRemoteResponseImpl: unexpected,
    createRemoteRequestImpl: unexpected,
    sendResponseConfirmationImpl: unexpected,
    resolveRequestWithClaimImpl: unexpected,
    sleepImpl: unexpected
  });
  const output = await runWithHandler(home, handler, [requestId, '--local-only']);
  assert.equal(output.code, 3, output.stderr);
  const result = JSON.parse(output.stdout);
  assert.equal(result.status, 'pending');
  assert.equal(result.kind, 'approval');
  assert.equal(result.requestId, requestId);
  assert.equal(result.mustWait, true);
  assert.equal(result.decision, undefined);
  assert.match(result.instruction, /No terminal response is recorded locally/);
  assert.ok(result.instruction.includes(`nofax request-wait ${requestId}`));
  assert.deepEqual(await loadRequest({ home, requestId }), before);
  // Exercise the real CLI entrypoint, not only the injected handler.
  assert.deepEqual(await invoke(home, 'request-wait', requestId, '--local-only'), output);
});

test('request-wait --local-only rejects conflicting flags and unknown requests', async (t) => {
  const home = await fixture(t);
  for (const flags of [['--local-only', '--wait-seconds', '1'], ['--local-only', '--local-only']]) {
    const output = await runWithHandler(home, {
      waitForResponse: async () => assert.fail('Unexpected wait')
    }, [requestId, ...flags]);
    assert.equal(output.code, 1);
    assert.equal(output.stdout, '');
    assert.match(output.stderr, /NOFAX_REQUEST_WAIT_MODE_CONFLICT|NOFAX_DUPLICATE_FLAG:--local-only/);
  }
  const missing = await invoke(home, 'request-wait', 'nfx_abcdefghijklmnopqrstuv02', '--local-only');
  assert.equal(missing.code, 1);
  assert.equal(missing.stdout, '');
  assert.match(missing.stderr, /NOFAX_REQUEST_NOT_FOUND/);
});

test('request-wait kind guard rejects before polling and survives pending retries', async (t) => {
  const home = await fixture(t, 'choice', ['allow']);
  const before = await loadRequest({ home, requestId });
  let polls = 0;
  let elapsed = 0;
  const unexpected = async () => assert.fail('Unexpected configuration, publication or write');
  const handler = createMcpToolHandlers({
    home,
    loadConfigImpl: unexpected,
    createRemoteRequestImpl: unexpected,
    resolveRequestWithClaimImpl: unexpected,
    sendResponseConfirmationImpl: unexpected,
    pollRemoteResponseImpl: async () => { polls++; return null; },
    elapsedNowImpl: () => elapsed,
    sleepImpl: async ms => { elapsed += ms; }
  });
  for (const flags of [['--wait-seconds', '1'], ['--local-only']]) {
    const mismatch = await runWithHandler(home, handler, [requestId, '--expect-kind', 'approval', ...flags]);
    assert.equal(mismatch.code, 1);
    assert.equal(mismatch.stdout, '');
    assert.match(mismatch.stderr, /NOFAX_REQUEST_KIND_MISMATCH/);
  }
  assert.equal(polls, 0);
  for (const flags of [['--expect-kind', 'invalid'], ['--expect-kind', 'choice', '--expect-kind', 'choice'], ['--expect-kind']]) {
    const invalid = await runWithHandler(home, { waitForResponse: unexpected }, [requestId, ...flags]);
    assert.equal(invalid.code, 1);
    assert.equal(invalid.stdout, '');
    assert.match(invalid.stderr, /NOFAX_REQUEST_KIND_INVALID|NOFAX_DUPLICATE_FLAG:--expect-kind|NOFAX_FLAG_VALUE:--expect-kind/);
  }
  const local = await runWithHandler(home, handler, [requestId, '--expect-kind', 'choice', '--local-only']);
  assert.equal(local.code, 3);
  assert.match(JSON.parse(local.stdout).instruction, /--expect-kind choice --local-only/);
  assert.equal(polls, 0);
  const pending = await runWithHandler(home, handler, [requestId, '--expect-kind', 'choice', '--wait-seconds', '1']);
  assert.equal(pending.code, 3);
  assert.match(JSON.parse(pending.stdout).instruction, /--expect-kind choice --wait-seconds 1/);
  assert.equal(polls, 1);
  assert.deepEqual(await loadRequest({ home, requestId }), before);
});
