import test from 'node:test';
import assert from 'node:assert/strict';
import { runCli } from '../src/cli.mjs';
import { createMcpToolHandlers } from '../src/mcp-tools.mjs';
import { buildMcpServer } from '../src/mcp-server.mjs';
import { sendNotification } from '../src/ntfy.mjs';

const config = {
  version: 1, server: 'https://ntfy.sh',
  topic: 'nofax_abcdefghijklmnopqrstuvwxyzABCDEF', timeoutSeconds: 300
};

function capture() {
  let text = '';
  return { write: (chunk) => { text += String(chunk); }, read: () => text };
}

function fixture() {
  const payloads = [];
  let configReads = 0;
  const stdout = capture();
  const stderr = capture();
  const deps = {
    stdout, stderr,
    loadConfigImpl: async () => { configReads += 1; return config; },
    sendNotificationImpl: (input) => sendNotification({
      ...input, authToken: 'synthetic_test_token',
      fetchImpl: async (_url, init) => {
        payloads.push(JSON.parse(init.body));
        return new Response('{"id":"synthetic"}', { status: 200 });
      }
    })
  };
  return { payloads, deps, stdout, stderr, configReads: () => configReads };
}

test('CLI forwards explicit one-way urgency to the ntfy payload and preserves the default', async () => {
  for (const [flags, expected] of [[[], 4], [['--priority', '1'], 1], [['--priority', '3'], 3], [['--priority', '5'], 5]]) {
    const f = fixture();
    assert.equal(await runCli(['notify', ...flags, 'Build update'], f.deps), 0);
    assert.equal(f.payloads.length, 1);
    assert.equal(f.payloads[0].priority, expected);
    assert.equal(f.payloads[0].actions, undefined);
    assert.equal(f.stdout.read(), 'Notification sent.\n');
    assert.equal(f.stderr.read(), '');
  }
});

test('CLI rejects invalid or duplicate notification priority before reading config or publishing', async () => {
  for (const flags of [
    ['--priority', '0'], ['--priority', '6'], ['--priority', '1.5'],
    ['--priority', 'NaN'], ['--priority', '02'], ['--priority', '2e0'],
    ['--priority', '2', '--priority', '3']
  ]) {
    const f = fixture();
    assert.equal(await runCli(['notify', ...flags, 'Build update'], f.deps), 1);
    assert.match(f.stderr.read(), /NOFAX_(NOTIFICATION_PRIORITY_INVALID|DUPLICATE_FLAG:--priority)/);
    assert.equal(f.configReads(), 0);
    assert.deepEqual(f.payloads, []);
  }
  const f = fixture();
  assert.equal(await runCli(['approve', '--priority', '1', 'Deploy?'], f.deps), 1);
  assert.equal(f.configReads(), 0);
});

test('local MCP one-way notification priority is forwarded and never creates approval actions', async () => {
  const f = fixture();
  const handlers = createMcpToolHandlers(f.deps);
  for (const [input, expected] of [[{}, 4], [{ priority: 2 }, 2], [{ priority: 5 }, 5]]) {
    assert.deepEqual(await handlers.notify({ message: 'Build update', ...input }), { status: 'sent' });
    assert.equal(f.payloads.at(-1).priority, expected);
    assert.equal(f.payloads.at(-1).actions, undefined);
  }
  const before = f.configReads();
  for (const priority of [0, 6, 1.5, '2', null, NaN, Infinity]) {
    await assert.rejects(() => handlers.notify({ message: 'Build update', priority }), /NOFAX_NOTIFICATION_PRIORITY_INVALID/);
  }
  assert.equal(f.configReads(), before);
  assert.equal(f.payloads.length, 3);
});

test('local MCP advertises an optional bounded integer priority only on notify', async () => {
  const server = buildMcpServer();
  try {
    const schema = server._registeredTools.nofax_notify.inputSchema;
    for (const priority of [undefined, 1, 2, 3, 4, 5]) {
      assert.equal(schema.safeParse({ message: 'Build update', priority }).success, true);
    }
    for (const priority of [0, 6, 2.5, '2', null]) {
      assert.equal(schema.safeParse({ message: 'Build update', priority }).success, false);
    }
    for (const name of ['nofax_request_approval', 'nofax_request_choice', 'nofax_request_refinement']) {
      assert.equal(Object.hasOwn(server._registeredTools[name].inputSchema.shape, 'priority'), false);
    }
  } finally {
    await server.close();
  }
});

test('direct transport rejects invalid priority before contacting ntfy', async () => {
  let calls = 0;
  for (const priority of [0, 6, 2.5, '2', null, NaN, Infinity]) {
    await assert.rejects(() => sendNotification({
      config, title: 'Build', message: 'Update', priority, authToken: 'synthetic_test_token',
      fetchImpl: async () => { calls += 1; return new Response('{}'); }
    }), /NOFAX_NOTIFICATION_PRIORITY_INVALID/);
  }
  assert.equal(calls, 0);
});
