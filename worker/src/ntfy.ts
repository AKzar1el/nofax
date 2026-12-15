import type { Env } from "./env";
import { boundText, safeTextSliceEnd } from "./protocol";

type FetchLike = typeof fetch;

const MAX_ERROR_BODY_BYTES = 2_048;
const MAX_NTFY_MESSAGE_BYTES = 4_096;
const MAX_TIMEOUT_MS = 2_147_483_647;
const notificationSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const RGI_EMOJI_TAG_FLAGS = new Set(["gbeng", "gbsct", "gbwls"]);
const NOT_APPLIED_STATUSES = new Set([400, 401, 403, 413, 429]);

export class NtfyPublicationError extends Error {
  constructor(
    readonly errorCode: string,
    readonly publication: "not_applied" | "uncertain",
    readonly providerCode?: number,
    readonly retryAfterSeconds?: number
  ) {
    const parts = [
      ...(providerCode === undefined ? [] : [`code=${providerCode}`]),
      ...(retryAfterSeconds === undefined ? [] : [`retry_after=${retryAfterSeconds}`])
    ];
    super(parts.length ? `${errorCode}: ${parts.join(" ")}` : errorCode);
  }
}

function uncertainPublication(reason: "NETWORK" | "TIMEOUT") {
  return new NtfyPublicationError(`NOFAX_NTFY_PUBLISH_${reason}`, "uncertain");
}

function hasRepeatedTopicPattern(topic: string): boolean {
  // Even eight distinct characters can form a short, guessable repeating topic.
  for (let length = 1; length <= Math.floor(topic.length / 2); length += 1) {
    if (topic.length % length === 0 && topic === topic.slice(0, length).repeat(topic.length / length)) {
      return true;
    }
  }
  return false;
}

function visibleNotificationText(value: string): string {
  // MCP callers can supply terminal controls or Unicode direction overrides.
  // Match the CLI's visible-text rules, including supplementary controls.
  const characters = [...value];
  const visibleCharacter = (character: string, index: number): string => {
    if (/[\ufe00-\ufe0d]/u.test(character)) {
      // Match the CLI: retain Han variants, expose selectors in ordinary words.
      if (/\p{Unified_Ideograph}/u.test(characters[index - 1] ?? "")) return character;
      return `\\u${character.codePointAt(0)!.toString(16).padStart(4, "0")}`;
    }
    if (/[\u{e0100}-\u{e01ef}]/u.test(character) &&
        /\p{Unified_Ideograph}/u.test(characters[index - 1] ?? "")) return character;
    if (character === "\ufe0e" || character === "\ufe0f") {
      // Keep genuine emoji presentation and keycaps, not invisible selectors
      // inserted into ordinary words that describe approval decisions.
      let previous = index - 1;
      while (previous >= 0 && /\p{Emoji_Modifier}/u.test(characters[previous])) previous--;
      if (/\p{Extended_Pictographic}/u.test(characters[previous] ?? "") ||
          (character === "\ufe0f" && /^[0-9#*]$/.test(characters[index - 1] ?? "") &&
           characters[index + 1] === "\u20e3")) return character;
      return `\\u${character.codePointAt(0)!.toString(16).padStart(4, "0")}`;
    }
    if (character === "\u200c" || character === "\u200d") {
      let before = index - 1;
      while (before >= 0 && /[\ufe0e\ufe0f\p{Emoji_Modifier}]/u.test(characters[before])) before--;
      if (character === "\u200d" &&
          /\p{Extended_Pictographic}/u.test(characters[before] ?? "") &&
          /\p{Extended_Pictographic}/u.test(characters[index + 1] ?? "")) {
        return character;
      }
      return `\\u${character.codePointAt(0)!.toString(16).padStart(4, "0")}`;
    }
    // Match the CLI's full default-ignorable coverage, including astral points.
    // Braille blank and interlinear annotations are not default-ignorable.
    if (/[\p{Default_Ignorable_Code_Point}\x00-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029\u2800\ufff9-\ufffb]/u.test(character)) {
      const point = character.codePointAt(0)!;
      return point <= 0xffff
        ? "\\u" + point.toString(16).padStart(4, "0")
        : "\\u{" + point.toString(16) + "}";
    }
    return character;
  };
  let characterIndex = 0;
  return [...notificationSegmenter.segment(value)].map(({ segment }) => {
    const grapheme = [...segment];
    const start = characterIndex;
    characterIndex += grapheme.length;
    const tagMatch = /^\u{1f3f4}([\u{e0061}-\u{e007a}]+)\u{e007f}$/u.exec(segment);
    if (tagMatch) {
      const code = [...tagMatch[1]].map((tag) =>
        String.fromCodePoint(tag.codePointAt(0)! - 0xe0000)).join("");
      return RGI_EMOJI_TAG_FLAGS.has(code) ? segment : "\u{1f3f4}[tag:" + code + "]";
    }
    return grapheme.map((character, index) => visibleCharacter(character, start + index)).join("");
  }).join("");
}

function visibleNotificationTitle(value: string): string {
  // Titles must remain single-line so untrusted text cannot impersonate body content.
  return visibleNotificationText(value).replace(/\n/g, "\\u000a");
}

function boundNtfyMessage(value: string): string {
  const text = boundText(value, 2200, "MESSAGE");
  const encoder = new TextEncoder();
  if (encoder.encode(text).byteLength <= MAX_NTFY_MESSAGE_BYTES) return text;

  const marker = "…[truncated]";
  const maxContentBytes = MAX_NTFY_MESSAGE_BYTES - encoder.encode(marker).byteLength;
  let bytes = 0;
  let end = 0;
  for (const { segment } of notificationSegmenter.segment(text)) {
    const segmentBytes = encoder.encode(segment).byteLength;
    if (bytes + segmentBytes > maxContentBytes) break;
    bytes += segmentBytes;
    end += segment.length;
  }
  return text.slice(0, safeTextSliceEnd(text, end)) + marker;
}

function serverUrl(env: Env): string {
  const raw = env.NTFY_SERVER ?? "https://ntfy.sh";
  let url: URL;
  try {
    // URL parsing removes controls and some default-ignorable Unicode
    // characters; do not let a concealed authority disguise the destination.
    if (typeof raw !== "string" || /[\x00-\x1f\x7f\p{Default_Ignorable_Code_Point}]/u.test(raw)) throw new Error("invalid server");
    url = new URL(raw.trim());
  } catch {
    throw new Error("NOFAX_NTFY_SERVER_INVALID");
  }
  // Remote Worker notifications must not leak topic capabilities over cleartext
  // or publish to an embedded path, query, fragment, or credential-bearing URL.
  if (url.protocol !== "https:" || url.username || url.password ||
      (url.pathname && url.pathname !== "/") || url.search || url.hash) {
    throw new Error("NOFAX_NTFY_SERVER_INVALID");
  }
  // Match the CLI's raw-origin check, including percent-encoded host syntax.
  if (!/^https:\/\/[^/\\?#@%]+\/?$/i.test(raw.trim())) {
    throw new Error("NOFAX_NTFY_SERVER_INVALID");
  }
  return url.origin;
}

function publishAuthorization(env: Env): string | undefined {
  const token = env.NOFAX_NTFY_TOKEN;
  if (token === undefined) return undefined;
  // The token is an optional Worker secret, never an MCP credential or URL component.
  if (typeof token !== "string" || token.length < 8 || token.length > 1024 ||
      !/^[A-Za-z0-9_./+~=-]+$/.test(token)) {
    throw new Error("NOFAX_NTFY_AUTH_TOKEN_INVALID");
  }
  return `Bearer ${token}`;
}

async function readBoundedText(response: Response, signal?: AbortSignal): Promise<string> {
  if (!response.body) return "";

  const reader = response.body.getReader();
  const cancel = () => {
    try {
      void Promise.resolve(reader.cancel()).catch(() => {});
    } catch {
      // An uncooperative provider body must not change the timeout result.
    }
  };
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) cancel();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_ERROR_BODY_BYTES) {
        // An oversized diagnostic is unusable; do not wait for a provider
        // whose stream cancellation never settles.
        cancel();
        return "";
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    reader.releaseLock();
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

async function publishError(response: Response, authenticated = false, signal?: AbortSignal): Promise<NtfyPublicationError> {
  if (!Number.isInteger(response.status) || response.status < 100 || response.status > 599) {
    return uncertainPublication("NETWORK");
  }
  const prefix = `NOFAX_NTFY_PUBLISH_${response.status}`;
  let providerCode: number | undefined;
  let retryAfterSeconds: number | undefined;

  // An ntfy topic is itself an access capability. Even without a bearer token,
  // upstream errors, headers and transport exceptions can echo it or the payload.
  // Expose only strictly validated numeric diagnostics, never provider prose.
  if (!authenticated) {
    try {
      const body = await readBoundedText(response, signal);
      if (body) {
        const parsed = JSON.parse(body) as { code?: unknown };
        const code = parsed?.code;
        if (typeof code === "number" && Number.isSafeInteger(code) && code >= 100 && code <= 999_999) {
          providerCode = code;
        }
      }
    } catch {
      // Keep malformed or oversized provider bodies opaque.
    }
    const retryAfter = response.headers.get("retry-after");
    if (retryAfter && /^\d{1,5}$/.test(retryAfter)) {
      const seconds = Number(retryAfter);
      if (seconds <= 86_400) retryAfterSeconds = seconds;
    }
  }

  return new NtfyPublicationError(prefix, NOT_APPLIED_STATUSES.has(response.status) ? "not_applied" : "uncertain", providerCode, retryAfterSeconds);
}

function releaseResponseBody(response: Response): void {
  // ntfy receipts are never needed after status inspection. Release unread
  // streams without allowing a provider cancellation error to mask the result.
  void response.body?.cancel().catch(() => {});
}

export function validateNotificationPriority(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 5) {
    throw new Error("NOFAX_NOTIFICATION_PRIORITY_INVALID");
  }
  return value;
}

export async function publishNotification({
  env,
  title,
  message,
  priority = 4,
  fetchImpl = fetch,
  timeoutMs = 15_000
}: {
  env: Env;
  title: string;
  message: string;
  priority?: number;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}): Promise<void> {
  const safePriority = validateNotificationPriority(priority);
  const topic = typeof env.NTFY_TOPIC === "string" ? env.NTFY_TOPIC.trim() : "";
  if (!topic) throw new Error("NOFAX_NTFY_TOPIC_REQUIRED");
  // Topics are bearer-like capabilities: do not publish to short or path-like names.
  if (topic.length < 24 || topic.length > 64 || !/^[A-Za-z0-9_-]+$/.test(topic) ||
      new Set(topic).size < 8 || hasRepeatedTopicPattern(topic)) {
    throw new Error("NOFAX_NTFY_TOPIC_INVALID");
  }
  // Larger timer delays can overflow to an immediate timeout in Node runtimes.
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error("NOFAX_NTFY_PUBLISH_TIMEOUT_INVALID");
  }
  const authorization = publishAuthorization(env);
  const targetUrl = serverUrl(env) + "/";
  // Reject invalid caller input before entering the transport-error catch.
  // Otherwise a local validation error is mislabeled as a network failure.
  const body = JSON.stringify({
    topic,
    title: boundText(visibleNotificationTitle(title), 120, "TITLE"),
    message: boundNtfyMessage(visibleNotificationText(message)),
    priority: safePriority,
    tags: ["bell"]
  });

  const controller = new AbortController();
  const deadlineAt = performance.now() + timeoutMs;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const expired = () => timedOut || performance.now() >= deadlineAt;
  const deadline = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(uncertainPublication("TIMEOUT"));
    }, timeoutMs);
  });

  const publish = async () => {
    let response: Response;
    try {
      response = await fetchImpl(targetUrl, {
        method: "POST",
        // Never forward the notification payload to a redirect target.
        redirect: "error",
        headers: {
          "content-type": "application/json",
          ...(authorization === undefined ? {} : { authorization })
        },
        signal: controller.signal,
        body
      });
    } catch {
      if (expired()) throw uncertainPublication("TIMEOUT");
      throw uncertainPublication("NETWORK");
    }

    // Promise continuations can outrun an overdue timer. Never inspect a late
    // provider response or report its status as a timely delivery.
    if (expired()) {
      releaseResponseBody(response);
      throw uncertainPublication("TIMEOUT");
    }
    if (!response.ok) {
      try {
        throw await publishError(response, authorization !== undefined, controller.signal);
      } finally {
        releaseResponseBody(response);
      }
    }
    releaseResponseBody(response);
  };

  try {
    await Promise.race([publish(), deadline]);
    if (expired()) throw uncertainPublication("TIMEOUT");
  } catch (error) {
    // Reading provider diagnostics can also finish after the deadline.
    if (expired()) {
      controller.abort();
      throw uncertainPublication("TIMEOUT");
    }
    throw error;
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}
