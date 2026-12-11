import test from 'node:test';
import assert from 'node:assert/strict';
import { runCli } from '../src/cli.mjs';
import { requestRefinement } from '../src/ntfy.mjs';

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

test('refinement diagnostic exercises the configured shortcut and exact callback without approval', async () => {
  const stdout = capture();
  const stderr = capture();
  const published = [];
  let callback;
  const fetchImpl = async (url, init = {}) => {
    if (init.method === 'POST') {
      const payload = JSON.parse(init.body);
      published.push(payload);
      if (payload.actions) {
        const action = payload.actions[0];
        const shortcut = new URL(action.url);
        assert.equal(shortcut.searchParams.get('name'), config.refineShortcutName);
        callback = JSON.parse(shortcut.searchParams.get('text'));
      }
      return { ok: true, status: 200 };
    }
    assert.equal(new URL(url).pathname, new URL(callback.callbackUrl).pathname + '/json');
    return { ok: true, status: 200, text: async () => [
      { v: 1, requestId: 'nfx_abcdefghijklmnopqrstuvwx', decision: 'refine', text: 'not-this-request' },
      { v: 1, requestId: callback.requestId, decision: 'refine', text: 'nofax-test' }
    ].map(message => JSON.stringify({ event: 'message', message: JSON.stringify(message) })).join('\n') + '\n' };
  };
  const code = await runCli(['test', '--refinement-round-trip'], {
    stdout, stderr,
    loadConfigImpl: async () => config,
    requestRefinementImpl: args => requestRefinement({ ...args, fetchImpl, timeoutMs: 1000 }),
    requestApprovalImpl: () => assert.fail('Must not request approval'),
    requestChoiceImpl: () => assert.fail('Must not request a choice'),
    sendNotificationImpl: () => assert.fail('Must use the refinement transport')
  });
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(stdout.read()), { refinementRoundTrip: 'verified', authorization: 'none' });
  assert.equal(stderr.read(), '');
  assert.equal(published.length, 2);
  assert.match(published[0].message, /nofax-test/);
  assert.match(published[0].message, /no action is authorized/i);
  assert.deepEqual(published[0].actions.map(({ action, label }) => ({ action, label })), [{ action: 'view', label: 'Refine' }]);
  assert.match(published[1].title, /^Refinement received/);
  assert.doesNotMatch(stdout.read(), /nofax-test|nfx_|nofax_r_/);
});

test('refinement diagnostic fails closed on mismatch, timeout, malformed response or transport error', async () => {
  for (const [result, expectedCode, expectedStatus] of [
    [{ decision: 'refine', text: 'private-test-value' }, 1, 'mismatch'],
    [{ decision: 'timeout' }, 3, 'timeout'],
    [{ decision: 'allow' }, 1, undefined],
    [{ decision: 'refine' }, 1, undefined],
    [null, 1, undefined],
    [new Error('NOFAX_TRANSPORT_FAILED'), 1, undefined]
  ]) {
    const stdout = capture();
    const stderr = capture();
    const code = await runCli(['test', '--refinement-round-trip'], {
      stdout, stderr, loadConfigImpl: async () => config,
      requestRefinementImpl: async () => {
        if (result instanceof Error) throw result;
        return result;
      }
    });
    assert.equal(code, expectedCode);
    if (expectedStatus) {
      assert.deepEqual(JSON.parse(stdout.read()), { refinementRoundTrip: expectedStatus, authorization: 'none' });
    } else {
      assert.equal(stdout.read(), '');
    }
    assert.doesNotMatch(stdout.read() + stderr.read(), /private-test-value/);
  }
});

test('refinement diagnostic rejects mixed modes and invalid arguments before effects', async () => {
  const help = capture();
  assert.equal(await runCli(['--help'], { stdout: help, stderr: capture() }), 0);
  assert.match(help.read(), /nofax test --refinement-round-trip/);
  for (const args of [
    ['test', '--round-trip', '--refinement-round-trip'],
    ['test', '--refinement-round-trip', '--refinement-round-trip'],
    ['test', '--refinement-round-trip', 'extra'],
    ['test', '--', '--refinement-round-trip'],
    ['notify', '--refinement-round-trip', 'Message']
  ]) {
    let effects = 0;
    const noEffect = () => { effects += 1; throw new Error('UNEXPECTED_EFFECT'); };
    assert.equal(await runCli(args, {
      stdout: capture(), stderr: capture(),
      loadConfigImpl: noEffect, requestApprovalImpl: noEffect, requestRefinementImpl: noEffect,
      requestChoiceImpl: noEffect, sendNotificationImpl: noEffect
    }), 1);
    assert.equal(effects, 0, JSON.stringify(args));
  }
});
