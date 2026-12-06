const MAX_RESPONSE_TEXT = 2000;
const TRUNCATION_MARKER = '\u2026[truncated]';
const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

// Keep parsing and durable storage consistent: never replace part of the
// human's final grapheme with the truncation marker.
export function boundRefinementText(value) {
  const text = value.trim();
  if (text.length <= MAX_RESPONSE_TEXT) return text;
  const limit = MAX_RESPONSE_TEXT - TRUNCATION_MARKER.length;
  for (const { segment, index } of graphemeSegmenter.segment(text)) {
    if (index + segment.length > limit) {
      return text.slice(0, index) + TRUNCATION_MARKER;
    }
  }
  return text;
}
