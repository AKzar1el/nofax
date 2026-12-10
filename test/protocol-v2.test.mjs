import test from 'node:test';
import assert from 'node:assert/strict';
import { parseResponseMessage } from '../src/protocol.mjs';

test('parseResponseMessage returns a structured allow response', () => {
  const result = parseResponseMessage(JSON.stringify({ v: 1, requestId: 'nfx_test', decision: 'allow' }), {
    requestId: 'nfx_test', allowed: ['allow', 'deny']
  });
  assert.deepEqual(result, { decision: 'allow' });
});

test('parseResponseMessage requires an exact version without interpreting ignored metadata', () => {
  const authority = { requestId: 'nfx_test', kind: 'approval', allowed: ['allow', 'deny'] };
  const envelope = (key, version, metadata = 'null') =>
    `{"${key}":${version},"requestId":"nfx_test","decision":"allow","metadata":${metadata}}`;
  for (const version of ['1.0000000000000001', '0.99999999999999999', '10000000000000001e-16']) {
    assert.equal(parseResponseMessage(envelope('v', version), authority), null, version);
    assert.equal(parseResponseMessage(envelope('\\u0076', version), authority), null, version);
  }
  for (const version of ['1', '1.0', '1e0', '100e-2']) {
    assert.deepEqual(parseResponseMessage(envelope('v', version, '{"v":1.0000000000000001,"data":[1e999]}'), authority), { decision: 'allow' });
  }
  assert.deepEqual(parseResponseMessage('{"metadata":{"v":0.99999999999999999},"\\u0076":1,"requestId":"nfx_test","decision":"allow"}', authority), { decision: 'allow' });
});

test('parseResponseMessage rejects ambiguous duplicate envelope keys', () => {
  const authority = { requestId: 'nfx_test', kind: 'approval', allowed: ['allow', 'deny', 'refine'] };
  for (const message of [
    '{"v":1,"requestId":"nfx_test","decision":"deny","decision":"allow"}',
    '{"v":1,"requestId":"nfx_test","decision":"deny","dec\\u0069sion":"allow"}',
    '{"v":2,"v":1,"requestId":"nfx_test","decision":"allow"}',
    '{"v":1,"requestId":"other","requestId":"nfx_test","decision":"allow"}',
    '{"v":1,"requestId":"nfx_test","decision":"refine","text":"stop","text":"continue"}',
    '{"v":1,"requestId":"nfx_test","decision":"allow","decision":"allow"}'
  ]) {
    assert.equal(parseResponseMessage(message, authority), null, message);
  }
  const valid = JSON.stringify({
    v: 1, requestId: 'nfx_test', decision: 'refine',
    text: 'Keep {"decision":"deny"} as an example',
    metadata: [{ decision: 'deny', text: 'nested' }]
  });
  assert.deepEqual(parseResponseMessage(valid, authority), {
    decision: 'refine', text: 'Keep {"decision":"deny"} as an example'
  });
});

test('parseResponseMessage scans escape-heavy JSON without confusing values and keys', () => {
  const authority = { requestId: 'nfx_test', kind: 'approval', allowed: ['allow', 'deny'] };
  const escaped = JSON.stringify('\\"{[\\]}'.repeat(8192));
  const prefix = '{"v":1,"requestId":"nfx_test","decision":"allow","metadata":';
  const nested = `{"decision":"deny","decision":"allow","escaped":${escaped}}`;
  assert.deepEqual(parseResponseMessage(`${prefix}${nested}}`, authority), { decision: 'allow' });
  assert.deepEqual(parseResponseMessage(`${prefix}${escaped},"other"\t\r\n :true}`, authority), { decision: 'allow' });
  assert.equal(parseResponseMessage(`${prefix}${escaped},"dec\\u0069sion"\t\r\n :"deny"}`, authority), null);
  assert.equal(parseResponseMessage(`${prefix}[${nested}],"metadata":null}`, authority), null);
});

test('parseResponseMessage fails closed on malformed decision authority', () => {
  const message = JSON.stringify({ v: 1, requestId: 'nfx_test', decision: 'allow' });
  for (const allowed of [undefined, null, 'disallow', { includes: () => true },
    ['allow', , 'deny'], ['allow', 7], ['allow', ''], ['allow', 'allow'],
    ['allow', '\ud800'], ['allow', 'x'.repeat(81)]]) {
    assert.equal(parseResponseMessage(message, { requestId: 'nfx_test', allowed }), null);
  }
  const noId = JSON.stringify({ v: 1, decision: 'allow' });
  assert.equal(parseResponseMessage(noId, { allowed: ['allow'] }), null);
  assert.equal(parseResponseMessage(message, { requestId: 'nfx_test', allowed: ['disallow'] }), null);
  assert.deepEqual(parseResponseMessage(message, { requestId: 'nfx_test', allowed: ['allow', 'deny'] }), { decision: 'allow' });
});

test('parseResponseMessage rejects accessor-backed decision slots without reading them', () => {
  const message = JSON.stringify({ v: 1, requestId: 'nfx_test', decision: 'allow' });
  let reads = 0;
  const getter = () => { reads += 1; return 'allow'; };
  const own = new Array(1);
  Object.defineProperty(own, 0, { get: getter });
  const inherited = new Array(1);
  Object.setPrototypeOf(inherited, Object.create(Array.prototype, { 0: { get: getter } }));
  for (const allowed of [own, inherited]) {
    assert.equal(parseResponseMessage(message, { requestId: 'nfx_test', allowed }), null);
  }
  assert.equal(reads, 0);
  assert.deepEqual(parseResponseMessage(message, { requestId: 'nfx_test', allowed: ['allow'] }), { decision: 'allow' });
});

test('parseResponseMessage accepts refinement text', () => {
  const result = parseResponseMessage(JSON.stringify({ v: 1, requestId: 'nfx_test', decision: 'refine', text: '  make it shorter  ' }), {
    requestId: 'nfx_test', allowed: ['refine']
  });
  assert.deepEqual(result, { decision: 'refine', text: 'make it shorter' });
});

test('parseResponseMessage rejects decision authority incompatible with its explicit kind', () => {
  const requestId = 'nfx_test';
  const parse = (decision, kind, allowed, text) => parseResponseMessage(
    JSON.stringify({ v: 1, requestId, decision, text }), { requestId, kind, allowed }
  );

  assert.equal(parse('allow', 'unknown', ['allow']), null);
  assert.equal(parse('deploy', 'approval', ['deploy']), null);
  assert.equal(parse('allow', 'approval', ['allow', 'deploy']), null);
  assert.equal(parse('allow', 'refinement', ['allow']), null);
  assert.equal(parse('refine', 'refinement', ['refine', 'deny'], 'shorter'), null);
  assert.deepEqual(parse('allow', 'approval', ['allow', 'deny']), { decision: 'allow' });
  assert.deepEqual(parse('deploy', 'choice', ['deploy']), { decision: 'deploy' });
  assert.deepEqual(parse('refine', 'refinement', ['refine'], 'shorter'), { decision: 'refine', text: 'shorter' });
});

test('parseResponseMessage rejects ill-formed UTF-16 in human refinement text', () => {
  for (const surrogate of ['\ud800', '\udc00']) {
    // Escaped surrogate sequences are syntactically valid JSON but not valid text.
    const message = JSON.stringify({ v: 1, requestId: 'nfx_test', decision: 'refine', text: `before${surrogate}after` });
    assert.equal(parseResponseMessage(message, { requestId: 'nfx_test', allowed: ['refine'] }), null);
  }

  const emoji = 'Use \ud83d\udc69\u200d\ud83d\udcbb';
  const validMessage = JSON.stringify({ v: 1, requestId: 'nfx_test', decision: 'refine', text: emoji });
  assert.deepEqual(parseResponseMessage(validMessage, { requestId: 'nfx_test', allowed: ['refine'] }), {
    decision: 'refine', text: emoji
  });
});

test('parseResponseMessage preserves refinement text beyond the summary string bound', () => {
  const text = 'r'.repeat(1200);
  const result = parseResponseMessage(JSON.stringify({ v: 1, requestId: 'nfx_test', decision: 'refine', text }), {
    requestId: 'nfx_test', allowed: ['refine']
  });
  assert.deepEqual(result, { decision: 'refine', text });
});

test('parseResponseMessage bounds refinement text at the response limit', () => {
  const text = 'r'.repeat(1987) + '\u{1F600}' + 'z'.repeat(30);
  const result = parseResponseMessage(JSON.stringify({ v: 1, requestId: 'nfx_test', decision: 'refine', text }), {
    requestId: 'nfx_test', allowed: ['refine']
  });
  assert.equal(result?.decision, 'refine');
  assert.equal(result?.text.length <= 2000, true);
  assert.equal(Buffer.from(result?.text ?? '', 'utf8').toString('utf8'), result?.text);
  assert.match(result?.text ?? '', /…\[truncated\]$/);
});

test('parseResponseMessage never splits a human refinement grapheme', () => {
  const marker = '\u2026[truncated]';
  const cases = [
    ['e\u0301', 1],
    ['\u{1f1f8}\u{1f1ee}', 2],
    ['\u{1f469}\u200d\u{1f4bb}', 2],
    ['\u{1f44d}\u{1f3fd}', 2]
  ];
  for (const [grapheme, remaining] of cases) {
    const prefix = 'x'.repeat(2000 - marker.length - remaining);
    const parse = (text) => parseResponseMessage(
      JSON.stringify({ v: 1, requestId: 'nfx_test', decision: 'refine', text }),
      { requestId: 'nfx_test', allowed: ['refine'] }
    );
    assert.deepEqual(parse(prefix + grapheme + 'z'.repeat(30)), {
      decision: 'refine', text: prefix + marker
    });
    const exactPrefix = 'x'.repeat(2000 - marker.length - grapheme.length);
    assert.deepEqual(parse(exactPrefix + grapheme + 'z'.repeat(30)), {
      decision: 'refine', text: exactPrefix + grapheme + marker
    });
  }
});

test('parseResponseMessage rejects refinement without text', () => {
  const result = parseResponseMessage(JSON.stringify({ v: 1, requestId: 'nfx_test', decision: 'refine' }), {
    requestId: 'nfx_test', allowed: ['refine']
  });
  assert.equal(result, null);
});

test('parseResponseMessage accepts refine as an ordinary choice value without text', () => {
  const result = parseResponseMessage(JSON.stringify({ v: 1, requestId: 'nfx_test', decision: 'refine' }), {
    requestId: 'nfx_test', allowed: ['refine'], kind: 'choice'
  });
  assert.deepEqual(result, { decision: 'refine' });
});

test('parseResponseMessage normalizes surrounding whitespace on an allowed decision', () => {
  const result = parseResponseMessage(JSON.stringify({ v: 1, requestId: 'nfx_test', decision: ' allow ' }), {
    requestId: 'nfx_test', allowed: ['allow', 'deny']
  });
  assert.deepEqual(result, { decision: 'allow' });
});
