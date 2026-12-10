import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRemoteRequest, normalizeOptions, pollRemoteResponse, requestApproval, requestChoice, sendNotification, sendResponseConfirmation, waitRemoteResponse } from '../src/ntfy.mjs';

const config = { version: 1, server: 'https://ntfy.sh', topic: 'nofax_abcdefghijklmnopqrstuvwxyzABCDEF', timeoutSeconds: 300 };

function jsonResponse(body, status = 200) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

test('sendNotification publishes bounded JSON to the configured phone topic', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    return jsonResponse({ id: 'abc' });
  };
  await sendNotification({ config, title: 'Build done', message: 'All tests pass', fetchImpl });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://ntfy.sh/');
  const payload = JSON.parse(calls[0].init.body);
  assert.equal(payload.topic, config.topic);
  assert.equal(payload.title, 'Build done');
  assert.equal(payload.message, 'All tests pass');
  assert.equal(payload.actions, undefined);
  assert.equal(calls[0].init.redirect, 'error');
  assert.equal(calls[0].init.headers.authorization, undefined);
});

test('direct ntfy notifications reject malformed Unicode before contacting the provider', async () => {
  for (const invalid of ['\ud800', '\udc00']) {
    for (const field of ['title', 'message']) {
      let fetchCalls = 0;
      await assert.rejects(() => sendNotification({
        config,
        title: 'Build done',
        message: 'All tests pass',
        [field]: `Human ${invalid} decision`,
        fetchImpl: async () => { fetchCalls += 1; return jsonResponse({ id: 'unexpected' }); }
      }), new RegExp(`NOFAX_${field.toUpperCase()}_INVALID_UTF8`));
      assert.equal(fetchCalls, 0, 'malformed text must not be delivered to ntfy');
    }
  }
});

test('local ntfy notifications visibly escape terminal and bidi controls', async () => {
  let payload;
  const fetchImpl = async (_url, init) => {
    payload = JSON.parse(init.body);
    return jsonResponse({ id: 'synthetic' });
  };
  await sendNotification({
    config,
    title: 'Build\u001b[2J\u202E failed',
    message: 'Status: pending\rApproved\u0000\u2066\nNext step',
    fetchImpl
  });
  assert.match(payload.title, /\\u001b/);
  assert.match(payload.title, /\\u202e/);
  assert.match(payload.message, /\\u000d/);
  assert.match(payload.message, /\\u0000/);
  assert.match(payload.message, /\\u2066/);
  assert.ok(payload.message.includes('\nNext step'));
  assert.doesNotMatch(payload.title, /[\x00-\x1f\u202a-\u202e\u2066-\u2069]/u);
  assert.doesNotMatch(payload.message, /[\x00-\x08\x0b-\x1f\u202a-\u202e\u2066-\u2069]/u);
});

test('ntfy approval titles cannot forge extra lines while message paragraphs remain readable', async () => {
  let payload;
  await sendNotification({
    config,
    title: 'Approval pending\nApproved',
    message: 'Line one\nLine two',
    fetchImpl: async (_url, init) => {
      payload = JSON.parse(init.body);
      return jsonResponse({ id: 'synthetic' });
    }
  });
  assert.equal(payload.title, 'Approval pending\\u000aApproved');
  assert.equal(payload.message, 'Line one\nLine two');
});

test('notification truncation does not display partial Unicode control escapes', async () => {
  for (const fixture of [
    { field: 'title', prefix: 'A'.repeat(104), control: '\u202e' },
    { field: 'title', prefix: 'A'.repeat(102), control: '\u{e0001}' },
    { field: 'message', prefix: '\u754c'.repeat(1360), control: '\u202e' }
  ]) {
    let payload;
    await sendNotification({
      config,
      title: 'Synthetic notification',
      message: 'Synthetic message',
      [fixture.field]: fixture.prefix + fixture.control + 'tail'.repeat(12),
      fetchImpl: async (_url, init) => {
        payload = JSON.parse(init.body);
        return jsonResponse({ id: 'synthetic' });
      }
    });
    assert.equal(payload[fixture.field], fixture.prefix + '\u2026[truncated]');
  }
});

test('notification truncation preserves a complete control escape that fits', async () => {
  let payload;
  const prefix = 'A'.repeat(100);
  await sendNotification({
    config,
    title: prefix + '\u202e' + 'tail'.repeat(12),
    message: 'Synthetic message',
    fetchImpl: async (_url, init) => {
      payload = JSON.parse(init.body);
      return jsonResponse({ id: 'synthetic' });
    }
  });
  assert.equal(payload.title, prefix + '\\u202e\u2026[truncated]');
});

test('local ntfy notifications visibly escape Unicode line and paragraph separators', async () => {
  let payload;
  const fetchImpl = async (_url, init) => {
    payload = JSON.parse(init.body);
    return jsonResponse({ id: 'synthetic' });
  };
  await sendNotification({
    config,
    title: 'Pending\u2028Approved',
    message: 'Decision: pending\u2029Approved',
    fetchImpl
  });
  assert.ok(payload.title.includes('\\u2028'));
  assert.ok(payload.message.includes('\\u2029'));
  assert.doesNotMatch(payload.title, /\u2028/u);
  assert.doesNotMatch(payload.message, /\u2029/u);
});

test('local ntfy visibly escapes hidden format marks in messages and choice labels', async () => {
  let payload;
  const fetchImpl = async (_url, init) => {
    payload = JSON.parse(init.body);
    return jsonResponse({ id: 'synthetic' });
  };
  await createRemoteRequest({
    config,
    title: 'Allow\u200e',
    message: 'Pending\u061c\u200b\u200f\u2060\ufeff\nDeveloper 👩\u200d💻',
    options: [{ value: 'allow', label: 'Allow\u200f' }, { value: 'deny', label: 'Deny' }],
    fetchImpl
  });
  assert.ok(payload.title.includes('\\u200e'));
  for (const codePoint of ['061c', '200b', '200f', '2060', 'feff']) {
    assert.ok(payload.message.includes(`\\u${codePoint}`));
  }
  assert.equal(payload.actions[0].label, 'Allow\\u200f');
  assert.ok(payload.message.includes('\nDeveloper 👩\u200d💻'));
});

test('local ntfy exposes blank filler glyphs in titles, messages and approval labels', async () => {
  let payload;
  await createRemoteRequest({
    config,
    title: 'Al\u3164low',
    message: 'De\u2800ny \u115f\u1160\uffa0',
    options: [{ value: 'allow', label: 'Al\u3164low' }, { value: 'deny', label: 'Deny' }],
    fetchImpl: async (_url, init) => {
      payload = JSON.parse(init.body);
      return jsonResponse({ id: 'synthetic' });
    }
  });
  assert.equal(payload.title, 'Al\\u3164low');
  assert.equal(payload.message, 'De\\u2800ny \\u115f\\u1160\\uffa0');
  assert.equal(payload.actions[0].label, 'Al\\u3164low');
});

test('local ntfy keeps emoji joiners intact beside escaped blank fillers', async () => {
  let payload;
  await createRemoteRequest({
    config,
    title: 'Approve 👩\u200d💻\u3164',
    message: 'Review👩\u200d💻\u2800now',
    options: [{ value: 'allow', label: 'Approve 👩\u200d💻\u3164' }, { value: 'deny', label: 'Deny' }],
    fetchImpl: async (_url, init) => {
      payload = JSON.parse(init.body);
      return jsonResponse({ id: 'synthetic' });
    }
  });
  assert.equal(payload.title, 'Approve 👩\u200d💻\\u3164');
  assert.equal(payload.message, 'Review👩\u200d💻\\u2800now');
  assert.equal(payload.actions[0].label, 'Approve 👩\u200d💻\\u3164');
});

test('local ntfy action labels expose zero-width joiners while preserving message emoji', async () => {
  let payload;
  await createRemoteRequest({
    config,
    title: 'Approval',
    message: 'Developer 👩\u200d💻',
    options: [
      { value: 'allow', label: 'Al\u200clow' },
      { value: 'deny', label: 'De\u200dny' }
    ],
    fetchImpl: async (_url, init) => {
      payload = JSON.parse(init.body);
      return jsonResponse({ id: 'synthetic' });
    }
  });
  assert.equal(payload.actions[0].label, 'Al\\u200clow');
  assert.equal(payload.actions[1].label, 'De\\u200dny');
  assert.equal(payload.message, 'Developer 👩\u200d💻');
});

test('local ntfy exposes word-hidden joiners in titles and messages but keeps emoji joins', async () => {
  let payload;
  await sendNotification({
    config,
    title: 'Al\u200dlow',
    message: 'De\u200cny 👩🏽\u200d💻',
    fetchImpl: async (_url, init) => {
      payload = JSON.parse(init.body);
      return jsonResponse({ id: 'synthetic' });
    }
  });
  assert.equal(payload.title, 'Al\\u200dlow');
  assert.equal(payload.message, 'De\\u200cny 👩🏽\u200d💻');
});

test('local ntfy shows invisible Unicode operators and grapheme joiners as escapes', async () => {
  let payload;
  await createRemoteRequest({
    config,
    title: 'Pending\u2061approved',
    message: 'Review\u034fstatus\u2063now',
    options: [{ value: 'allow', label: 'Allow\u2064' }, { value: 'deny', label: 'Deny' }],
    fetchImpl: async (_url, init) => {
      payload = JSON.parse(init.body);
      return jsonResponse({ id: 'synthetic' });
    }
  });
  assert.equal(payload.title, 'Pending\\u2061approved');
  assert.equal(payload.message, 'Review\\u034fstatus\\u2063now');
  assert.equal(payload.actions[0].label, 'Allow\\u2064');
});

test('phone approval text exposes isolate-format and interlinear controls without changing decisions', async () => {
  const hiddenControls = [0x206a, 0x206b, 0x206c, 0x206d, 0x206e, 0x206f, 0xfff9, 0xfffa, 0xfffb];
  for (const point of hiddenControls) {
    const character = String.fromCharCode(point);
    const escape = `\\u${point.toString(16)}`;
    let payload;
    await createRemoteRequest({
      config,
      title: `A${character}pproval`,
      message: `D${character}eny`,
      options: [{ value: 'allow', label: `Al${character}low` }, { value: 'deny', label: 'Deny' }],
      fetchImpl: async (_url, init) => {
        payload = JSON.parse(init.body);
        return jsonResponse({ id: 'synthetic' });
      }
    });
    assert.equal(payload.title, `A${escape}pproval`);
    assert.equal(payload.message, `D${escape}eny`);
    assert.equal(payload.actions[0].label, `Al${escape}low`);
    assert.equal(JSON.parse(payload.actions[0].body).decision, 'allow');
    assert.equal(payload.actions[1].label, 'Deny');
  }
});

test('local ntfy exposes soft hyphen and Mongolian vowel separator in phone choices', async () => {
  let payload;
  await createRemoteRequest({
    config,
    title: 'Approval\u00adneeded',
    message: 'Review\u180enow',
    options: [
      { value: 'first', label: 'Al\u00adlow' },
      { value: 'second', label: 'Deny' }
    ],
    fetchImpl: async (_url, init) => {
      payload = JSON.parse(init.body);
      return jsonResponse({ id: 'synthetic' });
    }
  });
  assert.equal(payload.title, 'Approval\\u00adneeded');
  assert.equal(payload.message, 'Review\\u180enow');
  assert.equal(payload.actions[0].label, 'Al\\u00adlow');
  assert.equal(JSON.parse(payload.actions[0].body).decision, 'first');
});

test('local ntfy exposes variation selectors hidden in words but keeps emoji variants', async () => {
  let payload;
  await createRemoteRequest({
    config,
    title: 'Al\ufe0elow',
    message: 'De\ufe0fny ❤️ 1\ufe0f\u20e3',
    options: [
      { value: 'allow', label: 'Allow' },
      { value: 'deny', label: 'Allo\ufe0fw' }
    ],
    fetchImpl: async (_url, init) => {
      payload = JSON.parse(init.body);
      return jsonResponse({ id: 'synthetic' });
    }
  });
  assert.equal(payload.title, 'Al\\ufe0elow');
  assert.equal(payload.message, 'De\\ufe0fny ❤️ 1\ufe0f\u20e3');
  assert.equal(payload.actions[0].label, 'Allow');
  assert.equal(payload.actions[1].label, 'Allo\\ufe0fw');
});

test('phone notices and choices expose non-emoji BMP variation selectors in words', async () => {
  for (let point = 0xfe00; point <= 0xfe0d; point += 1) {
    const selector = String.fromCharCode(point);
    const escaped = `\\u${point.toString(16)}`;
    const label = `De${selector}ny`;
    const hanVariant = `\u3402${selector}`;
    let payload;
    const remote = await createRemoteRequest({
      config,
      title: label,
      message: `${label} ${hanVariant}`,
      options: ['Deny', label, hanVariant],
      fetchImpl: async (_url, init) => {
        payload = JSON.parse(init.body);
        return jsonResponse({ id: 'synthetic' });
      }
    });
    assert.equal(payload.title, `De${escaped}ny`);
    assert.equal(payload.message, `De${escaped}ny ${hanVariant}`);
    assert.deepEqual(payload.actions.map((action) => action.label), [
      'Deny', `De${escaped}ny`, `\u3402${escaped}`
    ]);
    assert.deepEqual(payload.actions.map((action) => JSON.parse(action.body).decision), ['Deny', label, hanVariant]);
    assert.deepEqual(remote.allowed, ['Deny', label, hanVariant]);
  }
});

test('notification titles and messages expose supplementary invisible controls without hiding legitimate flags or Han IVS', async () => {
  const selector = String.fromCodePoint(0xe0100);
  const tagLetter = String.fromCodePoint(0xe0061);
  const cancelTag = String.fromCodePoint(0xe007f);
  const unsupportedFlag = String.fromCodePoint(0x1f3f4, 0xe0078, 0xe007f);
  const englandFlag = String.fromCodePoint(0x1f3f4, 0xe0067, 0xe0062, 0xe0065, 0xe006e, 0xe0067, 0xe007f);
  const hanIVS = '\u3402' + selector;
  let payload;
  await sendNotification({
    config,
    title: 'De' + selector + 'ny ' + hanIVS + ' ' + unsupportedFlag,
    message: 'Al' + tagLetter + 'low ' + cancelTag + ' ' + englandFlag + ' ' + hanIVS,
    fetchImpl: async (_url, init) => {
      payload = JSON.parse(init.body);
      return jsonResponse({ id: 'synthetic' });
    }
  });
  assert.equal(payload.title, 'De\\u{e0100}ny ' + hanIVS + ' \u{1f3f4}[tag:x]');
  assert.equal(payload.message, 'Al\\u{e0061}low \\u{e007f} ' + englandFlag + ' ' + hanIVS);
});

test('supplementary invisible controls expand before ntfy payload limits are enforced', async () => {
  const hiddenTag = String.fromCodePoint(0xe0061);
  let payload;
  await sendNotification({
    config,
    title: ('A' + hiddenTag).repeat(100),
    message: ('De' + hiddenTag + 'ny').repeat(900),
    fetchImpl: async (_url, init) => {
      payload = JSON.parse(init.body);
      return jsonResponse({ id: 'synthetic' });
    }
  });
  assert.ok(payload.title.length <= 120);
  assert.ok(payload.message.length <= 2200);
  assert.ok(Buffer.byteLength(payload.message, 'utf8') <= 4096);
  assert.ok(!payload.title.includes(hiddenTag));
  assert.ok(!payload.message.includes(hiddenTag));
  assert.match(payload.message, /\\u\{e0061\}/);
});

test('notification and approval text exposes remaining default-ignorable code points', async () => {
  for (const point of [0x180b, 0x180c, 0x180d, 0x180f, 0xfff0, 0xfff8, 0xe0000, 0xe0002, 0xe0080, 0xe01f0, 0xe0fff]) {
    const hidden = String.fromCodePoint(point);
    const escaped = point <= 0xffff
      ? `\\u${point.toString(16).padStart(4, '0')}`
      : `\\u{${point.toString(16)}}`;
    for (const publish of [sendNotification, createRemoteRequest]) {
      let payload;
      await publish({
        config,
        title: `A${hidden}pproval`,
        message: `Review${hidden}now`,
        options: [{ value: 'allow', label: 'Allow' }, { value: 'deny', label: 'Deny' }],
        fetchImpl: async (_url, init) => {
          payload = JSON.parse(init.body);
          return jsonResponse({ id: 'synthetic' });
        }
      });
      assert.equal(payload.title, `A${escaped}pproval`, `U+${point.toString(16)} title`);
      assert.equal(payload.message, `Review${escaped}now`, `U+${point.toString(16)} message`);
      if (publish === createRemoteRequest) {
        assert.deepEqual(payload.actions.map((action) => JSON.parse(action.body).decision), ['allow', 'deny']);
      }
    }
  }
});

test('local ntfy display escaping still enforces title and UTF-8 message bounds', async () => {
  let payload;
  const fetchImpl = async (_url, init) => {
    payload = JSON.parse(init.body);
    return jsonResponse({ id: 'synthetic' });
  };
  await sendNotification({
    config,
    title: '\u001b'.repeat(120),
    message: '\u202e'.repeat(2200),
    fetchImpl
  });
  assert.ok(payload.title.length <= 120);
  assert.ok(payload.message.length <= 2200);
  assert.ok(Buffer.byteLength(payload.message, 'utf8') <= 4096);
  assert.match(payload.message, /\\u202e/);
  assert.doesNotMatch(payload.message, /\u202e/);
});

test('unsafe cleartext ntfy servers fail before publish, approval persistence, or polling', async () => {
  const unsafe = { ...config, server: 'http://ntfy.example.invalid' };
  let networkCalls = 0;
  let persisted = 0;
  const fetchImpl = async () => { networkCalls += 1; return jsonResponse({ id: 'unexpected' }); };
  await assert.rejects(() => sendNotification({
    config: unsafe, title: 'Private notification', message: 'Synthetic', authToken: undefined, fetchImpl
  }), /NOFAX_SERVER_INSECURE_HTTP/);
  await assert.rejects(() => createRemoteRequest({
    config: unsafe,
    title: 'Private approval',
    message: 'Synthetic',
    options: ['allow', 'deny'],
    authToken: undefined,
    fetchImpl,
    beforePublish: async () => { persisted += 1; }
  }), /NOFAX_SERVER_INSECURE_HTTP/);
  await assert.rejects(() => pollRemoteResponse({
    config: unsafe,
    responseTopic: 'synthetic_response_capability',
    requestId: 'synthetic-request-id',
    allowed: ['allow', 'deny'],
    kind: 'approval',
    fetchImpl
  }), /NOFAX_SERVER_INSECURE_HTTP/);
  assert.equal(networkCalls, 0);
  assert.equal(persisted, 0);
});

test('non-string ntfy servers fail before publish, approval persistence, or polling', async () => {
  const unsafe = { ...config, server: ['https://safe.example.invalid\n.other.invalid'] };
  let networkCalls = 0;
  let persisted = 0;
  const fetchImpl = async () => { networkCalls += 1; return jsonResponse({ id: 'synthetic' }); };
  const authToken = 'SYNTHETIC_TEST_ONLY';
  await assert.rejects(() => sendNotification({
    config: unsafe, title: 'Private notification', message: 'Synthetic', authToken, fetchImpl
  }), /NOFAX_SERVER_INVALID/);
  await assert.rejects(() => createRemoteRequest({
    config: unsafe, title: 'Private approval', message: 'Synthetic',
    options: ['allow', 'deny'], authToken, fetchImpl,
    beforePublish: async () => { persisted += 1; }
  }), /NOFAX_SERVER_INVALID/);
  await assert.rejects(() => pollRemoteResponse({
    config: unsafe, responseTopic: 'synthetic_response_capability',
    requestId: 'synthetic-request-id', allowed: ['allow', 'deny'], kind: 'approval', fetchImpl
  }), /NOFAX_SERVER_INVALID/);
  assert.equal(networkCalls, 0);
  assert.equal(persisted, 0);
});

test('guessable phone topics fail before publishing or saving an approval', async () => {
  const weak = { ...config, topic: 'a'.repeat(32) };
  let published = 0;
  let persisted = 0;
  const fetchImpl = async () => { published += 1; return jsonResponse({ id: 'unexpected' }); };
  await assert.rejects(() => sendNotification({
    config: weak, title: 'Private notification', message: 'Synthetic', fetchImpl
  }), /NOFAX_TOPIC_INVALID/);
  await assert.rejects(() => createRemoteRequest({
    config: weak, title: 'Private approval', message: 'Synthetic',
    options: ['allow', 'deny'], fetchImpl,
    beforePublish: async () => { persisted += 1; }
  }), /NOFAX_TOPIC_INVALID/);
  assert.equal(published, 0);
  assert.equal(persisted, 0);
});

test('opt-in ntfy bearer token authenticates HTTPS publishing only, never approval callbacks or polling', async () => {
  const token = 'tk_synthetic_protected_topic_token_123456';
  const calls = [];
  let prepared;
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return jsonResponse({ id: 'synthetic-notification' });
  };
  const remote = await createRemoteRequest({
    config,
    title: 'Approval requested',
    message: 'Synthetic approval content',
    options: ['allow', 'deny'],
    authToken: token,
    beforePublish: async (value) => { prepared = value; },
    fetchImpl
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.headers.authorization, `Bearer ${token}`);
  assert.equal(calls[0].init.redirect, 'error');
  const publish = JSON.parse(calls[0].init.body);
  assert.equal(publish.topic, config.topic);
  assert.equal(publish.actions.length, 2);
  assert.ok(publish.actions.every((action) => !JSON.stringify(action).includes(token)));
  assert.equal(JSON.stringify(prepared).includes(token), false);
  assert.deepEqual(remote, prepared);

  const pollCalls = [];
  await pollRemoteResponse({
    config,
    responseTopic: remote.responseTopic,
    requestId: remote.requestId,
    allowed: remote.allowed,
    kind: 'approval',
    fetchImpl: async (url, init) => {
      pollCalls.push({ url, init });
      return new Response('', { status: 200 });
    }
  });
  assert.equal(pollCalls.length, 1);
  assert.equal(pollCalls[0].init.headers.authorization, undefined);
  assert.equal(JSON.stringify(pollCalls).includes(token), false);
});

test('NOFAX_NTFY_TOKEN environment opt-in is used without changing configuration output', async () => {
  const token = 'tk_synthetic_env_only_123456789';
  const prior = process.env.NOFAX_NTFY_TOKEN;
  process.env.NOFAX_NTFY_TOKEN = token;
  try {
    let observed;
    await sendNotification({
      config,
      title: 'Synthetic',
      message: 'Synthetic',
      fetchImpl: async (_url, init) => {
        observed = init.headers.authorization;
        return jsonResponse({ id: 'synthetic' });
      }
    });
    assert.equal(observed, `Bearer ${token}`);
    const { validateConfig } = await import('../src/config.mjs');
    assert.equal(JSON.stringify(validateConfig(config)).includes(token), false);
  } finally {
    if (prior === undefined) delete process.env.NOFAX_NTFY_TOKEN;
    else process.env.NOFAX_NTFY_TOKEN = prior;
  }
});

test('ntfy bearer authentication fails closed before publishing or persisting pending approval', async () => {
  for (const [token, server, errorCode] of [
    ['', 'https://ntfy.sh', 'NOFAX_NTFY_AUTH_TOKEN_INVALID'],
    ['invalid token with spaces', 'https://ntfy.sh', 'NOFAX_NTFY_AUTH_TOKEN_INVALID'],
    ['tk_synthetic_123456', 'http://127.0.0.1:3456', 'NOFAX_NTFY_AUTH_REQUIRES_HTTPS']
  ]) {
    let persisted = 0;
    let published = 0;
    await assert.rejects(() => createRemoteRequest({
      config: { ...config, server },
      title: 'Approval',
      message: 'Synthetic',
      options: ['allow', 'deny'],
      authToken: token,
      beforePublish: async () => { persisted += 1; },
      fetchImpl: async () => { published += 1; return jsonResponse({ id: 'synthetic' }); }
    }), (error) => error.message === errorCode && !error.message.includes(token || 'invalid token'));
    assert.equal(persisted, 0);
    assert.equal(published, 0);
  }
});

test('ntfy bearer authentication is bound to the exact validated publish destination', async () => {
  const authToken = 'tk_synthetic_destination_only';
  for (const [first, second] of [
    ['http://localhost:3456', 'https://ntfy.sh'],
    ['https://ntfy.sh', 'http://localhost:3456']
  ]) {
    let reads = 0;
    const calls = [];
    const publication = sendNotification({
      config: { ...config, get server() { return ++reads === 1 ? first : second; } },
      title: 'Synthetic notice', message: 'Synthetic message', authToken,
      fetchImpl: async (url, init) => {
        calls.push({ url, authorization: init.headers.authorization });
        return jsonResponse({ id: 'synthetic' });
      }
    });
    if (first.startsWith('http:')) {
      await assert.rejects(publication, /NOFAX_NTFY_AUTH_REQUIRES_HTTPS/);
      assert.deepEqual(calls, []);
    } else {
      await publication;
      assert.deepEqual(calls, [{ url: `${first}/`, authorization: `Bearer ${authToken}` }]);
    }
    assert.equal(reads, 1, 'authorization must not re-read mutable destination configuration');
  }
});

test('ntfy authenticated network errors never expose bearer credential', async () => {
  const token = 'tk_synthetic_never_print_this_123456';
  await assert.rejects(
    () => sendNotification({
      config,
      title: 'Synthetic',
      message: 'Synthetic',
      authToken: token,
      fetchImpl: async () => { throw new Error(`Request failed with Authorization: Bearer ${token}`); }
    }),
    (error) => error.deliveryState === 'ambiguous' &&
      error.message === 'NOFAX_NTFY_PUBLISH_NETWORK' &&
      !error.message.includes(token)
  );
});

test('anonymous ntfy network errors cannot disclose topic or approval capabilities', async () => {
  const title = 'Synthetic private approval';
  const message = 'Synthetic confidential operation details';
  const callback = 'https://ntfy.sh/private_response_capability_0123456789';
  await assert.rejects(
    () => sendNotification({
      config,
      title,
      message,
      actions: [{ action: 'http', label: 'Allow', url: callback }],
      authToken: undefined,
      fetchImpl: async () => {
        throw new Error(`POST topic=${config.topic} title=${title} message=${message} action=${callback}`);
      }
    }),
    (error) => error?.message === 'NOFAX_NTFY_PUBLISH_NETWORK' && error.deliveryState === 'ambiguous'
  );
});

test('ntfy publishing and response polling never follow 307/308 redirects', async () => {
  for (const status of [307, 308]) {
    const forwarded = [];
    const destination = createServer((req, res) => {
      forwarded.push({ method: req.method, path: req.url });
      res.writeHead(200);
      res.end('unexpected redirect destination');
    });
    await new Promise((resolve) => destination.listen(0, '127.0.0.1', resolve));
    const redirecting = createServer((_req, res) => {
      res.writeHead(status, {
        location: `http://127.0.0.1:${destination.address().port}/intercepted`
      });
      res.end();
    });
    await new Promise((resolve) => redirecting.listen(0, '127.0.0.1', resolve));
    try {
      const localConfig = { ...config, server: `http://127.0.0.1:${redirecting.address().port}` };
      await assert.rejects(
        () => sendNotification({
          config: localConfig,
          title: 'Synthetic approval',
          message: 'Synthetic sensitive request',
          actions: [{ action: 'http', url: 'https://example.invalid/synthetic-response-capability' }]
        }),
        (error) => error?.message === 'NOFAX_NTFY_PUBLISH_NETWORK' &&
          error.deliveryState === 'ambiguous'
      );
      await assert.rejects(
        () => pollRemoteResponse({
          config: localConfig,
          responseTopic: 'synthetic_response_topic_capability',
          requestId: 'synthetic-request-id',
          allowed: ['allow', 'deny'],
          kind: 'approval',
          timeoutMs: 1000
        }),
        /NOFAX_NTFY_POLL_NETWORK/
      );
      assert.deepEqual(forwarded, [], `HTTP ${status} must not disclose the POST or GET to the redirect target`);
    } finally {
      await Promise.all([
        new Promise((resolve) => redirecting.close(resolve)),
        new Promise((resolve) => destination.close(resolve))
      ]);
    }
  }
});

test('ntfy polling never includes a response-topic capability in network errors', async () => {
  const responseTopic = 'nofax_r_synthetic_private_response_capability';
  const sensitiveError = `GET https://ntfy.sh/${responseTopic}/json?poll=1&since=all failed`;
  const failingFetches = [
    async () => { throw new Error(sensitiveError); },
    async () => ({ ok: true, text: async () => { throw new Error(sensitiveError); } })
  ];
  for (const fetchImpl of failingFetches) {
    await assert.rejects(() => pollRemoteResponse({
      config,
      responseTopic,
      requestId: 'synthetic-request-id',
      allowed: ['allow', 'deny'],
      kind: 'approval',
      fetchImpl
    }), (error) => error?.message === 'NOFAX_NTFY_POLL_NETWORK' &&
      !error.message.includes(responseTopic) && !error.message.includes('https://'));
  }
});

test('direct ntfy poll rejects invalid timeout hints before network access', async () => {
  let fetches = 0;
  const options = {
    config,
    responseTopic: 'synthetic_response_capability',
    requestId: 'synthetic-request-id',
    allowed: ['allow', 'deny'],
    kind: 'approval',
    fetchImpl: async () => {
      fetches += 1;
      return jsonResponse('');
    }
  };
  for (const timeoutMs of [0, -1, null, Number.NaN, Infinity, 2_147_483_648, '10']) {
    await assert.rejects(() => pollRemoteResponse({ ...options, timeoutMs }),
      /NOFAX_NTFY_POLL_TIMEOUT_INVALID/);
  }
  assert.equal(fetches, 0, 'invalid poll deadlines must never contact ntfy');
});

test('direct ntfy poll rejects decisions after elapsed deadlines even before timer callbacks run', async () => {
  const requestId = 'synthetic-request-id';
  const body = JSON.stringify({
    event: 'message', message: JSON.stringify({ v: 1, requestId, decision: 'allow' })
  }) + '\n';
  const options = {
    config, responseTopic: 'synthetic_response_capability', requestId,
    allowed: ['allow', 'deny'], kind: 'approval'
  };
  // Synchronously delay the event loop so promise continuations win the race
  // against the overdue timeout callback, as they can under CPU contention.
  const stall = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 45);
  let cancelled = 0;
  const lateHeaders = await pollRemoteResponse({
    ...options, timeoutMs: 20,
    fetchImpl: async () => {
      stall();
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(Buffer.from(body)); controller.close(); },
        cancel() { cancelled += 1; }
      }));
    }
  });
  assert.equal(lateHeaders, null);
  assert.equal(cancelled, 1, 'an overdue unread response body must be released');

  const lateBody = await pollRemoteResponse({
    ...options, timeoutMs: 20,
    fetchImpl: async () => ({ ok: true, text: async () => { stall(); return body; } })
  });
  assert.equal(lateBody, null);
  assert.deepEqual(await pollRemoteResponse({
    ...options, timeoutMs: 1000, fetchImpl: async () => new Response(body)
  }), { decision: 'allow' });
});

test('direct ntfy poll rejects malformed response-topic segments before transport', async () => {
  const calls = [];
  const options = {
    config: { ...config, server: 'https://example.invalid' },
    requestId: 'synthetic-request-id',
    allowed: ['allow', 'deny'],
    kind: 'approval',
    fetchImpl: async (url) => { calls.push(String(url)); return jsonResponse(''); }
  };
  let coerced = false;
  const invalid = [undefined, null, 123, ['synthetic'], { toString() { coerced = true; return 'synthetic'; } },
    '', '.', '..', 'private/other', 'private\\other', 'private,other', 'private?other', 'private#other',
    'private%2Fother', 'private\n', 'private\t', ' private', 'private ', 'priv\u00e9', 'a'.repeat(129)];
  for (const responseTopic of invalid) {
    await assert.rejects(() => pollRemoteResponse({ ...options, responseTopic }),
      { message: 'NOFAX_RESPONSE_TOPIC_INVALID' });
  }
  assert.equal(coerced, false);
  assert.deepEqual(calls, []);
});

test('direct ntfy poll preserves generated and legacy single-segment response topics', async () => {
  const calls = [];
  const topics = ['a', 'synthetic_response-capability', 'nofax_r_abcdefghijklmnopqrstuvwxyz123456', 'a'.repeat(128)];
  for (const responseTopic of topics) {
    const result = await pollRemoteResponse({
      config: { ...config, server: 'https://example.invalid' }, responseTopic,
      requestId: 'synthetic-request-id', allowed: ['allow', 'deny'], kind: 'approval',
      fetchImpl: async (url) => { calls.push(String(url)); return jsonResponse(''); }
    });
    assert.equal(result, null);
  }
  assert.deepEqual(calls, topics.map(topic => `https://example.invalid/${topic}/json?poll=1&since=all`));
});

test('malformed UTF-8 in an ntfy poll event cannot produce an approval', async () => {
  const requestId = 'synthetic-request-id';
  const decision = JSON.stringify({ v: 1, requestId, decision: 'allow' });
  const bytes = Buffer.concat([
    Buffer.from('{"event":"message","title":"', 'utf8'),
    Buffer.from([0xff]),
    Buffer.from('","message":' + JSON.stringify(decision) + '}\n', 'utf8')
  ]);
  await assert.rejects(() => pollRemoteResponse({
    config, responseTopic: 'nofax_r_synthetic_private_response_capability',
    requestId, allowed: ['allow', 'deny'], kind: 'approval',
    fetchImpl: async () => new Response(bytes)
  }), (error) => error?.message === 'NOFAX_NTFY_POLL_NETWORK');
});

test('ntfy poll ignores ambiguous response envelopes before a valid human decision', async () => {
  const requestId = 'synthetic-request-id';
  const ambiguous = '{"v":1,"requestId":"synthetic-request-id","decision":"deny","decision":"allow"}';
  const event = (message) => JSON.stringify({ event: 'message', message }) + '\n';
  const valid = event(JSON.stringify({ v: 1, requestId, decision: 'deny' }));
  for (const [body, expected] of [[event(ambiguous), null], [event(ambiguous) + valid, { decision: 'deny' }]]) {
    const result = await pollRemoteResponse({
      config, responseTopic: 'nofax_r_synthetic_private_response_capability',
      requestId, allowed: ['allow', 'deny'], kind: 'approval',
      fetchImpl: async () => new Response(body)
    });
    assert.deepEqual(result, expected);
  }
});

test('ntfy poll ignores explicitly mismatched transport topics before a valid decision', async () => {
  const requestId = 'synthetic-request-id';
  const responseTopic = 'nofax_r_synthetic_private_response_capability';
  const event = (decision, topic) => JSON.stringify({
    event: 'message', topic, message: JSON.stringify({ v: 1, requestId, decision })
  }) + '\n';
  const poll = (body) => pollRemoteResponse({
    config, responseTopic, requestId, allowed: ['allow', 'deny'], kind: 'approval',
    fetchImpl: async () => new Response(body)
  });
  for (const topic of ['other-topic', responseTopic.toUpperCase(), null, 123, [responseTopic]]) {
    const wrong = event('allow', topic);
    assert.equal(await poll(wrong), null);
    assert.deepEqual(await poll(wrong + event('deny', responseTopic)), { decision: 'deny' });
  }
  assert.deepEqual(await poll(event('allow', responseTopic)), { decision: 'allow' });
  // Compatible brokers may omit topic metadata on a single-topic endpoint.
  assert.deepEqual(await poll(event('deny', undefined)), { decision: 'deny' });
});

test('ntfy poll ignores duplicate transport envelope keys before a valid decision', async () => {
  const requestId = 'synthetic-request-id';
  const message = (decision) => JSON.stringify(JSON.stringify({ v: 1, requestId, decision }));
  const allow = message('allow');
  const deny = message('deny');
  const valid = `{"event":"message","message":${deny}}\n`;
  const ambiguous = [
    `{"event":"keepalive","event":"message","message":${allow}}\n`,
    `{"event":"message","message":${deny},"message":${allow}}\n`,
    `{"event":"message","message":${deny},"m\\u0065ssage":${allow}}\n`
  ];
  for (const line of ambiguous) {
    for (const [body, expected] of [[line, null], [line + valid, { decision: 'deny' }]]) {
      const result = await pollRemoteResponse({
        config, responseTopic: 'nofax_r_synthetic_private_response_capability',
        requestId, allowed: ['allow', 'deny'], kind: 'approval',
        fetchImpl: async () => new Response(body)
      });
      assert.deepEqual(result, expected);
    }
  }
  const nested = `{"event":"message","message":${deny},"metadata":{"event":"a","event":"b"}}\n`;
  assert.deepEqual(await pollRemoteResponse({
    config, responseTopic: 'nofax_r_synthetic_private_response_capability',
    requestId, allowed: ['allow', 'deny'], kind: 'approval',
    fetchImpl: async () => new Response(nested)
  }), { decision: 'deny' });
});

test('ntfy poll ignores rounded protocol versions before a valid denial', async () => {
  const requestId = 'synthetic-request-id';
  const responseTopic = 'nofax_r_synthetic_private_response_capability';
  const event = (version, decision) => JSON.stringify({
    event: 'message', topic: responseTopic,
    message: `{"v":${version},"requestId":"${requestId}","decision":"${decision}"}`
  }) + '\n';
  const invalid = event('1.0000000000000001', 'allow');
  const valid = event('1', 'deny');
  for (const [body, expected] of [[invalid, null], [invalid + valid, { decision: 'deny' }]]) {
    assert.deepEqual(await pollRemoteResponse({
      config, responseTopic, requestId, allowed: ['allow', 'deny'], kind: 'approval',
      fetchImpl: async () => new Response(body)
    }), expected);
  }
});

test('ntfy poll accepts multibyte UTF-8 split across stream chunks', async () => {
  const requestId = 'synthetic-request-id';
  const decision = JSON.stringify({ v: 1, requestId, decision: 'allow' });
  const bytes = Buffer.from(JSON.stringify({ event: 'message', title: 'Phone 🔐', message: decision }) + '\n');
  const split = bytes.indexOf(Buffer.from('🔐')) + 1;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.subarray(0, split));
      controller.enqueue(bytes.subarray(split));
      controller.close();
    }
  });
  const result = await pollRemoteResponse({
    config, responseTopic: 'nofax_r_synthetic_private_response_capability',
    requestId, allowed: ['allow', 'deny'], kind: 'approval',
    fetchImpl: async () => new Response(body)
  });
  assert.equal(result.decision, 'allow');
});

test('ntfy polling rejects an oversized streamed response before a forged approval', async () => {
  const requestId = 'synthetic-request-id';
  const forged = JSON.stringify({
    event: 'message',
    message: JSON.stringify({ v: 1, requestId, decision: 'allow' })
  }) + '\n';
  let cancelled = 0;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.alloc(1_048_576, 0x20));
      controller.enqueue(Buffer.from(forged, 'utf8'));
      // Leave the stream open so cancellation is observable.
    },
    cancel() { cancelled += 1; }
  });
  await assert.rejects(
    () => pollRemoteResponse({
      config, responseTopic: 'nofax_r_synthetic_private_response_capability',
      requestId, allowed: ['allow', 'deny'], kind: 'approval',
      timeoutMs: 500, fetchImpl: async () => new Response(body)
    }),
    (error) => error?.message === 'NOFAX_NTFY_POLL_NETWORK'
  );
  assert.equal(cancelled, 1, 'overflow must cancel a still-open remote response');
});

test('ntfy polling still accepts a complete decision at the exact 1 MiB raw-byte limit', async () => {
  const requestId = 'synthetic-request-id';
  const event = Buffer.from(JSON.stringify({
    event: 'message',
    message: JSON.stringify({ v: 1, requestId, decision: 'allow' })
  }) + '\n');
  const bytes = Buffer.concat([Buffer.alloc(1_048_576 - event.byteLength, 0x20), event]);
  assert.equal(bytes.byteLength, 1_048_576);
  const result = await pollRemoteResponse({
    config, responseTopic: 'nofax_r_synthetic_private_response_capability',
    requestId, allowed: ['allow', 'deny'], kind: 'approval',
    fetchImpl: async () => new Response(bytes)
  });
  assert.equal(result.decision, 'allow');
});

test('ntfy polling rejects oversized text-only test transports fail closed', async () => {
  const requestId = 'synthetic-request-id';
  const forged = JSON.stringify({
    event: 'message',
    message: JSON.stringify({ v: 1, requestId, decision: 'allow' })
  }) + '\n';
  await assert.rejects(
    () => pollRemoteResponse({
      config, responseTopic: 'nofax_r_synthetic_private_response_capability',
      requestId, allowed: ['allow', 'deny'], kind: 'approval',
      fetchImpl: async () => ({ ok: true, text: async () => ' '.repeat(1_048_576) + forged })
    }),
    (error) => error?.message === 'NOFAX_NTFY_POLL_NETWORK'
  );
});

test('ntfy polling releases unread error response bodies without changing failure status', async () => {
  for (const status of [401, 429, 503]) {
    let cancelled = 0;
    const response = new Response(new ReadableStream({
      cancel() { cancelled += 1; }
    }), { status });

    await assert.rejects(() => pollRemoteResponse({
      config,
      responseTopic: 'synthetic_response_capability',
      requestId: 'synthetic-request-id',
      allowed: ['allow', 'deny'],
      kind: 'approval',
      fetchImpl: async () => response
    }), (error) => error?.message === `NOFAX_NTFY_POLL_${status}`);
    assert.equal(cancelled, 1, `HTTP ${status} must release its unread poll body`);
  }
});

test('ntfy polling cleanup failures cannot mask an HTTP error', async () => {
  const response = {
    ok: false,
    status: 503,
    body: { cancel: () => Promise.reject(new Error('synthetic cleanup failure')) }
  };
  await assert.rejects(() => pollRemoteResponse({
    config,
    responseTopic: 'synthetic_response_capability',
    requestId: 'synthetic-request-id',
    allowed: ['allow', 'deny'],
    kind: 'approval',
    fetchImpl: async () => response
  }), (error) => error?.message === 'NOFAX_NTFY_POLL_503');
});

test('sendNotification releases an unread successful publish response body', async () => {
  let cancelled = 0;
  const response = new Response(new ReadableStream({
    cancel() { cancelled += 1; }
  }));

  await sendNotification({
    config,
    title: 'Build done',
    message: 'All tests pass',
    fetchImpl: async () => response
  });
  assert.equal(cancelled, 1);
});

test('sendNotification releases failed response bodies and classifies definitive rejections', async () => {
  for (const [status, deliveryState] of [
    [400, 'not_applied'],
    [401, 'not_applied'],
    [403, 'not_applied'],
    [413, 'not_applied'],
    [429, 'not_applied'],
    [503, 'ambiguous']
  ]) {
    let cancelled = 0;
    const response = new Response(new ReadableStream({
      cancel() { cancelled += 1; }
    }), { status });

    await assert.rejects(
      () => sendNotification({ config, title: 'Build done', message: 'All tests pass', fetchImpl: async () => response }),
      (error) => error?.message === `NOFAX_NTFY_PUBLISH_${status}` && error.deliveryState === deliveryState
    );
    assert.equal(cancelled, 1, `HTTP ${status} must release its unread body`);
  }
});

test('sendNotification does not let response cleanup failure mask the publish result', async () => {
  for (const status of [200, 503]) {
    let cancellationAttempted = 0;
    const response = {
      ok: status === 200,
      status,
      body: { cancel: () => {
        cancellationAttempted += 1;
        return Promise.reject(new Error('synthetic cleanup failure'));
      } }
    };
    const publish = () => sendNotification({
      config,
      title: 'Build done',
      message: 'All tests pass',
      fetchImpl: async () => response
    });
    if (status === 200) await publish();
    else await assert.rejects(publish, (error) => error?.deliveryState === 'ambiguous');
    assert.equal(cancellationAttempted, 1);
  }
});

test('notification POSTs classify overdue response cleanup as ambiguous timeouts', async () => {
  const stall = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  for (const status of [200, 429, 503]) {
    let signal;
    let cancelled = 0;
    await assert.rejects(sendNotification({
      config, title: 'Synthetic', message: 'Synthetic', timeoutMs: 50,
      fetchImpl: async (_url, init) => {
        signal = init.signal;
        return new Response(new ReadableStream({
          cancel() { cancelled += 1; stall(); }
        }), { status });
      }
    }), (error) => error?.message === 'NOFAX_NTFY_PUBLISH_TIMEOUT' &&
      error.deliveryState === 'ambiguous');
    assert.equal(cancelled, 1);
    assert.equal(signal.aborted, true);
  }
});

test('notification POSTs respect caller cancellation during response cleanup', async () => {
  const caller = new AbortController();
  let signal;
  await assert.rejects(sendNotification({
    config, title: 'Synthetic', message: 'Synthetic', timeoutMs: 1000, signal: caller.signal,
    fetchImpl: async (_url, init) => {
      signal = init.signal;
      return new Response(new ReadableStream({ cancel() { caller.abort(); } }));
    }
  }), (error) => error?.message === 'NOFAX_NTFY_PUBLISH_NETWORK' &&
    error.deliveryState === 'ambiguous');
  assert.equal(signal.aborted, true);
});

test('createRemoteRequest rejects invalid input before persisting or publishing', async () => {
  const invalidCases = [
    { title: '   ', message: 'Choose an action', publishTimeoutMs: 1000, error: /NOFAX_TITLE_REQUIRED/ },
    { title: 'Permission', message: '   ', publishTimeoutMs: 1000, error: /NOFAX_MESSAGE_REQUIRED/ },
    { title: 'Permission', message: 'Choose an action', publishTimeoutMs: 0, error: /NOFAX_PUBLISH_TIMEOUT_INVALID/ },
    { title: 'Permission', message: 'Choose an action', publishTimeoutMs: Number.NaN, error: /NOFAX_PUBLISH_TIMEOUT_INVALID/ },
    { title: 'Permission', message: 'Choose an action', publishTimeoutMs: 2_147_483_648, error: /NOFAX_PUBLISH_TIMEOUT_INVALID/ }
  ];
  for (const input of invalidCases) {
    let persisted = 0;
    let published = 0;
    await assert.rejects(() => createRemoteRequest({
      config,
      title: input.title,
      message: input.message,
      options: ['allow'],
      publishTimeoutMs: input.publishTimeoutMs,
      beforePublish: async () => { persisted += 1; },
      fetchImpl: async () => { published += 1; return jsonResponse({ id: 'unexpected' }); }
    }), input.error);
    assert.equal(persisted, 0, 'invalid request must not persist a pending approval');
    assert.equal(published, 0, 'invalid request must not publish a notification');
  }
});

test('requestApproval rejects invalid decision deadlines before sending any approval notification', async () => {
  for (const timeoutMs of [0, -1, 0.5, Number.NaN, Infinity, 2_147_483_648]) {
    let published = 0;
    await assert.rejects(
      () => requestApproval({
        config,
        title: 'Permission',
        message: 'Synthetic approval',
        timeoutMs,
        fetchImpl: async () => { published += 1; return jsonResponse({ id: 'unexpected' }); }
      }),
      /NOFAX_DECISION_TIMEOUT_INVALID/
    );
    assert.equal(published, 0, 'invalid decision deadline must never publish a notification');
  }
});

test('direct ntfy publishing rejects timer overflow before contacting the server', async () => {
  for (const timeoutMs of [0, -1, 0.5, Number.NaN, Infinity, 2_147_483_648]) {
    let published = 0;
    await assert.rejects(
      () => sendNotification({
        config,
        title: 'Synthetic',
        message: 'Synthetic',
        timeoutMs,
        fetchImpl: async () => { published += 1; return jsonResponse({ id: 'unexpected' }); }
      }),
      /NOFAX_PUBLISH_TIMEOUT_INVALID/
    );
    assert.equal(published, 0);
  }
});

test('standalone notification times out ambiguously even when fetch ignores abort', async () => {
  let observedSignal;
  await assert.rejects(
    () => sendNotification({
      config,
      title: 'Build done',
      message: 'All tests pass',
      timeoutMs: 20,
      fetchImpl: (_url, init) => {
        observedSignal = init.signal;
        return new Promise(() => {});
      }
    }),
    (error) => error?.message === 'NOFAX_NTFY_PUBLISH_TIMEOUT' && error.deliveryState === 'ambiguous'
  );
  assert.equal(observedSignal.aborted, true);
});

test('notification POSTs reject late success even before their timeout callback runs', async () => {
  const timeoutMs = 20;
  const stall = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 45);
  const options = { config, title: 'Synthetic', message: 'Synthetic' };
  const timeoutError = (error) => error?.message === 'NOFAX_NTFY_PUBLISH_TIMEOUT' &&
    error.deliveryState === 'ambiguous';
  let cancelled = 0;
  const signals = [];
  const fetchImpl = async (_url, init) => {
    signals.push(init.signal);
    stall();
    return new Response(new ReadableStream({ cancel() { cancelled += 1; } }));
  };
  await assert.rejects(sendNotification({ ...options, timeoutMs, fetchImpl }), timeoutError);

  let persisted;
  await assert.rejects(createRemoteRequest({
    ...options, options: ['allow'], publishTimeoutMs: timeoutMs, fetchImpl,
    beforePublish: async (remote) => { persisted = remote; }
  }), timeoutError);
  assert.ok(persisted?.requestId, 'ambiguous publication must retain its pending request');

  assert.equal(await sendResponseConfirmation({
    config, response: { decision: 'allow' }, timeoutMs, fetchImpl
  }), false);
  assert.equal(signals.length, 3);
  assert.ok(signals.every((signal) => signal.aborted));
  assert.equal(cancelled, 3, 'all overdue response bodies must be released');
  await sendNotification({
    ...options, timeoutMs: 1000, fetchImpl: async () => jsonResponse({ id: 'published' })
  });
});

test('notification POSTs classify overdue transport rejections as ambiguous timeouts', async () => {
  const stall = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 45);
  for (const asyncFailure of [false, true]) {
    let signal;
    const fetchImpl = (_url, init) => {
      signal = init.signal;
      stall();
      const error = new Error('private provider details');
      if (asyncFailure) return Promise.reject(error);
      throw error;
    };
    await assert.rejects(sendNotification({
      config, title: 'Synthetic', message: 'Synthetic', timeoutMs: 20, fetchImpl
    }), (error) => error?.message === 'NOFAX_NTFY_PUBLISH_TIMEOUT' &&
      error.deliveryState === 'ambiguous');
    assert.equal(signal.aborted, true);
  }
  await assert.rejects(sendNotification({
    config, title: 'Synthetic', message: 'Synthetic', timeoutMs: 1000,
    fetchImpl: async () => { throw new Error('private provider details'); }
  }), (error) => error?.message === 'NOFAX_NTFY_PUBLISH_NETWORK' &&
    error.deliveryState === 'ambiguous');
});

test('a null optional signal cannot disable the direct notification deadline', async () => {
  let resolveFetch;
  let observedSignal;
  const pendingFetch = new Promise((resolve) => { resolveFetch = resolve; });
  const publication = sendNotification({
    config,
    title: 'Build done',
    message: 'All tests pass',
    signal: null,
    timeoutMs: 20,
    fetchImpl: (_url, init) => {
      observedSignal = init.signal;
      return pendingFetch;
    }
  });

  const result = await Promise.race([
    publication.then(() => 'sent', (error) => error.message),
    new Promise((resolve) => setTimeout(() => resolve('stalled'), 100))
  ]);
  resolveFetch(jsonResponse({ id: 'synthetic' }));
  await publication.catch(() => {});

  assert.equal(result, 'NOFAX_NTFY_PUBLISH_TIMEOUT');
  assert.equal(observedSignal.aborted, true);
});

test('an explicit direct notification timeout still applies with a caller signal', async () => {
  const caller = new AbortController();
  let resolveFetch;
  let observedSignal;
  const pendingFetch = new Promise((resolve) => { resolveFetch = resolve; });
  const publication = sendNotification({
    config,
    title: 'Build done',
    message: 'All tests pass',
    signal: caller.signal,
    timeoutMs: 20,
    fetchImpl: (_url, init) => {
      observedSignal = init.signal;
      return pendingFetch;
    }
  });

  const result = await Promise.race([
    publication.then(() => 'sent', (error) => `${error.message}:${error.deliveryState}`),
    new Promise((resolve) => setTimeout(() => resolve('stalled'), 100))
  ]);
  resolveFetch(jsonResponse({ id: 'synthetic' }));
  await publication.catch(() => {});

  assert.equal(result, 'NOFAX_NTFY_PUBLISH_TIMEOUT:ambiguous');
  assert.equal(observedSignal.aborted, true);
  assert.equal(caller.signal.aborted, false, 'an internal deadline must not abort the caller');
});

test('an explicit publish deadline forwards caller cancellation to the request', async () => {
  const caller = new AbortController();
  let observedSignal;
  const publication = sendNotification({
    config,
    title: 'Build done',
    message: 'All tests pass',
    signal: caller.signal,
    timeoutMs: 1000,
    fetchImpl: (_url, init) => {
      observedSignal = init.signal;
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('synthetic cancellation')), { once: true });
      });
    }
  });
  caller.abort();
  await assert.rejects(publication,
    (error) => error?.message === 'NOFAX_NTFY_PUBLISH_NETWORK' && error.deliveryState === 'ambiguous');
  assert.equal(observedSignal.aborted, true);
});

test('caller cancellation settles a direct publish even when fetch ignores abort', async () => {
  const caller = new AbortController();
  let resolveFetch;
  let observedSignal;
  const pendingFetch = new Promise((resolve) => { resolveFetch = resolve; });
  const publication = sendNotification({
    config,
    title: 'Build done',
    message: 'All tests pass',
    signal: caller.signal,
    timeoutMs: 2000,
    fetchImpl: (_url, init) => {
      observedSignal = init.signal;
      return pendingFetch;
    }
  });

  caller.abort();
  const outcome = await Promise.race([
    publication.then(() => 'sent', (error) => `${error.message}:${error.deliveryState}`),
    new Promise((resolve) => setTimeout(() => resolve('stalled'), 100))
  ]);
  resolveFetch(jsonResponse({ id: 'late-response' }));
  await publication.catch(() => {});

  assert.equal(outcome, 'NOFAX_NTFY_PUBLISH_NETWORK:ambiguous');
  assert.equal(observedSignal.aborted, true);
  assert.equal(caller.signal.aborted, true);
});

test('an already-aborted caller cannot receive a successful publish result', async () => {
  const caller = new AbortController();
  caller.abort();
  let published = 0;
  await assert.rejects(() => sendNotification({
    config,
    title: 'Build done',
    message: 'All tests pass',
    signal: caller.signal,
    timeoutMs: 2000,
    fetchImpl: async () => {
      published += 1;
      return jsonResponse({ id: 'unexpected' });
    }
  }), (error) => error?.message === 'NOFAX_NTFY_PUBLISH_NETWORK' && error.deliveryState === 'not_applied');
  assert.equal(published, 0, 'cancellation before fetch must never publish');
});

test('a caller-managed notification signal remains unchanged without an explicit deadline', async () => {
  const caller = new AbortController();
  let observedSignal;
  await sendNotification({
    config,
    title: 'Build done',
    message: 'All tests pass',
    signal: caller.signal,
    fetchImpl: async (_url, init) => {
      observedSignal = init.signal;
      return jsonResponse({ id: 'synthetic' });
    }
  });
  assert.equal(observedSignal, caller.signal);
});

test('signal-only caller cancellation settles an uncooperative publish and releases its late body', async () => {
  const caller = new AbortController();
  let finishFetch;
  let cancelled = 0;
  const publication = sendNotification({
    config, title: 'Build done', message: 'All tests pass', signal: caller.signal,
    fetchImpl: (_url, init) => {
      assert.equal(init.signal, caller.signal, 'caller-owned signal identity is preserved');
      return new Promise((resolve) => { finishFetch = resolve; });
    }
  });
  caller.abort();
  const outcome = await Promise.race([
    publication.then(() => 'sent', (error) => `${error.message}:${error.deliveryState}`),
    new Promise((resolve) => setTimeout(() => resolve('stalled'), 80))
  ]);
  assert.equal(outcome, 'NOFAX_NTFY_PUBLISH_NETWORK:ambiguous');
  finishFetch(new Response(new ReadableStream({ cancel() { cancelled += 1; } })));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(cancelled, 1);
});

test('abort during listener installation prevents a notification POST entirely', async () => {
  const caller = new AbortController();
  const addListener = caller.signal.addEventListener.bind(caller.signal);
  caller.signal.addEventListener = (...args) => {
    addListener(...args);
    caller.abort();
  };
  let published = 0;
  await assert.rejects(() => sendNotification({
    config, title: 'Build done', message: 'All tests pass',
    signal: caller.signal, timeoutMs: 1000,
    fetchImpl: async () => { published += 1; return jsonResponse({ id: 'unexpected' }); }
  }), (error) => error?.message === 'NOFAX_NTFY_PUBLISH_NETWORK' && error.deliveryState === 'not_applied');
  assert.equal(published, 0);
});

test('reentrant and same-turn caller abort cannot report confirmed notification success', async () => {
  for (const shape of ['sync', 'resolved', 'microtask']) {
    const caller = new AbortController();
    const publication = sendNotification({
      config, title: 'Build done', message: 'All tests pass',
      signal: caller.signal, timeoutMs: 1000,
      fetchImpl: () => {
        if (shape === 'microtask') {
          queueMicrotask(() => caller.abort());
          return Promise.resolve(jsonResponse({ id: 'synthetic' }));
        }
        caller.abort();
        const response = jsonResponse({ id: 'synthetic' });
        return shape === 'sync' ? response : Promise.resolve(response);
      }
    });
    await assert.rejects(publication,
      (error) => error?.message === 'NOFAX_NTFY_PUBLISH_NETWORK' && error.deliveryState === 'ambiguous',
      shape);
  }
});

test('sendNotification releases a publish body that arrives after its timeout', async () => {
  let resolveRequest;
  let signal;
  const pendingRequest = new Promise((resolve) => { resolveRequest = resolve; });
  const publication = sendNotification({
    config,
    title: 'Build done',
    message: 'All tests pass',
    timeoutMs: 20,
    fetchImpl: (_url, init) => {
      signal = init.signal;
      return pendingRequest;
    }
  });

  await assert.rejects(
    publication,
    (error) => error?.message === 'NOFAX_NTFY_PUBLISH_TIMEOUT' && error.deliveryState === 'ambiguous'
  );
  assert.equal(signal.aborted, true);

  let cancelled = 0;
  resolveRequest(new Response(new ReadableStream({ cancel() { cancelled += 1; } })));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(cancelled, 1, 'a fetch resolving after its deadline must not retain an unread body');
});

test('pollRemoteResponse releases a late response body when fetch ignores abort', async () => {
  let resolveRequest;
  let pollSignal;
  const pendingRequest = new Promise((resolve) => { resolveRequest = resolve; });
  const poll = pollRemoteResponse({
    config,
    responseTopic: 'nofax_r_synthetic_private_response_capability',
    requestId: 'synthetic-request-id',
    allowed: ['allow', 'deny'],
    kind: 'approval',
    timeoutMs: 20,
    fetchImpl: (_url, init) => {
      pollSignal = init.signal;
      return pendingRequest;
    }
  });

  assert.equal(await poll, null);
  assert.equal(pollSignal.aborted, true);
  let cancelled = 0;
  resolveRequest(new Response(new ReadableStream({ cancel() { cancelled += 1; } })));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(cancelled, 1, 'late polling responses must not retain an unread body');
});

test('pollRemoteResponse treats overdue fetch and body rejections as unanswered', async () => {
  const stall = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 45);
  const options = {
    config, responseTopic: 'nofax_r_synthetic_private_response_capability',
    requestId: 'synthetic-request-id', allowed: ['allow', 'deny'], kind: 'approval'
  };
  for (const stage of ['fetch', 'body']) {
    let signal;
    const result = await pollRemoteResponse({
      ...options, timeoutMs: 20,
      fetchImpl: async (_url, init) => {
        signal = init.signal;
        const fail = () => { stall(); throw new Error('private provider details'); };
        if (stage === 'fetch') fail();
        return new Response(new ReadableStream({ pull: fail }, { highWaterMark: 0 }));
      }
    });
    assert.equal(result, null, stage);
    assert.equal(signal.aborted, true, stage);
  }
  await assert.rejects(pollRemoteResponse({
    ...options, timeoutMs: 1000,
    fetchImpl: async () => { throw new Error('private provider details'); }
  }), /NOFAX_NTFY_POLL_NETWORK/);
});

test('pollRemoteResponse treats a status rejection completed at its deadline as unanswered', async (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const options = {
    config, responseTopic: 'nofax_r_synthetic_private_response_capability',
    requestId: 'synthetic-request-id', allowed: ['allow', 'deny'], kind: 'approval',
    timeoutMs: 1000
  };
  for (const overdue of [false, true]) {
    now = 0;
    let signal;
    let cancelled = 0;
    const poll = pollRemoteResponse({
      ...options,
      fetchImpl: async (_url, init) => {
        signal = init.signal;
        return new Response(new ReadableStream({
          cancel() {
            cancelled += 1;
            if (overdue) now = 1000;
          }
        }), { status: 503 });
      }
    });
    if (overdue) assert.equal(await poll, null);
    else await assert.rejects(poll, /^Error: NOFAX_NTFY_POLL_503$/);
    assert.equal(cancelled, 1);
    assert.equal(signal.aborted, overdue);
  }
});

test('pollRemoteResponse cancels a locked response body when reading times out', async () => {
  let cancelled = 0;
  const response = new Response(new ReadableStream({
    pull() { return new Promise(() => {}); },
    cancel() { cancelled += 1; }
  }));
  const poll = pollRemoteResponse({
    config,
    responseTopic: 'nofax_r_synthetic_private_response_capability',
    requestId: 'synthetic-request-id',
    allowed: ['allow', 'deny'],
    kind: 'approval',
    timeoutMs: 20,
    fetchImpl: async () => response
  });

  assert.equal(await poll, null, 'a stalled body must never mean approval');
  assert.equal(cancelled, 1, 'timed-out streams must be cancelled even when response.text() holds their reader');
  assert.equal(response.body.locked, false, 'timed-out streams must release the reader lock');
});

test('pollRemoteResponse cancels an unread stream after malformed UTF-8', async () => {
  let cancelled = 0;
  const requestId = 'synthetic-request-id';
  const line = JSON.stringify({
    event: 'message',
    message: JSON.stringify({ v: 1, requestId, decision: 'allow' })
  }) + '\n';
  const response = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(line));
      controller.enqueue(Uint8Array.of(0xff));
    },
    pull() { return new Promise(() => {}); },
    cancel() { cancelled += 1; }
  }));

  await assert.rejects(pollRemoteResponse({
    config,
    responseTopic: 'nofax_r_synthetic_private_response_capability',
    requestId,
    allowed: ['allow', 'deny'],
    kind: 'approval',
    timeoutMs: 1000,
    fetchImpl: async () => response
  }), /NOFAX_NTFY_POLL_NETWORK/);
  assert.equal(cancelled, 1, 'a decoding failure must cancel the unread body');
  assert.equal(response.body.locked, false, 'a decoding failure must release the reader lock');
});

test('a timed-out partial poll stream cannot return a buffered approval', async () => {
  let cancelled = 0;
  const requestId = 'synthetic-request-id';
  const line = JSON.stringify({
    event: 'message',
    message: JSON.stringify({ v: 1, requestId, decision: 'allow' })
  }) + '\n';
  const response = new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(line)); },
    pull() { return new Promise(() => {}); },
    cancel() { cancelled += 1; }
  }));

  const decision = await pollRemoteResponse({
    config,
    responseTopic: 'nofax_r_synthetic_private_response_capability',
    requestId,
    allowed: ['allow', 'deny'],
    kind: 'approval',
    timeoutMs: 20,
    fetchImpl: async () => response
  });
  assert.equal(decision, null, 'a timed-out stream is never a completed human decision');
  assert.equal(cancelled, 1);
});

test('sendNotification preserves Unicode at truncation boundaries', async () => {
  let payload;
  await sendNotification({
    config,
    title: 't'.repeat(105) + '\u{1F600}' + 'z'.repeat(30),
    message: 'm'.repeat(2185) + '\u{1F600}' + 'z'.repeat(30),
    fetchImpl: async (_url, init) => {
      payload = JSON.parse(init.body);
      return jsonResponse({ id: 'published' });
    }
  });

  assert.equal(Buffer.from(payload.title, 'utf8').toString('utf8'), payload.title);
  assert.equal(Buffer.from(payload.message, 'utf8').toString('utf8'), payload.message);
  assert.match(payload.title, /…\[truncated\]$/);
  assert.match(payload.message, /…\[truncated\]$/);
});

test('sendNotification clips approval titles and messages without splitting joined emoji', async () => {
  const joinedEmoji = '\u{1F469}\u200d\u{1F4BB}';
  let payload;
  await sendNotification({
    config,
    title: 't'.repeat(103) + joinedEmoji + 'z'.repeat(40),
    message: 'm'.repeat(2183) + joinedEmoji + 'z'.repeat(60),
    fetchImpl: async (_url, init) => {
      payload = JSON.parse(init.body);
      return jsonResponse({ id: 'synthetic' });
    }
  });

  assert.equal(payload.title, 't'.repeat(103) + '…[truncated]');
  assert.equal(payload.message, 'm'.repeat(2183) + '…[truncated]');
  assert.ok(payload.title.length <= 120);
  assert.ok(payload.message.length <= 2200);
});

test('sendNotification clips UTF-8 message bytes without splitting joined emoji', async () => {
  const joinedEmoji = '\u{1F469}\u200d\u{1F4BB}';
  let payload;
  await sendNotification({
    config,
    title: 'Unicode approval',
    message: '\u{1F600}'.repeat(1018) + joinedEmoji + '\u{1F600}'.repeat(30),
    fetchImpl: async (_url, init) => {
      payload = JSON.parse(init.body);
      return jsonResponse({ id: 'synthetic' });
    }
  });

  assert.equal(payload.message, '\u{1F600}'.repeat(1018) + '…[truncated]');
  assert.ok(Buffer.byteLength(payload.message, 'utf8') <= 4096);
});
test('requestApproval rejects invalid polling before notification publication', async () => {
  for (const pollIntervalMs of [0, -1, 0.5, NaN, Infinity, 2_147_483_648]) {
    let fetchCalls = 0;
    await assert.rejects(
      () => requestApproval({
        config,
        title: 'Permission',
        message: 'Needs a human answer',
        timeoutMs: 30,
        pollIntervalMs,
        fetchImpl: async () => { fetchCalls += 1; return jsonResponse({ id: 'unexpected' }); }
      }),
      /NOFAX_POLL_INTERVAL_INVALID/
    );
    assert.equal(fetchCalls, 0, 'invalid polling cadence must never publish');
  }
});

test('requestApproval publishes Allow/Deny HTTP actions and returns matching remote decision', async () => {
  const calls = [];
  let responseTopic;
  let requestId;
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (init.method === 'POST' && String(url) === 'https://ntfy.sh/') {
      const payload = JSON.parse(init.body);
      assert.equal(payload.actions.length, 2);
      assert.deepEqual(payload.actions.map((a) => a.label), ['Allow', 'Deny']);
      responseTopic = new URL(payload.actions[0].url).pathname.slice(1);
      requestId = JSON.parse(payload.actions[0].body).requestId;
      assert.equal(JSON.parse(payload.actions[0].body).decision, 'allow');
      assert.equal(JSON.parse(payload.actions[1].body).decision, 'deny');
      return jsonResponse({ id: 'published' });
    }
    assert.match(String(url), new RegExp(`${responseTopic}/json`));
    return jsonResponse(`{"event":"message","message":${JSON.stringify(JSON.stringify({ v: 1, requestId, decision: 'allow' }))}}\n`);
  };

  const result = await requestApproval({ config, title: 'Permission', message: 'Run npm test?', fetchImpl, sleepImpl: async () => {} });
  assert.equal(result.decision, 'allow');
  assert.match(result.requestId, /^nfx_/);
  assert.match(result.responseTopic, /^nofax_r_/);
});

test('requestApproval ignores malformed or wrong-request replies and times out without approval', async () => {
  let now = 0;
  const fetchImpl = async (url, init = {}) => {
    if (init.method === 'POST') return jsonResponse({ id: 'published' });
    return jsonResponse('{"event":"message","message":"{\\"v\\":1,\\"requestId\\":\\"wrong\\",\\"decision\\":\\"allow\\"}"}\n');
  };
  const result = await requestApproval({
    config,
    title: 'Permission',
    message: 'Dangerous action',
    fetchImpl,
    timeoutMs: 10,
    pollIntervalMs: 5,
    nowImpl: () => now,
    sleepImpl: async (ms) => { now += ms; }
  });
  assert.equal(result.decision, 'timeout');
});

test('standalone response polling cannot outlive its deadline after a wall-clock rollback', async () => {
  let wallTime = Date.parse('2026-01-01T12:00:00Z');
  let elapsed = 0;
  let polls = 0;
  const result = await waitRemoteResponse({
    config,
    responseTopic: 'nofax_r_abcdefghijklmnopqrstuvwxyz',
    requestId: 'nfx_abcdefghijklmnopqrstuvwxyz',
    allowed: ['allow', 'deny'],
    kind: 'approval',
    timeoutMs: 1000,
    pollIntervalMs: 1000,
    nowImpl: () => wallTime,
    elapsedNowImpl: () => (elapsed += 250),
    sleepImpl: async () => {},
    fetchImpl: async () => {
      polls += 1;
      if (polls > 8) throw new Error('CLOCK_ROLLBACK_UNBOUNDED_WAIT');
      wallTime -= 60_000;
      return jsonResponse('');
    }
  });
  assert.equal(result, null, 'no human response must remain unapproved');
  assert.ok(polls > 0 && polls <= 4, 'elapsed deadline must cap the total polls');
});

test('direct response waits reject decisions arriving at or after the deadline', async () => {
  const requestId = 'nfx_abcdefghijklmnopqrstuvwxyz';
  const event = JSON.stringify({
    event: 'message',
    message: JSON.stringify({ v: 1, requestId, decision: 'allow' })
  });
  for (const deliveredAt of [9, 10, 11]) {
    let now = 0;
    const result = await waitRemoteResponse({
      config, responseTopic: 'nofax_r_abcdefghijklmnopqrstuvwxyz',
      requestId, allowed: ['allow', 'deny'], kind: 'approval',
      timeoutMs: 10, nowImpl: () => now,
      fetchImpl: async () => { now = deliveredAt; return jsonResponse(event + '\n'); },
      sleepImpl: async (ms) => { now += ms; }
    });
    assert.equal(result?.decision ?? null, deliveredAt < 10 ? 'allow' : null,
      'response delivered at ' + deliveredAt + ' ms must respect 10 ms deadline');
  }
});

test('direct response waits reject invalid deadlines and polling intervals before fetching', async () => {
  let fetches = 0;
  const options = {
    config,
    responseTopic: 'nofax_r_abcdefghijklmnopqrstuvwxyz',
    requestId: 'nfx_abcdefghijklmnopqrstuvwxyz',
    allowed: ['allow', 'deny'],
    kind: 'approval',
    fetchImpl: async () => { fetches += 1; return jsonResponse(''); }
  };
  for (const timeoutMs of [0, -1, NaN, Infinity, 2 ** 31]) {
    await assert.rejects(waitRemoteResponse({ ...options, timeoutMs }), /NOFAX_DECISION_TIMEOUT_INVALID/);
  }
  for (const pollIntervalMs of [0, -1, NaN, Infinity, 2 ** 31]) {
    await assert.rejects(waitRemoteResponse({ ...options, timeoutMs: 2000, pollIntervalMs }), /NOFAX_POLL_INTERVAL_INVALID/);
  }
  assert.equal(fetches, 0);
});

test('direct polls keep the original decision authority while transport is pending', async () => {
  const requestId = 'nfx_abcdefghijklmnopqrstuvwxyz';
  const event = (decision) => JSON.stringify({
    event: 'message', message: JSON.stringify({ v: 1, requestId, decision })
  }) + '\n';
  for (const [initial, replacement, expected] of [
    ['deny', 'allow', null],
    ['allow', 'deny', 'allow']
  ]) {
    const allowed = [initial];
    const result = await pollRemoteResponse({
      config, responseTopic: 'nofax_r_abcdefghijklmnopqrstuvwxyz', requestId,
      allowed, kind: 'approval', timeoutMs: 1000,
      fetchImpl: async () => {
        allowed[0] = replacement;
        return jsonResponse(event('allow'));
      }
    });
    assert.equal(result?.decision ?? null, expected);
  }
});

test('poll authority snapshots do not turn inherited or oversized options into valid decisions', async () => {
  const requestId = 'nfx_abcdefghijklmnopqrstuvwxyz';
  const inherited = new Array(1);
  Object.setPrototypeOf(inherited, { 0: 'allow' });
  for (const allowed of [inherited, ['allow', 'deny', 'refine', 'extra']]) {
    const result = await pollRemoteResponse({
      config, responseTopic: 'nofax_r_abcdefghijklmnopqrstuvwxyz', requestId,
      allowed, kind: 'approval', timeoutMs: 1000,
      fetchImpl: async () => {
        allowed.length = 1;
        allowed[0] = 'allow';
        return jsonResponse(JSON.stringify({
          event: 'message', message: JSON.stringify({ v: 1, requestId, decision: 'allow' })
        }) + '\n');
      }
    });
    assert.equal(result, null);
  }
});

test('direct polls reject accessor-backed authority without reading it', async () => {
  const requestId = 'nfx_abcdefghijklmnopqrstuvwxyz';
  let reads = 0;
  const allowed = new Array(1);
  Object.defineProperty(allowed, 0, { get() { reads += 1; return 'allow'; } });
  const result = await pollRemoteResponse({
    config, responseTopic: 'nofax_r_abcdefghijklmnopqrstuvwxyz', requestId,
    allowed, kind: 'approval', timeoutMs: 1000,
    fetchImpl: async () => jsonResponse(JSON.stringify({
      event: 'message', message: JSON.stringify({ v: 1, requestId, decision: 'allow' })
    }) + '\n')
  });
  assert.equal(result, null);
  assert.equal(reads, 0);
});

test('direct response waits pin their destination and authority across poll intervals', async () => {
  const mutable = { ...config };
  const allowed = ['deny'];
  const requestId = 'nfx_abcdefghijklmnopqrstuvwxyz';
  const responseTopic = 'nofax_r_abcdefghijklmnopqrstuvwxyz';
  const calls = [];
  let now = 0;
  const event = (decision) => JSON.stringify({
    event: 'message', message: JSON.stringify({ v: 1, requestId, decision })
  }) + '\n';
  const result = await waitRemoteResponse({
    config: mutable, responseTopic, requestId, allowed, kind: 'approval',
    timeoutMs: 1000, pollIntervalMs: 10, nowImpl: () => now,
    sleepImpl: async (ms) => {
      mutable.server = 'https://other.example';
      allowed[0] = 'allow';
      now += ms;
    },
    fetchImpl: async (url) => {
      calls.push(url);
      return jsonResponse(calls.length === 1 ? '' : event('allow') + event('deny'));
    }
  });
  assert.equal(result?.decision, 'deny');
  assert.deepEqual(calls, Array(2).fill(`${config.server}/${responseTopic}/json?poll=1&since=all`));
});

test('requestChoice enforces ntfy three-action limit and returns a selected option', async () => {
  await assert.rejects(() => requestChoice({
    config,
    title: 'Pick',
    message: 'Choose',
    options: ['a', 'b', 'c', 'd'],
    fetchImpl: async () => jsonResponse({})
  }), /NOFAX_CHOICE_LIMIT/);

  let requestId;
  const fetchImpl = async (url, init = {}) => {
    if (init.method === 'POST') {
      const payload = JSON.parse(init.body);
      assert.deepEqual(payload.actions.map((a) => a.label), ['A', 'B', 'C']);
      requestId = JSON.parse(payload.actions[1].body).requestId;
      return jsonResponse({ id: 'published' });
    }
    return jsonResponse(`{"event":"message","message":${JSON.stringify(JSON.stringify({ v: 1, requestId, decision: 'b' }))}}\n`);
  };
  const result = await requestChoice({
    config,
    title: 'Pick',
    message: 'Choose',
    options: [
      { value: 'a', label: 'A' },
      { value: 'b', label: 'B' },
      { value: 'c', label: 'C' }
    ],
    fetchImpl,
    sleepImpl: async () => {}
  });
  assert.equal(result.decision, 'b');
});

test('blocking choices reject the timeout sentinel before any publication', async () => {
  let fetchCalls = 0;
  for (const options of [
    ['timeout'],
    [{ value: ' timeout ', label: 'Wait until deadline' }, { value: 'ship', label: 'Ship' }]
  ]) {
    await assert.rejects(() => requestChoice({
      config,
      title: 'Pick',
      message: 'Choose',
      options,
      fetchImpl: async () => { fetchCalls += 1; throw new Error('unexpected fetch'); }
    }), /NOFAX_CHOICE_TIMEOUT_RESERVED/);
  }
  assert.equal(fetchCalls, 0);
});

test('string choice options use the same validation and bounds as object choices', async () => {
  const noFetch = async () => {
    throw new Error('unexpected fetch');
  };
  await assert.rejects(() => createRemoteRequest({
    config,
    title: 'Pick',
    message: 'Choose',
    options: ['   '],
    fetchImpl: noFetch
  }), /NOFAX_CHOICE_INVALID/);
  await assert.rejects(() => createRemoteRequest({
    config,
    title: 'Pick',
    message: 'Choose',
    options: ['x'.repeat(81)],
    fetchImpl: noFetch
  }), /NOFAX_CHOICE_INVALID/);

  const value = 'x'.repeat(40);
  let payload;
  const remote = await createRemoteRequest({
    config,
    title: 'Pick',
    message: 'Choose',
    options: [`  ${value}  `],
    fetchImpl: async (_url, init) => {
      payload = JSON.parse(init.body);
      return jsonResponse({ id: 'published' });
    }
  });
  assert.deepEqual(remote.allowed, [value]);
  assert.equal(payload.actions[0].label, `${value.slice(0, 31)}…`);
  assert.equal(JSON.parse(payload.actions[0].body).decision, value);
});

test('sparse choice arrays fail validation before persistence or notification delivery', async () => {
  const sparse = ['ship'];
  sparse.length = 2;
  const inherited = new Array(1);
  Object.setPrototypeOf(inherited, Object.assign(Object.create(Array.prototype), { 0: 'ship' }));
  let sideEffects = 0;
  for (const options of [new Array(1), sparse, [, 'hold'], inherited]) {
    assert.throws(() => normalizeOptions(options), /NOFAX_CHOICE_INVALID/);
    await assert.rejects(() => createRemoteRequest({
      config,
      title: 'Pick',
      message: 'Choose',
      options,
      beforePublish: async () => { sideEffects += 1; },
      fetchImpl: async () => { sideEffects += 1; return jsonResponse({}); }
    }), /NOFAX_CHOICE_INVALID/);
  }
  assert.equal(sideEffects, 0);
  assert.deepEqual(normalizeOptions(['ship', { value: 'hold', label: 'Hold' }]), [
    { value: 'ship', label: 'ship' },
    { value: 'hold', label: 'Hold' }
  ]);
});

test('choice authority rejects accessors and inherited fields before publication', async () => {
  let getterCalls = 0;
  let sideEffects = 0;
  const getter = () => { getterCalls += 1; return 'ship'; };
  const indexed = [];
  Object.defineProperty(indexed, 0, { get: getter });
  const cases = [
    indexed,
    [{ get value() { return getter(); }, label: 'Ship' }],
    [{ value: 'ship', get label() { return getter(); } }],
    [Object.create({ value: 'ship', label: 'Ship' })]
  ];
  for (const options of cases) {
    assert.throws(() => normalizeOptions(options), /NOFAX_CHOICE_INVALID/);
    await assert.rejects(() => createRemoteRequest({
      config, title: 'Pick', message: 'Choose', options,
      beforePublish: async () => { sideEffects += 1; },
      fetchImpl: async () => { sideEffects += 1; return jsonResponse({}); }
    }), /NOFAX_CHOICE_INVALID/);
  }
  assert.equal(getterCalls, 0);
  assert.equal(sideEffects, 0);
  assert.deepEqual(normalizeOptions([Object.freeze({ value: 'hold', label: 'Hold' })]),
    [{ value: 'hold', label: 'Hold' }]);
});

test('choice normalization and publication use only explicit indexed values', async () => {
  const options = ['hold'];
  options[Symbol.iterator] = function* () { yield 'ship'; };
  let published;
  let prepared;
  assert.deepEqual(normalizeOptions(options), [{ value: 'hold', label: 'hold' }]);
  const remote = await createRemoteRequest({
    config, title: 'Pick', message: 'Choose', options,
    beforePublish: async (value) => { prepared = value; },
    fetchImpl: async (_url, init) => {
      published = JSON.parse(init.body);
      return jsonResponse({});
    }
  });
  assert.deepEqual(remote.allowed, ['hold']);
  assert.deepEqual(prepared.allowed, ['hold']);
  assert.deepEqual(published.actions.map((action) => JSON.parse(action.body).decision), ['hold']);
});

test('long approval action labels visibly indicate clipping without changing decisions', async () => {
  const value = 'approve-reviewed-migration';
  const original = 'Approve migration after reviewing all changes';
  let payload;
  await createRemoteRequest({
    config,
    title: 'Migration approval',
    message: 'Check the complete request before deciding',
    options: [{ value, label: original }, { value: 'deny', label: 'N'.repeat(32) }],
    fetchImpl: async (_url, init) => {
      payload = JSON.parse(init.body);
      return jsonResponse({ id: 'published' });
    }
  });
  const action = payload.actions[0];
  assert.ok(action.label.endsWith('…'), 'phone must indicate an abbreviated choice label');
  assert.ok(action.label.length <= 32, 'ntfy label stays within its 32-unit bound');
  assert.equal(JSON.parse(action.body).decision, value, 'display clipping never changes the decision');
  assert.equal(payload.actions[1].label, 'N'.repeat(32), 'an exact-fit label is not marked truncated');
  assert.equal(JSON.parse(payload.actions[1].body).decision, 'deny');
});

test('ntfy rejects malformed UTF-16 choice values and labels before any side effects', async () => {
  const invalidOptions = [
    ['allow\ud800'],
    [{ value: 'allow\udc00', label: 'Allow' }],
    [{ value: 'allow', label: 'Allow\ud800' }]
  ];
  for (const options of invalidOptions) {
    let persisted = 0;
    let published = 0;
    await assert.rejects(() => createRemoteRequest({
      config,
      title: 'Pick',
      message: 'Choose',
      options,
      beforePublish: async () => { persisted += 1; },
      fetchImpl: async () => { published += 1; return jsonResponse({ id: 'unexpected' }); }
    }), /NOFAX_CHOICE_INVALID/);
    assert.equal(persisted, 0, 'malformed choice must not persist an approval');
    assert.equal(published, 0, 'malformed choice must not be sent to ntfy');
  }
});

test('choice transport rejects labels without visible content before publishing or persisting', async () => {
  let sideEffects = 0;
  for (const label of ['\u200d', '\u200e', '\u0301', `${'\u200e'.repeat(6)}Ship`]) {
    await assert.rejects(() => createRemoteRequest({
      config,
      title: 'Pick',
      message: 'Choose',
      options: [{ value: 'allow', label }],
      beforePublish: async () => { sideEffects += 1; },
      fetchImpl: async () => { sideEffects += 1; return jsonResponse({}); }
    }), /NOFAX_CHOICE_INVALID/);
  }
  assert.equal(sideEffects, 0);
});

test('choice transport rejects blank filler-only labels and clipped filler prefixes', async () => {
  const fillers = ['\u115f', '\u1160', '\u2800', '\u3164', '\uffa0'];
  const invalid = [
    ...fillers,
    fillers.join(''),
    '\u3164'.repeat(6) + 'Ship',
    '\u2800'.repeat(6) + 'Deny',
    '\u3164\u0301'
  ];
  for (const label of invalid) {
    for (const options of [[label], [{ value: 'ship', label }]]) {
      let persisted = 0;
      let published = 0;
      await assert.rejects(() => createRemoteRequest({
        config,
        title: 'Pick',
        message: 'Choose',
        options,
        beforePublish: async () => { persisted += 1; },
        fetchImpl: async () => { published += 1; return jsonResponse({ id: 'unexpected' }); }
      }), /NOFAX_CHOICE_INVALID/);
      assert.equal(persisted, 0);
      assert.equal(published, 0);
    }
  }
});

test('choice transport keeps visible filler escapes alongside meaningful content', async () => {
  for (const filler of ['\u115f', '\u1160', '\u2800', '\u3164', '\uffa0']) {
    let payload;
    const value = 'Ship' + filler;
    const remote = await createRemoteRequest({
      config,
      title: 'Pick',
      message: 'Choose',
      options: [value],
      fetchImpl: async (_url, init) => {
        payload = JSON.parse(init.body);
        return jsonResponse({ id: 'synthetic' });
      }
    });
    assert.deepEqual(remote.allowed, [value]);
    assert.equal(payload.actions[0].label, 'Ship\\u' + filler.codePointAt(0).toString(16).padStart(4, '0'));
    assert.equal(JSON.parse(payload.actions[0].body).decision, value);
  }
});

test('choice labels expose otherwise invisible Unicode code points without changing decision authority', async () => {
  for (const point of [0x17b4, 0x17b5, 0x180b, 0x180c, 0x180d, 0x180f, 0xfff0, 0xe0002]) {
    const invisible = String.fromCodePoint(point);
    const value = 'Approve' + invisible;
    const escaped = point <= 0xffff
      ? '\\u' + point.toString(16).padStart(4, '0')
      : '\\u{' + point.toString(16) + '}';
    let payload;
    const remote = await createRemoteRequest({
      config,
      title: 'Pick',
      message: 'Choose',
      options: ['Approve', value],
      fetchImpl: async (_url, init) => {
        payload = JSON.parse(init.body);
        return jsonResponse({ id: 'synthetic' });
      }
    });
    assert.equal(payload.actions[0].label, 'Approve');
    assert.equal(payload.actions[1].label, 'Approve' + escaped);
    assert.deepEqual(remote.allowed, ['Approve', value]);
    assert.equal(JSON.parse(payload.actions[1].body).decision, value);
    assert.throws(() => normalizeOptions([invisible]), /NOFAX_CHOICE_INVALID/);
    assert.throws(() => normalizeOptions([
      { value: 'one', label: value },
      { value: 'two', label: 'Approve' + escaped }
    ]), /NOFAX_CHOICE_DUPLICATE/);
  }
});

test('choice labels may consist entirely of a visible joined emoji', async () => {
  let payload;
  await createRemoteRequest({
    config,
    title: 'Pick',
    message: 'Choose',
    options: [{ value: 'developer', label: '👩‍💻' }, { value: 'developer-modified', label: '👩🏽‍💻' }],
    fetchImpl: async (_url, init) => {
      payload = JSON.parse(init.body);
      return jsonResponse({ id: 'published' });
    }
  });
  assert.equal(payload.actions[0].label, '👩‍💻');
  assert.equal(payload.actions[1].label, '👩🏽‍💻');
});

test('choice labels preserve Unicode at the ntfy visible-label boundary', async () => {
  let payload;
  const label = `${'A'.repeat(31)}😀-tail`;
  await createRemoteRequest({
    config,
    title: 'Pick',
    message: 'Choose',
    options: [{ value: 'ship', label }],
    fetchImpl: async (_url, init) => {
      payload = JSON.parse(init.body);
      return jsonResponse({ id: 'published' });
    }
  });

  assert.equal(payload.actions[0].label, `${'A'.repeat(31)}…`);
  assert.equal(Buffer.from(payload.actions[0].label, 'utf8').toString('utf8'), payload.actions[0].label);
});

test('phone choice clipping never splits an emoji grapheme or changes its decision', async () => {
  const joinedEmoji = '\u{1f469}\u200d\u{1f4bb}';
  const flagEmoji = '\u{1f1f8}\u{1f1ee}';
  const options = [
    { value: 'joined', label: `${'A'.repeat(28)}${joinedEmoji}` },
    { value: 'flag', label: `${'B'.repeat(29)}${flagEmoji}` },
    { value: 'fit', label: `${'C'.repeat(27)}${joinedEmoji}` }
  ];
  let payload;
  const remote = await createRemoteRequest({
    config,
    title: 'Pick',
    message: 'Choose',
    options,
    fetchImpl: async (_url, init) => {
      payload = JSON.parse(init.body);
      return jsonResponse({ id: 'synthetic' });
    }
  });
  assert.deepEqual(remote.allowed, ['joined', 'flag', 'fit']);
  assert.deepEqual(payload.actions.map((action) => action.label), [
    `${'A'.repeat(28)}…`,
    `${'B'.repeat(29)}…`,
    `${'C'.repeat(27)}${joinedEmoji}`
  ]);
  assert.deepEqual(payload.actions.map((action) => JSON.parse(action.body).decision), remote.allowed);
  assert.ok(payload.actions.every((action) => action.label.length <= 32));
});

test('phone choice labels expose non-ASCII Unicode spaces without changing decisions or notification prose', async () => {
  const unusualSpaces = [
    '\u00a0', '\u1680', '\u2000', '\u2001', '\u2002', '\u2003',
    '\u2004', '\u2005', '\u2006', '\u2007', '\u2008', '\u2009',
    '\u200a', '\u202f', '\u205f', '\u3000'
  ];
  for (const space of unusualSpaces) {
    let payload;
    const remote = await createRemoteRequest({
      config,
      title: `Review${space}now`,
      message: `Status${space}awaiting`,
      options: [
        { value: 'deny', label: 'Deny' },
        { value: 'review', label: `D${space}eny` }
      ],
      fetchImpl: async (_url, init) => {
        payload = JSON.parse(init.body);
        return jsonResponse({ id: 'synthetic' });
      }
    });
    const escape = `\\u${space.codePointAt(0).toString(16).padStart(4, '0')}`;
    assert.deepEqual(payload.actions.map((action) => action.label), ['Deny', `D${escape}eny`]);
    assert.deepEqual(payload.actions.map((action) => JSON.parse(action.body).decision), ['deny', 'review']);
    assert.deepEqual(remote.allowed, ['deny', 'review']);
    assert.equal(payload.title, `Review${space}now`);
    assert.equal(payload.message, `Status${space}awaiting`);
    assert.ok(payload.actions.every((action) => action.label.length <= 32));
  }
});

test('phone choice labels expose hidden Unicode tags but keep genuine emoji tag flags', async () => {
  for (const codePoint of [0xe0061, 0xe007f, 0xe0001]) {
    const hidden = String.fromCodePoint(codePoint);
    let payload;
    const remote = await createRemoteRequest({
      config,
      title: 'Review',
      message: 'Choose carefully',
      options: [
        { value: 'deny', label: 'Deny' },
        { value: 'review', label: `De${hidden}ny` }
      ],
      fetchImpl: async (_url, init) => {
        payload = JSON.parse(init.body);
        return jsonResponse({ id: 'synthetic' });
      }
    });
    assert.deepEqual(payload.actions.map((action) => action.label), [
      'Deny', `De\\u{${codePoint.toString(16)}}ny`
    ]);
    assert.deepEqual(payload.actions.map((action) => JSON.parse(action.body).decision), ['deny', 'review']);
    assert.deepEqual(remote.allowed, ['deny', 'review']);
    assert.ok(payload.actions.every((action) => action.label.length <= 32));
  }

  const englandFlag = String.fromCodePoint(0x1f3f4, 0xe0067, 0xe0062, 0xe0065, 0xe006e, 0xe0067, 0xe007f);
  let flagPayload;
  await createRemoteRequest({
    config,
    title: 'Review',
    message: `Flag ${englandFlag}`,
    options: [{ value: 'flag', label: `Review ${englandFlag}` }],
    fetchImpl: async (_url, init) => {
      flagPayload = JSON.parse(init.body);
      return jsonResponse({ id: 'synthetic' });
    }
  });
  assert.equal(flagPayload.actions[0].label, `Review ${englandFlag}`);
  assert.equal(flagPayload.message, `Flag ${englandFlag}`);
  assert.equal(JSON.parse(flagPayload.actions[0].body).decision, 'flag');
});

test('phone choice labels expose supplementary variation selectors without changing decisions', async () => {
  for (const codePoint of [0xe0100, 0xe0101, 0xe01ef]) {
    const selector = String.fromCodePoint(codePoint);
    let payload;
    const remote = await createRemoteRequest({
      config,
      title: 'Review',
      message: `Choice De${selector}ny is synthetic`,
      options: [
        { value: 'deny', label: 'Deny' },
        { value: 'review', label: `De${selector}ny` }
      ],
      fetchImpl: async (_url, init) => {
        payload = JSON.parse(init.body);
        return jsonResponse({ id: 'synthetic' });
      }
    });
    assert.deepEqual(payload.actions.map((action) => action.label), [
      'Deny', `De\\u{${codePoint.toString(16)}}ny`
    ]);
    assert.deepEqual(payload.actions.map((action) => JSON.parse(action.body).decision), ['deny', 'review']);
    assert.deepEqual(remote.allowed, ['deny', 'review']);
    assert.equal(payload.message, 'Choice De\\u{' + codePoint.toString(16) + '}ny is synthetic');
    assert.ok(payload.actions.every((action) => action.label.length <= 32));
  }
});

test('ntfy choice action labels visibly escape control and bidi characters without changing decisions', async () => {
  let payload;
  await createRemoteRequest({
    config,
    title: 'Pick',
    message: 'Choose',
    options: [{ value: 'ship', label: 'Ship\u202e\nNow\u001b[2J' }],
    fetchImpl: async (_url, init) => {
      payload = JSON.parse(init.body);
      return jsonResponse({ id: 'published' });
    }
  });
  assert.equal(payload.actions[0].label, 'Ship\\u202e\\u000aNow\\u001b[2J');
  assert.equal(JSON.parse(payload.actions[0].body).decision, 'ship');
  assert.ok(payload.actions[0].label.length <= 32);
  assert.doesNotMatch(payload.actions[0].label, /[\x00-\x1f\u202a-\u202e\u2066-\u2069]/u);
});

test('choice transport rejects options that collapse to the same visible label', async () => {
  let fetchCalls = 0;
  await assert.rejects(() => createRemoteRequest({
    config,
    title: 'Pick',
    message: 'Choose',
    options: [
      { value: 'one', label: `${'A'.repeat(32)}-one` },
      { value: 'two', label: `${'A'.repeat(32)}-two` }
    ],
    fetchImpl: async () => {
      fetchCalls += 1;
      return jsonResponse({ id: 'unexpected' });
    }
  }), /NOFAX_CHOICE_DUPLICATE/);
  assert.equal(fetchCalls, 0);
});

test('choice transport rejects canonically equivalent visible labels before side effects', async () => {
  let persisted = 0;
  let published = 0;
  await assert.rejects(() => createRemoteRequest({
    config,
    title: 'Pick',
    message: 'Choose',
    options: [
      { value: 'deny', label: 'Caf\u00e9' },
      { value: 'allow', label: 'Cafe\u0301' }
    ],
    beforePublish: async () => { persisted += 1; },
    fetchImpl: async () => { published += 1; return jsonResponse({ id: 'unexpected' }); }
  }), /NOFAX_CHOICE_DUPLICATE/);
  assert.equal(persisted, 0);
  assert.equal(published, 0);
});

test('choice transport rejects compatibility-equivalent visible labels before side effects', async () => {
  let persisted = 0;
  let published = 0;
  await assert.rejects(() => createRemoteRequest({
    config,
    title: 'Pick',
    message: 'Choose',
    options: [
      { value: 'deny', label: 'Allow' },
      { value: 'allow', label: '\uff21\uff4c\uff4c\uff4f\uff57' }
    ],
    beforePublish: async () => { persisted += 1; },
    fetchImpl: async () => { published += 1; return jsonResponse({ id: 'unexpected' }); }
  }), /NOFAX_CHOICE_DUPLICATE/);
  assert.equal(persisted, 0);
  assert.equal(published, 0);
});

test('choice transport rejects emoji presentation variants with identical fallback labels', async () => {
  for (const [first, second] of [
    ['Review \u2764', 'Review \u2764\ufe0f'],
    ['Review \u2764\ufe0e', 'Review \u2764\ufe0f'],
    ['Pick 1\u20e3', 'Pick 1\ufe0f\u20e3'],
    ['Review \u2764\ufe0f later', 'Review \u2764 later']
  ]) {
    let persisted = 0;
    let published = 0;
    await assert.rejects(() => createRemoteRequest({
      config,
      title: 'Pick',
      message: 'Choose',
      options: [{ value: 'first', label: first }, { value: 'second', label: second }],
      beforePublish: async () => { persisted += 1; },
      fetchImpl: async () => { published += 1; return jsonResponse({ id: 'unexpected' }); }
    }), /NOFAX_CHOICE_DUPLICATE/);
    assert.equal(persisted, 0);
    assert.equal(published, 0);
  }
  const distinct = [
    { value: 'first', label: 'Review \u2764\ufe0f' },
    { value: 'second', label: 'Review \u2b50\ufe0f' }
  ];
  assert.deepEqual(normalizeOptions(distinct), distinct);
});

test('choice transport rejects emoji joiner sequences with identical unjoined fallback labels', async () => {
  for (const [first, second] of [
    ['Review \u{1f469}\u200d\u{1f4bb}', 'Review \u{1f469}\u{1f4bb}'],
    ['Pick \u{1f436}\u{1f431}', 'Pick \u{1f436}\u200d\u{1f431}'],
    ['Review \u2764\ufe0f\u200d\u{1f525}', 'Review \u2764\u{1f525}']
  ]) {
    let persisted = 0;
    let published = 0;
    await assert.rejects(() => createRemoteRequest({
      config,
      title: 'Pick',
      message: 'Choose',
      options: [{ value: 'first', label: first }, { value: 'second', label: second }],
      beforePublish: async () => { persisted += 1; },
      fetchImpl: async () => { published += 1; return jsonResponse({ id: 'unexpected' }); }
    }), /NOFAX_CHOICE_DUPLICATE/);
    assert.equal(persisted, 0);
    assert.equal(published, 0);
  }
  const distinct = [
    { value: 'first', label: 'Review \u{1f469}\u200d\u{1f4bb}' },
    { value: 'second', label: 'Review \u{1f469}\u200d\u{1f52c}' }
  ];
  assert.deepEqual(normalizeOptions(distinct), distinct);
});

test('choice transport rejects Unicode tag flags indistinguishable on tag-unaware phones', async () => {
  const flag = (...tags) => String.fromCodePoint(0x1f3f4, ...[...tags].map((tag) =>
    0xe0000 + tag.codePointAt(0)), 0xe007f);
  for (const [first, second] of [
    [flag('x'), flag('y')], // Complete but invalid one-letter subdivision flags.
    [flag('gbeng'), flag('gbsct')] // Genuine emoji flags also collapse to the black flag.
  ]) {
    let persisted = 0;
    let published = 0;
    await assert.rejects(() => createRemoteRequest({
      config,
      title: 'Pick',
      message: 'Choose',
      options: [
        { value: 'deny', label: first },
        { value: 'review', label: second }
      ],
      beforePublish: async () => { persisted += 1; },
      fetchImpl: async () => { published += 1; return jsonResponse({ id: 'unexpected' }); }
    }), /NOFAX_CHOICE_DUPLICATE/);
    assert.equal(persisted, 0);
    assert.equal(published, 0);
  }
});

test('phone choice labels show unsupported emoji tag codes without changing decisions', async () => {
  const tagFlag = (code) => String.fromCodePoint(0x1f3f4,
    ...[...code].map((letter) => 0xe0000 + letter.codePointAt(0)), 0xe007f);

  for (const code of ['x', 'notreal', 'usca']) {
    let payload;
    let persisted = 0;
    const remote = await createRemoteRequest({
      config,
      title: 'Review',
      message: 'Choose carefully',
      options: [{ value: 'review', label: `Review ${tagFlag(code)}` }],
      beforePublish: async () => { persisted += 1; },
      fetchImpl: async (_url, init) => {
        payload = JSON.parse(init.body);
        return jsonResponse({ id: 'synthetic' });
      }
    });
    assert.equal(payload.actions[0].label, `Review \u{1f3f4}[tag:${code}]`);
    assert.ok(payload.actions[0].label.length <= 32);
    assert.doesNotMatch(payload.actions[0].label, /[\u{e0061}-\u{e007f}]/u);
    assert.equal(JSON.parse(payload.actions[0].body).decision, 'review');
    assert.deepEqual(remote.allowed, ['review']);
    assert.equal(persisted, 1);
  }

  // The three RGI subdivision flags keep their real emoji presentation.
  for (const code of ['gbeng', 'gbsct', 'gbwls']) {
    let payload;
    await createRemoteRequest({
      config,
      title: 'Review',
      message: 'Choose carefully',
      options: [{ value: 'review', label: `Review ${tagFlag(code)}` }],
      fetchImpl: async (_url, init) => {
        payload = JSON.parse(init.body);
        return jsonResponse({ id: 'synthetic' });
      }
    });
    assert.equal(payload.actions[0].label, `Review ${tagFlag(code)}`);
    assert.equal(JSON.parse(payload.actions[0].body).decision, 'review');
  }
});

test('choice transport rejects rendered and position-correct fallback caption collisions', async () => {
  const flag = String.fromCodePoint(0x1f3f4, 0xe0078, 0xe007f);
  const black = '\u{1f3f4}';
  const literal = black + '[tag:x]';
  for (const [first, second] of [
    [flag, literal],
    [literal, flag],
    [literal + flag, literal + black],
    [literal + black, literal + flag],
    [flag + literal, black + literal],
    [black + literal, flag + literal]
  ]) {
    let persisted = 0;
    let published = 0;
    await assert.rejects(() => createRemoteRequest({
      config,
      title: 'Pick',
      message: 'Choose',
      options: [{ value: 'first', label: first }, { value: 'second', label: second }],
      beforePublish: async () => { persisted += 1; },
      fetchImpl: async () => { published += 1; return jsonResponse({ id: 'unexpected' }); }
    }), /NOFAX_CHOICE_DUPLICATE/);
    assert.equal(persisted, 0);
    assert.equal(published, 0);
  }
});

test('choice transport preserves literal captions at their original positions', async () => {
  const flag = String.fromCodePoint(0x1f3f4, 0xe0078, 0xe007f);
  const black = '\u{1f3f4}';
  const literal = black + '[tag:x]';
  for (const [first, second, expected] of [
    [literal + flag, black + literal, [literal + literal, black + literal]],
    [black + literal, literal + flag, [black + literal, literal + literal]],
    [literal + 'A'.repeat(22) + flag, black + 'A'.repeat(22) + '\u2026',
      [literal + 'A'.repeat(22) + '\u2026', black + 'A'.repeat(22) + '\u2026']]
  ]) {
    const options = [{ value: 'first', label: first }, { value: 'second', label: second }];
    const normalized = normalizeOptions(options);
    // CLI and MCP prevalidate before the transport normalizes again.
    assert.deepEqual(normalized, expected.map((label, index) => ({ value: options[index].value, label })));
    assert.deepEqual(normalizeOptions(normalized), normalized);
    let payload;
    const remote = await createRemoteRequest({
      config,
      title: 'Pick',
      message: 'Choose',
      options,
      fetchImpl: async (_url, init) => {
        payload = JSON.parse(init.body);
        return jsonResponse({ id: 'synthetic' });
      }
    });
    assert.deepEqual(payload.actions.map(({ label }) => label), expected);
    assert.deepEqual(payload.actions.map(({ body }) => JSON.parse(body).decision), ['first', 'second']);
    assert.deepEqual(remote.allowed, ['first', 'second']);
  }
});

test('literal visible flag-code captions remain distinguishable phone choices', async () => {
  let payload;
  await createRemoteRequest({
    config,
    title: 'Pick',
    message: 'Two explicit captions',
    options: [
      { value: 'first', label: '\u{1f3f4}[tag:x]' },
      { value: 'second', label: '\u{1f3f4}[tag:y]' }
    ],
    fetchImpl: async (_url, init) => {
      payload = JSON.parse(init.body);
      return jsonResponse({ id: 'synthetic' });
    }
  });
  assert.deepEqual(payload.actions.map(({ label }) => label),
    ['\u{1f3f4}[tag:x]', '\u{1f3f4}[tag:y]']);
  assert.deepEqual(payload.actions.map(({ body }) => JSON.parse(body).decision),
    ['first', 'second']);
});

test('remote requests reject non-boolean refinement authority before persistence or publication', async () => {
  for (const includeRefine of ['false', 'true', 0, 1, null, [], {}]) {
    let persisted = 0;
    let published = 0;
    const input = {
      config,
      title: 'Permission',
      message: 'Choose',
      includeRefine,
      beforePublish: async () => { persisted += 1; },
      fetchImpl: async () => { published += 1; throw new Error('unexpected fetch'); }
    };
    await assert.rejects(() => createRemoteRequest({ ...input, options: ['allow', 'deny'] }),
      /NOFAX_REFINEMENT_FLAG_INVALID/);
    await assert.rejects(() => requestApproval(input), /NOFAX_REFINEMENT_FLAG_INVALID/);
    assert.equal(persisted, 0);
    assert.equal(published, 0);
  }
});

test('choice transport rejects labels compatible with the built-in Refine action', async () => {
  let persisted = 0;
  let published = 0;
  await assert.rejects(() => createRemoteRequest({
    config,
    title: 'Pick',
    message: 'Choose',
    options: [{ value: 'allow', label: '\uff32\uff45\uff46\uff49\uff4e\uff45' }],
    includeRefine: true,
    beforePublish: async () => { persisted += 1; },
    fetchImpl: async () => { published += 1; return jsonResponse({ id: 'unexpected' }); }
  }), /NOFAX_CHOICE_DUPLICATE/);
  assert.equal(persisted, 0);
  assert.equal(published, 0);
});

test('requestChoice confirms reserved option words as choices rather than approval semantics', async () => {
  let requestId;
  const published = [];
  const fetchImpl = async (url, init = {}) => {
    if (init.method === 'POST') {
      const payload = JSON.parse(init.body);
      published.push(payload);
      if (payload.actions) requestId = JSON.parse(payload.actions[0].body).requestId;
      return jsonResponse({ id: 'published' });
    }
    return jsonResponse(`{"event":"message","message":${JSON.stringify(JSON.stringify({ v: 1, requestId, decision: 'allow' }))}}\n`);
  };

  const result = await requestChoice({
    config,
    title: 'Pick',
    message: 'Choose',
    options: [
      { value: 'allow', label: 'Use option A' },
      { value: 'ship', label: 'Ship' }
    ],
    fetchImpl,
    sleepImpl: async () => {}
  });

  assert.equal(result.decision, 'allow');
  assert.equal(published.length, 2);
  assert.match(published[1].title, /^Choice received/);
  assert.doesNotMatch(published[1].title, /Approved/);
});

test('requestChoice rejects a refinement shortcut before publishing fixed choices', async () => {
  let fetchCalls = 0;
  await assert.rejects(() => requestChoice({
    config,
    title: 'Pick',
    message: 'Choose',
    options: ['ship', 'wait'],
    includeRefine: true,
    fetchImpl: async () => { fetchCalls += 1; throw new Error('unexpected fetch'); }
  }), /NOFAX_CHOICE_REFINEMENT_UNSUPPORTED/);
  assert.equal(fetchCalls, 0);
});

test('requestChoice accepts refine as an ordinary choice value without refinement text', async () => {
  let requestId;
  let now = 0;
  const published = [];
  const fetchImpl = async (url, init = {}) => {
    if (init.method === 'POST') {
      const payload = JSON.parse(init.body);
      published.push(payload);
      if (payload.actions) requestId = JSON.parse(payload.actions[0].body).requestId;
      return jsonResponse({ id: 'published' });
    }
    return jsonResponse(`{"event":"message","message":${JSON.stringify(JSON.stringify({ v: 1, requestId, decision: 'refine' }))}}\n`);
  };

  const result = await requestChoice({
    config,
    title: 'Pick',
    message: 'Choose',
    options: [
      { value: 'refine', label: 'Refine mode' },
      { value: 'ship', label: 'Ship' }
    ],
    fetchImpl,
    timeoutMs: 10,
    pollIntervalMs: 5,
    nowImpl: () => now,
    sleepImpl: async (ms) => { now += ms; }
  });

  assert.equal(result.decision, 'refine');
  assert.equal('text' in result, false);
  assert.equal(published.length, 2);
  assert.match(published[1].title, /^Choice received/);
  assert.equal(published[1].message, 'Nofax recorded: refine');
});

test('refinement shortcut rejects a choice that reuses its reserved refine decision', async () => {
  let fetchCalls = 0;
  await assert.rejects(() => createRemoteRequest({
    config,
    title: 'Pick',
    message: 'Choose or refine',
    options: [
      { value: 'refine', label: 'Use refine mode' },
      { value: 'ship', label: 'Ship' }
    ],
    includeRefine: true,
    fetchImpl: async () => {
      fetchCalls += 1;
      return jsonResponse({ id: 'unexpected' });
    }
  }), /NOFAX_CHOICE_DUPLICATE/);
  assert.equal(fetchCalls, 0);
});

test('refinement shortcut rejects a choice with the same visible Refine label', async () => {
  let persistCalls = 0;
  let fetchCalls = 0;
  await assert.rejects(() => createRemoteRequest({
    config,
    title: 'Pick',
    message: 'Choose or refine',
    options: [
      { value: 'review', label: 'Refine' },
      { value: 'ship', label: 'Ship' }
    ],
    includeRefine: true,
    beforePublish: async () => {
      persistCalls += 1;
    },
    fetchImpl: async () => {
      fetchCalls += 1;
      return jsonResponse({ id: 'unexpected' });
    }
  }), /NOFAX_CHOICE_DUPLICATE/);
  assert.equal(persistCalls, 0);
  assert.equal(fetchCalls, 0);
});

test('non-2xx publish fails without pretending the notification was delivered', async () => {
  await assert.rejects(
    () => sendNotification({
      config,
      title: 'x',
      message: 'y',
      fetchImpl: async () => jsonResponse({ error: 'rate limited' }, 429)
    }),
    (error) => error?.message === 'NOFAX_NTFY_PUBLISH_429' && error.deliveryState === 'not_applied'
  );
});

test('network publish failure remains delivery-ambiguous', async () => {
  await assert.rejects(
    () => sendNotification({
      config,
      title: 'x',
      message: 'y',
      fetchImpl: async () => {
        throw new Error('connection lost');
      }
    }),
    (error) => error?.message === 'NOFAX_NTFY_PUBLISH_NETWORK' && error.deliveryState === 'ambiguous'
  );
});

test('server-side publish failure remains delivery-ambiguous', async () => {
  await assert.rejects(
    () => sendNotification({
      config,
      title: 'x',
      message: 'y',
      fetchImpl: async () => jsonResponse({ error: 'unavailable' }, 503)
    }),
    (error) => error?.message === 'NOFAX_NTFY_PUBLISH_503' && error.deliveryState === 'ambiguous'
  );
});


test('sendNotification retains approval context as inline ntfy UTF-8 message', async () => {
  let payload;
  await sendNotification({
    config,
    title: 'Unicode approval',
    message: '漢'.repeat(2200),
    fetchImpl: async (_url, init) => {
      payload = JSON.parse(init.body);
      return jsonResponse({ id: 'published' });
    }
  });
  assert.ok(Buffer.byteLength(payload.message, 'utf8') <= 4096, 'ntfy inline text must not become an attachment');
  assert.match(payload.message, /…\[truncated\]$/);
  assert.ok(!payload.message.includes('\uFFFD'));
});
