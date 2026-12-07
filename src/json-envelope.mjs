export function hasDuplicateEnvelopeKeys(message, { nested = false } = {}) {
  // The caller has already validated JSON syntax. By default scan only
  // envelope keys; hook input also binds the nested tool arguments.
  // Decode escapes so different spellings cannot conceal the same key.
  // Walk each string once to avoid regex backtracking on untrusted input.
  const frames = [];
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

export function parseUniqueEnvelope(message, options) {
  const parsed = JSON.parse(message);
  if (hasDuplicateEnvelopeKeys(message, options)) throw new SyntaxError('Duplicate JSON envelope key');
  return parsed;
}
