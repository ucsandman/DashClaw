// Branch-aware git push predicate. Used by (a) require_approval /
// block_action_type rules carrying `rules.git_push` and (b) risk_threshold
// rules carrying `rules.except_git_push`. Pure; no I/O. Funded 2026-08-20 so
// that a force-push over a protected branch is a HOLD with an approval card
// instead of a dead run.
//
// Two strengths on purpose:
//   liberal (default) — "this command contains a force push". Used to RAISE a
//     decision (the hold line). Over-matching only ever adds a gate.
//   strict (`{ strict: true }`) — "this command IS a push and nothing else".
//     Used to EXCLUDE an action from the risk-100 block line. Over-matching
//     there DROPS a gate, so `rm -rf / && git push --force origin main` must
//     stay blocked.
//
// Tokenisation is delegated to the effect engine's shell parser rather than
// re-implemented: a second shell tokeniser is exactly the drift this repo does
// not need.
import { parsePosix, wordLiteral } from '../engine/posix';
import type { Command, Script, Word } from '../engine/types';

export interface GitPushPredicate { force?: boolean; branches?: string[] }
export interface ParsedGitPush {
  force: boolean;
  /** First refspec destination; null when the push names none. */
  branch: string | null;
  /** EVERY refspec destination — `git push origin a b` pushes both. */
  branches: string[];
  remote: string | null;
}

export const DEFAULT_PROTECTED_BRANCHES = ['main', 'master', 'trunk', 'production', 'release/*'] as const;

// Tokens that stand in front of the real command without changing what it is:
// shell wrappers, plus the hook's tool prefix ("Bash: git push ..."), which is
// how the command reaches the guard in declared_goal.
const WRAPPERS = new Set(['rtk', 'sudo', 'env', 'time', 'nohup', 'command', 'npx', 'exec']);
const isWrapper = (t: string) => WRAPPERS.has(t) || /^[A-Za-z]+:$/.test(t);

// --force / -f / --delete / -d, the attached-value lease form, and bundled
// short flags (-fq). A long flag can never reach the bundle branch: its second
// character is '-'.
const isForceFlag = (f: string) =>
  f === '--force' || f === '--delete' || f.startsWith('--force-with-lease')
  || (/^-[a-zA-Z]+$/.test(f) && (f.includes('f') || f.includes('d')));

interface CommandSource {
  declared_goal?: unknown;
  act?: unknown;
  tool_call?: unknown;
  /** Server-set: protected branches the effect engine saw overwritten (guard/types.ts). */
  evidence_force_pushes?: unknown;
}

const commandIn = (v: unknown): string => {
  const command = v && typeof v === 'object' ? (v as { command?: unknown }).command : undefined;
  return typeof command === 'string' && command.trim() ? command : '';
};

/**
 * Every command text the caller attached. The act and the tool call are two
 * statements about one action; when they differ, a gate has to look at both. A
 * tool call that is not a command counts as '' (it is not a push). The goal is
 * the fallback for callers that attach neither.
 */
export function commandTextsOf(context: CommandSource): string[] {
  const act = commandIn(context?.act);
  const call = context?.tool_call as { input?: unknown } | undefined;
  const texts = [
    ...(act ? [act] : []),
    ...(call && typeof call === 'object' ? [commandIn(call.input)] : []),
  ];
  if (texts.length > 0) return [...new Set(texts)];
  return [typeof context?.declared_goal === 'string' ? context.declared_goal : ''];
}

interface Stage {
  /** Words that are not flags, in order, command name first. */
  bare: string[];
  flags: string[];
  /** False when the stage does more than run its words: a redirect, a compound or a substitution. */
  plain: boolean;
}

/**
 * Every simple command of the text, in source order, including the ones inside
 * subshells, loops and substitutions. A comment never reaches the words.
 */
function stagesOf(src: string): Stage[] {
  const out: Stage[] = [];
  const walkWord = (w: Word): boolean => {
    let plain = true;
    for (const p of w.parts) {
      if (p.t !== 'cmd' && p.t !== 'proc') continue;
      plain = false;
      walk(p.script, false);
    }
    return plain;
  };
  const walkCommand = (c: Command, plainSoFar: boolean) => {
    if (c.k !== 'simple') {
      for (const body of c.bodies) walk(body, false);
      return;
    }
    const at = out.length;
    const stage: Stage = { bare: [], flags: [], plain: plainSoFar && c.redirects.length === 0 };
    for (const a of c.assigns) if (!walkWord(a.value)) stage.plain = false;
    for (const w of c.words) {
      if (!walkWord(w)) stage.plain = false;
      const token = wordLiteral(w);
      (token.startsWith('-') ? stage.flags : stage.bare).push(token);
    }
    // A stage with no words still counts when it does something (`> file`).
    if (stage.bare.length > 0 || !stage.plain) out.splice(at, 0, stage);
  };
  const walk = (script: Script, plain: boolean) => {
    for (const item of script.items) for (const c of item.pipeline.cmds) walkCommand(c, plain && script.ok);
  };
  walk(parsePosix(src), true);
  return out;
}

/** Operands following `git push` in this stage, or null when it is not a push. */
function pushOperands(stage: Stage): string[] | null {
  const at = stage.bare.findIndex((t, i) => t === 'push' && stage.bare.slice(0, i).includes('git'));
  return at < 0 ? null : stage.bare.slice(at + 1);
}

export function parseGitPush(text: unknown): ParsedGitPush | null {
  if (typeof text !== 'string') return null;
  for (const stage of stagesOf(text)) {
    const operands = pushOperands(stage);
    if (!operands) continue;
    let force = stage.flags.some(isForceFlag);
    const branches: string[] = [];
    for (const operand of operands.slice(1)) {
      let spec = operand;
      if (spec.startsWith('+')) { force = true; spec = spec.slice(1); }
      if (spec.startsWith(':')) { force = true; spec = spec.slice(1); }   // push :branch deletes it
      const colon = spec.indexOf(':');
      const dst = (colon >= 0 ? spec.slice(colon + 1) : spec).replace(/^refs\/heads\//, ''); // src:dst → dst
      if (dst) branches.push(dst);
    }
    return { force, branch: branches[0] ?? null, branches, remote: operands[0] ?? null };
  }
  return null;
}

/**
 * Whether the command is a push and NOTHING else: every stage is a `cd`, a
 * wrapper, or some `git <subcommand>`, none of them redirects or substitutes,
 * and at least one stage pushes.
 * This is the gate on the exclusion direction — see the header.
 */
export function isPureGitPush(text: unknown): boolean {
  if (typeof text !== 'string') return false;
  let sawPush = false;
  for (const stage of stagesOf(text)) {
    if (!stage.plain) return false;
    const tokens = stage.bare.filter((t) => !isWrapper(t));
    if (tokens.length === 0) continue;
    if (tokens[0] === 'cd') continue;
    if (tokens[0] !== 'git') return false;
    if (pushOperands(stage)) sawPush = true;
  }
  return sawPush;
}

export function branchMatches(branch: string | null, patterns: readonly string[]): boolean {
  if (branch == null) return true; // ponytail: unknown branch counts as protected — the conservative reading
  return patterns.some((p) => (p.endsWith('/*') ? branch.startsWith(p.slice(0, -1)) : branch === p));
}

/** A force push the engine found inside another shell or language, as a parsed push. */
export function foundForcePush(pred: GitPushPredicate, context: CommandSource): ParsedGitPush | null {
  const found = Array.isArray(context.evidence_force_pushes) ? context.evidence_force_pushes as Array<string | null> : [];
  const patterns = Array.isArray(pred.branches) && pred.branches.length > 0 ? pred.branches : null;
  const hit = found.find((branch) => !patterns || branchMatches(branch, patterns));
  return hit === undefined ? null : { force: true, branch: hit, branches: hit ? [hit] : [], remote: null };
}

/**
 * The predicate over everything the caller attached. Liberal use (raising a
 * hold) needs one match, and also counts the pushes the effect engine found where
 * this parser cannot look (`bash -c "..."`, Python). Strict use (carving an
 * action out) needs every text to match and never relies on the engine.
 */
export function gitPushContextMatches(pred: GitPushPredicate, context: CommandSource, opts?: { strict?: boolean }): boolean {
  const texts = commandTextsOf(context);
  return opts?.strict
    ? texts.every((t) => gitPushPredicateMatches(pred, t, opts))
    : texts.some((t) => gitPushPredicateMatches(pred, t)) || foundForcePush(pred, context) !== null;
}

export function gitPushPredicateMatches(
  pred: GitPushPredicate,
  text: unknown,
  opts?: { strict?: boolean },
): boolean {
  const parsed = parseGitPush(text);
  if (!parsed) return false;
  if (opts?.strict && !isPureGitPush(text)) return false;
  if (pred.force === true && !parsed.force) return false;
  const patterns = pred.branches;
  if (Array.isArray(patterns) && patterns.length > 0) {
    // A push with no refspec pushes the CURRENT branch, whatever it is: one
    // null candidate, which branchMatches reads as protected.
    const candidates: Array<string | null> = parsed.branches.length > 0 ? parsed.branches : [null];
    if (!candidates.some((b) => branchMatches(b, patterns))) return false;
  }
  return true;
}
