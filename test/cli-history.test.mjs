import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runCli } from '../src/cli.mjs';
import { savePendingRequest, resolveRequest, listPendingRequests, listRequestHistory } from '../src/requests.mjs';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/nofax.mjs', import.meta.url));

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'nofax-history-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const requests = [
    { requestId: 'nfx_aaaaaaaaaaaaaaaaaaaaaaaa', kind: 'approval', allowed: ['allow', 'deny'], createdAt: '2026-09-09T18:00:00.000Z' },
    { requestId: 'nfx_bbbbbbbbbbbbbbbbbbbbbbbb', kind: 'refinement', allowed: ['refine'], createdAt: '2026-09-09T19:00:00.000Z' },
    { requestId: 'nfx_cccccccccccccccccccccccc', kind: 'choice', allowed: ['private choice'], createdAt: '2026-09-09T20:00:00.000Z' }
  ];
  for (const request of requests) {
    await savePendingRequest({ home, request: {
      ...request, version: 1, status: 'pending',
      responseTopic: 'nofax_r_abcdefghijklmnopqrstuvwxyz123456'
    } });
  }
  await resolveRequest({ home, requestId: requests[0].requestId,
    response: { decision: 'deny' }, resolvedAt: '2026-09-09T18:01:00.000Z' });
  await resolveRequest({ home, requestId: requests[1].requestId,
    response: { decision: 'refine', text: 'private human text' }, resolvedAt: '2026-09-09T19:01:00.000Z' });
  // The terminal claim remains authoritative even if the original record is absent.
  await unlink(join(home, 'requests', requests[1].requestId + '.json'));
  return { home, requests };
}

async function invoke(home, ...args) {
  return exec(process.execPath, [cli, ...args], { env: { ...process.env, NOFAX_HOME: home } });
}

test('request-history discovers recent pending and resolved IDs without exposing decisions or changing files', async (t) => {
  const { home, requests } = await fixture(t);
  const dir = join(home, 'requests');
  const snapshot = async () => Promise.all((await readdir(dir)).sort().map(async (name) =>
    [name, await readFile(join(dir, name), 'utf8')]));
  const before = await snapshot();
  const { stdout, stderr } = await invoke(home, 'request-history');
  assert.equal(stderr, '');
  assert.deepEqual(JSON.parse(stdout), { requests: [
    { requestId: requests[2].requestId, kind: 'choice', status: 'pending', createdAt: requests[2].createdAt },
    { requestId: requests[1].requestId, kind: 'refinement', status: 'resolved', createdAt: requests[1].createdAt, resolvedAt: '2026-09-09T19:01:00.000Z' },
    { requestId: requests[0].requestId, kind: 'approval', status: 'resolved', createdAt: requests[0].createdAt, resolvedAt: '2026-09-09T18:01:00.000Z' }
  ] });
  assert.deepEqual(JSON.parse((await invoke(home, 'request-history', '--limit', '2')).stdout).requests.map(r => r.requestId),
    [requests[2].requestId, requests[1].requestId]);
  assert.deepEqual(JSON.parse((await invoke(home, 'pending')).stdout).requests.map(r => r.requestId), [requests[2].requestId]);
  assert.deepEqual(await listRequestHistory({ home }), JSON.parse(stdout).requests);
  assert.deepEqual(JSON.parse((await invoke(home, 'request-history', '--kind', 'approval', '--status', 'resolved', '--limit', '1')).stdout).requests,
    [JSON.parse(stdout).requests[2]]);
  assert.deepEqual(await listRequestHistory({ home, status: 'resolved', limit: 1 }), [JSON.parse(stdout).requests[1]]);
  assert.deepEqual(await listRequestHistory({ home, kind: 'choice', status: 'resolved' }), []);
  assert.deepEqual(await listRequestHistory({ home, status: 'pending', limit: 1 }), [JSON.parse(stdout).requests[0]]);
  const window = { since: '2026-09-09T18:00:00Z', before: '2026-09-09T20:00:00.000Z' };
  assert.deepEqual(await listRequestHistory({ home, ...window, limit: 1 }), [JSON.parse(stdout).requests[1]]);
  assert.deepEqual(JSON.parse((await invoke(home, 'request-history', '--since', window.since,
    '--before', window.before, '--status', 'resolved', '--limit', '2')).stdout).requests,
    JSON.parse(stdout).requests.slice(1));
  assert.deepEqual(await listRequestHistory({ home, since: window.before }), [JSON.parse(stdout).requests[0]]);
  assert.deepEqual(await listRequestHistory({ home, before: window.since }), []);
  assert.deepEqual((await listPendingRequests({ home, includeResolved: true })).map(r => r.requestId),
    [requests[2].requestId]);
  assert.match((await invoke(home, '--help')).stdout, /request-history \[--limit N\] \[--kind approval\|choice\|refinement\] \[--status pending\|resolved\] \[--since UTC\] \[--before UTC\]/);
  assert.deepEqual(await snapshot(), before);
  assert.deepEqual(await readdir(home), ['requests']);
});

test('resolution-time history finds an older request answered recently without granting authority', async (t) => {
  const { home, requests } = await fixture(t);
  const older = { requestId: 'nfx_dddddddddddddddddddddddd', kind: 'approval',
    createdAt: '2026-09-09T17:00:00.000Z' };
  await savePendingRequest({ home, request: { ...older, version: 1, status: 'pending',
    allowed: ['allow', 'deny'], responseTopic: 'nofax_r_abcdefghijklmnopqrstuvwxyz123456' } });
  await resolveRequest({ home, requestId: older.requestId, response: { decision: 'deny' },
    resolvedAt: '2026-09-09T21:00:00.000Z' });
  const directory = join(home, 'requests');
  const snapshot = async () => Promise.all((await readdir(directory)).sort().map(async (name) =>
    [name, await readFile(join(directory, name), 'utf8')]));
  const before = await snapshot();
  const expected = { ...older, status: 'resolved', resolvedAt: '2026-09-09T21:00:00.000Z' };
  const window = { timeField: 'resolved', since: '2026-09-09T19:01:00Z', before: '2026-09-09T22:00:00Z' };
  assert.deepEqual(await listRequestHistory({ home, timeField: 'resolved', limit: 1 }), [expected]);
  assert.deepEqual(await listRequestHistory({ home, timeField: 'created' }), await listRequestHistory({ home }));
  assert.deepEqual(await listRequestHistory({ home, timeField: 'resolved', kind: 'choice' }), []);
  assert.match((await invoke(home, '--help')).stdout, /--time-field created\|resolved/);
  const result = await invoke(home, 'request-history', '--time-field', 'resolved', '--since', window.since,
    '--before', window.before, '--limit', '1');
  assert.deepEqual(JSON.parse(result.stdout), { requests: [expected] });
  assert.equal(result.stderr, '');
  const all = await listRequestHistory({ home, ...window });
  assert.deepEqual(all.map(r => r.requestId), [older.requestId, requests[1].requestId]);
  assert.deepEqual(await listRequestHistory({ home, timeField: 'resolved', before: expected.resolvedAt }),
    (await listRequestHistory({ home, timeField: 'resolved' })).slice(1));
  assert.deepEqual(await listPendingRequests({ home, timeField: 'resolved' }).then(records => records.map(r => r.requestId)),
    [requests[2].requestId]);
  assert.deepEqual(await snapshot(), before);
});

test('request-history validates corrupt terminal-only records even outside the output limit', async (t) => {
  const { home, requests } = await fixture(t);
  await writeFile(join(home, 'requests', requests[1].requestId + '.terminal.json'), '{invalid');
  await assert.rejects(invoke(home, 'request-history', '--kind', 'approval', '--before', '2026-09-09T19:00:00Z', '--limit', '1'), error => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, '');
    assert.match(error.stderr, /NOFAX_REQUEST_TERMINAL_INVALID_JSON/);
    return true;
  });
});

test('request-history rejects invalid limits before storage and returns empty for an uninitialized home', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-history-empty-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  assert.deepEqual(JSON.parse((await invoke(home, 'request-history')).stdout), { requests: [] });
  assert.deepEqual(await readdir(home), []);
  for (const args of [['--limit', '0'], ['--limit', '101'], ['--limit', '1.5'], ['--kind', 'notify'], ['--status', 'approved'], ['--kind'], ['--status', 'pending', '--status', 'resolved'], ['unexpected']]) {
    let touched = false;
    const code = await runCli(['request-history', ...args], {
      stdout: { write: () => assert.fail('Unexpected output') },
      stderr: { write: () => {} },
      listRequestHistoryImpl: async () => { touched = true; return []; }
    });
    assert.equal(code, 1);
    assert.equal(touched, false);
  }
  await assert.rejects(listRequestHistory({ home, kind: 'notify' }), /NOFAX_REQUEST_KIND_INVALID/);
  await assert.rejects(listRequestHistory({ home, status: 'approved' }), /NOFAX_REQUEST_STATUS_INVALID/);
  for (const args of [['--since', '2026-02-30T00:00:00Z'], ['--before', '2026-09-09'],
    ['--since', '2026-09-09T24:00:00Z'], ['--before', '2026-09-09T00:00:00'],
    ['--since', '2026-09-10T00:00:00Z', '--before', '2026-09-09T00:00:00Z'],
    ['--since', '2026-09-09T00:00:00Z', '--before', '2026-09-09T00:00:00.000Z'],
    ['--since', '2026-09-09T00:00:00Z', '--since', '2026-09-09T01:00:00Z']]) {
    let touched = false;
    const code = await runCli(['request-history', ...args], {
      stdout: { write: () => assert.fail('Unexpected output') }, stderr: { write: () => {} },
      listRequestHistoryImpl: async () => { touched = true; return []; }
    });
    assert.equal(code, 1);
    assert.equal(touched, false);
  }
  await assert.rejects(listRequestHistory({ home, since: 'not-a-time' }), /NOFAX_REQUEST_HISTORY_TIME_INVALID/);
  for (const args of [['--time-field', 'unknown'], ['--time-field', 'resolved', '--status', 'pending'],
    ['--time-field', 'created', '--time-field', 'resolved']]) {
    let touched = false;
    assert.equal(await runCli(['request-history', ...args], {
      stdout: { write: () => assert.fail('Unexpected output') }, stderr: { write: () => {} },
      listRequestHistoryImpl: async () => { touched = true; return []; }
    }), 1);
    assert.equal(touched, false);
  }
});
