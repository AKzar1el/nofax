export function hasDuplicateEnvelopeKeys(message) {
  // The caller has already validated JSON syntax. Scan only envelope keys,
  // decoding escapes so different spellings cannot conceal the same key.
  // Walk each string once to avoid regex backtracking on untrusted input.
  const keys = new Set();
  let depth = 0;
  for (let index = 0; index < message.length; index += 1) {
    const token = message[index];
    if (token === '"') {
      const start = index;
      for (index += 1; index < message.length; index += 1) {
        if (message[index] === '\\') index += 1;
        else if (message[index] === '"') break;
      }
      if (depth !== 1) continue;
      let next = index + 1;
      while (next < message.length && ' \t\r\n'.includes(message[next])) next += 1;
      if (message[next] !== ':') continue;
      const key = JSON.parse(message.slice(start, index + 1));
      if (keys.has(key)) return true;
      keys.add(key);
    } else if (token === '{' || token === '[') {
      depth += 1;
    } else if (token === '}' || token === ']') {
      depth -= 1;
    }
  }
  return false;
}

export function parseUniqueEnvelope(message) {
  const parsed = JSON.parse(message);
  if (hasDuplicateEnvelopeKeys(message)) throw new SyntaxError('Duplicate JSON envelope key');
  return parsed;
}
