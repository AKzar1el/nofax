import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildRefineShortcutUrl,
  createRemoteRequest,
  pollRemoteResponse,
  requestApproval,
  requestChoice,
  sendResponseConfirmation
} from '../src/ntfy.mjs';

const config = {
  server: 'https://ntfy.sh',
  topic: 'nofax_abcdefghijklmnopqrstuvwxyz123456',
  timeoutSeconds: 30,
  refineShortcutName: 'Nofax Refine'
};

test('refine shortcut URL carries a one-time callback payload', () => {
  const url = buildRefineShortcutUrl({
    shortcutName: 'Nofax Refine',
    server: 'https://ntfy.sh',
    responseTopic: 'nofax_r_abcdefghijklmnopqrstuvwxyz123456',
    requestId: 'nfx_abcdefghijklmnopqrstuvwx'
  });
  assert.match(url, /^shortcuts:\/\/run-shortcut\?/);
  const parsed = new URL(url);
  assert.equal(parsed.searchParams.get('name'), 'Nofax Refine');
  const payload = JSON.parse(parsed.searchParams.get('text'));
  assert.equal(payload.requestId, 'nfx_abcdefghijklmnopqrstuvwx');
  assert.equal(payload.callbackUrl, 'https://ntfy.sh/nofax_r_abcdefghijklmnopqrstuvwxyz123456');
});

test('createRemoteRequest can publish Allow Refine Deny actions', async () => {
  let payload;
  const fetchImpl = async (_url, init) => {
    payload = JSON.parse(init.body);
    return { ok: true, status: 200 };
  };
  const remote = await createRemoteRequest({
    config,
    title: 'Deploy?',
    message: 'Release ready',
    options: [
      { value: 'allow', label: 'Allow' },
      { value: 'deny', label: 'Deny' }
    ],
    includeRefine: true,
    fetchImpl
  });
  assert.equal(payload.actions.length, 3);
  assert.deepEqual(payload.actions.map((a) => a.label), ['Allow', 'Refine', 'Deny']);
  assert.equal(payload.actions[1].action, 'view');
  assert.deepEqual(remote.allowed, ['allow', 'refine', 'deny']);
});

test('createRemoteRequest prepares response handles before publishing the notification', async () => {
  const order = [];
  let prepared;
  const remote = await createRemoteRequest({
    config,
    title: 'Deploy?',
    message: 'Release ready',
    options: [
      { value: 'allow', label: 'Allow' },
      { value: 'deny', label: 'Deny' }
    ],
    beforePublish: async (value) => {
      order.push('prepared');
      prepared = value;
    },
    fetchImpl: async () => {
      order.push('published');
      return { ok: true, status: 200 };
    }
  });
  assert.deepEqual(order, ['prepared', 'published']);
  assert.deepEqual(prepared, remote);
  assert.equal(prepared.requestId.startsWith('nfx_'), true);
  assert.equal(prepared.responseTopic.startsWith('nofax_r_'), true);
});

test('createRemoteRequest pins the transport across asynchronous persistence', async () => {
  const mutable = { ...config };
  let published;
  const remote = await createRemoteRequest({
    config: mutable,
    title: 'Deploy?',
    message: 'Release ready',
    options: ['allow'],
    beforePublish: async () => {
      mutable.server = 'https://other.example';
      mutable.topic = 'nofax_1234567890abcdefghijklmnopqrstuvwxyz';
    },
    fetchImpl: async (url, init) => {
      published = { url, payload: JSON.parse(init.body) };
      return { ok: true, status: 200 };
    }
  });
  assert.equal(published.url, `${config.server}/`);
  assert.equal(published.payload.topic, config.topic);
  assert.equal(published.payload.actions[0].url, `${config.server}/${remote.responseTopic}`);
});

test('createRemoteRequest gives persistence a read-only snapshot of the published authority', async () => {
  let prepared;
  let published;
  const remote = await createRemoteRequest({
    config,
    title: 'Deploy?',
    message: 'Release ready',
    options: ['allow', 'deny'],
    beforePublish: async (value) => {
      prepared = value;
      await Promise.resolve();
      assert.equal(Reflect.set(value, 'requestId', 'different-request'), false);
      assert.equal(Reflect.set(value, 'responseTopic', 'different-topic'), false);
      assert.equal(Reflect.set(value, 'allowed', ['refine']), false);
      assert.equal(Reflect.set(value.allowed, 0, 'refine'), false);
      assert.throws(() => value.allowed.push('refine'), TypeError);
    },
    fetchImpl: async (_url, init) => {
      published = JSON.parse(init.body);
      return { ok: true, status: 200 };
    }
  });
  assert.deepEqual(remote, prepared);
  assert.deepEqual(remote.allowed, ['allow', 'deny']);
  for (const [index, action] of published.actions.entries()) {
    assert.equal(action.url, `${config.server}/${remote.responseTopic}`);
    assert.deepEqual(JSON.parse(action.body), {
      v: 1, requestId: remote.requestId, decision: remote.allowed[index]
    });
  }
  // The returned handle remains independently mutable for direct callers.
  remote.allowed.push('refine');
  assert.deepEqual(prepared.allowed, ['allow', 'deny']);
});

test('createRemoteRequest fails before publication when persistence attempts to rewrite authority', async () => {
  let publications = 0;
  await assert.rejects(() => createRemoteRequest({
    config,
    title: 'Deploy?',
    message: 'Release ready',
    options: ['allow', 'deny'],
    beforePublish: async (value) => { value.allowed[0] = 'refine'; },
    fetchImpl: async () => { publications += 1; return { ok: true, status: 200 }; }
  }), TypeError);
  assert.equal(publications, 0);
});

test('standalone approval keeps polling and confirmation on the original transport', async () => {
  const mutable = { ...config };
  const calls = [];
  let requestId;
  const result = await requestApproval({
    config: mutable,
    title: 'Deploy?',
    message: 'Release ready',
    timeoutMs: 1000,
    fetchImpl: async (url, init) => {
      const payload = init.body ? JSON.parse(init.body) : null;
      calls.push({ url, payload });
      if (calls.length === 1) {
        requestId = JSON.parse(payload.actions[0].body).requestId;
        mutable.server = 'https://other.example';
        mutable.topic = 'nofax_1234567890abcdefghijklmnopqrstuvwxyz';
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ event: 'message', message: JSON.stringify({ v: 1, requestId, decision: 'allow' }) })
      };
    }
  });
  assert.equal(result.decision, 'allow');
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.map(({ url }) => new URL(url).origin), Array(3).fill(config.server));
  assert.equal(calls[2].payload.topic, config.topic);
});

test('initial notification POST has a deadline even when fetch ignores abort', async () => {
  let persisted;
  let publishSignal;
  await assert.rejects(() => createRemoteRequest({
    config,
    title: 'Deploy?',
    message: 'Release ready',
    options: [{ value: 'allow', label: 'Allow' }],
    publishTimeoutMs: 20,
    beforePublish: async (remote) => { persisted = { ...remote, status: 'pending' }; },
    fetchImpl: async (_url, init) => {
      publishSignal = init.signal;
      return new Promise(() => {});
    }
  }), (error) => error?.message === 'NOFAX_NTFY_PUBLISH_TIMEOUT' && error.deliveryState === 'ambiguous');
  assert.equal(persisted.status, 'pending');
  assert.ok(persisted.requestId.startsWith('nfx_'));
  assert.equal(publishSignal.aborted, true);
});

test('initial notification deadline aborts an abort-aware fetch without granting approval', async () => {
  let aborted = false;
  await assert.rejects(() => createRemoteRequest({
    config,
    title: 'Deploy?',
    message: 'Release ready',
    options: [{ value: 'allow', label: 'Allow' }],
    publishTimeoutMs: 20,
    fetchImpl: async (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        aborted = true;
        reject(init.signal.reason);
      }, { once: true });
    })
  }), (error) => error?.deliveryState === 'ambiguous' && /NOFAX_NTFY_PUBLISH_(TIMEOUT|NETWORK)/.test(error.message));
  assert.equal(aborted, true);
});

test('pollRemoteResponse returns structured refinement text', async () => {
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    text: async () => `${JSON.stringify({ event: 'message', message: JSON.stringify({ v: 1, requestId: 'nfx_abcdefghijklmnopqrstuvwx', decision: 'refine', text: 'shorter please' }) })}\n`
  });
  const result = await pollRemoteResponse({
    config,
    responseTopic: 'nofax_r_abcdefghijklmnopqrstuvwxyz123456',
    requestId: 'nfx_abcdefghijklmnopqrstuvwx',
    allowed: ['refine'],
    fetchImpl
  });
  assert.deepEqual(result, { decision: 'refine', text: 'shorter please' });
});

test('pollRemoteResponse replays the full cached response topic for durable recovery', async () => {
  let requestedUrl;
  const fetchImpl = async (url) => {
    requestedUrl = url;
    return {
      ok: true,
      status: 200,
      text: async () => ''
    };
  };
  await pollRemoteResponse({
    config,
    responseTopic: 'nofax_r_abcdefghijklmnopqrstuvwxyz123456',
    requestId: 'nfx_abcdefghijklmnopqrstuvwx',
    allowed: ['allow', 'deny'],
    fetchImpl
  });
  const parsed = new URL(requestedUrl);
  assert.equal(parsed.searchParams.get('poll'), '1');
  assert.equal(parsed.searchParams.get('since'), 'all');
});

test('requestApproval bounds a hung response poll by its approval timeout', async () => {
  let published = false;
  let pollSignal;
  const fetchImpl = async (_url, init = {}) => {
    if (init.method === 'POST') {
      published = true;
      return { ok: true, status: 200 };
    }
    pollSignal = init.signal;
    assert.ok(pollSignal instanceof AbortSignal);
    return new Promise((_resolve, reject) => {
      if (pollSignal.aborted) {
        reject(pollSignal.reason);
        return;
      }
      pollSignal.addEventListener('abort', () => reject(pollSignal.reason), { once: true });
    });
  };

  const result = await requestApproval({
    config,
    title: 'Test',
    message: 'Approve?',
    fetchImpl,
    timeoutMs: 50,
    pollIntervalMs: 1
  });

  assert.equal(published, true);
  assert.ok(pollSignal instanceof AbortSignal);
  assert.equal(result.decision, 'timeout');
});

test('requestApproval keeps the poll deadline active while reading the response body', async () => {
  let pollSignal;
  const fetchImpl = async (_url, init = {}) => {
    if (init.method === 'POST') return { ok: true, status: 200 };
    pollSignal = init.signal;
    assert.ok(pollSignal instanceof AbortSignal);
    return {
      ok: true,
      status: 200,
      text: async () => new Promise((_resolve, reject) => {
        const guard = setTimeout(() => reject(new Error('NOFAX_TEST_BODY_NOT_ABORTED')), 200);
        pollSignal.addEventListener('abort', () => {
          clearTimeout(guard);
          reject(pollSignal.reason);
        }, { once: true });
      })
    };
  };

  const result = await requestApproval({
    config,
    title: 'Test',
    message: 'Approve?',
    fetchImpl,
    timeoutMs: 50,
    pollIntervalMs: 1
  });

  assert.ok(pollSignal instanceof AbortSignal);
  assert.equal(result.decision, 'timeout');
});
test('requestApproval sends best-effort phone confirmation after Allow', async () => {
  const published = [];
  let polls = 0;
  const fetchImpl = async (_url, init = {}) => {
    if (init.method === 'POST') {
      published.push(JSON.parse(init.body));
      if (published.length === 2) return { ok: false, status: 500 };
      return { ok: true, status: 200 };
    }
    polls += 1;
    const requestId = JSON.parse(published[0].actions[0].body).requestId;
    return {
      ok: true,
      status: 200,
      text: async () => `${JSON.stringify({ event: 'message', message: JSON.stringify({ v: 1, requestId, decision: 'allow' }) })}\n`
    };
  };
  const result = await requestApproval({
    config,
    title: 'Test',
    message: 'Approve?',
    fetchImpl,
    timeoutMs: 1000,
    pollIntervalMs: 1,
    sleepImpl: async () => {},
    nowImpl: (() => { let n = 0; return () => (n += 10); })()
  });
  assert.equal(result.decision, 'allow');
  assert.equal(result.confirmationStatus, 'failed', 'a failed phone receipt must be visible to standalone callers');
  assert.equal(published.length, 2);
  assert.match(published[1].title, /Approved/);
  assert.equal(polls, 1);
});

test('standalone Deny and reserved-word choice keep their decisions when phone receipts fail', async () => {
  for (const { kind, decision } of [
    { kind: 'approval', decision: 'deny' },
    { kind: 'choice', decision: 'allow' }
  ]) {
    let requestId;
    const published = [];
    const fetchImpl = async (_url, init = {}) => {
      if (init.method === 'POST') {
        const payload = JSON.parse(init.body);
        published.push(payload);
        if (published.length === 1) {
          requestId = JSON.parse(payload.actions[0].body).requestId;
          return { ok: true, status: 200 };
        }
        return { ok: false, status: 503 };
      }
      return {
        ok: true,
        status: 200,
        text: async () => `${JSON.stringify({ event: 'message', message: JSON.stringify({ v: 1, requestId, decision }) })}\n`
      };
    };
    const input = { config, title: 'Test', message: 'Decide', fetchImpl, timeoutMs: 1000 };
    const result = kind === 'approval'
      ? await requestApproval(input)
      : await requestChoice({ ...input, options: ['allow', 'ship'] });
    assert.equal(result.decision, decision);
    assert.equal(result.confirmationStatus, 'failed');
    assert.equal(published.length, 2);
    assert.match(published[1].title, kind === 'choice' ? /^Choice received/ : /^Denied/);
    if (kind === 'choice') assert.doesNotMatch(published[1].title, /Approved/);
  }
});

test('standalone successful receipt does not report confirmation failure', async () => {
  let requestId;
  const fetchImpl = async (_url, init = {}) => {
    if (init.method === 'POST') {
      const payload = JSON.parse(init.body);
      if (payload.actions) requestId = JSON.parse(payload.actions[0].body).requestId;
      return { ok: true, status: 200 };
    }
    return {
      ok: true,
      status: 200,
      text: async () => `${JSON.stringify({ event: 'message', message: JSON.stringify({ v: 1, requestId, decision: 'allow' }) })}\n`
    };
  };
  const result = await requestApproval({ config, title: 'Test', message: 'Approve?', fetchImpl, timeoutMs: 1000 });
  assert.equal(result.decision, 'allow');
  assert.equal('confirmationStatus' in result, false);
});

test('sendResponseConfirmation bounds a stalled best-effort confirmation', async () => {
  const outcome = await Promise.race([
    sendResponseConfirmation({
      config,
      response: { decision: 'allow' },
      kind: 'approval',
      title: 'Approval',
      timeoutMs: 5,
      fetchImpl: async () => new Promise(() => {})
    }),
    new Promise((resolve) => setTimeout(() => resolve('hung'), 100))
  ]);
  assert.equal(outcome, false);
});

test('sendResponseConfirmation rejects unsafe timer delays before sending a receipt', async () => {
  let publishes = 0;
  const fetchImpl = async () => {
    publishes += 1;
    return { ok: true, status: 200 };
  };
  for (const timeoutMs of [0, -1, 0.5, Number.NaN, 2_147_483_648]) {
    await assert.rejects(
      sendResponseConfirmation({ config, response: { decision: 'allow' }, kind: 'approval', timeoutMs, fetchImpl }),
      /NOFAX_CONFIRMATION_TIMEOUT_INVALID/
    );
  }
  assert.equal(publishes, 0);
});

test('sendResponseConfirmation aborts the stalled confirmation transport at its bound', async () => {
  let aborted = false;
  const outcome = await sendResponseConfirmation({
    config,
    response: { decision: 'allow' },
    kind: 'approval',
    title: 'Approval',
    timeoutMs: 5,
    fetchImpl: async (_url, init = {}) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        aborted = true;
        reject(new Error('aborted'));
      }, { once: true });
    })
  });
  assert.equal(outcome, false);
  assert.equal(aborted, true);
});

test('sendResponseConfirmation rejects malformed or incompatible responses before transport', async () => {
  const invalid = [
    ['approval', { decision: 'pending' }],
    [undefined, null],
    ['approval', {}],
    ['approval', { decision: 'timeout' }],
    ['approval', { decision: 'allow ' }],
    ['approval', { decision: 'refine' }],
    ['approval', { decision: 'refine', text: '  ' }],
    ['approval', { decision: 'refine', text: '\ud800' }],
    ['refinement', { decision: 'allow' }],
    ['refinement', { decision: 'refine' }],
    ['unknown', { decision: 'allow' }],
    [null, { decision: 'allow' }],
    [undefined, { decision: 'arbitrary-choice' }],
    ['choice', { decision: '' }],
    ['choice', { decision: 1 }],
    ['choice', { decision: 'x'.repeat(81) }],
    ['choice', { decision: '\ud800' }]
  ];
  let publishes = 0;
  const fetchImpl = async () => { publishes++; return { ok: true, status: 200 }; };
  for (const [kind, response] of invalid) {
    await assert.rejects(sendResponseConfirmation({
      config: { ...config, server: 'https://example.invalid' }, kind, response, fetchImpl
    }), /NOFAX_CONFIRMATION_RESPONSE_INVALID/, JSON.stringify([kind, response]));
  }
  assert.equal(publishes, 0);
});

test('sendResponseConfirmation preserves legacy approval and explicit terminal choice captions', async () => {
  const valid = [
    [undefined, { decision: 'allow' }, 'Approved'],
    [undefined, { decision: 'deny' }, 'Denied'],
    [undefined, { decision: 'refine', text: 'Change this' }, 'Refinement received'],
    ['approval', { decision: 'allow' }, 'Approved'],
    ['approval', { decision: 'deny' }, 'Denied'],
    ['approval', { decision: 'refine', text: 'Change this' }, 'Refinement received'],
    ['refinement', { decision: 'refine', text: 'Change this' }, 'Refinement received'],
    ...['allow', 'deny', 'refine', 'pending', 'timeout', 'x'.repeat(80), '\u{1f600}'].map(
      decision => ['choice', { decision }, 'Choice received'])
  ];
  const payloads = [];
  const fetchImpl = async (_url, init) => {
    payloads.push(JSON.parse(init.body));
    return { ok: true, status: 200 };
  };
  for (const [kind, response, caption] of valid) {
    assert.equal(await sendResponseConfirmation({
      config: { ...config, server: 'https://example.invalid' }, kind, response, fetchImpl
    }), true);
    assert.equal(payloads.at(-1).title, `${caption} - Nofax`);
    assert.equal(payloads.at(-1).message, kind !== 'choice' && response.decision === 'refine'
      ? 'Your refinement was sent back to the agent.' : `Nofax recorded: ${response.decision}`);
  }
  assert.equal(payloads.length, valid.length);
});
