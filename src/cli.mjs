import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { initConfig, isLegacyRepeatedTopic, loadConfig } from './config.mjs';
import { inspectPublishAuthorization, normalizeOptions, publishOneWayReceipt, requestApproval, requestChoice, requestRefinement, sendNotification, validateNotificationPriority } from './ntfy.mjs';
import { listPendingRequests, listRequestHistory, loadRequest, validateRequestHistoryFilters, validateRequestId } from './requests.mjs';
import { createMcpToolHandlers, requestHandoff } from './mcp-tools.mjs';
import { handleClaudePermissionRequest } from './adapters/claude.mjs';
import { handleCodexPermissionRequest } from './adapters/codex.mjs';
import { handleGeminiHook } from './adapters/gemini.mjs';
import { redactDiagnosticSecrets } from './protocol.mjs';
import { isExactDecimalNumber, parseUniqueEnvelope } from './json-envelope.mjs';

const HELP = `nofax - remote approvals and notifications for coding agents\n\nUsage:\n  nofax --version\n  nofax init [--server URL] [--topic TOPIC] [--timeout SECONDS] [--force]\n  nofax doctor [--publish-auth]\n  nofax test [--round-trip | --json]\n  nofax test --refinement-round-trip\n  nofax test --durable-round-trip\n  nofax test --mcp\n  nofax test --hooks\n  nofax test --cli-recovery\n  nofax test --offline\n  nofax pending [--limit N]\n  nofax request-status REQUEST_ID [--handoff]\n  nofax request-history [--limit N] [--kind approval|choice|refinement] [--status pending|resolved] [--since UTC] [--before UTC] [--time-field created|resolved]\n  nofax request-start approval [--title TITLE] [--priority 1-5] [--allow-refine] (MESSAGE... | --stdin)\n  nofax request-start refinement [--title TITLE] [--priority 1-5] (MESSAGE... | --stdin)\n  nofax request-start choice [--title TITLE] [--priority 1-5] (--option VALUE | --labeled-option VALUE LABEL)... (MESSAGE... | --stdin)\n  nofax request-wait REQUEST_ID [--expect-kind approval|choice|refinement] [--wait-seconds N | --local-only]\n  nofax notify [--title TITLE] [--priority 1-5] [--json] (MESSAGE... | --stdin)\n  nofax approve [--title TITLE] [--priority 1-5] [--timeout SECONDS] [--allow-refine] (MESSAGE... | --stdin)\n  nofax choice [--title TITLE] [--priority 1-5] [--timeout SECONDS] (--option VALUE | --labeled-option VALUE LABEL)... (MESSAGE... | --stdin)\n  nofax refine [--title TITLE] [--priority 1-5] [--timeout SECONDS] (MESSAGE... | --stdin)\n  nofax mcp\n  nofax mcp-config <vscode|gemini|claude-code|claude-desktop|pi|codex> [--npx-cmd|--installed|--nofax-cmd] [--check [--explain]]\n  nofax config [--show-topic]\n  nofax hook-config <claude|codex|gemini> [--nofax-cmd] [--check [--explain]]\n  nofax hook claude\n  nofax hook codex\n  nofax hook gemini\n\nUse --stdin to read a UTF-8 message until EOF instead of positional text.\nBlocking approve, choice and refine accept a one-off response timeout (5-3600 seconds).\n\nEnvironment:\n  NOFAX_HOME   Override ~/.nofax\n`;

const PACKAGE_JSON_URL = new URL('../package.json', import.meta.url);
const MAX_HOOK_STDIN_BYTES = 1024 * 1024;
const MAX_DIAGNOSTIC_CHARS = 4096;
const DIAGNOSTIC_TRUNCATION = '...[truncated]';
const DOCTOR_EXPLICIT_SERVER_ERRORS = new Set([
  'NOFAX_CONFIG_VERSION', 'NOFAX_CONFIG_INVALID_JSON', 'NOFAX_CONFIG_INVALID_UTF8',
  'NOFAX_CONFIG_TOO_LARGE', 'NOFAX_SERVER_INVALID', 'NOFAX_SERVER_PROTOCOL',
  'NOFAX_SERVER_CREDENTIALS', 'NOFAX_SERVER_PATH', 'NOFAX_SERVER_INSECURE_HTTP'
]);
const DOCTOR_CONFIG_ERRORS = new Set([
  ...DOCTOR_EXPLICIT_SERVER_ERRORS, 'NOFAX_TOPIC_INVALID', 'NOFAX_TIMEOUT_INVALID', 'NOFAX_HOME_EMPTY'
]);
const DIAGNOSTIC_CONTROLS = /[\p{Default_Ignorable_Code_Point}\x00-\x1f\x7f-\x9f\u2028\u2029\u2800\ufff9-\ufffb]/u;

function safeDiagnostic(error) {
  // Untrusted transport errors may contain line controls or invisible marks
  // that disguise decision words or flood logs after escape expansion.
  const chunks = [];
  let length = 0;
  for (const character of redactDiagnosticSecrets(String(error?.message ?? error))) {
    const point = character.codePointAt(0);
    // Lone UTF-16 surrogates would otherwise be replaced by the UTF-8 output
    // stream. Escape them without changing valid supplementary characters.
    const rendered = DIAGNOSTIC_CONTROLS.test(character) || (point >= 0xd800 && point <= 0xdfff)
      ? (point <= 0xffff ? '\\u' + point.toString(16).padStart(4, '0') : '\\u{' + point.toString(16) + '}')
      : character;
    if (length + rendered.length > MAX_DIAGNOSTIC_CHARS) {
      // Back off whole escaped characters; never split a Unicode pair or escape.
      while (length > MAX_DIAGNOSTIC_CHARS - DIAGNOSTIC_TRUNCATION.length) {
        length -= chunks.pop().length;
      }
      return chunks.join('') + DIAGNOSTIC_TRUNCATION;
    }
    chunks.push(rendered);
    length += rendered.length;
  }
  return chunks.join('');
}

async function readPackageVersion() {
  const metadata = JSON.parse(await readFile(PACKAGE_JSON_URL, 'utf8'));
  if (typeof metadata.version !== 'string' || metadata.version.length === 0) {
    throw new Error('NOFAX_PACKAGE_VERSION_INVALID');
  }
  return metadata.version;
}

function parseArgs(args, allowedFlags = []) {
  const flags = {};
  const positionals = [];
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (value === '--') {
      positionals.push(...args.slice(index + 1));
      break;
    }
    if (value === '--force') {
      if (!allowedFlags.includes(value)) throw new Error(`NOFAX_UNKNOWN_FLAG:${value}`);
      flags.force = true;
      continue;
    }
    if (value === '--show-topic') {
      if (!allowedFlags.includes(value)) throw new Error(`NOFAX_UNKNOWN_FLAG:${value}`);
      flags.showTopic = true;
      continue;
    }
    if (value === '--check') {
      if (!allowedFlags.includes(value)) throw new Error('NOFAX_UNKNOWN_FLAG:--check');
      if (flags.check) throw new Error('NOFAX_DUPLICATE_FLAG:--check');
      flags.check = true;
      continue;
    }
    if (value === '--explain') {
      if (!allowedFlags.includes(value)) throw new Error('NOFAX_UNKNOWN_FLAG:--explain');
      if (flags.explain) throw new Error('NOFAX_DUPLICATE_FLAG:--explain');
      flags.explain = true;
      continue;
    }
    if (value === '--publish-auth') {
      if (!allowedFlags.includes(value)) throw new Error('NOFAX_UNKNOWN_FLAG:--publish-auth');
      if (flags.publishAuth) throw new Error('NOFAX_DUPLICATE_FLAG:--publish-auth');
      flags.publishAuth = true;
      continue;
    }
    if (value === '--npx-cmd') {
      if (!allowedFlags.includes(value)) throw new Error('NOFAX_UNKNOWN_FLAG:--npx-cmd');
      if (flags.npxCmd) throw new Error('NOFAX_DUPLICATE_FLAG:--npx-cmd');
      flags.npxCmd = true;
      continue;
    }
    if (value === '--installed') {
      if (!allowedFlags.includes(value)) throw new Error('NOFAX_UNKNOWN_FLAG:--installed');
      if (flags.installed) throw new Error('NOFAX_DUPLICATE_FLAG:--installed');
      flags.installed = true;
      continue;
    }
    if (value === '--nofax-cmd') {
      if (!allowedFlags.includes(value)) throw new Error('NOFAX_UNKNOWN_FLAG:--nofax-cmd');
      if (flags.nofaxCmd) throw new Error('NOFAX_DUPLICATE_FLAG:--nofax-cmd');
      flags.nofaxCmd = true;
      continue;
    }
    if (value === '--round-trip') {
      if (!allowedFlags.includes(value)) throw new Error(`NOFAX_UNKNOWN_FLAG:${value}`);
      if (flags.roundTrip) throw new Error(`NOFAX_DUPLICATE_FLAG:${value}`);
      flags.roundTrip = true;
      continue;
    }
    if (value === '--refinement-round-trip') {
      if (!allowedFlags.includes(value)) throw new Error(`NOFAX_UNKNOWN_FLAG:${value}`);
      if (flags.refinementRoundTrip) throw new Error(`NOFAX_DUPLICATE_FLAG:${value}`);
      flags.refinementRoundTrip = true;
      continue;
    }
    if (value === '--durable-round-trip') {
      if (!allowedFlags.includes(value)) throw new Error(`NOFAX_UNKNOWN_FLAG:${value}`);
      if (flags.durableRoundTrip) throw new Error(`NOFAX_DUPLICATE_FLAG:${value}`);
      flags.durableRoundTrip = true;
      continue;
    }
    if (value === '--mcp') {
      if (!allowedFlags.includes(value)) throw new Error('NOFAX_UNKNOWN_FLAG:--mcp');
      if (flags.mcp) throw new Error('NOFAX_DUPLICATE_FLAG:--mcp');
      flags.mcp = true;
      continue;
    }
    if (value === '--hooks') {
      if (!allowedFlags.includes(value)) throw new Error('NOFAX_UNKNOWN_FLAG:--hooks');
      if (flags.hooks) throw new Error('NOFAX_DUPLICATE_FLAG:--hooks');
      flags.hooks = true;
      continue;
    }
    if (value === '--cli-recovery') {
      if (!allowedFlags.includes(value)) throw new Error(`NOFAX_UNKNOWN_FLAG:${value}`);
      if (flags.cliRecovery) throw new Error(`NOFAX_DUPLICATE_FLAG:${value}`);
      flags.cliRecovery = true;
      continue;
    }
    if (value === '--offline') {
      if (!allowedFlags.includes(value)) throw new Error('NOFAX_UNKNOWN_FLAG:--offline');
      if (flags.offline) throw new Error('NOFAX_DUPLICATE_FLAG:--offline');
      flags.offline = true;
      continue;
    }
    if (value === '--json') {
      if (!allowedFlags.includes(value)) throw new Error('NOFAX_UNKNOWN_FLAG:--json');
      if (flags.json) throw new Error('NOFAX_DUPLICATE_FLAG:--json');
      flags.json = true;
      continue;
    }
    if (value === '--stdin') {
      if (!allowedFlags.includes(value)) throw new Error('NOFAX_UNKNOWN_FLAG:--stdin');
      if (flags.stdin) throw new Error('NOFAX_DUPLICATE_FLAG:--stdin');
      flags.stdin = true;
      continue;
    }
    if (value === '--allow-refine') {
      if (!allowedFlags.includes(value)) throw new Error('NOFAX_UNKNOWN_FLAG:--allow-refine');
      if (flags.allowRefine) throw new Error('NOFAX_DUPLICATE_FLAG:--allow-refine');
      flags.allowRefine = true;
      continue;
    }
    if (value === '--local-only') {
      if (!allowedFlags.includes(value)) throw new Error('NOFAX_UNKNOWN_FLAG:--local-only');
      if (flags.localOnly) throw new Error('NOFAX_DUPLICATE_FLAG:--local-only');
      flags.localOnly = true;
      continue;
    }
    if (value === '--handoff') {
      if (!allowedFlags.includes(value)) throw new Error('NOFAX_UNKNOWN_FLAG:--handoff');
      if (flags.handoff) throw new Error('NOFAX_DUPLICATE_FLAG:--handoff');
      flags.handoff = true;
      continue;
    }
    if (value === '--option' || value === '--labeled-option') {
      if (!allowedFlags.includes(value)) throw new Error(`NOFAX_UNKNOWN_FLAG:${value}`);
      const next = args[index + 1];
      if (next === undefined || next.startsWith('--')) throw new Error(`NOFAX_FLAG_VALUE:${value}`);
      flags.options ??= [];
      if (flags.options.length >= 3) throw new Error('NOFAX_CHOICE_LIMIT');
      if (value === '--labeled-option') {
        const label = args[index + 2];
        if (label === undefined || label.startsWith('--')) throw new Error('NOFAX_FLAG_VALUE:--labeled-option');
        flags.options.push({ value: next, label });
        index += 2;
      } else {
        flags.options.push(next);
        index += 1;
      }
      continue;
    }
    if (['--title', '--server', '--topic', '--timeout', '--limit', '--wait-seconds', '--expect-kind', '--kind', '--status', '--priority', '--since', '--before', '--time-field'].includes(value)) {
      if (!allowedFlags.includes(value)) throw new Error(`NOFAX_UNKNOWN_FLAG:${value}`);
      const key = value.slice(2);
      if (Object.hasOwn(flags, key)) throw new Error(`NOFAX_DUPLICATE_FLAG:${value}`);
      const next = args[index + 1];
      if (next === undefined || next.startsWith('--')) throw new Error(`NOFAX_FLAG_VALUE:${value}`);
      flags[key] = next;
      index += 1;
      continue;
    }
    // Unknown arguments may carry credentials (--token=...), so do not echo
    // their caller-controlled text into logs or captured approval output.
    if (value.startsWith('--')) throw new Error('NOFAX_UNKNOWN_FLAG');
    positionals.push(value);
  }
  return { flags, positionals };
}

function rejectUnexpectedArgs(positionals) {
  if (positionals.length > 0) throw new Error('NOFAX_UNEXPECTED_ARGUMENT');
}

function parseIntegerFlag(value) {
  const text = value.trim();
  const number = Number(text);
  if (!text || !Number.isInteger(number)) return NaN;
  // Radix-prefixed integers are exact within the small accepted flag ranges.
  // Decimal fractions/exponents must not round into an otherwise valid integer.
  if (/^0[xob]/i.test(text)) return number;
  return isExactDecimalNumber(text.replace(/^\+/, ''), number) ? number : NaN;
}

function blockingTimeoutOptions(value) {
  if (value === undefined) return {};
  const seconds = parseIntegerFlag(value);
  if (!Number.isInteger(seconds) || seconds < 5 || seconds > 3600) {
    throw new Error('NOFAX_TIMEOUT_INVALID');
  }
  return { timeoutMs: seconds * 1000 };
}

function notificationPriorityOptions(value) {
  if (value === undefined) return {};
  return { priority: validateNotificationPriority(/^[1-5]$/.test(value) ? Number(value) : NaN) };
}

function decodeHookBytes(bytes) {
  try {
    // Replacement characters would make the command shown for human approval
    // differ from the bytes supplied by the hook. Reject malformed input.
    // Preserve the previous BOM behavior: JSON.parse must reject a leading BOM.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error('NOFAX_HOOK_INVALID_UTF8');
  }
}

async function readStdin(stdinText, stdinStream = process.stdin) {
  if (stdinText !== undefined) {
    if (Buffer.byteLength(stdinText, 'utf8') > MAX_HOOK_STDIN_BYTES) {
      throw new Error('NOFAX_HOOK_INPUT_TOO_LARGE');
    }
    // Match stream validation: malformed JavaScript text must never be
    // normalized before a human sees the command requiring approval.
    if (typeof stdinText === 'string') {
      if (!stdinText.isWellFormed()) throw new Error('NOFAX_HOOK_INVALID_UTF8');
      return stdinText;
    }
    // JSON.parse coerces Buffers to strings, but the duplicate-key scanner
    // requires actual text. Decode direct bytes just as strictly as streams.
    return decodeHookBytes(stdinText);
  }

  const chunks = [];
  let totalBytes = 0;
  let pendingHighSurrogate = '';
  const append = (bytes) => {
    totalBytes += bytes.length;
    if (totalBytes > MAX_HOOK_STDIN_BYTES) {
      throw new Error('NOFAX_HOOK_INPUT_TOO_LARGE');
    }
    chunks.push(bytes);
  };
  for await (const chunk of stdinStream) {
    if (typeof chunk === 'string') {
      // A custom text stream may split a UTF-16 surrogate pair between yields.
      // Encode the pair together rather than replacing each half with U+FFFD.
      const text = pendingHighSurrogate + chunk;
      const last = text.charCodeAt(text.length - 1);
      const hasHighSurrogate = last >= 0xD800 && last <= 0xDBFF;
      pendingHighSurrogate = hasHighSurrogate ? text.slice(-1) : '';
      const completeText = hasHighSurrogate ? text.slice(0, -1) : text;
      if (!completeText.isWellFormed()) throw new Error('NOFAX_HOOK_INVALID_UTF8');
      append(Buffer.from(completeText));
    } else {
      if (pendingHighSurrogate) {
        throw new Error('NOFAX_HOOK_INVALID_UTF8');
      }
      append(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
  }
  if (pendingHighSurrogate) throw new Error('NOFAX_HOOK_INVALID_UTF8');
  return decodeHookBytes(Buffer.concat(chunks, totalBytes));
}

function writeJson(stream, value) {
  stream.write(`${JSON.stringify(value)}\n`);
}

async function publishOneWay(deps, input, json, successMessage) {
  if (!json) {
    await deps.sendNotificationImpl(input);
    deps.stdout.write(`${successMessage}\n`);
    return 0;
  }
  const receipt = await publishOneWayReceipt(deps.sendNotificationImpl, input);
  writeJson(deps.stdout, receipt);
  return receipt.publication === 'accepted' ? 0 : 1;
}

async function readCliMessage(flags, positionals, deps) {
  if (!flags.stdin) {
    if (positionals.length === 0) throw new Error('NOFAX_MESSAGE_REQUIRED');
    return positionals.join(' ');
  }
  if (positionals.length !== 0) throw new Error('NOFAX_MESSAGE_SOURCE_CONFLICT');
  let message;
  try {
    // Share the bounded, strict UTF-8 reader used for hook inputs.
    message = await readStdin(deps.stdinText, deps.stdinStream);
  } catch (error) {
    if (error?.message === 'NOFAX_HOOK_INPUT_TOO_LARGE') throw new Error('NOFAX_MESSAGE_INPUT_TOO_LARGE');
    if (error?.message === 'NOFAX_HOOK_INVALID_UTF8') throw new Error('NOFAX_MESSAGE_INVALID_UTF8');
    throw new Error('NOFAX_MESSAGE_INPUT_UNAVAILABLE');
  }
  if (!message.trim()) throw new Error('NOFAX_MESSAGE_REQUIRED');
  return message;
}

function mcpConfigPreview(client, flags) {
  const launch = flags.installed || flags.nofaxCmd
    ? { command: flags.nofaxCmd ? 'nofax.cmd' : 'nofax', args: ['mcp'] }
    : { command: flags.npxCmd ? 'npx.cmd' : 'npx', args: ['-y', 'nofax', 'mcp'] };
  // Leave headroom for a bounded 240-second wait and transport confirmation.
  if (client === 'codex') return { mcp_servers: { nofax: { ...launch, tool_timeout_sec: 300 } } };
  if (client === 'vscode') return { servers: { nofax: { type: 'stdio', ...launch } } };
  if (client === 'claude-code') return { mcpServers: { nofax: { type: 'stdio', ...launch } } };
  return { mcpServers: { nofax: { ...launch, ...(client === 'pi' ? { timeout: 300 } : {}) } } };
}

function checkCodexMcpConfig(settings, launch, explain) {
  // Codex exposes the effective registration as JSON via `mcp get --json`,
  // rather than the TOML fragment used to configure it.
  const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  if (!isObject(settings) || typeof settings.name !== 'string' ||
      typeof settings.enabled !== 'boolean' || !isObject(settings.transport)) {
    throw new Error('NOFAX_MCP_SETTINGS_INVALID');
  }
  const transport = settings.transport;
  const emptyList = (value) => value == null || (Array.isArray(value) && value.length === 0);
  const knownFields = ['name', 'enabled', 'disabled_reason', 'transport', 'enabled_tools',
    'disabled_tools', 'startup_timeout_sec', 'tool_timeout_sec'];
  const knownTransportFields = ['type', 'command', 'args', 'env', 'env_vars', 'cwd'];
  // Report only fixed categories, not names, paths, command arguments or values
  // supplied by the settings document. Use the same checks for both modes.
  const reasons = [];
  if (settings.name !== 'nofax') reasons.push('registration_name_mismatch');
  if (!settings.enabled || settings.disabled_reason != null) reasons.push('registration_disabled');
  if (settings.enabled_tools != null || !emptyList(settings.disabled_tools)) reasons.push('tool_restrictions');
  if (settings.startup_timeout_sec != null || settings.tool_timeout_sec !== launch.tool_timeout_sec) reasons.push('timeout_mismatch');
  if (transport.type !== 'stdio') reasons.push('transport_mismatch');
  if (transport.command !== launch.command) reasons.push('command_mismatch');
  if (!isDeepStrictEqual(transport.args, launch.args)) reasons.push('arguments_mismatch');
  if (!(transport.env == null || (isObject(transport.env) && Object.keys(transport.env).length === 0)) ||
      !emptyList(transport.env_vars)) reasons.push('custom_environment');
  if (transport.cwd != null) reasons.push('custom_working_directory');
  if (!Object.keys(settings).every(key => knownFields.includes(key)) ||
      !Object.keys(transport).every(key => knownTransportFields.includes(key))) reasons.push('custom_settings');
  const matches = reasons.length === 0;
  return {
    settingsCheck: matches ? 'matches_preview' : 'needs_attention',
    authorization: 'none',
    registration: matches ? 'matches' : 'different',
    ...(explain ? { reasons } : {})
  };
}

function checkMcpConfig(settings, preview, explain) {
  const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  const [key] = Object.keys(preview);
  if (!isObject(settings) || (Object.hasOwn(settings, key) && !isObject(settings[key]))) {
    throw new Error('NOFAX_MCP_SETTINGS_INVALID');
  }
  const servers = Object.hasOwn(settings, key) ? settings[key] : {};
  const present = Object.hasOwn(servers, 'nofax');
  if (present && !isObject(servers.nofax)) throw new Error('NOFAX_MCP_SETTINGS_INVALID');
  const registration = !present ? 'missing'
    : isDeepStrictEqual(servers.nofax, preview[key].nofax) ? 'matches' : 'different';
  const reasons = [];
  if (explain && registration === 'missing') reasons.push('registration_missing');
  if (explain && registration === 'different') {
    const actual = servers.nofax;
    const expected = preview[key].nofax;
    for (const [field, reason] of [
      ['type', 'transport_mismatch'], ['command', 'command_mismatch'],
      ['args', 'arguments_mismatch'], ['timeout', 'timeout_mismatch']
    ]) {
      if (Object.hasOwn(expected, field) && !isDeepStrictEqual(actual[field], expected[field])) reasons.push(reason);
    }
    if (Object.keys(actual).some(field => !Object.hasOwn(expected, field)) || reasons.length === 0) {
      reasons.push('custom_settings');
    }
  }
  return {
    settingsCheck: registration === 'matches' ? 'matches_preview' : 'needs_attention',
    authorization: 'none',
    registration,
    ...(explain ? { reasons } : {})
  };
}

function hookConfigPreview(adapter, timeoutSeconds, nofaxCmd) {
  const command = { type: 'command', command: `${nofaxCmd ? 'nofax.cmd' : 'nofax'} hook ${adapter}` };
  if (adapter === 'gemini') {
    // Include 15s publish, 5s confirmation and 10s startup/scheduling headroom.
    const timeout = timeoutSeconds * 1000 + 30_000;
    return { hooks: {
      BeforeTool: [{
        matcher: 'run_shell_command|write_file|replace',
        hooks: [{ name: 'nofax-approval', ...command, timeout }]
      }],
      Notification: [{
        matcher: 'ToolPermission',
        hooks: [{ name: 'nofax-notification', ...command }]
      }]
    } };
  }
  return { hooks: {
    PermissionRequest: [{
      matcher: '.*',
      hooks: [{
        ...command,
        ...(adapter === 'codex' ? { statusMessage: 'Waiting for Nofax approval' } : {})
      }]
    }]
  } };
}

function checkHookConfig(settings, preview, adapter, explain = false) {
  const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  if (!isObject(settings) || (Object.hasOwn(settings, 'hooks') && !isObject(settings.hooks))) {
    throw new Error('NOFAX_HOOK_SETTINGS_INVALID');
  }
  const events = {};
  const reasons = {};
  // Both generated launcher forms invoke the same adapter. Count both so
  // installing the Windows preview alongside the default cannot pass a check.
  const commands = new Set([`nofax hook ${adapter}`, `nofax.cmd hook ${adapter}`]);
  for (const [event, [expectedGroup]] of Object.entries(preview.hooks)) {
    const groups = settings.hooks && Object.hasOwn(settings.hooks, event) ? settings.hooks[event] : [];
    if (!Array.isArray(groups)) throw new Error('NOFAX_HOOK_SETTINGS_INVALID');
    const expectedHook = expectedGroup.hooks[0];
    let count = 0;
    let matches = false;
    let candidateReasons = [];
    for (const group of groups) {
      if (!isObject(group) || !Array.isArray(group.hooks)) throw new Error('NOFAX_HOOK_SETTINGS_INVALID');
      for (const hook of group.hooks) {
        if (!isObject(hook)) throw new Error('NOFAX_HOOK_SETTINGS_INVALID');
        if (!commands.has(hook.command)) continue;
        count += 1;
        // Compare the generated entry exactly; additional fields can change
        // its behavior. Other hooks may coexist, but do not validate them.
        if (group.matcher === expectedGroup.matcher && Object.keys(group).length === 2 &&
            isDeepStrictEqual(hook, expectedHook)) matches = true;
        if (explain) {
          candidateReasons = [];
          if (group.matcher !== expectedGroup.matcher) candidateReasons.push('matcher_mismatch');
          for (const [field, reason] of [
            ['command', 'launcher_mismatch'], ['type', 'type_mismatch'],
            ['name', 'name_mismatch'], ['timeout', 'timeout_mismatch'],
            ['statusMessage', 'status_message_mismatch']
          ]) {
            if (Object.hasOwn(expectedHook, field) && !isDeepStrictEqual(hook[field], expectedHook[field])) {
              candidateReasons.push(reason);
            }
          }
          if (Object.keys(group).some(field => field !== 'matcher' && field !== 'hooks') ||
              Object.keys(hook).some(field => !Object.hasOwn(expectedHook, field))) {
            candidateReasons.push('custom_settings');
          }
        }
      }
    }
    events[event] = count === 0 ? 'missing' : count > 1 ? 'duplicate' : matches ? 'matches' : 'different';
    if (explain) {
      reasons[event] = count === 0 ? ['entry_missing'] : count > 1 ? ['duplicate_entries']
        : matches ? [] : candidateReasons.length ? candidateReasons : ['custom_settings'];
    }
  }
  return {
    settingsCheck: Object.values(events).every((status) => status === 'matches') ? 'matches_preview' : 'needs_attention',
    authorization: 'none',
    events,
    ...(explain ? { reasons } : {})
  };
}

function assertRepresentableHookValues(input) {
  // Valid UTF-8 JSON can still decode escaped lone surrogates. Check keys and
  // values before approval; an iterative walk avoids recursion on deep input.
  const pending = [input];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === 'string') {
      if (!value.isWellFormed()) throw new SyntaxError('Malformed hook string');
    } else if (typeof value === 'number' && !Number.isFinite(value)) {
      // JSON.parse can overflow to Infinity, which the approval preview would
      // serialize as null. Fall back to native approval rather than mislead.
      throw new SyntaxError('Non-finite hook number');
    } else if (value !== null && typeof value === 'object') {
      for (const key of Object.keys(value)) {
        if (!key.isWellFormed()) throw new SyntaxError('Malformed hook key');
        pending.push(value[key]);
      }
    }
  }
}

async function runHook(adapter, deps) {
  const inputText = await readStdin(deps.stdinText, deps.stdinStream);
  let input;
  try {
    input = parseUniqueEnvelope(inputText, { nested: true, preserveNumbers: true });
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      throw new SyntaxError('Hook envelope must be a JSON object');
    }
    assertRepresentableHookValues(input);
  } catch {
    throw new Error('NOFAX_HOOK_INVALID_JSON');
  }
  const onError = (error) => deps.stderr.write(`nofax: ${safeDiagnostic(error)}\n`);
  let config;
  try {
    config = await deps.loadConfigImpl({ env: deps.env });
  } catch (error) {
    if (adapter === 'gemini' && input.hook_event_name === 'Notification') {
      onError(error);
      writeJson(deps.stdout, {});
      return 0;
    }
    throw error;
  }
  let output;
  if (adapter === 'claude') {
    output = await handleClaudePermissionRequest(input, { config, requestApprovalImpl: deps.requestApprovalImpl, onError });
  } else if (adapter === 'codex') {
    output = await handleCodexPermissionRequest(input, { config, requestApprovalImpl: deps.requestApprovalImpl, onError });
  } else if (adapter === 'gemini') {
    output = await handleGeminiHook(input, {
      config,
      requestApprovalImpl: deps.requestApprovalImpl,
      sendNotificationImpl: deps.sendNotificationImpl,
      onError
    });
  } else {
    throw new Error('NOFAX_HOOK_UNSUPPORTED');
  }

  if (output === null) {
    deps.stderr.write('nofax: no remote decision; continuing with native approval.\n');
    return 0;
  }
  writeJson(deps.stdout, output);
  return 0;
}

export async function runCli(args, overrides = {}) {
  const deps = {
    env: overrides.env ?? process.env,
    stdinText: overrides.stdinText,
    stdinStream: overrides.stdinStream ?? process.stdin,
    stdout: overrides.stdout ?? process.stdout,
    stderr: overrides.stderr ?? process.stderr,
    initConfigImpl: overrides.initConfigImpl ?? initConfig,
    loadConfigImpl: overrides.loadConfigImpl ?? loadConfig,
    requestApprovalImpl: overrides.requestApprovalImpl ?? requestApproval,
    requestChoiceImpl: overrides.requestChoiceImpl ?? requestChoice,
    requestRefinementImpl: overrides.requestRefinementImpl ?? requestRefinement,
    sendNotificationImpl: overrides.sendNotificationImpl ?? sendNotification,
    listPendingRequestsImpl: overrides.listPendingRequestsImpl ?? listPendingRequests,
    listRequestHistoryImpl: overrides.listRequestHistoryImpl ?? listRequestHistory,
    loadRequestImpl: overrides.loadRequestImpl ?? loadRequest,
    requestStartImpl: overrides.requestStartImpl ?? ((kind, input) => {
      const handler = createMcpToolHandlers({ env: deps.env, loadConfigImpl: deps.loadConfigImpl });
      return {
        approval: handler.requestApproval,
        choice: handler.requestChoice,
        refinement: handler.requestRefinement
      }[kind](input);
    }),
    waitForResponseImpl: overrides.waitForResponseImpl ?? ((input, options) =>
      createMcpToolHandlers({ env: overrides.env ?? process.env }).waitForResponse(input, { includeKind: true, ...options })),
    runMcpServerImpl: overrides.runMcpServerImpl ?? (async () => {
      const { runMcpServer } = await import('./mcp-server.mjs');
      await runMcpServer();
    })
  };
  const rawLoadConfig = deps.loadConfigImpl;
  deps.loadConfigImpl = async (...options) => {
    const config = await rawLoadConfig(...options);
    // Do not let old guessable topics reach notification or approval handlers.
    if (isLegacyRepeatedTopic(config?.topic)) {
      throw new Error('NOFAX_LEGACY_TOPIC_ROTATION_REQUIRED: run nofax init --force');
    }
    return config;
  };

  try {
    if (args.length === 0 || args[0] === '--help' || args[0] === '-h' || args[0] === 'help') {
      if (args.length > 0) {
        const { positionals } = parseArgs(args.slice(1));
        rejectUnexpectedArgs(positionals);
      }
      deps.stdout.write(HELP);
      return 0;
    }

    if (args[0] === '--version' || args[0] === '-v') {
      const { positionals } = parseArgs(args.slice(1));
      rejectUnexpectedArgs(positionals);
      deps.stdout.write(`${await readPackageVersion()}\n`);
      return 0;
    }

    const command = args[0];
    if (command === 'init') {
      const { flags, positionals } = parseArgs(args.slice(1), ['--server', '--topic', '--timeout', '--force']);
      rejectUnexpectedArgs(positionals);
      const timeoutSeconds = flags.timeout === undefined ? undefined : parseIntegerFlag(flags.timeout);
      let created = false;
      const config = await deps.initConfigImpl({
        env: deps.env,
        ...(flags.server === undefined ? {} : { server: flags.server }),
        ...(flags.topic === undefined ? {} : { topic: flags.topic }),
        ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
        force: flags.force === true,
        rejectExisting: flags.force !== true &&
          (flags.server !== undefined || flags.topic !== undefined || flags.timeout !== undefined),
        onCreated: () => { created = true; }
      });
      if (isLegacyRepeatedTopic(config?.topic)) {
        throw new Error('NOFAX_LEGACY_TOPIC_ROTATION_REQUIRED: run nofax init --force');
      }
      if (created) {
        deps.stdout.write('Nofax ready.\n');
        deps.stdout.write(`Subscribe your ntfy app to: ${config.server}/${config.topic}\n`);
        deps.stdout.write('Then run: nofax test\n');
      } else {
        deps.stdout.write('Nofax ready (already initialized).\n');
        deps.stdout.write('To view your existing subscription topic, run nofax config --show-topic privately.\n');
      }
      return 0;
    }

    if (command === 'config') {
      const { flags, positionals } = parseArgs(args.slice(1), ['--show-topic']);
      rejectUnexpectedArgs(positionals);
      const config = await rawLoadConfig({ env: deps.env });
      if (isLegacyRepeatedTopic(config?.topic)) {
        deps.stderr.write('nofax: legacy topic requires rotation; run nofax init --force.\n');
        deps.stdout.write(`${JSON.stringify({ ...config, topic: '[ROTATION_REQUIRED]' }, null, 2)}\n`);
      } else {
        deps.stdout.write(`${JSON.stringify(flags.showTopic ? config : { ...config, topic: '[REDACTED]' }, null, 2)}\n`);
      }
      return 0;
    }

    if (command === 'doctor') {
      const { flags, positionals } = parseArgs(args.slice(1), ['--publish-auth']);
      rejectUnexpectedArgs(positionals);
      let localConfig;
      let nextStep;
      let errorCode;
      let config;
      try {
        config = await rawLoadConfig({ env: deps.env });
        localConfig = isLegacyRepeatedTopic(config.topic) ? 'legacy_topic' : 'valid';
        nextStep = localConfig === 'valid' ? 'nofax test' : 'nofax init --force';
      } catch (error) {
        localConfig = error?.message === 'NOFAX_NOT_INITIALIZED' ? 'not_initialized' : 'invalid';
        nextStep = localConfig === 'not_initialized' ? 'nofax init' : 'review local configuration';
        if (localConfig === 'invalid') {
          // Never echo untrusted filesystem errors, paths, or credential contents.
          errorCode = DOCTOR_CONFIG_ERRORS.has(error?.message)
            ? error.message : 'NOFAX_CONFIG_UNAVAILABLE';
          if (DOCTOR_EXPLICIT_SERVER_ERRORS.has(errorCode)) {
            nextStep = 'review local configuration; if replacing, use nofax init --force --server URL';
          }
        }
      }
      let publishAuth;
      if (flags.publishAuth) {
        publishAuth = localConfig === 'valid'
          ? inspectPublishAuthorization(config.server, deps.env.NOFAX_NTFY_TOKEN)
          : { status: 'not_tested' };
        if (publishAuth.status === 'not_configured') {
          nextStep = 'set NOFAX_NTFY_TOKEN in the intended local process environment, or use nofax doctor for anonymous publishing';
        } else if (publishAuth.status === 'invalid') {
          nextStep = publishAuth.errorCode === 'NOFAX_NTFY_AUTH_REQUIRES_HTTPS'
            ? 'configure a trusted HTTPS ntfy server before using a publishing token'
            : 'review NOFAX_NTFY_TOKEN and the local publishing configuration';
        }
      }
      writeJson(deps.stdout, {
        localConfig,
        ...(errorCode === undefined ? {} : { errorCode }),
        ...(publishAuth === undefined ? {} : { publishAuth, serverAuthentication: 'not_tested' }),
        notificationDelivery: 'not_tested',
        humanApproval: 'not_tested',
        nextStep
      });
      return localConfig === 'valid' && (!flags.publishAuth || publishAuth.status === 'syntax_valid') ? 0 : 1;
    }

    if (command === 'pending' || command === 'request-history') {
      const { flags, positionals } = parseArgs(args.slice(1),
        command === 'pending' ? ['--limit'] : ['--limit', '--kind', '--status', '--since', '--before', '--time-field']);
      rejectUnexpectedArgs(positionals);
      const limit = flags.limit === undefined ? 20 : parseIntegerFlag(flags.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new Error('NOFAX_REQUEST_LIMIT_INVALID');
      }
      const list = command === 'pending' ? deps.listPendingRequestsImpl : deps.listRequestHistoryImpl;
      const filters = {
        ...(flags.kind === undefined ? {} : { kind: flags.kind }),
        ...(flags.status === undefined ? {} : { status: flags.status }),
        ...(flags.since === undefined ? {} : { since: flags.since }),
        ...(flags.before === undefined ? {} : { before: flags.before }),
        ...(flags['time-field'] === undefined ? {} : { timeField: flags['time-field'] })
      };
      validateRequestHistoryFilters(filters);
      const requests = await list({ env: deps.env, limit, ...filters });
      // Local diagnostics expose request metadata only, never prompts or decisions.
      writeJson(deps.stdout, { requests: requests.map(({ requestId, kind, status, createdAt, resolvedAt }) => ({
        requestId, kind, status, createdAt,
        ...(command === 'request-history' && status === 'resolved' ? { resolvedAt } : {})
      })) });
      return 0;
    }

    if (command === 'request-status') {
      const { positionals, flags } = parseArgs(args.slice(1), ['--handoff']);
      if (positionals.length === 0) throw new Error('NOFAX_REQUEST_ID_REQUIRED');
      const [id, ...rest] = positionals;
      rejectUnexpectedArgs(rest);
      const { requestId, kind, status, createdAt, resolvedAt } =
        await deps.loadRequestImpl({ env: deps.env, requestId: id });
      // Resolution is not synonymous with approval. Keep this diagnostic
      // metadata-only, including for private choices and refinements.
      writeJson(deps.stdout, { request: {
        requestId, kind, status, createdAt,
        ...(status === 'resolved' ? { resolvedAt } : {})
      }, ...(flags.handoff ? { handoff: requestHandoff({ requestId, kind }) } : {}) });
      return 0;
    }
    if (command === 'request-start') {
      const kind = args[1];
      if (!['approval', 'choice', 'refinement'].includes(kind)) {
        throw new Error('NOFAX_REQUEST_KIND_INVALID');
      }
      const allowedFlags = ['--title', '--stdin', '--priority'];
      if (kind === 'choice') allowedFlags.push('--option', '--labeled-option');
      if (kind === 'approval') allowedFlags.push('--allow-refine');
      const { flags, positionals } = parseArgs(args.slice(2), allowedFlags);
      const priority = notificationPriorityOptions(flags.priority);
      const message = await readCliMessage(flags, positionals, deps);
      if (!message.trim()) throw new Error('NOFAX_MESSAGE_REQUIRED');
      if (flags.title !== undefined && !flags.title.trim()) throw new Error('NOFAX_TITLE_REQUIRED');
      const input = { message, ...priority, ...(flags.title === undefined ? {} : { title: flags.title }) };
      if (flags.allowRefine) input.allowRefine = true;
      if (kind === 'choice') {
        const options = flags.options ?? [];
        const allowed = normalizeOptions(options).map(({ value }) => value);
        if (allowed.length === 0) throw new Error('NOFAX_CHOICE_LIMIT');
        if (allowed.includes('timeout')) throw new Error('NOFAX_CHOICE_TIMEOUT_RESERVED');
        input.options = options;
      }
      const result = await deps.requestStartImpl(kind, input);
      if (result?.status !== 'pending' || result.mustWait !== true ||
          (result.deliveryStatus !== undefined && result.deliveryStatus !== 'uncertain')) {
        throw new Error('NOFAX_REQUEST_RESPONSE_INVALID');
      }
      const requestId = validateRequestId(result.requestId);
      const uncertain = result.deliveryStatus === 'uncertain';
      writeJson(deps.stdout, {
        status: 'pending', requestId, kind, mustWait: true,
        ...(uncertain ? { deliveryStatus: 'uncertain' } : {}),
        instruction: `${uncertain ? 'Phone notification delivery is uncertain. ' : ''}Do not infer approval or resend the request. Run nofax request-wait ${requestId} --expect-kind ${kind} until a terminal response is recorded.`
      });
      // Creating a request is never an approval, even if a response arrives immediately.
      return 3;
    }

    if (command === 'request-wait') {
      const { flags, positionals } = parseArgs(args.slice(1), ['--wait-seconds', '--local-only', '--expect-kind']);
      if (positionals.length === 0) throw new Error('NOFAX_REQUEST_ID_REQUIRED');
      const [requestId, ...rest] = positionals;
      rejectUnexpectedArgs(rest);
      const expectedKind = flags['expect-kind'];
      if (expectedKind !== undefined && !['approval', 'choice', 'refinement'].includes(expectedKind)) {
        throw new Error('NOFAX_REQUEST_KIND_INVALID');
      }
      const expected = expectedKind === undefined ? {} : { expectedKind };
      const guardFlag = expectedKind === undefined ? '' : ` --expect-kind ${expectedKind}`;
      if (flags.localOnly && flags['wait-seconds'] !== undefined) {
        throw new Error('NOFAX_REQUEST_WAIT_MODE_CONFLICT');
      }
      const waitSeconds = flags['wait-seconds'] === undefined ? 240 : parseIntegerFlag(flags['wait-seconds']);
      if (!Number.isInteger(waitSeconds) || waitSeconds < 1 || waitSeconds > 240) {
        throw new Error('NOFAX_MCP_WAIT_SECONDS_INVALID');
      }
      const result = flags.localOnly
        ? await deps.waitForResponseImpl({ requestId, ...expected }, { localOnly: true })
        : await deps.waitForResponseImpl({ requestId, waitSeconds, ...expected });
      if (result.requestId !== requestId || !['approval', 'choice', 'refinement'].includes(result.kind)) {
        throw new Error('NOFAX_REQUEST_RESPONSE_INVALID');
      }
      if (expectedKind !== undefined && result.kind !== expectedKind) throw new Error('NOFAX_REQUEST_KIND_MISMATCH');
      if (result.status === 'pending' && result.mustWait === true) {
        writeJson(deps.stdout, {
          status: 'pending', requestId, kind: result.kind, mustWait: true,
          instruction: flags.localOnly
            ? `No terminal response is recorded locally. Do not infer approval or resend the request. Run nofax request-wait ${requestId}${guardFlag} to collect a phone response, or repeat nofax request-wait ${requestId}${guardFlag} --local-only to inspect local state.`
            : `Do not infer approval or resend the request. Repeat nofax request-wait ${requestId}${guardFlag} --wait-seconds ${waitSeconds} until a terminal response is recorded.`
        });
        return 3;
      }
      if (result.status !== 'resolved' || typeof result.decision !== 'string' || !result.decision) {
        throw new Error('NOFAX_REQUEST_RESPONSE_INVALID');
      }
      const approval = result.kind === 'approval';
      if (approval && !['allow', 'deny', 'refine'].includes(result.decision)) {
        throw new Error('NOFAX_REQUEST_RESPONSE_INVALID');
      }
      writeJson(deps.stdout, {
        status: 'resolved', requestId, kind: result.kind, decision: result.decision,
        ...(result.text === undefined ? {} : { text: result.text }),
        ...(result.confirmationStatus === undefined ? {} : { confirmationStatus: result.confirmationStatus }),
        instruction: `${result.instruction} Match this ID to the original request; never reuse a decision for a different action.`
      });
      // Only a terminal approval of this exact request can return success.
      if (approval && result.decision === 'allow') return 0;
      if (approval && result.decision === 'deny') return 2;
      return 4;
    }

    if (command === 'test') {
      const { flags, positionals } = parseArgs(args.slice(1), ['--round-trip', '--refinement-round-trip', '--durable-round-trip', '--mcp', '--hooks', '--cli-recovery', '--offline', '--json']);
      rejectUnexpectedArgs(positionals);
      if ([flags.roundTrip, flags.refinementRoundTrip, flags.durableRoundTrip, flags.mcp, flags.hooks, flags.cliRecovery, flags.offline, flags.json].filter(Boolean).length > 1) {
        throw new Error('NOFAX_TEST_MODE_CONFLICT');
      }
      async function qualifyCliRecovery() {
        try {
          const testCliRecovery = overrides.testCliRecoveryImpl ?? (await import('./mcp-self-test.mjs')).testCliRecovery;
          return await testCliRecovery();
        } catch {
          return {
            cliRecovery: 'failed', metadataCheck: 'not_tested', pendingCheck: 'not_tested',
            choiceCheck: 'not_tested', approvalExitCheck: 'not_tested', authorization: 'none'
          };
        }
      }
      if (flags.cliRecovery) {
        const cli = await qualifyCliRecovery();
        writeJson(deps.stdout, {
          ...cli, nativeClient: 'not_tested', notificationDelivery: 'not_tested',
          humanApproval: 'not_tested', authorization: 'none'
        });
        return cli.cliRecovery === 'verified' ? 0 : 1;
      }
      let hooks;
      if (flags.hooks || flags.offline) {
        try {
          const testHookAdapters = overrides.testHookAdaptersImpl ?? (await import('./hook-self-test.mjs')).testHookAdapters;
          hooks = await testHookAdapters(runCli);
        } catch {
          hooks = {
            hookAdapters: 'failed', adapters: {}, nativeClient: 'not_tested',
            notificationDelivery: 'not_tested', humanApproval: 'not_tested', authorization: 'none'
          };
        }
        if (flags.hooks) {
          writeJson(deps.stdout, hooks);
          return hooks.hookAdapters === 'verified' ? 0 : 1;
        }
      }
      if (flags.mcp || flags.offline) {
        let report;
        try {
          const testMcpStdio = overrides.testMcpStdioImpl ?? (await import('./mcp-self-test.mjs')).testMcpStdio;
          report = await testMcpStdio(await readPackageVersion());
        } catch {
          report = {
            mcpStdio: 'failed', handshake: 'not_tested', toolDiscovery: 'not_tested',
            readOnlyCheck: 'not_tested', recoveryCheck: 'not_tested', nativeClient: 'not_tested',
            notificationDelivery: 'not_tested', humanApproval: 'not_tested', authorization: 'none'
          };
        }
        if (flags.offline) {
          const cli = await qualifyCliRecovery();
          const verified = report.mcpStdio === 'verified' && hooks.hookAdapters === 'verified' && cli.cliRecovery === 'verified';
          writeJson(deps.stdout, {
            offline: verified ? 'verified' : 'failed', mcp: report, hooks, cli,
            nativeClient: 'not_tested', notificationDelivery: 'not_tested',
            humanApproval: 'not_tested', authorization: 'none'
          });
          return verified ? 0 : 1;
        }
        writeJson(deps.stdout, report);
        return report.mcpStdio === 'verified' ? 0 : 1;
      }
      const config = await deps.loadConfigImpl({ env: deps.env });
      if (flags.durableRoundTrip) {
        const started = await deps.requestStartImpl('choice', {
          title: 'Nofax durable connection test',
          message: 'Tap Confirm test to verify durable phone responses. This is only a diagnostic; no action is authorized.',
          options: [{ value: 'confirm-test', label: 'Confirm test' }]
        });
        if (started?.status !== 'pending' || started.mustWait !== true ||
            (started.deliveryStatus !== undefined && started.deliveryStatus !== 'uncertain')) {
          throw new Error('NOFAX_TEST_RESPONSE_INVALID');
        }
        const requestId = validateRequestId(started.requestId);
        deps.stderr.write(`nofax: diagnostic request ${requestId}; recover with nofax request-wait ${requestId}. Do not resend automatically.\n`);
        if (started.deliveryStatus === 'uncertain') {
          deps.stderr.write('nofax: phone notification delivery is uncertain.\n');
        }
        const result = await deps.waitForResponseImpl({
          requestId, waitSeconds: Math.min(config.timeoutSeconds, 240)
        });
        if (result?.requestId !== requestId || result.kind !== 'choice') {
          throw new Error('NOFAX_TEST_RESPONSE_INVALID');
        }
        if (result.status === 'pending' && result.mustWait === true) {
          writeJson(deps.stdout, { durableRoundTrip: 'pending', requestId, authorization: 'none' });
          return 3;
        }
        if (result.status !== 'resolved' || result.decision !== 'confirm-test') {
          throw new Error('NOFAX_TEST_RESPONSE_INVALID');
        }
        writeJson(deps.stdout, { durableRoundTrip: 'verified', requestId, authorization: 'none' });
        return 0;
      }
      if (flags.refinementRoundTrip) {
        const testText = 'nofax-test';
        const result = await deps.requestRefinementImpl({
          config,
          title: 'Nofax refinement test',
          message: `Tap Refine and enter exactly "${testText}". This is only a diagnostic; no action is authorized. Do not enter secrets.`
        });
        if (result?.decision === 'timeout') {
          writeJson(deps.stdout, { refinementRoundTrip: 'timeout', authorization: 'none' });
          return 3;
        }
        if (result?.decision !== 'refine' || typeof result.text !== 'string') {
          throw new Error('NOFAX_TEST_RESPONSE_INVALID');
        }
        // Never echo human-entered text or treat a refinement as approval.
        const verified = result.text === testText;
        writeJson(deps.stdout, { refinementRoundTrip: verified ? 'verified' : 'mismatch', authorization: 'none' });
        return verified ? 0 : 1;
      }
      if (flags.roundTrip) {
        // A diagnostic choice exercises the response path without an Allow
        // button, a guarded action, or any reusable approval decision.
        const result = await deps.requestChoiceImpl({
          config,
          title: 'Nofax connection test',
          message: 'Tap Confirm test to verify phone responses. This is only a diagnostic; no action is authorized.',
          options: [{ value: 'confirm-test', label: 'Confirm test' }]
        });
        if (result?.decision === 'confirm-test') {
          writeJson(deps.stdout, { roundTrip: 'verified', authorization: 'none' });
          return 0;
        }
        if (result?.decision === 'timeout') {
          writeJson(deps.stdout, { roundTrip: 'timeout', authorization: 'none' });
          return 3;
        }
        throw new Error('NOFAX_TEST_RESPONSE_INVALID');
      }
      return await publishOneWay(deps, {
        config,
        title: 'Nofax is connected',
        message: 'If you can read this on your phone, Nofax is ready.'
      }, flags.json, 'Test notification sent.');
    }

    if (command === 'notify') {
      const { flags, positionals } = parseArgs(args.slice(1), ['--title', '--stdin', '--priority', '--json']);
      const priority = notificationPriorityOptions(flags.priority);
      const message = await readCliMessage(flags, positionals, deps);
      const config = await deps.loadConfigImpl({ env: deps.env });
      return await publishOneWay(deps, {
        config,
        title: flags.title ?? 'Nofax',
        message,
        ...priority
      }, flags.json, 'Notification sent.');
    }

    if (command === 'approve') {
      const { flags, positionals } = parseArgs(args.slice(1), ['--title', '--stdin', '--allow-refine', '--timeout', '--priority']);
      const timeout = blockingTimeoutOptions(flags.timeout);
      const priority = notificationPriorityOptions(flags.priority);
      const message = await readCliMessage(flags, positionals, deps);
      const config = await deps.loadConfigImpl({ env: deps.env });
      const result = await deps.requestApprovalImpl({
        config,
        ...timeout,
        ...priority,
        title: flags.title ?? 'Nofax approval',
        message,
        ...(flags.allowRefine ? { includeRefine: true } : {})
      });
      if (flags.allowRefine && result.decision === 'refine' &&
          typeof result.text === 'string' && result.text.trim()) {
        writeJson(deps.stdout, { decision: 'refine', text: result.text });
        // A refinement is feedback, never authorization to perform the action.
        return 4;
      }
      writeJson(deps.stdout, { decision: result.decision });
      // Shell callers must not mistake a denied or invalid decision for approval.
      if (result.decision === 'allow') return 0;
      if (result.decision === 'deny') return 2;
      return result.decision === 'timeout' ? 3 : 1;
    }

    if (command === 'choice') {
      const { flags, positionals } = parseArgs(args.slice(1), ['--title', '--option', '--labeled-option', '--stdin', '--timeout', '--priority']);
      const timeout = blockingTimeoutOptions(flags.timeout);
      const priority = notificationPriorityOptions(flags.priority);
      const message = await readCliMessage(flags, positionals, deps);
      const options = flags.options ?? [];
      const allowed = normalizeOptions(options).map(({ value }) => value);
      if (allowed.length === 0) throw new Error('NOFAX_CHOICE_LIMIT');
      if (allowed.includes('timeout')) throw new Error('NOFAX_CHOICE_TIMEOUT_RESERVED');
      const config = await deps.loadConfigImpl({ env: deps.env });
      const result = await deps.requestChoiceImpl({
        config,
        ...timeout,
        ...priority,
        title: flags.title ?? 'Nofax choice',
        message,
        options
      });
      if (result?.decision === 'timeout') {
        writeJson(deps.stdout, { status: 'timeout' });
        return 3;
      }
      if (!allowed.includes(result?.decision)) throw new Error('NOFAX_CHOICE_RESPONSE_INVALID');
      // Choices do not grant approval, even when a caller names one "allow".
      writeJson(deps.stdout, { status: 'selected', choice: result.decision });
      return 0;
    }

    if (command === 'refine') {
      const { flags, positionals } = parseArgs(args.slice(1), ['--title', '--stdin', '--timeout', '--priority']);
      const timeout = blockingTimeoutOptions(flags.timeout);
      const priority = notificationPriorityOptions(flags.priority);
      const message = await readCliMessage(flags, positionals, deps);
      const config = await deps.loadConfigImpl({ env: deps.env });
      const result = await deps.requestRefinementImpl({
        config,
        ...timeout,
        ...priority,
        title: flags.title ?? 'Nofax refinement',
        message
      });
      writeJson(deps.stdout, {
        decision: result.decision,
        ...(result.text === undefined ? {} : { text: result.text })
      });
      // A zero exit code must mean an actual, nonempty human refinement.
      if (result.decision === 'refine') {
        return typeof result.text === 'string' && result.text.trim() ? 0 : 1;
      }
      if (result.decision === 'deny') return 2;
      return result.decision === 'timeout' ? 3 : 1;
    }

    if (command === 'mcp') {
      rejectUnexpectedArgs(args.slice(1));
      await deps.runMcpServerImpl();
      return 0;
    }

    if (command === 'mcp-config') {
      const { flags, positionals } = parseArgs(args.slice(1), ['--npx-cmd', '--installed', '--nofax-cmd', '--check', '--explain']);
      const [client, ...rest] = positionals;
      rejectUnexpectedArgs(rest);
      if (!['vscode', 'gemini', 'claude-code', 'claude-desktop', 'pi', 'codex'].includes(client)) throw new Error('NOFAX_MCP_CLIENT_UNSUPPORTED');
      if (flags.explain && !flags.check) throw new Error('NOFAX_MCP_EXPLAIN_REQUIRES_CHECK');
      if ([flags.npxCmd, flags.installed, flags.nofaxCmd].filter(Boolean).length > 1) {
        throw new Error('NOFAX_MCP_LAUNCHER_CONFLICT');
      }
      const preview = mcpConfigPreview(client, flags);
      if (flags.check) {
        let result;
        try {
          const text = await readStdin(deps.stdinText, deps.stdinStream);
          const settings = parseUniqueEnvelope(text, { nested: true, preserveNumbers: true });
          assertRepresentableHookValues(settings);
          result = client === 'codex'
            ? checkCodexMcpConfig(settings, preview.mcp_servers.nofax, flags.explain)
            : checkMcpConfig(settings, preview, flags.explain);
        } catch {
          // Settings can contain unrelated credentials; never echo their contents.
          throw new Error('NOFAX_MCP_SETTINGS_INVALID');
        }
        writeJson(deps.stdout, result);
        return result.settingsCheck === 'matches_preview' ? 0 : 1;
      }
      if (client === 'codex') {
        const { command: executable, args: launchArgs, tool_timeout_sec } = preview.mcp_servers.nofax;
        deps.stdout.write(`[mcp_servers.nofax]\ncommand = ${JSON.stringify(executable)}\nargs = ${JSON.stringify(launchArgs)}\ntool_timeout_sec = ${tool_timeout_sec}\n`);
      } else {
        deps.stdout.write(`${JSON.stringify(preview, null, 2)}\n`);
      }
      return 0;
    }

    if (command === 'hook-config') {
      const { flags, positionals } = parseArgs(args.slice(1), ['--nofax-cmd', '--check', '--explain']);
      const [adapter, ...rest] = positionals;
      if (!adapter) throw new Error('NOFAX_HOOK_REQUIRED');
      rejectUnexpectedArgs(rest);
      if (!['claude', 'codex', 'gemini'].includes(adapter)) {
        throw new Error('NOFAX_HOOK_UNSUPPORTED');
      }
      if (flags.explain && !flags.check) throw new Error('NOFAX_HOOK_EXPLAIN_REQUIRES_CHECK');
      let config;
      try {
        config = await rawLoadConfig({ env: deps.env });
      } catch (error) {
        // The preview must not disclose configuration contents or filesystem paths.
        throw new Error(error?.message === 'NOFAX_NOT_INITIALIZED'
          ? 'NOFAX_NOT_INITIALIZED: run nofax init'
          : 'NOFAX_CONFIG_UNAVAILABLE: run nofax doctor');
      }
      if (isLegacyRepeatedTopic(config.topic)) {
        throw new Error('NOFAX_LEGACY_TOPIC_ROTATION_REQUIRED: run nofax init --force');
      }
      const preview = hookConfigPreview(adapter, config.timeoutSeconds, flags.nofaxCmd);
      if (flags.check) {
        const text = await readStdin(deps.stdinText, deps.stdinStream);
        let settings;
        try {
          settings = parseUniqueEnvelope(text, { nested: true, preserveNumbers: true });
          assertRepresentableHookValues(settings);
        } catch {
          throw new Error('NOFAX_HOOK_SETTINGS_INVALID');
        }
        const result = checkHookConfig(settings, preview, adapter, flags.explain);
        writeJson(deps.stdout, result);
        return result.settingsCheck === 'matches_preview' ? 0 : 1;
      }
      deps.stdout.write(`${JSON.stringify(preview, null, 2)}\n`);
      return 0;
    }

    if (command === 'hook') {
      const adapter = args[1];
      if (!adapter) throw new Error('NOFAX_HOOK_REQUIRED');
      rejectUnexpectedArgs(args.slice(2));
      if (!['claude', 'codex', 'gemini'].includes(adapter)) {
        throw new Error('NOFAX_HOOK_UNSUPPORTED');
      }
      try {
        return await runHook(adapter, deps);
      } catch (error) {
        if (adapter === 'gemini') {
          deps.stderr.write(`nofax: ${safeDiagnostic(error)}\n`);
          writeJson(deps.stdout, { decision: 'ask' });
          return 0;
        }
        if (adapter === 'claude' || adapter === 'codex') {
          deps.stderr.write(`nofax: ${safeDiagnostic(error)}\n`);
          deps.stderr.write('nofax: no remote decision; continuing with native approval.\n');
          return 0;
        }
        throw error;
      }
    }

    throw new Error('NOFAX_UNKNOWN_COMMAND');
  } catch (error) {
    deps.stderr.write(`nofax: ${safeDiagnostic(error)}\n`);
    return 1;
  }
}
