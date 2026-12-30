/**
 * An observed effect in plain words.
 *
 * describeAction (index.ts) reads what a command says. This reads what it did
 * when the agent's machine ran it in a throwaway copy of the workspace. Same
 * house rules: pure, synchronous, fixed phrases only, nothing said that the
 * finding does not say. The phrases live beside the levels in
 * app/lib/guard/effect-codes.ts, so a code cannot have one without the other.
 */

import { judgeEffect, readObservedEffect, sortFindings } from '../guard/effect';
import type { EffectStatus, EffectVerdict, ObservedEffect } from '../guard/effect';
import { effectCode, hostName, joinWords } from '../guard/effect-codes';
import type { EffectFinding, EffectLevel } from '../guard/effect-codes';
import { plainNotificationLines } from './index';
import type { PlainDescription } from './index';

export interface EffectLine {
  code: string;
  level: EffectLevel;
  text: string;
  paths: string[];
}

export interface EffectDescription {
  status: EffectStatus;
  verdict: EffectVerdict;
  /** One sentence, no more than MAX_EFFECT_HEADLINE characters. */
  headline: string;
  /** Worst first. */
  lines: EffectLine[];
  caveat: string | null;
}

export const MAX_EFFECT_HEADLINE = 140;
const MAX_LINE_CHARS = 240;
const MAX_HEADLINE_PARTS = 3;

const UNAVAILABLE: Record<string, string> = {
  unsupported_platform: 'No preview: this machine cannot run one',
  namespaces_unavailable: 'No preview: this machine does not allow the throwaway copy it needs',
  landlock_unavailable: 'No preview: this machine does not allow the throwaway copy it needs',
  seccomp_unavailable: 'No preview: this machine does not allow the throwaway copy it needs',
  seatbelt_unavailable: 'No preview: this machine does not allow the throwaway copy it needs',
  seatbelt_refused: 'No preview: this machine does not allow the throwaway copy it needs',
  no_scratch_space: 'No preview: there is not enough free disk space for a throwaway copy',
  workspace_not_coverable: 'No preview: this folder cannot be copied safely',
  workspace_too_large: 'No preview: this folder is too large to copy quickly',
  // git push, npm install, curl. Routine, so it says so and nothing more.
  acts_elsewhere: 'No preview: this command acts on another machine',
};
const INCOMPLETE = 'The preview is incomplete, so there may be more than this.';
const UNAVAILABLE_OTHER = 'No preview: it could not be run this time';

function clip(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max - 3).join('').trimEnd()}...`;
}

const sentence = (phrase: string): string => phrase.charAt(0).toUpperCase() + phrase.slice(1);

/** Findings that share a code become one, so the headline says it once. */
function mergeByCode(findings: EffectFinding[]): EffectFinding[] {
  const merged = new Map<string, EffectFinding>();
  for (const next of findings) {
    const seen = merged.get(next.code);
    if (!seen) {
      merged.set(next.code, next);
      continue;
    }
    const paths = [...new Set([...(seen.paths ?? []), ...(next.paths ?? [])])];
    const detail = Object.fromEntries(
      Object.entries(seen.detail ?? {}).filter(([key, value]) => next.detail?.[key] === value),
    );
    // When both name every file they are about, count the files, not the
    // findings: one archive that holds two secrets is one file.
    const namesAll = (f: EffectFinding): boolean => (f.paths?.length ?? 0) > 0 && (f.count ?? 0) <= (f.paths?.length ?? 0);
    merged.set(next.code, {
      code: next.code,
      count: namesAll(seen) && namesAll(next)
        ? paths.length
        : (seen.count ?? seen.paths?.length ?? 0) + (next.count ?? next.paths?.length ?? 0),
      ...(paths.length > 0 ? { paths } : {}),
      detail,
    });
  }
  return [...merged.values()];
}

/** Two kinds of deleted file read better as one number. */
function headlineParts(findings: EffectFinding[]): string[] {
  const lost = findings.find((f) => f.code === 'files_deleted_unrecoverable');
  const restorable = findings.find((f) => f.code === 'files_deleted_tracked_many');
  const parts: string[] = [];
  for (const finding of findings) {
    if (lost?.count && restorable?.count && (finding === lost || finding === restorable)) {
      if (finding === lost) {
        const all = (lost.count + restorable.count).toLocaleString('en-US');
        parts.push(`deletes ${all} files (${lost.count.toLocaleString('en-US')} of them for good)`);
      }
      continue;
    }
    parts.push(effectCode(finding.code).short(finding));
  }
  return [...new Set(parts)];
}

function moreOf(level: EffectLevel, count: number): string {
  if (level === 'harmful') return `${count} more harmful ${count === 1 ? 'effect' : 'effects'}`;
  if (level === 'caution') return `${count} more ${count === 1 ? 'thing' : 'things'} to check`;
  return `${count} more ${count === 1 ? 'effect' : 'effects'}`;
}

/** The worst findings, as many as fit in one sentence, then how many are left. */
function buildHeadline(sorted: EffectFinding[]): string {
  const level = effectCode(sorted[0]?.code ?? '').level;
  const parts = headlineParts(mergeByCode(sorted.filter((f) => effectCode(f.code).level === level)));
  for (let shown = Math.min(parts.length, MAX_HEADLINE_PARTS); shown > 1; shown -= 1) {
    const left = parts.length - shown;
    const said = joinWords(parts.slice(0, shown));
    const candidate = sentence(left > 0 ? `${said}, plus ${moreOf(level, left)}` : said);
    if (candidate.length <= MAX_EFFECT_HEADLINE) return candidate;
  }
  const left = parts.length - 1;
  const suffix = left > 0 ? `, plus ${moreOf(level, left)}` : '';
  return `${clip(sentence(parts[0] ?? ''), MAX_EFFECT_HEADLINE - suffix.length)}${suffix}`;
}

function describeLine(finding: EffectFinding): EffectLine {
  const code = effectCode(finding.code);
  const text = clip(code.line(finding), MAX_LINE_CHARS);
  const paths = finding.paths ?? [];
  // Names the sentence already gives are not listed a second time.
  const named = Boolean(code.namesPaths)
    && (finding.count ?? 0) <= paths.length
    && paths.every((path) => text.includes(hostName(path)));
  return { code: finding.code, level: code.level, text, paths: named ? [] : paths };
}

/** A partial preview that no finding explains. A `preview_incomplete` finding
 *  already says what was missed, and saying it twice reads as two problems. */
const unexplainedGap = (effect: { status: EffectStatus }, found: Array<{ code: string }>): boolean =>
  effect.status === 'partial' && !found.some((f) => f.code === 'preview_incomplete');

function buildCaveat(effect: ObservedEffect): string {
  const ran = effect.network === 'cut'
    ? 'Ran in a throwaway copy with the network cut.'
    : 'Ran in a throwaway copy.';
  return unexplainedGap(effect, effect.findings) ? `${ran} ${INCOMPLETE}` : ran;
}

/**
 * The card's account of an effect, or null when there is no effect to describe
 * (none was sent, or it could not be read). Never throws: a broken sentence
 * must not blank the approvals page.
 */
export function describeEffect(raw: unknown): EffectDescription | null {
  try {
    const effect = readObservedEffect(raw);
    if (!effect) return null;
    const { verdict } = judgeEffect(effect);
    if (effect.status === 'unavailable') {
      const reason = effect.reason ?? '';
      const headline = Object.prototype.hasOwnProperty.call(UNAVAILABLE, reason)
        ? UNAVAILABLE[reason] as string
        : UNAVAILABLE_OTHER;
      return { status: effect.status, verdict, headline, lines: [], caveat: null };
    }
    const sorted = sortFindings(effect.findings);
    return {
      status: effect.status,
      verdict,
      headline: sorted.length > 0 ? buildHeadline(sorted) : 'The preview ran but did not report what it saw',
      lines: sorted.map(describeLine),
      caveat: buildCaveat(effect),
    };
  } catch (err) {
    console.warn('[plain-language] describeEffect failed:', (err as Error)?.message);
    return null;
  }
}

/**
 * The same account in one line for a chat channel, or null when no preview
 * ran. A chat app is outside the product, so no name leaves with it: file,
 * table and host names are chosen by whoever wrote the command. Kinds and
 * counts are ours, and they are what a person needs to know whether to look.
 */
export function describeEffectWithoutNames(raw: unknown): { verdict: EffectDescription['verdict']; line: string } | null {
  const effect = readObservedEffect(raw);
  if (!effect || effect.status === 'unavailable') return null;
  const described = describeEffect({
    ...effect,
    findings: effect.findings.map((finding) => ({
      code: finding.code,
      count: finding.count ?? finding.paths?.length,
      detail: Object.fromEntries(Object.entries(finding.detail ?? {}).filter(([, value]) => typeof value !== 'string')),
    })),
  });
  if (!described) return null;
  const gap = unexplainedGap(described, described.lines) ? `. ${INCOMPLETE}` : '';
  return { verdict: described.verdict, line: `Preview: ${described.headline}${gap}` };
}
