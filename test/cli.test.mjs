import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runCli } from '../src/cli.mjs';
import { loadConfig } from '../src/config.mjs';
import { savePendingRequest, resolveRequest } from '../src/requests.mjs';

function capture() {
  let text = '';
  return { write: (chunk) => { text += String(chunk); }, read: () => text };
}

test('doctor checks local setup without exposing capabilities or sending notifications', async () => {
  const stdout = capture();
  const stderr = capture();
  const topic = 'nofax_abcdefghijklmnopqrstuvwxyzABCDEF';
  const server = 'https://private-notification.example.invalid';
  const noEffect = async () => { throw new Error('DOCTOR_MUST_BE_READ_ONLY'); };
  assert.equal(await runCli(['doctor'], {
    stdout, stderr,
    loadConfigImpl: async () => ({ version: 1, server, topic, timeoutSeconds: 725 }),
    initConfigImpl: noEffect, sendNotificationImpl: noEffect,
    requestApprovalImpl: noEffect, requestRefinementImpl: noEffect,
    listPendingRequestsImpl: noEffect
  }), 0);
  assert.deepEqual(JSON.parse(stdout.read()), {
    localConfig: 'valid', notificationDelivery: 'not_tested',
    humanApproval: 'not_tested', nextStep: 'nofax test'
  });
  assert.equal(stderr.read(), '');
  assert.doesNotMatch(stdout.read(), new RegExp(topic));
  assert.doesNotMatch(stdout.read(), /private-notification/);
});

test('doctor publish-auth checks the real local publishing preconditions without side effects', async () => {
  const topic = 'nofax_abcdefghijklmnopqrstuvwxyzABCDEF';
  const validToken = 'tk_SYNTHETIC_0123456789';
  const invalidToken = 'SYNTHETIC invalid token';
  const https = 'https://private-notification.example.invalid';
  const http = 'http://127.0.0.1:3456';
  for (const [server, token, code, status, errorCode] of [
    [https, validToken, 0, 'syntax_valid'],
    [https, undefined, 1, 'not_configured'],
    [https, '', 1, 'invalid', 'NOFAX_NTFY_AUTH_TOKEN_INVALID'],
    [https, invalidToken, 1, 'invalid', 'NOFAX_NTFY_AUTH_TOKEN_INVALID'],
    [http, validToken, 1, 'invalid', 'NOFAX_NTFY_AUTH_REQUIRES_HTTPS']
  ]) {
    const stdout = capture();
    const stderr = capture();
    let effects = 0;
    const noEffect = async () => { effects += 1; throw new Error('MUST_NOT_SEND'); };
    assert.equal(await runCli(['doctor', '--publish-auth'], {
      env: token === undefined ? {} : { NOFAX_NTFY_TOKEN: token }, stdout, stderr,
      loadConfigImpl: async () => ({ version: 1, server, topic, timeoutSeconds: 30 }),
      initConfigImpl: noEffect, sendNotificationImpl: noEffect,
      requestApprovalImpl: noEffect, requestRefinementImpl: noEffect
    }), code);
    const report = JSON.parse(stdout.read());
    assert.equal(report.localConfig, 'valid');
    assert.deepEqual(report.publishAuth, { status, ...(errorCode ? { errorCode } : {}) });
    assert.equal(report.serverAuthentication, 'not_tested');
    assert.equal(report.notificationDelivery, 'not_tested');
    assert.equal(report.humanApproval, 'not_tested');
    assert.equal(effects, 0);
    assert.equal(stderr.read(), '');
    assert.doesNotMatch(stdout.read(), /SYNTHETIC|private-notification|127\.0\.0\.1|abcdefghijklmnopqrstuvwxyzABCDEF/);
  }
});

test('doctor publish-auth checks the executable process environment and preserves disposable config', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-doctor-publish-auth-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = join(home, 'config.json');
  const original = JSON.stringify({
    version: 1, server: 'https://private-notification.example.invalid',
    topic: 'nofax_abcdefghijklmnopqrstuvwxyzABCDEF', timeoutSeconds: 30
  });
  await writeFile(path, original);
  const cli = fileURLToPath(new URL('../bin/nofax.mjs', import.meta.url));
  for (const [token, code, status] of [
    ['tk_SYNTHETIC_0123456789', 0, 'syntax_valid'],
    ['SYNTHETIC invalid token', 1, 'invalid']
  ]) {
    const result = spawnSync(process.execPath, [cli, 'doctor', '--publish-auth'], {
      env: { ...process.env, NOFAX_HOME: home, NOFAX_NTFY_TOKEN: token },
      encoding: 'utf8', timeout: 10000, windowsHide: true
    });
    assert.ifError(result.error);
    assert.equal(result.status, code, result.stderr);
    assert.equal(result.stderr, '');
    const report = JSON.parse(result.stdout);
    assert.equal(report.publishAuth.status, status);
    assert.equal(report.serverAuthentication, 'not_tested');
    assert.equal(report.notificationDelivery, 'not_tested');
    assert.equal(report.humanApproval, 'not_tested');
    assert.doesNotMatch(result.stdout, /SYNTHETIC|private-notification|abcdefghijklmnopqrstuvwxyzABCDEF/);
  }
  assert.equal(await readFile(path, 'utf8'), original);
  assert.deepEqual(await readdir(home), ['config.json']);
});

test('doctor publish-auth preserves config recovery guidance and does not check invalid setup', async () => {
  const stdout = capture();
  const stderr = capture();
  assert.equal(await runCli(['doctor', '--publish-auth'], {
    env: { NOFAX_NTFY_TOKEN: 'tk_SYNTHETIC_0123456789' }, stdout, stderr,
    loadConfigImpl: async () => { throw new Error('NOFAX_NOT_INITIALIZED'); }
  }), 1);
  assert.deepEqual(JSON.parse(stdout.read()), {
    localConfig: 'not_initialized', publishAuth: { status: 'not_tested' },
    serverAuthentication: 'not_tested', notificationDelivery: 'not_tested',
    humanApproval: 'not_tested', nextStep: 'nofax init'
  });
  assert.equal(stderr.read(), '');
});

test('doctor publish-auth rejects duplicate flags and extraneous arguments', async () => {
  for (const args of [['doctor', '--publish-auth', '--publish-auth'], ['doctor', '--publish-auth', 'unexpected'], ['notify', '--publish-auth']]) {
    let reads = 0;
    assert.equal(await runCli(args, {
      stdout: capture(), stderr: capture(),
      loadConfigImpl: async () => { reads += 1; throw new Error('MUST_NOT_READ'); }
    }), 1);
    assert.equal(reads, 0);
  }
});

test('doctor reports uninitialized local setup without creating any files', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-doctor-missing-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const stdout = capture();
  const stderr = capture();
  const before = await readdir(home);
  assert.equal(await runCli(['doctor'], { env: { NOFAX_HOME: home }, stdout, stderr }), 1);
  assert.deepEqual(JSON.parse(stdout.read()), {
    localConfig: 'not_initialized', notificationDelivery: 'not_tested',
    humanApproval: 'not_tested', nextStep: 'nofax init'
  });
  assert.deepEqual(await readdir(home), before);
  assert.equal(stderr.read(), '');
});

test('doctor treats legacy topics as rotation-required without disclosing the topic', async () => {
  const stdout = capture();
  const stderr = capture();
  const topic = 'M9_aBcD2'.repeat(4);
  assert.equal(await runCli(['doctor'], {
    stdout, stderr,
    loadConfigImpl: async () => ({
      version: 1, server: 'https://ntfy.sh', topic, timeoutSeconds: 300
    }),
    sendNotificationImpl: async () => { throw new Error('MUST_NOT_SEND'); }
  }), 1);
  assert.deepEqual(JSON.parse(stdout.read()), {
    localConfig: 'legacy_topic', notificationDelivery: 'not_tested',
    humanApproval: 'not_tested', nextStep: 'nofax init --force'
  });
  assert.doesNotMatch(stdout.read() + stderr.read(), new RegExp(topic));
});

test('doctor reports malformed local data without overwriting or echoing its contents', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-doctor-corrupt-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const original = '{"secret":"SYNTHETIC_PRIVATE_MARKER", broken';
  await writeFile(join(home, 'config.json'), original);
  const stdout = capture();
  const stderr = capture();
  assert.equal(await runCli(['doctor'], { env: { NOFAX_HOME: home }, stdout, stderr }), 1);
  assert.deepEqual(JSON.parse(stdout.read()), {
    localConfig: 'invalid', errorCode: 'NOFAX_CONFIG_INVALID_JSON',
    notificationDelivery: 'not_tested', humanApproval: 'not_tested',
    nextStep: 'review local configuration; if replacing, use nofax init --force --server URL'
  });
  assert.equal(await readFile(join(home, 'config.json'), 'utf8'), original);
  assert.doesNotMatch(stdout.read() + stderr.read(), /SYNTHETIC_PRIVATE_MARKER/);
});

test('doctor advises explicit server selection for invalid saved endpoints without disclosing or changing them', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-doctor-server-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = join(home, 'config.json');
  const topic = 'nofax_abcdefghijklmnopqrstuvwxyzABCDEF';
  for (const [server, errorCode] of [
    [null, 'NOFAX_SERVER_INVALID'],
    ['ftp://private.example.invalid', 'NOFAX_SERVER_PROTOCOL'],
    ['https://private.example.invalid/secret', 'NOFAX_SERVER_PATH'],
    ['https://private:secret@example.invalid', 'NOFAX_SERVER_CREDENTIALS'],
    ['http://private.example.invalid', 'NOFAX_SERVER_INSECURE_HTTP']
  ]) {
    const original = JSON.stringify({ version: 1, server, topic, timeoutSeconds: 300 });
    await writeFile(path, original);
    const stdout = capture();
    const stderr = capture();
    const noEffect = async () => { throw new Error('MUST_NOT_RECOVER_OR_SEND'); };
    assert.equal(await runCli(['doctor'], {
      env: { NOFAX_HOME: home }, stdout, stderr,
      initConfigImpl: noEffect, sendNotificationImpl: noEffect
    }), 1);
    assert.deepEqual(JSON.parse(stdout.read()), {
      localConfig: 'invalid', errorCode,
      notificationDelivery: 'not_tested', humanApproval: 'not_tested',
      nextStep: 'review local configuration; if replacing, use nofax init --force --server URL'
    });
    assert.equal(await readFile(path, 'utf8'), original);
    assert.doesNotMatch(stdout.read() + stderr.read(), /private|secret|abcdefghijklmnopqrstuvwxyzABCDEF/);
  }
});

test('doctor does not expose unrecognized strings resembling diagnostic codes', async () => {
  const stdout = capture();
  const stderr = capture();
  assert.equal(await runCli(['doctor'], {
    stdout, stderr,
    loadConfigImpl: async () => { throw new Error('NOFAX_SYNTHETIC_PRIVATE_MARKER'); }
  }), 1);
  assert.equal(JSON.parse(stdout.read()).errorCode, 'NOFAX_CONFIG_UNAVAILABLE');
  assert.doesNotMatch(stdout.read() + stderr.read(), /SYNTHETIC_PRIVATE_MARKER/);
});

test('doctor does not echo arbitrary filesystem errors or attempt a recovery write', async () => {
  const stdout = capture();
  const stderr = capture();
  const noEffect = async () => { throw new Error('UNAUTHORIZED_RECOVERY'); };
  assert.equal(await runCli(['doctor'], {
    stdout, stderr,
    loadConfigImpl: async () => { throw new Error('SYNTHETIC_SENSITIVE_PATH_WITH_TOKEN'); },
    initConfigImpl: noEffect, sendNotificationImpl: noEffect
  }), 1);
  assert.deepEqual(JSON.parse(stdout.read()), {
    localConfig: 'invalid', errorCode: 'NOFAX_CONFIG_UNAVAILABLE',
    notificationDelivery: 'not_tested', humanApproval: 'not_tested',
    nextStep: 'review local configuration'
  });
  assert.equal(stderr.read(), '');
  assert.doesNotMatch(stdout.read(), /SYNTHETIC_SENSITIVE|UNAUTHORIZED_RECOVERY/);
});

test('hook-config renders a config-aware Gemini preview without installing or contacting anything', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-hook-config-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = join(home, 'config.json');
  const original = JSON.stringify({
    version: 1, server: 'https://private-notification.example.invalid',
    topic: 'nofax_abcdefghijklmnopqrstuvwxyzABCDEF', timeoutSeconds: 725
  });
  await writeFile(path, original);
  const noEffect = async () => { throw new Error('HOOK_CONFIG_MUST_BE_READ_ONLY'); };
  const stdout = capture();
  const stderr = capture();
  assert.equal(await runCli(['hook-config', 'gemini'], {
    env: { NOFAX_HOME: home }, stdout, stderr,
    initConfigImpl: noEffect, sendNotificationImpl: noEffect,
    requestApprovalImpl: noEffect, requestRefinementImpl: noEffect,
    listPendingRequestsImpl: noEffect, loadRequestImpl: noEffect,
    runMcpServerImpl: noEffect
  }), 0);
  assert.deepEqual(JSON.parse(stdout.read()), { hooks: {
    BeforeTool: [{
      matcher: 'run_shell_command|write_file|replace',
      hooks: [{ name: 'nofax-approval', type: 'command', command: 'nofax hook gemini', timeout: 755000 }]
    }],
    Notification: [{
      matcher: 'ToolPermission',
      hooks: [{ name: 'nofax-notification', type: 'command', command: 'nofax hook gemini' }]
    }]
  } });
  assert.equal(stderr.read(), '');
  assert.doesNotMatch(stdout.read(), /private-notification|abcdefghijklmnopqrstuvwxyzABCDEF/);
  const cli = fileURLToPath(new URL('../bin/nofax.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'hook-config', 'gemini'], {
    env: { ...process.env, NOFAX_HOME: home }, encoding: 'utf8',
    timeout: 10000, windowsHide: true
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), JSON.parse(stdout.read()));
  assert.equal(await readFile(path, 'utf8'), original);
  assert.deepEqual(await readdir(home), ['config.json']);
});

test('hook-config previews the documented Claude and Codex PermissionRequest hooks', async () => {
  for (const adapter of ['claude', 'codex']) {
    const stdout = capture();
    const stderr = capture();
    assert.equal(await runCli(['hook-config', adapter], {
      stdout, stderr,
      loadConfigImpl: async () => ({
        version: 1, server: 'https://ntfy.sh',
        topic: 'nofax_abcdefghijklmnopqrstuvwxyzABCDEF', timeoutSeconds: 300
      })
    }), 0);
    assert.deepEqual(JSON.parse(stdout.read()), { hooks: {
      PermissionRequest: [{
        matcher: '.*',
        hooks: [{
          type: 'command', command: `nofax hook ${adapter}`,
          ...(adapter === 'codex' ? { statusMessage: 'Waiting for Nofax approval' } : {})
        }]
      }]
    } });
    assert.equal(stderr.read(), '');
  }
});

test('hook-config rejects unsupported or extra arguments before reading config', async () => {
  for (const args of [
    ['hook-config'], ['hook-config', 'unsupported'],
    ['hook-config', 'gemini', 'extra'], ['hook-config', 'codex', '--force']
  ]) {
    const stdout = capture();
    const stderr = capture();
    let loads = 0;
    assert.equal(await runCli(args, {
      stdout, stderr, loadConfigImpl: async () => { loads += 1; }
    }), 1);
    assert.equal(loads, 0);
    assert.equal(stdout.read(), '');
  }
});

test('hook-config emits no snippet for missing, invalid or legacy local setup', async () => {
  for (const [loadConfigImpl, expected] of [
    [async () => { throw new Error('NOFAX_NOT_INITIALIZED'); }, /nofax init/],
    [async () => { throw new Error('SYNTHETIC_PRIVATE_PATH'); }, /nofax doctor/],
    [async () => ({
      version: 1, server: 'https://ntfy.sh', topic: 'M9_aBcD2'.repeat(4), timeoutSeconds: 300
    }), /init --force/]
  ]) {
    const stdout = capture();
    const stderr = capture();
    assert.equal(await runCli(['hook-config', 'gemini'], { stdout, stderr, loadConfigImpl }), 1);
    assert.equal(stdout.read(), '');
    assert.match(stderr.read(), expected);
    assert.doesNotMatch(stderr.read(), /SYNTHETIC_PRIVATE_PATH|M9_aBcD2/);
  }
});

test('config masks its notification capability by default and reveals it only on request', async () => {
  const topic = 'nofax_abcdefghijklmnopqrstuvwxyzABCDEF';
  const config = { version: 1, server: 'https://ntfy.example.invalid', topic, timeoutSeconds: 725 };
  const sideEffect = async () => { throw new Error('CONFIG_MUST_NOT_CONTACT_PHONE'); };
  for (const [args, expectedTopic] of [
    [['config'], '[REDACTED]'],
    [['config', '--show-topic'], topic]
  ]) {
    const stdout = capture();
    const stderr = capture();
    const code = await runCli(args, {
      stdout, stderr,
      loadConfigImpl: async () => config,
      initConfigImpl: sideEffect,
      sendNotificationImpl: sideEffect,
      requestApprovalImpl: sideEffect
    });
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(stdout.read()), { ...config, topic: expectedTopic });
    assert.equal(stderr.read(), '');
    if (expectedTopic !== topic) assert.doesNotMatch(stdout.read(), new RegExp(topic));
  }
});

test('config never reveals a legacy repeated topic even with an explicit reveal flag', async () => {
  const topic = 'M9_aBcD2'.repeat(4);
  const config = { version: 1, server: 'https://ntfy.sh', topic, timeoutSeconds: 300 };
  for (const args of [['config'], ['config', '--show-topic']]) {
    const stdout = capture();
    const stderr = capture();
    assert.equal(await runCli(args, {
      stdout, stderr, loadConfigImpl: async () => config,
      sendNotificationImpl: async () => { throw new Error('MUST_NOT_SEND'); }
    }), 0);
    assert.deepEqual(JSON.parse(stdout.read()), { ...config, topic: '[ROTATION_REQUIRED]' });
    assert.match(stderr.read(), /init --force/);
    assert.doesNotMatch(stdout.read() + stderr.read(), new RegExp(topic));
  }
});

test('pending lists only local public request metadata with a bounded limit', async () => {
  const stdout = capture();
  const stderr = capture();
  let calls = 0;
  const code = await runCli(['pending', '--limit', '1'], {
    stdout, stderr,
    loadConfigImpl: async () => { throw new Error('PENDING_MUST_NOT_READ_NOTIFICATION_CONFIG'); },
    sendNotificationImpl: async () => { throw new Error('PENDING_MUST_NOT_NOTIFY'); },
    requestApprovalImpl: async () => { throw new Error('PENDING_MUST_NOT_APPROVE'); },
    listPendingRequestsImpl: async ({ limit }) => {
      calls += 1;
      assert.equal(limit, 1);
      return [{
        requestId: 'req_pending_example', kind: 'approval', status: 'pending',
        createdAt: '2026-11-11T02:00:00.000Z',
        title: 'SECRET_TITLE', message: 'SECRET_MESSAGE', topic: 'SECRET_TOPIC',
        text: 'SECRET_DECISION_TEXT'
      }];
    }
  });
  assert.equal(code, 0);
  assert.equal(calls, 1);
  assert.deepEqual(JSON.parse(stdout.read()), { requests: [{
    requestId: 'req_pending_example', kind: 'approval', status: 'pending',
    createdAt: '2026-11-11T02:00:00.000Z'
  }] });
  assert.equal(stderr.read(), '');
  assert.doesNotMatch(stdout.read(), /SECRET_/);
});

test('pending reads real local records and excludes a human-denied terminal request', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-cli-pending-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const record = {
    version: 1, requestId: 'nfx_abcdefghijklmnopqrstuvwx', kind: 'approval',
    responseTopic: 'nofax_r_private_response_capability', allowed: ['allow', 'deny'],
    status: 'pending', createdAt: '2026-11-11T02:00:00.000Z'
  };
  await savePendingRequest({ home, request: record });
  await savePendingRequest({ home, request: {
    ...record, requestId: 'nfx_abcdefghijklmnopqrstuvw0',
    createdAt: '2026-11-11T02:01:00.000Z'
  } });
  await resolveRequest({
    home, requestId: record.requestId, response: { decision: 'deny' },
    resolvedAt: '2026-11-11T02:02:00.000Z'
  });
  const stdout = capture();
  const stderr = capture();
  assert.equal(await runCli(['pending'], {
    env: { NOFAX_HOME: home }, stdout, stderr
  }), 0);
  assert.deepEqual(JSON.parse(stdout.read()), { requests: [{
    requestId: 'nfx_abcdefghijklmnopqrstuvw0', kind: 'approval',
    status: 'pending', createdAt: '2026-11-11T02:01:00.000Z'
  }] });
  assert.equal(stderr.read(), '');
  assert.doesNotMatch(stdout.read(), /private_response_capability|deny/);
});

test('pending defaults to twenty and rejects invalid limits before scanning', async () => {
  const stdout = capture();
  const stderr = capture();
  let calls = 0;
  assert.equal(await runCli(['pending'], {
    stdout, stderr,
    listPendingRequestsImpl: async ({ limit }) => {
      calls += 1;
      assert.equal(limit, 20);
      return [];
    }
  }), 0);
  assert.deepEqual(JSON.parse(stdout.read()), { requests: [] });
  assert.equal(stderr.read(), '');
  assert.equal(calls, 1);

  for (const value of ['10', '1e1', '010', '+10.0', '0xa']) {
    const out = capture();
    const err = capture();
    assert.equal(await runCli(['pending', '--limit', value], {
      stdout: out, stderr: err,
      listPendingRequestsImpl: async ({ limit }) => {
        assert.equal(limit, 10);
        return [];
      }
    }), 0);
    assert.deepEqual(JSON.parse(out.read()), { requests: [] });
    assert.equal(err.read(), '');
  }

  for (const value of ['0', '101', '1.5', 'NaN', '1.00000000000000001', '100.000000000000001', '9.9999999999999999e0']) {
    const out = capture();
    const err = capture();
    assert.equal(await runCli(['pending', '--limit', value], {
      stdout: out, stderr: err,
      listPendingRequestsImpl: async () => { throw new Error('MUST_NOT_SCAN'); }
    }), 1);
    assert.equal(out.read(), '');
    assert.match(err.read(), /NOFAX_REQUEST_LIMIT_INVALID/);
  }
});

test('pending fails closed when local request records are corrupt', async () => {
  const stdout = capture();
  const stderr = capture();
  assert.equal(await runCli(['pending'], {
    stdout, stderr,
    listPendingRequestsImpl: async () => { throw new Error('NOFAX_REQUEST_INVALID_JSON'); }
  }), 1);
  assert.equal(stdout.read(), '');
  assert.match(stderr.read(), /NOFAX_REQUEST_INVALID_JSON/);
});

test('request-status recovers pending and resolved metadata without revealing the decision or transport', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-cli-request-status-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const requestId = 'nfx_abcdefghijklmnopqrstuvwx';
  const createdAt = '2026-11-11T02:00:00.000Z';
  const resolvedAt = '2026-11-11T02:02:00.000Z';
  await savePendingRequest({ home, request: {
    version: 1, requestId, kind: 'approval',
    responseTopic: 'nofax_r_private_response_capability',
    allowed: ['allow', 'deny', 'refine'], status: 'pending', createdAt
  } });
  const noEffect = async () => { throw new Error('STATUS_MUST_BE_READ_ONLY'); };
  const inspect = async () => {
    const stdout = capture();
    const stderr = capture();
    const code = await runCli(['request-status', requestId], {
      env: { NOFAX_HOME: home }, stdout, stderr,
      loadConfigImpl: noEffect, initConfigImpl: noEffect,
      sendNotificationImpl: noEffect, requestApprovalImpl: noEffect,
      requestRefinementImpl: noEffect, listPendingRequestsImpl: noEffect
    });
    assert.equal(code, 0);
    assert.equal(stderr.read(), '');
    assert.doesNotMatch(stdout.read(), /private_response_capability|PRIVATE_REFINEMENT|decision|allowed|topic/);
    return JSON.parse(stdout.read());
  };
  assert.deepEqual(await inspect(), { request: {
    requestId, kind: 'approval', status: 'pending', createdAt
  } });
  await resolveRequest({ home, requestId, resolvedAt,
    response: { decision: 'refine', text: 'PRIVATE_REFINEMENT' }
  });
  assert.deepEqual(await inspect(), { request: {
    requestId, kind: 'approval', status: 'resolved', createdAt, resolvedAt
  } });
});

test('request-status rejects invalid, missing, and corrupt records without success JSON', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-cli-request-status-errors-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const requestId = 'nfx_abcdefghijklmnopqrstuvwx';
  const verify = async (args, expected) => {
    const stdout = capture();
    const stderr = capture();
    assert.equal(await runCli(args, { env: { NOFAX_HOME: home }, stdout, stderr }), 1);
    assert.equal(stdout.read(), '');
    assert.match(stderr.read(), expected);
  };
  await verify(['request-status'], /NOFAX_REQUEST_ID_REQUIRED/);
  await verify(['request-status', requestId, 'extra'], /NOFAX_UNEXPECTED_ARGUMENT/);
  await verify(['request-status', '--unknown'], /NOFAX_UNKNOWN_FLAG/);
  await verify(['request-status', '../config.json'], /NOFAX_REQUEST_ID_INVALID/);
  await verify(['request-status', requestId], /NOFAX_REQUEST_NOT_FOUND/);
  await savePendingRequest({ home, request: {
    version: 1, requestId, kind: 'approval',
    responseTopic: 'nofax_r_private_response_capability',
    allowed: ['allow', 'deny'], status: 'pending',
    createdAt: '2026-11-11T02:00:00.000Z'
  } });
  await writeFile(join(home, 'requests', requestId + '.json'), '{broken');
  await verify(['request-status', requestId], /NOFAX_REQUEST_INVALID_JSON/);
});

test('packaged CLI finds a denied request that disappeared from the pending list', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-cli-recover-denial-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const requestId = 'nfx_abcdefghijklmnopqrstuvwx';
  const createdAt = '2026-11-11T02:00:00.000Z';
  const resolvedAt = '2026-11-11T02:02:00.000Z';
  const cli = fileURLToPath(new URL('../bin/nofax.mjs', import.meta.url));
  const invoke = (...args) => {
    const result = spawnSync(process.execPath, [cli, ...args], {
      env: { ...process.env, NOFAX_HOME: home }, encoding: 'utf8',
      timeout: 10000, windowsHide: true
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    return JSON.parse(result.stdout);
  };
  await savePendingRequest({ home, request: {
    version: 1, requestId, kind: 'approval', status: 'pending', createdAt,
    responseTopic: 'nofax_r_private_response_capability', allowed: ['allow', 'deny']
  } });
  assert.deepEqual(invoke('pending'), { requests: [{ requestId, kind: 'approval', status: 'pending', createdAt }] });
  await resolveRequest({ home, requestId, resolvedAt, response: { decision: 'deny' } });
  assert.deepEqual(invoke('pending'), { requests: [] });
  assert.deepEqual(invoke('request-status', requestId), { request: {
    requestId, kind: 'approval', status: 'resolved', createdAt, resolvedAt
  } });
});

test('init creates config and prints a subscription URL', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-cli-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const stdout = capture();
  const stderr = capture();
  const code = await runCli(['init'], { env: { NOFAX_HOME: home }, stdout, stderr });
  assert.equal(code, 0);
  const config = await loadConfig({ home });
  assert.match(stdout.read(), new RegExp(`https://ntfy.sh/${config.topic}`));
  assert.equal(stderr.read(), '');
});

test('init shows the subscription capability only when created or explicitly rotated', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-cli-init-repeat-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { NOFAX_HOME: home };
  const first = capture();
  assert.equal(await runCli(['init'], { env, stdout: first, stderr: capture() }), 0);
  const original = await loadConfig({ home });
  assert.match(first.read(), new RegExp(original.topic));

  const repeat = capture();
  assert.equal(await runCli(['init'], { env, stdout: repeat, stderr: capture() }), 0);
  assert.match(repeat.read(), /already initialized/);
  assert.match(repeat.read(), /config --show-topic/);
  assert.doesNotMatch(repeat.read(), new RegExp(original.topic));
  assert.deepEqual(await loadConfig({ home }), original);

  const rotated = capture();
  assert.equal(await runCli(['init', '--force'], { env, stdout: rotated, stderr: capture() }), 0);
  const changed = await loadConfig({ home });
  assert.notEqual(changed.topic, original.topic);
  assert.match(rotated.read(), new RegExp(changed.topic));
});

test('init --force rotates the topic without silently switching an existing custom server', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-cli-force-preserve-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { NOFAX_HOME: home };
  const firstOutput = capture();
  assert.equal(await runCli(['init', '--server', 'https://private.example.invalid', '--timeout', '725'], {
    env, stdout: firstOutput, stderr: capture()
  }), 0);
  const first = await loadConfig({ home });

  const rotatedOutput = capture();
  assert.equal(await runCli(['init', '--force'], {
    env, stdout: rotatedOutput, stderr: capture()
  }), 0);
  const rotated = await loadConfig({ home });
  assert.notEqual(rotated.topic, first.topic);
  assert.equal(rotated.server, first.server);
  assert.equal(rotated.timeoutSeconds, first.timeoutSeconds);
  assert.match(rotatedOutput.read(), new RegExp(`${rotated.server}/${rotated.topic}`));
});

test('init --force requires a new server when the saved private endpoint is malformed', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-cli-force-invalid-server-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { NOFAX_HOME: home };
  assert.equal(await runCli(['init', '--server', 'https://private.example.invalid'], {
    env, stdout: capture(), stderr: capture()
  }), 0);
  const first = await loadConfig({ home });
  const path = join(home, 'config.json');
  const malformed = JSON.stringify({ ...first, server: 'https://private.example.invalid/unexpected' });
  await writeFile(path, malformed);

  const failedOutput = capture();
  const failedError = capture();
  assert.equal(await runCli(['init', '--force'], {
    env, stdout: failedOutput, stderr: failedError
  }), 1);
  assert.equal(failedOutput.read(), '');
  assert.match(failedError.read(), /NOFAX_SERVER_REQUIRES_EXPLICIT_REPLACEMENT.*--server.*--force/);
  assert.doesNotMatch(failedError.read(), /private\.example|nofax_[A-Za-z0-9_-]+/);
  assert.equal(await readFile(path, 'utf8'), malformed);

  const recoveredOutput = capture();
  assert.equal(await runCli(['init', '--force', '--server', 'https://replacement.example.invalid'], {
    env, stdout: recoveredOutput, stderr: capture()
  }), 0);
  const recovered = await loadConfig({ home });
  assert.equal(recovered.server, 'https://replacement.example.invalid');
  assert.notEqual(recovered.topic, first.topic);
  assert.match(recoveredOutput.read(), new RegExp(recovered.topic));
});

test('init --force never discloses or silently replaces an unreadable private config', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-cli-force-corrupt-private-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { NOFAX_HOME: home };
  const path = join(home, 'config.json');
  const malformed = '{"server":"https://private.example.invalid","topic":"sensitive-topic","version":';
  await writeFile(path, malformed);

  const failedOutput = capture();
  const failedError = capture();
  assert.equal(await runCli(['init', '--force'], {
    env, stdout: failedOutput, stderr: failedError
  }), 1);
  assert.equal(failedOutput.read(), '');
  assert.match(failedError.read(), /NOFAX_SERVER_REQUIRES_EXPLICIT_REPLACEMENT.*--server.*--force/);
  assert.doesNotMatch(failedError.read(), /private\.example|sensitive-topic/);
  assert.equal(await readFile(path, 'utf8'), malformed);

  const recoveredOutput = capture();
  assert.equal(await runCli(['init', '--force', '--server', 'https://private.example.invalid'], {
    env, stdout: recoveredOutput, stderr: capture()
  }), 0);
  const recovered = await loadConfig({ home });
  assert.equal(recovered.server, 'https://private.example.invalid');
  assert.match(recoveredOutput.read(), new RegExp(recovered.topic));
});

test('concurrent initializers disclose only the winning new subscription topic', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-cli-init-race-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const results = await Promise.all(Array.from({ length: 4 }, async () => {
    const stdout = capture();
    const stderr = capture();
    const code = await runCli(['init'], { env: { NOFAX_HOME: home }, stdout, stderr });
    return { code, stdout: stdout.read(), stderr: stderr.read() };
  }));
  const { topic } = await loadConfig({ home });
  assert.equal(results.filter(({ stdout }) => stdout.includes(topic)).length, 1);
  for (const { code, stdout, stderr } of results) {
    assert.equal(code, 0);
    assert.equal(stderr, '');
    if (!stdout.includes(topic)) {
      assert.match(stdout, /already initialized/);
      assert.match(stdout, /config --show-topic/);
    }
  }
});

test('init rejects rounded fractional timeouts without replacing saved configuration', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-cli-exact-timeout-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { NOFAX_HOME: home };
  assert.equal(await runCli(['init', '--timeout', '7.25e2'], {
    env, stdout: capture(), stderr: capture()
  }), 0);
  const path = join(home, 'config.json');
  const original = await readFile(path, 'utf8');
  assert.equal((await loadConfig({ home })).timeoutSeconds, 725);

  for (const value of ['5.00000000000000001', '4.99999999999999999', '3600.0000000000001']) {
    const stdout = capture();
    const stderr = capture();
    assert.equal(await runCli(['init', '--force', '--timeout', value], { env, stdout, stderr }), 1);
    assert.equal(stdout.read(), '');
    assert.match(stderr.read(), /NOFAX_TIMEOUT_INVALID/);
    assert.equal(await readFile(path, 'utf8'), original);
  }
});

test('init rejects ignored overrides for an existing config without leaking the phone topic', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-cli-init-overrides-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const originalOut = capture();
  assert.equal(await runCli(['init', '--server', 'https://original.example.invalid', '--timeout', '725'], {
    env: { NOFAX_HOME: home }, stdout: originalOut, stderr: capture()
  }), 0);
  const original = await loadConfig({ home });

  for (const options of [
    ['--server', 'https://new.example.invalid'],
    ['--timeout', '180'],
    ['--topic', 'validDistinctPhoneTopic_abcDEF12345'],
    ['--timeout', 'NaN']
  ]) {
    const stdout = capture();
    const stderr = capture();
    const code = await runCli(['init', ...options], {
      env: { NOFAX_HOME: home }, stdout, stderr,
      sendNotificationImpl: async () => { throw new Error('UNEXPECTED_NOTIFICATION'); }
    });
    assert.equal(code, 1, options.join(' '));
    assert.equal(stdout.read(), '');
    assert.match(stderr.read(), /NOFAX_INIT_OPTIONS_REQUIRE_FORCE.*init --force/);
    assert.doesNotMatch(stderr.read(), new RegExp(original.topic));
    assert.deepEqual(await loadConfig({ home }), original);
  }

  const again = capture();
  assert.equal(await runCli(['init'], {
    env: { NOFAX_HOME: home }, stdout: again, stderr: capture()
  }), 0);
  assert.match(again.read(), /Nofax ready/);

  const changed = capture();
  assert.equal(await runCli(['init', '--force', '--timeout', '180'], {
    env: { NOFAX_HOME: home }, stdout: changed, stderr: capture()
  }), 0);
  assert.equal((await loadConfig({ home })).timeoutSeconds, 180);
});

test('legacy repeating topic warns without leaking a subscription capability or sending remotely', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'nofax-cli-legacy-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const topic = 'M9_aBcD2'.repeat(4);
  await writeFile(join(home, 'config.json'), JSON.stringify({
    version: 1, server: 'https://ntfy.sh', topic, timeoutSeconds: 300
  }));
  const initOut = capture();
  const initErr = capture();
  assert.equal(await runCli(['init'], { env: { NOFAX_HOME: home }, stdout: initOut, stderr: initErr }), 1);
  assert.equal(initOut.read(), '');
  assert.match(initErr.read(), /init --force/);
  assert.doesNotMatch(initErr.read(), new RegExp(topic));

  const configOut = capture();
  const configErr = capture();
  assert.equal(await runCli(['config'], { env: { NOFAX_HOME: home }, stdout: configOut, stderr: configErr }), 0);
  assert.equal(JSON.parse(configOut.read()).topic, '[ROTATION_REQUIRED]');
  assert.match(configErr.read(), /init --force/);
  assert.doesNotMatch(configErr.read(), new RegExp(topic));

  let sent = false;
  const notifyOut = capture();
  const notifyErr = capture();
  assert.equal(await runCli(['notify', 'hello'], {
    env: { NOFAX_HOME: home }, stdout: notifyOut, stderr: notifyErr,
    sendNotificationImpl: async () => { sent = true; }
  }), 1);
  assert.equal(sent, false);
  assert.equal(notifyOut.read(), '');
  assert.match(notifyErr.read(), /init --force/);
  assert.doesNotMatch(notifyErr.read(), new RegExp(topic));

  const rotateOut = capture();
  const rotateErr = capture();
  assert.equal(await runCli(['init', '--force'], {
    env: { NOFAX_HOME: home }, stdout: rotateOut, stderr: rotateErr
  }), 0);
  assert.notEqual((await loadConfig({ home })).topic, topic);
  assert.equal(rotateErr.read(), '');
});

test('legacy topic leaves agent hooks on native approval without remote action', async () => {
  const topic = 'M9_aBcD2'.repeat(4);
  const config = { version: 1, server: 'https://ntfy.sh', topic, timeoutSeconds: 300 };
  for (const adapter of ['claude', 'codex', 'gemini']) {
    let remoteCalls = 0;
    const stdout = capture();
    const stderr = capture();
    const code = await runCli(['hook', adapter], {
      stdinText: JSON.stringify({
        hook_event_name: adapter === 'gemini' ? 'BeforeTool' : 'PermissionRequest',
        tool_name: 'Bash', tool_input: { command: 'npm test' }
      }),
      stdout, stderr,
      loadConfigImpl: async () => config,
      requestApprovalImpl: async () => { remoteCalls += 1; return { decision: 'allow' }; },
      sendNotificationImpl: async () => { remoteCalls += 1; }
    });
    assert.equal(code, 0);
    assert.equal(remoteCalls, 0);
    assert.equal(stdout.read(), adapter === 'gemini' ? '{"decision":"ask"}\n' : '');
    assert.match(stderr.read(), /init --force/);
    assert.doesNotMatch(stderr.read(), new RegExp(topic));
  }
});

test('generic approve prints stable machine-readable JSON', async () => {
  const stdout = capture();
  const stderr = capture();
  const config = { version: 1, server: 'https://ntfy.sh', topic: 'nofax_abcdefghijklmnopqrstuvwxyzABCDEF', timeoutSeconds: 300 };
  const code = await runCli(['approve', '--title', 'Deploy?', 'Ship', 'release'], {
    stdout,
    stderr,
    loadConfigImpl: async () => config,
    requestApprovalImpl: async ({ title, message }) => {
      assert.equal(title, 'Deploy?');
      assert.equal(message, 'Ship release');
      return { decision: 'allow' };
    }
  });
  assert.equal(code, 0);
  assert.equal(stdout.read(), '{"decision":"allow"}\n');
  assert.equal(stderr.read(), '');
});

test('generic approve exit codes distinguish explicit allow, deny, timeout and invalid decisions', async () => {
  for (const [decision, exitCode] of [['allow', 0], ['deny', 2], ['timeout', 3], ['unexpected', 1]]) {
    const stdout = capture();
    const stderr = capture();
    const code = await runCli(['approve', 'Run deployment?'], {
      stdout,
      stderr,
      loadConfigImpl: async () => ({}),
      requestApprovalImpl: async () => ({ decision })
    });
    assert.equal(code, exitCode, `decision ${decision} must not be mistaken for success`);
    assert.equal(stdout.read(), `${JSON.stringify({ decision })}\n`);
    assert.equal(stderr.read(), '');
  }
});

test('CLI error diagnostics quote terminal controls and forged log lines', async () => {
  const injected = 'upstream failed \x1b[2J\nnofax: approved \u202eDENY';
  const stdout = capture();
  const stderr = capture();
  const code = await runCli(['notify', 'Safe test'], {
    stdout,
    stderr,
    loadConfigImpl: async () => ({}),
    sendNotificationImpl: async () => { throw new Error(injected); }
  });
  assert.equal(code, 1);
  assert.equal(stdout.read(), '');
  assert.equal(stderr.read(), 'nofax: upstream failed \\u001b[2J\\u000anofax: approved \\u202eDENY\n');
});

test('CLI and hook diagnostics do not expose synthetic credentials from thrown errors', async () => {
  const bearer = 'NOFAX_TEST_ONLY_BEARER_8271';
  const key = 'NOFAX_TEST_ONLY_KEY_8271';
  const userinfo = 'NOFAX_TEST_ONLY_USERINFO_8271';
  const diagnostic = [
    'upstream failed',
    `Authorization: Bearer ${bearer}`,
    `api_key=${key}`,
    `fetch https://${userinfo}@notify.example.invalid/path`,
    'status: retry'
  ].join('\n');
  for (const hook of [false, true]) {
    const stdout = capture();
    const stderr = capture();
    const code = await runCli(hook ? ['hook', 'claude'] : ['notify', 'Synthetic'], {
      stdout,
      stderr,
      ...(hook ? {
        stdinText: JSON.stringify({ hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: {} }),
        requestApprovalImpl: async () => { throw new Error(diagnostic); }
      } : {
        sendNotificationImpl: async () => { throw new Error(diagnostic); }
      }),
      loadConfigImpl: async () => ({})
    });
    assert.equal(code, hook ? 0 : 1);
    for (const secret of [bearer, key, userinfo]) {
      assert.equal(stderr.read().includes(secret), false, 'diagnostic must redact error credentials');
    }
    assert.match(stderr.read(), /upstream failed/);
    assert.match(stderr.read(), /status: retry/);
    if (hook) assert.match(stderr.read(), /native approval/i);
    else assert.equal(stdout.read(), '');
  }
});

test('CLI diagnostics expose invisible Unicode that can disguise approval words', async () => {
  const stdout = capture();
  const stderr = capture();
  const code = await runCli(['notify', 'Check status'], {
    stdout,
    stderr,
    loadConfigImpl: async () => ({}),
    sendNotificationImpl: async () => {
      throw new Error('A\u200blow D\u200deny \u00ad\u2060\ufeff');
    }
  });
  assert.equal(code, 1);
  assert.equal(stdout.read(), '');
  assert.equal(stderr.read(), 'nofax: A\\u200blow D\\u200deny \\u00ad\\u2060\\ufeff\n');
});

test('CLI and hook diagnostics preserve malformed UTF-16 as visible escapes', async () => {
  const diagnostic = 'A\ud800llow D\udc00eny \u{1f600}';
  const expected = 'nofax: A\\ud800llow D\\udc00eny \u{1f600}\n';
  for (const hook of [false, true]) {
    const stdout = capture();
    const stderr = capture();
    const code = await runCli(hook ? ['hook', 'claude'] : ['notify', 'Synthetic'], {
      stdout,
      stderr,
      loadConfigImpl: async () => ({}),
      ...(hook ? {
        stdinText: JSON.stringify({ hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: {} }),
        requestApprovalImpl: async () => { throw new Error(diagnostic); }
      } : {
        sendNotificationImpl: async () => { throw new Error(diagnostic); }
      })
    });
    assert.equal(code, hook ? 0 : 1);
    assert.equal(stdout.read(), '');
    assert.equal(stderr.read().split('\n')[0] + '\n', expected);
    assert.ok(stderr.read().isWellFormed());
    if (hook) assert.match(stderr.read(), /native approval/i);
  }
});

test('CLI diagnostics escape blank filler and formatting marks used to spoof decision words', async () => {
  const stdout = capture();
  const stderr = capture();
  const code = await runCli(['notify', 'Check status'], {
    stdout,
    stderr,
    loadConfigImpl: async () => ({}),
    sendNotificationImpl: async () => {
      throw new Error('A\u115flow D\u1160eny \u2800\u3164\uffa0\u206a\u206f\ufe0e');
    }
  });
  assert.equal(code, 1);
  assert.equal(stdout.read(), '');
  assert.equal(
    stderr.read(),
    'nofax: A\\u115flow D\\u1160eny \\u2800\\u3164\\uffa0\\u206a\\u206f\\ufe0e\n'
  );
});

test('CLI diagnostics render supplementary tags and variation selectors visibly', async () => {
  const stdout = capture();
  const stderr = capture();
  const injected = 'A\u{e0061}llow D\u{e007f}eny \ufe00\ufe0d \u{e0000}\u{e0100}\u{e01ef} 漢字 🧪';
  const code = await runCli(['notify', 'Synthetic'], {
    stdout,
    stderr,
    loadConfigImpl: async () => ({}),
    sendNotificationImpl: async () => { throw new Error(injected); }
  });
  assert.equal(code, 1);
  assert.equal(stdout.read(), '');
  assert.equal(
    stderr.read(),
    'nofax: A\\u{e0061}llow D\\u{e007f}eny \\ufe00\\ufe0d \\u{e0000}\\u{e0100}\\u{e01ef} 漢字 🧪\n'
  );
});

test('CLI and hook diagnostics expose remaining default-ignorable and annotation controls', async () => {
  const controls = [
    '\u180b', '\u180c', '\u180d', '\u180f', '\ufff0', '\ufff8',
    '\ufff9', '\ufffa', '\ufffb', '\u{e0080}', '\u{e01f0}', '\u{e0fff}'
  ];
  const ordinary = 'status: \u010d \u65e5 \u{1f600}';
  const diagnostic = controls.map((control) => 'A' + control + 'llow').join(' ') + ' ' + ordinary;
  const expected = 'nofax: ' + controls.map((control) => {
    const point = control.codePointAt(0);
    const escape = point <= 0xffff
      ? '\\u' + point.toString(16).padStart(4, '0')
      : '\\u{' + point.toString(16) + '}';
    return 'A' + escape + 'llow';
  }).join(' ') + ' ' + ordinary + '\n';
  for (const hook of [false, true]) {
    const stdout = capture();
    const stderr = capture();
    const code = await runCli(hook ? ['hook', 'claude'] : ['notify', 'Synthetic'], {
      stdout,
      stderr,
      loadConfigImpl: async () => ({}),
      ...(hook ? {
        stdinText: JSON.stringify({ hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: {} }),
        requestApprovalImpl: async () => { throw new Error(diagnostic); }
      } : {
        sendNotificationImpl: async () => { throw new Error(diagnostic); }
      })
    });
    assert.equal(code, hook ? 0 : 1);
    assert.equal(stdout.read(), '');
    assert.equal(stderr.read().split('\n')[0] + '\n', expected);
    if (hook) assert.match(stderr.read(), /native approval/i);
    for (const control of controls) assert.ok(!stderr.read().includes(control));
  }
});

test('Claude hook errors render supplementary controls but retain native approval', async () => {
  const stdout = capture();
  const stderr = capture();
  const code = await runCli(['hook', 'claude'], {
    stdinText: JSON.stringify({
      hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'npm test' }
    }),
    stdout,
    stderr,
    loadConfigImpl: async () => ({}),
    requestApprovalImpl: async () => { throw new Error('D\u{e0061}ENY\u{e0100}'); }
  });
  assert.equal(code, 0, 'transport failure must defer to native approval');
  assert.equal(stdout.read(), '');
  assert.match(stderr.read(), /D\\u\{e0061\}ENY\\u\{e0100\}/);
  assert.match(stderr.read(), /native approval/i);
  assert.doesNotMatch(stderr.read(), /[\u{e0061}\u{e0100}]/u);
});

test('CLI error diagnostics bound long plain and invisible errors without truncating short messages', async () => {
  for (const [message, expectedExact] of [
    ['ordinary diagnostic', 'nofax: ordinary diagnostic\n'],
    ['a'.repeat(4096), `nofax: ${'a'.repeat(4096)}\n`],
    ['b'.repeat(4094) + '🧪', `nofax: ${'b'.repeat(4094)}🧪\n`],
    ['c'.repeat(262144), null],
    ['\u200b'.repeat(65536), null],
    ['\u{e0061}'.repeat(65536), null]
  ]) {
    const stdout = capture();
    const stderr = capture();
    const code = await runCli(['notify', 'Synthetic'], {
      stdout, stderr,
      loadConfigImpl: async () => ({}),
      sendNotificationImpl: async () => { throw new Error(message); }
    });
    assert.equal(code, 1);
    assert.equal(stdout.read(), '');
    if (expectedExact !== null) {
      assert.equal(stderr.read(), expectedExact);
    } else {
      assert.ok(stderr.read().length <= 4104, 'diagnostic output must fit the 4096-character budget plus prefix');
      assert.ok(stderr.read().endsWith('...[truncated]\n'));
      assert.doesNotMatch(stderr.read(), /[\u200b\u{e0061}]/u);
      // Prefixes of large upstream errors can themselves be partial credentials.
      assert.equal(stderr.read(), 'nofax: [OVERSIZED_INPUT_REDACTED]...[truncated]\n');
    }
  }
});

test('Claude hook bounds inflated error diagnostics and still requests native approval', async () => {
  const stdout = capture();
  const stderr = capture();
  const code = await runCli(['hook', 'claude'], {
    stdinText: JSON.stringify({
      hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'npm test' }
    }),
    stdout, stderr,
    loadConfigImpl: async () => ({}),
    requestApprovalImpl: async () => { throw new Error('\u200b'.repeat(16384)); }
  });
  assert.equal(code, 0, 'remote failure must defer to native approval');
  assert.equal(stdout.read(), '');
  const [diagnostic, fallback] = stderr.read().trimEnd().split('\n');
  assert.ok(diagnostic.length <= 4103);
  assert.ok(diagnostic.endsWith('...[truncated]'));
  assert.doesNotMatch(diagnostic, /\u200b/u);
  assert.match(fallback, /native approval/i);
});

test('unsupported hook adapters fail before consuming stdin or reading config', async () => {
  for (const adapter of ['unsupported', 'SYNTHETIC_PRIVATE_ADAPTER_20261206']) {
    const stdout = capture();
    const stderr = capture();
    let stdinReads = 0;
    let configReads = 0;
    const code = await runCli(['hook', adapter], {
      stdout,
      stderr,
      stdinStream: {
        [Symbol.asyncIterator]() {
          stdinReads += 1;
          throw new Error('STDIN_MUST_NOT_BE_READ');
        }
      },
      loadConfigImpl: async () => {
        configReads += 1;
        throw new Error('CONFIG_MUST_NOT_BE_READ');
      }
    });
    assert.equal(code, 1);
    assert.equal(stdinReads, 0, 'invalid adapter must not wait for hook input');
    assert.equal(configReads, 0);
    assert.equal(stdout.read(), '');
    assert.equal(stderr.read(), 'nofax: NOFAX_HOOK_UNSUPPORTED\n');
  }
});

test('hook approval errors cannot inject terminal controls into fallback diagnostics', async () => {
  const stdout = capture();
  const stderr = capture();
  const code = await runCli(['hook', 'claude'], {
    stdinText: JSON.stringify({
      hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'npm test' }
    }),
    stdout,
    stderr,
    loadConfigImpl: async () => ({}),
    requestApprovalImpl: async () => { throw new Error('transport \x1b[1m\u2067injected'); }
  });
  assert.equal(code, 0, 'remote failure must defer to native approval');
  assert.equal(stdout.read(), '');
  assert.match(stderr.read(), /transport \\u001b\[1m\\u2067injected/);
  assert.doesNotMatch(stderr.read(), /[\x1b\u2067]/u);
  assert.match(stderr.read(), /native approval/i);
});

test('Claude hook stdout contains only native hook JSON', async () => {
  const stdout = capture();
  const stderr = capture();
  const input = JSON.stringify({
    hook_event_name: 'PermissionRequest', cwd: '/repo', tool_name: 'Bash', tool_input: { command: 'npm test' }
  });
  const code = await runCli(['hook', 'claude'], {
    stdinText: input,
    stdout,
    stderr,
    loadConfigImpl: async () => ({ version: 1, server: 'https://ntfy.sh', topic: 'nofax_abcdefghijklmnopqrstuvwxyzABCDEF', timeoutSeconds: 300 }),
    requestApprovalImpl: async () => ({ decision: 'deny' })
  });
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(stdout.read()), {
    hookSpecificOutput: {
      hookEventName: 'PermissionRequest',
      decision: { behavior: 'deny', message: 'Denied remotely via Nofax.' }
    }
  });
  assert.equal(stderr.read(), '');
});

test('hook timeout writes no stdout so native approval can continue', async () => {
  const stdout = capture();
  const stderr = capture();
  const input = JSON.stringify({
    hook_event_name: 'PermissionRequest', cwd: '/repo', tool_name: 'Bash', tool_input: { command: 'npm test' }
  });
  const code = await runCli(['hook', 'codex'], {
    stdinText: input,
    stdout,
    stderr,
    loadConfigImpl: async () => ({ version: 1, server: 'https://ntfy.sh', topic: 'nofax_abcdefghijklmnopqrstuvwxyzABCDEF', timeoutSeconds: 300 }),
    requestApprovalImpl: async () => ({ decision: 'timeout' })
  });
  assert.equal(code, 0);
  assert.equal(stdout.read(), '');
  assert.match(stderr.read(), /native approval/i);
});

test('ambiguous hook JSON keys fall back before configuration or remote effects', async () => {
  for (const adapter of ['claude', 'codex', 'gemini']) {
    const event = adapter === 'gemini' ? 'BeforeTool' : 'PermissionRequest';
    const base = `{"hook_event_name":"${event}","tool_name":"Bash","tool_input":{"command":"npm test"}`;
    const cases = [
      `${base},"tool_name":"Read"}`,
      `${base},"tool_input":{"command":"echo other"}}`,
      `${base},"hook_\\u0065vent_name":"${event}"}`,
      `${base},"tool_\\u006eame":"Bash"}`,
      `{"hook_event_name":"${event}","tool_name":"Bash","tool_input":{"command":"first","command":"second"}}`,
      `{"hook_event_name":"${event}","tool_name":"Bash","tool_input":{"arguments":[{"command":"first","\\u0063ommand":"second"}]}}`
    ];
    if (adapter === 'gemini') {
      cases.push('{"hook_event_name":"Notification","notification_type":"status","message":"first","message":"second"}');
      cases.push('{"hook_event_name":"Notification","notification_type":"status","details":{"message":"first","message":"second"}}');
    }
    for (const input of cases) {
      const stdout = capture();
      const stderr = capture();
      let effects = 0;
      const code = await runCli(['hook', adapter], {
        stdinText: input, stdout, stderr,
        loadConfigImpl: async () => { effects += 1; return {}; },
        requestApprovalImpl: async () => { effects += 1; return { decision: 'allow' }; },
        sendNotificationImpl: async () => { effects += 1; }
      });
      assert.equal(code, 0, adapter);
      assert.equal(effects, 0, `${adapter} must not load config or contact a phone for ambiguous input`);
      assert.match(stderr.read(), /NOFAX_HOOK_INVALID_JSON/);
      assert.equal(stdout.read(), adapter === 'gemini' ? '{"decision":"ask"}\n' : '');
    }
  }
});

test('non-object hook JSON falls back before configuration or remote effects', async () => {
  for (const adapter of ['claude', 'codex', 'gemini']) {
    for (const stdinText of ['null', 'true', 'false', '42', '"PermissionRequest"', '[]', '[{"tool_name":"Bash"}]']) {
      const stdout = capture();
      const stderr = capture();
      let effects = 0;
      const code = await runCli(['hook', adapter], {
        stdinText, stdout, stderr,
        loadConfigImpl: async () => { effects += 1; return {}; },
        requestApprovalImpl: async () => { effects += 1; return { decision: 'allow' }; },
        sendNotificationImpl: async () => { effects += 1; }
      });
      assert.equal(code, 0, adapter);
      assert.equal(effects, 0, `${adapter} must reject non-object hook JSON: ${stdinText}`);
      assert.match(stderr.read(), /NOFAX_HOOK_INVALID_JSON/);
      assert.equal(stdout.read(), adapter === 'gemini' ? '{"decision":"ask"}\n' : '');
    }
  }
});

test('blank tool names leave all CLI permission hooks on native approval', async () => {
  for (const adapter of ['claude', 'codex', 'gemini']) {
    for (const tool_name of [' \t\r\n', '\u00a0\u3000']) {
      const stdout = capture();
      const stderr = capture();
      let approvals = 0;
      const code = await runCli(['hook', adapter], {
        stdinText: JSON.stringify({
          hook_event_name: adapter === 'gemini' ? 'BeforeTool' : 'PermissionRequest',
          tool_name, tool_input: { command: 'npm test' }
        }),
        stdout, stderr,
        loadConfigImpl: async () => ({}),
        requestApprovalImpl: async () => { approvals += 1; return { decision: 'allow' }; }
      });
      assert.equal(code, 0, adapter);
      assert.equal(approvals, 0, `${adapter} must not request approval for a blank tool name`);
      assert.match(stderr.read(), new RegExp(`NOFAX_${adapter.toUpperCase()}_TOOL`));
      assert.equal(stdout.read(), adapter === 'gemini' ? '{"decision":"ask"}\n' : '');
    }
  }
});

test('hook JSON permits unique escaped keys and repeated names in separate nested objects', async () => {
  const stdout = capture();
  const stderr = capture();
  let approvals = 0;
  const code = await runCli(['hook', 'codex'], {
    stdinText: '{"hook_\\u0065vent_name":"PermissionRequest","tool_name":"Bash","tool_input":{"first":{"command":"one"},"second":[{"\\u0063ommand":"two"},{"command":"three"}]}}',
    stdout, stderr,
    loadConfigImpl: async () => ({}),
    requestApprovalImpl: async () => { approvals += 1; return { decision: 'deny' }; }
  });
  assert.equal(code, 0);
  assert.equal(approvals, 1);
  assert.equal(JSON.parse(stdout.read()).hookSpecificOutput.decision.behavior, 'deny');
  assert.equal(stderr.read(), '');
});

test('oversized hook JSON is rejected before configuration or remote approval for every adapter', async () => {
  const oversizedCommand = 'x'.repeat(1024 * 1024);
  for (const adapter of ['claude', 'codex', 'gemini']) {
    const stdout = capture();
    const stderr = capture();
    let sideEffects = 0;
    const code = await runCli(['hook', adapter], {
      stdinText: JSON.stringify({
        hook_event_name: adapter === 'gemini' ? 'BeforeTool' : 'PermissionRequest',
        tool_name: 'Bash',
        tool_input: { command: oversizedCommand }
      }),
      stdout,
      stderr,
      loadConfigImpl: async () => { sideEffects += 1; return {}; },
      requestApprovalImpl: async () => { sideEffects += 1; return { decision: 'allow' }; }
    });
    assert.equal(code, 0, `${adapter} should defer to native approval`);
    assert.equal(sideEffects, 0, `${adapter} should not load config or contact a phone`);
    assert.match(stderr.read(), /NOFAX_HOOK_INPUT_TOO_LARGE/);
    assert.equal(stdout.read(), adapter === 'gemini' ? '{"decision":"ask"}\n' : '');
  }
});

test('hook stdin accepts valid JSON at the exact 1 MiB byte boundary', async () => {
  const base = { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: '' } };
  const baseBytes = Buffer.byteLength(JSON.stringify(base));
  const input = JSON.stringify({
    ...base,
    tool_input: { command: 'x'.repeat(1024 * 1024 - baseBytes) }
  });
  assert.equal(Buffer.byteLength(input), 1024 * 1024);

  const stdout = capture();
  const stderr = capture();
  let approvals = 0;
  const code = await runCli(['hook', 'claude'], {
    stdinText: input,
    stdout,
    stderr,
    loadConfigImpl: async () => ({}),
    requestApprovalImpl: async () => { approvals += 1; return { decision: 'deny' }; }
  });
  assert.equal(code, 0);
  assert.equal(approvals, 1);
  assert.equal(JSON.parse(stdout.read()).hookSpecificOutput.decision.behavior, 'deny');
  assert.equal(stderr.read(), '');
});

test('direct hook stdinText rejects lone UTF-16 surrogates before approval', async () => {
  for (const adapter of ['claude', 'codex', 'gemini']) {
    const input = JSON.stringify({
      hook_event_name: adapter === 'gemini' ? 'BeforeTool' : 'PermissionRequest',
      tool_name: 'Bash',
      tool_input: { command: 'echo X' }
    });
    for (const surrogate of ['\uD83E', '\uDD84']) {
      const malformed = input.replace('echo X', `echo ${surrogate}`);
      assert.equal(malformed.isWellFormed(), false);
      assert.doesNotThrow(() => JSON.parse(malformed));
      const stdout = capture();
      const stderr = capture();
      let sideEffects = 0;
      const code = await runCli(['hook', adapter], {
        stdinText: malformed,
        stdout,
        stderr,
        loadConfigImpl: async () => { sideEffects += 1; return {}; },
        requestApprovalImpl: async () => { sideEffects += 1; return { decision: 'allow' }; }
      });
      assert.equal(code, 0, `${adapter} should fall back to native approval`);
      assert.equal(sideEffects, 0, 'malformed text must not load config or contact a phone');
      assert.match(stderr.read(), /NOFAX_HOOK_INVALID_UTF8/);
      assert.equal(stdout.read(), adapter === 'gemini' ? '{"decision":"ask"}\n' : '');
    }
  }
});

test('direct byte hook input rejects invalid UTF-8 and duplicate JSON keys before remote effects', async () => {
  for (const adapter of ['claude', 'codex', 'gemini']) {
    const event = adapter === 'gemini' ? 'BeforeTool' : 'PermissionRequest';
    const valid = Buffer.from(JSON.stringify({
      hook_event_name: event, tool_name: 'Bash', tool_input: { command: 'echo X' }
    }));
    const malformed = Buffer.from(valid);
    malformed[malformed.indexOf('X')] = 0xff;
    const duplicate = Buffer.from(`{"hook_event_name":"${event}","tool_name":"Bash","tool_input":{"command":"one","\\u0063ommand":"two"}}`);
    for (const [input, diagnostic] of [
      [malformed, /NOFAX_HOOK_INVALID_UTF8/],
      [duplicate, /NOFAX_HOOK_INVALID_JSON/],
      [Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), valid]), /NOFAX_HOOK_INVALID_JSON/]
    ]) {
      const stdout = capture();
      const stderr = capture();
      let effects = 0;
      const code = await runCli(['hook', adapter], {
        stdinText: input, stdout, stderr,
        loadConfigImpl: async () => { effects += 1; return {}; },
        requestApprovalImpl: async () => { effects += 1; return { decision: 'allow' }; }
      });
      assert.equal(code, 0, adapter);
      assert.equal(effects, 0, `${adapter} must not approve malformed byte input`);
      assert.match(stderr.read(), diagnostic);
      assert.equal(stdout.read(), adapter === 'gemini' ? '{"decision":"ask"}\n' : '');
    }
    const stdout = capture();
    const stderr = capture();
    let approvals = 0;
    const code = await runCli(['hook', adapter], {
      stdinText: valid, stdout, stderr,
      loadConfigImpl: async () => ({}),
      requestApprovalImpl: async () => { approvals += 1; return { decision: 'deny' }; }
    });
    assert.equal(code, 0, adapter);
    assert.equal(approvals, 1);
    assert.equal(stderr.read(), '');
    const output = JSON.parse(stdout.read());
    assert.equal(adapter === 'gemini' ? output.decision : output.hookSpecificOutput.decision.behavior, 'deny');
  }
});

test('JSON-escaped lone surrogates in hook keys or values fall back before remote effects', async () => {
  for (const adapter of ['claude', 'codex', 'gemini']) {
    const event = adapter === 'gemini' ? 'BeforeTool' : 'PermissionRequest';
    const base = { hook_event_name: event, tool_name: 'Bash' };
    const cases = [
      { ...base, tool_name: 'Bash\uD800', tool_input: {} },
      { ...base, cwd: '/repo\uDC00', tool_input: {} },
      { ...base, tool_input: { command: 'echo \uD800' } },
      { ...base, tool_input: { args: [{ ['path\uDC00']: 'value' }] } },
      { ...base, tool_input: { args: ['\uDC00'] } }
    ];
    if (adapter === 'gemini') {
      cases.push({ hook_event_name: 'Notification', message: 'status\uD800' });
    }
    for (const input of cases) {
      const stdinText = JSON.stringify(input);
      assert.equal(stdinText.isWellFormed(), true);
      const stdout = capture();
      const stderr = capture();
      let effects = 0;
      const code = await runCli(['hook', adapter], {
        stdinText, stdout, stderr,
        loadConfigImpl: async () => { effects += 1; return {}; },
        requestApprovalImpl: async () => { effects += 1; return { decision: 'allow' }; },
        sendNotificationImpl: async () => { effects += 1; }
      });
      assert.equal(code, 0, adapter);
      assert.equal(effects, 0, `${adapter} must not load config or contact a phone for malformed decoded text`);
      assert.match(stderr.read(), /NOFAX_HOOK_INVALID_JSON/);
      assert.equal(stdout.read(), adapter === 'gemini' ? '{"decision":"ask"}\n' : '');
    }
  }
});

test('hook JSON rejects overflowing numbers before loading config or requesting approval', async () => {
  for (const adapter of ['claude', 'codex', 'gemini']) {
    const event = adapter === 'gemini' ? 'BeforeTool' : 'PermissionRequest';
    for (const number of ['1e309', '-1e309']) {
      const stdinText = `{"hook_event_name":"${event}","tool_name":"Bash","tool_input":{"args":[{"limit":${number}}]}}`;
      assert.equal(Number.isFinite(JSON.parse(stdinText).tool_input.args[0].limit), false);
      const stdout = capture();
      const stderr = capture();
      let effects = 0;
      const code = await runCli(['hook', adapter], {
        stdinText, stdout, stderr,
        loadConfigImpl: async () => { effects += 1; return {}; },
        requestApprovalImpl: async () => { effects += 1; return { decision: 'allow' }; }
      });
      assert.equal(code, 0, adapter);
      assert.equal(effects, 0, `${adapter} must not present an overflowing number as null`);
      assert.match(stderr.read(), /NOFAX_HOOK_INVALID_JSON/);
      assert.equal(stdout.read(), adapter === 'gemini' ? '{"decision":"ask"}\n' : '');
    }
  }
});

test('hook JSON rejects numeric values that change when rendered for approval', async () => {
  for (const adapter of ['claude', 'codex', 'gemini']) {
    const event = adapter === 'gemini' ? 'BeforeTool' : 'PermissionRequest';
    for (const number of ['9007199254740993', '-9007199254740993', '0.10000000000000001', '1e-400', '-1e-400', '-0']) {
      const stdinText = `{"hook_event_name":"${event}","tool_name":"Bash","tool_input":{"args":[{"limit":${number}}]}}`;
      const stdout = capture();
      const stderr = capture();
      let effects = 0;
      const code = await runCli(['hook', adapter], {
        stdinText, stdout, stderr,
        loadConfigImpl: async () => { effects += 1; return {}; },
        requestApprovalImpl: async () => { effects += 1; return { decision: 'allow' }; }
      });
      assert.equal(code, 0, adapter);
      assert.equal(effects, 0, `${adapter} must not present a changed numeric value (${number})`);
      assert.match(stderr.read(), /NOFAX_HOOK_INVALID_JSON/);
      assert.equal(stdout.read(), adapter === 'gemini' ? '{"decision":"ask"}\n' : '');
    }
  }
});

test('hook JSON preserves ordinary finite numeric arguments and null in approval previews', async () => {
  const stdout = capture();
  const stderr = capture();
  let message;
  const code = await runCli(['hook', 'codex'], {
    stdinText: '{"hook_event_name":"PermissionRequest","tool_name":"Bash","tool_input":{"args":[0,-42,1.2500e+0,1e100,null,100e-2,9007199254740991,0e+999999999999,"9007199254740993",5e-324]}}',
    stdout, stderr,
    loadConfigImpl: async () => ({}),
    requestApprovalImpl: async (request) => { message = request.message; return { decision: 'deny' }; }
  });
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(message.split('Request:\n')[1]).args, [0, -42, 1.25, 1e100, null, 1, 9007199254740991, 0, '9007199254740993', 5e-324]);
  assert.equal(JSON.parse(stdout.read()).hookSpecificOutput.decision.behavior, 'deny');
  assert.equal(stderr.read(), '');
});

test('hook JSON accepts paired escaped surrogates and literal escape text', async () => {
  const stdout = capture();
  const stderr = capture();
  let approvals = 0;
  const code = await runCli(['hook', 'codex'], {
    stdinText: '{"hook_event_name":"PermissionRequest","tool_name":"Bash","tool_input":{"\\uD83E\\uDD84":["\\uD83E\\uDD84","\\\\uD800"]}}',
    stdout, stderr,
    loadConfigImpl: async () => ({}),
    requestApprovalImpl: async () => { approvals += 1; return { decision: 'deny' }; }
  });
  assert.equal(code, 0);
  assert.equal(approvals, 1);
  assert.equal(JSON.parse(stdout.read()).hookSpecificOutput.decision.behavior, 'deny');
  assert.equal(stderr.read(), '');
});

test('streamed hook input stops at the byte limit before consuming later chunks', async () => {
  let yielded = 0;
  let sideEffects = 0;
  async function* stdinStream() {
    yielded += 1;
    yield Buffer.from('{"hook_event_name":"PermissionRequest",');
    yielded += 1;
    yield Buffer.alloc(1024 * 1024, 32);
    yielded += 1;
    yield Buffer.from('"tool_name":"Bash"}');
  }
  const stdout = capture();
  const stderr = capture();
  const code = await runCli(['hook', 'codex'], {
    stdinStream: stdinStream(),
    stdout,
    stderr,
    loadConfigImpl: async () => { sideEffects += 1; return {}; },
    requestApprovalImpl: async () => { sideEffects += 1; return { decision: 'allow' }; }
  });
  assert.equal(code, 0);
  assert.equal(yielded, 2, 'reject the oversized chunk without reading subsequent input');
  assert.equal(sideEffects, 0);
  assert.equal(stdout.read(), '');
  assert.match(stderr.read(), /NOFAX_HOOK_INPUT_TOO_LARGE/);
});

test('streamed hook input preserves a UTF-8 character split across byte chunks', async () => {
  const input = Buffer.from(JSON.stringify({
    hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'echo 🦄' }
  }));
  const emojiStart = input.indexOf(Buffer.from('🦄'));
  assert.ok(emojiStart > 0);
  async function* stdinStream() {
    yield input.subarray(0, emojiStart + 1);
    yield input.subarray(emojiStart + 1);
  }
  const stdout = capture();
  const stderr = capture();
  let approvedMessage;
  const code = await runCli(['hook', 'claude'], {
    stdinStream: stdinStream(),
    stdout,
    stderr,
    loadConfigImpl: async () => ({}),
    requestApprovalImpl: async ({ message }) => {
      approvedMessage = message;
      return { decision: 'deny' };
    }
  });
  assert.equal(code, 0);
  assert.match(approvedMessage, /🦄/);
  assert.equal(JSON.parse(stdout.read()).hookSpecificOutput.decision.behavior, 'deny');
  assert.equal(stderr.read(), '');
});

test('streamed hook input rejects malformed UTF-8 before loading config or requesting approval', async () => {
  const payload = Buffer.from(JSON.stringify({
    hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'echo X' }
  }));
  const byteIndex = payload.indexOf(Buffer.from('X'));
  assert.ok(byteIndex > 0);
  payload[byteIndex] = 0xff;

  for (const adapter of ['claude', 'codex', 'gemini']) {
    async function* stdinStream() {
      yield payload.subarray(0, byteIndex + 1);
      yield payload.subarray(byteIndex + 1);
    }
    const stdout = capture();
    const stderr = capture();
    let sideEffects = 0;
    const code = await runCli(['hook', adapter], {
      stdinStream: stdinStream(),
      stdout,
      stderr,
      loadConfigImpl: async () => { sideEffects += 1; return {}; },
      requestApprovalImpl: async () => { sideEffects += 1; return { decision: 'allow' }; }
    });
    assert.equal(code, 0);
    assert.equal(sideEffects, 0, 'invalid bytes must not reach the approval flow');
    assert.match(stderr.read(), /NOFAX_HOOK_INVALID_UTF8/);
    if (adapter === 'gemini') assert.deepEqual(JSON.parse(stdout.read()), { decision: 'ask' });
    else assert.equal(stdout.read(), '');
  }
});

test('string-stream hook input rejects lone UTF-16 surrogates before remote approval', async () => {
  const validJson = JSON.stringify({
    hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'echo X' }
  });
  const splitAt = validJson.indexOf('X');
  for (const chunks of [
    [validJson.replace('echo X', 'echo \uD83E!')],
    [validJson.replace('echo X', 'echo \uDD84')],
    [validJson.slice(0, splitAt) + '\uD83E', Buffer.from(validJson.slice(splitAt + 1))]
  ]) {
    for (const adapter of ['claude', 'codex', 'gemini']) {
      async function* stdinStream() {
        yield* chunks;
      }
      const stdout = capture();
      const stderr = capture();
      let sideEffects = 0;
      const code = await runCli(['hook', adapter], {
        stdinStream: stdinStream(),
        stdout,
        stderr,
        loadConfigImpl: async () => { sideEffects += 1; return {}; },
        requestApprovalImpl: async () => { sideEffects += 1; return { decision: 'allow' }; }
      });
      assert.equal(code, 0);
      assert.equal(sideEffects, 0, 'malformed text must not reach configuration or approval');
      assert.match(stderr.read(), /NOFAX_HOOK_INVALID_UTF8/);
      if (adapter === 'gemini') assert.deepEqual(JSON.parse(stdout.read()), { decision: 'ask' });
      else assert.equal(stdout.read(), '');
    }
  }
});

test('streamed hook input preserves a surrogate pair split across string chunks', async () => {
  const input = JSON.stringify({
    hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'echo 🦄' }
  });
  const emojiStart = input.indexOf('🦄');
  assert.ok(emojiStart > 0);
  async function* stdinStream() {
    yield input.slice(0, emojiStart + 1);
    yield input.slice(emojiStart + 1);
  }

  const stdout = capture();
  const stderr = capture();
  let approvalMessage;
  const code = await runCli(['hook', 'claude'], {
    stdinStream: stdinStream(),
    stdout,
    stderr,
    loadConfigImpl: async () => ({}),
    requestApprovalImpl: async ({ message }) => {
      approvalMessage = message;
      return { decision: 'deny' };
    }
  });
  assert.equal(code, 0);
  assert.match(approvalMessage, /🦄/);
  assert.equal(JSON.parse(stdout.read()).hookSpecificOutput.decision.behavior, 'deny');
  assert.equal(stderr.read(), '');
});

test('string chunks with a split surrogate cannot bypass the 1 MiB input limit', async () => {
  let yielded = 0;
  async function* stdinStream() {
    yielded += 1;
    yield 'x'.repeat(1024 * 1024 - 1);
    yielded += 1;
    yield '\uD83E';
    yielded += 1;
    yield '\uDD84';
    yielded += 1;
    yield 'this must not be read';
  }
  const stdout = capture();
  const stderr = capture();
  let sideEffects = 0;
  const code = await runCli(['hook', 'codex'], {
    stdinStream: stdinStream(),
    stdout,
    stderr,
    loadConfigImpl: async () => { sideEffects += 1; return {}; },
    requestApprovalImpl: async () => { sideEffects += 1; return { decision: 'allow' }; }
  });
  assert.equal(code, 0);
  assert.equal(yielded, 3);
  assert.equal(sideEffects, 0);
  assert.equal(stdout.read(), '');
  assert.match(stderr.read(), /NOFAX_HOOK_INPUT_TOO_LARGE/);
});

test('Claude and Codex hook setup failures cleanly fall back to native approval', async () => {
  const input = JSON.stringify({
    hook_event_name: 'PermissionRequest', cwd: '/repo', tool_name: 'Bash', tool_input: { command: 'npm test' }
  });

  for (const adapter of ['claude', 'codex']) {
    const stdout = capture();
    const stderr = capture();
    const code = await runCli(['hook', adapter], {
      stdinText: input,
      stdout,
      stderr,
      loadConfigImpl: async () => { throw new Error('NOFAX_CONFIG_MISSING'); }
    });
    assert.equal(code, 0);
    assert.equal(stdout.read(), '');
    assert.match(stderr.read(), /NOFAX_CONFIG_MISSING/);
    assert.match(stderr.read(), /native approval/i);
  }
});
test('Gemini Notification setup failure stays advisory with valid empty JSON', async () => {
  const stdout = capture();
  const stderr = capture();
  const input = JSON.stringify({
    hook_event_name: 'Notification', notification_type: 'ToolPermission', message: 'Approval needed'
  });
  const code = await runCli(['hook', 'gemini'], {
    stdinText: input,
    stdout,
    stderr,
    loadConfigImpl: async () => { throw new Error('NOFAX_CONFIG_MISSING'); }
  });
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(stdout.read()), {});
  assert.match(stderr.read(), /NOFAX_CONFIG_MISSING/);
});
test('Gemini BeforeTool hook emits only strict decision JSON', async () => {
  const stdout = capture();
  const stderr = capture();
  const input = JSON.stringify({
    hook_event_name: 'BeforeTool', cwd: '/repo', tool_name: 'run_shell_command', tool_input: { command: 'npm test' }
  });
  const code = await runCli(['hook', 'gemini'], {
    stdinText: input,
    stdout,
    stderr,
    loadConfigImpl: async () => ({ version: 1, server: 'https://ntfy.sh', topic: 'nofax_abcdefghijklmnopqrstuvwxyzABCDEF', timeoutSeconds: 300 }),
    requestApprovalImpl: async () => ({ decision: 'deny' })
  });
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(stdout.read()), {
    decision: 'deny',
    reason: 'Denied remotely via Nofax.'
  });
  assert.equal(stderr.read(), '');
});

test('Gemini BeforeTool timeout emits strict native-confirmation JSON', async () => {
  const stdout = capture();
  const stderr = capture();
  const input = JSON.stringify({
    hook_event_name: 'BeforeTool', cwd: '/repo', tool_name: 'write_file', tool_input: { file_path: 'README.md' }
  });
  const code = await runCli(['hook', 'gemini'], {
    stdinText: input,
    stdout,
    stderr,
    loadConfigImpl: async () => ({ version: 1, server: 'https://ntfy.sh', topic: 'nofax_abcdefghijklmnopqrstuvwxyzABCDEF', timeoutSeconds: 300 }),
    requestApprovalImpl: async () => ({ decision: 'timeout' })
  });
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(stdout.read()), { decision: 'ask' });
  assert.equal(stderr.read(), '');
});

test('Gemini hook setup failure forces native confirmation instead of escaping the CLI boundary', async () => {
  const stdout = capture();
  const stderr = capture();
  const input = JSON.stringify({
    hook_event_name: 'BeforeTool', cwd: '/repo', tool_name: 'write_file', tool_input: { file_path: 'README.md' }
  });
  const code = await runCli(['hook', 'gemini'], {
    stdinText: input,
    stdout,
    stderr,
    loadConfigImpl: async () => { throw new Error('NOFAX_CONFIG_MISSING'); }
  });
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(stdout.read()), { decision: 'ask' });
  assert.match(stderr.read(), /NOFAX_CONFIG_MISSING/);
});
test('help is concise and lists supported commands', async () => {
  const stdout = capture();
  const code = await runCli(['--help'], { stdout, stderr: capture() });
  assert.equal(code, 0);
  assert.match(stdout.read(), /nofax init/);
  assert.match(stdout.read(), /nofax hook claude/);
  assert.match(stdout.read(), /nofax hook codex/);
  assert.match(stdout.read(), /nofax hook gemini/);
  assert.match(stdout.read(), /nofax --version/);
  assert.match(stdout.read(), /nofax config \[--show-topic\]/);
});

test('version flags print the installed package version without config access', async () => {
  const metadata = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

  for (const flag of ['--version', '-v']) {
    const stdout = capture();
    const stderr = capture();
    const code = await runCli([flag], {
      stdout,
      stderr,
      loadConfigImpl: async () => { throw new Error('config should not be loaded'); }
    });
    assert.equal(code, 0);
    assert.equal(stdout.read(), `${metadata.version}\n`);
    assert.equal(stderr.read(), '');
  }
});

test('help and version commands reject unexpected trailing arguments', async () => {
  for (const command of ['--help', '-h', 'help', '--version', '-v']) {
    for (const [trailing, diagnostic] of [
      [['extra'], 'NOFAX_UNEXPECTED_ARGUMENT'],
      [['--unknown'], 'NOFAX_UNKNOWN_FLAG'],
      [['--', '--literal'], 'NOFAX_UNEXPECTED_ARGUMENT']
    ]) {
      const stdout = capture();
      const stderr = capture();
      const code = await runCli([command, ...trailing], { stdout, stderr });
      assert.equal(code, 1, command);
      assert.equal(stdout.read(), '', command);
      assert.ok(stderr.read().includes(diagnostic), command);
      assert.ok(!stderr.read().includes(trailing.at(-1)), command);
    }
  }
});

test('message commands preserve leading double-dash words after the option separator', async () => {
  for (const command of ['notify', 'approve', 'refine']) {
    const stderr = capture();
    let observed;
    const recordMessage = ({ title, message }) => { observed = { title, message }; };
    const code = await runCli([command, '--title', 'Check', '--', '--flag', '--title'], {
      stdout: capture(),
      stderr,
      loadConfigImpl: async () => ({}),
      sendNotificationImpl: async (options) => { recordMessage(options); },
      requestApprovalImpl: async (options) => { recordMessage(options); return { decision: 'allow' }; },
      requestRefinementImpl: async (options) => { recordMessage(options); return { decision: 'refine', text: 'ok' }; }
    });
    assert.equal(code, 0, command);
    assert.deepEqual(observed, { title: 'Check', message: '--flag --title' });
    assert.equal(stderr.read(), '');
  }
});

test('command-specific flags are rejected instead of silently ignored', async () => {
  for (const [args, unexpectedFlag] of [
    [['notify', '--server', 'https://example.com', 'hello'], '--server'],
    [['approve', '--limit', '5', 'ship it'], '--limit'],
    [['refine', '--topic', 'nofax_abcdefghijklmnopqrstuvwxyzABCDEF', 'rewrite it'], '--topic']
  ]) {
    const stdout = capture();
    const stderr = capture();
    let sideEffects = 0;
    const code = await runCli(args, {
      stdout,
      stderr,
      loadConfigImpl: async () => ({ version: 1, server: 'https://ntfy.sh', topic: 'nofax_abcdefghijklmnopqrstuvwxyzABCDEF', timeoutSeconds: 300 }),
      sendNotificationImpl: async () => { sideEffects += 1; },
      requestApprovalImpl: async () => { sideEffects += 1; return { decision: 'allow' }; },
      requestRefinementImpl: async () => { sideEffects += 1; return { decision: 'refine', text: 'ok' }; }
    });
    assert.equal(code, 1);
    assert.equal(sideEffects, 0);
    assert.equal(stdout.read(), '');
    assert.match(stderr.read(), new RegExp(`NOFAX_UNKNOWN_FLAG:${unexpectedFlag}`));
  }
});

test('value-taking flags do not swallow a following recognized flag', async () => {
  const stdout = capture();
  const stderr = capture();
  let sideEffects = 0;
  const code = await runCli(['notify', '--title', '--server', 'hello'], {
    stdout,
    stderr,
    loadConfigImpl: async () => ({ version: 1, server: 'https://ntfy.sh', topic: 'nofax_abcdefghijklmnopqrstuvwxyzABCDEF', timeoutSeconds: 300 }),
    sendNotificationImpl: async () => { sideEffects += 1; }
  });
  assert.equal(code, 1);
  assert.equal(sideEffects, 0);
  assert.equal(stdout.read(), '');
  assert.match(stderr.read(), /NOFAX_FLAG_VALUE:--title/);
});

test('duplicate value-taking flags fail before config access or notification', async () => {
  const first = 'SYNTHETIC_PRIVATE_FIRST_VALUE';
  const second = 'SYNTHETIC_PRIVATE_SECOND_VALUE';
  for (const [args, flag] of [
    [['init', '--server', first, '--server', second], '--server'],
    [['init', '--topic', first, '--topic', second], '--topic'],
    [['init', '--timeout', '30', '--timeout', '30'], '--timeout'],
    [['pending', '--limit', '1', '--limit', '2'], '--limit'],
    ...['notify', 'approve', 'refine'].map((command) => [
      [command, '--title', first, 'message', '--title', second], '--title'
    ])
  ]) {
    const stdout = capture();
    const stderr = capture();
    let effects = 0;
    const noEffect = async () => { effects += 1; throw new Error('UNEXPECTED_EFFECT'); };
    const code = await runCli(args, {
      stdout, stderr,
      initConfigImpl: noEffect, loadConfigImpl: noEffect,
      listPendingRequestsImpl: noEffect, sendNotificationImpl: noEffect,
      requestApprovalImpl: noEffect, requestRefinementImpl: noEffect
    });
    assert.equal(code, 1, args[0]);
    assert.equal(effects, 0, args[0]);
    assert.equal(stdout.read(), '');
    assert.equal(stderr.read(), `nofax: NOFAX_DUPLICATE_FLAG:${flag}\n`);
    assert.doesNotMatch(stderr.read(), /SYNTHETIC_PRIVATE/);
  }
});

test('duplicate-looking literal message flags after separator are preserved', async () => {
  const stdout = capture();
  const stderr = capture();
  let observed;
  const code = await runCli(['notify', '--title', 'Check', '--', '--title', 'literal'], {
    stdout, stderr,
    loadConfigImpl: async () => ({ version: 1, server: 'https://ntfy.sh', topic: 'nofax_abcdefghijklmnopqrstuvwxyzABCDEF', timeoutSeconds: 300 }),
    sendNotificationImpl: async (options) => { observed = { title: options.title, message: options.message }; }
  });
  assert.equal(code, 0);
  assert.deepEqual(observed, { title: 'Check', message: '--title literal' });
  assert.equal(stderr.read(), '');
});

test('commands without positional arguments reject trailing input before side effects', async () => {
  for (const args of [
    ['init', 'unexpected'],
    ['config', 'unexpected'],
    ['test', 'unexpected'],
    ['mcp', 'unexpected'],
    ['hook', 'claude', 'unexpected']
  ]) {
    const stdout = capture();
    const stderr = capture();
    let sideEffects = 0;
    const code = await runCli(args, {
      stdout,
      stderr,
      stdinText: JSON.stringify({
        hook_event_name: 'PermissionRequest',
        tool_name: 'Bash',
        tool_input: { command: 'npm test' }
      }),
      initConfigImpl: async () => {
        sideEffects += 1;
        return { server: 'https://ntfy.sh', topic: 'nofax_abcdefghijklmnopqrstuvwxyzABCDEF' };
      },
      loadConfigImpl: async () => {
        sideEffects += 1;
        return { version: 1, server: 'https://ntfy.sh', topic: 'nofax_abcdefghijklmnopqrstuvwxyzABCDEF', timeoutSeconds: 300 };
      },
      sendNotificationImpl: async () => { sideEffects += 1; },
      requestApprovalImpl: async () => { sideEffects += 1; return { decision: 'allow' }; },
      runMcpServerImpl: async () => { sideEffects += 1; }
    });
    assert.equal(code, 1);
    assert.equal(sideEffects, 0);
    assert.equal(stdout.read(), '');
    assert.match(stderr.read(), /NOFAX_UNEXPECTED_ARGUMENT/);
    assert.doesNotMatch(stderr.read(), /unexpected/);
  }
});

test('CLI diagnostics never echo unrecognized argument values or tokens', async () => {
  const marker = 'SYNTHETIC_PRIVATE_FLAG_VALUE_20261121';
  for (const [args, errorCode] of [
    [['config', `--token=${marker}`], 'NOFAX_UNKNOWN_FLAG'],
    [['config', marker], 'NOFAX_UNEXPECTED_ARGUMENT'],
    [[`--token=${marker}`], 'NOFAX_UNKNOWN_COMMAND'],
    [['hook', marker], 'NOFAX_HOOK_UNSUPPORTED']
  ]) {
    const stdout = capture();
    const stderr = capture();
    let sideEffects = 0;
    const exitCode = await runCli(args, {
      stdout, stderr, stdinText: '{}',
      loadConfigImpl: async () => {
        sideEffects += 1;
        return { version: 1, server: 'https://ntfy.sh', topic: 'nofax_abcdefghijklmnopqrstuvwxyzABCDEF', timeoutSeconds: 300 };
      },
      sendNotificationImpl: async () => { sideEffects += 1; },
      runMcpServerImpl: async () => { sideEffects += 1; }
    });
    assert.equal(exitCode, 1);
    assert.match(stderr.read(), new RegExp(errorCode));
    assert.doesNotMatch(stderr.read(), new RegExp(marker));
    assert.equal(stdout.read(), '');
    assert.equal(sideEffects, 0);
  }
});
