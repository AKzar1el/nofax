import { createRequestId, createResponseTopic, parseResponseMessage } from './protocol.mjs';
import { normalizeServer, validateTopic } from './config.mjs';
import { parseUniqueEnvelope } from './json-envelope.mjs';

const MAX_TITLE = 120;
const MAX_MESSAGE = 2200;
const MAX_NTFY_MESSAGE_BYTES = 4096;
const MAX_NTFY_POLL_RESPONSE_BYTES = 1_048_576;
const DEFAULT_REFINE_SHORTCUT = 'Nofax Refine';
const POLL_TIMEOUT = Symbol('NOFAX_POLL_TIMEOUT');
const PUBLISH_TIMEOUT = Symbol('NOFAX_PUBLISH_TIMEOUT');
const PUBLISH_CANCELLED = Symbol('NOFAX_PUBLISH_CANCELLED');
const DEFAULT_PUBLISH_TIMEOUT_MS = 15_000;
const MAX_TIMER_TIMEOUT_MS = 2_147_483_647;
const actionGraphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const RGI_EMOJI_TAG_FLAGS = new Set(['gbeng', 'gbsct', 'gbwls']);
// ntfy rejects invalid, unauthorized, oversized, and rate-limited requests
// before accepting the message. These must not leave orphan approvals.
const NOT_APPLIED_PUBLISH_STATUSES = new Set([400, 401, 403, 413, 429]);
const AUTH_PREFLIGHT_ERRORS = new Set([
  'NOFAX_NTFY_AUTH_TOKEN_INVALID', 'NOFAX_NTFY_AUTH_SERVER_INVALID', 'NOFAX_NTFY_AUTH_REQUIRES_HTTPS'
]);

function visibleNotificationText(value) {
  // Never let untrusted notification text visually alter its own display.
  // Keep genuine emoji flags and ideographic variation sequences, but expose
  // supplementary invisible selectors or tags hidden in ordinary words.
  if (typeof value !== 'string') return value;
  const characters = [...value];
  let characterIndex = 0;
  return [...actionGraphemeSegmenter.segment(value)].map(({ segment }) => {
    const graphemeCharacters = [...segment];
    const tagCode = emojiTagCode(segment);
    const visible = tagCode === null
      ? graphemeCharacters.map((character, index) => {
        const previous = characters[characterIndex + index - 1] ?? '';
        if (/[\u{e0100}-\u{e01ef}]/u.test(character) && /\p{Unified_Ideograph}/u.test(previous)) return character;
        return visibleNotificationCharacter(character, characters, characterIndex + index);
      }).join('')
      : RGI_EMOJI_TAG_FLAGS.has(tagCode) ? segment : '\u{1f3f4}[tag:' + tagCode + ']';
    characterIndex += graphemeCharacters.length;
    return visible;
  }).join('');
}

function visibleNotificationTitle(value) {
  const visible = visibleNotificationText(value);
  // Titles are single-line; a raw newline could impersonate notification body text.
  return typeof visible === 'string' ? visible.replace(/\n/g, '\\u000a') : visible;
}

function visibleNotificationCharacter(character, characters, index) {
  if (/[\ufe00-\ufe0d]/u.test(character)) {
    // Keep Han variants in notices, but expose selectors hidden in ordinary words.
    if (/\p{Unified_Ideograph}/u.test(characters[index - 1] ?? '')) return character;
    return `\\u${character.codePointAt(0).toString(16).padStart(4, '0')}`;
  }
  if (character === '\ufe0e' || character === '\ufe0f') {
    // Keep genuine emoji presentation and keycap sequences, not invisible
    // variation selectors inserted into ordinary approval words.
    let previous = index - 1;
    while (previous >= 0 && /\p{Emoji_Modifier}/u.test(characters[previous])) previous--;
    if (/\p{Extended_Pictographic}/u.test(characters[previous] ?? '') ||
        (character === '\ufe0f' && /^[0-9#*]$/.test(characters[index - 1] ?? '') &&
         characters[index + 1] === '\u20e3')) return character;
    return `\\u${character.codePointAt(0).toString(16).padStart(4, '0')}`;
  }
  // Preserve genuine emoji ZWJ sequences, including skin-tone modifiers, but
  // expose joiners hidden inside decision words rather than disguising choices.
  if (character === '\u200c' || character === '\u200d') {
    let before = index - 1;
    while (before >= 0 && /[\ufe0e\ufe0f\p{Emoji_Modifier}]/u.test(characters[before])) before--;
    if (character === '\u200d' &&
        /\p{Extended_Pictographic}/u.test(characters[before] ?? '') &&
        /\p{Extended_Pictographic}/u.test(characters[index + 1] ?? '')) {
      return character;
    }
    return `\\u${character.codePointAt(0).toString(16).padStart(4, '0')}`;
  }
  // Cover the entire default-ignorable property, not just known controls.
  // Braille blank and interlinear annotations are not default-ignorable.
  if (/[\p{Default_Ignorable_Code_Point}\x00-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029\u2800\ufff9-\ufffb]/u.test(character)) {
    const point = character.codePointAt(0);
    return point <= 0xffff
      ? `\\u${point.toString(16).padStart(4, '0')}`
      : `\\u{${point.toString(16)}}`;
  }
  return character;
}

function visibleActionCharacter(character, characters, index) {
  if (character === '\n') return '\\u000a';
  // Default-ignorable characters may disappear on phone fonts. Preserve only
  // the existing contextual emoji presentation/joiner exceptions below.
  if (/\p{Default_Ignorable_Code_Point}/u.test(character) &&
      !/[\u200d\ufe0e\ufe0f]/u.test(character)) {
    const point = character.codePointAt(0);
    return point <= 0xffff
      ? `\\u${point.toString(16).padStart(4, '0')}`
      : `\\u{${point.toString(16)}}`;
  }
  // Unusual Unicode spaces can make distinct phone choices look identical.
  // Keep ordinary ASCII word spacing; only expose the ambiguous variants.
  if (character !== ' ' && /\p{Space_Separator}/u.test(character)) {
    return `\\u${character.codePointAt(0).toString(16).padStart(4, '0')}`;
  }
  return visibleNotificationCharacter(character, characters, index);
}

function emojiTagCode(segment) {
  const match = /^\u{1f3f4}([\u{e0061}-\u{e007a}]+)\u{e007f}$/u.exec(segment);
  return match === null ? null : [...match[1]].map((tag) =>
    String.fromCodePoint(tag.codePointAt(0) - 0xe0000)).join('');
}

function safeSliceEnd(text, end) {
  // A code-unit boundary can split a joined emoji or combining sequence.
  for (const { segment, index } of actionGraphemeSegmenter.segment(text)) {
    if (index + segment.length > end) return index;
  }
  return text.length;
}

function completeEscapeEnd(text, end) {
  // The visible control escapes are ASCII graphemes, but a partial escape
  // would conceal which control was present. Inspect only the cut boundary.
  const start = Math.max(0, end - 9);
  const window = text.slice(start, end + 9);
  for (const match of window.matchAll(/\\u(?:[0-9a-fA-F]{4}|\{[0-9a-fA-F]{1,6}\})/g)) {
    const offset = start + match.index;
    if (offset < end && offset + match[0].length > end) {
      return safeSliceEnd(text, offset);
    }
  }
  return end;
}

function boundChoiceLabel(value) {
  const segments = [];
  let renderedLength = 0;
  let visibleContent = 0;
  const characters = [...value];
  let characterIndex = 0;
  for (const { segment } of actionGraphemeSegmenter.segment(value)) {
    // Action labels are single-line and must not hide/reorder the human's choices.
    // Clip by whole graphemes so a joined emoji or flag cannot become a
    // misleading partial symbol. Preserve atomic visible control escapes too.
    const graphemeCharacters = [...segment];
    // Only registered RGI tag flags have a reliable emoji presentation.
    // Other complete tag sequences look like plain black flags on many phones;
    // show their code visibly rather than silently hiding a decision label.
    const tagCode = emojiTagCode(segment);
    const visible = tagCode === null
      ? graphemeCharacters.map((character, index) =>
        visibleActionCharacter(character, characters, characterIndex + index)).join('')
      : RGI_EMOJI_TAG_FLAGS.has(tagCode) ? segment : `\u{1f3f4}[tag:${tagCode}]`;
    characterIndex += graphemeCharacters.length;
    if (renderedLength + visible.length > 32) {
      // An explicit marker prevents a clipped action from looking complete.
      while (renderedLength > 31) {
        const removed = segments.pop();
        renderedLength -= removed.text.length;
        if (removed.hasContent) visibleContent -= 1;
      }
      segments.push({ text: '…', hasContent: false });
      break;
    }
    // Escaped blank fillers are diagnostic captions, not meaningful choices.
    const hasContent = /[\p{L}\p{N}\p{P}\p{S}]/u.test(segment.replace(/[\p{Default_Ignorable_Code_Point}\u2800]/gu, ''));
    segments.push({ text: visible, fallback: tagCode === null ? visible : '\u{1f3f4}', hasContent });
    renderedLength += visible.length;
    if (hasContent) visibleContent += 1;
  }
  if (!visibleContent) throw new Error('NOFAX_CHOICE_INVALID');
  return {
    label: segments.map((segment) => segment.text).join(''),
    fallback: segments.map((segment) => segment.fallback ?? segment.text).join('')
  };
}

function boundText(value, max, name) {
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error(`NOFAX_${name}_REQUIRED`);
  const text = value.trim();
  // JSON serialization substitutes lone surrogates, changing what the human sees.
  if (!text.isWellFormed()) throw new Error(`NOFAX_${name}_INVALID_UTF8`);
  if (text.length <= max) return text;
  const end = completeEscapeEnd(text, safeSliceEnd(text, max - 14));
  return `${text.slice(0, end)}…[truncated]`;
}

function boundMessageText(value) {
  const text = boundText(value, MAX_MESSAGE, 'MESSAGE');
  if (Buffer.byteLength(text, 'utf8') <= MAX_NTFY_MESSAGE_BYTES) return text;

  const marker = '…[truncated]';
  const maxContentBytes = MAX_NTFY_MESSAGE_BYTES - Buffer.byteLength(marker, 'utf8');
  let bytes = 0;
  let end = 0;
  for (const { segment } of actionGraphemeSegmenter.segment(text)) {
    const segmentBytes = Buffer.byteLength(segment, 'utf8');
    if (bytes + segmentBytes > maxContentBytes) break;
    bytes += segmentBytes;
    end += segment.length;
  }
  return `${text.slice(0, completeEscapeEnd(text, end))}${marker}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function httpAction({ label, server, responseTopic, requestId, decision }) {
  return {
    action: 'http',
    label,
    url: `${server}/${responseTopic}`,
    method: 'POST',
    body: JSON.stringify({ v: 1, requestId, decision }),
    clear: true
  };
}

export function buildRefineShortcutUrl({ shortcutName = DEFAULT_REFINE_SHORTCUT, server, responseTopic, requestId }) {
  const payload = JSON.stringify({
    v: 1,
    requestId,
    callbackUrl: `${server}/${responseTopic}`
  });
  const url = new URL('shortcuts://run-shortcut');
  url.searchParams.set('name', shortcutName);
  url.searchParams.set('input', 'text');
  url.searchParams.set('text', payload);
  return url.toString();
}

function refineAction({ shortcutName, server, responseTopic, requestId }) {
  return {
    action: 'view',
    label: 'Refine',
    url: buildRefineShortcutUrl({ shortcutName, server, responseTopic, requestId }),
    clear: true
  };
}

async function ensureOk(response, code) {
  if (!response?.ok) {
    releaseResponseBody(response);
    throw new Error(`${code}_${response?.status ?? 'NETWORK'}`);
  }
  return response;
}

function publishError(message, deliveryState) {
  const error = new Error(message);
  error.deliveryState = deliveryState;
  return error;
}

export async function publishOneWayReceipt(send, input) {
  const receipt = {
    notificationDelivery: 'not_tested', humanApproval: 'not_tested', authorization: 'none'
  };
  try {
    await send(input);
  } catch (error) {
    // Never echo provider prose or infer rejection from a missing acknowledgment.
    const publication = error?.deliveryState === 'not_applied' ? 'not_applied'
      : error?.deliveryState === 'ambiguous' ? 'uncertain' : 'unverified';
    const errorCode = (typeof error?.message === 'string' &&
      /^NOFAX_NTFY_PUBLISH_(?:[1-5][0-9]{2}|NETWORK|TIMEOUT)$/.test(error.message)) ||
      (publication === 'not_applied' && AUTH_PREFLIGHT_ERRORS.has(error?.message))
      ? error.message : 'NOFAX_NOTIFICATION_PUBLICATION_UNVERIFIED';
    return { publication, ...receipt, errorCode };
  }
  return { publication: 'accepted', ...receipt };
}

function validateTimeoutMs(value, errorCode) {
  // Node timers clamp nonpositive, fractional and overflowing delays; do not
  // publish an approval that could then immediately time out.
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_TIMER_TIMEOUT_MS) {
    throw new Error(errorCode);
  }
}

// The optional ntfy publishing token is process-local, not stored in config.json.
// Never attach it to approval action URLs or response-topic polling requests.
function publishAuthorization(server, token) {
  if (token === undefined) return null;
  if (typeof token !== 'string' || token.length < 8 || token.length > 1024 ||
      !/^[A-Za-z0-9_./+~=-]+$/.test(token)) {
    throw publishError('NOFAX_NTFY_AUTH_TOKEN_INVALID', 'not_applied');
  }
  let url;
  try {
    url = new URL(server);
  } catch {
    throw publishError('NOFAX_NTFY_AUTH_SERVER_INVALID', 'not_applied');
  }
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw publishError('NOFAX_NTFY_AUTH_REQUIRES_HTTPS', 'not_applied');
  }
  return `Bearer ${token}`;
}

// Reuse the publication preconditions without returning a credential or
// attempting to authenticate against the server.
export function inspectPublishAuthorization(server, token) {
  try {
    return { status: publishAuthorization(server, token) === null ? 'not_configured' : 'syntax_valid' };
  } catch (error) {
    const code = error?.message;
    return {
      status: 'invalid',
      errorCode: AUTH_PREFLIGHT_ERRORS.has(code) ? code : 'NOFAX_NTFY_AUTH_UNAVAILABLE'
    };
  }
}

function releaseResponseBody(response) {
  try {
    // Start disposal without allowing a slow cleanup to delay an approval result.
    void Promise.resolve(response?.body?.cancel()).catch(() => {});
  } catch {
    // Response cleanup must not change the notification's delivery classification.
  }
}

export function validateNotificationPriority(priority) {
  if (!Number.isInteger(priority) || priority < 1 || priority > 5) {
    throw new Error('NOFAX_NOTIFICATION_PRIORITY_INVALID');
  }
  return priority;
}

export async function sendNotification({ config, title, message, actions, priority = 4, tags = ['bell'], signal, fetchImpl = fetch, timeoutMs, authToken = process.env.NOFAX_NTFY_TOKEN }) {
  validateNotificationPriority(priority);
  const server = normalizeServer(config.server);
  const topic = validateTopic(config.topic);
  // Authorize the same normalized destination used by fetch, not a second read of config.
  const authorization = publishAuthorization(server, authToken);
  const payload = {
    topic,
    title: boundText(visibleNotificationTitle(title), MAX_TITLE, 'TITLE'),
    message: boundMessageText(visibleNotificationText(message)),
    priority,
    tags
  };
  if (actions?.length) payload.actions = actions;

  // A signal-only caller manages its own deadline. An explicit timeout must
  // still bound the POST independently of caller cancellation.
  const ownsTimeout = signal == null || timeoutMs !== undefined;
  const deadlineMs = timeoutMs === undefined ? DEFAULT_PUBLISH_TIMEOUT_MS : timeoutMs;
  if (ownsTimeout) validateTimeoutMs(deadlineMs, 'NOFAX_PUBLISH_TIMEOUT_INVALID');
  // An already-cancelled caller cannot authorize even attempting publication.
  if (signal?.aborted) {
    throw publishError('NOFAX_NTFY_PUBLISH_NETWORK', 'not_applied');
  }
  const controller = ownsTimeout ? new AbortController() : null;
  const deadline = controller === null ? null : performance.now() + deadlineMs;
  let timeoutId;
  let resolveCallerCancellation;
  const callerCancellation = signal == null ? null : new Promise((resolve) => {
    resolveCallerCancellation = resolve;
  });
  const timeout = controller === null ? null : new Promise((resolve) => {
    timeoutId = setTimeout(() => {
      resolve(PUBLISH_TIMEOUT);
      controller.abort();
    }, deadlineMs);
  });
  const forwardAbort = signal != null ? () => {
    controller?.abort();
    // A custom fetch can ignore abort: caller cancellation still settles promptly.
    resolveCallerCancellation(PUBLISH_CANCELLED);
  } : null;
  let response;
  let request;
  let cancelledBeforeFetch = false;
  try {
    if (forwardAbort !== null) {
      if (signal.aborted) forwardAbort();
      else signal.addEventListener('abort', forwardAbort, { once: true });
    }
    // A signal may abort synchronously while its listener is being installed.
    if (signal?.aborted) {
      cancelledBeforeFetch = true;
      throw publishError('NOFAX_NTFY_PUBLISH_NETWORK', 'not_applied');
    }
    request = fetchImpl(`${server}/`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(authorization === null ? {} : { authorization })
      },
      body: JSON.stringify(payload),
      // Do not forward notification content or response-topic actions to a redirect target.
      redirect: 'error',
      signal: controller === null ? signal : controller.signal
    });
    const inFlight = [request];
    if (timeout !== null) inFlight.push(timeout);
    if (callerCancellation !== null) inFlight.unshift(callerCancellation);
    response = inFlight.length === 1 ? await request : await Promise.race(inFlight);
  } catch (error) {
    if (cancelledBeforeFetch) throw error;
    // A rejection can also beat an overdue timer. Preserve timeout semantics
    // without treating the attempted POST as definitively not applied.
    if (!signal?.aborted && deadline !== null && performance.now() >= deadline) {
      controller.abort();
      throw publishError('NOFAX_NTFY_PUBLISH_TIMEOUT', 'ambiguous');
    }
    // Even anonymous transport errors may echo the topic, message or callback
    // URL. These are approval capabilities, so never forward provider prose.
    throw publishError('NOFAX_NTFY_PUBLISH_NETWORK', 'ambiguous');
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
    if (forwardAbort !== null) signal.removeEventListener('abort', forwardAbort);
  }
  // Promise continuations can beat overdue timers after event-loop contention.
  // A late POST may have reached ntfy, but cannot be reported as timely delivery.
  const timedOut = response === PUBLISH_TIMEOUT ||
    (response !== PUBLISH_CANCELLED && !signal?.aborted && deadline !== null && performance.now() >= deadline);
  if (timedOut || response === PUBLISH_CANCELLED || signal?.aborted) {
    if (timedOut) controller?.abort();
    // Some fetch implementations ignore abort and return a body after cancellation or timeout.
    if (response === PUBLISH_TIMEOUT || response === PUBLISH_CANCELLED) {
      void Promise.resolve(request).then(releaseResponseBody, () => {});
    } else {
      releaseResponseBody(response);
    }
    throw publishError(timedOut
      ? 'NOFAX_NTFY_PUBLISH_TIMEOUT' : 'NOFAX_NTFY_PUBLISH_NETWORK', 'ambiguous');
  }
  releaseResponseBody(response);
  // Stream cancellation can synchronously run provider code after the timer
  // and caller listener have been removed. Recheck both before reporting delivery.
  if (signal?.aborted) {
    controller?.abort();
    throw publishError('NOFAX_NTFY_PUBLISH_NETWORK', 'ambiguous');
  }
  if (deadline !== null && performance.now() >= deadline) {
    controller.abort();
    throw publishError('NOFAX_NTFY_PUBLISH_TIMEOUT', 'ambiguous');
  }
  if (!response?.ok) {
    const status = response?.status ?? 'NETWORK';
    const deliveryState = NOT_APPLIED_PUBLISH_STATUSES.has(status) ? 'not_applied' : 'ambiguous';
    throw publishError(`NOFAX_NTFY_PUBLISH_${status}`, deliveryState);
  }
}

export function normalizeOptions(options) {
  if (!Array.isArray(options) || options.length > 3) throw new Error('NOFAX_CHOICE_LIMIT');
  // Only explicit data properties grant authority; getters, inherited entries,
  // and custom iterators must not substitute a different action.
  const normalized = Array.from({ length: options.length }, (_, index) => {
    const entry = Object.getOwnPropertyDescriptor(options, index);
    if (!entry || !Object.hasOwn(entry, 'value')) throw new Error('NOFAX_CHOICE_INVALID');
    const option = entry.value;
    if (typeof option === 'string') {
      const value = option.trim();
      if (!value || value.length > 80 || !value.isWellFormed()) throw new Error('NOFAX_CHOICE_INVALID');
      return { value, ...boundChoiceLabel(value) };
    }
    if (!option || typeof option !== 'object') throw new Error('NOFAX_CHOICE_INVALID');
    const valueField = Object.getOwnPropertyDescriptor(option, 'value');
    const labelField = Object.getOwnPropertyDescriptor(option, 'label');
    if (!valueField || !Object.hasOwn(valueField, 'value') || typeof valueField.value !== 'string' ||
        !labelField || !Object.hasOwn(labelField, 'value') || typeof labelField.value !== 'string') {
      throw new Error('NOFAX_CHOICE_INVALID');
    }
    const value = valueField.value.trim();
    const label = labelField.value.trim();
    if (!value || !label || value.length > 80 || !value.isWellFormed() || !label.isWellFormed()) {
      throw new Error('NOFAX_CHOICE_INVALID');
    }
    return { value, ...boundChoiceLabel(label) };
  });
  if (new Set(normalized.map((option) => option.value)).size !== normalized.length) throw new Error('NOFAX_CHOICE_DUPLICATE');
  // Phones without Unicode tag support render distinct subdivision flags as
  // identical black flags. Compare that fallback as well as NFKC, while
  // preserving the actual action labels and exact decision values.
  // Track fallback captions at the rendered grapheme's actual position;
  // replacing a matching literal caption can fold the wrong choice segment.
  const displayKey = (label) => label.normalize('NFKC');
  // Some phone fonts ignore presentation selectors or render unsupported
  // joined emoji separately. Compare the unjoined fallback without changing
  // the actual label or decision value.
  const fallbackKey = (label) => displayKey(label).replace(/[\u200d\ufe0e\ufe0f]/gu, '');
  if (new Set(normalized.map((option) => displayKey(option.label))).size !== normalized.length ||
      new Set(normalized.map((option) => fallbackKey(option.fallback))).size !== normalized.length) {
    throw new Error('NOFAX_CHOICE_DUPLICATE');
  }
  return normalized.map(({ value, label }) => ({ value, label }));
}

export async function createRemoteRequest({
  config,
  title,
  message,
  options = [],
  includeRefine = false,
  priority = 4,
  shortcutName = config.refineShortcutName ?? DEFAULT_REFINE_SHORTCUT,
  beforePublish = async () => {},
  publishTimeoutMs = DEFAULT_PUBLISH_TIMEOUT_MS,
  fetchImpl = fetch,
  authToken = process.env.NOFAX_NTFY_TOKEN
}) {
  // Only an explicit boolean may change the authority granted by the phone actions.
  if (typeof includeRefine !== 'boolean') throw new Error('NOFAX_REFINEMENT_FLAG_INVALID');
  validateNotificationPriority(priority);
  const server = normalizeServer(config.server);
  // Persistence can yield to callers that rotate their configuration. Keep
  // publication and the generated callback URLs on the validated transport.
  const transportConfig = { server, topic: validateTopic(config.topic) };
  const normalized = normalizeOptions(options);
  if (includeRefine && normalized.some((option) => option.value === 'refine')) throw new Error('NOFAX_CHOICE_DUPLICATE');
  if (includeRefine && normalized.some((option) => option.label.normalize('NFKC') === 'Refine')) {
    throw new Error('NOFAX_CHOICE_DUPLICATE');
  }
  const totalActions = normalized.length + (includeRefine ? 1 : 0);
  if (totalActions < 1 || totalActions > 3) throw new Error('NOFAX_CHOICE_LIMIT');

  const requestId = createRequestId();
  const responseTopic = createResponseTopic();
  const actions = [];
  const allowed = [];

  if (includeRefine && normalized.length === 2) {
    const [first, second] = normalized;
    actions.push(httpAction({ label: first.label, server, responseTopic, requestId, decision: first.value }));
    allowed.push(first.value);
    actions.push(refineAction({ shortcutName, server, responseTopic, requestId }));
    allowed.push('refine');
    actions.push(httpAction({ label: second.label, server, responseTopic, requestId, decision: second.value }));
    allowed.push(second.value);
  } else {
    for (const option of normalized) {
      actions.push(httpAction({ label: option.label, server, responseTopic, requestId, decision: option.value }));
      allowed.push(option.value);
    }
    if (includeRefine) {
      actions.push(refineAction({ shortcutName, server, responseTopic, requestId }));
      allowed.push('refine');
    }
  }

  const remote = { requestId, responseTopic, allowed };
  // Validate synchronously before the persistence callback can record a pending request.
  boundText(title, MAX_TITLE, 'TITLE');
  boundMessageText(message);
  validateTimeoutMs(publishTimeoutMs, 'NOFAX_PUBLISH_TIMEOUT_INVALID');
  // Reject invalid/cleartext credential use before persisting a pending approval.
  publishAuthorization(server, authToken);
  // Persistence must see the exact authority encoded in the phone actions.
  // Keep the callback snapshot immutable without changing the returned handle.
  await beforePublish(Object.freeze({ ...remote, allowed: Object.freeze([...allowed]) }));
  // The shared transport owns the monotonic deadline and preserves ambiguous
  // delivery classification so the persisted pending request remains recoverable.
  await sendNotification({ config: transportConfig, title, message, actions, priority, timeoutMs: publishTimeoutMs, fetchImpl, authToken });
  return remote;
}

function snapshotAllowedDecisions(allowed) {
  if (!Array.isArray(allowed) || allowed.length < 1 || allowed.length > 3) return null;
  // Preserve invalid sparse or accessor-backed slots without executing getters.
  return Array.from({ length: allowed.length }, (_, index) => {
    const descriptor = Object.getOwnPropertyDescriptor(allowed, index);
    return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
  });
}

function parseNtfyPoll(text, requestId, allowed, kind, responseTopic) {
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let event;
    try {
      event = parseUniqueEnvelope(line);
    } catch {
      continue;
    }
    if (event?.event !== 'message') continue;
    // A provider that reports a topic must agree with the requested capability.
    // Preserve compatibility with single-topic brokers that omit this field.
    if (Object.hasOwn(event, 'topic') && event.topic !== responseTopic) continue;
    const response = parseResponseMessage(event.message, { requestId, allowed, kind });
    if (response !== null) return response;
  }
  return null;
}

async function readPollText(response, signal) {
  // Response.text() hides its reader, making cancellation impossible if a
  // transport ignores abort while the response body remains open.
  // A streamless response can only be size-checked after text() has completed.
  if (typeof response.body?.getReader !== 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_NTFY_POLL_RESPONSE_BYTES) {
      throw new Error('NOFAX_NTFY_POLL_BODY_TOO_LARGE');
    }
    return text;
  }
  const reader = response.body.getReader();
  const cancel = () => {
    try {
      void Promise.resolve(reader.cancel()).catch(() => {});
    } catch {
      // Timeout cleanup must not turn an unanswered request into a decision.
    }
  };
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      // Bound raw transport bytes before decoding or parsing untrusted NDJSON.
      if (!ArrayBuffer.isView(value) || value.byteLength > MAX_NTFY_POLL_RESPONSE_BYTES - totalBytes) {
        throw new Error('NOFAX_NTFY_POLL_BODY_TOO_LARGE');
      }
      totalBytes += value.byteLength;
      text += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    // A fatal decode or read failure may leave unread bytes on the connection.
    // Dispose of the body before releasing its reader, without delaying failure.
    cancel();
    throw error;
  } finally {
    signal?.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

export async function pollRemoteResponse({ config, responseTopic, requestId, allowed, kind, timeoutMs, fetchImpl = fetch }) {
  const server = normalizeServer(config.server);
  const decisionAuthority = snapshotAllowedDecisions(allowed);
  // Direct callers need not use a generated NoFax topic, but the response
  // capability must remain one literal path segment (including saved topics).
  if (typeof responseTopic !== 'string' || responseTopic.length === 0 ||
      responseTopic.length > 128 || /[^A-Za-z0-9_-]/.test(responseTopic)) {
    throw new Error('NOFAX_RESPONSE_TOPIC_INVALID');
  }
  // MCP callers pass fractional remaining milliseconds; reject only invalid
  // or overflowing delays that Node timers would silently clamp.
  if (timeoutMs !== undefined &&
      (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMER_TIMEOUT_MS)) {
    throw new Error('NOFAX_NTFY_POLL_TIMEOUT_INVALID');
  }
  let timeoutId;
  const controller = timeoutMs === undefined ? null : new AbortController();
  // Timers can be delayed by a busy event loop while a response promise
  // still resolves. Check the monotonic deadline at decision boundaries too.
  const deadline = controller === null ? null : performance.now() + timeoutMs;
  const expired = () => deadline !== null && performance.now() >= deadline;
  const timeout = controller === null
    ? null
    : new Promise((resolve) => {
        timeoutId = setTimeout(() => {
          controller.abort();
          resolve(POLL_TIMEOUT);
        }, timeoutMs);
      });
  try {
    let response;
    let request;
    try {
      request = fetchImpl(`${server}/${responseTopic}/json?poll=1&since=all`, {
        method: 'GET',
        headers: { accept: 'application/x-ndjson' },
        // The response topic itself is a capability; never disclose it via redirects.
        redirect: 'error',
        ...(controller === null ? {} : { signal: controller.signal })
      });
      response = timeout === null ? await request : await Promise.race([request, timeout]);
    } catch {
      if (controller?.signal.aborted) return null;
      if (expired()) {
        controller.abort();
        return null;
      }
      // Transport errors can include the request URL, including the private
      // response topic that grants access to a human decision. Do not expose it
      // through MCP error text, CLI diagnostics, or logs.
      throw new Error('NOFAX_NTFY_POLL_NETWORK');
    }
    if (response === POLL_TIMEOUT) {
      // A transport ignoring abort may still return a readable body after the deadline.
      void Promise.resolve(request).then(releaseResponseBody, () => {});
      return null;
    }
    if (expired()) {
      controller.abort();
      releaseResponseBody(response);
      return null;
    }
    try {
      await ensureOk(response, 'NOFAX_NTFY_POLL');
    } catch (error) {
      // Disposing a rejected response can cross the deadline before the timer
      // fires. Preserve timely HTTP errors, but treat overdue polls as unanswered.
      if (expired()) {
        controller.abort();
        return null;
      }
      throw error;
    }

    let text;
    try {
      const body = readPollText(response, controller?.signal);
      text = timeout === null ? await body : await Promise.race([body, timeout]);
    } catch {
      if (controller?.signal.aborted) return null;
      if (expired()) {
        controller.abort();
        return null;
      }
      // A stream-reader failure may also include the private polling URL.
      throw new Error('NOFAX_NTFY_POLL_NETWORK');
    }
    // Cancellation can finish a partial read just before the timeout promise.
    // Never parse that partial body as a human decision after the deadline.
    if (text === POLL_TIMEOUT || controller?.signal.aborted || expired()) return null;
    const decision = parseNtfyPoll(text, requestId, decisionAuthority, kind, responseTopic);
    return expired() ? null : decision;
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}

// Receipts are best-effort notifications of an already accepted response, not
// authorization. Direct callers must specify kind: 'choice' for custom values.
export async function sendResponseConfirmation({ config, response, kind = 'approval', title = 'Nofax', timeoutMs = 5000, fetchImpl = fetch }) {
  // Reject timer overflow and zero/fractional delays before any phone side effect.
  validateTimeoutMs(timeoutMs, 'NOFAX_CONFIRMATION_TIMEOUT_INVALID');
  const decision = response?.decision;
  if (!response || typeof response !== 'object' || Array.isArray(response) ||
      !['approval', 'choice', 'refinement'].includes(kind) ||
      typeof decision !== 'string' || !decision || decision !== decision.trim() ||
      decision.length > 80 || !decision.isWellFormed() ||
      (kind === 'approval' && !['allow', 'deny', 'refine'].includes(decision)) ||
      (kind === 'refinement' && decision !== 'refine') ||
      (kind !== 'choice' && decision === 'refine' &&
        (typeof response.text !== 'string' || !response.text.trim() || !response.text.isWellFormed()))) {
    throw new Error('NOFAX_CONFIRMATION_RESPONSE_INVALID');
  }
  let confirmationTitle = 'Response received';
  let tag = 'white_check_mark';
  if (kind === 'choice') confirmationTitle = 'Choice received';
  else if (kind === 'refinement') confirmationTitle = 'Refinement received';
  else if (decision === 'allow') confirmationTitle = 'Approved';
  else if (decision === 'deny') {
    confirmationTitle = 'Denied';
    tag = 'no_entry';
  } else confirmationTitle = 'Refinement received';

  return sendNotification({
    config,
    title: `${confirmationTitle} - ${title}`,
    message: kind !== 'choice' && decision === 'refine'
      ? 'Your refinement was sent back to the agent.'
      : `Nofax recorded: ${decision}`,
    priority: 2,
    tags: [tag],
    timeoutMs,
    fetchImpl
  }).then(() => true, () => false);
}

export async function waitRemoteResponse({
  config,
  responseTopic,
  requestId,
  allowed,
  kind,
  timeoutMs,
  pollIntervalMs = 1000,
  fetchImpl = fetch,
  nowImpl = Date.now,
  elapsedNowImpl,
  sleepImpl = sleep
}) {
  // This is also exported for direct callers, which bypass requestDecision's
  // deadline validation. Reject zero/overflow intervals before any polling.
  validateTimeoutMs(timeoutMs, 'NOFAX_DECISION_TIMEOUT_INVALID');
  validateTimeoutMs(pollIntervalMs, 'NOFAX_POLL_INTERVAL_INVALID');
  // A response capability and its allowed decisions belong to the initial wait,
  // even when a direct caller rotates configuration between polls.
  const transportConfig = { server: normalizeServer(config.server) };
  const decisionAuthority = snapshotAllowedDecisions(allowed);
  // Wall-clock corrections must not extend an unattended human approval wait.
  // Preserve injected virtual clocks used by existing integration callers.
  const elapsedClock = elapsedNowImpl ?? (nowImpl === Date.now ? () => performance.now() : nowImpl);
  const deadline = elapsedClock() + timeoutMs;
  while (true) {
    const remainingBeforePoll = deadline - elapsedClock();
    if (remainingBeforePoll <= 0) break;
    const response = await pollRemoteResponse({
      config: transportConfig,
      responseTopic,
      requestId,
      allowed: decisionAuthority,
      kind,
      timeoutMs: remainingBeforePoll,
      fetchImpl
    });
    // A poll arriving at or after the deadline cannot grant human approval.
    if (response !== null && elapsedClock() < deadline) return response;
    const remaining = deadline - elapsedClock();
    if (remaining <= 0) break;
    await sleepImpl(Math.min(pollIntervalMs, remaining));
  }
  return null;
}

async function requestDecision({
  config,
  title,
  message,
  options,
  kind,
  includeRefine = false,
  priority = 4,
  fetchImpl = fetch,
  publishTimeoutMs = DEFAULT_PUBLISH_TIMEOUT_MS,
  timeoutMs = config.timeoutSeconds * 1000,
  pollIntervalMs = 1000,
  nowImpl = Date.now,
  sleepImpl = sleep
}) {
  // Validate the decision window before createRemoteRequest persists or sends.
  validateTimeoutMs(timeoutMs, 'NOFAX_DECISION_TIMEOUT_INVALID');
  // Reject invalid polling before persisting or publishing a remote request.
  validateTimeoutMs(pollIntervalMs, 'NOFAX_POLL_INTERVAL_INVALID');
  // An in-flight decision must not migrate to a newly configured destination.
  const transportConfig = {
    server: normalizeServer(config.server),
    topic: validateTopic(config.topic),
    refineShortcutName: config.refineShortcutName
  };
  const remote = await createRemoteRequest({ config: transportConfig, title, message, options, includeRefine, priority, publishTimeoutMs, fetchImpl });
  const response = await waitRemoteResponse({
    config: transportConfig,
    ...remote,
    kind,
    timeoutMs,
    pollIntervalMs,
    fetchImpl,
    nowImpl,
    sleepImpl
  });
  if (response === null) {
    return { decision: 'timeout', requestId: remote.requestId, responseTopic: remote.responseTopic };
  }
  let confirmationDelivered = false;
  try {
    confirmationDelivered = await sendResponseConfirmation({ config: transportConfig, response, kind, title, fetchImpl });
  } catch {
    // A best-effort receipt must never erase the actual human decision.
  }
  return {
    ...response,
    requestId: remote.requestId,
    responseTopic: remote.responseTopic,
    ...(confirmationDelivered ? {} : { confirmationStatus: 'failed' })
  };
}

export async function requestApproval(options) {
  return requestDecision({
    ...options,
    kind: 'approval',
    options: [
      { value: 'allow', label: 'Allow' },
      { value: 'deny', label: 'Deny' }
    ]
  });
}

export async function requestRefinement(options) {
  return requestDecision({ ...options, kind: 'refinement', options: [], includeRefine: true });
}

export async function requestChoice({ options, ...rest }) {
  // Fixed choices must not acquire a free-text action through forwarded options.
  if (rest.includeRefine !== undefined && rest.includeRefine !== false) {
    throw new Error('NOFAX_CHOICE_REFINEMENT_UNSUPPORTED');
  }
  const normalized = normalizeOptions(options);
  if (normalized.length < 1 || normalized.length > 3) throw new Error('NOFAX_CHOICE_LIMIT');
  // The blocking API reports an unanswered request as decision: 'timeout'.
  // Unlike durable MCP requests, it has no separate terminal status field.
  if (normalized.some((option) => option.value === 'timeout')) {
    throw new Error('NOFAX_CHOICE_TIMEOUT_RESERVED');
  }
  return requestDecision({ ...rest, kind: 'choice', options: normalized, includeRefine: false });
}
