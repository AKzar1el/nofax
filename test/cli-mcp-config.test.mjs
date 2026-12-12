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

const codexRegistration = {
  name: 'nofax',
  enabled: true,
  disabled_reason: null,
  transport: { type: 'stdio', ...launch, env: null, env_vars: [], cwd: null },
  enabled_tools: null,
  disabled_tools: null,
  startup_timeout_sec: null,
  tool_timeout_sec: null
};

test('Codex MCP configuration previews TOML and checks native JSON without effects', async () => {
  const preview = await run(['mcp-config', 'codex']);
  assert.equal(preview.code, 0);
  assert.equal(preview.stdout, '[mcp_servers.nofax]\ncommand = "npx"\nargs = ["-y","nofax","mcp"]\n');
  for (const registration of [
    codexRegistration,
    { name: 'nofax', enabled: true, transport: { type: 'stdio', ...launch } },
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
    { ...codexRegistration, tool_timeout_sec: 60 },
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
  assert.match(help.stdout, /mcp-config <vscode\|gemini\|claude-code\|pi\|codex>/);
  const preview = invoke(['mcp-config', 'vscode']);
  assert.equal(preview.status, 0);
  const checked = invoke(['mcp-config', 'vscode', '--check'], preview.stdout);
  assert.equal(checked.status, 0);
  assert.equal(JSON.parse(checked.stdout).authorization, 'none');
  const claudePreview = invoke(['mcp-config', 'claude-code']);
  assert.equal(claudePreview.status, 0);
  assert.deepEqual(JSON.parse(claudePreview.stdout), { mcpServers: { nofax: { type: 'stdio', ...launch } } });
  const claudeCheck = invoke(['mcp-config', 'claude-code', '--check'], claudePreview.stdout);
  assert.equal(claudeCheck.status, 0);
  assert.equal(JSON.parse(claudeCheck.stdout).authorization, 'none');
  const codexPreview = invoke(['mcp-config', 'codex']);
  assert.equal(codexPreview.status, 0);
  assert.match(codexPreview.stdout, /^\[mcp_servers\.nofax\]/);
  const codexCheck = invoke(['mcp-config', 'codex', '--check'], JSON.stringify(codexRegistration));
  assert.equal(codexCheck.status, 0);
  assert.equal(JSON.parse(codexCheck.stdout).authorization, 'none');
  assert.deepEqual(await readdir(home), []);
});
