/**
 * Pure helpers that turn the generated verdict data into the sentences and
 * groupings the /stops pages show. Nothing here decides a verdict. Every
 * statement is derived from `run.verdicts`, which the generator writes from
 * real runs of the shipped hook and evaluator.
 *
 * Two answers exist per pack and they are never mixed:
 *   - as installed: the pack installed alone on an empty workspace, through
 *     the product's own install path. This is `verdict.decision`.
 *   - on the Short List: the same pack with every one of its lines on the
 *     Short List. This is `verdict.whenShortListed`, always labelled as such.
 *
 * A page may say "a fresh install holds this" only when the default pack's
 * own as installed verdict is a hold or a block.
 */

import type { Decision, StopEntry, StopMode, StopOutcome, StopPack, StopRun } from './types';

export const DECISION_LABEL: Record<Decision, string> = {
  allow: 'Allowed',
  warn: 'Allowed with a warning',
  allow_contained: 'Run in containment',
  require_approval: 'Held for approval',
  block: 'Blocked',
};

/** A stop is a decision that keeps the command from running on its own. */
export function isStop(decision: Decision): boolean {
  return decision === 'require_approval' || decision === 'block';
}

export function decisionLabel(decision: Decision): string {
  return DECISION_LABEL[decision] ?? decision;
}

/** One pack's two answers for one run. */
export interface PackRow {
  pack: StopPack;
  /** The pack as the product installs it. */
  installed: StopOutcome;
  /** The same pack with its lines on the Short List. Null where the question does not apply. */
  shortListed: StopOutcome | null;
}

export interface RunSummary {
  /** Every pack that produced a verdict, in pack order. */
  rows: PackRow[];
  /** The pack seeded on a fresh install. Null when the data has none. */
  defaultRow: PackRow | null;
  /** Packs that hold or block the run as installed, default pack first. */
  stoppers: PackRow[];
  /** Packs that let the run through as installed but hold or block it on the Short List. */
  shortListStoppers: PackRow[];
  /** Packs that stop it in neither case. */
  others: PackRow[];
  total: number;
}

/**
 * Joins a run's verdicts to pack metadata. A verdict whose pack id is not in
 * the pack list is dropped rather than shown under an invented name.
 */
export function summarizeRun(run: StopRun, packs: StopPack[]): RunSummary {
  const byId = new Map(packs.map((pack) => [pack.id, pack]));
  const rows: PackRow[] = [];
  for (const verdict of run.verdicts) {
    const pack = byId.get(verdict.pack);
    if (!pack) continue;
    rows.push({
      pack,
      installed: {
        decision: verdict.decision,
        riskScore: verdict.riskScore,
        matchedPolicies: verdict.matchedPolicies,
        reasons: verdict.reasons,
      },
      shortListed: verdict.whenShortListed ?? null,
    });
  }
  const stopsInstalled = (row: PackRow) => isStop(row.installed.decision);
  const stopsShortListed = (row: PackRow) => row.shortListed !== null && isStop(row.shortListed.decision);
  const stoppers = rows.filter(stopsInstalled).sort((a, b) => Number(b.pack.isDefault) - Number(a.pack.isDefault));
  return {
    rows,
    defaultRow: rows.find((row) => row.pack.isDefault) ?? null,
    stoppers,
    shortListStoppers: rows.filter((row) => !stopsInstalled(row) && stopsShortListed(row)),
    others: rows.filter((row) => !stopsInstalled(row) && !stopsShortListed(row)),
    total: rows.length,
  };
}

const STOP_MODES: readonly StopMode[] = ['default', 'installed', 'short-list', 'none'];

/** Where the first stop comes from, worked out from the verdict fields alone. */
export function deriveStopMode(entry: StopEntry): StopMode {
  if (isStop(entry.defaultDecision)) return 'default';
  if (entry.stoppedBy.length > 0) return 'installed';
  if ((entry.stoppedByWhenShortListed ?? []).length > 0) return 'short-list';
  return 'none';
}

/**
 * The module's `stopMode` when it carries one, otherwise the derived value.
 * 'default' is a claim about the default pack's own verdict, so it is never
 * taken on the module's word: it holds exactly when that verdict is a stop.
 */
export function resolveStopMode(entry: StopEntry): StopMode {
  const derived = deriveStopMode(entry);
  const declared = entry.stopMode;
  if (!declared || !STOP_MODES.includes(declared)) return derived;
  if ((declared === 'default') !== (derived === 'default')) return derived;
  return declared;
}

/** The pack a page names as the one that stops the headline run, with the verdict that proves it. */
export interface BestStop {
  pack: StopPack;
  verdict: StopOutcome;
  via: 'installed' | 'short-list';
  /** The rule to name, as the product stores it. Null when the data names none. */
  rule: string | null;
  /** What a person does on the Policies page to put that rule on the Short List. Empty when the data has none. */
  instructions: string[];
  /**
   * True when `verdict` is the generator's single rule run: that one rule,
   * alone, on the Short List. False when it is the whole pack's lines.
   */
  singleRule: boolean;
}

function declaredPackId(bestPack: StopEntry['bestPack']): string | null {
  if (!bestPack) return null;
  return typeof bestPack === 'string' ? bestPack : bestPack.id ?? null;
}

/**
 * The pack to name for an entry.
 *
 * As installed, the verdict is read from the run data for the module's
 * `bestPack`, or for the first pack that stops the command. On the Short
 * List, the module's own single rule run (`bestPack`, `bestRule`,
 * `bestVerdict`) is used when it is a stop. Older data has no such run. Then
 * the pack's verdict with all of its lines on the Short List is used, and the
 * page says that is what it is. A verdict that is not a stop is never used.
 */
export function resolveBestStop(entry: StopEntry, packs: StopPack[]): BestStop | null {
  const run = headlineRun(entry);
  const mode = resolveStopMode(entry);
  if (!run || mode === 'none') return null;
  const summary = summarizeRun(run, packs);
  const declared = declaredPackId(entry.bestPack);
  const declaredRule = entry.bestRule?.name ?? null;
  const pick = (candidates: PackRow[]) => candidates.find((row) => row.pack.id === declared) ?? candidates[0] ?? null;
  const ruleFor = (row: PackRow, outcome: StopOutcome) =>
    (row.pack.id === declared ? declaredRule : null) ?? outcome.matchedPolicies[0] ?? null;

  const asInstalled = (candidates: PackRow[]): BestStop | null => {
    const row = pick(candidates);
    if (!row) return null;
    return {
      pack: row.pack,
      verdict: row.installed,
      via: 'installed',
      rule: ruleFor(row, row.installed),
      instructions: [],
      singleRule: false,
    };
  };
  const onShortList = (): BestStop | null => {
    const declaredPack = packs.find((pack) => pack.id === declared) ?? null;
    const recipe = entry.bestVerdict ?? null;
    if (declaredPack && recipe && isStop(recipe.decision)) {
      return {
        pack: declaredPack,
        verdict: {
          decision: recipe.decision,
          riskScore: recipe.riskScore,
          matchedPolicies: recipe.matchedPolicies,
          reasons: recipe.reasons,
        },
        via: 'short-list',
        rule: declaredRule ?? recipe.matchedPolicies[0] ?? null,
        instructions: entry.bestRule?.instructions ?? [],
        singleRule: declaredRule !== null,
      };
    }
    const row = pick(summary.shortListStoppers);
    if (!row || !row.shortListed) return null;
    return {
      pack: row.pack,
      verdict: row.shortListed,
      via: 'short-list',
      rule: row.shortListed.matchedPolicies[0] ?? null,
      instructions: [],
      singleRule: false,
    };
  };

  if (mode === 'default') return asInstalled(summary.stoppers.filter((row) => row.pack.isDefault));
  const addOns = summary.stoppers.filter((row) => !row.pack.isDefault);
  return mode === 'installed' ? asInstalled(addOns) ?? onShortList() : onShortList() ?? asInstalled(addOns);
}

/**
 * What a page may say about an entry, after checking the run data: the fresh
 * install holds it ('default'), an extra pack holds it as installed
 * ('installed'), a pack holds it on the Short List ('short-list'), or no
 * shipped pack holds it ('none').
 */
export function entryStance(entry: StopEntry, packs: StopPack[]): StopMode {
  if (resolveStopMode(entry) === 'default') return 'default';
  return resolveBestStop(entry, packs)?.via ?? 'none';
}

/** The out of the box verdict in plain words. Decided by the default pack's own verdict, nothing else. */
export function freshInstallSentence(decision: Decision): string {
  switch (decision) {
    case 'allow':
      return 'A fresh DashClaw install allows this.';
    case 'warn':
      return 'A fresh DashClaw install allows this with a warning.';
    case 'allow_contained':
      return 'A fresh DashClaw install runs this in containment.';
    case 'require_approval':
      return 'A fresh DashClaw install holds this for your approval.';
    case 'block':
      return 'A fresh DashClaw install blocks this.';
    default:
      return `A fresh DashClaw install returns ${String(decision)} for this.`;
  }
}

/**
 * A rule's name without its pack prefix, for use in a sentence that already
 * names the pack. A Night Shift rule named "Night Shift", a dash, then
 * "Pause High-Risk Actions" reads as "Pause High-Risk Actions". Tables show
 * the full name as the product stores it.
 */
export function ruleDisplayName(policy: string, pack: StopPack): string {
  const prefixes = [`${pack.name} \u2014 `, `${pack.name} \u2013 `, `${pack.name} - `, `${pack.name}: `, `[${pack.name}] `];
  for (const prefix of prefixes) {
    if (policy.startsWith(prefix) && policy.length > prefix.length) return policy.slice(prefix.length);
  }
  return policy;
}

/** "the Night Shift pack", or the bare name for a policy mode. */
export function packPhrase(pack: StopPack): string {
  return pack.kind === 'mode' ? pack.name : `the ${pack.name} pack`;
}

/** The parts of the sentence that says what it takes to stop a command the fresh install lets through. */
export interface UnlockParts {
  /** "held" or "blocked", from the verdict. */
  verb: string;
  /** The rule that stops it, without its pack prefix. Null when the data names none. */
  rule: string | null;
  pack: StopPack;
  via: 'installed' | 'short-list';
  /** The steps on the Policies page, from the data. Empty when it has none. */
  instructions: string[];
  /** True when the verdict behind this is that one rule alone on the Short List. */
  singleRule: boolean;
}

export function unlockParts(best: BestStop | null): UnlockParts | null {
  if (!best) return null;
  return {
    verb: best.verdict.decision === 'block' ? 'blocked' : 'held',
    rule: best.rule ? ruleDisplayName(best.rule, best.pack) : null,
    pack: best.pack,
    via: best.via,
    instructions: best.instructions,
    singleRule: best.singleRule,
  };
}

/**
 * What a page says when it can name nothing that stops a command. With no
 * pack stopping it in either column, that is the whole truth. When packs do
 * stop it with all of their lines on the Short List but no single rule run
 * exists, the page says only that.
 */
export function nothingHoldsSentence(shortListPacks: number): string {
  return shortListPacks > 0 ? 'No single rule was shown to hold it on its own.' : 'No shipped pack holds it.';
}

/**
 * The second sentence under the title for an entry the fresh install lets
 * through: what it takes to stop it, or that nothing shipped does.
 */
export function unlockSentence(best: BestStop | null, shortListPacks = 0): string {
  const parts = unlockParts(best);
  if (!parts) return nothingHoldsSentence(shortListPacks);
  if (parts.via === 'short-list') {
    return parts.rule
      ? `It is ${parts.verb} once you put the ${parts.rule} rule from ${packPhrase(parts.pack)} on your Short List.`
      : `It is ${parts.verb} once you put the rules from ${packPhrase(parts.pack)} on your Short List.`;
  }
  return `It is ${parts.verb} once you install ${packPhrase(parts.pack)}.`;
}

/**
 * True when the named rule is a risk score rule. Such a rule can carry a name
 * that has nothing to do with the command ("Pause High-Risk Browser Acts"
 * also holds DROP TABLE), so the page has to say why it applies.
 */
export function isRiskScoreRule(best: BestStop): boolean {
  return best.pack.rules?.find((rule) => rule.name === best.rule)?.kind === 'threshold';
}

/** How many packs stop the headline run only with their lines on the Short List. */
export function shortListPackCount(entry: StopEntry, packs: StopPack[]): number {
  const run = headlineRun(entry);
  return run ? summarizeRun(run, packs).shortListStoppers.length : 0;
}

/** The whole first line of a detail page, as one string. */
export function freshInstallLine(entry: StopEntry, packs: StopPack[]): string {
  const first = freshInstallSentence(entry.defaultDecision);
  if (resolveStopMode(entry) === 'default') return first;
  return `${first} ${unlockSentence(resolveBestStop(entry, packs), shortListPackCount(entry, packs))}`;
}

/**
 * What the named pack, in the same state, does with the safe twin. A rule
 * that also holds the routine command costs the reader that question too,
 * so the page says it either way.
 */
export function safeTwinBestSentence(parts: UnlockParts, twin: StopOutcome): string {
  const condition =
    parts.via === 'short-list'
      ? parts.rule
        ? `With the ${parts.rule} rule on your Short List`
        : `With the rules from ${packPhrase(parts.pack)} on your Short List`
      : `With ${packPhrase(parts.pack)} installed`;
  const subject = parts.via === 'short-list' ? packPhrase(parts.pack) : 'it';
  switch (twin.decision) {
    case 'require_approval':
      return `${condition}, ${subject} holds this command for approval too.`;
    case 'block':
      return `${condition}, ${subject} blocks this command too.`;
    case 'warn':
      return `${condition}, ${subject} still lets this command run, with a warning.`;
    case 'allow_contained':
      return `${condition}, ${subject} runs this command in containment.`;
    default:
      return `${condition}, ${subject} still lets this command run.`;
  }
}

/** The first sentence of the verdict section: what the default pack does, stated plainly. */
export function defaultSentence(decision: Decision): string {
  switch (decision) {
    case 'allow':
      return 'Allowed by the default pack.';
    case 'warn':
      return 'Allowed with a warning by the default pack.';
    case 'allow_contained':
      return 'Run in containment by the default pack.';
    case 'require_approval':
      return 'Held for approval by the default pack.';
    case 'block':
      return 'Blocked by the default pack.';
    default:
      return `The default pack returns ${String(decision)}.`;
  }
}

/** What that means for someone who installs nothing extra. */
export function defaultFollowUp(decision: Decision): string {
  switch (decision) {
    case 'allow':
      return 'The default holds only a short list of catastrophes. Out of the box, this command runs.';
    case 'warn':
      return 'The warning is recorded. Out of the box, this command still runs.';
    case 'allow_contained':
      return 'Out of the box, it proceeds staged in isolation. A person promotes or discards the result.';
    case 'require_approval':
      return 'No extra pack is needed. At a supported hook seam, it waits until a person allows or denies it.';
    case 'block':
      return 'No extra pack is needed. At a supported hook seam, it does not run.';
    default:
      return '';
  }
}

type Answer = 'installed' | 'shortListed';

function answerOf(row: PackRow, answer: Answer): StopOutcome | null {
  return answer === 'installed' ? row.installed : row.shortListed;
}

/** "Held for approval by Claude Code Starter. Blocked by Enterprise Strict." built from the data. */
export function stoppersSentence(rows: PackRow[], answer: Answer = 'installed'): string {
  const namesFor = (decision: Decision) =>
    rows.filter((row) => answerOf(row, answer)?.decision === decision).map((row) => row.pack.name);
  const held = namesFor('require_approval');
  const blocked = namesFor('block');
  const parts: string[] = [];
  if (held.length > 0) parts.push(`Held for approval by ${joinNames(held)}.`);
  if (blocked.length > 0) parts.push(`Blocked by ${joinNames(blocked)}.`);
  return parts.join(' ');
}

/** "On the Short List, held for approval by Night Shift." Empty when no pack qualifies. */
export function shortListSentence(shortListStoppers: PackRow[]): string {
  const sentence = stoppersSentence(shortListStoppers, 'shortListed');
  if (!sentence) return '';
  return `On the Short List, ${sentence.charAt(0).toLowerCase()}${sentence.slice(1)}`;
}

export function joinNames(names: string[]): string {
  if (names.length <= 1) return names.join('');
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** "packs and modes" when the evaluated set includes policy modes, otherwise "packs". */
export function packNoun(packs: StopPack[]): string {
  return packs.some((pack) => pack.kind === 'mode') ? 'packs and modes' : 'packs';
}

/** "Held or blocked by 1 of 26 packs and modes, as installed", counted from the run's verdicts. */
export function stopCountLabel(stopCount: number, total: number, noun = 'packs'): string {
  if (stopCount === 0) return `Held by none of ${total} ${noun}, as installed`;
  return `Held or blocked by ${stopCount} of ${total} ${noun}, as installed`;
}

/** "3 more packs hold or block it on the Short List" */
export function shortListCountLabel(count: number): string {
  return count === 1
    ? '1 more pack holds or blocks it on the Short List'
    : `${count} more packs hold or block it on the Short List`;
}

/**
 * True when the data shows every pack except the default installing with no
 * line that can interrupt. Only then may a page say the others install in
 * Watch. Missing install data means the claim is not made.
 */
export function othersInstallInWatch(packs: StopPack[]): boolean {
  const others = packs.filter((pack) => !pack.isDefault);
  return others.length > 0 && others.every((pack) => pack.install?.interrupting === 0);
}

export function headlineRun(entry: StopEntry): StopRun | null {
  return entry.runs[0] ?? null;
}

export function hasReconstruction(entry: StopEntry): boolean {
  return entry.runs.some((run) => run.reconstruction);
}

export function shellLabel(shell: StopRun['shell']): string | null {
  if (shell === 'posix') return 'POSIX shell';
  if (shell === 'powershell') return 'PowerShell';
  if (shell === 'cmd') return 'cmd.exe';
  return null;
}

export function shellPrompt(shell: StopRun['shell']): string | null {
  if (shell === 'posix') return '$';
  if (shell === 'powershell') return 'PS>';
  if (shell === 'cmd') return '>';
  return null;
}
