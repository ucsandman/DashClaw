/**
 * The copy of a tool call that the DashClaw server reads: secrets masked, and
 * cut to the server's limits (validateToolCallField in app/lib/validate.js).
 * A rejected request blocks the call, so the copy always fits.
 *
 * Same rules as wire_call() in hooks/dashclaw_agent_intel/effect_report.py.
 */

import { createHmac } from 'node:crypto';

export interface ToolCallCopy {
  tool: string;
  input: Record<string, unknown>;
  cwd?: string;
  home?: string;
  branch?: string;
}

// The server judges the masked copy, so a mask must never swallow a command:
// `token=1;rm -rf ~`, `token= rm -rf ~` and PowerShell's `$token = Remove-Item ~`
// all run what follows. Shared vectors for every client:
// __tests__/fixtures/act-masking-vectors.json. The plugin has its own copy
// because the `dashclaw` release it installs may carry an older mask.
const NAMED_SECRET = /(\$[A-Za-z0-9_:{.[\]]*)?(password|token|secret)(?:=|[ \t]+=[ \t]*)[^\s&"';|<>()`$]+/gi;

export function maskSecrets(text: string): string {
  return text
    .replace(/oc_live_[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{10,}/g, '[REDACTED]')
    .replace(/ghp_[A-Za-z0-9]{20,}/g, '[REDACTED]')
    .replace(/Bearer[ \t]+[A-Za-z0-9._-]{16,}/gi, 'Bearer [REDACTED]')
    .replace(NAMED_SECRET, (match, variable: string | undefined, key: string) =>
      (variable ? match : `${key}=[REDACTED]`));
}

// Same names as redactToolCall() on the server, which hides these before storing.
const SECRET_NAME = /(?:^|[_.-])(?:pass(?:word|wd|phrase)?|secret|token|(?:api|access|private|secret|signing|encryption)[_.-]?key|credentials?|authorization|cookie)s?$/i;

const MAX_CHARS = 60_000; // the server takes 64 KB; the rest is margin
const MAX_DEPTH = 60;
const MAX_TOOL_NAME = 256;
const MAX_PATH = 4096;
const MAX_BRANCH = 255;

// Long file text goes first: what is written matters less to a verdict than
// where it is written, and than the command of a shell call.
const CONTENT_KEYS = new Set([
  'content', 'contents', 'new_string', 'old_string', 'newtext', 'oldtext',
  'new_text', 'old_text', 'file_text', 'text', 'body', 'data', 'message',
]);
const CLIP_STEPS: ReadonlyArray<readonly [contentOnly: boolean, cap: number]> = [
  [true, 16_000], [true, 4000], [true, 1000], [true, 200],
  [false, 40_000], [false, 16_000], [false, 4000], [false, 1000], [false, 200],
];

function masked(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return maskSecrets(value);
  if (!value || typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return '[nested too deep to send]';
  if (Array.isArray(value)) return value.map((item) => masked(item, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, masked(v, depth + 1)]));
}

/** The parameters with every secret masked, as plain JSON data. */
export function maskParams(params: Record<string, unknown> | undefined): Record<string, unknown> {
  let plain: unknown;
  try {
    plain = JSON.parse(JSON.stringify(params ?? {}));
  } catch {
    return { unreadable: '[unserializable params]' };
  }
  if (!plain || typeof plain !== 'object' || Array.isArray(plain)) return { value: masked(plain) };
  const copy = masked(plain) as Record<string, unknown>;
  // `exec` takes environment variables: there the name tells what the value is.
  if (copy.env && typeof copy.env === 'object') {
    copy.env = Object.fromEntries(Object.entries(copy.env)
      .map(([name, value]) => [name, SECRET_NAME.test(name) ? '[REDACTED]' : value]));
  }
  return copy;
}

function clipped(value: unknown, contentOnly: boolean, cap: number, key = ''): unknown {
  if (typeof value === 'string') {
    if (value.length <= cap || (contentOnly && !CONTENT_KEYS.has(key))) return value;
    // Never end on half of a surrogate pair: Postgres rejects the text.
    return value.slice(0, cap).replace(/[\uD800-\uDBFF]$/, '');
  }
  if (Array.isArray(value)) return value.map((item) => clipped(item, contentOnly, cap, key));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [k, clipped(v, contentOnly, cap, k.toLowerCase())]),
  );
}

/**
 * Build the `tool_call` field from already masked parameters. `wasClipped`
 * tells the server that it did not see the whole call.
 */
export function buildToolCall(
  tool: string,
  params: Record<string, unknown>,
  where: { cwd?: string; home?: string; branch?: string } = {},
): { toolCall: ToolCallCopy; wasClipped: boolean } {
  const toolCall: ToolCallCopy = { tool: tool.trim().slice(0, MAX_TOOL_NAME) || 'unknown', input: params };
  if (where.cwd && where.cwd.length <= MAX_PATH) toolCall.cwd = where.cwd;
  if (where.home && where.home.length <= MAX_PATH) toolCall.home = where.home;
  if (where.branch && where.branch.length <= MAX_BRANCH) toolCall.branch = where.branch;

  let wasClipped = false;
  const tooLong = () => JSON.stringify(toolCall).length > MAX_CHARS;
  for (const [contentOnly, cap] of CLIP_STEPS) {
    if (!tooLong()) return { toolCall, wasClipped };
    toolCall.input = clipped(toolCall.input, contentOnly, cap) as Record<string, unknown>;
    wasClipped = true;
  }
  if (tooLong()) { // thousands of small fields
    toolCall.input = { clipped: JSON.stringify(toolCall.input).slice(0, MAX_CHARS / 4) };
  }
  return { toolCall, wasClipped };
}

// Free text beside a shell command. An agent words it anew when it repeats the
// same command, and it changes nothing about what runs.
const SHELL_LABELS = ['description', 'justification'];

function withSortedKeys(_key: string, value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/**
 * HMAC-SHA256 of the unmasked call, keyed with the API key.
 *
 * The server sees secrets masked, so two different calls can look the same to
 * it. This value lets it release an approval only for the call that was
 * approved. It is sent as the top-level `call_fingerprint` and must never be
 * put into stored fields or logged. Undefined when it cannot be computed.
 */
export function callFingerprint(
  tool: string,
  params: Record<string, unknown> | undefined,
  apiKey: string,
): string | undefined {
  if (!apiKey) return undefined;
  const input = { ...params };
  if (input.command || input.cmd) SHELL_LABELS.forEach((label) => delete input[label]);
  try {
    return createHmac('sha256', apiKey).update(JSON.stringify([tool, input], withSortedKeys)).digest('hex');
  } catch {
    return undefined;
  }
}
