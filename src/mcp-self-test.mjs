import { spawn } from 'node:child_process';
import { mkdtemp, realpath, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { MCP_TOOL_NAMES } from './mcp-server.mjs';

const PROTOCOL_VERSION = '2025-11-25';
const MAX_OUTPUT = 256 * 1024;
const TIMEOUT_MS = 10000;

// Exercise the installed entrypoint, not a native client's configuration or
// the user's real request directory. Only discovery and read-only calls are sent.
export async function testMcpStdio(expectedVersion) {
  const report = {
    mcpStdio: 'failed', handshake: 'not_tested', toolDiscovery: 'not_tested',
    readOnlyCheck: 'not_tested', nativeClient: 'not_tested',
    notificationDelivery: 'not_tested', humanApproval: 'not_tested', authorization: 'none'
  };
  let home;
  let child;
  let closed;
  let timer;
  try {
    home = await mkdtemp(join(await realpath(tmpdir()), 'nofax-mcp-self-test-'));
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
              send({ id: 3, method: 'tools/call', params: { name: 'nofax_list_pending', arguments: { limit: 1 } } });
            } else {
              if (result.isError || !isDeepStrictEqual(result.structuredContent, { status: 'ok', requests: [] })) return fail();
              report.readOnlyCheck = 'verified';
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
      // The isolated read-only check should leave its fresh directory empty.
      // Do not recursively delete unexpected files.
      try { await rmdir(home); } catch {
        report.mcpStdio = 'failed';
        report.errorCode = 'NOFAX_MCP_SELF_TEST_CLEANUP';
      }
    }
  }
  return report;
}
