import { chmod, link, mkdir, open, opendir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { normalizeServer, resolveNofaxHome, validateTopic } from './config.mjs';
import { boundRefinementText } from './response-text.mjs';
import { parseUniqueEnvelope } from './json-envelope.mjs';

const REQUEST_ID = /^nfx_[A-Za-z0-9_-]{20,80}$/;
const RESPONSE_TOPIC = /^nofax_r_[A-Za-z0-9_-]{20,120}$/;
const PHONE_TOPIC = /^[A-Za-z0-9_-]{24,128}$/;
const KINDS = new Set(['approval', 'choice', 'refinement']);
const STATUSES = new Set(['pending', 'resolved']);
const MAX_REQUEST_RECORD_BYTES = 64 * 1024;

export function validateRequestId(value) {
  if (typeof value !== 'string' || !REQUEST_ID.test(value)) throw new Error('NOFAX_REQUEST_ID_INVALID');
  return value;
}

function parseRequestTimestamp(value) {
  if (typeof value !== 'string') return NaN;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return NaN;
  // Date.parse normalizes impossible calendar days even with alternate time
  // separators, surrounding whitespace, or signed six-digit ISO years.
  const calendar = /^\s*([+-]\d{6}|\d{4})-(\d{2})-(\d{2})(?!\d)/.exec(value);
  if (!calendar) return parsed; // Preserve preexisting non-ISO record compatibility.
  const year = Number(calendar[1]);
  const month = Number(calendar[2]);
  const day = Number(calendar[3]);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return day >= 1 && day <= daysInMonth ? parsed : NaN;
}

function validateRequest(input) {
  if (!input || input.version !== 1) throw new Error('NOFAX_REQUEST_VERSION');
  const requestId = validateRequestId(input.requestId);
  if (!KINDS.has(input.kind)) throw new Error('NOFAX_REQUEST_KIND_INVALID');
  if (typeof input.responseTopic !== 'string' || !RESPONSE_TOPIC.test(input.responseTopic)) throw new Error('NOFAX_RESPONSE_TOPIC_INVALID');
  const rawAllowed = input.allowed;
  if (!Array.isArray(rawAllowed) || rawAllowed.length < 1 || rawAllowed.length > 3) {
    throw new Error('NOFAX_REQUEST_ALLOWED_INVALID');
  }
  // Persist the bounded, own indexed authority, never inherited values or a
  // caller-controlled iterator that can add or substitute decisions.
  const allowed = Array.from({ length: rawAllowed.length }, (_, index) => {
    const descriptor = Object.getOwnPropertyDescriptor(rawAllowed, index);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw new Error('NOFAX_REQUEST_ALLOWED_INVALID');
    const value = descriptor.value;
    if (typeof value !== 'string') throw new Error('NOFAX_REQUEST_ALLOWED_INVALID');
    return value.trim();
  });
  if (allowed.some((value) => !value || value.length > 80 || !value.isWellFormed()) ||
      new Set(allowed).size !== allowed.length) {
    throw new Error('NOFAX_REQUEST_ALLOWED_INVALID');
  }
  // An imported record cannot turn an approval or refinement into an
  // arbitrary choice by changing its stored allowed values.
  if (input.kind === 'approval' &&
      (!allowed.includes('allow') || !allowed.includes('deny') ||
       allowed.some((value) => !['allow', 'deny', 'refine'].includes(value)))) {
    throw new Error('NOFAX_REQUEST_ALLOWED_INVALID');
  }
  if (input.kind === 'refinement' && (allowed.length !== 1 || allowed[0] !== 'refine')) {
    throw new Error('NOFAX_REQUEST_ALLOWED_INVALID');
  }
  if (!STATUSES.has(input.status)) throw new Error('NOFAX_REQUEST_STATUS_INVALID');
  if (input.status === 'pending' &&
      (input.resolvedAt !== undefined || input.decision !== undefined || input.text !== undefined)) {
    // Do not silently strip a legacy denial or private human text and then
    // treat its record as a fresh, unresolved approval request.
    throw new Error('NOFAX_REQUEST_PENDING_TERMINAL_FIELDS_INVALID');
  }
  const createdAtMs = parseRequestTimestamp(input.createdAt);
  if (!Number.isFinite(createdAtMs)) throw new Error('NOFAX_REQUEST_CREATED_AT_INVALID');
  const hasServer = input.server !== undefined;
  const hasTopic = input.topic !== undefined;
  if (hasServer !== hasTopic) throw new Error('NOFAX_REQUEST_TRANSPORT_INVALID');
  const base = {
    version: 1,
    requestId,
    kind: input.kind,
    responseTopic: input.responseTopic,
    allowed,
    status: input.status,
    createdAt: input.createdAt
  };
  if (hasServer) {
    if (typeof input.server !== 'string' || typeof input.topic !== 'string' || !PHONE_TOPIC.test(input.topic)) {
      throw new Error('NOFAX_REQUEST_TRANSPORT_INVALID');
    }
    base.server = normalizeServer(input.server);
    base.topic = input.topic;
  }
  if (input.status === 'resolved') {
    const resolvedAtMs = parseRequestTimestamp(input.resolvedAt);
    // A terminal decision cannot precede the request it purportedly resolved.
    if (!Number.isFinite(resolvedAtMs) || resolvedAtMs < createdAtMs) throw new Error('NOFAX_REQUEST_RESOLVED_AT_INVALID');
    if (typeof input.decision !== 'string') throw new Error('NOFAX_REQUEST_DECISION_INVALID');
    const decision = input.decision.trim();
    if (!allowed.includes(decision)) throw new Error('NOFAX_REQUEST_DECISION_INVALID');
    // A choice can literally be named 'refine' without granting permission to
    // persist private refinement text. Validate both the kind and decision.
    const needsRefinementText = decision === 'refine' && input.kind !== 'choice';
    if (!needsRefinementText && input.text !== undefined) throw new Error('NOFAX_REQUEST_TEXT_INVALID');
    if (needsRefinementText && (typeof input.text !== 'string' || !input.text.trim())) {
      throw new Error('NOFAX_REQUEST_TEXT_INVALID');
    }
    base.resolvedAt = input.resolvedAt;
    base.decision = decision;
    if (input.text !== undefined) {
      // JSON can preserve escaped lone surrogates even after strict UTF-8 decoding.
      if (typeof input.text !== 'string' || !input.text.trim() || !input.text.isWellFormed()) {
        throw new Error('NOFAX_REQUEST_TEXT_INVALID');
      }
      base.text = boundRefinementText(input.text);
    }
  }
  return base;
}

function paths({ home, env, requestId }) {
  const root = resolveNofaxHome({ home, env });
  const requestsRoot = join(root, 'requests');
  const normalizedRequestId = validateRequestId(requestId);
  return {
    requestsRoot,
    file: join(requestsRoot, `${normalizedRequestId}.json`),
    terminal: join(requestsRoot, `${normalizedRequestId}.terminal.json`)
  };
}

async function readBoundedRecord(path, tooLargeCode, invalidUtf8Code) {
  const file = await open(path, 'r');
  try {
    // A corrupt local request record must not allocate unbounded memory during
    // status inspection, cleanup, or recovery of a terminal human decision.
    const buffer = Buffer.allocUnsafe(MAX_REQUEST_RECORD_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > MAX_REQUEST_RECORD_BYTES) throw new Error(tooLargeCode);
    try {
      // A replacement character must not silently change persisted human
      // decisions or refinement text when a request record is corrupted.
      return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length));
    } catch {
      throw new Error(invalidUtf8Code);
    }
  } finally {
    await file.close();
  }
}

async function loadTerminalClaim(path, requestId) {
  try {
    const terminal = validateRequest(parseUniqueEnvelope(await readBoundedRecord(path, 'NOFAX_REQUEST_TERMINAL_TOO_LARGE', 'NOFAX_REQUEST_TERMINAL_INVALID_UTF8'), { preserveTopLevelNumbers: ['version'] }));
    if (terminal.status !== 'resolved') throw new Error('NOFAX_REQUEST_TERMINAL_INVALID');
    if (terminal.requestId !== requestId) throw new Error('NOFAX_REQUEST_ID_MISMATCH');
    return terminal;
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    if (error instanceof SyntaxError) throw new Error('NOFAX_REQUEST_TERMINAL_INVALID_JSON');
    throw error;
  }
}

async function createExclusiveRecord(path, value, tooLargeCode) {
  // Enforce the reader's byte limit before creating any durable artifact.
  const serialized = `${JSON.stringify(value, null, 2)}\n`;
  if (Buffer.byteLength(serialized, 'utf8') > MAX_REQUEST_RECORD_BYTES) throw new Error(tooLargeCode);
  const temp = `${path}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
  // Exclusive creation prevents a pre-existing hardlink or symlink from
  // redirecting writes; cleanup is limited to the temporary file we created.
  const handle = await open(temp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(serialized, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    try { await chmod(temp, 0o600); } catch {}
    try {
      await link(temp, path);
      try { await chmod(path, 0o600); } catch {}
      return true;
    } catch (error) {
      if (error?.code === 'EEXIST') return false;
      throw error;
    }
  } finally {
    try { await unlink(temp); } catch {}
  }
}

export async function savePendingRequest({ home, env, request }) {
  const normalized = validateRequest(request);
  if (normalized.status !== 'pending') throw new Error('NOFAX_REQUEST_NOT_PENDING');
  // New records must use a strong notification topic. Keep the looser read
  // contract for historical denials and other already-persisted decisions.
  if (normalized.topic !== undefined) validateTopic(normalized.topic);
  const { requestsRoot, file, terminal } = paths({ home, env, requestId: normalized.requestId });
  await mkdir(requestsRoot, { recursive: true, mode: 0o700 });
  if (await loadTerminalClaim(terminal, normalized.requestId) !== null) {
    throw new Error('NOFAX_REQUEST_ALREADY_EXISTS');
  }
  if (!await createExclusiveRecord(file, normalized, 'NOFAX_REQUEST_TOO_LARGE')) {
    throw new Error('NOFAX_REQUEST_ALREADY_EXISTS');
  }
  return normalized;
}

export async function discardPendingRequest({ home, env, requestId }) {
  const { file, terminal } = paths({ home, env, requestId });
  if (await loadTerminalClaim(terminal, requestId) !== null) return false;
  try {
    const current = validateRequest(parseUniqueEnvelope(await readBoundedRecord(file, 'NOFAX_REQUEST_TOO_LARGE', 'NOFAX_REQUEST_INVALID_UTF8'), { preserveTopLevelNumbers: ['version'] }));
    if (current.requestId !== requestId) throw new Error('NOFAX_REQUEST_ID_MISMATCH');
    if (current.status !== 'pending') return false;
    await unlink(file);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    if (error instanceof SyntaxError) throw new Error('NOFAX_REQUEST_INVALID_JSON');
    throw error;
  }
}

export async function loadRequest({ home, env, requestId }) {
  const { file, terminal } = paths({ home, env, requestId });
  const claimed = await loadTerminalClaim(terminal, requestId);
  if (claimed !== null) return claimed;
  try {
    const request = validateRequest(parseUniqueEnvelope(await readBoundedRecord(file, 'NOFAX_REQUEST_TOO_LARGE', 'NOFAX_REQUEST_INVALID_UTF8'), { preserveTopLevelNumbers: ['version'] }));
    if (request.requestId !== requestId) throw new Error('NOFAX_REQUEST_ID_MISMATCH');
    return request;
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error('NOFAX_REQUEST_NOT_FOUND');
    if (error instanceof SyntaxError) throw new Error('NOFAX_REQUEST_INVALID_JSON');
    throw error;
  }
}

export async function resolveRequestWithClaim({ home, env, requestId, response, resolvedAt = new Date().toISOString() }) {
  const current = await loadRequest({ home, env, requestId });
  if (current.status === 'resolved') return { request: current, claimed: false };
  if (!response || typeof response.decision !== 'string') throw new Error('NOFAX_REQUEST_DECISION_INVALID');
  const decision = response.decision.trim();
  if (!current.allowed.includes(decision)) throw new Error('NOFAX_REQUEST_DECISION_INVALID');
  const resolved = validateRequest({
    ...current,
    status: 'resolved',
    resolvedAt,
    decision,
    ...(response.text === undefined ? {} : { text: response.text })
  });
  const { terminal } = paths({ home, env, requestId });
  if (!await createExclusiveRecord(terminal, resolved, 'NOFAX_REQUEST_TERMINAL_TOO_LARGE')) {
    return { request: await loadRequest({ home, env, requestId }), claimed: false };
  }
  return { request: resolved, claimed: true };
}

export async function resolveRequest(options) {
  return (await resolveRequestWithClaim(options)).request;
}

function parseHistoryBound(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) {
    throw new Error('NOFAX_REQUEST_HISTORY_TIME_INVALID');
  }
  const parsed = parseRequestTimestamp(value);
  const canonical = value.length === 20 ? `${value.slice(0, -1)}.000Z` : value;
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== canonical) {
    throw new Error('NOFAX_REQUEST_HISTORY_TIME_INVALID');
  }
  return parsed;
}

export function validateRequestHistoryFilters({ kind, status, since, before, timeField = 'created' } = {}) {
  if (kind !== undefined && !KINDS.has(kind)) throw new Error('NOFAX_REQUEST_KIND_INVALID');
  if (status !== undefined && !STATUSES.has(status)) throw new Error('NOFAX_REQUEST_STATUS_INVALID');
  if (timeField !== 'created' && timeField !== 'resolved') throw new Error('NOFAX_REQUEST_HISTORY_TIME_FIELD_INVALID');
  if (timeField === 'resolved' && status === 'pending') throw new Error('NOFAX_REQUEST_HISTORY_STATUS_CONFLICT');
  const sinceMs = since === undefined ? -Infinity : parseHistoryBound(since);
  const beforeMs = before === undefined ? Infinity : parseHistoryBound(before);
  if (sinceMs >= beforeMs) throw new Error('NOFAX_REQUEST_HISTORY_WINDOW_INVALID');
  return { sinceMs, beforeMs };
}

async function listRequests({ home, env, limit = 20, includeResolved = false, kind, status, since, before, timeField = 'created' } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('NOFAX_REQUEST_LIMIT_INVALID');
  const { sinceMs, beforeMs } = validateRequestHistoryFilters({ kind, status, since, before, timeField });
  const root = resolveNofaxHome({ home, env });
  const requestsRoot = join(root, 'requests');
  let directory;
  try {
    directory = await opendir(requestsRoot);
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  const results = [];
  const timestamp = (request) => Date.parse(timeField === 'resolved' ? request.resolvedAt : request.createdAt);
  const newestFirst = (left, right) => timestamp(right) - timestamp(left) || right.requestId.localeCompare(left.requestId);
  for await (const { name } of directory) {
    if (!name.endsWith('.json')) continue;
    const requestId = includeResolved && name.endsWith('.terminal.json')
      ? name.slice(0, -'.terminal.json'.length)
      : name.slice(0, -5);
    if (!REQUEST_ID.test(requestId)) continue;
    try {
      const request = await loadRequest({ home: root, requestId });
      if (!includeResolved && request.status !== 'pending') continue;
      if (kind !== undefined && request.kind !== kind) continue;
      // Both the original record and a terminal claim can name the same request.
      // Deduplicate only the bounded result set, preferring a resolved observation.
      const existing = results.findIndex((entry) => entry.requestId === requestId);
      if (existing !== -1) {
        if (results[existing].status === 'resolved' && request.status !== 'resolved') continue;
        results.splice(existing, 1);
      }
      // Remove a previously observed pending entry if a later terminal claim
      // no longer matches the filter. All records are validated before filtering.
      if (status !== undefined && request.status !== status) continue;
      if (timeField === 'resolved' && request.status !== 'resolved') continue;
      const requestMs = timestamp(request);
      if (requestMs < sinceMs || requestMs >= beforeMs) continue;
      // Scan every file to retain fail-closed validation, but keep only the newest limit records in memory.
      if (results.length === limit && newestFirst(request, results[results.length - 1]) >= 0) continue;
      results.push(request);
      results.sort(newestFirst);
      if (results.length > limit) results.pop();
    } catch (error) {
      if (error?.message === 'NOFAX_REQUEST_NOT_FOUND') continue;
      throw error;
    }
  }
  return results;
}

export async function listPendingRequests(options = {}) {
  return listRequests({ ...options, includeResolved: false, kind: undefined, status: undefined, since: undefined, before: undefined, timeField: 'created' });
}

export async function listRequestHistory(options = {}) {
  const requests = await listRequests({ ...options, includeResolved: true });
  return requests.map(({ requestId, kind, status, createdAt, resolvedAt }) => ({
    requestId, kind, status, createdAt, ...(status === 'resolved' ? { resolvedAt } : {})
  }));
}
