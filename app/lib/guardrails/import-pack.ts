/**
 * Policy-pack import logic, extracted (behavior-preserving) from
 * POST /api/policies/import so non-route callers — hosted-trial
 * provisioning seeds the claude-code-starter pack — can reuse it.
 */

import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  findPolicyByName, insertPolicy, getActivePolicies, getAllPolicies, reactivateModePolicy,
} from '../repositories/guardrails.repository';
import { inferPolicyType } from '../policyPackPreviews';
import {
  SHORT_LIST_CAP,
  countShortListLines,
  hasWatchTier,
  isShortListLine,
  parseRules,
  toWatchTier,
  watchPolicyType,
} from './short-list';
import { EXEMPTING_FIELDS, neverAsked, newlyNeverAsked, packNeverAsked, type NeverAsked } from './repo-pack-exemptions';
import type { SqlTag } from '../types/db';

export interface ImportedPolicySummary {
  id: unknown;
  name: unknown;
  policy_type: unknown;
  active: unknown;
}

export interface ImportPoliciesResult {
  imported: ImportedPolicySummary[];
  /** Names that were not imported, each with a parenthesised reason where it is not a name conflict. */
  skipped: string[];
  errors: string[];
  /**
   * How many imported rules LANDED in Watch — they fire and are recorded, they
   * never interrupt. This is `imported.length - short_listed`, not the number
   * DEMOTED: a pack line that was already warn-tier is in Watch too, and the
   * install banner has to name the bucket a rule is in, not how it got there.
   */
  watched: number;
  /**
   * How many imported rules kept their interrupting action because the pack
   * opted them in with `rules.short_list: true` and a slot was free. These CAN
   * stop an agent — the banner must say so out loud.
   */
  short_listed: number;
  /**
   * How many rules installed DORMANT (active = 0) because their type has no
   * Watch tier. Not counted in `imported`: `imported + dormant` is the number
   * of pack lines that reached the database.
   */
  dormant: number;
}

/** Load and parse a pack's policies.yml. Throws when the pack file is missing. */
export async function loadPackPolicies(packName: string): Promise<Array<Record<string, unknown>>> {
  const packPath = join(process.cwd(), 'app', 'lib', 'guardrails', 'packs', packName, 'policies.yml');
  const yamlContent = await readFile(packPath, 'utf-8');
  const jsYaml = await import('js-yaml');
  const doc = jsYaml.load(yamlContent) as { policies?: unknown[] };
  return (doc.policies || []) as Array<Record<string, unknown>>;
}

/**
 * Import a list of parsed pack policies for an org: infer the policy type,
 * skip on name conflict, insert the rest. Per-policy failures are collected
 * into `errors`, never thrown.
 *
 * Short List (spec §2.3): a pack line only keeps its interrupting action when
 * it explicitly opts in with `rules.short_list: true` AND a slot is free.
 * Everything else installs in Watch — it fires and is recorded, it does not
 * stop the agent. That is why installing a pack cannot bury an operator under
 * new approvals.
 */
export async function importPolicies(
  sql: SqlTag,
  orgId: string,
  policies: Array<Record<string, unknown>>,
): Promise<ImportPoliciesResult> {
  const imported: ImportedPolicySummary[] = [];
  const skipped: string[] = [];
  const errors: string[] = [];
  let dormant = 0;

  // Slots already taken by this org's active interrupting rules. Read once:
  // the loop's own inserts are tracked in `claimed`.
  let used = 0;
  if (policies.length > 0) {
    const active = await getActivePolicies(sql, orgId);
    used = countShortListLines(active as Array<{ policy_type: string; rules: unknown; active?: unknown }>);
  }
  let claimed = 0;

  for (const policy of policies) {
    try {
      let policyType = inferPolicyType(policy);
      const name = (policy.description || policy.id) as string;
      const parsedRules: Record<string, unknown> = policy.rules
        ? (policy.rules as Record<string, unknown>)
        : {
            action_types: (policy.applies_to as { tools?: unknown[] })?.tools || [],
            ...((policy.rule as Record<string, unknown>) || {}),
            tests: policy.tests || [],
          };

      // Check for existing policy with same name
      const existing = await findPolicyByName(sql, orgId, name);

      if (existing.length > 0) {
        skipped.push(name);
        continue;
      }

      let effectiveRules = parsedRules;
      let activeFlag: 0 | 1 = 1;
      if (parsedRules.short_list === true) {
        if (used + claimed >= SHORT_LIST_CAP) {
          skipped.push(`${name} (short_list_full)`);
          continue;
        }
        claimed++;
      } else if (isShortListLine(policyType, parsedRules)) {
        if (hasWatchTier(policyType)) {
          effectiveRules = toWatchTier(parsedRules, policyType);
          policyType = watchPolicyType(policyType);
        } else {
          // No warn tier exists for this type, so there is nothing we could
          // write that would make it record-without-interrupting. Spec 2.3
          // says a pack line may not interrupt until a human promotes it, so
          // it lands DORMANT with its rules untouched — the pack stays
          // complete and visible, and nothing fires until someone turns it on
          // (which runs the PATCH cap check).
          activeFlag = 0;
        }
      }

      const id = `gp_${randomUUID().replace(/-/g, '').slice(0, 24)}`;

      const result = await insertPolicy(sql, orgId, {
        id,
        name,
        policyType,
        rules: JSON.stringify(effectiveRules),
        active: activeFlag,
      }) as Record<string, unknown>;

      if (activeFlag === 0) {
        dormant++;
        continue;
      }

      imported.push({
        id: result.id,
        name: result.name,
        policy_type: result.policy_type,
        active: result.active,
      });
    } catch (err) {
      errors.push(`Failed to import "${policy.id || 'unknown'}": ${(err as Error).message}`);
    }
  }

  // Every active insert that did not claim a Short List slot is in Watch, by
  // construction — no separate counter can drift away from that.
  return { imported, skipped, errors, watched: imported.length - claimed, short_listed: claimed, dormant };
}

// ── Repository packs ────────────────────────────────────────────────────────
// A pack written from one repository (app/lib/repo-pack/generate.ts) is applied
// by the owner's click on /policies/packs. It differs from a static pack in one
// way: its rows are REWRITTEN as the repository changes, so a second apply must
// update the rows the first one created instead of skipping them by name.
// A row belongs to a repository when it carries that repository's `_repo`
// marker in its rules; a row without the marker (the default pack's lines, a
// line the owner wrote by hand under the same name) is never overwritten.
//
// Spec: docs/superpowers/specs/2026-12-29-repo-pack-generator.md

export interface RepoPackRow {
  name: string;
  policy_type: string;
  rules: Record<string, unknown>;
}

interface StoredPolicyLite {
  id: string;
  name: string;
  policy_type: string;
  rules: unknown;
  active?: unknown;
}

export type RepoPackChange =
  /** No row has this name: it will be created. `lets_through` leaves out what this repository's rows that are on let through already. */
  | { name: string; change: 'add'; interrupts: boolean; lets_through: NeverAsked[] }
  /** This repository's row exists and differs (or is switched off): it will be rewritten in place and turned on. */
  | {
    name: string; change: 'update'; id: string; turns_on: boolean; interrupts: boolean;
    /** What it asks about from now on, and no longer. */
    added: string[]; removed: string[];
    /** What it never asks about from now on, and what it no longer lets through. */
    lets_through: NeverAsked[]; no_longer_lets_through: NeverAsked[];
  }
  /** This repository's row exists, is on, and already says exactly this. */
  | { name: string; change: 'same'; id: string }
  /** A row with this name exists that this repository did not write: left as it is. */
  | { name: string; change: 'kept'; id: string; active: boolean };

export interface RepoPackPlan {
  changes: RepoPackChange[];
  /** This repository's rows that the pack no longer contains and that are still on. Never touched by an apply. */
  stale: Array<{ id: string; name: string; interrupts: boolean }>;
  /** True when the org already holds at least one row this repository wrote. */
  has_applied: boolean;
  slots: {
    cap: number;
    used_now: number;
    used_after: number;
    /** How many interrupting lines must be turned off before this pack fits. 0 when it fits. */
    over_by: number;
    /** Lines the owner could turn off to make room: every live Short List line the pack does not itself write. */
    candidates: Array<{ id: string; name: string }>;
  };
}

export interface ImportRepoPackResult {
  ok: boolean;
  /** Set when ok is false. */
  code?: 'SHORT_LIST_FULL';
  error?: string;
  plan: RepoPackPlan;
  added: string[];
  updated: string[];
  unchanged: string[];
  kept: string[];
  /** Lines this repository did not write that are switched off, and were left off. Not in `kept`. */
  kept_off: string[];
  watched: number;
  short_listed: number;
  dormant: number;
  errors: string[];
}

// Same reading of the column as countShortListLines: only an explicit off is off.
const isActive = (row: { active?: unknown }) =>
  !(row.active === 0 || row.active === false || row.active === '0');

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${stable(obj[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** Identity of a pack's rows, unaffected by key order or a trip through JSON. */
export function repoPackHash(rows: RepoPackRow[]): string {
  const plain = rows.map(({ name, policy_type, rules }) => ({ name, policy_type, rules }));
  return createHash('sha256').update(stable(JSON.parse(JSON.stringify(plain)))).digest('hex');
}

/**
 * The name a row is stored under. Usually its own. A row is named after the
 * repository's folder and marked with the checkout's id, so a teammate's clone
 * (or a second one on another machine) asks for names the first one already
 * holds. Skipping those by name would report the pack as on while none of its
 * rules cover this checkout, so the second checkout gets its own names.
 */
function storedName(row: RepoPackRow, byName: Map<string, StoredPolicyLite>, rootHash: string): string {
  if (row.rules._repo !== rootHash) return row.name;
  const markerOf = (name: string) => {
    const holder = byName.get(name);
    return holder ? parseRules(holder.rules)._repo : undefined;
  };
  const own = `${row.name} (${rootHash.slice(0, 6)})`;
  if (markerOf(own) === rootHash) return own; // written that way before
  const holder = markerOf(row.name);
  return typeof holder === 'string' && holder !== rootHash ? own : row.name;
}

/** Plain words for the lists a generated rule carries, used to say what a rewrite adds and drops. */
const FIELD_WORDS: Record<string, string> = {
  unscoped: 'production by default',
  local_config: 'local config file',
  commands: 'ship command',
  branches: 'branch',
  tags: 'tag',
  paths: 'path',
  vars: 'secret variable',
  also: 'also covers',
  unsorted: 'not in git',
};

/** Plain words for the fields that are switched on or off. */
const SWITCH_WORDS: Record<string, string> = {
  merges: 'merging a pull request',
  unproven_db: 'deletes in a database whose address the repository does not show',
  budget_exempt: 'every time, however often it has asked before',
  common_forms: 'the forms every repository shares, such as names that say production and scripts that say they ship',
};

/**
 * Everything a rule asks about, as "what: name", so two versions of a rule can
 * be compared as sets. What it lets through is not in here: that is
 * neverAsked() in repo-pack-exemptions.ts, compared on its own.
 */
function namedEntries(rules: Record<string, unknown>): Set<string> {
  const out = new Set<string>();
  for (const [key, value] of Object.entries(rules)) {
    if (key.startsWith('_') || EXEMPTING_FIELDS.has(key) || value === undefined || value === null) continue;
    if (key === 'targets' && typeof value === 'object') {
      for (const [kind, list] of Object.entries(value as Record<string, unknown>)) {
        if (!Array.isArray(list)) continue;
        for (const v of list) if (typeof v === 'string') out.add(`production ${kind}: ${v}`);
      }
    } else if (key === 'action' && typeof value === 'string') {
      out.add(`when it fires: ${value === 'block' ? 'refuse' : value === 'warn' ? 'record only' : 'ask first'}`);
    } else if (Object.hasOwn(SWITCH_WORDS, key) && typeof value === 'boolean') {
      if (value) out.add(SWITCH_WORDS[key]!);
    } else if (key === 'proof_from' && typeof value === 'number') {
      out.add(`calls graded ${value} or higher for risk, unless something shows they are harmless`);
    } else if (Array.isArray(value)) {
      for (const v of value) out.add(`${FIELD_WORDS[key] ?? key}: ${typeof v === 'string' ? v : stable(v)}`);
    } else {
      // A field this file has no words for yet. Named as it is: a rewrite that
      // changes a rule must never look as if it changed nothing.
      out.add(`${key}: ${typeof value === 'object' ? stable(value) : String(value)}`);
    }
  }
  return out;
}

const letsThrough = (row: Pick<RepoPackRow, 'policy_type' | 'rules'>): NeverAsked[] =>
  (row.policy_type === 'repo_boundary' ? neverAsked(row.rules) : []);

/**
 * What applying `rows` for the checkout `rootHash` would do to `existing`.
 * Pure: the card on /policies/packs shows this plan and the apply executes the
 * same plan, so the preview and the write cannot disagree.
 */
export function planRepoPackImport(
  existing: StoredPolicyLite[],
  rows: RepoPackRow[],
  rootHash: string,
): RepoPackPlan {
  const byName = new Map(existing.map((row) => [String(row.name), row]));
  const ownedBy = (row: StoredPolicyLite) => parseRules(row.rules)._repo === rootHash;
  const changes: RepoPackChange[] = [];
  const written = new Set<string>();
  const owned = existing.filter(ownedBy);
  const known = packNeverAsked(owned.filter(isActive).map((row) => ({ policy_type: String(row.policy_type), rules: parseRules(row.rules) })));
  let usedAfter = countShortListLines(existing.filter(isActive));
  const usedNow = usedAfter;

  for (const asked of rows) {
    const row = { ...asked, name: storedName(asked, byName, rootHash) };
    const current = byName.get(row.name);
    if (!current) {
      // importPolicies keeps an interrupting action only for an explicit opt-in.
      const interrupts = row.rules.short_list === true;
      if (interrupts) usedAfter += 1;
      changes.push({ name: row.name, change: 'add', interrupts, lets_through: newlyNeverAsked(known, letsThrough(row)) });
      written.add(row.name);
      continue;
    }
    if (!ownedBy(current)) {
      changes.push({ name: row.name, change: 'kept', id: String(current.id), active: isActive(current) });
      continue;
    }
    written.add(row.name);
    const before = parseRules(current.rules);
    const on = isActive(current);
    if (on && current.policy_type === row.policy_type && stable(before) === stable(row.rules)) {
      changes.push({ name: row.name, change: 'same', id: String(current.id) });
      continue;
    }
    const was = namedEntries(before);
    const now = namedEntries(row.rules);
    const passed = letsThrough({ policy_type: String(current.policy_type), rules: before });
    const passes = letsThrough(row);
    const interrupts = isShortListLine(row.policy_type, row.rules);
    if (on && isShortListLine(current.policy_type, before)) usedAfter -= 1;
    if (interrupts) usedAfter += 1;
    changes.push({
      name: row.name,
      change: 'update',
      id: String(current.id),
      added: [...now].filter((n) => !was.has(n)),
      removed: [...was].filter((n) => !now.has(n)),
      lets_through: newlyNeverAsked(passed, passes),
      no_longer_lets_through: newlyNeverAsked(passes, passed),
      turns_on: !on,
      interrupts,
    });
  }

  const inPack = new Set(changes.map((c) => c.name));
  const stale = owned
    .filter((row) => !inPack.has(String(row.name)) && isActive(row))
    .map((row) => ({
      id: String(row.id), name: String(row.name), interrupts: isShortListLine(row.policy_type, parseRules(row.rules)),
    }));

  const candidates = existing
    .filter((row) => isActive(row) && !written.has(String(row.name)) && isShortListLine(row.policy_type, parseRules(row.rules)))
    .map((row) => ({ id: String(row.id), name: String(row.name) }));

  return {
    changes,
    stale,
    has_applied: owned.length > 0,
    slots: {
      cap: SHORT_LIST_CAP,
      used_now: usedNow,
      used_after: usedAfter,
      over_by: Math.max(0, usedAfter - SHORT_LIST_CAP),
      candidates,
    },
  };
}

/** The sentence an owner reads when a pack does not fit under the Short List cap. */
export function shortListFullMessage(plan: RepoPackPlan): string {
  const { cap, used_after: after, over_by: over, candidates } = plan.slots;
  const lines = over === 1 ? '1 line' : `${over} lines`;
  const named = candidates.slice(0, 6).map((c) => `"${c.name}"`).join(', ');
  const more = candidates.length > 6 ? ` and ${candidates.length - 6} more` : '';
  const which = candidates.length > 0
    ? ` Lines you could turn off: ${named}${more}.`
    : '';
  return `The Short List holds ${cap} lines that can interrupt and this pack would bring it to ${after}. `
    + `Turn off ${lines} on the Short List, then turn this pack on again.${which} Nothing was changed.`;
}

/**
 * Apply a repository pack: create the rows that do not exist, rewrite in place
 * the rows this repository wrote before (same id, so grants and decisions that
 * point at them stay attached), and leave everything else alone.
 *
 * All or nothing against the Short List cap: when the pack would push the
 * list past SHORT_LIST_CAP, nothing is written and the result names what to
 * turn off. Rows the pack no longer contains are reported, never removed: an
 * apply may add protection on a click, it never drops a line silently.
 */
export async function importRepoPack(
  sql: SqlTag,
  orgId: string,
  rootHash: string,
  rows: RepoPackRow[],
): Promise<ImportRepoPackResult> {
  const existing = await getAllPolicies(sql, orgId) as unknown as StoredPolicyLite[];
  const plan = planRepoPackImport(existing, rows, rootHash);
  const result: ImportRepoPackResult = {
    ok: true, plan, added: [], updated: [], unchanged: [], kept: [], kept_off: [],
    watched: 0, short_listed: 0, dormant: 0, errors: [],
  };

  if (plan.slots.over_by > 0) {
    return { ...result, ok: false, code: 'SHORT_LIST_FULL', error: shortListFullMessage(plan) };
  }

  const toAdd: RepoPackRow[] = [];
  for (const [i, change] of plan.changes.entries()) {
    const asked = rows[i]; // the plan holds one change per row, in order
    if (!asked) continue;
    const row = { ...asked, name: change.name };
    if (change.change === 'same') result.unchanged.push(change.name);
    else if (change.change === 'kept') (change.active ? result.kept : result.kept_off).push(change.name);
    else if (change.change === 'add') toAdd.push(row);
    else {
      try {
        await reactivateModePolicy(sql, orgId, change.id, {
          policyType: row.policy_type,
          rules: JSON.stringify(row.rules),
        });
        result.updated.push(change.name);
        if (change.interrupts) result.short_listed += 1;
        else result.watched += 1;
      } catch (err) {
        result.errors.push(`Failed to update "${change.name}": ${(err as Error).message}`);
      }
    }
  }

  // New rows take the ordinary pack path, so the Watch demotion and dormant
  // rules for a line that did not opt into the Short List stay in one place.
  if (toAdd.length > 0) {
    const imported = await importPolicies(
      sql,
      orgId,
      toAdd.map((row) => ({ id: row.name, description: row.name, policy_type: row.policy_type, rules: row.rules })),
    );
    const landed = new Set(imported.imported.map((p) => String(p.name)));
    for (const row of toAdd) if (landed.has(row.name)) result.added.push(row.name);
    result.watched += imported.watched;
    result.short_listed += imported.short_listed;
    result.dormant += imported.dormant;
    result.errors.push(...imported.errors);
    // A row another writer created between the plan and the insert, or a slot
    // taken in the same window, shows up here as a skip. Say so; never hide it.
    for (const skipped of imported.skipped) result.errors.push(`Not added: ${skipped}`);
  }

  return result;
}
