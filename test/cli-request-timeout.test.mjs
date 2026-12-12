import test from 'node:test';
import assert from 'node:assert/strict';
import { runCli } from '../src/cli.mjs';
import { requestApproval } from '../src/ntfy.mjs';

const config = Object.freeze({
  version: 1,
  server: 'https://ntfy.sh',
  topic: 'nofax_abcdefghijklmnopqrstuvwxyzABCDEF',
  timeoutSeconds: 300
});

function capture() {
  let text = '';
  return { write: chunk => { text += String(chunk); }, read: () => text };
}

const modes = [
  { command: 'approve', flags: ['--allow-refine'], implementation: 'requestApprovalImpl' },
  { command: 'choice', flags: ['--option', 'Retry'], implementation: 'requestChoiceImpl' },
  { command: 'refine', flags: [], implementation: 'requestRefinementImpl' }
];

for (const { command, flags, implementation } of modes) {
  test(`${command} uses a one-off timeout without mutating saved configuration`, async () => {
    for (const timeout of [undefined, '5', '90', '3600']) {
      const stdout = capture();
      const stderr = capture();
      let calls = 0;
      const code = await runCli([command, ...flags,
        ...(timeout === undefined ? [] : ['--timeout', timeout]), 'Review'], {
        stdout, stderr,
        loadConfigImpl: async () => config,
        [implementation]: async args => {
          calls += 1;
          assert.equal(args.config, config);
          assert.equal(args.config.timeoutSeconds, 300);
          assert.equal(args.timeoutMs, timeout === undefined ? undefined : Number(timeout) * 1000);
          if (command === 'approve') assert.equal(args.includeRefine, true);
          return { decision: 'timeout' };
        }
      });
      assert.equal(code, 3, stderr.read());
      assert.equal(calls, 1);
      assert.deepEqual(JSON.parse(stdout.read()),
        command === 'choice' ? { status: 'timeout' } : { decision: 'timeout' });
    }
  });

  test(`${command} rejects invalid timeout flags before loading config or sending a request`, async () => {
    for (const invalid of [
      ['--timeout', '4'], ['--timeout', '3601'], ['--timeout', '5.1'],
      ['--timeout', '5.0000000000000001'], ['--timeout', 'NaN'],
      ['--timeout', ''],
      ['--timeout', '5', '--timeout', '10'], ['--timeout']
    ]) {
      const stdout = capture();
      const stderr = capture();
      let calls = 0;
      const code = await runCli([command, ...flags, 'Review', ...invalid], {
        stdout, stderr,
        loadConfigImpl: async () => { calls += 1; return config; },
        [implementation]: async () => { calls += 1; return { decision: 'allow' }; }
      });
      assert.equal(code, 1);
      assert.equal(calls, 0);
      assert.equal(stdout.read(), '');
      assert.match(stderr.read(), /NOFAX_(TIMEOUT_INVALID|DUPLICATE_FLAG|FLAG_VALUE)/);
    }
  });
}

test('one-off blocking timeout is not accepted by notifications or durable request creation', async () => {
  for (const args of [['notify'], ['request-start', 'approval']]) {
    const stdout = capture();
    const stderr = capture();
    let calls = 0;
    const code = await runCli([...args, '--timeout', '60', 'Review'], {
      stdout, stderr,
      loadConfigImpl: async () => { calls += 1; return config; },
      sendNotificationImpl: async () => { calls += 1; },
      requestStartImpl: async () => { calls += 1; }
    });
    assert.equal(code, 1);
    assert.equal(calls, 0);
    assert.equal(stdout.read(), '');
    assert.match(stderr.read(), /NOFAX_UNKNOWN_FLAG:--timeout/);
  }
});

test('one-off deadline accepts a timely matching approval but never a late one', async () => {
  for (const [arrival, expectedCode, expectedDecision, expectedPublishes] of [
    [4999, 0, 'allow', 2],
    [5000, 3, 'timeout', 1]
  ]) {
    let now = 0;
    let requestId;
    let publishes = 0;
    const stdout = capture();
    const stderr = capture();
    const fetchImpl = async (_url, init = {}) => {
      if (init.method === 'POST') {
        publishes += 1;
        const payload = JSON.parse(init.body);
        if (payload.actions) requestId = JSON.parse(payload.actions[0].body).requestId;
        return { ok: true, status: 200 };
      }
      now = arrival;
      return {
        ok: true, status: 200,
        text: async () => JSON.stringify({
          event: 'message', message: JSON.stringify({ v: 1, requestId, decision: 'allow' })
        }) + '\n'
      };
    };
    const code = await runCli(['approve', '--timeout', '5', 'Review'], {
      stdout, stderr,
      loadConfigImpl: async () => config,
      requestApprovalImpl: args => requestApproval({
        ...args, fetchImpl, nowImpl: () => now,
        sleepImpl: async milliseconds => { now += milliseconds; }
      })
    });
    assert.equal(code, expectedCode, stderr.read());
    assert.deepEqual(JSON.parse(stdout.read()), { decision: expectedDecision });
    assert.equal(publishes, expectedPublishes);
    assert.equal(config.timeoutSeconds, 300);
  }
});
