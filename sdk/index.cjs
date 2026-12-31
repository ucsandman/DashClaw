/**
 * DashClaw SDK v2 (Stable Runtime API)
 * CommonJS compatibility bridge.
 *
 * ESM: import { DashClaw } from 'dashclaw'
 * CJS: const { DashClaw } = require('dashclaw')
 */

// Minimal CommonJS shim for the v2 SDK
// We use a simplified bridge that forwards calls to the async ESM import
let _module;

async function loadModule() {
  if (!_module) {
    _module = await import('./dashclaw.js');
  }
  return _module;
}

// Lazy error class factory: constructs a placeholder class that delegates
// instanceof checks to the real ESM class once the module loads, matching
// the Symbol.hasInstance pattern from legacy/index-v1.cjs so that
// catch(e) { if (e instanceof ApprovalDeniedError) } works across the
// ESM/CJS boundary.
function makeLazyErrorClass(name) {
  const Placeholder = class extends Error {
    constructor(...args) {
      super(...args);
      this.name = name;
    }
  };
  Object.defineProperty(Placeholder, 'name', { value: name });
  loadModule().then(m => {
    if (m[name]) {
      Object.defineProperty(Placeholder, Symbol.hasInstance, {
        value: (instance) => instance && (instance.name === name || instance instanceof m[name])
      });
    }
  });
  return Placeholder;
}

// In a URL, body or file excerpt a value ends at whitespace and at `;`, `&` and
// `|`, so `token=1;reboot` in a script being written still shows the reboot.
const TEXT_SECRET_RE = /(password|token|secret)(?:=|[ \t]+=[ \t]*)(?!\$\(|`|>)[^\s&"';|]+/gi;

// `token = wipe(disk)` and PowerShell's `$token = Restart-Computer` run something, so
// they stay visible. This is what follows a name that is called: also
// `wipe<Disk>(disk)`, `(token = wipe)()` and, with blanks around the `=` as in code,
// `token = wipe (disk)`. `password=abc (staging)` is a note next to a password.
const CALLED_RE = /(?:<[^()`\r\n]{0,200}>|\)+)?([ \t]*)\(/y;
const TEXT_PART_RE = /(password|token|secret)(?:=|[ \t]+=[ \t]*)(?!\$\(|`|>)(?:[^\s&"';|(),`<$]|\$(?!\())+/gi;
const VARIABLE_CHAR_RE = /[A-Za-z0-9_:.[\]]/;
// Text in which nothing is called by name: a URL, form data (no blanks or double
// quotes) and an .env file. `password=ab(cd` is a password there, but a shell that
// reads the .env file still runs `$(reboot)` and anything between backticks.
const DATA_SECRET_RE = /(password|token|secret)(?:=|[ \t]+=[ \t]*)(?!\$\(|`|>)(?:[^\s&"';|`$]|\$(?!\())+/gi;
const FORM_DATA_RE = /^[^\s"]*[\r\n]*$/;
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
function scrubSettings(text, path) {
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

/** Mask secret-looking substrings in a URL, body or content excerpt. `isData`: see DATA_SECRET_RE. */
function scrubActText(text, isData = false) {
  if (typeof text !== 'string' || !text) return text;
  return scrubQuotedValues(text)
    .replace(/oc_live_[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/sk-[A-Za-z0-9_-]{10,}/g, '[REDACTED]')
    .replace(/ghp_[A-Za-z0-9]{20,}/g, '[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(isData ? DATA_SECRET_RE : TEXT_SECRET_RE, isData ? '$1=[REDACTED]' : maskTextValue);
}

// A person approves the masked copy of a command, so its mask must never swallow
// the next command: `token=1;reboot`, `token= reboot` and
// PowerShell's `$token = Restart-Computer` all run something. The value ends at
// shell punctuation, a space after `=` counts only when one stands before it, and
// a bare assignment to a $variable is left alone. Every client shares these rules:
// __tests__/fixtures/act-masking-vectors.json.
// `x=Bearer reboot` runs reboot too. Outside an Authorization header, only a value
// that looks like a token is masked: 16 characters or more, with a digit.
const BEARER_RE = /(Authorization["']?[ \t]*:[ \t]*["']?)?Bearer[ \t]+([A-Za-z0-9._-]+)/gi;
const COMMAND_SECRET_RE = /(\$[A-Za-z0-9_:{.[\]]*)?(password|token|secret)(?:=|[ \t]+=[ \t]*)(?:[^\s&"';|<>()`$\\]|\\(?![nrtcxu0-7]))+/gi;

/**
 * Mask secret-looking substrings in text that runs: a command, script or statement.
 * `isResult` is for what came out of it: nothing runs there, so nothing is a call.
 */
function scrubCommandText(text, isResult = false) {
  if (typeof text !== 'string' || !text) return text;
  return scrubQuotedValues(text)
    .replace(/oc_live_[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{10,}/g, '[REDACTED]')
    .replace(/ghp_[A-Za-z0-9]{20,}/g, '[REDACTED]')
    .replace(BEARER_RE, (match, header, value) =>
      (header || (value.length >= 16 && /\d/.test(value)) ? `${header ?? ''}Bearer [REDACTED]` : match))
    .replace(COMMAND_SECRET_RE, (match, variable, key, index, text) =>
      (variable || (!isResult && isCalled(text, index, index + match.length)) ? match : `${key}=[REDACTED]`));
}

function scrubAct(act) {
  if (!act || typeof act !== 'object') return act;
  const clone = JSON.parse(JSON.stringify(act));
  if (typeof clone.command === 'string') clone.command = scrubCommandText(clone.command);
  if (typeof clone.statement === 'string') clone.statement = scrubCommandText(clone.statement);
  if (typeof clone.script?.content_excerpt === 'string') {
    clone.script.content_excerpt = scrubCommandText(clone.script.content_excerpt);
  }
  if (clone.request && typeof clone.request === 'object') {
    if (typeof clone.request.url === 'string') clone.request.url = scrubActText(clone.request.url, true);
    if (typeof clone.request.body_excerpt === 'string') {
      clone.request.body_excerpt = scrubActText(clone.request.body_excerpt, FORM_DATA_RE.test(clone.request.body_excerpt));
    }
    if (clone.request.headers && typeof clone.request.headers === 'object') {
      clone.request.headers = Object.fromEntries(
        Object.entries(clone.request.headers).filter(([key]) =>
          !['authorization', 'cookie', 'x-api-key'].includes(key.toLowerCase())),
      );
    }
  }
  if (clone.file && typeof clone.file === 'object' && typeof clone.file.content_excerpt === 'string') {
    const { path } = clone.file;
    clone.file.content_excerpt = scrubActText(scrubSettings(clone.file.content_excerpt, path), ENV_FILE_RE.test(path));
  }
  return clone;
}

// Recursive deferred proxy. Each property access records the access path and
// returns another callable proxy; invoking the leaf awaits the async ESM import,
// walks the path on the resolved instance, and calls the real method. This makes
// both flat methods (client.guard(...)) and nested namespaces
// (client.execution.capabilities.list(...)) work across the CJS bridge, where the
// ESM instance only exists after an async import.
function makeDeferred(target, path) {
  return new Proxy(function () {}, {
    get(_t, prop) {
      if (prop === 'then' || typeof prop === 'symbol') return undefined;
      return makeDeferred(target, path.concat(String(prop)));
    },
    apply(_t, _thisArg, args) {
      return target._ready.then(() => {
        let parent = target._instance;
        for (let i = 0; i < path.length - 1; i++) parent = parent[path[i]];
        const leaf = parent && parent[path[path.length - 1]];
        if (typeof leaf !== 'function') {
          throw new Error(`Method ${path.join('.')} does not exist on DashClaw v2`);
        }
        return leaf.apply(parent, args);
      });
    },
  });
}

module.exports = {
  // Sync wrapper that returns a proxy for the DashClaw class
  DashClaw: class DashClawProxy {
    constructor(opts) {
      this._opts = opts;
      this._ready = loadModule().then(m => {
        this._instance = new m.DashClaw(opts);
      });

      return new Proxy(this, {
        get(target, prop) {
          if (prop in target) return target[prop];
          if (prop === 'then' || typeof prop === 'symbol') return undefined;
          // Defer to the async ESM instance; supports flat methods and
          // nested namespaces (e.g. client.execution.capabilities.list(...)).
          return makeDeferred(target, [String(prop)]);
        }
      });
    }

    static async create(opts) {
      const mod = await loadModule();
      return new mod.DashClaw(opts);
    }
  },

  // Errors from v2 — lazy re-exports that resolve instanceof across the
  // ESM/CJS boundary once the module has loaded.
  ApprovalDeniedError: makeLazyErrorClass('ApprovalDeniedError'),
  ApprovalPendingError: makeLazyErrorClass('ApprovalPendingError'),
  GuardBlockedError: makeLazyErrorClass('GuardBlockedError'),
  ExecutionClaimError: makeLazyErrorClass('ExecutionClaimError'),
  OutcomeConfirmationError: makeLazyErrorClass('OutcomeConfirmationError'),
  scrubAct,
};
