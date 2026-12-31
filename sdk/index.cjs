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

// A quoted value is masked whole, separators included. `$(`, `${` and a backtick
// run inside double quotes, so a value that holds one stays visible.
const QUOTED_SECRET_RE = /((?:password|token|secret)(?:=|[ \t]+=[ \t]*))(?:"(?!\$)(?:[^"\\`$\r\n]|\\(?!["`$\r\n])|\$(?![({]))+"|'[^'\r\n]+')/gi;
// The text hands a string to something that runs it: eval, sh -c, ssh, a pipe to a shell.
const RUNS_STRINGS_RE = /\b(?:eval|iex|invoke-expression|ssh)\b|(?:^|\s)[-/][a-z]*c(?:ommand)?\s|\|\s*(?:sudo\s+)?[\w/.-]*sh\b/i;
// Block comments, dollar quotes and curly quotes: past one, plain quotes cannot be paired.
const UNCLEAR_QUOTES_RE = /\/\*|<#|\$\w*\$|[\u2018-\u201e]/;

// A value that is itself a command stays visible, and so does one the text runs
// later through its variable: `token="rm -rf ~"; $token`. In a here document a
// variable at the start of a line is only text, so there the second rule is off.
const DESTRUCTIVE_TEXT_RE = /(?:^|[;&|\n({`'"])\s{0,20}(?:(?:sudo|doas|env|exec|nohup|time|xargs|then|do|else|timeout\s{1,9}\w{1,9}|\w{1,64}=[^\s;&|]{0,200})\s{1,9}(?:-[^\s;&|]{1,40}\s{1,9}){0,4}){0,4}(?:[\w.~/-]{0,200}\/)?(?:rm\s+-|(?:drop|truncate)\s+(?:table|database|schema)\b|delete\s+from\b|git\s+push\b|mkfs|curl\s|wget\s)/i;
const RUN_VARIABLE_RE = /(?:^|[\n;&|]|(?<![\w=])\(|[{!][ \t\n])[ \t]*(?:\w{1,64}=(?:[^\s"'`(]{0,200}|"[^"\n]{0,200}"|'[^'\n]{0,200}')[ \t]+){0,4}(?:(?:then|do|else|if|while|until|sudo|doas|nohup|exec|command|time|env|nice|xargs|timeout[ \t]+\w{1,9})[ \t]+(?:-\S{1,40}[ \t]+){0,4}){0,4}"?(?:\$\{?|%)(\w{0,64}(?:password|token|secret))\b/gi;
// PowerShell runs a string only after `&`, or `.` at the start of a command; a bare
// `$token` just prints it, and in `"x" . $token` the dot joins two texts.
const RUN_VARIABLE_PS_RE = /(?:&|(?:^|[\n;{(|&}=]|\breturn)[ \t]*\.)[ \t]*\$\{?(?:env:)?(\w{0,64}(?:password|token|secret))\b/gi;
const VARIABLE_HEAD_RE = /(\$\{?(?:\w{1,16}:)?)?(\w*)$/;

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

// Places where a variable stands behind `&` or at the start of a line and is only a
// value: a quoted web address, and the elements of an array.
const NOT_RUN_RE = /"[a-z][a-z0-9+.-]{0,30}:\/\/(?:[^"\s`\\$]|\$(?![({]))*"|[A-Za-z0-9_]\+?=\((?:[\sA-Za-z0-9_./:=@%+,{}-]|\$(?=[A-Za-z0-9_])|\$\{[A-Za-z0-9_]+\}|"(?:[^"`$\\\n]|\$(?=[A-Za-z0-9_])|\$\{[A-Za-z0-9_]+\})*"|'[^'\n]*')*/g;
const GENERATED_RE = /^(?!\.{0,2}\/|-|(?:.*\/)?[a-z]{3,}(?:\/|$))[A-Za-z0-9+/=_.-]{16,}$/;

/**
 * A long value with mixed characters, such as a key or a hash. It is always masked:
 * no person reads a command in it. A path made of words is not one.
 */
function looksGenerated(value) {
  if (!GENERATED_RE.test(value)) return false;
  let mixed = 0;
  for (const run of value.match(/[A-Za-z0-9+/]{8,}/g) ?? []) {
    const size = run.length;
    const dense = (run.match(/[a-z]+|[A-Z]+|[0-9]+|[+/]/g).length - 1) * 10 >= size * 3;
    const upper = (run.match(/[A-Z]/g) ?? []).length * 4;
    if (dense && ((run.match(/[0-9]/g) ?? []).length >= 2 || (size >= 20 && upper >= size && upper <= size * 3))) mixed += size;
  }
  return mixed >= 12;
}

/** The text without the places NOT_RUN_RE names, and with the lines joined that end in a backslash. */
function textThatRuns(text) {
  if (text.includes('<<')) return '';
  const outsideQuotes = quoteTracker(text);
  let out = '';
  let last = 0;
  for (const match of text.matchAll(NOT_RUN_RE)) {
    if (!outsideQuotes(match.index)) continue;
    out += text.slice(last, match.index) + (match[0][0] === '"' ? '""' : match[0].replaceAll('\n', ' '));
    last = match.index + match[0].length;
  }
  const lines = (out + text.slice(last)).split('\n');
  const joined = [lines[0]];
  for (let i = 1; i < lines.length; i++) {
    const before = lines[i - 1];
    let end = before.length;
    while (before[end - 1] === '\\') end -= 1;
    // In a comment the backslash means nothing. cmd has another sign for it, so a
    // `%name%` keeps its line.
    if ((before.length - end) % 2 && !before.includes('#') && !lines[i].includes('%')) {
      joined[i - 1] = joined[i - 1].slice(0, -1);
      joined.push(` ${lines[i]}`);
    } else joined.push(`\n${lines[i]}`);
  }
  return joined.join('');
}

/** Tell whether a quoted value is something the text runs. */
function codeInValues(text) {
  let run;
  return (start, keyword, value) => {
    if (DESTRUCTIVE_TEXT_RE.test(value)) return true;
    if (!run) {
      const running = textThatRuns(text);
      run = [RUN_VARIABLE_RE, RUN_VARIABLE_PS_RE].map((pattern) =>
        new Set([...running.matchAll(pattern)].map((match) => match[1].toLowerCase())));
    }
    const [, powershell, head] = VARIABLE_HEAD_RE.exec(text.slice(Math.max(0, start - 64), start));
    return run[powershell ? 1 : 0].has((head + keyword).toLowerCase());
  };
}

/**
 * Mask quoted secret values whole. In `echo 'token='; reboot; echo ' done'` the
 * quote after `=` closes a string and reboot runs, so a value is masked only when
 * its quote surely opens it. In doubt the text stays as it is, unless the value
 * looks generated.
 */
function scrubQuotedValues(text) {
  const runsStrings = RUNS_STRINGS_RE.test(text);
  const unclear = text.search(UNCLEAR_QUOTES_RE);
  const outsideQuotes = quoteTracker(text);
  const isCode = codeInValues(text);
  let out = '';
  let last = 0;
  let match;
  QUOTED_SECRET_RE.lastIndex = 0;
  while ((match = QUOTED_SECRET_RE.exec(text))) {
    const valueAt = match.index + match[1].length;
    const value = match[0].slice(match[1].length + 1, -1);
    if (!looksGenerated(value) && (runsStrings || isCode(match.index, match[1].replace(/[ \t=]+$/, ''), value)
      || (unclear !== -1 && unclear < valueAt) || !outsideQuotes(match.index))) {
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

function scrubActText(text) {
  if (typeof text !== 'string' || !text) return text;
  return scrubQuotedValues(text)
    .replace(/oc_live_[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/sk-[A-Za-z0-9_-]{10,}/g, '[REDACTED]')
    .replace(/ghp_[A-Za-z0-9]{20,}/g, '[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(TEXT_SECRET_RE, (_match, key) => `${key}=[REDACTED]`);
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

/** Mask secret-looking substrings in text that runs: a command, script or statement. */
function scrubCommandText(text) {
  if (typeof text !== 'string' || !text) return text;
  return scrubQuotedValues(text)
    .replace(/oc_live_[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{10,}/g, '[REDACTED]')
    .replace(/ghp_[A-Za-z0-9]{20,}/g, '[REDACTED]')
    .replace(BEARER_RE, (match, header, value) =>
      (header || (value.length >= 16 && /\d/.test(value)) ? `${header ?? ''}Bearer [REDACTED]` : match))
    .replace(COMMAND_SECRET_RE, (match, variable, key) => (variable ? match : `${key}=[REDACTED]`));
}

// Names of arguments that hold a secret. A copy of the rules of the hook, see
// _is_secret_name in hooks/dashclaw_agent_intel/secret_scan.py.
const SECRET_NAME_RE = /(?:pass(?:word|wd|phrase|code)s?|(?:^|[^a-z]|db|user|root|admin|smtp|redis|mysql)pass|pwd|secrets?|api_?keys?|access_?keys?|private_?keys?|credentials?|creds|(?:encryption|signing|master|session|service|deploy|account|storage)_?key|authorization|bearer|token|jwt|cookies?|(?:^|_)(?:otp|totp|cvv|cvc))$|(?:secret|token|password|api_?key|private_?key|access_?key)_/i;
const SECRET_TOKENS_RE = /(?:api|access|refresh|auth|bot|bearer|session|secret|personal|deploy)_tokens$/i;
const NOT_SECRET_NAME_RE = /^(?:next|prev|previous|page|continuation|pagination|sync|resume|start|end|max|min|num|total|input|output|prompt|completion|cache|csrf)(?:_?page)?_?tokens?$|tokens$|_(?:count|limit|type|budget|usage|id|ids|name|names|arn|path|file|version|url|uri|endpoint|header|field|param|env|var|prefix|length|expiry|expires|expires_in|ttl|scopes?|stdin|policy|reset|rotation|manager|store|hint|strength|rules?|required|enabled|status|mode|format|algorithm|provider|engine|symbol|address|decimals|amount|index|in|out|at)$/i;
const ENV_KEY_NAME_RE = /^(?!.*(?:PUBLIC|PUBLISHABLE|ANON|PRIMARY|FOREIGN|SORT|CACHE|PARTITION|ISSUE|OBJECT|HOT|ROW)_KEY$)[A-Z][A-Z0-9_]{0,80}_KEY$/;
const JSON_TOKEN_RE = /"((?:[^"\\]|\\[^])*)("|\\?$)([ \t\r\n]*:)?|-?[0-9][0-9.eE+-]*|[{}[\]]/g;
const REFERENCE_RE = /^(?:\$[A-Za-z0-9_]+|\$\{[A-Za-z0-9_]+\}|\[REDACTED\])?$/;
const JSON_TYPE_NAMES = ['string', 'object', 'number', 'integer', 'boolean', 'array', 'null'];

function namesASecret(raw) {
  let key = raw;
  try { key = JSON.parse(`"${raw}"`); } catch { /* cut or not JSON: the text as it is */ }
  const name = key.replace(/(?<=[a-z0-9])(?=[A-Z])/g, '_').replaceAll('-', '_').replace(/^[_ $@]+/, '').replace(/(?<![_ $@])[_ $@]+$/, '');
  if (SECRET_TOKENS_RE.test(name)) return true;
  if (!name || NOT_SECRET_NAME_RE.test(name)) return false;
  return SECRET_NAME_RE.test(name) || ENV_KEY_NAME_RE.test(key);
}

/**
 * Mask every value below a secret-named key in JSON text, which may be cut. Works
 * on the text, so what is not masked stays as it is written. Null, true, false and a
 * reference such as $TOKEN stay. A cut value stays cut.
 */
function scrubNamedValues(text) {
  let out = '';
  let last = 0;
  let depth = 0;
  let maskedFrom = 0;
  let key = '';
  let secret = false;
  for (const match of text.matchAll(JSON_TOKEN_RE)) {
    const [token, value, end, colon] = match;
    if (colon) {
      key = value;
      secret = namesASecret(key);
      continue;
    }
    if (token === '{' || token === '[') {
      depth += 1;
      if (secret && !maskedFrom) maskedFrom = depth;
    } else if (token === '}' || token === ']') {
      if (depth === maskedFrom) maskedFrom = 0;
      depth = Math.max(0, depth - 1);
    } else if (secret || maskedFrom) {
      const shown = value !== undefined
        && (REFERENCE_RE.test(value) || (maskedFrom && key === 'type' && JSON_TYPE_NAMES.includes(value)));
      if (!shown) {
        out += `${text.slice(last, match.index)}"[REDACTED]${value === undefined || end === '"' ? '"' : ''}`;
        last = match.index + token.length;
      }
    }
    secret = false;
  }
  return out + text.slice(last);
}

/**
 * The mask for the arguments of a tool call, which are JSON. They can hold a command
 * or a statement, so the rest gets the mask that swallows none.
 */
function scrubToolInput(text) {
  return scrubCommandText(/^[ \t\r\n]*[{[]/.test(text) ? scrubNamedValues(text) : text);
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
    if (typeof clone.request.url === 'string') clone.request.url = scrubActText(clone.request.url);
    if (typeof clone.request.body_excerpt === 'string') {
      clone.request.body_excerpt = scrubActText(clone.request.body_excerpt);
    }
    if (clone.request.headers && typeof clone.request.headers === 'object') {
      clone.request.headers = Object.fromEntries(
        Object.entries(clone.request.headers).filter(([key]) =>
          !['authorization', 'cookie', 'x-api-key'].includes(key.toLowerCase())),
      );
    }
  }
  if (clone.file && typeof clone.file === 'object' && typeof clone.file.content_excerpt === 'string') {
    clone.file.content_excerpt = scrubActText(scrubSettings(clone.file.content_excerpt, clone.file.path));
  }
  if (typeof clone.tool?.input_excerpt === 'string') clone.tool.input_excerpt = scrubToolInput(clone.tool.input_excerpt);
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
