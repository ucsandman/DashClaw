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

// Text that is written to a file. The value ends at `;` and `|`, so `token=1;reboot`
// in a script being written still shows the reboot.
const TEXT_SECRET_RE = /(password|token|secret)(?:=|[ \t]+=[ \t]*)(?!\$\(|`|>)[^\s&"';|]+/gi;

// `token = wipe(disk)` and PowerShell's `$token = Restart-Computer` run something, so
// they stay visible. This is what follows a name that is called: also
// `wipe<Disk>(disk)`, `(token = wipe)()` and, with blanks around the `=` as in code,
// `token = wipe (disk)`. `password=abc (staging)` is a note next to a password.
const CALLED_RE = /(?:<[^()`\r\n]{0,200}>|\)+)?([ \t]*)\(/y;
const TEXT_PART_RE = /(password|token|secret)(?:=|[ \t]+=[ \t]*)(?!\$\(|`|>)(?:[^\s&"';|(),`<$]|\$(?!\())+/gi;
const VARIABLE_CHAR_RE = /[A-Za-z0-9_:.[\]]/;
// Text in which nothing is called by name: an .env file. `password=ab(cd` is a
// password there, but a shell that reads the file still runs `$(reboot)` and anything
// between backticks.
const DATA_SECRET_RE = /(password|token|secret)(?:=|[ \t]+=[ \t]*)(?!\$\(|`|>)(?:[^\s&"';|`$]|\$(?!\())+/gi;
const ENV_FILE_RE = /\.env(?:[.-](?!(?:[^\\/]*\.)?(?:[cm]?[jt]sx?|py|rb|sh|ps1|php|pl|lua)$)[^\\/]*)?$/i;

/** Whether the value that ends here is a name that is called. `abc\(` is an escaped bracket. */
function isCalled(text, start, end) {
  CALLED_RE.lastIndex = end;
  const call = text[end - 1] === '\\' ? null : CALLED_RE.exec(text);
  return call !== null && (call[1] === '' || /[ \t]/.test(text[text.indexOf('=', start) - 1]));
}

/** Whether a key is the end of a `$variable`. In a URL `?$skiptoken=` is a parameter. */
function isVariable(text, index) {
  let at = index;
  while (at > 0 && VARIABLE_CHAR_RE.test(text[at - 1])) at -= 1;
  return text[at - 1] === '$' && text[at - 2] !== '?' && (text[at - 2] !== '&' || text[at - 3] === '&');
}

/**
 * Mask one TEXT_SECRET_RE match, unless it runs something. In `f(token=abc,x=wipe())`
 * only the value before the comma is masked.
 */
function maskTextValue(match, key, index, text) {
  if (isVariable(text, index)) return match;
  const called = /[(`]/.test(match) || isCalled(text, index, index + match.search(/<|$/));
  if (!called) return `${key}=[REDACTED]`;
  return match.replace(TEXT_PART_RE, (part, name, at) =>
    (isCalled(text, index + at, index + at + part.length) ? part : `${name}=[REDACTED]`));
}

// In a settings file `password= x` is a setting, while a shell runs x. A shell can
// source .env and .conf files, so those keep the rule for other text.
const SETTINGS_FILE_RE = /\.(ini|cfg|properties|toml)$/i;
const SETTING_RE = /(?<![^\n])(?<!\\\n)(?<!\\\r\n)([ \t]*)([a-z0-9_./-]*(?:password|token|secret)[ \t]*=)(?:([ \t]+)((?!\$\(|`|>)(?:[^\s&"';|\\]|\\(?!\r?\n|$))+|"(?!\$)(?:[^"\\`$\r\n]|\\(?!["`$\r\n])|\$(?![({]))+"|'[^'\r\n]+')|([ \t]*(\\?)\r?\n[ \t]+)(?![a-z0-9_./-]+[ \t]*=[ \t]*[^\s=])[a-z0-9_.+/=~-]+(?=[ \t]*(?:\r?\n|$)))/gi;

/**
 * Mask `password= x`, and a value on the next line, in a settings file. Only a
 * setting that starts its line counts: `command=sh -c "token= reboot"` runs
 * something, and so may an indented line of an .ini or .cfg value or a line of a
 * triple quoted string. An excerpt may start in the middle of a line, so its start
 * does not count, and TOML has no bare text, so there a bare word is no setting.
 * Only .ini and .cfg carry a value over to the next line without a backslash.
 */
function maskSettings(text, path) {
  const type = SETTINGS_FILE_RE.exec(path)?.[1].toLowerCase();
  if (!type || /"""|'''/.test(text)) return text;
  const isIni = type === 'ini' || type === 'cfg';
  return text.replace(SETTING_RE, (match, indent, key, space, value, nextLine, backslash, index) => {
    if (index === 0 || (isIni && indent)) return match;
    if (nextLine) return type !== 'toml' && (isIni || backslash) ? `${indent}${key}${nextLine}[REDACTED]` : match;
    const quote = /^["']/.exec(value)?.[0] ?? '';
    return type === 'toml' && !quote ? match : `${indent}${key}${space}${quote}[REDACTED]${quote}`;
  });
}

/**
 * scrub_file_values: the setting values of a settings file. `before` and `after`
 * are what stands around the text in its file.
 */
function maskFileValues(text, path, before = '', after = '') {
  if (/"""|'''/.test(`${before}\n${after}`)) return text;
  const lineAt = before.lastIndexOf('\n');
  const lead = `${lineAt > 0 && before[lineAt - 1] === '\\' ? '\\' : ''}\n${before.slice(lineAt + 1)}`;
  const rest = after.split('\n', 1)[0];
  const masked = maskSettings(lead + text + rest, path);
  if (!masked.startsWith(lead) || !masked.endsWith(rest)) return text;
  return masked.slice(lead.length, masked.length - rest.length);
}

// An edit that lands in more places than this is not looked up place by place.
const MAX_EDIT_PLACES = 50;

/**
 * scrub_edit_values: the new text of each edit, masked as if the whole file were
 * written. `original` is the file before the edits, or null when it could not be
 * read. An edit whose place in the file is not certain stays as it is.
 */
function maskEditValues(edits, path, original) {
  let file = original;
  return edits.map((edit) => {
    const [old, text] = [edit.old_string, edit.new_string].map((one) => String(one || ''));
    let parts = file && old ? file.split(old) : [];
    if (file === '' && !old) parts = ['', ''];
    const found = new Set(parts.length > MAX_EDIT_PLACES ? []
      : parts.slice(1).map((_, i) => maskFileValues(text, path, parts.slice(0, i + 1).join(text), parts.slice(i + 1).join(text))));
    file = parts.length ? parts.join(text) : null;
    return found.size === 1 ? [...found][0] : text;
  }).join('\n');
}

/** Mask secret-looking substrings in file content. */
const maskText = (text, path = '') => scrubQuotedValues(text)
  .replace(/oc_live_[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{10,}|ghp_[A-Za-z0-9]{20,}/g, '[REDACTED]')
  .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
  .replace(TEXT_SECRET_RE, ENV_FILE_RE.test(path) ? (match) => match.replace(DATA_SECRET_RE, '$1=[REDACTED]') : maskTextValue);

// Text that runs. A person approves the masked copy, so the mask must never
// swallow the next command.
const BEARER_RE = /(Authorization["']?[ \t]*:[ \t]*["']?)?Bearer[ \t]+([A-Za-z0-9._-]+)/gi;
const COMMAND_SECRET_RE = /(\$[A-Za-z0-9_:{.[\]]*)?(password|token|secret)(?:=|[ \t]+=[ \t]*)(?:[^\s&"';|<>()`$\\]|\\(?![nrtcxu0-7]))+/gi;
// `isResult` is for what came out of a command: nothing runs there, so nothing is a call.
const maskCommand = (text, isResult = false) => scrubQuotedValues(text)
  .replace(/oc_live_[A-Za-z0-9_-]+/g, '[REDACTED]')
  .replace(/(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{10,}/g, '[REDACTED]')
  .replace(/ghp_[A-Za-z0-9]{20,}/g, '[REDACTED]')
  .replace(BEARER_RE, (match, header, value) => (header || (value.length >= 16 && /[0-9]/.test(value)) ? `${header || ''}Bearer [REDACTED]` : match))
  .replace(COMMAND_SECRET_RE, (match, variable, key, index, all) =>
    (variable || (!isResult && isCalled(all, index, index + match.length)) ? match : `${key}=[REDACTED]`));

/** Mask every string inside a tool input on its own, before it becomes JSON. */
function maskValues(value, key = '') {
  if (/(?:password|passwd|token|secret|api[_-]?key|authorization)$/i.test(key) && value !== null && value !== undefined && value !== '') return '[REDACTED]';
  if (Array.isArray(value)) return value.map((one) => maskValues(one));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name, one]) => [name, maskValues(one, name)]));
  return typeof value === 'string' ? maskCommand(value) : value;
}

module.exports = { maskCommand, maskEditValues, maskFileValues, maskText, maskValues };
