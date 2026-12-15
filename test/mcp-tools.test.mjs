import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMcpToolHandlers, WAIT_REQUIRED } from '../src/mcp-tools.mjs';
import { createRemoteRequest } from '../src/ntfy.mjs';
import { listPendingRequests, loadRequest, resolveRequest } from '../src/requests.mjs';

const config = {
  version: 1,
  server: 'https://ntfy.sh',
  topic: 'nofax_abcdefghijklmnopqrstuvwxyz123456',
  timeoutSeconds: 300
};

async function makeHome(t) {
  const root = await mkdtemp(join(tmpdir(), 'nofax-mcp-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function makeHandlers({ home, pollResult = null, onConfirm = () => {}, onNotify = () => {} } = {}) {
  let seq = 0;
  return createMcpToolHandlers({
    home,
    loadConfigImpl: async () => config,
    sendNotificationImpl: async (input) => onNotify(input),
    createRemoteRequestImpl: async (input) => {
      seq += 1;
      const remote = {
        requestId: `nfx_abcdefghijklmnopqrstuv${String(seq).padStart(2, '0')}`,
        responseTopic: `nofax_r_abcdefghijklmnopqrstuvwxyz1234${String(seq).padStart(2, '0')}`,
        allowed: input.includeRefine
          ? (input.options.length === 2 ? [input.options[0].value, 'refine', input.options[1].value] : ['refine'])
          : input.options.map((option) => option.value)
      };
      await input.beforePublish?.(remote);
      return remote;
    },
    pollRemoteResponseImpl: async () => pollResult,
    sendResponseConfirmationImpl: async (input) => onConfirm(input),
    nowImpl: (() => { let t = 0; return () => (t += 250); })(),
    sleepImpl: async () => {}
  });
}

test('MCP notification and approval text rejects unpaired UTF-16 before side effects', async () => {
  let notifications = 0;
  let approvals = 0;
  const handlers = createMcpToolHandlers({
    loadConfigImpl: async () => config,
    sendNotificationImpl: async () => { notifications += 1; },
    createRemoteRequestImpl: async () => { approvals += 1; }
  });

  const high = '\ud800';
  const low = '\udc00';
  await assert.rejects(() => handlers.notify({ title: `Approval${high}`, message: 'Synthetic' }), /NOFAX_TITLE_INVALID_UTF8/);
  await assert.rejects(() => handlers.notify({ title: 'Approval', message: `Synthetic${low}` }), /NOFAX_MESSAGE_INVALID_UTF8/);
  await assert.rejects(() => handlers.requestApproval({ title: `Approval${low}`, message: 'Synthetic' }), /NOFAX_TITLE_INVALID_UTF8/);
  await assert.rejects(() => handlers.requestApproval({ title: 'Approval', message: `Synthetic${high}` }), /NOFAX_MESSAGE_INVALID_UTF8/);
  assert.equal(notifications, 0);
  assert.equal(approvals, 0);

  await handlers.notify({ title: 'Approved \ud83d\ude80', message: 'Paired emoji \ud83d\ude00' });
  assert.equal(notifications, 1);
});

test('approval returns a durable pending handle and mandatory repeated-wait instruction', async (t) => {
  const home = await makeHome(t);
  const handlers = makeHandlers({ home });
  const result = await handlers.requestApproval({ title: 'Deploy?', message: 'Release ready', allowRefine: true });
  assert.equal(result.status, 'pending');
  assert.equal(result.mustWait, true);
  assert.match(result.instruction, /nofax_wait_for_response/);
  assert.match(result.instruction, /repeat/i);
  assert.equal('deliveryStatus' in result, false);
  assert.equal('responseTopic' in result, false);
  const stored = await loadRequest({ home, requestId: result.requestId });
  assert.equal(stored.responseTopic.startsWith('nofax_r_'), true);
  assert.deepEqual(stored.allowed, ['allow', 'refine', 'deny']);
});

test('all creation receipts identify their stored interaction kind, even with uncertain delivery', async (t) => {
  for (const [kind, method, extra] of [
    ['approval', 'requestApproval', { allowRefine: true }],
    ['choice', 'requestChoice', { options: ['allow', 'skip'] }],
    ['refinement', 'requestRefinement', {}]
  ]) {
    for (const uncertain of [false, true]) {
      const home = await makeHome(t);
      const handlers = createMcpToolHandlers({
        home,
        loadConfigImpl: async () => config,
        createRemoteRequestImpl: (input) => createRemoteRequest({
          ...input,
          fetchImpl: async () => new Response('{}', { status: uncertain ? 503 : 200 })
        })
      });
      const receipt = await handlers[method]({ message: 'Synthetic review', ...extra });
      const stored = await loadRequest({ home, requestId: receipt.requestId });
      assert.equal(receipt.kind, kind);
      assert.equal(stored.kind, receipt.kind);
      assert.equal(receipt.status, 'pending');
      assert.equal(receipt.mustWait, true);
      assert.ok(receipt.instruction.includes(`requestId "${receipt.requestId}" and expectedKind "${kind}"`));
      assert.equal(receipt.deliveryStatus, uncertain ? 'uncertain' : undefined);
      assert.equal('decision' in receipt, false);
      assert.equal('responseTopic' in receipt, false);
      const recovered = await handlers.waitForResponse({ requestId: receipt.requestId, expectedKind: receipt.kind }, { includeKind: true, localOnly: true });
      assert.equal(recovered.kind, receipt.kind);
      assert.equal(recovered.requestId, receipt.requestId);
      assert.equal(recovered.mustWait, true);
    }
  }
});

test('approval persists its durable request before remote publication continues', async (t) => {
  const home = await makeHome(t);
  let storedBeforePublish;
  const requestId = 'nfx_abcdefghijklmnopqrstuv99';
  const handlers = createMcpToolHandlers({
    home,
    loadConfigImpl: async () => config,
    createRemoteRequestImpl: async (input) => {
      const remote = {
        requestId,
        responseTopic: 'nofax_r_abcdefghijklmnopqrstuvwxyz1299',
        allowed: ['allow', 'deny']
      };
      await input.beforePublish(remote);
      storedBeforePublish = await loadRequest({ home, requestId });
      return remote;
    }
  });
  const result = await handlers.requestApproval({ title: 'Deploy?', message: 'Release ready' });
  assert.equal(result.requestId, requestId);
  assert.equal(storedBeforePublish.status, 'pending');
  assert.equal(storedBeforePublish.requestId, requestId);
});

test('ntfy definitive HTTP rejections, including oversized payloads, discard pending approvals', async (t) => {
  for (const status of [400, 401, 403, 413, 429]) {
    const home = await makeHome(t);
    const handlers = createMcpToolHandlers({
      home,
      loadConfigImpl: async () => config,
      createRemoteRequestImpl: (input) => createRemoteRequest({
        ...input,
        fetchImpl: async () => new Response(JSON.stringify({ error: 'not accepted' }), { status })
      })
    });

    await assert.rejects(
      () => handlers.requestApproval({ title: 'Deploy?', message: 'Release ready' }),
      (error) => error.message === `NOFAX_NTFY_PUBLISH_${status}` && error.deliveryState === 'not_applied'
    );
    assert.deepEqual(await listPendingRequests({ home }), [], `HTTP ${status} must not orphan pending approval`);
  }
});

test('ambiguous ntfy network failure returns the exact durable pending handle', async (t) => {
  const home = await makeHome(t);
  let published = 0;
  let polledRequestId;
  const handlers = createMcpToolHandlers({
    home,
    loadConfigImpl: async () => config,
    createRemoteRequestImpl: (input) => createRemoteRequest({
      ...input,
      fetchImpl: async () => {
        published += 1;
        throw new Error('connection lost: synthetic private transport details');
      }
    }),
    pollRemoteResponseImpl: async ({ requestId }) => {
      polledRequestId = requestId;
      return { decision: 'deny' };
    },
    sendResponseConfirmationImpl: async () => true
  });

  const result = await handlers.requestApproval({ title: 'Deploy?', message: 'Release ready' });
  const pending = await listPendingRequests({ home });
  assert.equal(pending.length, 1);
  assert.equal(pending[0].status, 'pending');
  assert.equal(result.requestId, pending[0].requestId);
  assert.equal(result.status, 'pending');
  assert.equal(result.mustWait, true);
  assert.equal(result.deliveryStatus, 'uncertain');
  assert.match(result.instruction, /Do not resend/);
  assert.match(result.instruction, /nofax_wait_for_response/);
  assert.ok(!JSON.stringify(result).includes(pending[0].responseTopic));
  assert.doesNotMatch(JSON.stringify(result), /private transport details/);
  const terminal = await handlers.waitForResponse({ requestId: result.requestId, waitSeconds: 1 });
  assert.equal(polledRequestId, result.requestId);
  assert.equal(terminal.decision, 'deny');
  assert.equal(published, 1);
});

test('stalled initial notification times out but retains durable MCP pending authority', async (t) => {
  const home = await makeHome(t);
  let aborted = false;
  const handlers = createMcpToolHandlers({
    home,
    loadConfigImpl: async () => config,
    createRemoteRequestImpl: (input) => createRemoteRequest({
      ...input,
      publishTimeoutMs: 20,
      fetchImpl: async (_url, init) => {
        init.signal.addEventListener('abort', () => { aborted = true; }, { once: true });
        return new Promise(() => {});
      }
    })
  });

  const result = await handlers.requestApproval({ title: 'Deploy?', message: 'Release ready' });
  assert.equal(aborted, true);
  const pending = await listPendingRequests({ home });
  assert.equal(pending.length, 1);
  assert.equal(pending[0].status, 'pending');
  assert.deepEqual(pending[0].allowed, ['allow', 'deny']);
  assert.equal(result.requestId, pending[0].requestId);
  assert.equal(result.deliveryStatus, 'uncertain');
  assert.equal(result.mustWait, true);
});

test('ambiguous ntfy server failure preserves the durable pending request', async (t) => {
  const home = await makeHome(t);
  const handlers = createMcpToolHandlers({
    home,
    loadConfigImpl: async () => config,
    createRemoteRequestImpl: (input) => createRemoteRequest({
      ...input,
      fetchImpl: async () => new Response(JSON.stringify({ error: 'upstream unavailable' }), { status: 503 })
    })
  });

  const result = await handlers.requestChoice({ title: 'Deploy?', message: 'Release ready', options: ['ship', 'skip'] });
  const pending = await listPendingRequests({ home });
  assert.equal(pending.length, 1);
  assert.equal(pending[0].status, 'pending');
  assert.equal(result.requestId, pending[0].requestId);
  assert.equal(result.deliveryStatus, 'uncertain');
  assert.equal(result.mustWait, true);
});

test('an ambiguous error before persistence does not invent a durable request', async (t) => {
  const home = await makeHome(t);
  const handlers = createMcpToolHandlers({
    home,
    loadConfigImpl: async () => config,
    createRemoteRequestImpl: async () => {
      throw Object.assign(new Error('synthetic pre-persistence error'), { deliveryState: 'ambiguous' });
    }
  });
  await assert.rejects(() => handlers.requestRefinement({ message: 'Refine this draft' }), /synthetic pre-persistence error/);
  assert.deepEqual(await listPendingRequests({ home }), []);
});

test('uncertain refinement delivery preserves its own request and cannot authorize an action', async (t) => {
  const home = await makeHome(t);
  const handlers = createMcpToolHandlers({
    home,
    loadConfigImpl: async () => config,
    createRemoteRequestImpl: (input) => createRemoteRequest({
      ...input,
      fetchImpl: async () => new Response(null, { status: 502 })
    })
  });
  const result = await handlers.requestRefinement({ message: 'Refine this draft' });
  const request = await loadRequest({ home, requestId: result.requestId });
  assert.equal(result.deliveryStatus, 'uncertain');
  assert.equal(result.status, 'pending');
  assert.equal(result.mustWait, true);
  assert.equal('decision' in result, false);
  assert.equal(request.kind, 'refinement');
  assert.deepEqual(request.allowed, ['refine']);
});

test('durable wait stays bound to the server and topic used when the request was published', async (t) => {
  const home = await makeHome(t);
  const originalConfig = {
    ...config,
    server: 'https://original.ntfy.example',
    topic: 'nofax_original_abcdefghijklmnopqrstuvwxyz'
  };
  const movedConfig = {
    ...config,
    server: 'https://moved.ntfy.example',
    topic: 'nofax_moved_abcdefghijklmnopqrstuvwxyz'
  };
  let configLoads = 0;
  let polledConfig;
  let confirmationConfig;
  const handlers = createMcpToolHandlers({
    home,
    loadConfigImpl: async () => (configLoads++ === 0 ? originalConfig : movedConfig),
    createRemoteRequestImpl: async (input) => {
      const remote = {
        requestId: 'nfx_abcdefghijklmnopqrstuv96',
        responseTopic: 'nofax_r_abcdefghijklmnopqrstuvwxyz1296',
        allowed: ['allow', 'deny']
      };
      await input.beforePublish(remote);
      return remote;
    },
    pollRemoteResponseImpl: async ({ config: pollConfig }) => {
      polledConfig = pollConfig;
      return { decision: 'allow' };
    },
    sendResponseConfirmationImpl: async ({ config: confirmConfig }) => {
      confirmationConfig = confirmConfig;
    },
    nowImpl: (() => { let now = 0; return () => (now += 250); })(),
    sleepImpl: async () => {}
  });

  const pending = await handlers.requestApproval({ title: 'Deploy?', message: 'Release ready' });
  const result = await handlers.waitForResponse({ requestId: pending.requestId, waitSeconds: 2 });

  assert.equal(result.decision, 'allow');
  assert.equal(polledConfig.server, originalConfig.server);
  assert.equal(polledConfig.topic, originalConfig.topic);
  assert.equal(confirmationConfig.server, originalConfig.server);
  assert.equal(confirmationConfig.topic, originalConfig.topic);
  assert.equal(configLoads, 1);
});

test('saved weak legacy request topic cannot be polled or converted to approval', async (t) => {
  const home = await makeHome(t);
  const requestId = 'nfx_abcdefghijklmnopqrstuv88';
  const weakTopic = 'abcdefgh'.repeat(4);
  await mkdir(join(home, 'requests'), { recursive: true });
  await writeFile(join(home, 'requests', `${requestId}.json`), JSON.stringify({
    version: 1,
    requestId,
    kind: 'approval',
    responseTopic: 'nofax_r_abcdefghijklmnopqrstuvwxyz1288',
    allowed: ['allow', 'deny'],
    server: config.server,
    topic: weakTopic,
    status: 'pending',
    createdAt: '2026-01-01T00:00:00.000Z'
  }));
  assert.equal((await loadRequest({ home, requestId })).topic, weakTopic);

  let polls = 0;
  let confirmations = 0;
  const handlers = createMcpToolHandlers({
    home,
    loadConfigImpl: async () => { throw new Error('MUST_USE_SAVED_TRANSPORT'); },
    pollRemoteResponseImpl: async () => { polls += 1; return { decision: 'allow' }; },
    sendResponseConfirmationImpl: async () => { confirmations += 1; }
  });
  await assert.rejects(
    () => handlers.waitForResponse({ requestId, waitSeconds: 1 }),
    (error) => error.message === 'NOFAX_TOPIC_INVALID' && !error.message.includes(weakTopic)
  );
  assert.equal(polls, 0);
  assert.equal(confirmations, 0);
  assert.equal((await loadRequest({ home, requestId })).status, 'pending');

  // A separately persisted human denial remains authoritative even if its
  // original transport topic is no longer safe to poll.
  await resolveRequest({ home, requestId, response: { decision: 'deny' } });
  const result = await handlers.waitForResponse({ requestId, waitSeconds: 1 });
  assert.equal(result.status, 'resolved');
  assert.equal(result.decision, 'deny');
  assert.equal(polls, 0);
});

test('legacy configured topic cannot poll an older pending request without saved transport', async () => {
  const weakTopic = 'abcdefgh'.repeat(4);
  const requestId = 'nfx_abcdefghijklmnopqrstuv87';
  let polls = 0;
  const handlers = createMcpToolHandlers({
    loadRequestImpl: async () => ({
      requestId,
      kind: 'approval',
      responseTopic: 'nofax_r_abcdefghijklmnopqrstuvwxyz1287',
      allowed: ['allow', 'deny'],
      status: 'pending'
    }),
    loadConfigImpl: async () => ({ ...config, topic: weakTopic }),
    pollRemoteResponseImpl: async () => { polls += 1; return null; },
    elapsedNowImpl: (() => { let elapsed = 0; return () => (elapsed += 250); })(),
    sleepImpl: async () => {}
  });
  await assert.rejects(
    () => handlers.waitForResponse({ requestId, waitSeconds: 1 }),
    (error) => error.message === 'NOFAX_TOPIC_INVALID' && !error.message.includes(weakTopic)
  );
  assert.equal(polls, 0);
});

test('approval marks truncated title and message before remote publication', async (t) => {
  const home = await makeHome(t);
  let publishedInput;
  const handlers = createMcpToolHandlers({
    home,
    loadConfigImpl: async () => config,
    createRemoteRequestImpl: async (input) => {
      publishedInput = input;
      const remote = {
        requestId: 'nfx_abcdefghijklmnopqrstuv97',
        responseTopic: 'nofax_r_abcdefghijklmnopqrstuvwxyz1297',
        allowed: ['allow', 'deny']
      };
      await input.beforePublish(remote);
      return remote;
    }
  });

  await handlers.requestApproval({
    title: 't'.repeat(105) + '\u{1F600}' + 'z'.repeat(30),
    message: 'm'.repeat(2185) + '\u{1F600}' + 'z'.repeat(30)
  });

  assert.equal(publishedInput.title.length <= 120, true);
  assert.equal(publishedInput.message.length <= 2200, true);
  assert.equal(Buffer.from(publishedInput.title, 'utf8').toString('utf8'), publishedInput.title);
  assert.equal(Buffer.from(publishedInput.message, 'utf8').toString('utf8'), publishedInput.message);
  assert.match(publishedInput.title, /…\[truncated\]$/);
  assert.match(publishedInput.message, /…\[truncated\]$/);
});

test('MCP notification truncation never splits a human-visible grapheme', async () => {
  const notifications = [];
  const handlers = makeHandlers({ onNotify: (input) => notifications.push(input) });
  const cases = [
    { cluster: 'e\u0301', available: 1 },
    { cluster: '\u{1F1F8}\u{1F1EE}', available: 2 },
    { cluster: '\u{1F469}\u200d\u{1F4BB}', available: 3 }
  ];

  for (const { cluster, available } of cases) {
    const titlePrefix = 't'.repeat(106 - available);
    const messagePrefix = 'm'.repeat(2186 - available);
    await handlers.notify({
      title: titlePrefix + cluster + 'z'.repeat(30),
      message: messagePrefix + cluster + 'z'.repeat(30)
    });
    const input = notifications.at(-1);
    assert.equal(input.title, titlePrefix + '\u2026[truncated]');
    assert.equal(input.message, messagePrefix + '\u2026[truncated]');
  }
});

test('wait returns pending and repeats the mandatory wait contract when no phone response exists', async (t) => {
  const home = await makeHome(t);
  const handlers = makeHandlers({ home });
  const pending = await handlers.requestApproval({ title: 'Deploy?', message: 'Release ready' });
  const result = await handlers.waitForResponse({ requestId: pending.requestId, waitSeconds: 2 });
  assert.equal(result.status, 'pending');
  assert.equal(result.mustWait, true);
  assert.equal(result.instruction, WAIT_REQUIRED(pending.requestId));
});

test('wait bounds response polling by waitSeconds and remains pending', async (t) => {
  const home = await makeHome(t);
  const requestId = 'nfx_abcdefghijklmnopqrstuv94';
  let pollTimeoutMs;
  const handlers = createMcpToolHandlers({
    home,
    loadConfigImpl: async () => config,
    createRemoteRequestImpl: async (input) => {
      const remote = {
        requestId,
        responseTopic: 'nofax_r_abcdefghijklmnopqrstuvwxyz1294',
        allowed: ['allow', 'deny']
      };
      await input.beforePublish(remote);
      return remote;
    },
    pollRemoteResponseImpl: async ({ timeoutMs }) => {
      pollTimeoutMs = timeoutMs;
      return null;
    },
    nowImpl: (() => { let now = 0; return () => (now += 250); })(),
    sleepImpl: async () => {}
  });

  const pending = await handlers.requestApproval({ title: 'Deploy?', message: 'Release ready' });
  const result = await handlers.waitForResponse({ requestId: pending.requestId, waitSeconds: 1 });

  assert.equal(pollTimeoutMs > 0 && pollTimeoutMs <= 1000, true);
  assert.equal(result.status, 'pending');
  assert.equal(result.mustWait, true);
  assert.equal(result.instruction, WAIT_REQUIRED(pending.requestId));
});

test('MCP wait does not accept a poll decision returned after its elapsed deadline', async (t) => {
  const home = await makeHome(t);
  const requestId = 'nfx_abcdefghijklmnopqrstuv91';
  let elapsed = 0;
  let confirmations = 0;
  const handlers = createMcpToolHandlers({
    home,
    loadConfigImpl: async () => config,
    createRemoteRequestImpl: async (input) => {
      const remote = {
        requestId,
        responseTopic: 'nofax_r_abcdefghijklmnopqrstuvwxyz1291',
        allowed: ['allow', 'deny']
      };
      await input.beforePublish(remote);
      return remote;
    },
    pollRemoteResponseImpl: async () => {
      elapsed = 1500;
      return { decision: 'allow' };
    },
    sendResponseConfirmationImpl: async () => { confirmations += 1; },
    elapsedNowImpl: () => elapsed,
    sleepImpl: async () => {}
  });

  await handlers.requestApproval({ message: 'Synthetic approval' });
  const result = await handlers.waitForResponse({ requestId, waitSeconds: 1 });
  assert.equal(result.status, 'pending');
  assert.equal(result.mustWait, true);
  assert.equal(confirmations, 0);
  assert.equal((await loadRequest({ home, requestId })).status, 'pending');
});

test('MCP wait never claims a decision arriving exactly at its elapsed deadline', async (t) => {
  const home = await makeHome(t);
  const requestId = 'nfx_abcdefghijklmnopqrstuv90';
  let elapsed = 0;
  let confirmations = 0;
  const handlers = createMcpToolHandlers({
    home,
    loadConfigImpl: async () => config,
    createRemoteRequestImpl: async (input) => {
      const remote = {
        requestId,
        responseTopic: 'nofax_r_abcdefghijklmnopqrstuvwxyz1290',
        allowed: ['allow', 'deny']
      };
      await input.beforePublish(remote);
      return remote;
    },
    pollRemoteResponseImpl: async () => {
      elapsed = 1000;
      return { decision: 'allow' };
    },
    sendResponseConfirmationImpl: async () => { confirmations += 1; },
    elapsedNowImpl: () => elapsed,
    sleepImpl: async () => {}
  });

  await handlers.requestApproval({ message: 'Synthetic boundary approval' });
  const result = await handlers.waitForResponse({ requestId, waitSeconds: 1 });
  assert.equal(result.status, 'pending');
  assert.equal(result.mustWait, true);
  assert.equal(confirmations, 0);
  assert.equal((await loadRequest({ home, requestId })).status, 'pending');
});

test('wait uses elapsed time even when the system clock moves backward', async () => {
  const request = {
    requestId: 'nfx_abcdefghijklmnopqrstuv93',
    responseTopic: 'nofax_r_abcdefghijklmnopqrstuvwxyz1293',
    allowed: ['allow', 'deny'],
    kind: 'approval',
    server: config.server,
    topic: config.topic,
    status: 'pending'
  };
  let wallTime = 1_000_000;
  let elapsedTime = 0;
  let polls = 0;
  const handlers = createMcpToolHandlers({
    loadRequestImpl: async () => request,
    pollRemoteResponseImpl: async ({ timeoutMs }) => {
      polls += 1;
      assert.ok(timeoutMs > 0 && timeoutMs <= 1000);
      if (polls > 8) throw new Error('CLOCK_ROLLBACK_UNBOUNDED_WAIT');
      wallTime -= 100_000;
      return null;
    },
    nowImpl: () => wallTime,
    elapsedNowImpl: () => (elapsedTime += 250),
    sleepImpl: async () => {}
  });

  const result = await handlers.waitForResponse({ requestId: request.requestId, waitSeconds: 1 });
  assert.equal(result.status, 'pending');
  assert.ok(polls > 0 && polls <= 4);
});

test('clock rollback cannot discard an explicit human terminal decision', async (t) => {
  for (const decision of ['allow', 'deny']) {
    const home = await makeHome(t);
    const requestId = 'nfx_abcdefghijklmnopqrstuv91';
    let wallTime = Date.parse('2026-01-01T12:00:00Z');
    let confirmations = 0;
    const handlers = createMcpToolHandlers({
      home,
      loadConfigImpl: async () => config,
      createRemoteRequestImpl: async (input) => {
        const remote = {
          requestId,
          responseTopic: 'nofax_r_abcdefghijklmnopqrstuvwxyz1291',
          allowed: ['allow', 'deny']
        };
        await input.beforePublish(remote);
        return remote;
      },
      pollRemoteResponseImpl: async () => ({ decision }),
      sendResponseConfirmationImpl: async () => { confirmations += 1; },
      nowImpl: () => wallTime,
      elapsedNowImpl: () => 0
    });

    await handlers.requestApproval({ message: 'Approve or deny synthetic operation' });
    const pending = await loadRequest({ home, requestId });
    wallTime -= 60_000;
    const result = await handlers.waitForResponse({ requestId, waitSeconds: 1 });
    assert.equal(result.status, 'resolved');
    assert.equal(result.decision, decision);
    assert.equal(confirmations, 1);
    const stored = await loadRequest({ home, requestId });
    assert.equal(stored.decision, decision);
    assert.equal(stored.createdAt, pending.createdAt);
    assert.ok(Date.parse(stored.resolvedAt) >= Date.parse(pending.createdAt));
  }
});

test('wait converges on a durable terminal response resolved by another waiter', async (t) => {
  const home = await makeHome(t);
  const requestId = 'nfx_abcdefghijklmnopqrstuv95';
  let resolved = false;
  const handlers = createMcpToolHandlers({
    home,
    loadConfigImpl: async () => config,
    createRemoteRequestImpl: async (input) => {
      const remote = {
        requestId,
        responseTopic: 'nofax_r_abcdefghijklmnopqrstuvwxyz1295',
        allowed: ['allow', 'deny']
      };
      await input.beforePublish(remote);
      return remote;
    },
    pollRemoteResponseImpl: async () => {
      if (!resolved) {
        resolved = true;
        await resolveRequest({ home, requestId, response: { decision: 'allow' } });
      }
      return null;
    },
    nowImpl: (() => { let now = 0; return () => (now += 1000); })(),
    sleepImpl: async () => {}
  });

  const pending = await handlers.requestApproval({ title: 'Deploy?', message: 'Release ready' });
  const result = await handlers.waitForResponse({ requestId: pending.requestId, waitSeconds: 2 });

  assert.deepEqual(result, {
    status: 'resolved',
    requestId,
    decision: 'allow',
    instruction: 'Human approved this request. The caller may continue only within its existing authority.'
  });
});

for (const failPoll of [false, true]) {
  test(`wait recovers a durable concurrent denial after ${failPoll ? 'failed' : 'empty'} polling`, async (t) => {
    const home = await makeHome(t);
    const { requestId } = await makeHandlers({ home }).requestApproval({ message: 'Synthetic operation' });
    let polls = 0;
    let sleeps = 0;
    let confirmations = 0;
    let elapsed = 0;
    const handlers = createMcpToolHandlers({
      home,
      pollRemoteResponseImpl: async () => {
        polls += 1;
        if (polls === 1) await resolveRequest({ home, requestId, response: { decision: 'deny' } });
        if (failPoll) throw new Error('NOFAX_NTFY_POLL_NETWORK');
        return null;
      },
      elapsedNowImpl: () => elapsed,
      sleepImpl: async (ms) => { sleeps += 1; elapsed += ms; },
      sendResponseConfirmationImpl: async () => { confirmations += 1; }
    });

    const result = await handlers.waitForResponse({ requestId, waitSeconds: 5 });
    assert.equal(result.status, 'resolved');
    assert.equal(result.decision, 'deny');
    assert.equal(polls, 1);
    assert.equal(sleeps, 0);
    assert.equal(confirmations, 0);
  });
}

test('wait preserves the poll error when the durable request remains pending', async (t) => {
  const home = await makeHome(t);
  const { requestId } = await makeHandlers({ home }).requestApproval({ message: 'Synthetic operation' });
  const failure = new Error('NOFAX_NTFY_POLL_NETWORK');
  const handlers = createMcpToolHandlers({
    home,
    pollRemoteResponseImpl: async () => { throw failure; }
  });
  await assert.rejects(() => handlers.waitForResponse({ requestId, waitSeconds: 5 }), (error) => error === failure);
  assert.equal((await loadRequest({ home, requestId })).status, 'pending');
});

test('wait checks the durable terminal decision again after sleeping', async (t) => {
  const home = await makeHome(t);
  const { requestId } = await makeHandlers({ home }).requestApproval({ message: 'Synthetic operation' });
  let polls = 0;
  let elapsed = 0;
  const handlers = createMcpToolHandlers({
    home,
    pollRemoteResponseImpl: async () => { polls += 1; return null; },
    elapsedNowImpl: () => elapsed,
    sleepImpl: async (ms) => {
      elapsed += ms;
      await resolveRequest({ home, requestId, response: { decision: 'deny' } });
    }
  });
  const result = await handlers.waitForResponse({ requestId, waitSeconds: 5 });
  assert.equal(result.decision, 'deny');
  assert.equal(polls, 1);
  assert.equal(elapsed, 1000);
});

test('wait persists terminal approval, confirms phone, and permits caller to act', async (t) => {
  const home = await makeHome(t);
  let confirmations = 0;
  const handlers = makeHandlers({ home, pollResult: { decision: 'allow' }, onConfirm: () => { confirmations += 1; } });
  const pending = await handlers.requestApproval({ title: 'Deploy?', message: 'Release ready' });
  const result = await handlers.waitForResponse({ requestId: pending.requestId, waitSeconds: 2 });
  assert.deepEqual(result, {
    status: 'resolved',
    requestId: pending.requestId,
    decision: 'allow',
    instruction: 'Human approved this request. The caller may continue only within its existing authority.'
  });
  assert.equal(confirmations, 1);
  const stored = await loadRequest({ home, requestId: pending.requestId });
  assert.equal(stored.status, 'resolved');
  assert.equal(stored.decision, 'allow');
});

test('choice handlers reject overlong decision values instead of silently truncating them', async () => {
  const handlers = createMcpToolHandlers({
    loadConfigImpl: async () => config,
    createRemoteRequestImpl: async (input) => {
      const remote = {
        requestId: 'nfx_abcdefghijklmnopqrstuv98',
        responseTopic: 'nofax_r_abcdefghijklmnopqrstuvwxyz1298',
        allowed: input.options.map((option) => option.value)
      };
      await input.beforePublish(remote);
      return remote;
    },
    savePendingRequestImpl: async () => {}
  });

  await assert.rejects(() => handlers.requestChoice({
    title: 'Pick one',
    message: 'Choose an explicit option',
    options: ['x'.repeat(81)]
  }), /NOFAX_CHOICE_INVALID/);

  await assert.rejects(() => handlers.requestChoice({
    title: 'Pick one',
    message: 'Choose an explicit option',
    options: [{ value: 'y'.repeat(81), label: 'Too long' }]
  }), /NOFAX_CHOICE_INVALID/);
});

test('choice handlers reject sparse options before transport', async () => {
  let transportCalls = 0;
  const handlers = createMcpToolHandlers({
    loadConfigImpl: async () => config,
    createRemoteRequestImpl: async () => {
      transportCalls += 1;
      throw new Error('transport should not be called');
    }
  });
  for (const options of [new Array(1), ['ship', , 'hold']]) {
    await assert.rejects(() => handlers.requestChoice({
      title: 'Pick one',
      message: 'Choose an explicit option',
      options
    }), /NOFAX_CHOICE_INVALID/);
  }
  assert.equal(transportCalls, 0);
});

test('choice handlers reject duplicate normalized decision values before transport', async () => {
  let transportCalls = 0;
  const handlers = createMcpToolHandlers({
    loadConfigImpl: async () => config,
    createRemoteRequestImpl: async () => {
      transportCalls += 1;
      throw new Error('transport should not be called');
    }
  });

  await assert.rejects(() => handlers.requestChoice({
    title: 'Pick one',
    message: 'Choose an explicit option',
    options: [
      { value: 'ship', label: 'Ship now' },
      { value: ' ship ', label: 'Ship later' }
    ]
  }), /NOFAX_CHOICE_DUPLICATE/);

  assert.equal(transportCalls, 0);
});

test('choice handlers reject malformed Unicode options before transport', async () => {
  let transportCalls = 0;
  const handlers = createMcpToolHandlers({
    loadConfigImpl: async () => config,
    createRemoteRequestImpl: async () => {
      transportCalls += 1;
      throw new Error('transport must not receive malformed choice text');
    }
  });

  for (const options of [
    ['ship\uD800'],
    [{ value: 'ship\uD800', label: 'Ship' }],
    [{ value: 'ship', label: 'Ship\uDC00' }]
  ]) {
    await assert.rejects(() => handlers.requestChoice({
      title: 'Pick one',
      message: 'Choose an explicit option',
      options
    }), /NOFAX_CHOICE_INVALID/);
  }
  assert.equal(transportCalls, 0);
});

test('choice handlers reject options that collapse to the same visible label before transport', async () => {
  let transportCalls = 0;
  const handlers = createMcpToolHandlers({
    loadConfigImpl: async () => config,
    createRemoteRequestImpl: async () => {
      transportCalls += 1;
      throw new Error('transport should not be called');
    }
  });

  await assert.rejects(() => handlers.requestChoice({
    title: 'Pick one',
    message: 'Choose an explicit option',
    options: [
      { value: 'one', label: `${'A'.repeat(32)}-one` },
      { value: 'two', label: `${'A'.repeat(32)}-two` }
    ]
  }), /NOFAX_CHOICE_DUPLICATE/);

  assert.equal(transportCalls, 0);
});

test('choice handlers preserve Unicode integrity when bounding visible labels', async () => {
  let transportedLabel;
  const handlers = createMcpToolHandlers({
    loadConfigImpl: async () => config,
    createRemoteRequestImpl: async (input) => {
      transportedLabel = input.options[0].label;
      return {
        requestId: 'nfx_abcdefghijklmnopqrstuv97',
        responseTopic: 'nofax_r_abcdefghijklmnopqrstuvwxyz1297',
        allowed: input.options.map((option) => option.value)
      };
    },
    savePendingRequestImpl: async () => {}
  });

  await handlers.requestChoice({
    title: 'Pick one',
    message: 'Choose an explicit option',
    options: [{ value: 'ship', label: `${'A'.repeat(31)}😀` }]
  });

  assert.equal(transportedLabel, `${'A'.repeat(31)}\u2026`);
  assert.equal(Buffer.from(transportedLabel, 'utf8').toString('utf8'), transportedLabel);
});

test('MCP shorthand choices preserve complete graphemes and visibly mark clipped phone labels', async () => {
  const transported = [];
  const handlers = createMcpToolHandlers({
    loadConfigImpl: async () => config,
    createRemoteRequestImpl: async (input) => {
      transported.push(input.options[0]);
      return {
        requestId: 'nfx_abcdefghijklmnopqrstuv96',
        responseTopic: 'nofax_r_abcdefghijklmnopqrstuvwxyz1296',
        allowed: input.options.map((option) => option.value)
      };
    },
    savePendingRequestImpl: async () => {}
  });

  const choices = [
    { value: `${'A'.repeat(31)}e\u0301Z`, expected: `${'A'.repeat(31)}\u2026` },
    { value: `${'A'.repeat(29)}\u{1F469}\u200D\u{1F4BB}`, expected: `${'A'.repeat(29)}\u2026` },
    { value: `${'A'.repeat(31)}\u{1F1F8}\u{1F1EE}`, expected: `${'A'.repeat(31)}\u2026` }
  ];
  for (const choice of choices) {
    assert.ok(choice.value.length <= 80, 'public MCP shorthand schema accepts this input');
    await handlers.requestChoice({ title: 'Pick one', message: 'Choose explicitly', options: [choice.value] });
  }
  assert.equal(transported.length, choices.length);
  choices.forEach((choice, index) => {
    assert.equal(transported[index].value, choice.value, 'decision value stays exact');
    assert.equal(transported[index].label, choice.expected);
    assert.ok(transported[index].label.length <= 32);
  });
});

test('MCP prevalidation compares the rendered phone labels without false Unicode collisions', async () => {
  let calls = 0;
  let received;
  const handlers = createMcpToolHandlers({
    loadConfigImpl: async () => config,
    createRemoteRequestImpl: async (input) => {
      calls += 1;
      received = input.options;
      return {
        requestId: 'nfx_abcdefghijklmnopqrstuv95',
        responseTopic: 'nofax_r_abcdefghijklmnopqrstuvwxyz1295',
        allowed: input.options.map((option) => option.value)
      };
    },
    savePendingRequestImpl: async () => {}
  });

  const first = `${'A'.repeat(31)}e\u0301Z`;
  const second = `${'A'.repeat(31)}e`;
  await handlers.requestChoice({ title: 'Choose', message: 'Distinct choices', options: [first, second] });
  assert.equal(calls, 1);
  assert.deepEqual(received.map((item) => item.value), [first, second]);
  assert.deepEqual(received.map((item) => item.label), [`${'A'.repeat(31)}\u2026`, second]);

  await assert.rejects(() => handlers.requestChoice({
    title: 'Choose',
    message: 'Equivalent phone labels',
    options: [
      { value: 'one', label: '\uFF21' },
      { value: 'two', label: 'A' }
    ]
  }), /NOFAX_CHOICE_DUPLICATE/);
  assert.equal(calls, 1, 'no notification transport for ambiguous labels');
});

test('choice results stay choice semantics when option values use reserved decision words', async (t) => {
  for (const decision of ['allow', 'deny', 'refine']) {
    const home = await makeHome(t);
    const handlers = makeHandlers({ home, pollResult: { decision } });
    const pending = await handlers.requestChoice({
      title: 'Pick one',
      message: 'Choose an explicit option',
      options: [
        { value: decision, label: `Choose ${decision}` },
        { value: 'ship', label: 'Ship' }
      ]
    });
    const result = await handlers.waitForResponse({ requestId: pending.requestId, waitSeconds: 2 });

    assert.equal(result.status, 'resolved');
    assert.equal(result.decision, decision);
    assert.equal(result.instruction, 'Human choice received. Apply only that explicit choice within the caller\'s existing authority.');
    assert.equal('text' in result, false);
  }
});

test('choice wait forwards durable request kind to the response poller', async (t) => {
  const home = await makeHome(t);
  let polledKind;
  const handlers = createMcpToolHandlers({
    home,
    loadConfigImpl: async () => config,
    createRemoteRequestImpl: async (input) => {
      const remote = {
        requestId: 'nfx_abcdefghijklmnopqrstuv66',
        responseTopic: 'nofax_r_abcdefghijklmnopqrstuvwxyz1266',
        allowed: ['refine', 'ship']
      };
      await input.beforePublish(remote);
      return remote;
    },
    pollRemoteResponseImpl: async (input) => {
      polledKind = input.kind;
      return { decision: 'refine' };
    },
    sendResponseConfirmationImpl: async () => {},
    sleepImpl: async () => {}
  });

  const pending = await handlers.requestChoice({
    title: 'Pick one',
    message: 'Choose an explicit option',
    options: [
      { value: 'refine', label: 'Refine mode' },
      { value: 'ship', label: 'Ship' }
    ]
  });
  const result = await handlers.waitForResponse({ requestId: pending.requestId, waitSeconds: 2 });

  assert.equal(polledKind, 'choice');
  assert.equal(result.decision, 'refine');
  assert.equal(result.instruction, 'Human choice received. Apply only that explicit choice within the caller\'s existing authority.');
});

test('concurrent waits never confirm a losing terminal response', async (t) => {
  const home = await makeHome(t);
  const confirmations = [];
  let polls = 0;
  let releasePolls;
  const bothPolling = new Promise((resolve) => { releasePolls = resolve; });
  const requestId = 'nfx_abcdefghijklmnopqrstuv77';
  const handlers = createMcpToolHandlers({
    home,
    loadConfigImpl: async () => config,
    createRemoteRequestImpl: async (input) => {
      const remote = {
        requestId,
        responseTopic: 'nofax_r_abcdefghijklmnopqrstuvwxyz1277',
        allowed: ['allow', 'deny']
      };
      await input.beforePublish(remote);
      return remote;
    },
    pollRemoteResponseImpl: async () => {
      const poll = polls++;
      if (poll === 1) releasePolls();
      await bothPolling;
      return { decision: poll === 0 ? 'allow' : 'deny' };
    },
    sendResponseConfirmationImpl: async ({ response }) => {
      confirmations.push(response.decision);
    },
    sleepImpl: async () => {}
  });

  const pending = await handlers.requestApproval({ title: 'Deploy?', message: 'Release ready' });
  const results = await Promise.all([
    handlers.waitForResponse({ requestId: pending.requestId, waitSeconds: 2 }),
    handlers.waitForResponse({ requestId: pending.requestId, waitSeconds: 2 })
  ]);
  const stored = await loadRequest({ home, requestId });

  assert.equal(stored.status, 'resolved');
  assert.equal(results.every((result) => result.decision === stored.decision), true);
  assert.equal(confirmations.length >= 1, true);
  assert.equal(confirmations.every((decision) => decision === stored.decision), true);
});

test('concurrent waits confirm the accepted terminal response only once', async (t) => {
  const home = await makeHome(t);
  const confirmations = [];
  let polls = 0;
  let releasePolls;
  const bothPolling = new Promise((resolve) => { releasePolls = resolve; });
  const requestId = 'nfx_abcdefghijklmnopqrstuv78';
  const handlers = createMcpToolHandlers({
    home,
    loadConfigImpl: async () => config,
    createRemoteRequestImpl: async (input) => {
      const remote = {
        requestId,
        responseTopic: 'nofax_r_abcdefghijklmnopqrstuvwxyz1278',
        allowed: ['allow', 'deny']
      };
      await input.beforePublish(remote);
      return remote;
    },
    pollRemoteResponseImpl: async () => {
      polls += 1;
      if (polls === 2) releasePolls();
      await bothPolling;
      return { decision: 'allow' };
    },
    sendResponseConfirmationImpl: async ({ response }) => {
      confirmations.push(response.decision);
    },
    sleepImpl: async () => {}
  });

  const pending = await handlers.requestApproval({ title: 'Deploy?', message: 'Release ready' });
  const results = await Promise.all([
    handlers.waitForResponse({ requestId: pending.requestId, waitSeconds: 2 }),
    handlers.waitForResponse({ requestId: pending.requestId, waitSeconds: 2 })
  ]);

  assert.equal(results.every((result) => result.decision === 'allow'), true);
  assert.deepEqual(confirmations, ['allow']);
});

test('refinement returns user text and requires a new approval when needed', async (t) => {
  const home = await makeHome(t);
  const handlers = makeHandlers({ home, pollResult: { decision: 'refine', text: 'Make it shorter.' } });
  const pending = await handlers.requestRefinement({ title: 'Refine draft', message: 'Draft ready' });
  const result = await handlers.waitForResponse({ requestId: pending.requestId, waitSeconds: 2 });
  assert.equal(result.status, 'resolved');
  assert.equal(result.decision, 'refine');
  assert.equal(result.text, 'Make it shorter.');
  assert.match(result.instruction, /new approval/i);
});

test('normalized durable refinements still get one phone confirmation', async (t) => {
  for (const incoming of ['  Make it shorter.  ', 'x'.repeat(2100)]) {
    const home = await makeHome(t);
    const confirmations = [];
    const handlers = makeHandlers({
      home,
      pollResult: { decision: 'refine', text: incoming },
      onConfirm: ({ response }) => { confirmations.push(response); }
    });
    const pending = await handlers.requestRefinement({ title: 'Refine draft', message: 'Draft ready' });
    const result = await handlers.waitForResponse({ requestId: pending.requestId, waitSeconds: 2 });
    const stored = await loadRequest({ home, requestId: pending.requestId });
    assert.equal(result.status, 'resolved');
    assert.equal(result.text, stored.text);
    assert.equal(confirmations.length, 1);
    assert.equal(confirmations[0].decision, 'refine');
    assert.equal(confirmations[0].text, stored.text);
    const again = await handlers.waitForResponse({ requestId: pending.requestId, waitSeconds: 2 });
    assert.equal(again.text, stored.text);
    assert.equal(confirmations.length, 1);
  }
});

test('notify is one-way and does not create a wait contract', async (t) => {
  const home = await makeHome(t);
  let sent = 0;
  const handlers = makeHandlers({ home, onNotify: () => { sent += 1; } });
  const result = await handlers.notify({ title: 'Build', message: 'Done' });
  assert.deepEqual(result, {
    status: 'sent', publication: 'accepted', notificationDelivery: 'not_tested',
    humanApproval: 'not_tested', authorization: 'none'
  });
  assert.equal(sent, 1);
});

test('listPending exposes safe metadata only', async (t) => {
  const home = await makeHome(t);
  const handlers = makeHandlers({ home });
  const pending = await handlers.requestApproval({ title: 'Deploy?', message: 'Release ready' });
  const list = await handlers.listPending({ limit: 10 });
  assert.equal(list.status, 'ok');
  assert.equal(list.requests[0].requestId, pending.requestId);
  assert.equal('responseTopic' in list.requests[0], false);
});
test('false confirmation delivery preserves explicit allow and deny', async (t) => {
  for (const decision of ['allow', 'deny']) {
    const home = await makeHome(t);
    let confirmations = 0;
    const handlers = makeHandlers({
      home,
      pollResult: { decision },
      onConfirm: () => {
        confirmations += 1;
        return false;
      }
    });
    const pending = await handlers.requestApproval({ title: 'Deploy?', message: 'Ready' });
    const result = await handlers.waitForResponse({ requestId: pending.requestId, waitSeconds: 2 });
    assert.equal(result.status, 'resolved');
    assert.equal(result.decision, decision);
    assert.equal(result.confirmationStatus, 'failed');
    assert.equal(confirmations, 1);
    const stored = await loadRequest({ home, requestId: pending.requestId });
    assert.equal(stored.status, 'resolved');
    assert.equal(stored.decision, decision);
    const again = await handlers.waitForResponse({ requestId: pending.requestId, waitSeconds: 2 });
    assert.equal(again.decision, decision);
    assert.equal(confirmations, 1);
  }
});

test('failed phone confirmation cannot promote a reserved choice into approval', async (t) => {
  for (const decision of ['allow', 'deny']) {
    const home = await makeHome(t);
    let confirmations = 0;
    const handlers = makeHandlers({
      home,
      pollResult: { decision },
      onConfirm: () => {
        confirmations += 1;
        return false;
      }
    });
    const pending = await handlers.requestChoice({
      title: 'Choose mode',
      message: 'Choose explicitly',
      options: [
        { value: decision, label: `Choice ${decision}` },
        { value: 'ship', label: 'Ship' }
      ]
    });
    const result = await handlers.waitForResponse({ requestId: pending.requestId, waitSeconds: 2 });
    assert.equal(result.status, 'resolved');
    assert.equal(result.decision, decision);
    assert.equal(result.confirmationStatus, 'failed');
    assert.equal(result.instruction, 'Human choice received. Apply only that explicit choice within the caller\'s existing authority.');
    assert.equal(confirmations, 1);
    const stored = await loadRequest({ home, requestId: pending.requestId });
    assert.equal(stored.kind, 'choice');
    assert.equal(stored.decision, decision);
  }
});

test('durable human answer survives confirmation transport failure', async (t) => {
  for (const decision of ['allow', 'deny']) {
    const home = await makeHome(t);
    let confirmations = 0;
    const handlers = makeHandlers({
      home,
      pollResult: { decision },
      onConfirm: () => {
        confirmations += 1;
        throw new Error('SYNTHETIC_CONFIRM_FAIL');
      }
    });
    const pending = await handlers.requestApproval({ title: 'Deploy?', message: 'Ready' });
    const result = await handlers.waitForResponse({ requestId: pending.requestId, waitSeconds: 2 });
    assert.equal(result.status, 'resolved');
    assert.equal(result.decision, decision);
    assert.equal(result.confirmationStatus, 'failed');
    assert.equal(confirmations, 1);
    const stored = await loadRequest({ home, requestId: pending.requestId });
    assert.equal(stored.status, 'resolved');
    assert.equal(stored.decision, decision);
    const again = await handlers.waitForResponse({ requestId: pending.requestId, waitSeconds: 2 });
    assert.equal(again.decision, decision);
    assert.equal(confirmations, 1);
  }
});
