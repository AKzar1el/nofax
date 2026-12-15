import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCli } from '../src/cli.mjs';

async function run(args, stdinText) {
  let stdout = '';
  let stderr = '';
  let effects = 0;
  const forbidden = async () => { effects++; throw new Error('UNEXPECTED_EFFECT'); };
  const code = await runCli(args, {
    stdinText,
    stdout: { write: (text) => { stdout += text; } },
    stderr: { write: (text) => { stderr += text; } },
    initConfigImpl: forbidden, loadConfigImpl: forbidden,
    sendNotificationImpl: forbidden, requestApprovalImpl: forbidden,
    requestChoiceImpl: forbidden, requestRefinementImpl: forbidden,
    runMcpServerImpl: forbidden
  });
  assert.equal(effects, 0);
  assert.doesNotMatch(stdout + stderr, /SYNTHETIC_SECRET/);
  return { code, stdout, stderr };
}

const launch = { command: 'npx', args: ['-y', 'nofax', 'mcp'] };
const clients = [
  ['vscode', 'servers', { type: 'stdio', ...launch }],
  ['gemini', 'mcpServers', launch],
  ['claude-code', 'mcpServers', { type: 'stdio', ...launch }],
  ['claude-desktop', 'mcpServers', launch],
  ['pi', 'mcpServers', { ...launch, timeout: 300 }]
];

for (const [client, key, entry] of clients) {
  test(`mcp-config previews and checks merged ${client} settings without effects`, async () => {
    const preview = await run(['mcp-config', client]);
    assert.equal(preview.code, 0);
    assert.deepEqual(JSON.parse(preview.stdout), { [key]: { nofax: entry } });
    const merged = { [key]: { nofax: entry, other: { command: 'SYNTHETIC_SECRET' } } };
    const check = await run(['mcp-config', client, '--check'], JSON.stringify(merged));
    assert.equal(check.code, 0);
    assert.deepEqual(JSON.parse(check.stdout), {
      settingsCheck: 'matches_preview', authorization: 'none', registration: 'matches'
    });
  });
}

test('mcp-config supports the explicit Windows shim without relaxing comparisons', async () => {
  const preview = await run(['mcp-config', 'pi', '--npx-cmd']);
  assert.equal(preview.code, 0);
  const settings = JSON.parse(preview.stdout);
  assert.equal(settings.mcpServers.nofax.command, 'npx.cmd');
  assert.equal((await run(['mcp-config', 'pi', '--npx-cmd', '--check'], preview.stdout)).code, 0);
  assert.equal((await run(['mcp-config', 'pi', '--check'], preview.stdout)).code, 1);
});

for (const [flag, command] of [['--installed', 'nofax'], ['--nofax-cmd', 'nofax.cmd']]) {
  for (const [client, key, entry] of clients) {
    test(`mcp-config ${flag} previews and checks the installed launcher for ${client}`, async () => {
      const preview = await run(['mcp-config', client, flag]);
      assert.equal(preview.code, 0, preview.stderr);
      assert.deepEqual(JSON.parse(preview.stdout), {
        [key]: { nofax: { ...entry, command, args: ['mcp'] } }
      });
      const matching = await run(['mcp-config', client, flag, '--check', '--explain'], preview.stdout);
      assert.equal(matching.code, 0, matching.stderr);
      assert.deepEqual(JSON.parse(matching.stdout), {
        settingsCheck: 'matches_preview', authorization: 'none', registration: 'matches', reasons: []
      });
      const mismatched = await run(['mcp-config', client, '--check', '--explain'], preview.stdout);
      assert.equal(mismatched.code, 1);
      assert.deepEqual(JSON.parse(mismatched.stdout).reasons, ['command_mismatch', 'arguments_mismatch']);
    });
  }
}

const codexRegistration = {
  name: 'nofax',
  enabled: true,
  disabled_reason: null,
  transport: { type: 'stdio', ...launch, env: null, env_vars: [], cwd: null },
  enabled_tools: null,
  disabled_tools: null,
  startup_timeout_sec: null,
  tool_timeout_sec: 300
};

test('Codex installed launcher preserves the bounded wait timeout and strict checks', async () => {
  for (const [flag, command] of [['--installed', 'nofax'], ['--nofax-cmd', 'nofax.cmd']]) {
    const preview = await run(['mcp-config', 'codex', flag]);
    assert.equal(preview.code, 0, preview.stderr);
    assert.equal(preview.stdout, `[mcp_servers.nofax]\ncommand = "${command}"\nargs = ["mcp"]\ntool_timeout_sec = 300\n`);
    const registration = { ...codexRegistration, transport: { ...codexRegistration.transport, command, args: ['mcp'] } };
    const args = ['mcp-config', 'codex', flag, '--check', '--explain'];
    assert.equal((await run(args, JSON.stringify(registration))).code, 0);
    const wrongTimeout = await run(args, JSON.stringify({ ...registration, tool_timeout_sec: 60 }));
    assert.equal(wrongTimeout.code, 1);
    assert.deepEqual(JSON.parse(wrongTimeout.stdout).reasons, ['timeout_mismatch']);
    assert.equal((await run(['mcp-config', 'codex', '--check'], JSON.stringify(registration))).code, 1);
  }
});

test('MCP launcher flags are mutually exclusive and command scoped', async () => {
  for (const flags of [
    ['--installed', '--npx-cmd'], ['--installed', '--nofax-cmd'],
    ['--npx-cmd', '--nofax-cmd'], ['--installed', '--installed'], ['--nofax-cmd', '--nofax-cmd']
  ]) {
    const rejected = await run(['mcp-config', 'vscode', ...flags]);
    assert.equal(rejected.code, 1);
    assert.equal(rejected.stdout, '');
  }
  assert.equal((await run(['doctor', '--installed'])).code, 1);
});

test('Codex MCP configuration previews TOML and checks native JSON without effects', async () => {
  const preview = await run(['mcp-config', 'codex']);
  assert.equal(preview.code, 0);
  assert.equal(preview.stdout, '[mcp_servers.nofax]\ncommand = "npx"\nargs = ["-y","nofax","mcp"]\ntool_timeout_sec = 300\n');
  for (const registration of [
    codexRegistration,
    { name: 'nofax', enabled: true, transport: { type: 'stdio', ...launch }, tool_timeout_sec: 300 },
    { ...codexRegistration, transport: { ...codexRegistration.transport, env: {} }, disabled_tools: [] }
  ]) {
    const checked = await run(['mcp-config', 'codex', '--check'], JSON.stringify(registration));
    assert.equal(checked.code, 0, checked.stderr);
    assert.deepEqual(JSON.parse(checked.stdout), {
      settingsCheck: 'matches_preview', authorization: 'none', registration: 'matches'
    });
  }
  const windows = await run(['mcp-config', 'codex', '--npx-cmd']);
  assert.equal(windows.code, 0);
  assert.match(windows.stdout, /command = "npx\.cmd"/);
  assert.match(windows.stdout, /tool_timeout_sec = 300/);
  const registration = JSON.stringify({ ...codexRegistration,
    transport: { ...codexRegistration.transport, command: 'npx.cmd' } });
  assert.equal((await run(['mcp-config', 'codex', '--npx-cmd', '--check'], registration)).code, 0);
  assert.equal((await run(['mcp-config', 'codex', '--check'], registration)).code, 1);
});

test('Codex MCP check reports disabled, custom or incorrect registrations without disclosure', async () => {
  for (const registration of [
    { ...codexRegistration, name: 'other' },
    { ...codexRegistration, enabled: false, disabled_reason: 'SYNTHETIC_SECRET' },
    { ...codexRegistration, transport: { type: 'streamable_http', url: 'https://example.invalid' } },
    { ...codexRegistration, transport: { ...codexRegistration.transport, args: ['-y', 'nofax'] } },
    { ...codexRegistration, transport: { ...codexRegistration.transport, env: { TOKEN: 'SYNTHETIC_SECRET' } } },
    { ...codexRegistration, transport: { ...codexRegistration.transport, env_vars: ['SYNTHETIC_SECRET'] } },
    { ...codexRegistration, transport: { ...codexRegistration.transport, cwd: 'SYNTHETIC_SECRET' } },
    { ...codexRegistration, enabled_tools: [] },
    { ...codexRegistration, disabled_tools: ['nofax_wait_for_response'] },
    { ...codexRegistration, tool_timeout_sec: undefined },
    { ...codexRegistration, tool_timeout_sec: null },
    { ...codexRegistration, tool_timeout_sec: 60 },
    { ...codexRegistration, tool_timeout_sec: 600 },
    { ...codexRegistration, future_field: 'SYNTHETIC_SECRET' }
  ]) {
    const checked = await run(['mcp-config', 'codex', '--check'], JSON.stringify(registration));
    assert.equal(checked.code, 1);
    assert.deepEqual(JSON.parse(checked.stdout), {
      settingsCheck: 'needs_attention', authorization: 'none', registration: 'different'
    });
  }
  for (const input of [
    '', 'SYNTHETIC_SECRET', 'null', '[]',
    '{"name":"nofax","enabled":true,"transport":[]}',
    '{"name":"nofax","enabled":true,"enabled":false,"transport":{}}',
    JSON.stringify({ mcp_servers: { nofax: launch } })
  ]) {
    const checked = await run(['mcp-config', 'codex', '--check'], input);
    assert.equal(checked.code, 1);
    assert.equal(checked.stdout, '');
    assert.match(checked.stderr, /NOFAX_MCP_SETTINGS_INVALID/);
  }
});

test('Claude Code project configuration checks are conservative and metadata-only', async () => {
  const preview = await run(['mcp-config', 'claude-code', '--npx-cmd']);
  assert.equal(preview.code, 0);
  const entry = JSON.parse(preview.stdout).mcpServers.nofax;
  assert.deepEqual(entry, { type: 'stdio', ...launch, command: 'npx.cmd' });
  assert.equal((await run(['mcp-config', 'claude-code', '--npx-cmd', '--check'], preview.stdout)).code, 0);
  for (const [settings, registration] of [
    [{ mcpServers: { other: launch } }, 'missing'],
    [{ mcpServers: { nofax: { ...entry, args: ['-y', 'nofax'] } } }, 'different'],
    [{ mcpServers: { nofax: { ...entry, env: { TOKEN: 'SYNTHETIC_SECRET' } } } }, 'different'],
    [{ mcpServers: { nofax: { type: 'http', url: 'https://example.invalid' } } }, 'different']
  ]) {
    const result = await run(['mcp-config', 'claude-code', '--npx-cmd', '--check'], JSON.stringify(settings));
    assert.equal(result.code, 1);
    assert.deepEqual(JSON.parse(result.stdout), {
      settingsCheck: 'needs_attention', authorization: 'none', registration
    });
  }
});

test('mcp-config distinguishes missing and different registrations without leaking settings', async () => {
  for (const [settings, registration] of [
    [{ mcpServers: { other: launch } }, 'missing'],
    [{ mcpServers: { nofax: { ...launch, timeout: 60 } } }, 'different'],
    [{ mcpServers: { nofax: { ...launch, timeout: 300, env: { TOKEN: 'SYNTHETIC_SECRET' } } } }, 'different'],
    [{ mcpServers: { nofax: { ...launch, timeout: 300, args: ['-y', 'nofax'] } } }, 'different']
  ]) {
    const check = await run(['mcp-config', 'pi', '--check'], JSON.stringify(settings));
    assert.equal(check.code, 1);
    assert.deepEqual(JSON.parse(check.stdout), {
      settingsCheck: 'needs_attention', authorization: 'none', registration
    });
  }
});

test('mcp-config --check --explain identifies fixed mismatch categories across JSON clients', async () => {
  for (const [client, key, entry] of clients) {
    const args = ['mcp-config', client, '--check', '--explain'];
    const check = (settings) => run(args, JSON.stringify(settings));
    const matched = await check({ [key]: { nofax: entry } });
    assert.equal(matched.code, 0);
    assert.deepEqual(JSON.parse(matched.stdout).reasons, []);
    const missing = await check({ [key]: { other: launch } });
    assert.equal(missing.code, 1);
    assert.deepEqual(JSON.parse(missing.stdout).reasons, ['registration_missing']);
    const different = await check({ [key]: { nofax: {
      ...entry, command: 'SYNTHETIC_SECRET', args: ['-y', 'nofax'],
      SYNTHETIC_SECRET: 'private value'
    } } });
    assert.equal(different.code, 1);
    assert.deepEqual(JSON.parse(different.stdout), {
      settingsCheck: 'needs_attention', authorization: 'none', registration: 'different',
      reasons: ['command_mismatch', 'arguments_mismatch', 'custom_settings']
    });
  }
  const pi = await run(['mcp-config', 'pi', '--check', '--explain'], JSON.stringify({
    mcpServers: { nofax: { ...launch, timeout: 60 } }
  }));
  assert.deepEqual(JSON.parse(pi.stdout).reasons, ['timeout_mismatch']);
  const vscode = await run(['mcp-config', 'vscode', '--check', '--explain'], JSON.stringify({
    servers: { nofax: { ...launch, type: 'http' } }
  }));
  assert.deepEqual(JSON.parse(vscode.stdout).reasons, ['transport_mismatch']);
});

test('Codex explanation distinguishes disabled registrations and redacts all custom settings', async () => {
  const args = ['mcp-config', 'codex', '--check', '--explain'];
  for (const timeout of [undefined, null, 60, 240, 600]) {
    const mismatch = await run(args, JSON.stringify({ ...codexRegistration, tool_timeout_sec: timeout }));
    assert.equal(mismatch.code, 1);
    assert.deepEqual(JSON.parse(mismatch.stdout).reasons, ['timeout_mismatch']);
    assert.equal(JSON.parse(mismatch.stdout).authorization, 'none');
  }
  const result = await run(args, JSON.stringify({
    ...codexRegistration, enabled: false, disabled_reason: 'SYNTHETIC_SECRET',
    enabled_tools: ['SYNTHETIC_SECRET'], tool_timeout_sec: 60,
    transport: { ...codexRegistration.transport, env: { TOKEN: 'SYNTHETIC_SECRET' } }
  }));
  assert.equal(result.code, 1);
  assert.deepEqual(JSON.parse(result.stdout), {
    settingsCheck: 'needs_attention', authorization: 'none', registration: 'different',
    reasons: ['registration_disabled', 'tool_restrictions', 'timeout_mismatch', 'custom_environment']
  });
  const launchMismatch = await run(args, JSON.stringify({
    ...codexRegistration, name: 'SYNTHETIC_SECRET', future_field: 'SYNTHETIC_SECRET',
    transport: { ...codexRegistration.transport, type: 'streamable_http',
      command: 'SYNTHETIC_SECRET', args: ['SYNTHETIC_SECRET'], cwd: 'SYNTHETIC_SECRET' }
  }));
  assert.equal(launchMismatch.code, 1);
  assert.deepEqual(JSON.parse(launchMismatch.stdout).reasons, [
    'registration_name_mismatch', 'transport_mismatch', 'command_mismatch',
    'arguments_mismatch', 'custom_working_directory', 'custom_settings'
  ]);
  const matched = await run(args, JSON.stringify(codexRegistration));
  assert.equal(matched.code, 0);
  assert.deepEqual(JSON.parse(matched.stdout).reasons, []);
  const bad = await run(args, '{"name":"SYNTHETIC_SECRET","name":"nofax"}');
  assert.equal(bad.code, 1);
  assert.equal(bad.stdout, '');
  assert.match(bad.stderr, /NOFAX_MCP_SETTINGS_INVALID/);
});

test('mcp-config explanation is opt-in and requires a check', async () => {
  for (const args of [
    ['mcp-config', 'pi', '--explain'],
    ['mcp-config', 'pi', '--check', '--explain', '--explain'],
    ['doctor', '--explain']
  ]) {
    const rejected = await run(args);
    assert.equal(rejected.code, 1);
    assert.equal(rejected.stdout, '');
  }
});

test('mcp-config rejects malformed, ambiguous or oversized settings without echoing input', async () => {
  for (const text of [
    'SYNTHETIC_SECRET', 'null', '[]', '{"servers":null}', '{"servers":{"nofax":[]}}',
    '{"servers":{"nofax":{},"nofax":{"command":"SYNTHETIC_SECRET"}}}',
    '{"servers":{"nofax":{"timeout":300.00000000000000001}}}',
    Buffer.from([0xff]),
    ' '.repeat(1024 * 1024 + 1)
  ]) {
    const result = await run(['mcp-config', 'vscode', '--check'], text);
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /NOFAX_MCP_SETTINGS_INVALID/);
  }
  for (const args of [
    ['mcp-config'], ['mcp-config', 'SYNTHETIC_SECRET'],
    ['mcp-config', 'vscode', '--npx-cmd', '--npx-cmd'],
    ['mcp-config', 'pi', 'extra']
  ]) {
    const result = await run(args);
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
  }
});

test('real CLI previews and checks piped settings before Nofax is initialized', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-mcp-config-'));
  t.after(() => rmdir(home));
  const bin = fileURLToPath(new URL('../bin/nofax.mjs', import.meta.url));
  const invoke = (args, input) => spawnSync(process.execPath, [bin, ...args], {
    encoding: 'utf8', input, env: { ...process.env, NOFAX_HOME: home }, timeout: 5000
  });
  const help = invoke(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /mcp-config <vscode\|gemini\|claude-code\|claude-desktop\|pi\|codex>/);
  assert.match(help.stdout, /\[--check \[--explain\]\]/);
  assert.match(help.stdout, /\[--npx-cmd\|--installed\|--nofax-cmd\]/);
  const preview = invoke(['mcp-config', 'vscode']);
  assert.equal(preview.status, 0);
  const checked = invoke(['mcp-config', 'vscode', '--check'], preview.stdout);
  assert.equal(checked.status, 0);
  assert.equal(JSON.parse(checked.stdout).authorization, 'none');
  const installed = invoke(['mcp-config', 'vscode', '--installed']);
  assert.equal(installed.status, 0);
  assert.deepEqual(JSON.parse(installed.stdout), { servers: { nofax: { type: 'stdio', command: 'nofax', args: ['mcp'] } } });
  const installedCheck = invoke(['mcp-config', 'vscode', '--installed', '--check'], installed.stdout);
  assert.equal(installedCheck.status, 0);
  assert.equal(JSON.parse(installedCheck.stdout).authorization, 'none');
  const claudePreview = invoke(['mcp-config', 'claude-code']);
  assert.equal(claudePreview.status, 0);
  assert.deepEqual(JSON.parse(claudePreview.stdout), { mcpServers: { nofax: { type: 'stdio', ...launch } } });
  const claudeCheck = invoke(['mcp-config', 'claude-code', '--check'], claudePreview.stdout);
  assert.equal(claudeCheck.status, 0);
  assert.equal(JSON.parse(claudeCheck.stdout).authorization, 'none');
  for (const [flag, executable] of [['--installed', 'nofax'], ['--nofax-cmd', 'nofax.cmd']]) {
    const desktop = invoke(['mcp-config', 'claude-desktop', flag]);
    assert.equal(desktop.status, 0, desktop.stderr);
    assert.deepEqual(JSON.parse(desktop.stdout), { mcpServers: { nofax: { command: executable, args: ['mcp'] } } });
    const desktopCheck = invoke(['mcp-config', 'claude-desktop', flag, '--check', '--explain'], desktop.stdout);
    assert.equal(desktopCheck.status, 0, desktopCheck.stderr);
    assert.deepEqual(JSON.parse(desktopCheck.stdout), {
      settingsCheck: 'matches_preview', authorization: 'none', registration: 'matches', reasons: []
    });
  }
  const codexPreview = invoke(['mcp-config', 'codex']);
  assert.equal(codexPreview.status, 0);
  assert.match(codexPreview.stdout, /^\[mcp_servers\.nofax\]/);
  assert.match(codexPreview.stdout, /tool_timeout_sec = 300/);
  const codexCheck = invoke(['mcp-config', 'codex', '--check'], JSON.stringify(codexRegistration));
  assert.equal(codexCheck.status, 0);
  assert.equal(JSON.parse(codexCheck.stdout).authorization, 'none');
  const explained = invoke(['mcp-config', 'vscode', '--check', '--explain'], JSON.stringify({
    servers: { nofax: { type: 'stdio', command: 'npx', args: ['-y', 'nofax'] } }
  }));
  assert.equal(explained.status, 1);
  assert.deepEqual(JSON.parse(explained.stdout).reasons, ['arguments_mismatch']);
  assert.deepEqual(await readdir(home), []);
});
