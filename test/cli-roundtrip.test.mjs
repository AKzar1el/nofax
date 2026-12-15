import test from 'node:test';
import assert from 'node:assert/strict';
import { runCli } from '../src/cli.mjs';
import { requestChoice } from '../src/ntfy.mjs';

const config = {
  version: 1,
  server: 'https://ntfy.sh',
  topic: 'nofax_abcdefghijklmnopqrstuvwxyzABCDEF',
  timeoutSeconds: 30
};

function capture() {
  let text = '';
  return { write: chunk => { text += String(chunk); }, read: () => text };
}

test('round-trip test sends a diagnostic choice and verifies the matching phone response', async () => {
  const stdout = capture();
  const stderr = capture();
  const published = [];
  let requestId;
  const fetchImpl = async (_url, init = {}) => {
    if (init.method === 'POST') {
      const payload = JSON.parse(init.body);
      published.push(payload);
      if (payload.actions) requestId = JSON.parse(payload.actions[0].body).requestId;
      return { ok: true, status: 200 };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({
      event: 'message', message: JSON.stringify({ v: 1, requestId, decision: 'confirm-test' })
    }) + '\n' };
  };
  const code = await runCli(['test', '--round-trip'], {
    stdout, stderr,
    loadConfigImpl: async () => config,
    requestChoiceImpl: args => requestChoice({ ...args, fetchImpl, timeoutMs: 1000 }),
    requestApprovalImpl: () => assert.fail('Must not request approval'),
    sendNotificationImpl: () => assert.fail('Must use the interactive transport')
  });
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(stdout.read()), { roundTrip: 'verified', authorization: 'none' });
  assert.equal(stderr.read(), '');
  assert.equal(published.length, 2);
  assert.match(published[0].message, /no action is authorized/i);
  assert.deepEqual(published[0].actions.map(action => [action.label, JSON.parse(action.body).decision]),
    [['Confirm test', 'confirm-test']]);
  assert.match(published[1].title, /^Choice received/);
});

test('round-trip test fails closed on timeout, unexpected response or transport error', async () => {
  for (const [result, expectedCode] of [
    [{ decision: 'timeout' }, 3], [{ decision: 'allow' }, 1], [null, 1], [new Error('NOFAX_TRANSPORT_FAILED'), 1]
  ]) {
    const stdout = capture();
    const code = await runCli(['test', '--round-trip'], {
      stdout, stderr: capture(), loadConfigImpl: async () => config,
      requestChoiceImpl: async () => {
        if (result instanceof Error) throw result;
        return result;
      }
    });
    assert.equal(code, expectedCode);
    if (code === 3) assert.deepEqual(JSON.parse(stdout.read()), { roundTrip: 'timeout', authorization: 'none' });
    else assert.equal(stdout.read(), '');
  }
});

test('plain test retains one-way behavior and malformed round-trip arguments have no effects', async () => {
  const stdout = capture();
  let sends = 0;
  const deps = {
    stdout, stderr: capture(), loadConfigImpl: async () => config,
    sendNotificationImpl: async () => { sends += 1; },
    requestChoiceImpl: () => assert.fail('Must not request a choice')
  };
  assert.equal(await runCli(['test'], deps), 0);
  assert.equal(stdout.read(), 'Test notification sent.\n');
  assert.equal(sends, 1);
  const help = capture();
  assert.equal(await runCli(['--help'], { stdout: help, stderr: capture() }), 0);
  assert.match(help.read(), /nofax test \[--round-trip \| --json\]/);
  assert.match(help.read(), /nofax notify .*\[--json\]/);
  for (const args of [['test', '--round-trip', 'extra'], ['test', '--round-trip', '--round-trip'],
    ['test', '--unknown'], ['notify', '--round-trip', 'Message'], ['test', '--', '--round-trip']]) {
    let effects = 0;
    const noEffect = () => { effects += 1; throw new Error('UNEXPECTED_EFFECT'); };
    assert.equal(await runCli(args, { stdout: capture(), stderr: capture(), loadConfigImpl: noEffect,
      sendNotificationImpl: noEffect, requestChoiceImpl: noEffect }), 1);
    assert.equal(effects, 0, JSON.stringify(args));
  }
});
