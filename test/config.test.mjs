import test from 'node:test';
import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { initConfig, loadConfig, normalizeServer, resolveNofaxHome } from '../src/config.mjs';

test('initConfig creates and reuses a random phone topic', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-config-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const first = await initConfig({ home });
  const second = await initConfig({ home });
  assert.equal(first.topic, second.topic);
  assert.match(first.topic, /^nofax_[A-Za-z0-9_-]{32}$/);
  assert.equal(first.server, 'https://ntfy.sh');
  assert.equal(first.timeoutSeconds, 300);
  const disk = JSON.parse(await readFile(join(home, 'config.json'), 'utf8'));
  assert.deepEqual(disk, first);
});

test('initConfig rejects oversized serialized configs before creating or replacing files', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-config-write-limit-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const server = `https://${'a'.repeat(64 * 1024)}.invalid`;
  let created = 0;
  const onCreated = () => { created += 1; };

  await assert.rejects(initConfig({ home, server, onCreated }), /NOFAX_CONFIG_TOO_LARGE/);
  assert.deepEqual(await readdir(home), []);
  assert.equal(created, 0);

  const original = await initConfig({ home, server: 'https://private.example.invalid' });
  const path = join(home, 'config.json');
  const before = await readFile(path, 'utf8');
  await assert.rejects(initConfig({ home, server, force: true, onCreated }), /NOFAX_CONFIG_TOO_LARGE/);
  assert.equal(await readFile(path, 'utf8'), before);
  assert.deepEqual(await loadConfig({ home }), original);
  assert.deepEqual(await readdir(home), ['config.json']);
  assert.equal(created, 0);
});

test('simultaneous first-time initializations return the same durable phone topic', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-config-race-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const attempts = await Promise.allSettled(Array.from({ length: 16 }, () => initConfig({ home })));
  assert.equal(attempts.filter((result) => result.status === 'rejected').length, 0);
  const configs = attempts.map((result) => result.value);
  const saved = await loadConfig({ home });
  for (const config of configs) assert.deepEqual(config, saved);
  assert.deepEqual(await readdir(home), ['config.json']);
});

test('explicit no-reuse mode rejects simultaneous competing initializers without changing the winner', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-config-no-reuse-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const results = await Promise.allSettled([
    initConfig({ home, server: 'https://first.example.invalid', rejectExisting: true }),
    initConfig({ home, server: 'https://second.example.invalid', rejectExisting: true })
  ]);
  assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1);
  assert.equal(results.filter(({ status }) => status === 'rejected').length, 1);
  assert.match(results.find(({ status }) => status === 'rejected').reason.message,
    /NOFAX_INIT_OPTIONS_REQUIRE_FORCE/);
  assert.deepEqual(await loadConfig({ home }), results.find(({ status }) => status === 'fulfilled').value);
  assert.deepEqual(await readdir(home), ['config.json']);
});

test('force reinitialization replaces config without modifying another hard link', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-config-force-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const original = join(home, 'original.json');
  const originalData = 'do-not-overwrite';
  await writeFile(original, originalData);
  await link(original, join(home, 'config.json'));

  const config = await initConfig({ home, force: true, server: 'https://ntfy.sh' });
  assert.equal(await readFile(original, 'utf8'), originalData);
  assert.deepEqual(JSON.parse(await readFile(join(home, 'config.json'), 'utf8')), config);
  assert.deepEqual((await readdir(home)).sort(), ['config.json', 'original.json']);
});

test('forced topic rotation retains a valid saved server and timeout unless explicitly overridden', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-config-force-preserve-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const first = await initConfig({ home, server: 'https://private.example.invalid', timeoutSeconds: 725 });

  const rotated = await initConfig({ home, force: true });
  assert.notEqual(rotated.topic, first.topic);
  assert.equal(rotated.server, first.server);
  assert.equal(rotated.timeoutSeconds, first.timeoutSeconds);

  const changed = await initConfig({ home, force: true, timeoutSeconds: 420 });
  assert.notEqual(changed.topic, rotated.topic);
  assert.equal(changed.server, first.server);
  assert.equal(changed.timeoutSeconds, 420);
  assert.deepEqual(await loadConfig({ home }), changed);
});

test('force repairs an invalid saved topic without changing valid self-hosted transport settings', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-config-invalid-topic-force-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(join(home, 'config.json'), JSON.stringify({
    version: 1, server: 'https://private.example.invalid', topic: 'too-short', timeoutSeconds: 725
  }));

  const repaired = await initConfig({ home, force: true });
  assert.match(repaired.topic, /^nofax_[A-Za-z0-9_-]{32}$/);
  assert.equal(repaired.server, 'https://private.example.invalid');
  assert.equal(repaired.timeoutSeconds, 725);
  assert.deepEqual(await loadConfig({ home }), repaired);
});

test('force recovery preserves each valid transport setting when another saved setting is invalid', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-config-partial-recovery-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const original = await initConfig({ home, server: 'https://private.example.invalid', timeoutSeconds: 725 });
  const path = join(home, 'config.json');

  await writeFile(path, JSON.stringify({ ...original, timeoutSeconds: 'invalid' }));
  const repairedTimeout = await initConfig({ home, force: true });
  assert.equal(repairedTimeout.server, original.server);
  assert.equal(repairedTimeout.timeoutSeconds, 300);
  assert.notEqual(repairedTimeout.topic, original.topic);
  assert.deepEqual(await loadConfig({ home }), repairedTimeout);

  await writeFile(path, JSON.stringify({ ...original, server: 'https://private.example.invalid/unexpected' }));
  await assert.rejects(() => initConfig({ home, force: true }),
    /NOFAX_SERVER_REQUIRES_EXPLICIT_REPLACEMENT/);
  const repairedServer = await initConfig({ home, force: true, server: 'https://replacement.example.invalid' });
  assert.equal(repairedServer.server, 'https://replacement.example.invalid');
  assert.equal(repairedServer.timeoutSeconds, original.timeoutSeconds);
  assert.notEqual(repairedServer.topic, original.topic);
  assert.deepEqual(await loadConfig({ home }), repairedServer);
});

test('force cannot silently replace a malformed saved private server with the public default', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-config-force-private-server-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const first = await initConfig({ home, server: 'https://private.example.invalid', timeoutSeconds: 725 });
  const path = join(home, 'config.json');
  const malformed = JSON.stringify({ ...first, server: 'https://private.example.invalid/unexpected' });
  await writeFile(path, malformed);

  await assert.rejects(() => initConfig({ home, force: true }),
    /NOFAX_SERVER_REQUIRES_EXPLICIT_REPLACEMENT/);
  assert.equal(await readFile(path, 'utf8'), malformed);

  const replaced = await initConfig({ home, force: true, server: 'https://replacement.example.invalid' });
  assert.equal(replaced.server, 'https://replacement.example.invalid');
  assert.equal(replaced.timeoutSeconds, 725);
  assert.notEqual(replaced.topic, first.topic);
  assert.deepEqual(await loadConfig({ home }), replaced);
});

test('force recovery of corrupt saved config requires explicit server instead of public fallback', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-config-corrupt-private-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const first = await initConfig({ home, server: 'https://private.example.invalid', timeoutSeconds: 725 });
  const path = join(home, 'config.json');
  const corrupted = `{"version":1,"server":"${first.server}","topic":`;
  await writeFile(path, corrupted);

  await assert.rejects(() => initConfig({ home, force: true }),
    /NOFAX_SERVER_REQUIRES_EXPLICIT_REPLACEMENT/);
  assert.equal(await readFile(path, 'utf8'), corrupted);
  assert.deepEqual(await readdir(home), ['config.json']);

  const recovered = await initConfig({ home, force: true,
    server: 'https://private.example.invalid', timeoutSeconds: 725 });
  assert.match(recovered.topic, /^nofax_[A-Za-z0-9_-]{32}$/);
  assert.equal(recovered.server, first.server);
  assert.equal(recovered.timeoutSeconds, first.timeoutSeconds);
  assert.deepEqual(await loadConfig({ home }), recovered);
});

test('duplicate config envelope keys cannot silently change the notification destination', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-config-duplicate-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const original = await initConfig({ home, server: 'https://private.example.invalid', timeoutSeconds: 725 });
  const path = join(home, 'config.json');
  const encoded = JSON.stringify(original);
  const ambiguous = [
    '{"server":"https://other.example.invalid",' + encoded.slice(1),
    '{"ser\\u0076er":"https://other.example.invalid",' + encoded.slice(1),
    '{"topic":"nofax_abcdefghijklmnopqrstuvwxyzABCDEF",' + encoded.slice(1),
    '{"timeoutSeconds":5,' + encoded.slice(1)
  ];
  for (const saved of ambiguous) {
    await writeFile(path, saved, 'utf8');
    await assert.rejects(loadConfig({ home }), /NOFAX_CONFIG_INVALID_JSON/);
    await assert.rejects(initConfig({ home }), /NOFAX_CONFIG_INVALID_JSON/);
    await assert.rejects(initConfig({ home, force: true }), /NOFAX_SERVER_REQUIRES_EXPLICIT_REPLACEMENT/);
    assert.equal(await readFile(path, 'utf8'), saved);
  }
  const recovered = await initConfig({ home, force: true, server: original.server, timeoutSeconds: original.timeoutSeconds });
  assert.equal(recovered.server, original.server);
  assert.equal(recovered.timeoutSeconds, original.timeoutSeconds);
  assert.notEqual(recovered.topic, original.topic);
  assert.deepEqual(await loadConfig({ home }), recovered);
});

test('saved config requires an exact version without rounding', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-config-exact-version-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const original = await initConfig({ home, server: 'https://private.example.invalid' });
  const path = join(home, 'config.json');
  const encoded = JSON.stringify(original);
  for (const literal of ['1.0000000000000001', '0.99999999999999999', '10000000000000001e-16']) {
    const saved = encoded.replace('"version":1', `"version":${literal}`);
    await writeFile(path, saved, 'utf8');
    await assert.rejects(loadConfig({ home }), /NOFAX_CONFIG_INVALID_JSON/);
    await assert.rejects(initConfig({ home }), /NOFAX_CONFIG_INVALID_JSON/);
    await assert.rejects(initConfig({ home, force: true }), /NOFAX_SERVER_REQUIRES_EXPLICIT_REPLACEMENT/);
    assert.equal(await readFile(path, 'utf8'), saved);
  }
  for (const literal of ['1.0', '10e-1']) {
    const saved = encoded.replace('"version":1', `"version":${literal}`);
    await writeFile(path, saved.slice(0, -1) + ',"metadata":{"version":1.0000000000000001}}', 'utf8');
    assert.deepEqual(await loadConfig({ home }), original);
  }
});

test('saved timeout must be numerically exact without discarding recoverable transport settings', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-config-exact-timeout-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const original = await initConfig({ home, server: 'https://private.example.invalid', timeoutSeconds: 725 });
  const path = join(home, 'config.json');
  const encoded = JSON.stringify(original);
  for (const literal of ['4.9999999999999999', '725.00000000000001', '3600.0000000000001', '1e309']) {
    const saved = encoded.replace('"timeoutSeconds":725', `"timeoutSeconds":${literal}`);
    await writeFile(path, saved, 'utf8');
    await assert.rejects(loadConfig({ home }), /NOFAX_TIMEOUT_INVALID/);
    await assert.rejects(initConfig({ home }), /NOFAX_TIMEOUT_INVALID/);
    assert.equal(await readFile(path, 'utf8'), saved);
    const recovered = await initConfig({ home, force: true });
    assert.equal(recovered.server, original.server);
    assert.equal(recovered.timeoutSeconds, 300);
    assert.notEqual(recovered.topic, original.topic);
  }
  for (const literal of ['725.0', '7250e-1']) {
    const saved = encoded.replace('"timeoutSeconds":725', `"timeoutSeconds":${literal}`);
    await writeFile(path, saved.slice(0, -1) + ',"metadata":{"timeoutSeconds":725.00000000000001}}', 'utf8');
    assert.deepEqual(await loadConfig({ home }), original);
  }
});

test('nested config metadata does not collide with envelope keys', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-config-nested-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const original = await initConfig({ home });
  await writeFile(join(home, 'config.json'), JSON.stringify({ ...original, metadata: { server: 'unrelated', text: '"server":' } }), 'utf8');
  assert.deepEqual(await loadConfig({ home }), original);
});

test('force recovery rejects an explicit null server without replacing the saved config', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-config-null-server-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = join(home, 'config.json');
  const valid = JSON.stringify({ version: 1, server: 'https://private.example.invalid',
    topic: 'nofax_abcdefghijklmnopqrstuvwxyzABCDEF', timeoutSeconds: 725 });
  const malformed = JSON.stringify({ ...JSON.parse(valid), server: [] });
  for (const saved of [malformed, '{', valid]) {
    await writeFile(path, saved);
    await assert.rejects(() => initConfig({ home, force: true, server: null }), /NOFAX_SERVER_INVALID/);
    assert.equal(await readFile(path, 'utf8'), saved);
    assert.deepEqual(await readdir(home), ['config.json']);
  }
  const recovered = await initConfig({ home, force: true });
  assert.equal(recovered.server, 'https://private.example.invalid');
  assert.equal(recovered.timeoutSeconds, 725);
});

test('first initialization rejects an explicit null server rather than using the public default', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-config-null-init-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await assert.rejects(() => initConfig({ home, server: null }), /NOFAX_SERVER_INVALID/);
  assert.deepEqual(await readdir(home), []);
  assert.equal((await initConfig({ home })).server, 'https://ntfy.sh');
});

test('explicit null topic or timeout cannot silently create or rotate a configuration', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-config-null-options-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const invalidOptions = [
    [{ topic: null }, /NOFAX_TOPIC_INVALID/],
    [{ timeoutSeconds: null }, /NOFAX_TIMEOUT_INVALID/]
  ];
  for (const [options, error] of invalidOptions) {
    await assert.rejects(() => initConfig({ home, ...options }), error);
    assert.deepEqual(await readdir(home), []);
  }

  const original = await initConfig({ home, server: 'https://private.example.invalid', timeoutSeconds: 725 });
  const path = join(home, 'config.json');
  const saved = await readFile(path, 'utf8');
  for (const [options, error] of invalidOptions) {
    await assert.rejects(() => initConfig({ home, force: true, ...options }), error);
    assert.equal(await readFile(path, 'utf8'), saved);
    assert.deepEqual(await readdir(home), ['config.json']);
  }

  const rotated = await initConfig({ home, force: true, topic: undefined, timeoutSeconds: undefined });
  assert.notEqual(rotated.topic, original.topic);
  assert.equal(rotated.server, original.server);
  assert.equal(rotated.timeoutSeconds, original.timeoutSeconds);
});

test('force recovery of unsupported saved config version requires explicit server', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-config-version-private-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = join(home, 'config.json');
  const incompatible = JSON.stringify({ version: 2, server: 'https://private.example.invalid',
    topic: 'nofax_abcdefghABCDEFGH01234567_-abcdef', timeoutSeconds: 725 });
  await writeFile(path, incompatible);

  await assert.rejects(() => initConfig({ home, force: true }),
    /NOFAX_SERVER_REQUIRES_EXPLICIT_REPLACEMENT/);
  assert.equal(await readFile(path, 'utf8'), incompatible);
  const recovered = await initConfig({ home, force: true, server: 'https://private.example.invalid' });
  assert.equal(recovered.server, 'https://private.example.invalid');
  assert.equal(recovered.timeoutSeconds, 300);
  assert.deepEqual(await loadConfig({ home }), recovered);
});

test('failed config replacement removes private temporary files', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-config-failure-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, 'config.json'));

  await assert.rejects(() => initConfig({ home, force: true }));
  assert.deepEqual(await readdir(home), ['config.json']);
});

test('loadConfig rejects missing or malformed config', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-missing-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await assert.rejects(() => loadConfig({ home }), /NOFAX_NOT_INITIALIZED/);
});

test('config reads enforce a 64 KiB byte limit without blocking explicit recovery', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-config-size-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const original = await initConfig({ home });
  const path = join(home, 'config.json');
  const base = JSON.stringify({ ...original, extra: '' });
  const atLimit = JSON.stringify({ ...original, extra: 'x'.repeat(64 * 1024 - base.length) });
  assert.equal(Buffer.byteLength(atLimit), 64 * 1024);
  await writeFile(path, atLimit, 'utf8');
  assert.deepEqual(await loadConfig({ home }), original);

  await writeFile(path, `${atLimit} `, 'utf8');
  await assert.rejects(loadConfig({ home }), /NOFAX_CONFIG_TOO_LARGE/);
  await assert.rejects(initConfig({ home }), /NOFAX_CONFIG_TOO_LARGE/);
  await assert.rejects(initConfig({ home, force: true }),
    /NOFAX_SERVER_REQUIRES_EXPLICIT_REPLACEMENT/);
  const replaced = await initConfig({ home, force: true, server: original.server });
  assert.deepEqual(await loadConfig({ home }), replaced);
});

test('config reads accept a UTF-8 BOM but reject malformed UTF-8 without silently replacing bytes', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-config-utf8-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const config = await initConfig({ home });
  const path = join(home, 'config.json');

  await writeFile(path, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(config))]));
  assert.deepEqual(await loadConfig({ home }), config);

  const malformed = Buffer.concat([
    Buffer.from(`${JSON.stringify(config).slice(0, -1)},"comment":"`),
    Buffer.from([0xc3, 0x28]),
    Buffer.from('"}')
  ]);
  await writeFile(path, malformed);
  await assert.rejects(loadConfig({ home }), /NOFAX_CONFIG_INVALID_UTF8/);
  await assert.rejects(initConfig({ home }), /NOFAX_CONFIG_INVALID_UTF8/);
  await assert.rejects(initConfig({ home, force: true }),
    /NOFAX_SERVER_REQUIRES_EXPLICIT_REPLACEMENT/);
  const recovered = await initConfig({ home, force: true, server: config.server });
  assert.deepEqual(await loadConfig({ home }), recovered);
});

test('normalizes server and rejects credentials/query fragments', () => {
  assert.equal(normalizeServer('https://ntfy.sh/'), 'https://ntfy.sh');
  assert.throws(() => normalizeServer('ftp://ntfy.sh'), /NOFAX_SERVER_PROTOCOL/);
  assert.throws(() => normalizeServer('https://user:pass@ntfy.sh'), /NOFAX_SERVER_CREDENTIALS/);
  assert.throws(() => normalizeServer('https://ntfy.sh/?x=1'), /NOFAX_SERVER_PATH/);
});

test('rejects raw server URLs that normalize into an apparently valid origin', () => {
  for (const server of [
    'https:ntfy.sh', 'https:///ntfy.sh', 'https://@ntfy.sh',
    'https://ntfy.sh/?', 'https://ntfy.sh/#', 'https://ntfy.sh/.',
    'https://ntfy.sh/private/..', 'https://ntfy.sh/%2e', 'https://ntfy.sh\\'
  ]) {
    assert.throws(() => normalizeServer(server), /NOFAX_SERVER_INVALID/, server);
  }
  assert.equal(normalizeServer(' HTTPS://NTFY.SH:443/ '), 'https://ntfy.sh');
  assert.equal(normalizeServer('https://[::1]:8443/'), 'https://[::1]:8443');
});

test('rejects embedded control characters before parsing a notification server URL', () => {
  // WHATWG URL parsing strips these characters, potentially changing the host
  // that receives private notification topics and approval callback URLs.
  for (const control of ['\r', '\n', '\t']) {
    assert.throws(() => normalizeServer(`https://ntfy.sh${control}.attacker.invalid`), /NOFAX_SERVER_INVALID/);
    assert.throws(() => normalizeServer(`https://ntfy.sh/${control}`), /NOFAX_SERVER_INVALID/);
  }
});

test('rejects invisible and percent-encoded server authority characters', () => {
  for (const server of [
    'https://ntfy.s\u00adh', 'https://ntfy.s\u200bh',
    'https://ntfy.s\u034fh', 'https://ntfy.s\ufeffh',
    'https://ntfy.s%68', 'https://ntfy.s%C2%ADh', 'https://ntfy.s%E2%80%8Bh'
  ]) {
    assert.throws(() => normalizeServer(server), /NOFAX_SERVER_INVALID/, server);
  }
  assert.equal(normalizeServer('https://b\u00fccher.example:443/'), 'https://xn--bcher-kva.example');
  assert.equal(normalizeServer('https://xn--bcher-kva.example/'), 'https://xn--bcher-kva.example');
});

test('rejects non-string notification servers before URL coercion', () => {
  let coerced = false;
  const custom = { toString() { coerced = true; return 'https://safe.example.invalid'; } };
  for (const server of [
    ['https://safe.example.invalid'],
    ['https://safe.example.invalid\n.other.invalid'],
    custom, null, 42
  ]) {
    assert.throws(() => normalizeServer(server), /NOFAX_SERVER_INVALID/);
  }
  assert.equal(coerced, false);
});

test('malformed persisted server types require an explicit replacement during recovery', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-config-server-type-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = join(home, 'config.json');
  const original = JSON.stringify({ version: 1, server: ['https://safe.example.invalid\n.other.invalid'],
    topic: 'nofax_abcdefghijklmnopqrstuvwxyzABCDEF', timeoutSeconds: 725 });
  await writeFile(path, original);
  await assert.rejects(() => loadConfig({ home }), /NOFAX_SERVER_INVALID/);
  await assert.rejects(() => initConfig({ home, force: true }), /NOFAX_SERVER_REQUIRES_EXPLICIT_REPLACEMENT/);
  assert.equal(await readFile(path, 'utf8'), original);
  const recovered = await initConfig({ home, force: true, server: 'https://replacement.example.invalid' });
  assert.equal(recovered.server, 'https://replacement.example.invalid');
  assert.equal(recovered.timeoutSeconds, 725);
  assert.deepEqual(await loadConfig({ home }), recovered);
});

test('requires HTTPS for non-loopback ntfy servers but preserves local development', () => {
  for (const server of ['http://localhost:8080/', 'http://127.0.0.1:8080', 'http://127.2.3.4:8080', 'http://[::1]:8080']) {
    assert.equal(normalizeServer(server), server.endsWith('/') ? server.slice(0, -1) : server);
  }
  for (const server of ['http://ntfy.sh', 'http://192.168.1.20:8080', 'http://10.0.0.1', 'http://0.0.0.0', 'http://[::ffff:127.0.0.1]', 'http://localhost.example.com']) {
    assert.throws(() => normalizeServer(server), /NOFAX_SERVER_INSECURE_HTTP/, server);
  }
  assert.equal(normalizeServer('https://ntfy.example.com'), 'https://ntfy.example.com');
});

test('NOFAX_HOME overrides default home', () => {
  assert.equal(resolveNofaxHome({ env: { NOFAX_HOME: '/tmp/nofax-custom' } }), resolve('/tmp/nofax-custom'));
});


test('ntfy topic maximum is 64 characters', async () => {
  const { validateConfig } = await import('../src/config.mjs');
  const config = { version: 1, server: 'https://ntfy.sh', topic: 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-', timeoutSeconds: 300 };
  assert.equal(validateConfig(config).topic.length, 64);
  assert.throws(() => validateConfig({ ...config, topic: 'a'.repeat(65) }), /NOFAX_TOPIC_INVALID/);
});

test('rejects predictable phone topics that disclose notification capabilities', async () => {
  const { validateConfig } = await import('../src/config.mjs');
  const config = { version: 1, server: 'https://ntfy.sh', timeoutSeconds: 300 };
  for (const topic of ['a'.repeat(32), 'ab'.repeat(20), 'team'.repeat(8), 'abcdefgh'.repeat(4), 'M9_aBcD2'.repeat(4)]) {
    assert.throws(() => validateConfig({ ...config, topic }), /NOFAX_TOPIC_INVALID/, topic);
  }
  const nonPeriodic = 'abcdefgh'.repeat(3) + 'Z';
  assert.equal(validateConfig({ ...config, topic: nonPeriodic }).topic, nonPeriodic);
});

test('only persisted legacy repeating topics remain readable for explicit rotation', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-legacy-topic-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const legacyTopic = 'M9_aBcD2'.repeat(4);
  const oldConfig = { version: 1, server: 'https://ntfy.sh', topic: legacyTopic, timeoutSeconds: 300 };
  const path = join(home, 'config.json');
  await writeFile(path, JSON.stringify(oldConfig));

  assert.deepEqual(await loadConfig({ home }), oldConfig);
  await assert.rejects(initConfig({ home, topic: legacyTopic, force: true }), /NOFAX_TOPIC_INVALID/);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), oldConfig);
  for (const invalidTopic of ['a'.repeat(32), 'abcd'.repeat(7), 'M9_aBcD2!'.repeat(3)]) {
    await writeFile(path, JSON.stringify({ ...oldConfig, topic: invalidTopic }));
    await assert.rejects(loadConfig({ home }), /NOFAX_TOPIC_INVALID/);
  }

  const rotated = await initConfig({ home, force: true });
  assert.notEqual(rotated.topic, legacyTopic);
  assert.deepEqual(await loadConfig({ home }), rotated);
});

test('legacy topic recovery preserves an otherwise valid self-hosted configuration', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-legacy-force-preserve-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const oldConfig = {
    version: 1, server: 'https://self-hosted.example.invalid',
    topic: 'M9_aBcD2'.repeat(4), timeoutSeconds: 925
  };
  await writeFile(join(home, 'config.json'), JSON.stringify(oldConfig));
  const rotated = await initConfig({ home, force: true });
  assert.notEqual(rotated.topic, oldConfig.topic);
  assert.equal(rotated.server, oldConfig.server);
  assert.equal(rotated.timeoutSeconds, oldConfig.timeoutSeconds);
  assert.deepEqual(await loadConfig({ home }), rotated);
});
