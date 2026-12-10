import test from 'node:test';
import assert from 'node:assert/strict';
import { handleClaudePermissionRequest } from '../src/adapters/claude.mjs';
import { handleCodexPermissionRequest } from '../src/adapters/codex.mjs';
import { handleGeminiHook, handleGeminiNotification } from '../src/adapters/gemini.mjs';

const config = { version: 1, server: 'https://ntfy.sh', topic: 'nofax_abcdefghijklmnopqrstuvwxyzABCDEF', timeoutSeconds: 300 };

const claudeInput = {
  session_id: 's1',
  cwd: '/repo',
  hook_event_name: 'PermissionRequest',
  permission_mode: 'default',
  tool_name: 'Bash',
  tool_input: { command: 'npm test', password: 'hidden' },
  permission_suggestions: []
};

const codexInput = {
  session_id: 's2',
  turn_id: 't1',
  cwd: '/repo',
  hook_event_name: 'PermissionRequest',
  model: 'gpt-5',
  permission_mode: 'default',
  transcript_path: null,
  tool_name: 'Bash',
  tool_input: { command: 'npm test' }
};

test('Claude adapter maps remote allow and deny into native PermissionRequest output', async () => {
  const seen = [];
  const allow = await handleClaudePermissionRequest(claudeInput, {
    config,
    requestApprovalImpl: async (request) => { seen.push(request); return { decision: 'allow' }; }
  });
  assert.deepEqual(allow, {
    hookSpecificOutput: {
      hookEventName: 'PermissionRequest',
      decision: { behavior: 'allow' }
    }
  });
  assert.doesNotMatch(seen[0].message, /hidden/);

  const deny = await handleClaudePermissionRequest(claudeInput, {
    config,
    requestApprovalImpl: async () => ({ decision: 'deny' })
  });
  assert.equal(deny.hookSpecificOutput.decision.behavior, 'deny');
  assert.match(deny.hookSpecificOutput.decision.message, /Nofax/);
});

test('Claude adapter returns no decision on timeout or transport failure', async () => {
  assert.equal(await handleClaudePermissionRequest(claudeInput, {
    config,
    requestApprovalImpl: async () => ({ decision: 'timeout' })
  }), null);
  const errors = [];
  assert.equal(await handleClaudePermissionRequest(claudeInput, {
    config,
    requestApprovalImpl: async () => { throw new Error('offline'); },
    onError: (error) => errors.push(error.message)
  }), null);
  assert.deepEqual(errors, ['offline']);
});

test('Codex adapter emits only currently supported decision fields', async () => {
  const allow = await handleCodexPermissionRequest(codexInput, {
    config,
    requestApprovalImpl: async () => ({ decision: 'allow' })
  });
  assert.deepEqual(allow, {
    hookSpecificOutput: {
      hookEventName: 'PermissionRequest',
      decision: { behavior: 'allow' }
    }
  });
  const decision = allow.hookSpecificOutput.decision;
  assert.equal('updatedInput' in decision, false);
  assert.equal('updatedPermissions' in decision, false);
  assert.equal('interrupt' in decision, false);
});

test('Codex adapter denies cleanly and falls back natively on timeout', async () => {
  const deny = await handleCodexPermissionRequest(codexInput, {
    config,
    requestApprovalImpl: async () => ({ decision: 'deny' })
  });
  assert.deepEqual(deny.hookSpecificOutput.decision, {
    behavior: 'deny',
    message: 'Denied remotely via Nofax.'
  });
  assert.equal(await handleCodexPermissionRequest(codexInput, {
    config,
    requestApprovalImpl: async () => ({ decision: 'timeout' })
  }), null);
});

test('adapters reject the wrong hook event type', async () => {
  await assert.rejects(() => handleClaudePermissionRequest({ ...claudeInput, hook_event_name: 'Stop' }, { config }), /NOFAX_CLAUDE_EVENT/);
  await assert.rejects(() => handleCodexPermissionRequest({ ...codexInput, hook_event_name: 'Stop' }, { config }), /NOFAX_CODEX_EVENT/);
});

test('permission adapters require an own data-property decision in the approval result', async () => {
  const cases = [
    [handleClaudePermissionRequest, claudeInput, null],
    [handleCodexPermissionRequest, codexInput, null],
    [handleGeminiHook, { ...codexInput, hook_event_name: 'BeforeTool' }, { decision: 'ask' }]
  ];
  let getterReads = 0;
  for (const [handler, input, fallback] of cases) {
    for (const decision of ['allow', 'deny']) {
      const accessor = Object.defineProperty({}, 'decision', {
        get() { getterReads += 1; return decision; }
      });
      const invalid = [Object.create({ decision }), accessor, Object.assign([], { decision })];
      for (const result of invalid) {
        assert.deepEqual(await handler(input, {
          config,
          requestApprovalImpl: async () => result
        }), fallback);
      }
      const explicit = Object.assign(Object.create(null), { decision });
      const result = await handler(input, { config, requestApprovalImpl: async () => explicit });
      assert.equal(result.hookSpecificOutput?.decision.behavior ?? result.decision, decision);
    }
  }
  assert.equal(getterReads, 0);
});

test('permission adapters reject blank or malformed tool names without requesting approval', async () => {
  const cases = [
    [handleClaudePermissionRequest, claudeInput, /NOFAX_CLAUDE_TOOL/],
    [handleCodexPermissionRequest, codexInput, /NOFAX_CODEX_TOOL/],
    [handleGeminiHook, { hook_event_name: 'BeforeTool' }, /NOFAX_GEMINI_TOOL/]
  ];
  let approvals = 0;
  for (const [handler, input, error] of cases) {
    for (const tool_name of ['', ' \t\r\n', '\u00a0\u3000', '\ud800',
      '\u200b', '\u2800', '\u115f\u1160\u3164\uffa0', '\u0000\u007f',
      '\ufff9\ufffa\ufffb', ' \u200b\u2800\t']) {
      await assert.rejects(() => handler({ ...input, tool_name }, {
        config,
        requestApprovalImpl: async () => { approvals += 1; return { decision: 'allow' }; }
      }), error);
    }
  }
  assert.equal(approvals, 0);
});

test('permission adapters preserve meaningful tool names with visible control diagnostics', async () => {
  const cases = [
    [handleClaudePermissionRequest, claudeInput],
    [handleCodexPermissionRequest, codexInput],
    [handleGeminiHook, { hook_event_name: 'BeforeTool' }]
  ];
  for (const [handler, input] of cases) {
    const seen = [];
    await handler({ ...input, tool_name: 'Bash\u200b' }, {
      config,
      requestApprovalImpl: async (request) => { seen.push(request); return { decision: 'deny' }; }
    });
    assert.equal(seen.length, 1);
    assert.ok(seen[0].title.includes('Bash\\u200b'));
    assert.ok(seen[0].message.includes('Bash\\u200b'));
  }
});

test('permission adapters reject inherited or accessor-backed approval context without reading getters', async () => {
  const cases = [
    [handleClaudePermissionRequest, claudeInput, 'CLAUDE'],
    [handleCodexPermissionRequest, codexInput, 'CODEX'],
    [handleGeminiHook, { ...codexInput, hook_event_name: 'BeforeTool' }, 'GEMINI']
  ];
  let getterReads = 0;
  let approvals = 0;
  const options = { config, requestApprovalImpl: async () => { approvals += 1; return { decision: 'allow' }; } };
  for (const [handler, input, adapter] of cases) {
    for (const [field, suffix] of [['hook_event_name', 'EVENT'], ['tool_name', 'TOOL'], ['cwd', 'CONTEXT'], ['tool_input', 'CONTEXT']]) {
      const inherited = { ...input };
      delete inherited[field];
      Object.setPrototypeOf(inherited, { [field]: input[field] });
      const accessor = { ...input };
      Object.defineProperty(accessor, field, { get() { getterReads += 1; return input[field]; } });
      const error = new RegExp(`NOFAX_${adapter}_${suffix}`);
      await assert.rejects(() => handler(inherited, options), error);
      await assert.rejects(() => handler(accessor, options), error);
    }
  }
  assert.equal(getterReads, 0);
  assert.equal(approvals, 0);
});

test('permission adapters accept own data fields on null-prototype hook envelopes', async () => {
  const cases = [
    [handleClaudePermissionRequest, claudeInput],
    [handleCodexPermissionRequest, codexInput],
    [handleGeminiHook, { ...codexInput, hook_event_name: 'BeforeTool' }]
  ];
  for (const [handler, input] of cases) {
    const seen = [];
    await handler(Object.assign(Object.create(null), input), {
      config,
      requestApprovalImpl: async (request) => { seen.push(request); return { decision: 'deny' }; }
    });
    assert.equal(seen.length, 1);
    assert.match(seen[0].message, /Tool: Bash/);
    assert.match(seen[0].message, /npm test/);
  }
});

test('Gemini adapter forwards Notification events without pretending to approve them', async () => {
  const sent = [];
  const result = await handleGeminiNotification({
    hook_event_name: 'Notification',
    notification_type: 'ToolPermission',
    message: 'Gemini needs approval',
    details: { tool_name: 'run_shell_command', api_key: 'secret' }
  }, {
    config,
    sendNotificationImpl: async (request) => sent.push(request)
  });
  assert.deepEqual(result, {});
  assert.equal(sent.length, 1);
  assert.match(sent[0].title, /Gemini CLI/);
  assert.doesNotMatch(sent[0].message, /secret/);
});

test('Gemini Notification transport failure remains advisory', async () => {
  const errors = [];
  const result = await handleGeminiHook({
    hook_event_name: 'Notification',
    notification_type: 'ToolPermission',
    message: 'Gemini needs approval'
  }, {
    config,
    sendNotificationImpl: async () => { throw new Error('offline'); },
    onError: (error) => errors.push(error.message)
  });
  assert.deepEqual(result, {});
  assert.deepEqual(errors, ['offline']);
});

test('Gemini notifications reject inherited and accessor-backed context without invoking getters', async () => {
  const input = { hook_event_name: 'Notification', notification_type: 'ToolPermission', message: 'Review', details: { note: 'context' } };
  let getterReads = 0;
  let sends = 0;
  const errors = [];
  const options = { config, sendNotificationImpl: async () => { sends += 1; }, onError: error => errors.push(error.message) };
  for (const field of ['notification_type', 'message', 'details']) {
    const inherited = { ...input };
    delete inherited[field];
    Object.setPrototypeOf(inherited, { [field]: input[field] });
    const accessor = { ...input };
    Object.defineProperty(accessor, field, { get() { getterReads += 1; return input[field]; } });
    for (const malformed of [inherited, accessor]) {
      await assert.rejects(() => handleGeminiNotification(malformed, options), /NOFAX_GEMINI_NOTIFICATION_CONTEXT/);
      assert.deepEqual(await handleGeminiHook(malformed, options), {});
    }
  }
  assert.equal(getterReads, 0);
  assert.equal(sends, 0);
  assert.deepEqual(errors, Array(6).fill('NOFAX_GEMINI_NOTIFICATION_CONTEXT'));
});

test('Gemini notifications preserve defaults for absent optional fields on null-prototype envelopes', async () => {
  const sent = [];
  const input = Object.assign(Object.create(null), { hook_event_name: 'Notification' });
  assert.deepEqual(await handleGeminiNotification(input, { config, sendNotificationImpl: async request => sent.push(request) }), {});
  assert.equal(sent.length, 1);
  assert.equal(sent[0].title, 'Gemini CLI: Notification');
  assert.match(sent[0].message, /Gemini CLI needs attention/);
});
test('Gemini BeforeTool adapter maps explicit remote allow and deny decisions', async () => {
  const input = {
    session_id: 's3',
    cwd: '/repo',
    hook_event_name: 'BeforeTool',
    timestamp: '2026-09-20T15:00:00Z',
    tool_name: 'run_shell_command',
    tool_input: { command: 'npm test', api_key: 'secret' }
  };
  const seen = [];
  const allow = await handleGeminiHook(input, {
    config,
    requestApprovalImpl: async (request) => { seen.push(request); return { decision: 'allow' }; }
  });
  assert.deepEqual(allow, { decision: 'allow' });
  assert.match(seen[0].title, /Gemini CLI needs approval/);
  assert.doesNotMatch(seen[0].message, /secret/);

  const deny = await handleGeminiHook(input, {
    config,
    requestApprovalImpl: async () => ({ decision: 'deny' })
  });
  assert.deepEqual(deny, {
    decision: 'deny',
    reason: 'Denied remotely via Nofax.'
  });
});

test('Gemini BeforeTool adapter forces native confirmation on timeout or transport failure', async () => {
  const input = {
    session_id: 's4',
    cwd: '/repo',
    hook_event_name: 'BeforeTool',
    timestamp: '2026-09-20T15:00:00Z',
    tool_name: 'write_file',
    tool_input: { file_path: 'README.md' }
  };
  assert.deepEqual(await handleGeminiHook(input, {
    config,
    requestApprovalImpl: async () => ({ decision: 'timeout' })
  }), { decision: 'ask' });

  const errors = [];
  assert.deepEqual(await handleGeminiHook(input, {
    config,
    requestApprovalImpl: async () => { throw new Error('offline'); },
    onError: (error) => errors.push(error.message)
  }), { decision: 'ask' });
  assert.deepEqual(errors, ['offline']);
});

test('provider credential command previews remain private without changing human denial or timeout semantics', async () => {
  const marker = 'NOFAX_CANARY_ADAPTER_P91';
  const cases = [
    `Set-Item -Value '${marker}' -LiteralPath Env:API_KEY; echo mode=safe`,
    `Set-Variable -Confirm:$false -Name:API_KEY -Value:'${marker}'; echo mode=safe`,
    `New-Item -Path Env: -Name API_KEY -Value '${marker}'; echo mode=safe`,
  ];
  for (const command of cases) {
    for (const decision of ['deny', 'timeout']) {
      const seen = [];
      const options = { config, requestApprovalImpl: async ({ message }) => { seen.push(message); return { decision }; } };
      const tool_input = { command, note: 'review context' };
      const claude = await handleClaudePermissionRequest({ ...claudeInput, tool_input }, options);
      const codex = await handleCodexPermissionRequest({ ...codexInput, tool_input }, options);
      const gemini = await handleGeminiHook({ hook_event_name: 'BeforeTool', tool_name: 'run_shell_command', tool_input }, options);
      assert.equal(seen.length, 3);
      for (const message of seen) {
        assert.ok(!message.includes(marker));
        assert.match(message, /REDACTED/);
        assert.match(message, /mode=safe/);
        assert.match(message, /review context/);
      }
      if (decision === 'deny') {
        assert.equal(claude.hookSpecificOutput.decision.behavior, 'deny');
        assert.equal(codex.hookSpecificOutput.decision.behavior, 'deny');
        assert.equal(gemini.decision, 'deny');
      } else {
        assert.equal(claude, null);
        assert.equal(codex, null);
        assert.deepEqual(gemini, { decision: 'ask' });
      }
    }
  }
});

test('structured credential command previews preserve deny, timeout and transport-error decisions', async () => {
  const marker = 'NOFAX_SYNTHETIC_ADAPTER_ARGV_X91';
  const sensitive = ['setx', 'API_KEY', marker];
  const benign = ['setx', 'NOTE', marker];
  const cases = [
    { command: sensitive, masked: true },
    { command: JSON.stringify({ argv: sensitive }), masked: true },
    { command: benign, masked: false },
    { command: JSON.stringify({ argv: benign }), masked: false },
    { command: ['Set-Item', '-Value', marker, '-Path', 'Env:API_KEY'], masked: true },
    { command: JSON.stringify({ argv: ['Set-Variable', '-Name', 'API_KEY', '-Value', marker] }), masked: true },
    { command: ['New-Item', '-Path', 'Env:', '-Value', marker], masked: true },
    { command: ['Set-Variable', '-Value', marker, '-Name', 'NOTE'], masked: false },
    { command: JSON.stringify({ argv: ['Set-Content', '-Path', 'notes with spaces.txt', '-Value', marker] }), masked: false },
    { command: ['python', '-c', "import os; os.environ['API_KEY']='" + marker + "'"], masked: true },
    { command: JSON.stringify({ argv: ['node', '-e', "const e=process.env; e['TOKEN']='" + marker + "'"] }), masked: true },
    { command: ['node', '--eval', "process.env[key]=process.argv[1]", marker], masked: true },
    { command: ['python', '-c', "import os; os.environ['NOTE']='" + marker + "'"], masked: false },
    { command: JSON.stringify({ argv: ['node', '-e', "console.log('" + marker + " process.env')"] }), masked: false },
    { toolInput: { command: 'setx', args: ['API_KEY', marker] }, masked: true },
    { toolInput: { executable: 'Set-Item', arguments: ['Env:API_KEY', marker] }, masked: true },
    { toolInput: { command: 'node', args: ['--experimental-config-file', 'example.json', '-e', "process.env[key]='" + marker + "'"] }, masked: true },
    { command: JSON.stringify({ command: 'python', args: ['-c', "os.environ[name]='" + marker + "'"] }), masked: true },
    { toolInput: { command: 'setx', args: ['NOTE', marker] }, masked: false },
    { toolInput: { executable: 'node', arguments: ['-e', "console.log('" + marker + "')"] }, masked: false },
  ];
  for (const { command, toolInput, masked } of cases) {
    for (const decision of ['deny', 'timeout', 'error']) {
      const seen = [];
      const errors = [];
      const options = { config, onError: error => errors.push(error.message), requestApprovalImpl: async ({ message }) => {
        seen.push(message);
        if (decision === 'error') throw new Error('synthetic offline');
        return { decision };
      } };
      const tool_input = { ...(toolInput ?? { command }), note: 'safe sibling' };
      const claude = await handleClaudePermissionRequest({ ...claudeInput, tool_input }, options);
      const codex = await handleCodexPermissionRequest({ ...codexInput, tool_input }, options);
      const gemini = await handleGeminiHook({ hook_event_name: 'BeforeTool', tool_name: 'run_shell_command', tool_input }, options);
      assert.equal(seen.length, 3);
      for (const message of seen) {
        assert.equal(message.includes(marker), !masked);
        if (masked) assert.match(message, /REDACTED/);
        assert.match(message, /safe sibling/);
      }
      if (decision === 'deny') {
        assert.equal(claude.hookSpecificOutput.decision.behavior, 'deny');
        assert.equal(codex.hookSpecificOutput.decision.behavior, 'deny');
        assert.equal(gemini.decision, 'deny');
      } else {
        assert.equal(claude, null);
        assert.equal(codex, null);
        assert.deepEqual(gemini, { decision: 'ask' });
      }
      assert.equal(errors.length, decision === 'error' ? 3 : 0);
    }
  }
});

test('adapter notification titles redact untrusted credential-bearing event fields', async () => {
  const secret = 'NOFAX_SYNTHETIC_TITLE_SECRET_12345';
  const toolName = `Bash api_key=${secret}`;
  const titles = [];
  const recordApproval = async ({ title }) => {
    titles.push(title);
    return { decision: 'deny' };
  };
  await handleClaudePermissionRequest({ ...claudeInput, tool_name: toolName }, {
    config,
    requestApprovalImpl: recordApproval
  });
  await handleCodexPermissionRequest({ ...codexInput, tool_name: toolName }, {
    config,
    requestApprovalImpl: recordApproval
  });
  await handleGeminiHook({ hook_event_name: 'BeforeTool', tool_name: toolName }, {
    config,
    requestApprovalImpl: recordApproval
  });
  await handleGeminiNotification({
    hook_event_name: 'Notification',
    notification_type: `ToolPermission token=${secret}`,
    message: 'Synthetic notification'
  }, {
    config,
    sendNotificationImpl: async ({ title }) => { titles.push(title); }
  });

  assert.equal(titles.length, 4);
  for (const title of titles) {
    assert.equal(title.includes(secret), false, 'a phone title must never expose a credential');
    assert.match(title, /\[REDACTED\]/);
  }
  assert.ok(titles[0].includes('Bash'));
  assert.ok(titles[3].includes('ToolPermission'));
});
