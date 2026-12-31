/**
 * DashClaw SDK (Stable Runtime API)
 * Focused governance runtime client for AI agents.
 *
 * Version is the single source of truth in sdk/package.json — never
 * hardcoded here, in the README header, or in app/ pages. Consumers
 * read it at runtime via `import pkg from 'dashclaw/package.json'`.
 */

import { createHash, createHmac, randomUUID } from 'crypto';

class ApprovalDeniedError extends Error {
  constructor(message, decision) {
    super(message);
    this.name = 'ApprovalDeniedError';
    this.decision = decision;
  }
}

class GuardBlockedError extends Error {
  constructor(decision) {
    super(decision.reason || 'Action blocked by policy');
    this.name = 'GuardBlockedError';
    this.decision = decision;
  }
}

class ApprovalPendingError extends Error {
  constructor(actionId, approvalExpiresAt) {
    const next = approvalExpiresAt
      ? `The request expires at ${approvalExpiresAt}. Call resumeGoverned with its action ID and current intent.`
      : `Poll waitForApproval('${actionId}') and re-run once approved.`;
    super(`Action ${actionId} is pending approval. The governed work did not run. ${next}`);
    this.name = 'ApprovalPendingError';
    this.actionId = actionId;
    if (approvalExpiresAt) this.approvalExpiresAt = approvalExpiresAt;
  }
}

class ExecutionClaimError extends Error {
  constructor(actionId, attemptId, message, cause) {
    super(message, cause ? { cause } : undefined);
    this.name = 'ExecutionClaimError';
    this.actionId = actionId;
    this.attemptId = attemptId;
  }
}

class OutcomeConfirmationError extends Error {
  constructor(actionId, cause) {
    super(
      `Action ${actionId} ran successfully, but DashClaw did not confirm the completed outcome. ` +
      'Reconcile the action outcome before deciding whether any retry is safe.',
      cause ? { cause } : undefined,
    );
    this.name = 'OutcomeConfirmationError';
    this.actionId = actionId;
  }
}

// ---------------------------------------------------------------------------
// Module-level private helpers — not exported, not part of the published API.
// ---------------------------------------------------------------------------

/**
 * Serialize query params. Skips undefined/null values. Passing them straight
 * into URLSearchParams serializes the literal strings "undefined"/"null",
 * which the receiving routes treat as real filter values and match zero rows.
 * Falsy-but-valid values (0, false, '') are preserved. Mirrors the v1 SDK
 * behavior.
 */
function serializeQuery(params) {
  if (!params) return '';
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) qs.append(key, String(value));
  }
  return qs.toString();
}

/**
 * Parse a response body defensively. A non-JSON error body (a Vercel
 * 502/504/413 gateway page, a 429 rate-limit page) makes res.json() reject
 * with a SyntaxError, which would propagate instead of the status-bearing
 * error and lose res.status. Fall back to {} so the real status is thrown.
 */
async function parseJsonSafe(res) {
  try {
    return await res.json();
  } catch {
    return {};
  }
}

/** Normalize a non-OK response into the SDK's thrown error shapes. */
function throwRequestError(res, data) {
  if (res.status === 403 && data.decision && data.decision.decision === 'block') {
    throw new GuardBlockedError(data.decision);
  }

  // Prioritize reason (from governance blocks) over generic error field
  const errorMessage = data.reason || data.error || `Request failed with status ${res.status}`;
  const err = new Error(errorMessage);
  err.status = res.status;
  err.details = data.details;
  err.decision = data;
  throw err;
}

/** Read the decision body of a policy-blocked (403) SSE response. */
async function readBlockedStreamDecision(res) {
  const body = await parseJsonSafe(res);
  return body.decision || { reason: 'SSE stream blocked by policy' };
}

// ---------------------------------------------------------------------------
// Evidence-first guard — client-side scrub. Applied to an `act` payload
// before it rides guard()/createAction() to the server, so a captured
// Authorization header or an embedded secret never leaves the machine even
// as evidence. The server still re-redacts (this is defense in depth, not
// the only redaction layer). See
// docs/superpowers/specs/2026-07-05-evidence-first-guard.md.
// ---------------------------------------------------------------------------

const SCRUB_HEADER_KEYS = new Set(['authorization', 'cookie', 'x-api-key']);
const STRICT_EXECUTE = Symbol('strict execution callback');

// V5: waitForPlanReview's terminal set. 'pending' and 'previewing' are both
// non-terminal — a plan dry-running its steps ('previewing') hasn't reached
// an operator verdict yet, same as 'pending'.
const PLAN_REVIEW_TERMINAL_STATUSES = new Set(['approved', 'partially_approved', 'denied', 'revoked', 'expired']);

// Containment Verdicts (RFC 2026-07-06) — the only two operator verdicts
// resolveContainment accepts. Validated client-side before the request
// leaves so a typo is a synchronous throw, not a round trip to the 400.
const CONTAINMENT_VERDICTS = new Set(['promote', 'discard']);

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

/** Mask secret-looking substrings in a URL, body or content excerpt. */
function scrubActText(text) {
  if (typeof text !== 'string' || !text) return text;
  return scrubQuotedValues(text)
    .replace(/oc_live_[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/sk-[A-Za-z0-9_-]{10,}/g, '[REDACTED]')
    .replace(/ghp_[A-Za-z0-9]{20,}/g, '[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(TEXT_SECRET_RE, (_m, key) => `${key}=[REDACTED]`);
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

/** Drop Authorization/Cookie/x-api-key entries from a headers map. */
function scrubActHeaders(headers) {
  if (!headers || typeof headers !== 'object') return headers;
  const out = {};
  for (const [key, value] of Object.entries(headers)) {
    if (SCRUB_HEADER_KEYS.has(key.toLowerCase())) continue;
    out[key] = value;
  }
  return out;
}

/**
 * Pure helper: return a scrubbed deep copy of an `act` payload ({ kind,
 * command, request, statement, file, tool }) safe to send as guard/createAction
 * evidence. Strips secret-bearing headers and masks common token shapes in
 * text excerpts. Exported for unit testing.
 */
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
    if (clone.request.headers) clone.request.headers = scrubActHeaders(clone.request.headers);
  }
  if (clone.file && typeof clone.file === 'object' && typeof clone.file.content_excerpt === 'string') {
    clone.file.content_excerpt = scrubActText(scrubSettings(clone.file.content_excerpt, clone.file.path));
  }
  if (typeof clone.tool?.input_excerpt === 'string') clone.tool.input_excerpt = scrubToolInput(clone.tool.input_excerpt);
  return clone;
}

/** JSON with sorted keys, so every client signs the same text for the same act. */
function canonicalJson(value) {
  return JSON.stringify(value, (_key, item) => (item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
    : item));
}

/**
 * The act to send. When masking hid anything, a fingerprint of the original act,
 * keyed with the API key, ties an approval to that exact act: two commands that
 * differ only inside a masked value never look the same to the server, and the
 * value itself stays here. An act that needs no mask is sent as it is.
 */
function bindAct(act, apiKey) {
  const scrubbed = scrubAct(act);
  if (!scrubbed || typeof scrubbed !== 'object') return act;
  const original = canonicalJson(act);
  if (canonicalJson(scrubbed) === original) return act;
  const digest = createHmac('sha256', apiKey).update(`dashclaw-act-v1\n${original}`).digest('hex');
  return { ...scrubbed, fingerprint: `hmac-sha256:${digest}` };
}

function scrubDurableAct(act, apiKey) {
  // The fingerprint covers a masked script or URL. Any other masked field cannot be resumed.
  const rest = { ...act, script: undefined, request: act?.request && { ...act.request, url: undefined } };
  if (canonicalJson(scrubAct(rest)) !== canonicalJson(rest)) {
    throw new TypeError('Durable approvals require concrete act evidence without credentials or redacted fields.');
  }
  return bindAct(act, apiKey);
}

/** Mask secrets in the text of an outcome. A failure often quotes the command. */
function scrubOutcome(outcome) {
  const clean = { ...outcome };
  for (const field of ['error_message', 'output_summary', 'summary']) {
    if (typeof clean[field] === 'string') clean[field] = scrubCommandText(clean[field]);
  }
  return clean;
}

function withExecutionClaimCapability(capabilities) {
  const current = Array.isArray(capabilities) ? capabilities : [];
  return current.includes('execution_claims') ? current : [...current, 'execution_claims'];
}

function waitForDelay(ms, signal) {
  if (signal?.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Dispatch the accumulated SSE event (if any) and reset the parser state.
 * Returns the parsed frame, or null for empty/unparseable events.
 */
function flushSSEFrame(state) {
  const { event, data, id } = state;
  state.event = null;
  state.data = '';
  state.id = null;
  if (!event || !data) return null;
  try {
    return { event, data: JSON.parse(data), id };
  } catch { /* ignore parse errors */ }
  return null;
}

/**
 * Consume one SSE line into the parser state. Returns a complete frame when
 * a blank line dispatches an accumulated event, otherwise null.
 */
function consumeSSELine(state, line) {
  if (line.startsWith('id: ')) {
    state.id = line.slice(4).trim();
    return null;
  }
  if (line.startsWith('event: ')) {
    state.event = line.slice(7).trim();
    return null;
  }
  if (line.startsWith('data: ')) {
    state.data += line.slice(6);
    return null;
  }
  if (line.startsWith(':')) return null; // SSE comment (heartbeat)
  if (line !== '') return null;
  return flushSSEFrame(state);
}

/** Buffer a decoded chunk and yield every complete SSE frame it finishes. */
function* drainSSEBuffer(state, text) {
  state.buffer += text;
  const lines = state.buffer.split('\n');
  state.buffer = lines.pop();
  for (const line of lines) {
    const frame = consumeSSELine(state, line);
    if (frame) yield frame;
  }
}

const HITL_DENY_MARKER = '[HITL Decision: DENY by ';
const HITL_DENY_NOTE_PREFIX = '\nReason: ';

/**
 * The note an approver typed when denying, or ''.
 *
 * Read ONLY from the marker the approvals route appends to `reasoning`: that
 * column is not writable through PATCH /api/actions/:id, while `error_message`
 * is writable by any org key, so using it as the denial text would let another
 * agent speak to this one with the operator's voice. The LAST marker is the
 * server's; one the action's creator wrote earlier loses to it.
 */
function operatorDenyNote(action) {
  const reasoning = action?.reasoning;
  if (typeof reasoning !== 'string') return '';
  // approval_expires_at is stamped by the server only on a row created
  // pending_approval. A row created already failed never met an approver, so a
  // marker in it was written by whoever created it.
  if (action.approval_expires_at == null) return '';
  const at = reasoning.lastIndexOf(HITL_DENY_MARKER);
  if (at < 0) return '';
  const close = reasoning.indexOf(']', at);
  if (close < 0 || !reasoning.startsWith(HITL_DENY_NOTE_PREFIX, close + 1)) return '';
  const note = reasoning
    .slice(close + 1 + HITL_DENY_NOTE_PREFIX.length)
    // Control characters would be interpreted by a terminal showing the error.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')
    .trim();
  // Cut by code point: a UTF-16 slice can end on half of a surrogate pair.
  return Array.from(note).slice(0, 500).join('');
}

/**
 * Classify an action's approval state.
 * Returns { resolved: false } while waiting, { resolved: true, result } on
 * approval, or { resolved: true, error } on denial.
 */
function evaluateApprovalState(action) {
  if (action.approved_by) return { resolved: true, result: { action } };
  if (action.status === 'failed' || action.status === 'cancelled') {
    return { resolved: true, error: new ApprovalDeniedError(operatorDenyNote(action) || 'Operator denied the action.', action.status) };
  }
  // Approvals lifecycle (roadmap v2.3): the server expired the approval — it
  // can no longer release anything. Terminal; err.status distinguishes it
  // from an operator denial.
  if (action.status === 'expired') {
    return { resolved: true, error: new ApprovalDeniedError('Approval expired before a decision was made.', action.status) };
  }
  return { resolved: false };
}

/** Evaluate an SSE frame against the awaited action id. */
function evaluateApprovalFrame(frame, actionId) {
  if (frame.event !== 'action.updated' || frame.data?.action_id !== actionId) {
    return { resolved: false };
  }
  return evaluateApprovalState(frame.data);
}

/**
 * Classify the pending-state transitions of one polling result, after the
 * approve/deny outcomes have already been ruled out by evaluateApprovalState.
 */
function resolvePendingTransition(result, wasPending, actionId) {
  const action = result.action;
  if (wasPending && action.status !== 'pending_approval') {
    return { error: new Error(`Action ${actionId} left pending_approval state without explicit approval metadata (Status: ${action.status})`) };
  }
  if (!wasPending && action.status === 'running') return { done: true, result };
  return {};
}

/**
 * Classify one polling result. Returns { done: true, result } when the wait
 * is over, { error } when it must throw, or {} to keep polling.
 */
function resolvePollState(result, wasPending, actionId) {
  const approval = evaluateApprovalState(result.action);
  if (approval.error) return { error: approval.error };
  if (approval.resolved) return { done: true, result };
  return resolvePendingTransition(result, wasPending, actionId);
}

function approvalTimeoutError(actionId) {
  return new Error(`Timed out waiting for approval of action ${actionId}`);
}

/** Stop the SSE wait: cancel the timeout guard and abort the stream. */
function settleSSEWait(wait) {
  clearTimeout(wait.timeoutId);
  wait.controller.abort();
}

/**
 * Errors that must propagate out of the SSE fast path instead of triggering
 * the polling fallback: explicit denials, policy blocks, and timeouts.
 */
function isApprovalWaitFatal(err) {
  return err instanceof ApprovalDeniedError
    || err instanceof GuardBlockedError
    || Boolean(err.message?.includes('Timed out'));
}

class DashClaw {
  /**
   * @param {Object} options
   * @param {string} options.baseUrl - DashClaw base URL
   * @param {string} options.apiKey - API key for authentication
   * @param {string} options.agentId - Unique identifier for this agent
   * @param {string} [options.agentName] - Human-readable label for this agent (stored in audit trail)
   * @param {string} [options.authToken] - Phase 2: JWT bearer token from your OIDC provider.
   *   When set, DashClaw server verifies the token via JWKS and returns `verification_status`
   *   in every guard response. The JWT `sub` claim overrides agentId in the audit record
   *   when verification succeeds — cryptographic proof beats self-assertion.
   * @param {number} [options.timeoutMs=30000] - Per-request timeout in milliseconds. A slow or
   *   hung server aborts the request instead of hanging the caller forever; throws an Error with
   *   `code: 'ETIMEDOUT'`.
   */
  constructor({ baseUrl, apiKey, agentId, agentName, authToken, timeoutMs }) {
    if (!baseUrl) throw new Error('baseUrl is required');
    if (!apiKey) throw new Error('apiKey is required');
    if (!agentId) throw new Error('agentId is required');

    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.apiKey = apiKey;
    this.agentId = agentId;
    this.agentName = agentName || null;
    this.authToken = authToken || null;
    this.timeoutMs = timeoutMs || 30_000;
  }

  /** @private Authentication headers shared by JSON requests and the SSE stream. */
  _authHeaders() {
    return {
      'x-api-key': this.apiKey,
      ...(this.authToken ? { 'Authorization': `Bearer ${this.authToken}` } : {}),
    };
  }

  /** @private Join base URL, path, and serialized query params. */
  _buildUrl(path, params) {
    const qs = serializeQuery(params);
    return `${this.baseUrl}${path}${qs ? `?${qs}` : ''}`;
  }

  async _request(path, method = 'GET', body = null, params = null) {
    let res;
    try {
      res = await fetch(this._buildUrl(path, params), {
        method,
        headers: {
          'Content-Type': 'application/json',
          ...this._authHeaders(),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      if (err.name === 'TimeoutError' || err.name === 'AbortError') {
        const timeoutErr = new Error(`Request to ${path} timed out after ${this.timeoutMs}ms`);
        timeoutErr.code = 'ETIMEDOUT';
        throw timeoutErr;
      }
      throw err;
    }

    const data = await parseJsonSafe(res);
    if (!res.ok) throwRequestError(res, data);
    return data;
  }

  /** @private GET shorthand for thin endpoint wrappers. */
  async _get(path, params = null) {
    return this._request(path, 'GET', null, params);
  }

  /** @private POST shorthand for thin endpoint wrappers. */
  async _post(path, body = null, params = null) {
    return this._request(path, 'POST', body, params);
  }

  /** @private PATCH shorthand for thin endpoint wrappers. */
  async _patch(path, body = null) {
    return this._request(path, 'PATCH', body);
  }


  /**
   * POST /api/guard — "Can I do X?"
   * @param {Object} context
   * @param {number} [context.confidence] - Your honest 0-100 confidence,
   *   stated BEFORE acting, that this action completes without a human
   *   stepping in. Optional integer; stored on the action record the guard
   *   call creates and scored against the real outcome on /decisions
   *   (Predicted vs actual). Never affects the decision. Omit it rather than
   *   guess — exactly 50 is the column default and reads as "unstated", and
   *   an unusable value is dropped rather than rejected.
   * @param {string} [context.content] - Outbound content to fabrication-check
   *   (e.g. a drafted email/message). Pairs with `sourceOfTruth` and a
   *   `non_fabrication` guard policy: every operational token (amounts, dates,
   *   percentages, registered IDs) must trace to an allowed fact, or the action
   *   is blocked / routed to approval. The response carries a signed,
   *   re-verifiable receipt under `non_fabrication`.
   * @param {Object} [context.sourceOfTruth] - The facts `content` is allowed to
   *   state: `{ allowedFacts, requiredFacts, forbiddenPatterns?, extract? }`.
   * @returns {Promise<{
   *   decision: 'allow'|'block'|'require_approval'|'warn'|'allow_contained',
   *   reason: string,
   *   signals: string[],
   *   verification_status: 'verified'|'unverified'|'expired'|'failed'|'unknown_issuer',
   *   agent_id: string|null,
   *   agent_name: string|null,
   *   containment?: { status: 'contained', basis: string, ref: string },
   * }>}
   *
   * `allow_contained` (Containment Verdicts, RFC 2026-07-06): a provably
   * file-scoped act the server will let proceed but hold for operator
   * promote/discard via `resolveContainment` — ONLY when the caller declared
   * `client_capabilities: ['allow_contained']` in the guard context. This SDK
   * never adds that capability itself, so a caller that does not opt in
   * receives `require_approval` in its place (version skew only tightens).
   * When present, `containment` carries the eligibility basis.
   *
   * `verification_status` reflects whether the JWT bearer token (if provided
   * via the `authToken` constructor option) was cryptographically verified:
   *   verified       — signature valid; audit entry anchored to JWT sub
   *   unverified     — no token, or issuer temporarily unreachable (fail-soft)
   *   expired        — token expired; consider refreshing before next call
   *   failed         — bad signature, malformed token, or audience mismatch
   *   unknown_issuer — issuer not in DASHCLAW_ALLOWED_ISSUER (server config)
   */
  async guard(context, { record = false } = {}) {
    const payload = {
      // Approvals lifecycle: declare the wait window this client will poll if
      // the decision is require_approval, so the pending row gets a truthful
      // approval_expires_at stamp. Matches the waitForApproval default
      // (300s); pass approval_wait_seconds in context to override.
      approval_wait_seconds: 300,
      ...context,
      ...(context.act ? { act: bindAct(context.act, this.apiKey) } : {}),
      agent_id: context.agent_id || this.agentId,
      // Include agent_name for audit attribution if not already provided by caller
      ...(context.agent_name == null && this.agentName ? { agent_name: this.agentName } : {}),
    };
    // Recording uses the same retry identity as createAction. Evaluation-only
    // calls remain untouched, and an explicit caller key always wins.
    if (record && !payload.idempotency_key) {
      payload.idempotency_key = this.deriveIdempotencyKey({
        agent_id: payload.agent_id ?? '',
        action_type: payload.action_type ?? '',
        declared_goal: payload.declared_goal ?? '',
        session_id: payload.session_id ?? '',
        ts_bucket: Math.floor(Date.now() / 3600000),
        ...(payload.act?.fingerprint ? { act: payload.act.fingerprint } : {}),
      });
    }
    return this._post('/api/guard', payload, record ? { record: true } : null);
  }

  /**
   * POST /api/actions — "I am attempting X."
   *
   * Optional non-fabrication fields: pass `content` (the outbound text) and
   * `sourceOfTruth` ({ allowedFacts, requiredFacts, forbiddenPatterns?, extract? })
   * to have a `non_fabrication` guard policy verify the content before the
   * action proceeds. A violation blocks the action or routes it to approval and
   * is recorded with a signed receipt in the decision ledger.
   *
   * Optional `session_id`: pass the id from `createSession()` to link this
   * action to a session via the Direct path (exact attribution). When omitted,
   * the server falls back to time-window correlation by agent_id.
   * @param {Object} action
   * @param {string} [action.session_id] Session to attribute this action to.
   */
  async createAction(action) {
    const payload = {
      // Approvals lifecycle: same wait-window declaration as guard(), for
      // actions created directly as pending_approval (caller value wins).
      approval_wait_seconds: 300,
      ...action,
      ...(action.act ? { act: bindAct(action.act, this.apiKey) } : {}),
      agent_id: this.agentId,
    };
    // Auto-derive an idempotency key when the caller didn't supply one
    // (explicit key always wins) so a blind retry returns the original row
    // instead of duplicating the ledger. The hour bucket scopes
    // content-identical actions: a retry seconds later dedupes; the same
    // logical goal re-run much later is a new action.
    if (!payload.idempotency_key) {
      payload.idempotency_key = this.deriveIdempotencyKey({
        agent_id: payload.agent_id ?? '',
        action_type: payload.action_type ?? '',
        declared_goal: payload.declared_goal ?? '',
        session_id: payload.session_id ?? '',
        ts_bucket: Math.floor(Date.now() / 3600000),
        ...(payload.act?.fingerprint ? { act: payload.act.fingerprint } : {}),
      });
    }
    return this._post('/api/actions', payload);
  }

  // ---------------------------------------------------------------------------
  // Evidence-first guard — attach the actual act (shell/http/sql/file) so the
  // server classifies it and folds the derived risk in, rather than trusting
  // a self-declared action_type. See
  // docs/superpowers/specs/2026-07-05-evidence-first-guard.md. `act` rides
  // through guard()'s existing context spread — its shape is unaffected.
  // ---------------------------------------------------------------------------

  /**
   * One call that runs the full governance loop with evidence attached:
   * guard (with act) → optional createAction → approval → execution
   * claim → fn() → outcome.
   * Minimal inputs use `?record=true` to combine guard and recording. Richer
   * action fields or a server that did not record use createAction. Either
   * response can require approval; params.wait=false raises instead of waiting.
   *
   * @param {Object} act - { kind: 'shell'|'http'|'sql'|'file', ... } — see the
   *   wire contract in the spec above. Scrubbed client-side before send.
   * @param {Object} [params] - context/action fields (action_type,
   *   declared_goal, risk_score, ...). `wait` (default true) controls whether
   *   to block on a pending approval; pass `wait: false` to get an
   *   ApprovalPendingError instead of blocking — the governed work is NEVER
   *   run while the approval is pending. Set `approval_window_seconds` to
   *   park a pending action for explicit resumption with current intent.
   * @param {Function} fn - the real work to run once guard/approval clears.
   * @returns {Promise<*>} fn()'s return value.
   * @throws {GuardBlockedError} when guard blocks the action.
   * @throws {ApprovalDeniedError} when an operator denies the pending approval.
   * @throws {ApprovalPendingError} when the action needs approval and
   *   `wait: false` was passed (fn() was not executed).
   * @throws {ExecutionClaimError} when the server does not confirm the exact
   *   one-shot execution claim (fn() was not executed).
   * @throws {OutcomeConfirmationError} when fn() succeeds but the completed
   *   outcome cannot be confirmed.
   */
  async runGoverned(act, params, fn) {
    const { wait, ...context } = params || {};
    const durable = context.approval_window_seconds !== undefined;
    if (durable && wait === true) {
      throw new TypeError('Durable approvals park the work. Use resumeGoverned to execute after approval.');
    }
    const scrubbedAct = durable ? scrubDurableAct(act, this.apiKey) : bindAct(act, this.apiKey);
    const guardContext = {
      ...context,
      act: scrubbedAct,
      client_capabilities: withExecutionClaimCapability(context.client_capabilities),
    };

    // Only use in-guard recording for fields that route preserves. Richer
    // action metadata needs createAction's validation, persistence and pricing.
    const recordFields = new Set([
      'action_type', 'declared_goal', 'risk_score', 'agent_name', 'systems_touched',
      'reversible', 'target', 'content', 'source_of_truth', 'intel', 'tool',
      'write_paths', 'trigger', 'swarm_id', 'idempotency_key',
      'approval_wait_seconds', 'approval_window_seconds', 'client_capabilities',
      'metadata', 'confidence', 'task_id',
    ]);
    const record = Object.keys(context).every((key) => recordFields.has(key));
    if (durable && !record) throw new TypeError('Durable approvals require guard-recordable fields.');
    const decision = await this.guard(guardContext, { record });
    if (decision.decision === 'block') throw new GuardBlockedError(decision);

    let action_id = decision.action_id;
    let requiresApproval = decision.decision === 'require_approval';
    if (decision.strict_execution_claim === true && (!record || decision.recorded !== true || !action_id)) {
      throw new Error('Strict execution requires a recorded guard action.');
    }
    if (durable) {
      if (decision.recorded !== true || !action_id) {
        throw new Error('DashClaw did not confirm the durable guard record.');
      }
      if (requiresApproval) {
        if (decision.approval_mode !== 'durable' || !decision.approval_expires_at) {
          throw new Error('DashClaw did not confirm the durable approval deadline.');
        }
        throw new ApprovalPendingError(action_id, decision.approval_expires_at);
      }
      if (decision.decision !== 'allow' && decision.decision !== 'warn') {
        throw new GuardBlockedError(decision);
      }
    }
    if (!record || decision.recorded !== true || !action_id) {
      // Server didn't record the action on the guard call — fall back to the
      // compatible two-call recording path. Governed execution still requires
      // the protocol-1 claim endpoint below.
      const created = await this.createAction(guardContext);
      action_id = created.action_id;
      requiresApproval ||= created.action?.status === 'pending_approval';
    }

    if (requiresApproval) {
      // `wait: false` must not become a silent approval bypass: the previous
      // behavior fell through and executed fn() with the approval still
      // pending — an ungoverned run of exactly the work a human was asked to
      // review. Fail loud instead; the caller polls and re-runs.
      if (wait === false) throw new ApprovalPendingError(action_id);
      await this.waitForApproval(action_id);
    }

    const claim = await this.claimExecution(action_id, scrubbedAct);
    const strict = decision.strict_execution_claim === true || claim?.strict_execution_claim === true;
    return this._runClaimed(action_id, strict && fn[STRICT_EXECUTE] ? fn[STRICT_EXECUTE] : fn);
  }

  /** Resume a durable request with the caller's current intent and exact act. */
  async resumeGoverned(actionId, act, context, fn) {
    const scrubbedAct = scrubDurableAct(act, this.apiKey);
    const { action } = await this.getAction(actionId);
    if (action?.action_id !== actionId || action.approval_mode !== 'durable') {
      throw new Error(`Action ${actionId} is not a confirmed durable approval request.`);
    }
    if (action.status === 'pending_approval' && action.approval_expires_at) {
      throw new ApprovalPendingError(actionId, action.approval_expires_at);
    }
    if (action.status !== 'running' || !action.approved_by) {
      const state = evaluateApprovalState(action);
      throw state.error ?? new Error(`Action ${actionId} is not executable (status: ${action.status}).`);
    }

    await this.claimExecution(actionId, scrubbedAct, {
      ...context,
      client_capabilities: withExecutionClaimCapability(context?.client_capabilities),
    });
    return this._runClaimed(actionId, fn);
  }

  async _runClaimed(action_id, fn) {
    let result;
    try {
      result = await fn();
    } catch (err) {
      try {
        await this.reportActionOutcome(action_id, { status: 'failed', error_message: err?.message || String(err) });
      } catch (reportError) {
        if (err && (typeof err === 'object' || typeof err === 'function')) {
          err.outcomeReportError = reportError;
          err.actionId ??= action_id;
        }
      }
      throw err;
    }

    try {
      await this.reportActionOutcome(action_id, { status: 'completed' });
    } catch (err) {
      throw new OutcomeConfirmationError(action_id, err);
    }
    return result;
  }

  /**
   * Claim one execution attempt before running governed work. A lost or
   * mismatched response never grants authority to execute and is not retried.
   */
  async claimExecution(actionId, act, guardContext) {
    const attemptId = randomUUID();
    let response;
    try {
      response = await this._patch(`/api/actions/${actionId}`, {
        claim_execution: true,
        attempt_id: attemptId,
        agent_id: this.agentId,
        act: bindAct(act, this.apiKey),
        ...(guardContext !== undefined && { guard_context: guardContext }),
      });
    } catch (cause) {
      const upgrade = cause?.status === 404
        ? ' The server does not support required execution claims; upgrade DashClaw before running this callback.'
        : '';
      throw new ExecutionClaimError(
        actionId,
        attemptId,
        `Execution claim for action ${actionId} was not confirmed.${upgrade} Reconcile the action before retrying.`,
        cause,
      );
    }

    if (
      response?.claimed !== true
      || response.action_id !== actionId
      || response.attempt_id !== attemptId
      || (guardContext !== undefined && response.approval_mode !== 'durable')
    ) {
      throw new ExecutionClaimError(
        actionId,
        attemptId,
        `Execution claim for action ${actionId} returned an invalid confirmation. Reconcile the action before retrying.`,
      );
    }
    return response;
  }

  /**
   * runGoverned() wrapped around a real fetch(). Derives
   * `act: {kind:'http', request:{method,url,body_excerpt}}` from the request
   * so the server evidence-classifies it instead of trusting a declared
   * action_type.
   * @param {string} url
   * @param {Object} [init] - fetch() options (method, headers, body, ...)
   * @param {Object} [params] - same as runGoverned's params (action_type,
   *   declared_goal, wait, ...); defaults action_type to 'api' (the type the server derives for http acts, so guardedFetch calls grade as evidence).
   * @returns {Promise<Response>}
   */
  async guardedFetch(url, init = {}, params = {}) {
    if (params?.approval_window_seconds !== undefined) {
      throw new TypeError('Use runGoverned with complete act evidence for durable approvals.');
    }
    const method = (init.method || 'GET').toUpperCase();
    const requestUrl = String(url);
    const body = init.body;
    const bodyExcerpt = typeof body === 'string' ? body.slice(0, 4096) : undefined;
    const strictInit = { method, body, signal: init.signal, redirect: 'error', credentials: 'omit' };
    const strictOptions = new Set(['method', 'body', 'signal', 'redirect', 'credentials', 'headers']);
    const hasUnreviewedOptions = (init.credentials !== undefined && init.credentials !== 'omit')
      || Object.entries(init).some(([key, value]) => value !== undefined && !strictOptions.has(key));
    let hasHeaders;
    try {
      hasHeaders = !new Headers(init.headers).keys().next().done;
    } catch {
      hasHeaders = true;
    }
    const act = {
      kind: 'http',
      request: {
        method,
        url: requestUrl.slice(0, 2048),
        ...(bodyExcerpt !== undefined ? { body_excerpt: bodyExcerpt } : {}),
      },
    };
    const execute = () => fetch(url, init);
    execute[STRICT_EXECUTE] = () => {
      if (hasHeaders || hasUnreviewedOptions) {
        throw new TypeError('Strict guardedFetch requires a request without custom headers or unreviewed fetch options.');
      }
      if (requestUrl !== act.request.url || (body != null && body !== act.request.body_excerpt)) {
        throw new TypeError('Strict HTTP execution requires the full URL and a complete string body when present.');
      }
      if (body != null && scrubActText(body) !== body) {
        throw new TypeError('Strict HTTP execution requires request-body evidence without redacted fields.');
      }
      return fetch(requestUrl, strictInit);
    };
    return this.runGoverned(act, {
      action_type: 'api',
      declared_goal: `HTTP ${method} ${scrubActText(requestUrl)}`,
      ...params,
    }, execute);
  }

  /**
   * PATCH /api/actions/:id — "X finished with result Y."
   */
  async updateOutcome(actionId, outcome) {
    return this._patch(`/api/actions/${actionId}`, {
      ...scrubOutcome(outcome),
      timestamp_end: outcome.timestamp_end || new Date().toISOString()
    });
  }

  /**
   * GET /api/actions/:id — Fetch a single action by ID.
   */
  async getAction(actionId) {
    return this._get(`/api/actions/${actionId}`);
  }

  /**
   * GET /api/actions?status=pending_approval — List actions awaiting approval.
   */
  async getPendingApprovals(limit = 20, offset = 0) {
    return this._get('/api/actions', {
      status: 'pending_approval',
      limit,
      offset,
    });
  }

  /**
   * POST /api/actions/:id/approve — Approve or deny an action.
   * @param {string} actionId
   * @param {'allow'|'deny'} decision
   * @param {string} [reasoning]
   */
  async approveAction(actionId, decision, reasoning) {
    const body = { decision };
    if (reasoning) body.reasoning = reasoning;
    return this._post(`/api/actions/${actionId}/approve`, body);
  }

  // ---------------------------------------------------------------------------
  // Containment Verdicts (RFC 2026-07-06) — operator verdict on a contained
  // action awaiting promotion. This SDK never adds the `allow_contained`
  // capability itself, so a bare guard() call from this client cannot receive
  // that decision (the server negotiates it down to `require_approval`) —
  // resolveContainment/listContained only manage rows that already reached
  // `awaiting_promotion` some other way (e.g. a capability-aware caller, or
  // the dashboard).
  // ---------------------------------------------------------------------------

  /**
   * POST /api/actions/:id/containment — Operator verdict on a contained
   * action awaiting promotion (admin credential required).
   * @param {string} actionId
   * @param {'promote'|'discard'} verdict
   * @returns {Promise<{action: object, promotion_action_id?: string, reissued?: boolean}>}
   *   promotion_action_id is present only when verdict is 'promote'; `action`
   *   is the full action row on every path. reissued=true marks a re-promote
   *   of an already-promoted action (grant re-stamp or fresh mint after the
   *   prior grant was consumed/expired).
   * @throws {TypeError} if verdict is not 'promote' or 'discard' — checked
   *   before any HTTP request is made.
   */
  async resolveContainment(actionId, verdict) {
    if (!CONTAINMENT_VERDICTS.has(verdict)) {
      throw new TypeError(`resolveContainment: verdict must be 'promote' or 'discard', got ${JSON.stringify(verdict)}`);
    }
    return this._post(`/api/actions/${actionId}/containment`, { verdict });
  }

  /**
   * GET /api/actions?containment_status=... — List actions by containment
   * status. Rows are enriched with batched evidence state:
   * `containment_has_evidence` (a patch artifact exists) and
   * `containment_evidence_ref` (the ref the newest captured diff describes).
   * @param {object} [opts] - { status = 'awaiting_promotion', limit? }
   */
  async listContained(opts = {}) {
    const { status = 'awaiting_promotion', limit } = opts;
    return this._get('/api/actions', {
      containment_status: status,
      ...(limit !== undefined ? { limit } : {}),
    });
  }

  /**
   * POST /api/assumptions — "I believe Z is true while doing X."
   */
  async recordAssumption(assumption) {
    return this._post('/api/assumptions', assumption);
  }

  /**
   * @private Connect to SSE stream and yield parsed events.
   */
  async *_connectSSE(controller) {
    const res = await fetch(`${this.baseUrl}/api/stream`, {
      headers: this._authHeaders(),
      signal: controller.signal,
    });

    if (res.status === 403) {
      throw new GuardBlockedError(await readBlockedStreamDecision(res));
    }
    if (!res.ok || !res.body) return;

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const state = { buffer: '', event: null, data: '', id: null };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      yield* drainSSEBuffer(state, decoder.decode(value, { stream: true }));
    }
  }

  /**
   * @private SSE fast path for waitForApproval. Resolves with the confirmed
   * GET response on approval, null when the stream ends unresolved, and
   * throws on denial or timeout.
   */
  async _waitForApprovalViaSSE(actionId, timeout, startTime, sharedController) {
    const controller = sharedController || new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeout);
    const wait = { actionId, timeout, startTime, controller, timeoutId };

    try {
      return await this._scanApprovalStream(wait);
    } finally {
      clearTimeout(timeoutId);
      if (!controller.signal.aborted) controller.abort();
    }
  }

  /** @private Consume SSE frames until the awaited action resolves or times out. */
  async _scanApprovalStream(wait) {
    for await (const frame of this._connectSSE(wait.controller)) {
      const check = evaluateApprovalFrame(frame, wait.actionId);
      if (check.resolved) {
        settleSSEWait(wait);
        if (check.error) throw check.error;
        return this._request(`/api/actions/${wait.actionId}`, 'GET');
      }

      if (Date.now() - wait.startTime >= wait.timeout) {
        settleSSEWait(wait);
        throw approvalTimeoutError(wait.actionId);
      }
    }
    return null;
  }

  /** @private One-time console banner shown while polling for an approval. */
  _printApprovalBanner(actionId, action) {
    try {
      const actionType = action.action_type || 'unknown';
      const riskScore = action.risk_score != null ? String(action.risk_score) : '-';
      const goal = action.declared_goal || '-';
      const agent = action.agent_id || this.agentId;
      const replayUrl = `${this.baseUrl}/replay/${actionId}`;

      const lines = [
        '╔══ DashClaw Approval Required ═════════════════════════╗',
        `  Action ID:   ${actionId}`,
        `  Agent:       ${agent}`,
        `  Action:      ${actionType}`,
        '  Policy:      require_approval',
        `  Risk Score:  ${riskScore}`,
        `  Goal:        ${goal}`,
        '',
        `  Replay:      ${replayUrl}`,
        '',
        '  Waiting for approval... (Ctrl+C to abort)',
        '╚════════════════════════════════════════════════════╝',
      ];
      process.stdout.write('\n' + lines.join('\n') + '\n\n');
    } catch (_) { /* rendering failure must not prevent wait */ }
  }

  /** @private Polling fallback for waitForApproval. */
  async _pollForApproval(actionId, timeout, interval, startTime, { initialDelay = false, signal } = {}) {
    let wasPending = false;
    let printedBanner = false;

    if (initialDelay && !await waitForDelay(interval, signal)) return null;

    while (Date.now() - startTime < timeout) {
      if (signal?.aborted) return null;
      // Return the full GET response (action + open_loops + assumptions +
      // message_summary) so the polling fallback resolves to the same shape as
      // the SSE fast-path above and the Python SDK. Returning only { action }
      // dropped the related collections whenever SSE was unavailable.
      const result = await this._request(`/api/actions/${actionId}`, 'GET');

      if (!printedBanner) {
        printedBanner = true;
        this._printApprovalBanner(actionId, result.action);
      }

      if (result.action.status === 'pending_approval') wasPending = true;

      const state = resolvePollState(result, wasPending, actionId);
      if (state.error) throw state.error;
      if (state.done) return state.result;

      if (!await waitForDelay(interval, signal)) return null;
    }
    if (signal?.aborted) return null;
    throw approvalTimeoutError(actionId);
  }

  /**
   * Wait for human approval using SSE plus concurrent authoritative polling.
   */
  async waitForApproval(actionId, { timeout = 300000, interval = 5000 } = {}) {
    const startTime = Date.now();
    const controller = new AbortController();

    try {
      const sse = this._waitForApprovalViaSSE(actionId, timeout, startTime, controller)
        .then((value) => value
          ? { kind: 'resolved', value }
          : { kind: 'fallback' })
        .catch((err) => {
          if (isApprovalWaitFatal(err)) throw err;
          return { kind: 'fallback' };
        });
      const reconciliation = this._pollForApproval(
        actionId,
        timeout,
        interval,
        startTime,
        { initialDelay: true, signal: controller.signal },
      ).then((value) => value
        ? { kind: 'resolved', value }
        : new Promise(() => {}));

      const winner = await Promise.race([sse, reconciliation]);
      if (winner.kind === 'resolved') return winner.value;
    } finally {
      controller.abort();
    }

    return this._pollForApproval(actionId, timeout, interval, startTime);
  }

  /**
   * GET /api/signals
   */
  async getSignals() {
    return this._get('/api/signals');
  }

  /**
   * Create a scoped action context that auto-tags assumptions and outcome
   * updates with the given action_id.
   * @param {string} actionId - The action_id to attach to all operations
   * @returns {{ recordAssumption, updateOutcome }}
   */
  actionContext(actionId) {
    return {
      recordAssumption: (assumption) => {
        return this.recordAssumption({ ...assumption, action_id: actionId });
      },
      updateOutcome: (outcome) => {
        return this.updateOutcome(actionId, outcome);
      },
    };
  }

  /**
   * POST /api/pairings — Enroll this agent's identity: submit a PEM public key
   * for admin approval. Approval (POST /api/pairings/{id}/approve) creates the
   * agent_identities row that makes recorded actions signature-verifiable.
   * (Ported from dashclaw/legacy for parity; the private key stays with the
   * caller and is never sent.)
   * @param {string} publicKeyPem
   * @param {Object} [options]
   * @param {string} [options.algorithm='RSASSA-PKCS1-v1_5']
   * @param {string} [options.agentName]
   * @returns {Promise<{pairing: Object}>}
   */
  async createPairing(publicKeyPem, { algorithm = 'RSASSA-PKCS1-v1_5', agentName } = {}) {
    if (!publicKeyPem) throw new Error('publicKeyPem is required');
    return this._post('/api/pairings', {
      agent_id: this.agentId,
      agent_name: agentName || this.agentName,
      public_key: publicKeyPem,
      algorithm,
    });
  }

  /**
   * Poll GET /api/pairings/{id} until the pairing is approved (resolves) or
   * expired/timed out (throws). Parity with Python wait_for_pairing.
   * @param {string} pairingId
   * @param {Object} [options]
   * @param {number} [options.timeout=300000]
   * @param {number} [options.interval=2000]
   * @returns {Promise<Object>} the approved pairing
   */
  async waitForPairing(pairingId, { timeout = 300000, interval = 2000 } = {}) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const res = await this._get(`/api/pairings/${encodeURIComponent(pairingId)}`);
      const pairing = res.pairing;
      if (!pairing) throw new Error('Pairing response missing pairing');
      if (pairing.status === 'approved') return pairing;
      if (pairing.status === 'expired') throw new Error('Pairing expired');
      await new Promise((r) => setTimeout(r, interval));
    }
    throw new Error('Timed out waiting for pairing approval');
  }

  // ---------------------------------------------------------------------------
  // Security Scanning
  // ---------------------------------------------------------------------------

  /**
   * POST /api/security/prompt-injection — Scan text for prompt injection attacks.
   */
  async scanPromptInjection(text, { source } = {}) {
    return this._post('/api/security/prompt-injection', {
      text,
      source,
      agent_id: this.agentId,
    });
  }

  // ---------------------------------------------------------------------------
  // Session Lifecycle
  // ---------------------------------------------------------------------------

  /**
   * POST /api/sessions — Create a new agent session.
   * @param {string} agentId - Agent identifier (defaults to this.agentId)
   * @param {string} workspace - Workspace path or identifier
   * @param {string|null} [branch=null] - Optional git branch
   */
  async createSession(agentId, workspace, branch = null) {
    return this._post('/api/sessions', {
      agent_id: agentId || this.agentId,
      workspace,
      branch,
    });
  }

  /**
   * GET /api/sessions/:id — Fetch a single session by ID.
   */
  async getSession(sessionId) {
    return this._get(`/api/sessions/${sessionId}`);
  }

  /**
   * PATCH /api/sessions/:id — Update session state.
   * @param {string} sessionId
   * @param {Object} updates - Fields to update (status, green_level, branch_freshness, commits_behind, blocked_reason)
   */
  async updateSession(sessionId, updates) {
    return this._patch(`/api/sessions/${sessionId}`, updates);
  }

  /**
   * GET /api/sessions — List sessions with optional filters.
   * @param {Object} [filters={}] - Query filters (agent_id, status, limit)
   */
  async listSessions(filters = {}) {
    return this._get('/api/sessions', filters);
  }

  /**
   * GET /api/sessions/:id/events — Fetch events for a session.
   */
  async getSessionEvents(sessionId) {
    return this._get(`/api/sessions/${sessionId}/events`);
  }

  // ---------------------------------------------------------------------------
  // Execution Studio — Execution Graph
  // ---------------------------------------------------------------------------

  /**
   * GET /api/actions/:id/graph — Read-only execution graph (nodes + edges).
   */
  async getActionGraph(actionId) {
    return this._get(`/api/actions/${actionId}/graph`);
  }

  // ---------------------------------------------------------------------------
  // Durable execution finality — terminal outcome reporting
  // See docs/architecture/durable-execution-finality.md
  // ---------------------------------------------------------------------------

  /**
   * POST /api/actions/:id/outcome — Record the terminal outcome of an action.
   *
   * @param {string} actionId
   * @param {Object} payload
   * @param {'completed'|'partial'|'failed'} payload.status
   * @param {string} [payload.summary]
   * @param {string} [payload.error_message] — required when status=failed
   * @param {Object} [payload.progress] — required when status=partial
   * @returns {Promise<{ outcome: object, security: object }>}
   * @throws on 409 when the outcome is already terminal — inspect the response
   *   body for `current_status` before deciding what to do next.
   */
  async reportActionOutcome(actionId, payload) {
    return this._post(`/api/actions/${actionId}/outcome`, scrubOutcome(payload));
  }

  /**
   * GET /api/actions/:id/outcome — Read the current outcome state of an action.
   *
   * Returns `{ action_id, status, outcome_at, summary, error_message, progress, elapsed_ms }`.
   * Status is one of: pending, completed, partial, failed, lost_confirmation.
   * Use this for reconciliation before considering a retry. A non-completed
   * state is not proof that an external effect did not occur.
   */
  async getActionOutcome(actionId) {
    return this._get(`/api/actions/${actionId}/outcome`);
  }

  /**
   * Convenience: report a successful terminal outcome.
   */
  async reportActionSuccess(actionId, summary) {
    return this.reportActionOutcome(actionId, { status: 'completed', summary });
  }

  /**
   * Convenience: report a failed terminal outcome. `error_message` is required.
   */
  async reportActionFailure(actionId, errorMessage, summary) {
    return this.reportActionOutcome(actionId, {
      status: 'failed',
      error_message: errorMessage,
      summary,
    });
  }

  /**
   * Convenience: report a partial outcome with progress state. Progress is
   * required (an object describing where the agent stopped).
   */
  async reportActionPartial(actionId, progress, summary) {
    return this.reportActionOutcome(actionId, {
      status: 'partial',
      progress,
      summary,
    });
  }

  /**
   * Derive a stable idempotency key from the *intent* of an action so a
   * retried `createAction` call returns the original row instead of creating
   * a duplicate. Pass the same `parts` for the same logical action; vary at
   * least one part for distinct actions.
   *
   * The hash function uses SHA-256 hex via Node's built-in crypto. In
   * browser-only environments lacking `require`, callers should compute the
   * key themselves and pass it directly to `createAction({ idempotency_key }).`
   *
   * @param {Object} parts — at minimum agent_id + action_type + a request
   *   discriminator that uniquely identifies this attempt. Reusing the key
   *   for a logically distinct action is the agent's bug, not DashClaw's.
   * @returns {string} SHA-256 hex digest
   */
  deriveIdempotencyKey(parts) {
    if (!parts || typeof parts !== 'object') {
      throw new TypeError('deriveIdempotencyKey: parts must be an object');
    }
    const ordered = Object.keys(parts)
      .sort()
      .map((k) => `${k}=${parts[k] ?? ''}`)
      .join('|');
    return createHash('sha256').update(ordered).digest('hex');
  }

  // ---------------------------------------------------------------------------
  // Policies — dry-run a proposed policy against historical actions before
  // committing it (no persistence; pairs with guard() for live enforcement).
  // ---------------------------------------------------------------------------

  /**
   * POST /api/policies/simulate — Simulate a single proposed policy against
   * recent historical actions. Side-effect-free.
   * @param {Object} args - { policy_type (required), rules (Object, required), days? }
   * @returns {Promise<{ summary: { total, matches, block, warn, require_approval, allow, allow_contained? }, matches: Array, sample_size, window_days }>}
   *
   * `summary.allow_contained` appears when `rules.contain_above` is set on a
   * `risk_threshold` policy and a historical action's risk score falls in the
   * containment band: the evaluator that powers this simulation calls the
   * containment eligibility check directly and is NOT capability-negotiated
   * (that negotiation lives only in the live guard pipeline's
   * `finalizeContainment`, which this simulate path bypasses) — so the count
   * reflects the band verdict regardless of whether any real caller advertises
   * `client_capabilities: ['allow_contained']`.
   */
  async simulatePolicy({ policy_type, rules, days } = {}) {
    return this._post('/api/policies/simulate', {
      policy_type,
      rules,
      ...(days !== undefined ? { days } : {}),
    });
  }

  /**
   * POST /api/policies — Create a delegation_constraint policy: cap what a
   * composed subagent (parent:child identity) may do. Thin wrapper over the
   * policy-create endpoint so attenuation has a first-class verb.
   * @param {object} rules - { parent?, child_types?, max_risk_score?, allowed_action_types?, blocked_action_types?, blocked_path_globs?, max_depth?, escalate_action?, require_verified_parent? }
   * @param {object} [opts] - { name?, agent_ids? }
   */
  async createDelegationConstraint(rules, opts = {}) {
    return this._post('/api/policies', {
      name: opts.name || 'Delegation constraint',
      policy_type: 'delegation_constraint',
      rules,
      active: true,
      ...(opts.agent_ids ? { agent_ids: opts.agent_ids } : {}),
    });
  }

  // ---------------------------------------------------------------------------
  // Team Tasks — multi-agent /team run tracking (fleets-and-teams amendment)
  // ---------------------------------------------------------------------------

  /**
   * POST /api/team-tasks — Create a Team Task (one per multi-agent /team run).
   * @param {object} task - { id, instruction, origin, lead_agent, status?, stop_condition?, max_exchanges? }
   */
  async createTeamTask(task) {
    return this._post('/api/team-tasks', task);
  }

  /**
   * POST /api/team-tasks/:taskId/events — Append one timeline event.
   * @param {string} taskId - Team task id
   * @param {object} event - { from_agent, to_agent, type, summary, ts?, body?, action_id? }
   */
  async appendTeamTaskEvent(taskId, event) {
    return this._post(`/api/team-tasks/${encodeURIComponent(taskId)}/events`, event);
  }

  /**
   * PATCH /api/team-tasks/:taskId — Update status or stored session ids.
   * @param {string} taskId - Team task id
   * @param {object} patch - { status?, claude_session_id?, openclaw_session_key? }
   */
  async updateTeamTask(taskId, patch) {
    return this._patch(`/api/team-tasks/${encodeURIComponent(taskId)}`, patch);
  }

  /**
   * POST /api/plans — Submit a preflight plan for operator review. Each step
   * is dry-run through the guard pipeline server-side; approved steps become
   * single-use grants consumed automatically when the matching action runs.
   * @param {object} plan - { declared_goal, ttl_minutes?, steps: [{ action_type, step_goal, act? }] }
   */
  async submitPlan(plan) {
    // Hash parity with runGoverned/guard: scrub each step's act the same way
    // before it leaves the client, so the server-side act_content_hash binds
    // to what an operator actually reviewed rather than a raw payload the
    // client could later resend unscrubbed under a mismatched hash.
    const steps = Array.isArray(plan?.steps)
      ? plan.steps.map((s) => (s.act ? { ...s, act: bindAct(s.act, this.apiKey) } : s))
      : plan?.steps;
    return this._post('/api/plans', { agent_id: this.agentId, ...plan, ...(steps ? { steps } : {}) });
  }

  /** GET /api/plans/:planId — Plan detail with per-step grant status. */
  async getPlan(planId) {
    return this._get(`/api/plans/${encodeURIComponent(planId)}`);
  }

  /**
   * POST /api/plans/:planId/attest — Prove a pinned plan is still usable
   * before acting on it. Resolves `{ ok: true, ... }` only when the plan is
   * approved, unexpired, unrevoked and still carries `planHash`; every other
   * outcome throws (403/404) so an unattended run fails closed.
   * @param {string} planId
   * @param {string} planHash - the `plan.plan_hash` the run was authorized under
   */
  async attestPlan(planId, planHash) {
    return this._post(`/api/plans/${encodeURIComponent(planId)}/attest`, { plan_hash: planHash });
  }

  /**
   * GET /api/plans — List plans.
   * @param {object} [opts] - { status?, agent_id?, limit? }
   */
  async listPlans(opts = {}) {
    return this._get('/api/plans', opts);
  }

  /**
   * POST /api/plans/:planId — Operator verdict (admin credential required).
   * @param {string} planId
   * @param {'approve'|'deny'|'revoke'} verdict
   * @param {object} [opts] - { step_overrides? }
   */
  async resolvePlan(planId, verdict, opts = {}) {
    return this._post(`/api/plans/${encodeURIComponent(planId)}`, { verdict, ...opts });
  }

  /**
   * Poll GET /api/plans/:planId until the plan reaches a terminal review
   * state or the timeout elapses. Resolves with the final plan+steps — the
   * caller inspects plan.status. Same polling shape as waitForApproval.
   * V5: 'previewing' (the plan is still dry-running its steps) is NOT
   * terminal, same as 'pending' — polling on `status !== 'pending'` would
   * have returned immediately on a 'previewing' plan without ever seeing an
   * operator's actual verdict.
   * @param {string} planId
   * @param {object} [opts] - { timeout = 300000, interval = 5000 }
   */
  async waitForPlanReview(planId, { timeout = 300000, interval = 5000 } = {}) {
    const startTime = Date.now();
    for (;;) {
      const result = await this.getPlan(planId);
      if (result?.plan?.status && PLAN_REVIEW_TERMINAL_STATUSES.has(result.plan.status)) return result;
      if (Date.now() - startTime >= timeout) {
        throw new Error(`Plan ${planId} was not reviewed within ${timeout}ms`);
      }
      await new Promise((resolve) => setTimeout(resolve, interval));
    }
  }

}

export {
  DashClaw,
  ApprovalDeniedError,
  GuardBlockedError,
  ApprovalPendingError,
  ExecutionClaimError,
  OutcomeConfirmationError,
  scrubAct,
};
