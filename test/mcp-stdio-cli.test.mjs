import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { MCP_TOOL_NAMES } from '../src/mcp-server.mjs';
import { testMcpStdio } from '../src/mcp-self-test.mjs';
import { savePendingRequest, resolveRequest } from '../src/requests.mjs';
import { runCli } from '../src/cli.mjs';

test('installed CLI can qualify MCP, hooks and CLI recovery without configuration, delivery or human authority', { timeout: 45000 }, async (t) => {
  const cli = fileURLToPath(new URL('../bin/nofax.mjs', import.meta.url));
  const home = await mkdtemp(join(tmpdir(), 'nofax-self-test-caller-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const fixtureTemp = await mkdtemp(join(tmpdir(), 'nofax-self-test-temp-'));
  t.after(() => rm(fixtureTemp, { recursive: true, force: true }));
  const original = '{"private":"SYNTHETIC_CONFIG_MARKER", broken';
  await writeFile(join(home, 'config.json'), original);
  const run = (...args) => spawnSync(process.execPath, [cli, 'test', ...args], {
    encoding: 'utf8', windowsHide: true, timeout: 30000,
    env: { ...process.env, NOFAX_HOME: home, TMPDIR: fixtureTemp, TMP: fixtureTemp, TEMP: fixtureTemp }
  });
  const result = run('--mcp');
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    mcpStdio: 'verified', handshake: 'verified', toolDiscovery: 'verified',
    readOnlyCheck: 'verified', recoveryCheck: 'verified', nativeClient: 'not_tested',
    notificationDelivery: 'not_tested', humanApproval: 'not_tested', authorization: 'none'
  });
  assert.equal(result.stderr, '');
  const offline = run('--offline');
  assert.ifError(offline.error);
  assert.equal(offline.status, 0, offline.stderr);
  const qualification = JSON.parse(offline.stdout);
  assert.equal(offline.stderr, '');
  assert.equal(qualification.offline, 'verified');
  assert.deepEqual(qualification.mcp, JSON.parse(result.stdout));
  assert.deepEqual(qualification.cli, {
    cliRecovery: 'verified', metadataCheck: 'verified', pendingCheck: 'verified',
    choiceCheck: 'verified', approvalExitCheck: 'verified', authorization: 'none'
  });
  const cliRecovery = run('--cli-recovery');
  assert.ifError(cliRecovery.error);
  assert.equal(cliRecovery.status, 0, cliRecovery.stderr);
  assert.equal(cliRecovery.stderr, '');
  assert.deepEqual(JSON.parse(cliRecovery.stdout), {
    ...qualification.cli, nativeClient: 'not_tested',
    notificationDelivery: 'not_tested', humanApproval: 'not_tested'
  });
  const hooks = run('--hooks');
  assert.ifError(hooks.error);
  assert.equal(hooks.status, 0, hooks.stderr);
  assert.deepEqual(qualification.hooks, JSON.parse(hooks.stdout));
  assert.equal(qualification.nativeClient, 'not_tested');
  assert.equal(qualification.notificationDelivery, 'not_tested');
  assert.equal(qualification.humanApproval, 'not_tested');
  assert.equal(qualification.authorization, 'none');
  for (const mode of ['--round-trip', '--refinement-round-trip', '--durable-round-trip', '--mcp', '--hooks', '--offline', '--cli-recovery']) {
    const invalid = run('--offline', mode);
    assert.ifError(invalid.error);
    assert.equal(invalid.status, 1);
    assert.equal(invalid.stdout, '');
    assert.match(invalid.stderr, /NOFAX_(TEST_MODE_CONFLICT|DUPLICATE_FLAG)/);
  }
  for (const flags of [['--mcp', '--round-trip'], ['--mcp', '--mcp'], ['--cli-recovery', '--cli-recovery'], ['--cli-recovery', '--json']]) {
    const invalid = run(...flags);
    assert.ifError(invalid.error);
    assert.equal(invalid.status, 1);
    assert.equal(invalid.stdout, '');
    assert.match(invalid.stderr, /NOFAX_(TEST_MODE_CONFLICT|DUPLICATE_FLAG)/);
  }
  assert.deepEqual(await readdir(home), ['config.json']);
  assert.equal(await readFile(join(home, 'config.json'), 'utf8'), original);
  assert.deepEqual(await readdir(fixtureTemp), []);
});

test('standalone CLI recovery qualification runs only the offline CLI stage and sanitizes failures', async () => {
  for (const status of ['verified', 'failed', 'throws']) {
    let stdout = '';
    let stderr = '';
    const calls = [];
    const unexpected = async () => { calls.push('unexpected'); throw new Error('unexpected operation'); };
    const code = await runCli(['test', '--cli-recovery'], {
      stdout: { write: value => { stdout += value; } },
      stderr: { write: value => { stderr += value; } },
      loadConfigImpl: unexpected, sendNotificationImpl: unexpected,
      requestApprovalImpl: unexpected, requestChoiceImpl: unexpected,
      requestRefinementImpl: unexpected, requestStartImpl: unexpected,
      testHookAdaptersImpl: unexpected, testMcpStdioImpl: unexpected,
      testCliRecoveryImpl: async () => {
        calls.push('cli');
        if (status === 'throws') throw new Error('synthetic private failure');
        return { cliRecovery: status, authorization: 'none' };
      }
    });
    assert.deepEqual(calls, ['cli']);
    assert.equal(code, status === 'verified' ? 0 : 1);
    const result = JSON.parse(stdout);
    assert.equal(result.cliRecovery, status === 'throws' ? 'failed' : status);
    for (const field of ['nativeClient', 'notificationDelivery', 'humanApproval']) {
      assert.equal(result[field], 'not_tested');
    }
    assert.equal(result.authorization, 'none');
    assert.equal(stderr, '');
    assert.doesNotMatch(stdout, /synthetic private failure/);
  }
});

test('MCP self-test fails closed on a server identity mismatch', { timeout: 15000 }, async () => {
  const result = await testMcpStdio('0.0.0-unexpected');
  assert.deepEqual(result, {
    mcpStdio: 'failed', handshake: 'failed', toolDiscovery: 'not_tested',
    readOnlyCheck: 'not_tested', recoveryCheck: 'not_tested', nativeClient: 'not_tested',
    notificationDelivery: 'not_tested', humanApproval: 'not_tested', authorization: 'none'
  });
});

test('combined offline qualification reports every stage after any stage fails', async () => {
  for (const failedStage of ['hooks', 'mcp', 'cli']) {
    const calls = [];
    let stdout = '';
    let stderr = '';
    const noEffect = async () => assert.fail('offline qualification attempted a live operation');
    const stage = (name, field) => async () => {
      calls.push(name);
      if (name === failedStage) throw new Error('synthetic private failure');
      return { [field]: 'verified' };
    };
    const code = await runCli(['test', '--offline'], {
      stdout: { write: value => { stdout += value; } },
      stderr: { write: value => { stderr += value; } },
      loadConfigImpl: noEffect, sendNotificationImpl: noEffect,
      requestApprovalImpl: noEffect, requestChoiceImpl: noEffect,
      requestRefinementImpl: noEffect, requestStartImpl: noEffect,
      testHookAdaptersImpl: stage('hooks', 'hookAdapters'),
      testMcpStdioImpl: stage('mcp', 'mcpStdio'),
      testCliRecoveryImpl: stage('cli', 'cliRecovery')
    });
    assert.equal(code, 1);
    assert.deepEqual(calls, ['hooks', 'mcp', 'cli']);
    const result = JSON.parse(stdout);
    assert.equal(result.offline, 'failed');
    assert.equal(result.hooks.hookAdapters, failedStage === 'hooks' ? 'failed' : 'verified');
    assert.equal(result.mcp.mcpStdio, failedStage === 'mcp' ? 'failed' : 'verified');
    assert.equal(result.cli.cliRecovery, failedStage === 'cli' ? 'failed' : 'verified');
    assert.equal(result.authorization, 'none');
    assert.equal(result.humanApproval, 'not_tested');
    assert.doesNotMatch(stdout + stderr, /synthetic private failure/);
  }
});

test('packaged CLI entrypoint negotiates MCP over stdio and recovers request IDs without authority', { timeout: 20000 }, async (t) => {
  const cli = fileURLToPath(new URL('../bin/nofax.mjs', import.meta.url));
  const isolatedHome = await mkdtemp(join(tmpdir(), 'nofax-stdio-history-'));
  t.after(() => rm(isolatedHome, { recursive: true, force: true }));
  const pendingId = 'nfx_aaaaaaaaaaaaaaaaaaaaaaaa';
  const resolvedId = 'nfx_bbbbbbbbbbbbbbbbbbbbbbbb';
  const pendingTime = '2026-09-22T00:01:00.000Z';
  const resolvedTime = '2026-09-22T00:02:00.000Z';
  const earlierTime = '2026-09-22T00:00:00.000Z';
  const responseTopic = 'nofax_r_abcdefghijklmnopqrstuvwxyz123456';
  await savePendingRequest({ home: isolatedHome, request: {
    version: 1, requestId: pendingId, kind: 'approval', status: 'pending',
    allowed: ['allow', 'deny'], responseTopic, createdAt: pendingTime
  } });
  await savePendingRequest({ home: isolatedHome, request: {
    version: 1, requestId: resolvedId, kind: 'refinement', status: 'pending',
    allowed: ['refine'], responseTopic, createdAt: earlierTime
  } });
  await resolveRequest({ home: isolatedHome, requestId: resolvedId,
    response: { decision: 'refine', text: 'private human text' }, resolvedAt: resolvedTime });
  const directory = join(isolatedHome, 'requests');
  await unlink(join(directory, resolvedId + '.json'));
  const snapshot = async () => Promise.all((await readdir(directory)).sort().map(async (name) =>
    [name, await readFile(join(directory, name), 'utf8')]));
  const before = await snapshot();
  const child = spawn(process.execPath, [cli, 'mcp'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env, NOFAX_HOME: isolatedHome }
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (data) => { stderr = (stderr + data).slice(-4000); });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();

  async function receive() {
    let timeout;
    try {
      const next = await Promise.race([
        lines.next(),
        new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error('MCP stdio response timeout: ' + stderr)), 10000);
        })
      ]);
      assert.equal(next.done, false, 'server closed stdout: ' + stderr);
      return JSON.parse(next.value);
    } finally {
      clearTimeout(timeout);
    }
  }

  function send(message) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }

  try {
    send({
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'nofax-stdio-smoke', version: '1.0.0' }
      }
    });
    const initialization = await receive();
    assert.equal(initialization.id, 1);
    assert.equal(initialization.result.serverInfo.name, 'nofax');
    const packageVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
    assert.equal(initialization.result.serverInfo.version, packageVersion);
    assert.equal(initialization.result.protocolVersion, '2025-11-25');
    assert.match(initialization.result.instructions, /Do not infer approval/);

    send({ method: 'notifications/initialized' });
    send({ id: 2, method: 'tools/list', params: {} });
    const listing = await receive();
    assert.equal(listing.id, 2);
    assert.deepEqual(
      listing.result.tools.map((tool) => tool.name).sort(),
      [...MCP_TOOL_NAMES].sort()
    );
    const wait = listing.result.tools.find((tool) => tool.name === 'nofax_wait_for_response');
    assert.equal(wait.annotations.readOnlyHint, false);
    assert.equal(wait.inputSchema.properties.localOnly.type, 'boolean');
    assert.equal(wait.inputSchema.required.includes('localOnly'), false);
    assert.deepEqual(wait.inputSchema.properties.expectedKind.enum, ['approval', 'choice', 'refinement']);
    assert.equal(wait.inputSchema.required.includes('expectedKind'), false);
    assert.deepEqual(wait.outputSchema.properties.kind?.enum, ['approval', 'choice', 'refinement']);
    assert.ok(wait.outputSchema.required.includes('kind'));
    const notify = listing.result.tools.find((tool) => tool.name === 'nofax_notify');
    assert.match(notify.description, /never counts as approval/);
    assert.equal(notify.inputSchema.properties.priority.type, 'integer');
    assert.equal(notify.inputSchema.properties.priority.minimum, 1);
    assert.equal(notify.inputSchema.properties.priority.maximum, 5);
    assert.equal(notify.inputSchema.required.includes('priority'), false);
    const history = listing.result.tools.find((tool) => tool.name === 'nofax_list_request_history');
    assert.ok(history, 'local MCP history must be discoverable');
    assert.equal(history.annotations.readOnlyHint, true);
    assert.equal(history.annotations.openWorldHint, false);
    assert.deepEqual(history.inputSchema.properties.kind.enum, ['approval', 'choice', 'refinement']);
    assert.deepEqual(history.inputSchema.properties.status.enum, ['pending', 'resolved']);
    assert.equal(history.inputSchema.properties.since.type, 'string');
    assert.equal(history.inputSchema.properties.before.type, 'string');
    assert.deepEqual(history.inputSchema.properties.timeField.enum, ['created', 'resolved']);
    assert.equal((history.inputSchema.required ?? []).includes('timeField'), false);
    const getRequest = listing.result.tools.find((tool) => tool.name === 'nofax_get_request');
    assert.equal(getRequest.inputSchema.properties.metadataOnly?.type, 'boolean');
    assert.equal(getRequest.inputSchema.required.includes('metadataOnly'), false);
    assert.equal(getRequest.annotations.readOnlyHint, true);
    const callHistory = async (id, args) => {
      send({ id, method: 'tools/call', params: { name: 'nofax_list_request_history', arguments: args } });
      const response = await receive();
      assert.equal(response.id, id);
      return response;
    };
    const expected = [
      { requestId: pendingId, kind: 'approval', status: 'pending', createdAt: pendingTime },
      { requestId: resolvedId, kind: 'refinement', status: 'resolved', createdAt: earlierTime, resolvedAt: resolvedTime }
    ];
    const inspect = async (id, args) => {
      send({ id, method: 'tools/call', params: { name: 'nofax_get_request', arguments: args } });
      const response = await receive();
      assert.equal(response.id, id);
      return response;
    };
    for (const [id, request] of [[30, expected[0]], [31, expected[1]]]) {
      const response = await inspect(id, { requestId: request.requestId, metadataOnly: true });
      assert.deepEqual(response.result.structuredContent, { status: 'ok', request });
      assert.deepEqual(response.result.content, [{ type: 'text', text: JSON.stringify(response.result.structuredContent) }]);
    }
    for (const [id, request, exitCode] of [[50, expected[0], 3], [51, expected[1], 4]]) {
      const local = (...args) => spawnSync(process.execPath, [cli, ...args], {
        env: { ...process.env, NOFAX_HOME: isolatedHome }, encoding: 'utf8', windowsHide: true,
        timeout: 10000
      });
      const output = local('request-status', request.requestId, '--handoff');
      assert.equal(output.status, 0, output.stderr);
      assert.equal(output.stderr, '');
      const receipt = JSON.parse(output.stdout);
      const response = await inspect(id, { requestId: request.requestId, handoff: true, metadataOnly: false });
      assert.equal(response.result?.isError, undefined);
      assert.deepEqual(response.result.structuredContent, { status: 'ok', ...receipt });
      assert.deepEqual(receipt.request, request);
      const handoff = receipt.handoff;
      assert.deepEqual(handoff.cli, { command: 'nofax', args: ['request-wait', request.requestId, '--expect-kind', request.kind, '--local-only'] });
      assert.deepEqual(handoff.mcp, { name: 'nofax_wait_for_response', arguments: {
        requestId: request.requestId, expectedKind: request.kind, localOnly: true
      } });
      assert.equal(handoff.authorization, 'none');
      assert.match(handoff.instruction, /original request/);
      assert.doesNotMatch(JSON.stringify(receipt), /private human text|responseTopic|decision\"\s*:/);
      const recovered = local(...handoff.cli.args);
      assert.equal(recovered.status, exitCode, recovered.stderr);
      send({ id: id + 10, method: 'tools/call', params: handoff.mcp });
      const remote = await receive();
      assert.equal(remote.id, id + 10);
      assert.equal(remote.result?.isError, undefined);
      const cliResult = JSON.parse(recovered.stdout);
      const mcpResult = remote.result.structuredContent;
      for (const key of ['requestId', 'kind', 'status', 'decision', 'mustWait']) {
        assert.equal(cliResult[key], mcpResult[key]);
      }
    }
    const invalidHandoff = await inspect(52, { requestId: resolvedId, handoff: 'true' });
    assert.ok(invalidHandoff.error || invalidHandoff.result?.isError);
    const legacy = await inspect(32, { requestId: resolvedId });
    assert.deepEqual(legacy.result.structuredContent, { status: 'ok', request: {
      ...expected[1], decision: 'refine', text: 'private human text'
    } });
    const explicitFull = await inspect(33, { requestId: resolvedId, metadataOnly: false });
    assert.deepEqual(explicitFull.result.structuredContent, legacy.result.structuredContent);
    const invalidMode = await inspect(34, { requestId: resolvedId, metadataOnly: 'true' });
    assert.ok(invalidMode.error || invalidMode.result?.isError, 'invalid metadata-only mode must fail');
    assert.deepEqual(await snapshot(), before);
    const full = await callHistory(3, {});
    assert.deepEqual(full.result.structuredContent, { status: 'ok', requests: expected });
    assert.deepEqual(full.result.content, [{ type: 'text', text: JSON.stringify(full.result.structuredContent) }]);
    const limited = await callHistory(4, { limit: 1 });
    assert.deepEqual(limited.result.structuredContent, { status: 'ok', requests: expected.slice(0, 1) });
    const filtered = await callHistory(7, { kind: 'refinement', status: 'resolved', limit: 1 });
    assert.deepEqual(filtered.result.structuredContent, { status: 'ok', requests: expected.slice(1) });
    const unmatched = await callHistory(8, { kind: 'approval', status: 'resolved' });
    assert.deepEqual(unmatched.result.structuredContent, { status: 'ok', requests: [] });
    const windowed = await callHistory(21, { since: earlierTime, before: pendingTime, limit: 1 });
    assert.deepEqual(windowed.result.structuredContent, { status: 'ok', requests: expected.slice(1) });
    const resolvedWindow = await callHistory(41, { timeField: 'resolved', since: pendingTime, limit: 1 });
    assert.deepEqual(resolvedWindow.result.structuredContent, { status: 'ok', requests: expected.slice(1) });
    const conflictingStatus = await callHistory(42, { timeField: 'resolved', status: 'pending' });
    assert.ok(conflictingStatus.error || conflictingStatus.result?.isError, 'resolved time with pending status must fail');
    const invalidWindow = await callHistory(22, { since: pendingTime, before: earlierTime });
    assert.ok(invalidWindow.error || invalidWindow.result?.isError, 'reversed time window must fail');
    const invalidStatus = await callHistory(9, { status: 'approved' });
    assert.ok(invalidStatus.error || invalidStatus.result?.isError, 'invalid status must fail');
    const invalid = await callHistory(5, { limit: 101 });
    assert.ok(invalid.error || invalid.result?.isError, 'invalid limit must fail');
    assert.deepEqual(await snapshot(), before);
    assert.deepEqual(await readdir(isolatedHome), ['requests']);
    // Inspect an unresolved record with no transport configuration. The
    // offline mode must neither poll nor mutate durable request state.
    send({ id: 13, method: 'tools/call', params: {
      name: 'nofax_wait_for_response', arguments: { requestId: pendingId, localOnly: true, expectedKind: 'approval' }
    } });
    const localPending = await receive();
    assert.equal(localPending.id, 13);
    assert.equal(localPending.result?.isError, undefined);
    const snapshotResult = localPending.result.structuredContent;
    assert.equal(snapshotResult.status, 'pending');
    assert.equal(snapshotResult.kind, 'approval');
    assert.equal(snapshotResult.requestId, pendingId);
    assert.equal(snapshotResult.mustWait, true);
    assert.equal('decision' in snapshotResult, false);
    assert.equal('responseTopic' in snapshotResult, false);
    assert.match(snapshotResult.instruction, /omit localOnly/);
    assert.match(snapshotResult.instruction, /Keep expectedKind "approval"/);
    send({ id: 40, method: 'tools/call', params: {
      name: 'nofax_wait_for_response', arguments: { requestId: pendingId, expectedKind: 'choice', waitSeconds: 1 }
    } });
    const kindMismatch = await receive();
    assert.equal(kindMismatch.id, 40);
    assert.ok(kindMismatch.error || kindMismatch.result?.isError);
    assert.match(JSON.stringify(kindMismatch), /NOFAX_REQUEST_KIND_MISMATCH/);
    assert.equal(kindMismatch.result?.structuredContent, undefined);
    send({ id: 14, method: 'tools/call', params: {
      name: 'nofax_wait_for_response', arguments: { requestId: pendingId, localOnly: true, waitSeconds: 1 }
    } });
    const conflict = await receive();
    assert.equal(conflict.id, 14);
    assert.ok(conflict.error || conflict.result?.isError, 'conflicting wait modes must fail');
    assert.deepEqual(await snapshot(), before);
    // Recover terminal decisions through the actual stdio tool, without a
    // transport configuration or any real notification. A choice named allow
    // must remain distinguishable from approval in machine-readable output.
    const choiceId = 'nfx_cccccccccccccccccccccccc';
    await savePendingRequest({ home: isolatedHome, request: {
      version: 1, requestId: choiceId, kind: 'choice', status: 'pending',
      allowed: ['allow'], responseTopic, createdAt: earlierTime
    } });
    await resolveRequest({ home: isolatedHome, requestId: choiceId,
      response: { decision: 'allow' }, resolvedAt: resolvedTime });
    await resolveRequest({ home: isolatedHome, requestId: pendingId,
      response: { decision: 'allow' }, resolvedAt: resolvedTime });
    const beforeWait = await snapshot();
    for (const [id, requestId, kind, decision] of [
      [10, choiceId, 'choice', 'allow'],
      [11, pendingId, 'approval', 'allow'],
      [12, resolvedId, 'refinement', 'refine']
    ]) {
      const receipt = await inspect(id + 100, { requestId, handoff: true });
      const handoff = receipt.result.structuredContent.handoff;
      assert.equal(handoff.authorization, 'none');
      assert.equal(receipt.result.structuredContent.request.decision, undefined);
      assert.equal(receipt.result.structuredContent.request.text, undefined);
      const local = spawnSync(process.execPath, [cli, ...handoff.cli.args], {
        env: { ...process.env, NOFAX_HOME: isolatedHome }, encoding: 'utf8', windowsHide: true,
        timeout: 10000
      });
      assert.equal(local.status, kind === 'approval' ? 0 : 4, local.stderr);
      send({ id, method: 'tools/call', params: handoff.mcp });
      const response = await receive();
      assert.equal(response.id, id);
      assert.equal(response.result?.isError, undefined);
      const result = response.result.structuredContent;
      assert.equal(result.status, 'resolved');
      assert.equal(result.requestId, requestId);
      assert.equal(result.kind, kind);
      assert.equal(result.decision, decision);
      assert.equal(JSON.parse(local.stdout).decision, decision);
      assert.equal('responseTopic' in result, false);
      if (kind === 'choice') assert.match(result.instruction, /Human choice received/);
      assert.deepEqual(response.result.content, [{ type: 'text', text: JSON.stringify(result) }]);
    }
    for (const [id, expectedKind] of [[41, 'approval'], [42, 'invalid']]) {
      send({ id, method: 'tools/call', params: {
        name: 'nofax_wait_for_response', arguments: { requestId: resolvedId, localOnly: true, expectedKind }
      } });
      const response = await receive();
      assert.equal(response.id, id);
      assert.ok(response.error || response.result?.isError);
      assert.equal(response.result?.structuredContent, undefined);
      assert.doesNotMatch(JSON.stringify(response), /private human text/);
    }
    assert.deepEqual(await snapshot(), beforeWait);
    assert.deepEqual(await readdir(isolatedHome), ['requests']);
    await writeFile(join(directory, resolvedId + '.terminal.json'), '{invalid');
    const corrupt = await callHistory(6, { kind: 'approval', limit: 1 });
    assert.ok(corrupt.error || corrupt.result?.isError, 'corruption outside result limit must fail closed');
  } finally {
    child.stdin.end();
    child.kill();
  }
});
