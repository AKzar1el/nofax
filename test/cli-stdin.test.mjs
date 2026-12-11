import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { runCli } from '../src/cli.mjs';

const requestId = 'nfx_abcdefghijklmnopqrstuv01';
const config = {
  server: 'https://ntfy.example.com',
  topic: 'nofax_abcdefghijklmnopqrstuvwxyz123456',
  timeoutSeconds: 30
};

async function invoke(args, input = {}) {
  const calls = [];
  let stdout = '';
  let stderr = '';
  const code = await runCli(args, {
    stdout: { write: value => { stdout += value; } },
    stderr: { write: value => { stderr += value; } },
    loadConfigImpl: async () => config,
    sendNotificationImpl: async value => { calls.push(value); },
    requestApprovalImpl: async value => { calls.push(value); return { decision: 'deny' }; },
    requestChoiceImpl: async value => { calls.push(value); return { decision: 'Retry' }; },
    requestRefinementImpl: async value => { calls.push(value); return { decision: 'refine', text: 'Change it' }; },
    requestStartImpl: async (kind, value) => {
      calls.push({ kind, ...value });
      return { status: 'pending', requestId, mustWait: true };
    },
    ...input
  });
  return { code, calls, stdout, stderr };
}

for (const [args, code] of [
  [['notify'], 0],
  [['approve'], 2],
  [['choice', '--option', 'Retry'], 0],
  [['refine'], 0],
  [['request-start', 'approval'], 3],
  [['request-start', 'choice', '--option', 'Retry'], 3],
  [['request-start', 'refinement'], 3]
]) {
  test(`${args.join(' ')} accepts explicit multiline stdin without changing exit semantics`, async () => {
    const message = 'Line one\n--not-a-flag\nLine three';
    const result = await invoke([...args, '--title', 'Review', '--stdin'], {
      stdinStream: Readable.from([Buffer.from(message.slice(0, 9)), Buffer.from(message.slice(9))])
    });
    assert.equal(result.code, code, result.stderr);
    assert.equal(result.stderr, '');
    assert.equal(result.calls.length, 1);
    assert.equal(result.calls[0].message, message);
    assert.equal(result.calls[0].title, 'Review');
    assert.doesNotMatch(result.stdout, /Line one|Line three/);
    if (args[0] === 'request-start') {
      const output = JSON.parse(result.stdout);
      assert.equal(output.status, 'pending');
      assert.equal(output.requestId, requestId);
      assert.equal(output.mustWait, true);
      assert.equal(output.decision, undefined);
    }
  });
}

test('stdin input failures never reach a notification or decision handler', async () => {
  for (const [args, input, diagnostic] of [
    [['--stdin', 'private message'], { stdinText: 'other' }, 'NOFAX_MESSAGE_SOURCE_CONFLICT'],
    [['--stdin', '--stdin'], { stdinText: 'private message' }, 'NOFAX_DUPLICATE_FLAG'],
    [['--stdin'], { stdinText: ' \n ' }, 'NOFAX_MESSAGE_REQUIRED'],
    [['--stdin'], { stdinText: Buffer.from([0xc3, 0x28]) }, 'NOFAX_MESSAGE_INVALID_UTF8'],
    [['--stdin'], { stdinText: '\ud800' }, 'NOFAX_MESSAGE_INVALID_UTF8'],
    [['--stdin'], { stdinStream: Readable.from([Buffer.alloc(1024 * 1024 + 1)]) }, 'NOFAX_MESSAGE_INPUT_TOO_LARGE'],
    [['--stdin'], { stdinStream: Readable.from((async function* () { throw new Error('private message'); })()) }, 'NOFAX_MESSAGE_INPUT_UNAVAILABLE']
  ]) {
    const result = await invoke(['request-start', 'approval', ...args], input);
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.calls.length, 0);
    assert.match(result.stderr, new RegExp(diagnostic));
    assert.doesNotMatch(result.stderr, /private message/);
  }
});

test('stdin remains opt-in and literal flag-like messages work after --', async () => {
  const result = await invoke(['notify', '--', '--stdin'], { stdinText: 'unread' });
  assert.equal(result.code, 0);
  assert.equal(result.calls[0].message, '--stdin');
  const unrelated = await invoke(['doctor', '--stdin'], { stdinText: 'unread' });
  assert.equal(unrelated.code, 1);
  assert.equal(unrelated.calls.length, 0);
});
