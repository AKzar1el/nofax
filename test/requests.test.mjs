import test from 'node:test';
import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discardPendingRequest, savePendingRequest, loadRequest, resolveRequest, resolveRequestWithClaim, listPendingRequests } from '../src/requests.mjs';

async function home(t) {
  const root = await mkdtemp(join(tmpdir(), 'nofax-req-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const pending = {
  version: 1,
  requestId: 'nfx_abcdefghijklmnopqrstuvwx',
  kind: 'approval',
  responseTopic: 'nofax_r_abcdefghijklmnopqrstuvwxyz123456',
  allowed: ['allow', 'deny'],
  status: 'pending',
  createdAt: '2026-09-09T18:00:00.000Z'
};

test('pending requests persist and reload without losing the response topic', async (t) => {
  const root = await home(t);
  await savePendingRequest({ home: root, request: pending });
  assert.deepEqual(await loadRequest({ home: root, requestId: pending.requestId }), pending);
  const stored = JSON.parse(await readFile(join(root, 'requests', `${pending.requestId}.json`), 'utf8'));
  assert.equal(stored.responseTopic, pending.responseTopic);
});

test('pending requests reject accessor-backed decision slots without persisting them', async (t) => {
  const root = await home(t);
  let reads = 0;
  const allowed = ['allow', 'deny'];
  Object.defineProperty(allowed, 0, { get() { reads += 1; return 'allow'; } });
  await assert.rejects(
    savePendingRequest({ home: root, request: { ...pending, allowed } }),
    /NOFAX_REQUEST_ALLOWED_INVALID/
  );
  assert.equal(reads, 0);
  await assert.rejects(loadRequest({ home: root, requestId: pending.requestId }), /NOFAX_REQUEST_NOT_FOUND/);
  assert.deepEqual(await savePendingRequest({ home: root, request: pending }), pending);
});

test('pending records reject embedded terminal decisions and private response text', async (t) => {
  const root = await home(t);
  const terminalFields = {
    resolvedAt: '2026-09-09T18:01:00.000Z',
    decision: 'deny',
    text: 'private human response'
  };
  for (const [field, value] of Object.entries(terminalFields)) {
    await assert.rejects(
      savePendingRequest({ home: root, request: { ...pending, [field]: value } }),
      /NOFAX_REQUEST_PENDING_TERMINAL_FIELDS_INVALID/
    );
  }

  await savePendingRequest({ home: root, request: pending });
  const path = join(root, 'requests', `${pending.requestId}.json`);
  await writeFile(path, JSON.stringify({ ...pending, ...terminalFields }), 'utf8');
  await assert.rejects(loadRequest({ home: root, requestId: pending.requestId }), /NOFAX_REQUEST_PENDING_TERMINAL_FIELDS_INVALID/);
  await assert.rejects(listPendingRequests({ home: root }), /NOFAX_REQUEST_PENDING_TERMINAL_FIELDS_INVALID/);
  await assert.rejects(discardPendingRequest({ home: root, requestId: pending.requestId }), /NOFAX_REQUEST_PENDING_TERMINAL_FIELDS_INVALID/);
});

test('duplicate top-level request keys fail closed without altering the record', async (t) => {
  const root = await home(t);
  await savePendingRequest({ home: root, request: pending });
  const path = join(root, 'requests', pending.requestId + '.json');
  const duplicate = '{"status":"resolved","sta\\u0074us":"pending",' +
    JSON.stringify(pending).slice(1);
  await writeFile(path, duplicate, 'utf8');
  await assert.rejects(loadRequest({ home: root, requestId: pending.requestId }), /NOFAX_REQUEST_INVALID_JSON/);
  await assert.rejects(listPendingRequests({ home: root }), /NOFAX_REQUEST_INVALID_JSON/);
  await assert.rejects(discardPendingRequest({ home: root, requestId: pending.requestId }), /NOFAX_REQUEST_INVALID_JSON/);
  await assert.rejects(resolveRequest({ home: root, requestId: pending.requestId, response: { decision: 'allow' } }), /NOFAX_REQUEST_INVALID_JSON/);
  assert.equal(await readFile(path, 'utf8'), duplicate);
});

test('duplicate terminal decisions cannot replace an earlier denial or fall back to pending', async (t) => {
  const root = await home(t);
  await savePendingRequest({ home: root, request: pending });
  const path = join(root, 'requests', pending.requestId + '.terminal.json');
  const resolved = { ...pending, status: 'resolved', resolvedAt: '2026-09-09T18:01:00.000Z', decision: 'allow' };
  const duplicate = '{"dec\\u0069sion":"deny",' + JSON.stringify(resolved).slice(1);
  await writeFile(path, duplicate, 'utf8');
  await assert.rejects(loadRequest({ home: root, requestId: pending.requestId }), /NOFAX_REQUEST_TERMINAL_INVALID_JSON/);
  await assert.rejects(savePendingRequest({ home: root, request: pending }), /NOFAX_REQUEST_TERMINAL_INVALID_JSON/);
  await assert.rejects(resolveRequest({ home: root, requestId: pending.requestId, response: { decision: 'allow' } }), /NOFAX_REQUEST_TERMINAL_INVALID_JSON/);
  assert.equal(await readFile(path, 'utf8'), duplicate);
});

test('durable request and terminal versions must not round to the supported version', async (t) => {
  const root = await home(t);
  await savePendingRequest({ home: root, request: pending });
  const path = join(root, 'requests', `${pending.requestId}.json`);
  const terminalPath = join(root, 'requests', `${pending.requestId}.terminal.json`);
  const resolved = { ...pending, status: 'resolved', resolvedAt: '2026-09-09T18:01:00.000Z', decision: 'deny' };
  const withVersion = (record, literal) => JSON.stringify(record).replace('"version":1', `"version":${literal}`);
  for (const literal of ['1.0000000000000001', '0.99999999999999999', '10000000000000001e-16']) {
    const saved = withVersion(pending, literal);
    await writeFile(path, saved, 'utf8');
    await assert.rejects(loadRequest({ home: root, requestId: pending.requestId }), /NOFAX_REQUEST_INVALID_JSON/);
    await assert.rejects(listPendingRequests({ home: root }), /NOFAX_REQUEST_INVALID_JSON/);
    await assert.rejects(discardPendingRequest({ home: root, requestId: pending.requestId }), /NOFAX_REQUEST_INVALID_JSON/);
    await assert.rejects(resolveRequest({ home: root, requestId: pending.requestId, response: { decision: 'allow' } }), /NOFAX_REQUEST_INVALID_JSON/);
    assert.equal(await readFile(path, 'utf8'), saved);
    await writeFile(path, JSON.stringify(pending), 'utf8');
    const terminal = withVersion(resolved, literal);
    await writeFile(terminalPath, terminal, 'utf8');
    await assert.rejects(loadRequest({ home: root, requestId: pending.requestId }), /NOFAX_REQUEST_TERMINAL_INVALID_JSON/);
    await assert.rejects(savePendingRequest({ home: root, request: pending }), /NOFAX_REQUEST_TERMINAL_INVALID_JSON/);
    await assert.rejects(discardPendingRequest({ home: root, requestId: pending.requestId }), /NOFAX_REQUEST_TERMINAL_INVALID_JSON/);
    await assert.rejects(resolveRequest({ home: root, requestId: pending.requestId, response: { decision: 'allow' } }), /NOFAX_REQUEST_TERMINAL_INVALID_JSON/);
    assert.equal(await readFile(terminalPath, 'utf8'), terminal);
    await unlink(terminalPath);
  }
  for (const literal of ['1.0', '10e-1']) {
    const saved = withVersion(pending, literal);
    await writeFile(path, saved.slice(0, -1) + ',"metadata":{"version":1.0000000000000001}}', 'utf8');
    assert.deepEqual(await loadRequest({ home: root, requestId: pending.requestId }), pending);
    await writeFile(terminalPath, withVersion(resolved, literal), 'utf8');
    assert.deepEqual(await loadRequest({ home: root, requestId: pending.requestId }), resolved);
    await unlink(terminalPath);
  }
});

test('nested metadata keys do not collide with request envelope keys', async (t) => {
  const root = await home(t);
  await savePendingRequest({ home: root, request: pending });
  const path = join(root, 'requests', pending.requestId + '.json');
  await writeFile(path, JSON.stringify({ ...pending, metadata: { status: 'unrelated', text: '"status":' } }), 'utf8');
  assert.deepEqual(await loadRequest({ home: root, requestId: pending.requestId }), pending);
});

test('approval and refinement request kinds reject mismatched allowed decisions', async (t) => {
  const root = await home(t);
  for (const invalid of [
    { kind: 'approval', allowed: ['allow'] },
    { kind: 'approval', allowed: ['allow', 'deny', 'ship'] },
    { kind: 'refinement', allowed: ['refine', 'allow'] }
  ]) {
    await assert.rejects(
      savePendingRequest({ home: root, request: { ...pending, ...invalid } }),
      /NOFAX_REQUEST_ALLOWED_INVALID/
    );
  }

  await savePendingRequest({ home: root, request: pending });
  const path = join(root, 'requests', `${pending.requestId}.json`);
  await writeFile(path, JSON.stringify({ ...pending, allowed: ['allow', 'deny', 'ship'] }), 'utf8');
  await assert.rejects(loadRequest({ home: root, requestId: pending.requestId }), /NOFAX_REQUEST_ALLOWED_INVALID/);
  await assert.rejects(listPendingRequests({ home: root }), /NOFAX_REQUEST_ALLOWED_INVALID/);

  const withRefine = {
    ...pending,
    requestId: 'nfx_abcdefghijklmnopqrstuvw8',
    allowed: ['allow', 'deny', 'refine']
  };
  await savePendingRequest({ home: root, request: withRefine });
  assert.deepEqual(await loadRequest({ home: root, requestId: withRefine.requestId }), withRefine);
});

test('replayed request IDs cannot overwrite a legacy resolved denial', async (t) => {
  const root = await home(t);
  await savePendingRequest({ home: root, request: pending });
  const historical = {
    ...pending,
    status: 'resolved',
    resolvedAt: '2026-09-09T18:01:00.000Z',
    decision: 'deny'
  };
  const path = join(root, 'requests', `${pending.requestId}.json`);
  await writeFile(path, JSON.stringify(historical), 'utf8');

  await assert.rejects(
    savePendingRequest({ home: root, request: pending }),
    /NOFAX_REQUEST_ALREADY_EXISTS/
  );
  assert.equal(JSON.parse(await readFile(path, 'utf8')).decision, 'deny');
  assert.deepEqual(await loadRequest({ home: root, requestId: pending.requestId }), historical);
});

test('replayed request IDs cannot recreate a primary file when a terminal claim exists', async (t) => {
  const root = await home(t);
  await savePendingRequest({ home: root, request: pending });
  await resolveRequest({ home: root, requestId: pending.requestId, response: { decision: 'deny' } });
  const path = join(root, 'requests', `${pending.requestId}.json`);
  await unlink(path);

  await assert.rejects(
    savePendingRequest({ home: root, request: pending }),
    /NOFAX_REQUEST_ALREADY_EXISTS/
  );
  await assert.rejects(readFile(path, 'utf8'), { code: 'ENOENT' });
  const stored = await loadRequest({ home: root, requestId: pending.requestId });
  assert.equal(stored.status, 'resolved');
  assert.equal(stored.decision, 'deny');
});

test('a corrupt terminal sidecar prevents a replay even without a primary file', async (t) => {
  const root = await home(t);
  const directory = join(root, 'requests');
  await mkdir(directory);
  await writeFile(join(directory, `${pending.requestId}.terminal.json`), '{corrupt', 'utf8');

  await assert.rejects(
    savePendingRequest({ home: root, request: pending }),
    /NOFAX_REQUEST_TERMINAL_INVALID_JSON/
  );
  await assert.rejects(
    readFile(join(directory, `${pending.requestId}.json`), 'utf8'),
    { code: 'ENOENT' }
  );
});

test('oversized local request records fail closed across read, list and discard paths', async (t) => {
  const root = await home(t);
  await savePendingRequest({ home: root, request: pending });
  const path = join(root, 'requests', `${pending.requestId}.json`);
  const serialized = JSON.stringify(pending);
  await writeFile(path, serialized + ' '.repeat(64 * 1024 + 1 - Buffer.byteLength(serialized)), 'utf8');

  await assert.rejects(loadRequest({ home: root, requestId: pending.requestId }), /NOFAX_REQUEST_TOO_LARGE/);
  await assert.rejects(listPendingRequests({ home: root }), /NOFAX_REQUEST_TOO_LARGE/);
  await assert.rejects(discardPendingRequest({ home: root, requestId: pending.requestId }), /NOFAX_REQUEST_TOO_LARGE/);
  assert.equal((await readFile(path)).byteLength, 64 * 1024 + 1);
});

test('oversized terminal claims cannot be ignored or replaced by a pending record', async (t) => {
  const root = await home(t);
  await savePendingRequest({ home: root, request: pending });
  const terminal = { ...pending, status: 'resolved', resolvedAt: '2026-09-09T18:01:00.000Z', decision: 'deny' };
  const serialized = JSON.stringify(terminal);
  await writeFile(join(root, 'requests', `${pending.requestId}.terminal.json`),
    serialized + ' '.repeat(64 * 1024 + 1 - Buffer.byteLength(serialized)), 'utf8');

  await assert.rejects(loadRequest({ home: root, requestId: pending.requestId }), /NOFAX_REQUEST_TERMINAL_TOO_LARGE/);
  await assert.rejects(savePendingRequest({ home: root, request: pending }), /NOFAX_REQUEST_TERMINAL_TOO_LARGE/);
  await assert.rejects(discardPendingRequest({ home: root, requestId: pending.requestId }), /NOFAX_REQUEST_TERMINAL_TOO_LARGE/);
});

test('oversized new pending records are rejected before creating an unreadable record', async (t) => {
  const root = await home(t);
  const createdAt = '\u00a0'.repeat(35_000) + '2026-09-09 18:00:00Z';
  assert.ok(Number.isFinite(Date.parse(createdAt)));
  const request = { ...pending, createdAt };
  assert.ok(JSON.stringify(request).length < 64 * 1024);
  await assert.rejects(savePendingRequest({ home: root, request }), /NOFAX_REQUEST_TOO_LARGE/);
  await assert.rejects(loadRequest({ home: root, requestId: pending.requestId }), /NOFAX_REQUEST_NOT_FOUND/);
  assert.deepEqual(await savePendingRequest({ home: root, request: pending }), pending);
  assert.deepEqual(await loadRequest({ home: root, requestId: pending.requestId }), pending);
});

test('oversized terminal writes leave the pending record recoverable and accept the byte limit', async (t) => {
  const root = await home(t);
  await savePendingRequest({ home: root, request: pending });
  const resolvedAt = '2026-09-09 18:01:00Z';
  const terminal = { ...pending, status: 'resolved', resolvedAt, decision: 'deny' };
  const padding = 64 * 1024 - Buffer.byteLength(JSON.stringify(terminal, null, 2) + '\n');
  const atLimit = ' '.repeat(padding) + resolvedAt;
  await assert.rejects(resolveRequest({
    home: root, requestId: pending.requestId, response: { decision: 'deny' }, resolvedAt: ' ' + atLimit
  }), /NOFAX_REQUEST_TERMINAL_TOO_LARGE/);
  assert.deepEqual(await loadRequest({ home: root, requestId: pending.requestId }), pending);
  assert.deepEqual(await resolveRequest({
    home: root, requestId: pending.requestId, response: { decision: 'deny' }, resolvedAt: atLimit
  }), { ...terminal, resolvedAt: atLimit });
  assert.equal((await readFile(join(root, 'requests', `${pending.requestId}.terminal.json`))).byteLength, 64 * 1024);
  assert.deepEqual(await loadRequest({ home: root, requestId: pending.requestId }), { ...terminal, resolvedAt: atLimit });
});

test('malformed UTF-8 in a pending record fails closed for read, list, and discard', async (t) => {
  const root = await home(t);
  await savePendingRequest({ home: root, request: pending });
  const path = join(root, 'requests', `${pending.requestId}.json`);
  const [before, after] = JSON.stringify({ ...pending, allowed: ['allow', 'den!y'] }).split('!');
  await writeFile(path, Buffer.concat([Buffer.from(before), Buffer.from([0xff]), Buffer.from(after)]));

  await assert.rejects(loadRequest({ home: root, requestId: pending.requestId }), /NOFAX_REQUEST_INVALID_UTF8/);
  await assert.rejects(listPendingRequests({ home: root }), /NOFAX_REQUEST_INVALID_UTF8/);
  await assert.rejects(discardPendingRequest({ home: root, requestId: pending.requestId }), /NOFAX_REQUEST_INVALID_UTF8/);
  assert.equal((await readFile(path)).includes(0xff), true);
});

test('malformed UTF-8 in a terminal claim cannot be treated as a human decision', async (t) => {
  const root = await home(t);
  await savePendingRequest({ home: root, request: pending });
  const terminal = {
    ...pending, status: 'resolved', resolvedAt: '2026-09-09T18:01:00.000Z',
    decision: 'deny', text: 'human!reply'
  };
  const path = join(root, 'requests', `${pending.requestId}.terminal.json`);
  const [before, after] = JSON.stringify(terminal).split('!');
  await writeFile(path, Buffer.concat([Buffer.from(before), Buffer.from([0xff]), Buffer.from(after)]));

  await assert.rejects(loadRequest({ home: root, requestId: pending.requestId }), /NOFAX_REQUEST_TERMINAL_INVALID_UTF8/);
  await assert.rejects(savePendingRequest({ home: root, request: pending }), /NOFAX_REQUEST_TERMINAL_INVALID_UTF8/);
});

test('local request record at the 64 KiB byte boundary still loads', async (t) => {
  const root = await home(t);
  await savePendingRequest({ home: root, request: pending });
  const serialized = JSON.stringify(pending);
  await writeFile(join(root, 'requests', `${pending.requestId}.json`),
    serialized + ' '.repeat(64 * 1024 - Buffer.byteLength(serialized)), 'utf8');
  assert.deepEqual(await loadRequest({ home: root, requestId: pending.requestId }), pending);
});

test('concurrent saves of the same request ID retain exactly one immutable record', async (t) => {
  const root = await home(t);
  const first = pending;
  const second = { ...pending, createdAt: '2026-09-09T18:01:00.000Z' };
  const outcomes = await Promise.allSettled([
    savePendingRequest({ home: root, request: first }),
    savePendingRequest({ home: root, request: second })
  ]);
  const successes = outcomes.filter((outcome) => outcome.status === 'fulfilled');
  const failures = outcomes.filter((outcome) => outcome.status === 'rejected');
  assert.equal(successes.length, 1);
  assert.equal(failures.length, 1);
  assert.match(failures[0].reason.message, /NOFAX_REQUEST_ALREADY_EXISTS/);
  assert.deepEqual(await loadRequest({ home: root, requestId: pending.requestId }), successes[0].value);
});

test('a pre-existing temporary hardlink cannot overwrite another file or create a request', async (t) => {
  const root = await home(t);
  const directory = join(root, 'requests');
  await mkdir(directory);
  const primary = join(directory, `${pending.requestId}.json`);
  const temporary = `${primary}.tmp-${process.pid}-2`;
  const unrelated = join(root, 'unrelated.json');
  await writeFile(unrelated, 'keep this content', 'utf8');
  await link(unrelated, temporary);

  const originalRandom = Math.random;
  Math.random = () => 0.125;
  try {
    await assert.rejects(savePendingRequest({ home: root, request: pending }), { code: 'EEXIST' });
  } finally {
    Math.random = originalRandom;
  }

  assert.equal(await readFile(unrelated, 'utf8'), 'keep this content');
  assert.equal(await readFile(temporary, 'utf8'), 'keep this content');
  await assert.rejects(readFile(primary, 'utf8'), { code: 'ENOENT' });
});

test('request filename and stored requestId must match before returning a pending request', async (t) => {
  const root = await home(t);
  await savePendingRequest({ home: root, request: pending });
  await writeFile(join(root, 'requests', `${pending.requestId}.json`), JSON.stringify({
    ...pending,
    requestId: 'nfx_abcdefghijklmnopqrstuvw9'
  }), 'utf8');

  await assert.rejects(
    loadRequest({ home: root, requestId: pending.requestId }),
    /NOFAX_REQUEST_ID_MISMATCH/
  );
});

test('a terminal sidecar for another requestId cannot authorize the requested ID', async (t) => {
  const root = await home(t);
  await savePendingRequest({ home: root, request: pending });
  await writeFile(join(root, 'requests', `${pending.requestId}.terminal.json`), JSON.stringify({
    ...pending,
    requestId: 'nfx_abcdefghijklmnopqrstuvw9',
    status: 'resolved',
    resolvedAt: '2026-09-09T18:01:00.000Z',
    decision: 'allow'
  }), 'utf8');

  await assert.rejects(
    loadRequest({ home: root, requestId: pending.requestId }),
    /NOFAX_REQUEST_ID_MISMATCH/
  );
  await assert.rejects(
    resolveRequestWithClaim({ home: root, requestId: pending.requestId, response: { decision: 'deny' } }),
    /NOFAX_REQUEST_ID_MISMATCH/
  );
});

test('a terminal claim dated before request creation cannot authorize an action', async (t) => {
  const root = await home(t);
  await savePendingRequest({ home: root, request: pending });
  const path = join(root, 'requests', `${pending.requestId}.terminal.json`);
  const invalid = {
    ...pending,
    status: 'resolved',
    resolvedAt: '2026-09-09T17:59:59.000Z',
    decision: 'allow'
  };
  await writeFile(path, JSON.stringify(invalid), 'utf8');

  await assert.rejects(loadRequest({ home: root, requestId: pending.requestId }), /NOFAX_REQUEST_RESOLVED_AT_INVALID/);
  await assert.rejects(savePendingRequest({ home: root, request: pending }), /NOFAX_REQUEST_RESOLVED_AT_INVALID/);
  await assert.rejects(
    resolveRequestWithClaim({ home: root, requestId: pending.requestId, response: { decision: 'deny' } }),
    /NOFAX_REQUEST_RESOLVED_AT_INVALID/
  );
  assert.equal(JSON.parse(await readFile(path, 'utf8')).decision, 'allow');
});

test('legacy resolved projection dated before creation is rejected', async (t) => {
  const root = await home(t);
  await savePendingRequest({ home: root, request: pending });
  await writeFile(join(root, 'requests', `${pending.requestId}.json`), JSON.stringify({
    ...pending,
    status: 'resolved',
    resolvedAt: '2026-09-09T17:59:59.000Z',
    decision: 'allow'
  }), 'utf8');

  await assert.rejects(loadRequest({ home: root, requestId: pending.requestId }), /NOFAX_REQUEST_RESOLVED_AT_INVALID/);
});

test('ISO request creation rejects impossible calendar days instead of normalizing them', async (t) => {
  const root = await home(t);
  const invalidDays = [
    '2026-02-30T18:00:00.000Z', '2026-04-31T18:00:00.000Z',
    '2026-02-30t18:00:00z', '2026-04-31 18:00:00Z',
    '+002026-02-30T18:00:00Z', ' 2026-02-30 '
  ];
  for (const createdAt of invalidDays) {
    await assert.rejects(
      savePendingRequest({ home: root, request: { ...pending, createdAt } }),
      /NOFAX_REQUEST_CREATED_AT_INVALID/
    );
  }
  await savePendingRequest({ home: root, request: pending });
  const path = join(root, 'requests', `${pending.requestId}.json`);
  for (const createdAt of invalidDays) {
    await writeFile(path, JSON.stringify({ ...pending, createdAt }), 'utf8');
    await assert.rejects(loadRequest({ home: root, requestId: pending.requestId }), /NOFAX_REQUEST_CREATED_AT_INVALID/);
  }
});

test('ISO terminal dates reject calendar overflow but accept a genuine leap day', async (t) => {
  const root = await home(t);
  await savePendingRequest({ home: root, request: pending });
  for (const resolvedAt of ['2026-09-31T18:01:00.000Z', '2026-09-31t18:01:00z', '2026-09-31 18:01:00Z', '+002026-09-31T18:01:00Z']) {
    await assert.rejects(
      resolveRequest({ home: root, requestId: pending.requestId, response: { decision: 'deny' }, resolvedAt }),
      /NOFAX_REQUEST_RESOLVED_AT_INVALID/
    );
    assert.equal((await loadRequest({ home: root, requestId: pending.requestId })).status, 'pending');
  }

  const leapRoot = await home(t);
  const leapRequest = { ...pending, createdAt: '2024-02-28T18:00:00.000Z' };
  await savePendingRequest({ home: leapRoot, request: leapRequest });
  const resolved = await resolveRequest({
    home: leapRoot, requestId: pending.requestId, response: { decision: 'deny' }, resolvedAt: '2024-02-29T18:01:00.000Z'
  });
  assert.equal(resolved.decision, 'deny');
});

test('valid calendar variants and legacy timestamp formats remain readable', async (t) => {
  for (const createdAt of [
    '2024-02-29t18:00:00z', '2024-02-29 18:00:00Z', '+002024-02-29T18:00:00Z',
    ' 2024-02-29 ', 'Thu, 29 Feb 2024 18:00:00 GMT'
  ]) {
    const root = await home(t);
    const request = { ...pending, createdAt };
    await savePendingRequest({ home: root, request });
    assert.deepEqual(await loadRequest({ home: root, requestId: pending.requestId }), request);
  }
});

test('discardPendingRequest removes only unresolved pending state', async (t) => {
  const root = await home(t);
  await savePendingRequest({ home: root, request: pending });
  assert.equal(await discardPendingRequest({ home: root, requestId: pending.requestId }), true);
  await assert.rejects(() => loadRequest({ home: root, requestId: pending.requestId }), /NOFAX_REQUEST_NOT_FOUND/);
  assert.equal(await discardPendingRequest({ home: root, requestId: pending.requestId }), false);
});

test('discardPendingRequest never removes a terminal winner', async (t) => {
  const root = await home(t);
  await savePendingRequest({ home: root, request: pending });
  await resolveRequest({
    home: root,
    requestId: pending.requestId,
    response: { decision: 'allow' },
    resolvedAt: '2026-09-09T18:01:00.000Z'
  });

  assert.equal(await discardPendingRequest({ home: root, requestId: pending.requestId }), false);
  const stored = await loadRequest({ home: root, requestId: pending.requestId });
  assert.equal(stored.status, 'resolved');
  assert.equal(stored.decision, 'allow');
});

test('pending requests preserve optional notification transport affinity', async (t) => {
  const root = await home(t);
  const request = {
    ...pending,
    requestId: 'nfx_abcdefghijklmnopqrstuvw8',
    server: 'https://ntfy.example/',
    topic: 'nofax_affinity_abcdefghijklmnopqrstuvwxyz'
  };

  const saved = await savePendingRequest({ home: root, request });
  assert.equal(saved.server, 'https://ntfy.example');
  assert.equal(saved.topic, request.topic);
  assert.deepEqual(await loadRequest({ home: root, requestId: request.requestId }), saved);

  const resolved = await resolveRequest({
    home: root,
    requestId: request.requestId,
    response: { decision: 'allow' },
    resolvedAt: '2026-09-09T18:01:00.000Z'
  });
  assert.equal(resolved.server, 'https://ntfy.example');
  assert.equal(resolved.topic, request.topic);
});

test('new pending requests reject guessable affinity topics without invalidating legacy records', async (t) => {
  const root = await home(t);
  const weakTopic = 'abcdefgh'.repeat(3);
  const request = {
    ...pending,
    requestId: 'nfx_abcdefghijklmnopqrstuvw9',
    server: 'https://ntfy.example',
    topic: weakTopic
  };

  await assert.rejects(
    savePendingRequest({ home: root, request }),
    /NOFAX_TOPIC_INVALID/
  );

  // A previously stored human decision still needs to be readable, even if
  // its historic phone topic no longer meets today's creation requirements.
  const requestsRoot = join(root, 'requests');
  await mkdir(requestsRoot, { recursive: true });
  await writeFile(join(requestsRoot, `${request.requestId}.terminal.json`), JSON.stringify({
    ...request,
    status: 'resolved',
    resolvedAt: '2026-09-09T18:01:00.000Z',
    decision: 'deny'
  }));
  const historic = await loadRequest({ home: root, requestId: request.requestId });
  assert.equal(historic.topic, weakTopic);
  assert.equal(historic.decision, 'deny');
});

test('pending request transport affinity is either complete or absent for legacy compatibility', async (t) => {
  const root = await home(t);
  await assert.rejects(
    savePendingRequest({ home: root, request: { ...pending, server: 'https://ntfy.example' } }),
    /NOFAX_REQUEST_TRANSPORT_INVALID/
  );
  await assert.rejects(
    savePendingRequest({ home: root, request: { ...pending, topic: 'nofax_affinity_abcdefghijklmnopqrstuvwxyz' } }),
    /NOFAX_REQUEST_TRANSPORT_INVALID/
  );

  await savePendingRequest({ home: root, request: pending });
  assert.deepEqual(await loadRequest({ home: root, requestId: pending.requestId }), pending);
});

test('first terminal response wins', async (t) => {
  const root = await home(t);
  await savePendingRequest({ home: root, request: pending });
  const first = await resolveRequest({ home: root, requestId: pending.requestId, response: { decision: 'allow' }, resolvedAt: '2026-09-09T18:01:00.000Z' });
  const second = await resolveRequest({ home: root, requestId: pending.requestId, response: { decision: 'deny' }, resolvedAt: '2026-09-09T18:02:00.000Z' });
  assert.equal(first.decision, 'allow');
  assert.equal(second.decision, 'allow');
});

test('concurrent contradictory terminal responses converge on one durable winner', async (t) => {
  const root = await home(t);
  await savePendingRequest({ home: root, request: pending });
  const [first, second] = await Promise.all([
    resolveRequest({ home: root, requestId: pending.requestId, response: { decision: 'allow' }, resolvedAt: '2026-09-09T18:01:00.000Z' }),
    resolveRequest({ home: root, requestId: pending.requestId, response: { decision: 'deny' }, resolvedAt: '2026-09-09T18:02:00.000Z' })
  ]);
  const stored = await loadRequest({ home: root, requestId: pending.requestId });
  assert.equal(first.decision, second.decision);
  assert.equal(stored.decision, first.decision);
  assert.equal(['allow', 'deny'].includes(stored.decision), true);
});

test('terminal claim reports exactly one winning resolver', async (t) => {
  const root = await home(t);
  await savePendingRequest({ home: root, request: pending });
  const [first, second] = await Promise.all([
    resolveRequestWithClaim({ home: root, requestId: pending.requestId, response: { decision: 'allow' }, resolvedAt: '2026-09-09T18:01:00.000Z' }),
    resolveRequestWithClaim({ home: root, requestId: pending.requestId, response: { decision: 'allow' }, resolvedAt: '2026-09-09T18:02:00.000Z' })
  ]);

  assert.equal(Number(first.claimed) + Number(second.claimed), 1);
  assert.equal(first.request.decision, 'allow');
  assert.equal(second.request.decision, 'allow');
});

test('non-choice refine terminal responses require refinement text', async (t) => {
  const root = await home(t);
  const refinementPending = {
    ...pending,
    kind: 'refinement',
    allowed: ['refine']
  };
  await savePendingRequest({ home: root, request: refinementPending });

  await assert.rejects(
    resolveRequest({
      home: root,
      requestId: refinementPending.requestId,
      response: { decision: 'refine' },
      resolvedAt: '2026-09-09T18:01:00.000Z'
    }),
    /NOFAX_REQUEST_TEXT_INVALID/
  );

  const choicePending = {
    ...pending,
    requestId: 'nfx_abcdefghijklmnopqrstuvwy',
    kind: 'choice',
    allowed: ['refine']
  };
  await savePendingRequest({ home: root, request: choicePending });
  const choice = await resolveRequest({
    home: root,
    requestId: choicePending.requestId,
    response: { decision: 'refine' },
    resolvedAt: '2026-09-09T18:01:00.000Z'
  });
  assert.equal(choice.decision, 'refine');
  assert.equal('text' in choice, false);
});

test('direct refinement resolution visibly marks bounded text', async (t) => {
  const root = await home(t);
  const refinementPending = {
    ...pending,
    requestId: 'nfx_abcdefghijklmnopqrstuvw7',
    kind: 'refinement',
    allowed: ['refine']
  };
  await savePendingRequest({ home: root, request: refinementPending });

  const result = await resolveRequest({
    home: root,
    requestId: refinementPending.requestId,
    response: { decision: 'refine', text: 'x'.repeat(1987) + '\u{1F600}' + 'z'.repeat(30) },
    resolvedAt: '2026-09-09T18:01:00.000Z'
  });

  assert.equal(result.text.length <= 2000, true);
  assert.equal(Buffer.from(result.text, 'utf8').toString('utf8'), result.text);
  assert.match(result.text, /…\[truncated\]$/);
});

test('durable refinement bounds preserve complete graphemes on claim and reload', async (t) => {
  const marker = '\u2026[truncated]';
  for (const [grapheme, remaining] of [
    ['e\u0301', 1],
    ['\u{1f1f8}\u{1f1ee}', 2],
    ['\u{1f469}\u200d\u{1f4bb}', 2],
    ['\u{1f44d}\u{1f3fd}', 2]
  ]) {
    const root = await home(t);
    const request = { ...pending, kind: 'refinement', allowed: ['refine'] };
    const prefix = 'x'.repeat(2000 - marker.length - remaining);
    await savePendingRequest({ home: root, request });
    const resolved = await resolveRequest({
      home: root,
      requestId: request.requestId,
      response: { decision: 'refine', text: prefix + grapheme + 'z'.repeat(30) },
      resolvedAt: '2026-09-09T18:01:00.000Z'
    });
    assert.equal(resolved.text, prefix + marker);
    assert.deepEqual(await loadRequest({ home: root, requestId: request.requestId }), resolved);
  }
});

test('durable refinements reject malformed UTF-16 before claim and on legacy read', async (t) => {
  const root = await home(t);
  const request = { ...pending, kind: 'refinement', allowed: ['refine'] };
  const resolvedAt = '2026-09-09T18:01:00.000Z';
  await savePendingRequest({ home: root, request });

  for (const surrogate of ['\ud800', '\udc00']) {
    const text = `human${surrogate}`;
    await assert.rejects(
      resolveRequest({ home: root, requestId: request.requestId, response: { decision: 'refine', text }, resolvedAt }),
      /NOFAX_REQUEST_TEXT_INVALID/
    );
    assert.equal((await loadRequest({ home: root, requestId: request.requestId })).status, 'pending');

    const terminal = { ...request, status: 'resolved', resolvedAt, decision: 'refine', text };
    const path = join(root, 'requests', `${request.requestId}.terminal.json`);
    await writeFile(path, JSON.stringify(terminal), 'utf8');
    await assert.rejects(loadRequest({ home: root, requestId: request.requestId }), /NOFAX_REQUEST_TEXT_INVALID/);
    await unlink(path);
  }

  const valid = await resolveRequest({
    home: root,
    requestId: request.requestId,
    response: { decision: 'refine', text: 'Human says \u{1f600}' },
    resolvedAt
  });
  assert.equal(valid.text, 'Human says \u{1f600}');
});

test('non-refinement terminal decisions reject unexpected private text', async (t) => {
  const root = await home(t);
  await savePendingRequest({ home: root, request: pending });
  await assert.rejects(
    resolveRequest({
      home: root,
      requestId: pending.requestId,
      response: { decision: 'allow', text: 'unexpected private content' },
      resolvedAt: '2026-09-09T18:01:00.000Z'
    }),
    /NOFAX_REQUEST_TEXT_INVALID/
  );
  assert.equal((await loadRequest({ home: root, requestId: pending.requestId })).status, 'pending');

  const corruptLegacy = {
    ...pending,
    status: 'resolved',
    resolvedAt: '2026-09-09T18:01:00.000Z',
    decision: 'deny',
    text: 'unexpected private content'
  };
  await writeFile(join(root, 'requests', `${pending.requestId}.terminal.json`),
    `${JSON.stringify(corruptLegacy)}\n`, 'utf8');
  await assert.rejects(
    loadRequest({ home: root, requestId: pending.requestId }),
    /NOFAX_REQUEST_TEXT_INVALID/
  );
});

test('a choice named refine cannot persist or expose private refinement text', async (t) => {
  const root = await home(t);
  const request = { ...pending, kind: 'choice', allowed: ['refine', 'skip'] };
  const resolvedAt = '2026-09-09T18:01:00.000Z';
  const response = { decision: 'refine', text: 'unexpected private content' };
  await savePendingRequest({ home: root, request });

  await assert.rejects(
    resolveRequest({ home: root, requestId: request.requestId, response, resolvedAt }),
    /NOFAX_REQUEST_TEXT_INVALID/
  );
  assert.deepEqual(await loadRequest({ home: root, requestId: request.requestId }), request);

  const corrupt = { ...request, status: 'resolved', resolvedAt, ...response };
  const projection = join(root, 'requests', `${request.requestId}.json`);
  const terminal = join(root, 'requests', `${request.requestId}.terminal.json`);
  await writeFile(terminal, JSON.stringify(corrupt), 'utf8');
  await assert.rejects(loadRequest({ home: root, requestId: request.requestId }), /NOFAX_REQUEST_TEXT_INVALID/);
  await unlink(terminal);
  await writeFile(projection, JSON.stringify(corrupt), 'utf8');
  await assert.rejects(loadRequest({ home: root, requestId: request.requestId }), /NOFAX_REQUEST_TEXT_INVALID/);
  await writeFile(projection, JSON.stringify(request), 'utf8');

  const valid = await resolveRequest({
    home: root, requestId: request.requestId, response: { decision: 'refine' }, resolvedAt
  });
  assert.equal(valid.decision, 'refine');
  assert.equal('text' in valid, false);
});

test('terminal resolution keeps the original projection pending and persists the sidecar winner', async (t) => {
  const root = await home(t);
  await savePendingRequest({ home: root, request: pending });
  const result = await resolveRequest({
    home: root,
    requestId: pending.requestId,
    response: { decision: 'allow' },
    resolvedAt: '2026-09-09T18:01:00.000Z'
  });

  const projection = JSON.parse(await readFile(join(root, 'requests', `${pending.requestId}.json`), 'utf8'));
  const terminal = JSON.parse(await readFile(join(root, 'requests', `${pending.requestId}.terminal.json`), 'utf8'));
  assert.equal(projection.status, 'pending');
  assert.equal(terminal.status, 'resolved');
  assert.equal(terminal.decision, 'allow');
  assert.equal(result.decision, 'allow');
  assert.equal((await loadRequest({ home: root, requestId: pending.requestId })).decision, 'allow');
});

test('historical resolved main files still load when no terminal sidecar exists', async (t) => {
  const root = await home(t);
  await savePendingRequest({ home: root, request: pending });
  const historical = {
    ...pending,
    status: 'resolved',
    resolvedAt: '2026-09-09T18:01:00.000Z',
    decision: 'deny'
  };
  await writeFile(
    join(root, 'requests', `${pending.requestId}.json`),
    `${JSON.stringify(historical, null, 2)}\n`,
    'utf8'
  );
  assert.equal((await loadRequest({ home: root, requestId: pending.requestId })).decision, 'deny');
});

test('terminal claim remains authoritative if the main request projection is still pending', async (t) => {
  const root = await home(t);
  await savePendingRequest({ home: root, request: pending });
  const terminal = {
    ...pending,
    status: 'resolved',
    resolvedAt: '2026-09-09T18:01:00.000Z',
    decision: 'deny'
  };
  await writeFile(
    join(root, 'requests', `${pending.requestId}.terminal.json`),
    `${JSON.stringify(terminal, null, 2)}\n`,
    'utf8'
  );

  const loaded = await loadRequest({ home: root, requestId: pending.requestId });
  assert.equal(loaded.status, 'resolved');
  assert.equal(loaded.decision, 'deny');
  assert.deepEqual(await listPendingRequests({ home: root }), []);
});

test('pending list is bounded and excludes resolved requests', async (t) => {
  const root = await home(t);
  for (let i = 0; i < 3; i += 1) {
    await savePendingRequest({ home: root, request: { ...pending, requestId: `nfx_abcdefghijklmnopqrstuvw${i}` } });
  }
  await resolveRequest({ home: root, requestId: 'nfx_abcdefghijklmnopqrstuvw0', response: { decision: 'deny' }, resolvedAt: '2026-09-09T18:02:00.000Z' });
  const list = await listPendingRequests({ home: root, limit: 1 });
  assert.equal(list.length, 1);
  assert.equal(list[0].status, 'pending');
});

test('pending list keeps the newest requests when the bounded limit is reached', async (t) => {
  const root = await home(t);
  const olderIds = [];
  for (let i = 0; i < 20; i += 1) {
    const requestId = `nfx_z${String(i).padStart(2, '0')}${'x'.repeat(21)}`;
    olderIds.push(requestId);
    await savePendingRequest({
      home: root,
      request: {
        ...pending,
        requestId,
        createdAt: `2026-09-09T18:${String(i).padStart(2, '0')}:00.000Z`
      }
    });
  }
  const newestId = `nfx_A00${'y'.repeat(21)}`;
  await savePendingRequest({
    home: root,
    request: { ...pending, requestId: newestId, createdAt: '2026-09-09T19:00:00.000Z' }
  });

  const list = await listPendingRequests({ home: root, limit: 20 });
  assert.equal(list.length, 20);
  assert.equal(list[0].requestId, newestId);
  assert.equal(list.some((request) => request.requestId === newestId), true);
  assert.equal(list.some((request) => request.requestId === olderIds[0]), false);
});

test('pending list streams a large directory, preserves tie ordering and checks older corrupt files', async (t) => {
  const root = await home(t);
  const base = Date.parse('2026-09-09T18:00:00.000Z');
  const requestIdFor = (index) => `nfx_${String(index).padStart(3, '0')}${'x'.repeat(21)}`;
  for (let index = 0; index < 140; index += 1) {
    await savePendingRequest({
      home: root,
      request: {
        ...pending,
        requestId: requestIdFor(index),
        createdAt: new Date(base + Math.floor(index / 2) * 60000).toISOString()
      }
    });
  }
  await resolveRequest({ home: root, requestId: requestIdFor(139), response: { decision: 'deny' } });
  const latest = await listPendingRequests({ home: root, limit: 3 });
  assert.deepEqual(latest.map((request) => request.requestId), [138, 137, 136].map(requestIdFor));

  await writeFile(join(root, 'requests', `${requestIdFor(0)}.json`), '{invalid-json', 'utf8');
  await assert.rejects(listPendingRequests({ home: root, limit: 1 }), /NOFAX_REQUEST_INVALID_JSON/);
});

test('pending list fails closed when a valid request file is corrupted', async (t) => {
  const root = await home(t);
  await savePendingRequest({ home: root, request: pending });
  await writeFile(
    join(root, 'requests', `${pending.requestId}.json`),
    '{not-json\n',
    'utf8'
  );

  await assert.rejects(
    listPendingRequests({ home: root }),
    /NOFAX_REQUEST_INVALID_JSON/
  );
});

test('durable allowed values reject whitespace-only decisions', async (t) => {
  const root = await home(t);
  await assert.rejects(
    savePendingRequest({
      home: root,
      request: { ...pending, allowed: ['   '] }
    }),
    /NOFAX_REQUEST_ALLOWED_INVALID/
  );
});

test('durable allowed values reject duplicates after normalization', async (t) => {
  const root = await home(t);
  await assert.rejects(
    savePendingRequest({
      home: root,
      request: { ...pending, kind: 'choice', allowed: ['ship', ' ship '] }
    }),
    /NOFAX_REQUEST_ALLOWED_INVALID/
  );
});

test('sparse allow-lists cannot create unreadable durable request records', async (t) => {
  const root = await home(t);
  const sparseApproval = ['allow', 'deny'];
  sparseApproval.length = 3;
  const inherited = new Array(1);
  Object.setPrototypeOf(inherited, Object.assign(Object.create(Array.prototype), { 0: 'ship' }));
  for (const invalid of [
    { kind: 'choice', allowed: new Array(1) },
    { kind: 'approval', allowed: sparseApproval },
    { kind: 'choice', allowed: inherited }
  ]) {
    await assert.rejects(
      savePendingRequest({ home: root, request: { ...pending, ...invalid } }),
      /NOFAX_REQUEST_ALLOWED_INVALID/
    );
    await assert.rejects(readFile(join(root, 'requests', `${pending.requestId}.json`)), { code: 'ENOENT' });
  }
  await savePendingRequest({ home: root, request: pending });
  assert.deepEqual(await loadRequest({ home: root, requestId: pending.requestId }), pending);
});

test('durable authority is derived from indexed entries, not a custom iterator', async (t) => {
  const root = await home(t);
  const allowed = ['allow', 'deny'];
  allowed[Symbol.iterator] = function* () { yield 'allow'; yield 'deny'; yield 'refine'; };
  await savePendingRequest({ home: root, request: { ...pending, allowed } });
  const stored = await loadRequest({ home: root, requestId: pending.requestId });
  assert.deepEqual(stored.allowed, ['allow', 'deny']);
  await assert.rejects(resolveRequest({ home: root, requestId: pending.requestId,
    response: { decision: 'refine', text: 'Not an explicit choice' } }), /NOFAX_REQUEST_DECISION_INVALID/);
});

test('durable choice allow-lists reject malformed UTF-16 on write and legacy read', async (t) => {
  const root = await home(t);
  const file = join(root, 'requests', `${pending.requestId}.json`);
  for (const loneSurrogate of ['\ud800', '\udc00']) {
    const request = { ...pending, kind: 'choice', allowed: [`ship${loneSurrogate}`] };
    await assert.rejects(
      savePendingRequest({ home: root, request }),
      /NOFAX_REQUEST_ALLOWED_INVALID/
    );
    await mkdir(join(root, 'requests'), { recursive: true });
    await writeFile(file, JSON.stringify(request), 'utf8');
    await assert.rejects(
      loadRequest({ home: root, requestId: pending.requestId }),
      /NOFAX_REQUEST_ALLOWED_INVALID/
    );
  }
});

test('durable allowed values normalize surrounding whitespace before persistence and resolution', async (t) => {
  const root = await home(t);
  const request = {
    ...pending,
    requestId: 'nfx_abcdefghijklmnopqrstuvw9',
    kind: 'choice',
    allowed: [' allow ', ' deny ']
  };

  const saved = await savePendingRequest({ home: root, request });
  assert.deepEqual(saved.allowed, ['allow', 'deny']);
  assert.deepEqual((await loadRequest({ home: root, requestId: request.requestId })).allowed, ['allow', 'deny']);

  const resolved = await resolveRequest({
    home: root,
    requestId: request.requestId,
    response: { decision: 'allow' },
    resolvedAt: '2026-09-09T18:01:00.000Z'
  });
  assert.equal(resolved.decision, 'allow');
});

test('direct terminal responses normalize surrounding whitespace before allowed-value matching', async (t) => {
  const root = await home(t);
  const request = {
    ...pending,
    requestId: 'nfx_abcdefghijklmnopqrstuvw8',
    kind: 'choice'
  };
  await savePendingRequest({ home: root, request });

  const resolved = await resolveRequest({
    home: root,
    requestId: request.requestId,
    response: { decision: ' allow ' },
    resolvedAt: '2026-09-09T18:01:00.000Z'
  });

  assert.equal(resolved.decision, 'allow');
});
