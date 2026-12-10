function canonicalDecimal(literal) {
  const [mantissa, exponent = '0'] = literal.split(/[eE]/);
  const negative = mantissa.startsWith('-');
  const [whole, fraction = ''] = (negative ? mantissa.slice(1) : mantissa).split('.');
  const digits = whole + fraction;
  let start = 0;
  let end = digits.length;
  while (start < end && digits[start] === '0') start += 1;
  if (start === end) return negative ? '-0' : '0';
  while (digits[end - 1] === '0') end -= 1;
  const scale = Number(exponent) - fraction.length + digits.length - end;
  return `${negative ? '-' : ''}${digits.slice(start, end)}e${scale}`;
}

export function isExactDecimalNumber(literal, value) {
  const rendered = String(value);
  return Number.isFinite(value) &&
    (literal === rendered || canonicalDecimal(literal) === canonicalDecimal(rendered));
}

function scanEnvelope(message, { nested = false, preserveNumbers = false, preserveTopLevelNumbers = [], onLossyTopLevelNumber } = {}) {
  // The caller has already validated JSON syntax. By default scan only
  // envelope keys; hook input also binds the nested tool arguments.
  // Decode escapes so different spellings cannot conceal the same key.
  // Walk each string once to avoid regex backtracking on untrusted input.
  const frames = [];
  let topLevelKey;
  const numberPattern = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  for (let index = 0; index < message.length; index += 1) {
    const token = message[index];
    if (token === '"') {
      const start = index;
      for (index += 1; index < message.length; index += 1) {
        if (message[index] === '\\') index += 1;
        else if (message[index] === '"') break;
      }
      const keys = frames.at(-1);
      if (!keys) continue;
      let next = index + 1;
      while (next < message.length && ' \t\r\n'.includes(message[next])) next += 1;
      if (message[next] !== ':') continue;
      const key = JSON.parse(message.slice(start, index + 1));
      if (keys.has(key)) return true;
      keys.add(key);
      if (frames.length === 1) topLevelKey = key;
    } else if ((token === '-' || (token >= '0' && token <= '9')) &&
        (preserveNumbers || (frames.length === 1 && preserveTopLevelNumbers.includes(topLevelKey)))) {
      // Compare decimal values, not spelling: 1.0 and 1e0 are equivalent,
      // but rounded integers, underflow and negative zero change on display.
      numberPattern.lastIndex = index;
      const literal = numberPattern.exec(message)[0];
      const value = Number(literal);
      if (!isExactDecimalNumber(literal, value)) {
        if (preserveNumbers || frames.length !== 1 || !onLossyTopLevelNumber?.(topLevelKey)) {
          throw new SyntaxError('Lossy JSON number');
        }
      }
      index = numberPattern.lastIndex - 1;
    } else if (token === '{') {
      frames.push(nested || frames.length === 0 ? new Set() : null);
    } else if (token === '[') {
      frames.push(null);
    } else if (token === '}' || token === ']') {
      frames.pop();
    }
  }
  return false;
}

export function hasDuplicateEnvelopeKeys(message, { nested = false } = {}) {
  return scanEnvelope(message, { nested });
}

export function parseUniqueEnvelope(message, { invalidateLossyTopLevelNumbers = [], ...options } = {}) {
  const parsed = JSON.parse(message);
  const invalid = new Set();
  const onLossyTopLevelNumber = (key) => {
    if (!invalidateLossyTopLevelNumbers.includes(key)) return false;
    invalid.add(key);
    return true;
  };
  if (scanEnvelope(message, { ...options, onLossyTopLevelNumber })) throw new SyntaxError('Duplicate JSON envelope key');
  // Recoverable fields must remain invalid rather than using a rounded value.
  for (const key of invalid) parsed[key] = null;
  return parsed;
}
