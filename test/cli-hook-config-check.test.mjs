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
  test(`hook-config previews and checks the explicit Windows launcher for ${adapter}`, async () => {
    const result = await run(['hook-config', adapter, '--nofax-cmd']);
    assert.equal(result.code, 0, result.stderr);
    const settings = JSON.parse(result.stdout);
    for (const groups of Object.values(settings.hooks)) {
      assert.equal(groups[0].hooks[0].command, `nofax.cmd hook ${adapter}`);
    }
    const check = await run(['hook-config', adapter, '--nofax-cmd', '--check'], result.stdout);
    assert.equal(check.code, 0);
    assert.equal(JSON.parse(check.stdout).authorization, 'none');
    const defaultCheck = await run(['hook-config', adapter, '--check'], result.stdout);
    assert.equal(defaultCheck.code, 1);
    assert.ok(Object.values(JSON.parse(defaultCheck.stdout).events).every((state) => state === 'different'));
    const [event] = Object.keys(settings.hooks);
    const alternate = structuredClone(settings.hooks[event][0].hooks[0]);
    alternate.command = `nofax hook ${adapter}`;
    settings.hooks[event][0].hooks.push(alternate);
    for (const args of [['--check'], ['--nofax-cmd', '--check']]) {
      const duplicate = await run(['hook-config', adapter, ...args], JSON.stringify(settings));
      assert.equal(duplicate.code, 1);
      assert.equal(JSON.parse(duplicate.stdout).events[event], 'duplicate');
    }
  });
}

test('Windows launcher is explicit and restricted to configuration commands', async () => {
  for (const args of [
    ['hook-config', 'claude', '--nofax-cmd', '--nofax-cmd'],
    ['hook-config', 'claude', '--installed'],
    ['doctor', '--nofax-cmd']
  ]) {
    const result = await run(args);
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
  }
});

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

test('hook-config --explain returns only per-event reason codes for every adapter', async () => {
  for (const adapter of ['claude', 'codex', 'gemini']) {
    const preview = JSON.parse((await run(['hook-config', adapter])).stdout);
    const args = ['hook-config', adapter, '--check', '--explain'];
    const [event] = Object.keys(preview.hooks);
    const exact = await run(args, JSON.stringify(preview));
    assert.equal(exact.code, 0);
    assert.deepEqual(JSON.parse(exact.stdout).reasons, Object.fromEntries(Object.keys(preview.hooks).map(key => [key, []])));

    const missing = await run(args, '{}');
    assert.equal(missing.code, 1);
    assert.deepEqual(JSON.parse(missing.stdout).reasons[event], ['entry_missing']);

    const group = preview.hooks[event][0];
    const hook = group.hooks[0];
    group.matcher = 'SYNTHETIC_SECRET';
    hook.command = `nofax.cmd hook ${adapter}`;
    hook.type = 'SYNTHETIC_SECRET';
    hook.custom = 'SYNTHETIC_SECRET';
    const expected = ['matcher_mismatch', 'launcher_mismatch', 'type_mismatch'];
    if (adapter === 'gemini') {
      hook.name = 'SYNTHETIC_SECRET';
      hook.timeout -= 1000;
      expected.push('name_mismatch', 'timeout_mismatch');
    }
    if (adapter === 'codex') {
      hook.statusMessage = 'SYNTHETIC_SECRET';
      expected.push('status_message_mismatch');
    }
    expected.push('custom_settings');
    const different = await run(args, JSON.stringify(preview));
    assert.equal(different.code, 1);
    const output = JSON.parse(different.stdout);
    assert.equal(output.events[event], 'different');
    assert.equal(output.authorization, 'none');
    assert.deepEqual(output.reasons[event], expected);
    const plain = await run(['hook-config', adapter, '--check'], JSON.stringify(preview));
    const { reasons, ...unchanged } = output;
    assert.deepEqual(JSON.parse(plain.stdout), unchanged);
    group.hooks.push(structuredClone(hook));
    const duplicate = await run(args, JSON.stringify(preview));
    assert.equal(duplicate.code, 1);
    assert.deepEqual(JSON.parse(duplicate.stdout).reasons[event], ['duplicate_entries']);
  }
});

test('hook-config --explain requires --check and rejects invalid settings without disclosure', async () => {
  const noCheck = await run(['hook-config', 'claude', '--explain']);
  assert.equal(noCheck.code, 1);
  assert.equal(noCheck.stdout, '');
  assert.match(noCheck.stderr, /NOFAX_HOOK_EXPLAIN_REQUIRES_CHECK/);
  const invalid = await run(['hook-config', 'claude', '--check', '--explain'], '{"hooks":"SYNTHETIC_SECRET"}');
  assert.equal(invalid.code, 1);
  assert.equal(invalid.stdout, '');
  assert.match(invalid.stderr, /NOFAX_HOOK_SETTINGS_INVALID/);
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
  const stale = JSON.parse(preview.stdout);
  stale.hooks.BeforeTool[0].hooks[0].timeout -= 1000;
  const explained = invoke(['hook-config', 'gemini', '--check', '--explain'], JSON.stringify(stale));
  assert.equal(explained.status, 1);
  assert.equal(explained.stderr, '');
  assert.deepEqual(JSON.parse(explained.stdout), {
    settingsCheck: 'needs_attention', authorization: 'none',
    events: { BeforeTool: 'different', Notification: 'matches' },
    reasons: { BeforeTool: ['timeout_mismatch'], Notification: [] }
  });
  assert.equal(await readFile(configPath, 'utf8'), original);
  assert.deepEqual(await readdir(home), ['config.json']);
});
