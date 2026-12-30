// The secret masks of the Node guard: the rules of command_mask.py, written as in
// sdk/dashclaw.js. All of them share __tests__/fixtures/act-masking-vectors.json.
'use strict';

// A quoted value is masked whole, separators included. `$(`, `${` and a backtick
// run inside double quotes, so a value that holds one stays visible.
const QUOTED_SECRET_RE = /((?:password|token|secret)(?:=|[ \t]+=[ \t]*))(?:"(?!\$)(?:[^"\\`$\r\n]|\\(?!["`$\r\n])|\$(?![({]))+"|'[^'\r\n]+')/gi;
// The text hands a string to something that runs it: eval, sh -c, ssh, a pipe to a shell.
const RUNS_STRINGS_RE = /\b(?:eval|iex|invoke-expression|ssh)\b|(?:^|\s)[-/][a-z]*c(?:ommand)?\s|\|\s*(?:sudo\s+)?[\w/.-]*sh\b/i;
// Block comments, dollar quotes and curly quotes: past one, plain quotes cannot be paired.
const UNCLEAR_QUOTES_RE = /\/\*|<#|\$\w*\$|[\u2018-\u201e]/;

/**
 * Tell whether an index is outside quotes. Shells disagree about escapes, and a
 * comment may hold a lone apostrophe, so every reading of the text has to agree.
 * Indexes must be asked for in ascending order.
 */
function quoteTracker(text) {
  const readings = ['', '\\', '`', '^'].flatMap((escape) =>
    [false, true].map((perLine) => ({ escape, perLine, quote: '', skip: false })));
  let at = 0;
  return (index) => {
    for (; at < index; at++) {
      const char = text[at];
      for (const reading of readings) {
        if (reading.perLine && char === '\n') { reading.quote = ''; reading.skip = false; }
        else if (reading.skip) reading.skip = false;
        else if (char === reading.escape && reading.quote !== "'") reading.skip = true;
        else if (reading.quote) { if (char === reading.quote) reading.quote = ''; }
        else if (char === '"' || char === "'") reading.quote = char;
      }
    }
    return readings.every((reading) => !reading.quote && !reading.skip);
  };
}

/**
 * Mask quoted secret values whole. In `echo 'token='; reboot; echo ' done'` the
 * quote after `=` closes a string and reboot runs, so a value is masked only when
 * its quote surely opens it. In doubt the text stays as it is.
 */
function scrubQuotedValues(text) {
  if (RUNS_STRINGS_RE.test(text)) return text;
  const unclear = text.search(UNCLEAR_QUOTES_RE);
  const outsideQuotes = quoteTracker(text);
  let out = '';
  let last = 0;
  let match;
  QUOTED_SECRET_RE.lastIndex = 0;
  while ((match = QUOTED_SECRET_RE.exec(text))) {
    const valueAt = match.index + match[1].length;
    if ((unclear !== -1 && unclear < valueAt) || !outsideQuotes(match.index)) {
      QUOTED_SECRET_RE.lastIndex = valueAt;
      continue;
    }
    out += `${text.slice(last, valueAt)}${text[valueAt]}[REDACTED]${text[valueAt]}`;
    last = QUOTED_SECRET_RE.lastIndex;
  }
  return out + text.slice(last);
}

/** Mask secret-looking substrings in file content. */
const maskText = (text) => scrubQuotedValues(text)
  .replace(/oc_live_[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{10,}|ghp_[A-Za-z0-9]{20,}/g, '[REDACTED]')
  .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
  .replace(/(password|token|secret)\s*=\s*[^\s&"']+/gi, '$1=[REDACTED]');

// Text that runs. A person approves the masked copy, so the mask must never
// swallow the next command.
const BEARER_RE = /(Authorization["']?[ \t]*:[ \t]*["']?)?Bearer[ \t]+([A-Za-z0-9._-]+)/gi;
const COMMAND_SECRET_RE = /(\$[A-Za-z0-9_:{.[\]]*)?(password|token|secret)(?:=|[ \t]+=[ \t]*)(?:[^\s&"';|<>()`$\\]|\\(?![nrtcxu0-7]))+/gi;
const maskCommand = (text) => scrubQuotedValues(text)
  .replace(/oc_live_[A-Za-z0-9_-]+/g, '[REDACTED]')
  .replace(/(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{10,}/g, '[REDACTED]')
  .replace(/ghp_[A-Za-z0-9]{20,}/g, '[REDACTED]')
  .replace(BEARER_RE, (match, header, value) => (header || (value.length >= 16 && /[0-9]/.test(value)) ? `${header || ''}Bearer [REDACTED]` : match))
  .replace(COMMAND_SECRET_RE, (match, variable, key) => (variable ? match : `${key}=[REDACTED]`));

/** Mask every string inside a tool input on its own, before it becomes JSON. */
function maskValues(value, key = '') {
  if (/(?:password|passwd|token|secret|api[_-]?key|authorization)$/i.test(key) && value !== null && value !== undefined && value !== '') return '[REDACTED]';
  if (Array.isArray(value)) return value.map((one) => maskValues(one));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name, one]) => [name, maskValues(one, name)]));
  return typeof value === 'string' ? maskCommand(value) : value;
}

module.exports = { maskCommand, maskText, maskValues };
