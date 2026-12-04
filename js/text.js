// Text helpers: decode AutoCAD control codes and strip MTEXT formatting.

export function decodeSpecial(s) {
  if (!s) return '';
  return s
    .replace(/\\U\+([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\M\+[0-9a-fA-F]{5}/g, '')
    .replace(/%%[cC]/g, '⌀')
    .replace(/%%[dD]/g, '°')
    .replace(/%%[pP]/g, '±')
    .replace(/%%[uUoOkK]/g, '')
    .replace(/%%%/g, '%')
    .replace(/%%(\d{3})/g, (_, n) => String.fromCharCode(+n));
}

// Returns an array of lines (paragraphs) with formatting codes removed.
export function mtextToLines(raw) {
  if (!raw) return [''];
  let s = raw;
  // Stacked fractions: \S1^2; \S1/2; \S1#2;
  s = s.replace(/\\S([^;]*?)[\^/#]([^;]*?);/g, (_, a, b) => (b.trim() ? `${a}/${b}` : a));
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') {
      const n = s[i + 1];
      if (n === undefined) break;
      if (n === 'P' || n === 'X') { out += '\n'; i++; continue; }
      if (n === '~') { out += ' '; i++; continue; }
      if (n === '\\' || n === '{' || n === '}') { out += n; i++; continue; }
      if ('LlOoKkNn'.includes(n)) { i++; continue; }
      if (n === 'U' || n === 'M') { out += c; continue; } // handled by decodeSpecial
      // codes terminated by ';' (\f \F \H \W \Q \T \A \C \c \p ...)
      const end = s.indexOf(';', i);
      if (end === -1) { i++; continue; }
      i = end;
      continue;
    }
    if (c === '{' || c === '}') continue;
    out += c;
  }
  return decodeSpecial(out).split('\n');
}
