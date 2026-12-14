import { spawn } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { MCP_TOOL_NAMES } from './mcp-server.mjs';

const PROTOCOL_VERSION = '2025-11-25';
const MAX_OUTPUT = 256 * 1024;
const TIMEOUT_MS = 10000;

const pendingRequest = {
  requestId: 'nfx_self_test_pending_00000001', kind: 'approval', status: 'pending',
  createdAt: '2026-01-01T00:00:00.000Z'
};
const resolvedRequest = {
  requestId: 'nfx_self_test_choice_000000001', kind: 'choice', status: 'resolved',
  createdAt: '2026-01-01T00:01:00.000Z', resolvedAt: '2026-01-01T00:02:00.000Z'
};

function fixtureRecord(metadata, allowed, terminal = {}) {
  return JSON.stringify({
    version: 1, ...metadata, allowed,
    responseTopic: 'nofax_r_synthetic_self_test_00000000', ...terminal
  }) + '\n';
}

function matchesToolResult(result, expected) {
  return !result.isError && isDeepStrictEqual(result.structuredContent, expected) &&
    isDeepStrictEqual(result.content, [{ type: 'text', text: JSON.stringify(result.structuredContent) }]);
}

// Exercise the installed entrypoint, not a native client's configuration or
// the user's real request directory. Only discovery and read-only calls are sent.
export async function testMcpStdio(expectedVersion) {
  const report = {
    mcpStdio: 'failed', handshake: 'not_tested', toolDiscovery: 'not_tested',
    readOnlyCheck: 'not_tested', recoveryCheck: 'not_tested', nativeClient: 'not_tested',
    notificationDelivery: 'not_tested', humanApproval: 'not_tested', authorization: 'none'
  };
  let home;
  let child;
  let closed;
  let timer;
  let requestsDir;
  const fixtures = new Map();
  try {
    home = await mkdtemp(join(await realpath(tmpdir()), 'nofax-mcp-self-test-'));
    // Neither record has a transport configuration. The terminal-only choice
    // deliberately uses the word "allow" without being an approval.
    const directory = join(home, 'requests');
    await mkdir(directory, { mode: 0o700 });
    requestsDir = directory;
    for (const [name, contents] of [
      [pendingRequest.requestId + '.json', fixtureRecord(pendingRequest, ['allow', 'deny'])],
      [resolvedRequest.requestId + '.terminal.json', fixtureRecord(resolvedRequest, ['allow'], { decision: 'allow' })]
    ]) {
      await writeFile(join(requestsDir, name), contents, { flag: 'wx', mode: 0o600 });
      fixtures.set(name, contents);
    }
    const cli = fileURLToPath(new URL('../bin/nofax.mjs', import.meta.url));
    child = spawn(process.execPath, [cli, 'mcp'], {
      env: { ...process.env, NOFAX_HOME: home },
      stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true
    });
    report.handshake = 'failed';
    closed = new Promise((resolve) => child.once('close', resolve));
    await new Promise((resolve, reject) => {
      let stage = 1;
      let buffer = '';
      let bytes = 0;
      let finished = false;
      const fail = () => {
        if (finished) return;
        finished = true;
        reject(new Error('NOFAX_MCP_SELF_TEST_FAILED'));
      };
      const send = (message) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
      const call = (id, name, args) => send({ id, method: 'tools/call', params: { name, arguments: args } });
      child.once('error', fail);
      child.once('close', fail);
      child.stdin.on('error', fail);
      child.stdout.on('error', fail);
      timer = setTimeout(fail, TIMEOUT_MS);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        if (finished) return;
        bytes += Buffer.byteLength(chunk);
        if (bytes > MAX_OUTPUT) return fail();
        buffer += chunk;
        let newline;
        while (!finished && (newline = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          try {
            const response = JSON.parse(line);
            if (response?.jsonrpc !== '2.0' || response.id !== stage || response.error || !response.result) return fail();
            const result = response.result;
            if (stage === 1) {
              if (result.protocolVersion !== PROTOCOL_VERSION || result.serverInfo?.name !== 'nofax' ||
                  result.serverInfo.version !== expectedVersion) return fail();
              report.handshake = 'verified';
              report.toolDiscovery = 'failed';
              stage = 2;
              send({ method: 'notifications/initialized' });
              send({ id: 2, method: 'tools/list', params: {} });
            } else if (stage === 2) {
              if (!Array.isArray(result.tools) || result.nextCursor ||
                  !isDeepStrictEqual(result.tools.map((tool) => tool.name).sort(), [...MCP_TOOL_NAMES].sort())) return fail();
              const pending = result.tools.find((tool) => tool.name === 'nofax_list_pending');
              if (pending.annotations?.readOnlyHint !== true || pending.annotations.openWorldHint !== false) return fail();
              report.toolDiscovery = 'verified';
              report.readOnlyCheck = 'failed';
              stage = 3;
              call(3, 'nofax_list_pending', { limit: 1 });
            } else if (stage === 3) {
              if (!matchesToolResult(result, { status: 'ok', requests: [pendingRequest] })) return fail();
              report.readOnlyCheck = 'verified';
              report.recoveryCheck = 'failed';
              stage = 4;
              call(4, 'nofax_list_request_history', { limit: 2 });
            } else if (stage === 4) {
              if (!matchesToolResult(result, { status: 'ok', requests: [resolvedRequest, pendingRequest] })) return fail();
              stage = 5;
              call(5, 'nofax_get_request', { requestId: resolvedRequest.requestId, metadataOnly: true });
            } else if (stage === 5) {
              if (!matchesToolResult(result, { status: 'ok', request: resolvedRequest })) return fail();
              stage = 6;
              call(6, 'nofax_wait_for_response', { requestId: pendingRequest.requestId, localOnly: true });
            } else if (stage === 6) {
              const expected = {
                status: 'pending', requestId: pendingRequest.requestId, mustWait: true,
                instruction: 'No terminal response is recorded locally. Do not infer approval or resend the request. Call nofax_wait_for_response with requestId "' + pendingRequest.requestId + '" and omit localOnly to collect the human response; repeat while pending.',
                kind: 'approval'
              };
              if (!matchesToolResult(result, expected)) return fail();
              stage = 7;
              call(7, 'nofax_wait_for_response', { requestId: resolvedRequest.requestId, localOnly: true });
            } else {
              if (!matchesToolResult(result, {
                status: 'resolved', requestId: resolvedRequest.requestId, decision: 'allow',
                instruction: 'Human choice received. Apply only that explicit choice within the caller\'s existing authority.',
                kind: 'choice'
              })) return fail();
              report.recoveryCheck = 'verified';
              finished = true;
              resolve();
            }
          } catch {
            fail();
          }
        }
      });
      send({ id: 1, method: 'initialize', params: {
        protocolVersion: PROTOCOL_VERSION, capabilities: {},
        clientInfo: { name: 'nofax-self-test', version: expectedVersion }
      } });
    });
    report.mcpStdio = 'verified';
  } catch {
    // Never echo raw protocol data, child stderr, paths, or environmental secrets.
  } finally {
    clearTimeout(timer);
    if (child) {
      child.stdin.destroy();
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    }
    if (home) {
      // Remove only the exact, unchanged fixtures created by this invocation.
      // Unexpected or modified files are evidence of an unsafe read; preserve them.
      try {
        if (await realpath(home) !== home) throw new Error('NOFAX_MCP_SELF_TEST_CLEANUP');
        if (requestsDir) {
          if (await realpath(requestsDir) !== requestsDir ||
              !isDeepStrictEqual((await readdir(home)).sort(), ['requests']) ||
              !isDeepStrictEqual((await readdir(requestsDir)).sort(), [...fixtures.keys()].sort())) {
            throw new Error('NOFAX_MCP_SELF_TEST_CLEANUP');
          }
          for (const [name, contents] of fixtures) {
            const path = join(requestsDir, name);
            if (!(await lstat(path)).isFile() || await readFile(path, 'utf8') !== contents) {
              throw new Error('NOFAX_MCP_SELF_TEST_CLEANUP');
            }
          }
          for (const name of fixtures.keys()) await unlink(join(requestsDir, name));
          await rmdir(requestsDir);
        }
        await rmdir(home);
      } catch {
        report.mcpStdio = 'failed';
        report.errorCode = 'NOFAX_MCP_SELF_TEST_CLEANUP';
      }
    }
  }
  return report;
}
