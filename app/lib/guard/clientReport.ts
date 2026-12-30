/**
 * What the agent's own computer read, as evidence the server can only add to.
 *
 * The hook runs the effect engine on the call before it masks secrets and cuts
 * long text. The server reads the masked copy, so it can miss harm the hook saw:
 * `token=~; rm -rf $token` arrives as `token=[REDACTED]; rm -rf $token`, and the
 * end of a long script never arrives. The hook sends its reading in
 * `intel.engine`.
 *
 * That reading is caller supplied. It can raise the server's verdict and add
 * flags that hold a call. It can never lower a verdict, remove a flag, or make a
 * call look reversible or fully read. Its sentence is always marked as coming
 * from the agent's computer, because a hostile client can write anything in it.
 */

import { forcePushedBranches, writesSecretFile } from '../engine/catastrophe';
import type { Effect, Level, Report } from '../engine/types';

/** Flags a client may add. Each one can only hold a call or mark it as harmful. */
const RAISING_FLAGS = ['engine_hold', 'engine_warn', 'protected_target', 'spend', 'destructive'] as const;
/** The ones that hold a call even when the verdict next to them says otherwise. */
const HOLDING_FLAGS: readonly string[] = ['engine_hold', 'protected_target', 'spend'];

const RULE_RE = /^(?:H(?:10|[1-9])|G)\.[a-z][a-z0-9_]{0,60}$/;
/** The rules of effects that catastrophe.ts counts as a force push over a protected branch. */
const FORCE_PUSH_RE = /^(?:H4\.(?:force_push|push_mirror|delete_protected_branch)|G\.force_push_unknown$)/;

const MAX_ITEMS = 64;
const MAX_BRANCHES = 16;
const MAX_SENTENCE = 600;

const VERDICTS = ['allow', 'warn', 'hold'] as const;
const RISK = [0, 50, 95] as const;

export interface ClientReport {
  level: Level;
  rules: string[];
  flags: string[];
  /** Branches the call force pushes, '' for one it does not name. */
  forcePushes: string[];
  /** The call writes a secret file, from any tool. */
  secretWrite: boolean;
  /** One bounded plain sentence, '' when the client sent none that can be shown. */
  explain: string;
  irreversible: boolean;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

const strings = (v: unknown, max = MAX_ITEMS): string[] =>
  (Array.isArray(v) ? v.slice(0, max).filter((s): s is string => typeof s === 'string') : []);

/** Control characters, line breaks, and the invisible ones that reorder or hide text. */
// eslint-disable-next-line no-control-regex
const UNSEEN_RE = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]+/g;
/** The engine writes one sentence and never quotes a target that holds another. */
const SECOND_SENTENCE_RE = /[\p{L}\p{N})"'`\]][.!?]\s+\S/u;
/** Links and tags a chat surface would render. */
const MARKUP_RE = /\]\(|[<>]/;

/** The client's sentence as text that is safe to show, or ''. */
function plainSentence(value: unknown): string {
  if (typeof value !== 'string') return '';
  const s = value.replace(UNSEEN_RE, ' ').replace(/\s+/g, ' ').trim();
  if (!s || s.length > MAX_SENTENCE || SECOND_SENTENCE_RE.test(s) || MARKUP_RE.test(s)) return '';
  return s;
}

/** The hook's reading, validated and bounded. Null when there is none to use. */
export function readClientReport(intel: unknown): ClientReport | null {
  const sent = isRecord(intel) && isRecord(intel.engine) ? intel.engine : null;
  if (!sent) return null;
  const verdict = VERDICTS.indexOf(sent.verdict as (typeof VERDICTS)[number]);
  if (verdict < 0) return null;

  const rules = [...new Set(strings(sent.rules).filter((r) => RULE_RE.test(r)))];
  const claimed = strings(sent.flags);
  // Newer hooks name the catastrophe. Older ones leave it out, which means "not
  // said": the flags and rules carry it then.
  if (sent.catastrophe === 'protected_target') claimed.push('protected_target');
  if (sent.catastrophe === 'real_money') claimed.push('spend');
  const flags = RAISING_FLAGS.filter((f) => claimed.includes(f));
  const named = strings(sent.force_pushes, MAX_BRANCHES).filter((b) => b.length <= 255 && !/[\s\p{C}]/u.test(b));
  const pushes = sent.catastrophe === 'force_push_protected'
    || (sent.catastrophe === undefined && rules.some((r) => FORCE_PUSH_RE.test(r)));
  const forcePushes = [...new Set(named.length > 0 || !pushes ? named : [''])];

  const secretWrite = sent.catastrophe === 'secret_file_write';
  const holds = flags.some((f) => HOLDING_FLAGS.includes(f)) || secretWrite;
  return {
    level: holds ? 2 : (verdict as Level),
    rules,
    flags,
    forcePushes,
    secretWrite,
    explain: plainSentence(sent.explain),
    irreversible: sent.reversible === false,
  };
}

/**
 * The part of `intel` that POST /api/actions passes to its own evaluation. A
 * hook that got no recorded action from the guard call creates one there, and
 * without the reading a call the guard held would be filed as running, which
 * the waiting hook takes for an approval. The rest of `intel` stays a guard
 * route field.
 */
export function clientReading(intel: unknown): { intel?: Record<string, unknown> } {
  if (!isRecord(intel) || !isRecord(intel.engine)) return {};
  return {
    intel: { engine: intel.engine, ...(intel.tool_call_clipped === true ? { tool_call_clipped: true } : {}) },
  };
}

const effect = (kind: Effect['kind'], op: string, target: string, targetClass: string, level: Level, rule: string): Effect =>
  ({ kind, op, tool: 'client', target, targetClass, level, rule, say: '' });

/**
 * The client's finding as effects, so catastropheOf, the force push line and the
 * containment gate see it like any other. Only a branch name is taken as a
 * target: the client says what kind of thing is hit, and the server does not
 * make up which one.
 */
function effectsOf(client: ClientReport): Effect[] {
  const rule = (prefix: string) => client.rules.find((r) => r.startsWith(prefix)) ?? `${prefix}client`;
  const out: Effect[] = [];
  if (client.flags.includes('protected_target')) out.push(effect('destroy', 'client.destroy', '', 'root', 2, rule('H1.')));
  if (client.flags.includes('spend')) out.push(effect('spend', 'client.spend', '', '', 2, rule('H7.')));
  // A push that names no branch is gray to the engine, and the force push line counts it all the same.
  const push = client.rules.find((r) => FORCE_PUSH_RE.test(r)) ?? 'H4.client';
  for (const branch of client.forcePushes) {
    out.push(effect('destroy', 'git.push.force', branch, 'protected_branch', push.startsWith('G.') ? 1 : 2, push));
  }
  // The engine names two kinds of secret file, and the default pack holds either.
  if (client.secretWrite) out.push(effect('change', 'client.write', '', 'secret', 2, 'H6.secret_write'));
  if (out.length === 0) out.push(effect('exec', 'client.harm', '', '', client.level, client.rules.find((r) => r.startsWith('H')) ?? client.rules[0] ?? ''));
  return out;
}

/** What the engine tags by class (verdict.ts), for the classes the client named. */
function classFlags(client: ClientReport): string[] {
  const out: string[] = [];
  for (const rule of client.rules) {
    if (!rule.startsWith('H')) continue;
    const code = rule.slice(0, rule.indexOf('.'));
    out.push(code.toLowerCase());
    if (code === 'H4') out.push('vcs_dangerous');
    if (code === 'H5') out.push('secret_exposure');
  }
  return out;
}

const UNSAID = {
  1: "Was read as uncertain on the agent's computer.",
  2: "Was read as harmful on the agent's computer.",
} as const;

/** A report that says so when the client's reading decided it. */
export type MergedReport = Report & { readBy?: 'client' };

/**
 * The server's report with the client's findings added, raise only. Returned
 * unchanged when the client saw nothing worse than the server did.
 */
export function raiseWithClient(server: Report | null, client: ClientReport | null): MergedReport | null {
  if (!client || client.level === 0) return server;
  const known = server?.flags ?? [];
  const seenPushes = forcePushedBranches(server?.effects ?? []);
  const stricter = client.level > (server?.level ?? 0);
  const adds = client.flags.some((f) => (f === 'protected_target' || f === 'spend') && !known.includes(f))
    || (client.secretWrite && !(server?.effects ?? []).some(writesSecretFile))
    || client.forcePushes.some((b) => (b === '' ? seenPushes.length === 0 : !seenPushes.includes(b)));
  if (!stricter && !adds) return server;

  const level: Level = stricter || !server ? client.level : server.level;
  const flags = new Set([...known, ...client.flags, ...classFlags(client), level === 2 ? 'engine_hold' : 'engine_warn']);
  if (level === 2) flags.delete('engine_warn');
  const rules = [...new Set([...(server?.rules ?? []), ...client.rules])].sort();
  const adding = client.explain && client.explain !== server?.explain ? ` The agent's computer adds: ${client.explain}` : '';
  return {
    v: 1,
    verdict: VERDICTS[level],
    level,
    risk: Math.max(server?.risk ?? 0, flags.has('protected_target') ? 100 : RISK[level]),
    actionType: level === 2 ? 'security' : server?.actionType ?? 'other',
    rules: [...rules.filter((r) => r.startsWith('H')), ...rules.filter((r) => !r.startsWith('H'))],
    flags: [...flags].sort(),
    effects: [...(server?.effects ?? []), ...effectsOf(client)],
    // The server's sentence about a call it holds itself is never replaced: the
    // client's stands next to it, named as the client's.
    explain: stricter || !server ? client.explain || UNSAID[client.level] : server.explain + adding,
    understood: server?.understood ?? false,
    // The server has not seen what this rests on, so it vouches for none of it.
    confident: false,
    reversible: server?.reversible === false || client.irreversible ? false : null,
    readBy: 'client',
  };
}
