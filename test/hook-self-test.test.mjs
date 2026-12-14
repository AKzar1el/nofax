import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { testHookAdapters } from '../src/hook-self-test.mjs';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/nofax.mjs', import.meta.url));

test('hook self-test reports failure without exposing unexpected output', async () => {
  const report = await testHookAdapters(async (_args, overrides) => {
    overrides.stdout.write('synthetic unexpected private output');
    overrides.stderr.write('synthetic private diagnostic');
    return 1;
  });
  assert.equal(report.hookAdapters, 'failed');
  for (const cases of Object.values(report.adapters)) {
    assert.ok(Object.values(cases).every(status => status === 'failed'));
  }
  assert.equal(report.authorization, 'none');
  assert.equal(report.humanApproval, 'not_tested');
  assert.doesNotMatch(JSON.stringify(report), /private|synthetic unexpected/);
});

test('installed hook self-test verifies synthetic decisions without touching real configuration', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-hook-self-test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { ...process.env, NOFAX_HOME: home };
  const { stdout, stderr } = await exec(process.execPath, [cli, 'test', '--hooks'], { env, timeout: 10000 });
  assert.equal(stderr, '');
  const report = JSON.parse(stdout);
  const permission = {
    allow: 'verified', deny: 'verified', timeout: 'verified', malformedResponse: 'verified',
    transportFailure: 'verified', malformedInput: 'verified'
  };
  assert.deepEqual(report, {
    hookAdapters: 'verified',
    adapters: { claude: permission, codex: permission, gemini: {
      ...permission, notification: 'verified', notificationFailure: 'verified'
    } },
    nativeClient: 'not_tested', notificationDelivery: 'not_tested',
    humanApproval: 'not_tested', authorization: 'none'
  });
  assert.deepEqual(await readdir(home), []);
  for (const mode of ['--round-trip', '--refinement-round-trip', '--durable-round-trip', '--mcp', '--hooks']) {
    await assert.rejects(exec(process.execPath, [cli, 'test', '--hooks', mode], { env, timeout: 10000 }),
      error => error.code === 1 && /NOFAX_(TEST_MODE_CONFLICT|DUPLICATE_FLAG)/.test(error.stderr));
  }
  assert.deepEqual(await readdir(home), []);
});
