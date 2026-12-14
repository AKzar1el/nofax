import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const temporaryRoot = realpathSync(tmpdir());
const npm = process.env.npm_execpath;
assert.ok(npm, 'Run via npm run test:package');

function inside(parent, child) {
  const path = relative(parent, child);
  return path !== '' && !isAbsolute(path) && path !== '..' && !path.startsWith('../') && !path.startsWith('..\\');
}

assert.notEqual(temporaryRoot, root);
assert.ok(!inside(root, temporaryRoot), 'Package verification must run outside the checkout');
const workspace = mkdtempSync(join(temporaryRoot, 'nofax-package-smoke-'));

function checkedOutput(label, result) {
  if (result.error || result.status !== 0) {
    const npmCode = /(?:npm ERR!|npm error) code ([A-Z0-9_]+)/.exec(result.stderr ?? '')?.[1];
    throw new Error(`${label} failed (${result.error?.code ?? npmCode ?? result.status ?? result.signal})`);
  }
  return result.stdout;
}

function run(label, args, { cwd, env = process.env, timeout = 120_000 } = {}) {
  return checkedOutput(label, spawnSync(process.execPath, args, {
    cwd, env, timeout, encoding: 'utf8', windowsHide: true, maxBuffer: 4 * 1024 * 1024
  }));
}

function runInstalledLauncher(mode, { cwd, env }) {
  // Use only fixed commands and the consumer's explicit npm bin path, never a
  // globally installed nofax on PATH. Windows .cmd shims require a shell.
  const args = mode === 'version' ? ['--version'] : ['test', '--offline'];
  const options = { cwd, env, timeout: 60_000, encoding: 'utf8', windowsHide: true, maxBuffer: 4 * 1024 * 1024 };
  const result = process.platform === 'win32'
    ? spawnSync(`.\\node_modules\\.bin\\nofax.cmd ${args.join(' ')}`, { ...options, shell: true })
    : spawnSync('./node_modules/.bin/nofax', args, options);
  return checkedOutput(`installed launcher ${mode}`, result);
}

try {
  assert.equal(realpathSync(workspace), workspace);
  assert.ok(inside(temporaryRoot, workspace));
  const metadata = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const packed = JSON.parse(run('npm pack', [npm, 'pack', '--json', '--ignore-scripts', '--pack-destination', workspace], { cwd: root }));
  assert.equal(packed.length, 1);
  const filename = `${metadata.name}-${metadata.version}.tgz`;
  assert.equal(packed[0].filename, filename);
  const tarball = join(workspace, filename);
  assert.equal(realpathSync(tarball), tarball);
  assert.ok(packed[0].files.some(({ path }) => path === 'bin/nofax.mjs'));

  const consumer = join(workspace, 'consumer');
  const fixtureTemp = join(workspace, 'fixtures');
  const home = join(workspace, 'home');
  for (const directory of [consumer, fixtureTemp, home]) mkdirSync(directory);
  const env = { ...process.env, NOFAX_HOME: home, TMPDIR: fixtureTemp, TMP: fixtureTemp, TEMP: fixtureTemp };
  writeFileSync(join(consumer, 'package.json'), '{"private":true}\n');
  // Use the actual consumer install path, not a symlink into the source tree.
  // npm may read public registry metadata on a cold cache; no Nofax transport is used.
  run('npm install tarball', [npm, 'install', '--global=false', '--prefix', consumer, '--ignore-scripts', '--no-audit', '--no-fund',
    '--no-package-lock', '--prefer-offline', '--fetch-retries=0', '--fetch-timeout=30000', tarball], { cwd: consumer, env });

  const installed = join(consumer, 'node_modules', metadata.name);
  assert.equal(realpathSync(installed), installed);
  assert.ok(inside(workspace, installed));
  assert.ok(!inside(root, installed));
  const installedMetadata = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'));
  assert.equal(installedMetadata.name, metadata.name);
  assert.equal(installedMetadata.version, metadata.version);
  assert.equal(installedMetadata.bin.nofax, 'bin/nofax.mjs');
  assert.ok(existsSync(join(consumer, 'node_modules', '.bin', process.platform === 'win32' ? 'nofax.cmd' : 'nofax')));

  const launcher = join(consumer, 'node_modules', '.bin', process.platform === 'win32' ? 'nofax.cmd' : 'nofax');
  assert.equal(realpathSync(launcher), process.platform === 'win32' ? launcher : join(installed, 'bin', 'nofax.mjs'));
  assert.equal(runInstalledLauncher('version', { cwd: consumer, env }).trim(), metadata.version);
  const qualification = JSON.parse(runInstalledLauncher('offline', { cwd: consumer, env }));
  assert.equal(qualification.offline, 'verified');
  assert.equal(qualification.mcp.mcpStdio, 'verified');
  assert.equal(qualification.hooks.hookAdapters, 'verified');
  assert.equal(qualification.cli.cliRecovery, 'verified');
  for (const stage of ['nativeClient', 'notificationDelivery', 'humanApproval']) {
    assert.equal(qualification[stage], 'not_tested');
  }
  assert.equal(qualification.authorization, 'none');
  console.log('Installed npm launcher verified: version and combined offline qualification.');

  // These existing offline fixtures import and launch only the installed files.
  // The fixture copies are added after packing; they are not distribution files.
  const fixtureDirectory = join(installed, 'test');
  mkdirSync(fixtureDirectory);
  const fixtures = ['cli-mcp-config.test.mjs', 'cli-hook-config-check.test.mjs', 'mcp-stdio-cli.test.mjs', 'hook-self-test.test.mjs'];
  for (const name of fixtures) copyFileSync(join(root, 'test', name), join(fixtureDirectory, name));
  const result = run('installed CLI and MCP stdio fixtures', ['--test', ...fixtures.map(name => join(fixtureDirectory, name))],
    { cwd: consumer, env, timeout: 60_000 });
  console.log(result.split(/\r?\n/).filter(line => /^# (tests|pass|fail) /.test(line)).join('\n'));
  console.log('Installed npm tarball verified: CLI version, registration previews/checks, MCP handshake and recovery, CLI recovery exit codes, and synthetic hook adapter decisions. No notification delivery or human approval tested.');
} finally {
  // Only remove this invocation's fresh, physically verified temporary directory.
  assert.equal(realpathSync(workspace), workspace);
  assert.ok(inside(temporaryRoot, workspace) && !inside(root, workspace));
  rmSync(workspace, { recursive: true });
}
