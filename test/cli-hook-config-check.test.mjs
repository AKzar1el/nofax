import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCli } from '../src/cli.mjs';

const config = {
  version: 1, server: 'https://private.example.invalid',
  topic: 'nofax_abcdefghijklmnopqrstuvwxyzABCDEF', timeoutSeconds: 300
};

async function run(args, stdinText) {
  let stdout = '';
  let stderr = '';
  let effects = 0;
  const forbidden = async () => { effects++; throw new Error('UNEXPECTED_EFFECT'); };
  const code = await runCli(args, {
    stdinText, stdout: { write: (text) => { stdout += text; } },
    stderr: { write: (text) => { stderr += text; } },
    loadConfigImpl: async () => config, initConfigImpl: forbidden,
    sendNotificationImpl: forbidden, requestApprovalImpl: forbidden,
    requestChoiceImpl: forbidden, requestRefinementImpl: forbidden,
    runMcpServerImpl: forbidden
  });
  assert.equal(effects, 0);
  assert.doesNotMatch(stdout + stderr, /private\.example|abcdefghijklmnopqrstuvwxyzABCDEF|SYNTHETIC_SECRET/);
  return { code, stdout, stderr };
}

for (const adapter of ['claude', 'codex', 'gemini']) {
  test(`hook-config --check finds the ${adapter} preview in merged settings`, async () => {
    const preview = JSON.parse((await run(['hook-config', adapter])).stdout);
    preview.env = { TOKEN: 'SYNTHETIC_SECRET' };
    preview.hooks.Stop = [{ hooks: [{ type: 'command', command: 'other-hook' }] }];
    const [event] = Object.keys(preview.hooks);
    preview.hooks[event][0].hooks.push({ type: 'command', command: 'other-hook' });
    const result = await run(['hook-config', adapter, '--check'], JSON.stringify(preview));
    assert.equal(result.code, 0);
    const output = JSON.parse(result.stdout);
    assert.equal(output.settingsCheck, 'matches_preview');
    assert.equal(output.authorization, 'none');
    assert.equal(output.events[event], 'matches');
    assert.equal(result.stderr, '');
  });
}

test('hook-config --check identifies missing, changed and duplicate expected entries', async () => {
  const args = ['hook-config', 'gemini', '--check'];
  const preview = JSON.parse((await run(['hook-config', 'gemini'])).stdout);
  const missing = await run(args, '{}');
  assert.equal(missing.code, 1);
  assert.deepEqual(JSON.parse(missing.stdout).events, { BeforeTool: 'missing', Notification: 'missing' });
  preview.hooks.BeforeTool[0].hooks[0].timeout -= 1000;
  const changed = await run(args, JSON.stringify(preview));
  assert.equal(changed.code, 1);
  assert.deepEqual(JSON.parse(changed.stdout).events, { BeforeTool: 'different', Notification: 'matches' });
  preview.hooks.BeforeTool[0].hooks[0].timeout += 1000;
  preview.hooks.BeforeTool.push(structuredClone(preview.hooks.BeforeTool[0]));
  const duplicate = await run(args, JSON.stringify(preview));
  assert.equal(duplicate.code, 1);
  assert.equal(JSON.parse(duplicate.stdout).events.BeforeTool, 'duplicate');
});

test('hook-config --check does not equate wrong matcher or extra hook fields with the preview', async () => {
  const args = ['hook-config', 'claude', '--check'];
  const preview = JSON.parse((await run(['hook-config', 'claude'])).stdout);
  preview.hooks.PermissionRequest[0].matcher = 'Bash';
  const result = await run(args, JSON.stringify(preview));
  assert.equal(result.code, 1);
  assert.equal(JSON.parse(result.stdout).events.PermissionRequest, 'different');
  preview.hooks.PermissionRequest[0].matcher = '.*';
  preview.hooks.PermissionRequest[0].hooks[0].disabled = true;
  const disabled = await run(args, JSON.stringify(preview));
  assert.equal(disabled.code, 1);
  assert.equal(JSON.parse(disabled.stdout).events.PermissionRequest, 'different');
});

test('hook-config --check rejects malformed, duplicate-key and oversized settings privately', async () => {
  for (const input of [
    'SYNTHETIC_SECRET', 'null', '[]', '{"hooks":null}', '{"hooks":{"PermissionRequest":{}}}',
    '{"hooks":{"PermissionRequest":[{"hooks":[null]}]}}',
    '{"hooks":{},"hooks":{"SYNTHETIC_SECRET":[]}}',
    ' '.repeat(1024 * 1024 + 1)
  ]) {
    const result = await run(['hook-config', 'claude', '--check'], input);
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /NOFAX_HOOK_(?:SETTINGS_INVALID|INPUT_TOO_LARGE)/);
  }
});

test('real CLI reads piped settings without changing its local configuration', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-hook-check-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const original = JSON.stringify(config);
  const configPath = join(home, 'config.json');
  await writeFile(configPath, original);
  const entrypoint = fileURLToPath(new URL('../bin/nofax.mjs', import.meta.url));
  const invoke = (args, input) => spawnSync(process.execPath, [entrypoint, ...args], {
    env: { ...process.env, NOFAX_HOME: home }, input, encoding: 'utf8', timeout: 5000
  });
  const preview = invoke(['hook-config', 'gemini']);
  assert.equal(preview.status, 0, preview.stderr);
  const checked = invoke(['hook-config', 'gemini', '--check'], preview.stdout);
  assert.equal(checked.status, 0, checked.stderr);
  assert.deepEqual(JSON.parse(checked.stdout), {
    settingsCheck: 'matches_preview', authorization: 'none',
    events: { BeforeTool: 'matches', Notification: 'matches' }
  });
  assert.equal(await readFile(configPath, 'utf8'), original);
  assert.deepEqual(await readdir(home), ['config.json']);
});
