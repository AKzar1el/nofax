function randomBase64Url(bytes: number): string {
  const data = new Uint8Array(bytes);
  crypto.getRandomValues(data);
  let binary = "";
  for (const byte of data) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

export function createRequestId(): string {
  return `nfx_${randomBase64Url(18)}`;
}

export function createCallbackToken(): string {
  return randomBase64Url(32);
}

export async function hashCallbackToken(token: string): Promise<string> {
  if (typeof token !== "string" || token.length < 1) throw new Error("NOFAX_CALLBACK_TOKEN_REQUIRED");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

const textSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function graphemeSliceEnd(text: string, end: number): number {
  for (const { segment, index } of textSegmenter.segment(text)) {
    if (index + segment.length > end) return index;
  }
  return text.length;
}

export function safeTextSliceEnd(text: string, end: number): number {
  end = graphemeSliceEnd(text, end);
  // Escaped invisible controls are ASCII graphemes, but a partial escape
  // would obscure the original control. Only inspect the cut boundary.
  const start = Math.max(0, end - 9);
  const window = text.slice(start, end + 9);
  for (const match of window.matchAll(/\\u(?:[0-9a-fA-F]{4}|\{[0-9a-fA-F]{1,6}\})/g)) {
    const offset = start + match.index;
    if (offset < end && offset + match[0].length > end) {
      return graphemeSliceEnd(text, offset);
    }
  }
  return end;
}

export function isWellFormedText(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(++index);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

export function boundText(value: unknown, max: number, name: string): string {
  if (!Number.isInteger(max) || max < 1) throw new Error("NOFAX_TEXT_BOUND_INVALID");
  if (typeof value !== "string" || !value.trim()) throw new Error(`NOFAX_${name}_REQUIRED`);
  const text = value.trim();
  // UTF-8 serialization would replace an unpaired surrogate and change what
  // the human sees; reject it before persistence or notification delivery.
  if (!isWellFormedText(text)) throw new Error(`NOFAX_${name}_INVALID_UTF8`);
  if (text.length <= max) return text;
  const marker = "…[truncated]";
  if (max <= marker.length) return text.slice(0, safeTextSliceEnd(text, max));
  const end = safeTextSliceEnd(text, max - marker.length);
  return `${text.slice(0, end)}${marker}`;
}

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;"
};

export function escapeHtml(value: string): string {
  return String(value).replace(/[&<>"']/g, (character) => HTML_ESCAPES[character]);
}
