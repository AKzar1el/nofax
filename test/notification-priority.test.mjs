import test from 'node:test';
import assert from 'node:assert/strict';
import { runCli } from '../src/cli.mjs';
import { createMcpToolHandlers } from '../src/mcp-tools.mjs';
import { buildMcpServer } from '../src/mcp-server.mjs';
import { createRemoteRequest, requestApproval, sendNotification } from '../src/ntfy.mjs';

const config = {
  version: 1, server: 'https://ntfy.sh',
  topic: 'nofax_abcdefghijklmnopqrstuvwxyzABCDEF', timeoutSeconds: 300
};

function capture() {
  let text = '';
  return { write: (chunk) => { text += String(chunk); }, read: () => text };
}

function fixture() {
  const payloads = [];
  let configReads = 0;
  const stdout = capture();
  const stderr = capture();
  const deps = {
    stdout, stderr,
    loadConfigImpl: async () => { configReads += 1; return config; },
    sendNotificationImpl: (input) => sendNotification({
      ...input, authToken: 'synthetic_test_token',
      fetchImpl: async (_url, init) => {
        payloads.push(JSON.parse(init.body));
        return new Response('{"id":"synthetic"}', { status: 200 });
      }
    })
  };
  return { payloads, deps, stdout, stderr, configReads: () => configReads };
}

test('CLI forwards explicit one-way urgency to the ntfy payload and preserves the default', async () => {
  for (const [flags, expected] of [[[], 4], [['--priority', '1'], 1], [['--priority', '3'], 3], [['--priority', '5'], 5]]) {
    const f = fixture();
    assert.equal(await runCli(['notify', ...flags, 'Build update'], f.deps), 0);
    assert.equal(f.payloads.length, 1);
    assert.equal(f.payloads[0].priority, expected);
    assert.equal(f.payloads[0].actions, undefined);
    assert.equal(f.stdout.read(), 'Notification sent.\n');
    assert.equal(f.stderr.read(), '');
  }
});

test('one-way CLI JSON receipts distinguish acceptance from phone delivery and approval', async () => {
  for (const args of [['notify', '--json', '--priority', '5', 'Synthetic update'], ['test', '--json']]) {
    const f = fixture();
    assert.equal(await runCli(args, f.deps), 0);
    assert.deepEqual(JSON.parse(f.stdout.read()), {
      publication: 'accepted', notificationDelivery: 'not_tested',
      humanApproval: 'not_tested', authorization: 'none'
    });
    assert.equal(f.stderr.read(), '');
    assert.equal(f.payloads.length, 1);
    assert.equal(f.payloads[0].actions, undefined);
    assert.equal(f.configReads(), 1);
  }
});

test('one-way CLI JSON receipts classify provider rejection and uncertainty without retry or private prose', async () => {
  for (const args of [['notify', '--json', 'Synthetic update'], ['test', '--json']]) {
    for (const [status, publication, errorCode] of [
      [429, 'not_applied', 'NOFAX_NTFY_PUBLISH_429'],
      [503, 'uncertain', 'NOFAX_NTFY_PUBLISH_503'],
      [null, 'uncertain', 'NOFAX_NTFY_PUBLISH_NETWORK']
    ]) {
      const f = fixture();
      let attempts = 0;
      const code = await runCli(args, { ...f.deps,
        sendNotificationImpl: input => sendNotification({ ...input, authToken: undefined,
          fetchImpl: async () => {
            attempts++;
            if (status === null) throw new Error('SYNTHETIC_PRIVATE_MARKER');
            return new Response('SYNTHETIC_PRIVATE_MARKER', { status });
          }
        })
      });
      assert.equal(code, 1);
      assert.deepEqual(JSON.parse(f.stdout.read()), {
        publication, notificationDelivery: 'not_tested', humanApproval: 'not_tested',
        authorization: 'none', errorCode
      });
      assert.equal(attempts, 1);
      assert.equal(f.stderr.read(), '');
      assert.doesNotMatch(f.stdout.read(), /SYNTHETIC_PRIVATE_MARKER/);
    }
    const f = fixture();
    assert.equal(await runCli(args, { ...f.deps,
      sendNotificationImpl: async () => { throw new Error('SYNTHETIC_PRIVATE_MARKER'); }
    }), 1);
    assert.deepEqual(JSON.parse(f.stdout.read()), {
      publication: 'unverified', notificationDelivery: 'not_tested', humanApproval: 'not_tested',
      authorization: 'none', errorCode: 'NOFAX_NOTIFICATION_PUBLICATION_UNVERIFIED'
    });
    assert.equal(f.stderr.read(), '');
  }
});

test('local CLI and MCP receipts identify authenticated setup rejection before any publication', async () => {
  for (const [server, authToken, errorCode] of [
    ['https://ntfy.sh', '', 'NOFAX_NTFY_AUTH_TOKEN_INVALID'],
    ['https://ntfy.sh', 'SYNTHETIC PRIVATE MARKER', 'NOFAX_NTFY_AUTH_TOKEN_INVALID'],
    ['http://127.0.0.1:3456', 'synthetic_test_token', 'NOFAX_NTFY_AUTH_REQUIRES_HTTPS']
  ]) {
    const expected = {
      publication: 'not_applied', notificationDelivery: 'not_tested',
      humanApproval: 'not_tested', authorization: 'none', errorCode
    };
    let attempts = 0;
    const overrides = {
      loadConfigImpl: async () => ({ ...config, server }),
      sendNotificationImpl: input => sendNotification({ ...input, authToken,
        fetchImpl: async () => { attempts++; throw new Error('unexpected publication'); }
      })
    };
    for (const args of [['notify', '--json', 'Synthetic update'], ['test', '--json']]) {
      const f = fixture();
      assert.equal(await runCli(args, { ...f.deps, ...overrides }), 1);
      assert.deepEqual(JSON.parse(f.stdout.read()), expected);
      assert.equal(f.stderr.read(), '');
    }
    const mcp = buildMcpServer({ handlers: createMcpToolHandlers(overrides) });
    try {
      const tool = mcp._registeredTools.nofax_notify;
      const result = await tool.handler({ message: 'Synthetic update' });
      assert.equal(result.isError, true);
      assert.deepEqual(result.structuredContent, { status: 'failed', ...expected });
      assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
      assert.equal(tool.outputSchema.safeParse(result.structuredContent).success, true);
    } finally {
      await mcp.close();
    }
    assert.equal(attempts, 0);
  }
});

test('JSON receipt flags reject duplicates, unrelated commands and competing test modes before side effects', async () => {
  for (const args of [
    ['notify', '--json', '--json', 'Update'], ['test', '--json', '--json'],
    ['test', '--json', '--offline'], ['test', '--json', '--round-trip'],
    ['approve', '--json', 'Review'], ['notify', '--json', '--priority', '6', 'Update']
  ]) {
    const f = fixture();
    assert.equal(await runCli(args, f.deps), 1);
    assert.equal(f.configReads(), 0);
    assert.equal(f.payloads.length, 0);
    assert.equal(f.stdout.read(), '');
  }
});

test('CLI rejects invalid or duplicate notification priority before reading config or publishing', async () => {
  for (const flags of [
    ['--priority', '0'], ['--priority', '6'], ['--priority', '1.5'],
    ['--priority', 'NaN'], ['--priority', '02'], ['--priority', '2e0'],
    ['--priority', '2', '--priority', '3']
  ]) {
    const f = fixture();
    assert.equal(await runCli(['notify', ...flags, 'Build update'], f.deps), 1);
    assert.match(f.stderr.read(), /NOFAX_(NOTIFICATION_PRIORITY_INVALID|DUPLICATE_FLAG:--priority)/);
    assert.equal(f.configReads(), 0);
    assert.deepEqual(f.payloads, []);
  }
});

test('local MCP one-way notification priority is forwarded and never creates approval actions', async () => {
  const f = fixture();
  const handlers = createMcpToolHandlers(f.deps);
  for (const [input, expected] of [[{}, 4], [{ priority: 2 }, 2], [{ priority: 5 }, 5]]) {
    assert.deepEqual(await handlers.notify({ message: 'Build update', ...input }), {
      status: 'sent', publication: 'accepted', notificationDelivery: 'not_tested',
      humanApproval: 'not_tested', authorization: 'none'
    });
    assert.equal(f.payloads.at(-1).priority, expected);
    assert.equal(f.payloads.at(-1).actions, undefined);
  }
  const before = f.configReads();
  for (const priority of [0, 6, 1.5, '2', null, NaN, Infinity]) {
    await assert.rejects(() => handlers.notify({ message: 'Build update', priority }), /NOFAX_NOTIFICATION_PRIORITY_INVALID/);
  }
  assert.equal(f.configReads(), before);
  assert.equal(f.payloads.length, 3);
});

test('local MCP publication errors expose the CLI receipt semantics as MCP errors', async () => {
  for (const [status, publication, errorCode] of [
    [429, 'not_applied', 'NOFAX_NTFY_PUBLISH_429'],
    [503, 'uncertain', 'NOFAX_NTFY_PUBLISH_503'],
    [null, 'uncertain', 'NOFAX_NTFY_PUBLISH_NETWORK'],
    ['unknown', 'unverified', 'NOFAX_NOTIFICATION_PUBLICATION_UNVERIFIED']
  ]) {
    const f = fixture();
    let attempts = 0;
    const handlers = createMcpToolHandlers({ ...f.deps,
      sendNotificationImpl: input => {
        attempts++;
        if (status === 'unknown') throw new Error('SYNTHETIC_PRIVATE_MARKER');
        return sendNotification({ ...input, authToken: undefined, fetchImpl: async () => {
          if (status === null) throw new Error('SYNTHETIC_PRIVATE_MARKER');
          return new Response('SYNTHETIC_PRIVATE_MARKER', { status });
        } });
      }
    });
    const server = buildMcpServer({ handlers });
    try {
      const tool = server._registeredTools.nofax_notify;
      const response = await tool.handler({ message: 'Synthetic update' });
      assert.equal(response.isError, true);
      assert.deepEqual(response.structuredContent, {
        status: 'failed', publication, notificationDelivery: 'not_tested',
        humanApproval: 'not_tested', authorization: 'none', errorCode
      });
      assert.deepEqual(JSON.parse(response.content[0].text), response.structuredContent);
      assert.doesNotMatch(JSON.stringify(response), /SYNTHETIC_PRIVATE_MARKER/);
      assert.equal(tool.outputSchema.safeParse(response.structuredContent).success, true);
      assert.equal(attempts, 1);
    } finally {
      await server.close();
    }
  }
});

test('local MCP advertises an optional bounded integer priority on notification and request tools', async () => {
  const server = buildMcpServer();
  try {
    const schema = server._registeredTools.nofax_notify.inputSchema;
    for (const priority of [undefined, 1, 2, 3, 4, 5]) {
      assert.equal(schema.safeParse({ message: 'Build update', priority }).success, true);
    }
    for (const priority of [0, 6, 2.5, '2', null]) {
      assert.equal(schema.safeParse({ message: 'Build update', priority }).success, false);
    }
    for (const name of ['nofax_request_approval', 'nofax_request_choice', 'nofax_request_refinement']) {
      const requestSchema = server._registeredTools[name].inputSchema;
      const input = { message: 'Review', ...(name === 'nofax_request_choice' ? { options: ['A'] } : {}) };
      for (const priority of [undefined, 1, 4, 5]) {
        assert.equal(requestSchema.safeParse({ ...input, priority }).success, true);
        assert.equal(requestSchema.parse({ ...input, priority }).priority, priority);
      }
      for (const priority of [0, 6, 2.5, '2', null]) {
        assert.equal(requestSchema.safeParse({ ...input, priority }).success, false);
      }
    }
  } finally {
    await server.close();
  }
});

test('interactive CLI urgency is bounded before config or request creation', async () => {
  for (const [command, options] of [
    [['approve'], []], [['choice'], ['--option', 'A']], [['refine'], []],
    [['request-start', 'approval'], []], [['request-start', 'choice'], ['--option', 'A']],
    [['request-start', 'refinement'], []]
  ]) {
    const f = fixture();
    let seen;
    const blocking = async input => { seen = input; return { decision: 'timeout' }; };
    const deps = { ...f.deps, requestApprovalImpl: blocking, requestChoiceImpl: blocking,
      requestRefinementImpl: blocking, requestStartImpl: async (_kind, input) => {
        seen = input;
        return { status: 'pending', requestId: 'nfx_abcdefghijklmnopqrstuv01', mustWait: true };
      } };
    assert.equal(await runCli([...command, ...options, '--priority', '5', 'Review'], deps), 3);
    assert.equal(seen.priority, 5);
    assert.equal(await runCli([...command, ...options, 'Review'], deps), 3);
    assert.equal(Object.hasOwn(seen, 'priority'), false);
    const reads = f.configReads();
    for (const flags of [['--priority', '0'], ['--priority', '2.5'], ['--priority', '05'], ['--priority', '6'], ['--priority', '2', '--priority', '3']]) {
      seen = undefined;
      assert.equal(await runCli([...command, ...options, ...flags, 'Review'], deps), 1);
      assert.equal(seen, undefined);
      assert.equal(f.configReads(), reads);
    }
  }
});

test('durable MCP requests forward urgency without changing allowed decisions or pending state', async () => {
  const f = fixture();
  const saved = [];
  const handlers = createMcpToolHandlers({ ...f.deps,
    savePendingRequestImpl: async ({ request }) => { saved.push(request); },
    createRemoteRequestImpl: input => createRemoteRequest({ ...input, authToken: undefined,
      fetchImpl: async (_url, init) => { f.payloads.push(JSON.parse(init.body)); return new Response('{}'); }
    })
  });
  for (const [method, extra, allowed] of [
    ['requestApproval', { allowRefine: true }, ['allow', 'refine', 'deny']],
    ['requestChoice', { options: ['allow', 'skip'] }, ['allow', 'skip']],
    ['requestRefinement', {}, ['refine']]
  ]) {
    for (const [priority, expected] of [[undefined, 4], [1, 1], [5, 5]]) {
      const result = await handlers[method]({ message: 'Review', ...extra, priority });
      assert.equal(result.status, 'pending');
      assert.equal(result.mustWait, true);
      assert.equal(f.payloads.at(-1).priority, expected);
      assert.equal(f.payloads.at(-1).actions.length, allowed.length);
      assert.deepEqual(saved.at(-1).allowed, allowed);
      assert.equal(saved.at(-1).status, 'pending');
    }
    const reads = f.configReads();
    const count = saved.length;
    for (const priority of [0, 6, 1.5, '2', null, NaN]) {
      await assert.rejects(() => handlers[method]({ message: 'Review', ...extra, priority }), /NOFAX_NOTIFICATION_PRIORITY_INVALID/);
    }
    assert.equal(f.configReads(), reads);
    assert.equal(saved.length, count);
    assert.equal(f.payloads.length, count);
  }
});

test('interactive transport validates urgency before persistence and preserves low-priority receipts', async () => {
  let persisted = 0;
  let posts = 0;
  for (const priority of [0, 6, 2.5, '2', null, NaN]) {
    await assert.rejects(() => createRemoteRequest({
      config, title: 'Review', message: 'Review', options: ['allow'], priority,
      beforePublish: async () => { persisted += 1; },
      fetchImpl: async () => { posts += 1; return new Response('{}'); }
    }), /NOFAX_NOTIFICATION_PRIORITY_INVALID/);
  }
  assert.equal(persisted, 0);
  assert.equal(posts, 0);
  const payloads = [];
  let requestId;
  const result = await requestApproval({ config, title: 'Review', message: 'Review', priority: 5,
    fetchImpl: async (_url, init) => {
      if (init.method === 'POST') {
        const payload = JSON.parse(init.body);
        payloads.push(payload);
        if (payload.actions) requestId = JSON.parse(payload.actions[0].body).requestId;
        return new Response('{}');
      }
      return new Response(JSON.stringify({ event: 'message', message: JSON.stringify({ v: 1, requestId, decision: 'deny' }) }) + '\n');
    }
  });
  assert.equal(result.decision, 'deny');
  assert.deepEqual(payloads.map(payload => payload.priority), [5, 2]);
});

test('direct transport rejects invalid priority before contacting ntfy', async () => {
  let calls = 0;
  for (const priority of [0, 6, 2.5, '2', null, NaN, Infinity]) {
    await assert.rejects(() => sendNotification({
      config, title: 'Build', message: 'Update', priority, authToken: 'synthetic_test_token',
      fetchImpl: async () => { calls += 1; return new Response('{}'); }
    }), /NOFAX_NOTIFICATION_PRIORITY_INVALID/);
  }
  assert.equal(calls, 0);
});
