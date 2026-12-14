import { isDeepStrictEqual } from 'node:util';

const CONFIG = Object.freeze({
  version: 1, server: 'https://ntfy.invalid',
  topic: 'nofax_synthetic_offline_hook_fixture', timeoutSeconds: 30
});

// Invoke the same CLI hook dispatcher with only synthetic input and explicit
// mock transport/configuration functions. Never invoke a native client.
export async function testHookAdapters(runCli) {
  const report = {
    hookAdapters: 'failed', adapters: {}, nativeClient: 'not_tested',
    notificationDelivery: 'not_tested', humanApproval: 'not_tested', authorization: 'none'
  };

  async function check(adapter, input, { response, failure = false, notification = false, calls = 1, expected }) {
    let stdout = '';
    let approvals = 0;
    let notifications = 0;
    try {
      const code = await runCli(['hook', adapter], {
        env: {}, stdinText: input,
        stdout: { write: value => { stdout += value; } },
        stderr: { write: () => {} },
        loadConfigImpl: async () => CONFIG,
        requestApprovalImpl: async () => {
          approvals += 1;
          if (notification || failure) throw new Error('NOFAX_SYNTHETIC_OFFLINE_FAILURE');
          return response;
        },
        sendNotificationImpl: async () => {
          notifications += 1;
          if (!notification || failure) throw new Error('NOFAX_SYNTHETIC_OFFLINE_FAILURE');
        }
      });
      const actual = stdout.trim() ? JSON.parse(stdout) : null;
      return code === 0 && isDeepStrictEqual(actual, expected) &&
        approvals === (notification ? 0 : calls) && notifications === (notification ? calls : 0)
        ? 'verified' : 'failed';
    } catch {
      // Do not echo hook payloads, native output, stderr, or exception details.
      return 'failed';
    }
  }

  for (const adapter of ['claude', 'codex', 'gemini']) {
    const gemini = adapter === 'gemini';
    const input = JSON.stringify({
      hook_event_name: gemini ? 'BeforeTool' : 'PermissionRequest',
      tool_name: 'SyntheticTest', tool_input: { fixture: true }
    });
    const expected = decision => gemini
      ? { decision, ...(decision === 'deny' ? { reason: 'Denied remotely via Nofax.' } : {}) }
      : { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: {
        behavior: decision, ...(decision === 'deny' ? { message: 'Denied remotely via Nofax.' } : {})
      } } };
    const fallback = gemini ? { decision: 'ask' } : null;
    const results = {
      allow: await check(adapter, input, { response: { decision: 'allow' }, expected: expected('allow') }),
      deny: await check(adapter, input, { response: { decision: 'deny' }, expected: expected('deny') }),
      timeout: await check(adapter, input, { response: { decision: 'timeout' }, expected: fallback }),
      malformedResponse: await check(adapter, input, { response: {}, expected: fallback }),
      transportFailure: await check(adapter, input, { failure: true, expected: fallback }),
      malformedInput: await check(adapter, '{invalid', { calls: 0, expected: fallback })
    };
    if (gemini) {
      const notice = JSON.stringify({ hook_event_name: 'Notification', message: 'Synthetic test' });
      results.notification = await check(adapter, notice, { notification: true, expected: {} });
      results.notificationFailure = await check(adapter, notice, { notification: true, failure: true, expected: {} });
    }
    report.adapters[adapter] = results;
  }
  if (Object.values(report.adapters).every(results => Object.values(results).every(value => value === 'verified'))) {
    report.hookAdapters = 'verified';
  }
  return report;
}
