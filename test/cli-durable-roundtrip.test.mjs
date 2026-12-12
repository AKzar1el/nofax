import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from '../src/cli.mjs';
import { createMcpToolHandlers } from '../src/mcp-tools.mjs';
import { createRemoteRequest } from '../src/ntfy.mjs';
import { listPendingRequests, loadRequest } from '../src/requests.mjs';

const config = {
  server: 'https://ntfy.example.com',
  topic: 'nofax_abcdefghijklmnopqrstuvwxyz123456',
  timeoutSeconds: 30
};
const requestId = 'nfx_abcdefghijklmnopqrstuv01';

async function invoke(args, overrides = {}) {
  let stdout = '';
  let stderr = '';
  const code = await runCli(args, {
    stdout: { write: value => { stdout += value; } },
    stderr: { write: value => { stderr += value; } },
    loadConfigImpl: async () => config,
    ...overrides
  });
  return { code, stdout, stderr };
}

test('durable diagnostic persists a choice before publication and recovers it via a fresh handler', async t => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-durable-test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  let id;
  let posts = 0;
  let polls = 0;
  const start = createMcpToolHandlers({
    home,
    loadConfigImpl: async () => config,
    createRemoteRequestImpl: input => createRemoteRequest({
      ...input,
      fetchImpl: async (_url, init) => {
        posts += 1;
        const payload = JSON.parse(init.body);
        const records = await listPendingRequests({ home });
        assert.equal(records.length, 1);
        id = records[0].requestId;
        assert.equal(records[0].kind, 'choice');
        assert.match(payload.message, /no action is authorized/i);
        assert.deepEqual(payload.actions.map(action => [action.label, JSON.parse(action.body).decision]),
          [['Confirm test', 'confirm-test']]);
        assert.equal(JSON.parse(payload.actions[0].body).requestId, id);
        return { ok: true, status: 200 };
      }
    })
  });
  const wait = createMcpToolHandlers({
    home,
    pollRemoteResponseImpl: async input => {
      polls += 1;
      assert.equal(input.requestId, id);
      assert.deepEqual(input.allowed, ['confirm-test']);
      return { decision: 'confirm-test' };
    },
    sendResponseConfirmationImpl: async () => true
  });
  const output = await invoke(['test', '--durable-round-trip'], {
    requestStartImpl: (kind, input) => {
      assert.equal(kind, 'choice');
      return start.requestChoice(input);
    },
    waitForResponseImpl: input => {
      assert.equal(input.waitSeconds, 30);
      return wait.waitForResponse(input, { includeKind: true });
    },
    requestApprovalImpl: () => assert.fail('Must not request approval')
  });
  assert.equal(output.code, 0, output.stderr);
  assert.deepEqual(JSON.parse(output.stdout), {
    durableRoundTrip: 'verified', requestId: id, authorization: 'none'
  });
  assert.ok(output.stderr.includes(id));
  assert.equal((await loadRequest({ home, requestId: id })).decision, 'confirm-test');
  assert.equal(posts, 1);
  assert.equal(polls, 1);
  assert.ok(!(output.stdout + output.stderr).includes(config.topic));
});

test('durable diagnostic preserves pending and uncertain delivery without resending', async () => {
  let starts = 0;
  const output = await invoke(['test', '--durable-round-trip'], {
    loadConfigImpl: async () => ({ ...config, timeoutSeconds: 600 }),
    requestStartImpl: async () => {
      starts += 1;
      return { requestId, status: 'pending', mustWait: true, deliveryStatus: 'uncertain' };
    },
    waitForResponseImpl: async input => {
      assert.deepEqual(input, { requestId, waitSeconds: 240 });
      return { requestId, status: 'pending', kind: 'choice', mustWait: true };
    }
  });
  assert.equal(output.code, 3, output.stderr);
  assert.equal(starts, 1);
  assert.deepEqual(JSON.parse(output.stdout), {
    durableRoundTrip: 'pending', requestId, authorization: 'none'
  });
  assert.match(output.stderr, /delivery is uncertain/i);
  assert.ok(output.stderr.includes('nofax request-wait ' + requestId));
});

test('durable diagnostic rejects mismatched results and retains its recovery handle after errors', async () => {
  for (const result of [
    { requestId, status: 'resolved', kind: 'approval', decision: 'allow' },
    { requestId, status: 'resolved', kind: 'choice', decision: 'allow' },
    { requestId: 'nfx_abcdefghijklmnopqrstuv02', status: 'resolved', kind: 'choice', decision: 'confirm-test' },
    { requestId, status: 'pending', kind: 'choice', mustWait: false },
    new Error('NOFAX_TRANSPORT_FAILED')
  ]) {
    const output = await invoke(['test', '--durable-round-trip'], {
      requestStartImpl: async () => ({ requestId, status: 'pending', mustWait: true }),
      waitForResponseImpl: async () => {
        if (result instanceof Error) throw result;
        return result;
      }
    });
    assert.equal(output.code, 1);
    assert.equal(output.stdout, '');
    assert.ok(output.stderr.includes('nofax request-wait ' + requestId));
  }
});

test('durable diagnostic rejects conflicting flags before configuration or transport effects', async () => {
  for (const flags of [
    ['--durable-round-trip', '--round-trip'],
    ['--durable-round-trip', '--refinement-round-trip'],
    ['--durable-round-trip', '--durable-round-trip'],
    ['--durable-round-trip', 'extra']
  ]) {
    let effects = 0;
    const unexpected = () => { effects += 1; throw new Error('Unexpected effect'); };
    const output = await invoke(['test', ...flags], {
      loadConfigImpl: unexpected, requestStartImpl: unexpected, waitForResponseImpl: unexpected
    });
    assert.equal(output.code, 1);
    assert.equal(effects, 0);
  }
  const help = await invoke(['--help']);
  assert.match(help.stdout, /nofax test --durable-round-trip/);
});
