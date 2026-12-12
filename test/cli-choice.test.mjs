import test from 'node:test';
import assert from 'node:assert/strict';
import { runCli } from '../src/cli.mjs';
import { requestChoice } from '../src/ntfy.mjs';

function capture() {
  let text = '';
  return { write: (chunk) => { text += String(chunk); }, read: () => text };
}

const config = {
  version: 1,
  server: 'https://ntfy.sh',
  topic: 'nofax_abcdefghijklmnopqrstuvwxyzABCDEF',
  timeoutSeconds: 300
};

test('choice sends the specified phone actions and returns only the explicit selection', async () => {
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
    return {
      ok: true, status: 200,
      text: async () => JSON.stringify({
        event: 'message', message: JSON.stringify({ v: 1, requestId, decision: 'Retry' })
      }) + '\n'
    };
  };
  const code = await runCli(['choice', '--title', 'Build', '--option', 'Retry',
    '--option', 'Skip', 'Build', 'failed'], {
    stdout, stderr,
    loadConfigImpl: async () => config,
    requestChoiceImpl: (args) => requestChoice({ ...args, fetchImpl, timeoutMs: 1000 })
  });
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(stdout.read()), { status: 'selected', choice: 'Retry' });
  assert.equal(stderr.read(), '');
  assert.equal(published.length, 2);
  assert.equal(published[0].title, 'Build');
  assert.equal(published[0].message, 'Build failed');
  assert.deepEqual(published[0].actions.map((action) => JSON.parse(action.body).decision), ['Retry', 'Skip']);
  assert.match(published[1].title, /^Choice received/);
});

test('choice distinguishes explicit choices from approval, timeout and invalid responses', async () => {
  for (const [result, expectedCode, expectedOutput] of [
    [{ decision: 'allow' }, 0, { status: 'selected', choice: 'allow' }],
    [{ decision: 'deny' }, 0, { status: 'selected', choice: 'deny' }],
    [{ decision: 'timeout' }, 3, { status: 'timeout' }],
    [{ decision: 'other' }, 1, null],
    [null, 1, null]
  ]) {
    const stdout = capture();
    const stderr = capture();
    const code = await runCli(['choice', '--option', ' allow ', '--option', 'deny', 'Choose'], {
      stdout, stderr,
      loadConfigImpl: async () => config,
      requestChoiceImpl: async () => result
    });
    assert.equal(code, expectedCode);
    if (expectedOutput) assert.deepEqual(JSON.parse(stdout.read()), expectedOutput);
    else assert.equal(stdout.read(), '');
  }
});

test('choice displays labeled options while returning the exact stable value', async () => {
  const stdout = capture();
  const stderr = capture();
  let published;
  let requestId;
  const fetchImpl = async (_url, init = {}) => {
    if (init.method === 'POST') {
      const payload = JSON.parse(init.body);
      if (payload.actions) {
        published = payload.actions;
        requestId = JSON.parse(published[0].body).requestId;
      }
      return { ok: true, status: 200 };
    }
    return {
      ok: true, status: 200,
      text: async () => JSON.stringify({
        event: 'message', message: JSON.stringify({ v: 1, requestId, decision: 'retry_build' })
      }) + '\n'
    };
  };
  const code = await runCli(['choice', '--labeled-option', 'retry_build', 'Retry build',
    '--option', 'Skip', 'Build failed'], {
    stdout, stderr,
    loadConfigImpl: async () => config,
    requestChoiceImpl: (args) => requestChoice({ ...args, fetchImpl, timeoutMs: 1000 })
  });
  assert.equal(code, 0, stderr.read());
  assert.deepEqual(published.map(action => [action.label, JSON.parse(action.body).decision]),
    [['Retry build', 'retry_build'], ['Skip', 'Skip']]);
  assert.deepEqual(JSON.parse(stdout.read()), { status: 'selected', choice: 'retry_build' });
});

test('invalid choices and malformed arguments fail before configuration or transport', async () => {
  for (const args of [
    ['choice', 'Choose'],
    ['choice', '--option', 'timeout', 'Choose'],
    ['choice', '--option', 'A', '--option', ' A ', 'Choose'],
    ['choice', '--option', 'A', '--option', 'B', '--option', 'C', '--option', 'D', 'Choose'],
    ['choice', '--option', ' ', 'Choose'],
    ['choice', '--option', 'A'],
    ['choice', '--option', '--title', 'Choose'],
    ['choice', '--labeled-option', 'A'],
    ['choice', '--labeled-option', 'A', '--title', 'Choose'],
    ['choice', '--labeled-option', 'A', ' ', 'Choose'],
    ['choice', '--labeled-option', 'timeout', 'Try again', 'Choose'],
    ['choice', '--labeled-option', 'A', 'Same', '--option', 'Same', 'Choose'],
    ['choice', '--labeled-option', 'A', 'First', '--option', 'A', 'Choose'],
    ['choice', '--option', 'A', '--option', 'B', '--option', 'C', '--labeled-option', 'D', 'Fourth', 'Choose'],
    ['approve', '--labeled-option', 'allow', 'Allow', 'Choose'],
    ['notify', '--option', 'A', 'Choose']
  ]) {
    let touched = false;
    const noEffect = async () => { touched = true; throw new Error('UNEXPECTED_EFFECT'); };
    const stdout = capture();
    assert.equal(await runCli(args, {
      stdout, stderr: capture(), loadConfigImpl: noEffect, requestChoiceImpl: noEffect,
      sendNotificationImpl: noEffect
    }), 1, JSON.stringify(args));
    assert.equal(touched, false, JSON.stringify(args));
    assert.equal(stdout.read(), '');
  }
});

test('choice transport failure never returns a selection', async () => {
  const stdout = capture();
  const stderr = capture();
  const code = await runCli(['choice', '--option', 'Retry', 'Choose'], {
    stdout, stderr,
    loadConfigImpl: async () => config,
    requestChoiceImpl: async () => { throw new Error('NOFAX_TRANSPORT_FAILED'); }
  });
  assert.equal(code, 1);
  assert.equal(stdout.read(), '');
  assert.match(stderr.read(), /NOFAX_TRANSPORT_FAILED/);
});
