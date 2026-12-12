import test from 'node:test';
import assert from 'node:assert/strict';
import { runCli } from '../src/cli.mjs';
import { requestApproval } from '../src/ntfy.mjs';

const config = {
  version: 1,
  server: 'https://ntfy.sh',
  topic: 'nofax_abcdefghijklmnopqrstuvwxyzABCDEF',
  timeoutSeconds: 30,
  refineShortcutName: 'Custom Nofax Refine'
};

function capture() {
  let text = '';
  return { write: chunk => { text += String(chunk); }, read: () => text };
}

test('blocking approval offers refinement only by explicit opt-in and returns feedback without approval', async () => {
  const stdout = capture();
  const stderr = capture();
  const published = [];
  let callback;
  const fetchImpl = async (url, init = {}) => {
    if (init.method === 'POST') {
      const payload = JSON.parse(init.body);
      published.push(payload);
      if (payload.actions) {
        assert.deepEqual(payload.actions.map(({ action, label }) => ({ action, label })), [
          { action: 'http', label: 'Allow' },
          { action: 'view', label: 'Refine' },
          { action: 'http', label: 'Deny' }
        ]);
        const shortcut = new URL(payload.actions[1].url);
        assert.equal(shortcut.searchParams.get('name'), config.refineShortcutName);
        callback = JSON.parse(shortcut.searchParams.get('text'));
        for (const action of [payload.actions[0], payload.actions[2]]) {
          assert.equal(JSON.parse(action.body).requestId, callback.requestId);
          assert.equal(action.url, callback.callbackUrl);
        }
      }
      return { ok: true, status: 200 };
    }
    assert.equal(new URL(url).pathname, new URL(callback.callbackUrl).pathname + '/json');
    return { ok: true, status: 200, text: async () => [
      { v: 1, requestId: 'nfx_abcdefghijklmnopqrstuvwx', decision: 'allow' },
      { v: 1, requestId: callback.requestId, decision: 'refine', text: ' ' },
      { v: 1, requestId: callback.requestId, decision: 'refine', text: 'Use the smaller rollout.' }
    ].map(message => JSON.stringify({ event: 'message', message: JSON.stringify(message) })).join('\n') + '\n' };
  };
  const code = await runCli(['approve', '--allow-refine', '--title', 'Review', 'Review the rollout'], {
    stdout, stderr,
    loadConfigImpl: async () => config,
    requestApprovalImpl: args => requestApproval({ ...args, fetchImpl, timeoutMs: 1000 })
  });
  assert.equal(code, 4, stderr.read());
  assert.deepEqual(JSON.parse(stdout.read()), { decision: 'refine', text: 'Use the smaller rollout.' });
  assert.equal(stderr.read(), '');
  assert.equal(published.length, 2);
  assert.match(published[1].title, /^Refinement received/);
  assert.doesNotMatch(stdout.read(), /nfx_|nofax_r_/);
});

test('default blocking approval remains binary and ignores unsolicited refinement', async () => {
  const stdout = capture();
  const stderr = capture();
  let requestId;
  const fetchImpl = async (_url, init = {}) => {
    if (init.method === 'POST') {
      const payload = JSON.parse(init.body);
      if (payload.actions) {
        assert.deepEqual(payload.actions.map(({ label }) => label), ['Allow', 'Deny']);
        requestId = JSON.parse(payload.actions[0].body).requestId;
      }
      return { ok: true, status: 200 };
    }
    return { ok: true, status: 200, text: async () => [
      { v: 1, requestId, decision: 'refine', text: 'Unsolicited feedback' },
      { v: 1, requestId, decision: 'deny' }
    ].map(message => JSON.stringify({ event: 'message', message: JSON.stringify(message) })).join('\n') + '\n' };
  };
  const code = await runCli(['approve', 'Review'], {
    stdout, stderr,
    loadConfigImpl: async () => config,
    requestApprovalImpl: args => requestApproval({ ...args, fetchImpl, timeoutMs: 1000 })
  });
  assert.equal(code, 2, stderr.read());
  assert.deepEqual(JSON.parse(stdout.read()), { decision: 'deny' });
});

test('opt-in preserves existing decision exit codes and rejects empty or invalid refinement', async () => {
  for (const [result, expectedCode, expectedOutput] of [
    [{ decision: 'allow' }, 0, { decision: 'allow' }],
    [{ decision: 'deny' }, 2, { decision: 'deny' }],
    [{ decision: 'timeout' }, 3, { decision: 'timeout' }],
    [{ decision: 'unexpected' }, 1, { decision: 'unexpected' }],
    [{ decision: 'refine' }, 1, { decision: 'refine' }],
    [{ decision: 'refine', text: '  ' }, 1, { decision: 'refine' }]
  ]) {
    const stdout = capture();
    const stderr = capture();
    const code = await runCli(['approve', '--allow-refine', '--stdin'], {
      stdout, stderr, stdinText: 'Review from stdin',
      loadConfigImpl: async () => config,
      requestApprovalImpl: async ({ message, includeRefine }) => {
        assert.equal(message, 'Review from stdin');
        assert.equal(includeRefine, true);
        return result;
      }
    });
    assert.equal(code, expectedCode, stderr.read());
    assert.deepEqual(JSON.parse(stdout.read()), expectedOutput);
  }
  const stdout = capture();
  assert.equal(await runCli(['approve', 'Review'], {
    stdout, stderr: capture(), loadConfigImpl: async () => config,
    requestApprovalImpl: async () => ({ decision: 'refine', text: 'Private unsolicited feedback' })
  }), 1);
  assert.deepEqual(JSON.parse(stdout.read()), { decision: 'refine' });
});

test('duplicate refinement flags fail before loading config or sending anything', async () => {
  let effects = 0;
  const noEffect = () => { effects += 1; throw new Error('UNEXPECTED_EFFECT'); };
  for (const args of [
    ['approve', '--allow-refine', '--allow-refine', 'Review'],
    ['notify', '--allow-refine', 'Review'],
    ['choice', '--option', 'Retry', '--allow-refine', 'Review'],
    ['refine', '--allow-refine', 'Review']
  ]) {
    assert.equal(await runCli(args, {
      stdout: capture(), stderr: capture(), loadConfigImpl: noEffect,
      requestApprovalImpl: noEffect, sendNotificationImpl: noEffect,
      requestChoiceImpl: noEffect, requestRefinementImpl: noEffect
    }), 1);
  }
  assert.equal(effects, 0);
});
