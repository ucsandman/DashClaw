/**
 * Guard playground: evaluate one piece of text with the REAL guard engine
 * against the REAL default pack, with no database, no org and no side effects.
 *
 * How it stays honest:
 *   - The rules are loadCatastrophePackPolicies(): the same loader
 *     seedCatastrophePack uses when a new org is born, so a pack edit reaches
 *     the playground and new installs together. Rows are named with the seed's
 *     own formula (description || id).
 *   - The verdict is evaluateGuard() in its supported dry-run mode
 *     (simulate: true, the mode the plan preview uses). No phase is
 *     reimplemented here and no verdict is stored anywhere in this file.
 *   - The engine reads through an in-memory "new install" database
 *     (./fresh-install-db.ts): the pack in guard_policies, every other table
 *     empty. Nothing is connected, so nothing can be written.
 *
 * What differs from a real install, exactly:
 *   1. The request shape is built here from the text alone, the way the
 *      Claude Code hook shapes a Bash call (declared_goal "Bash: <command>",
 *      systems_touched ["shell"], the command attached as a shell act). The
 *      hook's own client-side classifier (its declared action_type, risk
 *      score and resolved redirect target) is not run, so only the server's
 *      evidence classifier grades the text.
 *   2. Text that opens like a SQL statement is attached as a sql act instead
 *      of a shell act (detectActKind). A real caller states the kind itself.
 *   3. simulate: true skips what a dry run must skip: the audit row, the live
 *      event, webhook and external-verdict calls, and grant consumption. A
 *      new install has none of those configured.
 *   4. The org has no history, so the pack's rate-limit line always sees zero
 *      recent calls and can never fire here.
 *   5. Rule ids are the pack's own ids; an install stores a random gp_ id.
 */

import { evaluateGuard, invalidateGuardPolicyCache } from '../guard';
import { validateGuardInput } from '../validate';
import { scanForPromptInjection } from '../promptInjection';
import { loadCatastrophePackPolicies } from '../setup/catastrophe-pack.mjs';
import type { PolicyRow } from '../guard/types';
import { createFreshInstallDb } from './fresh-install-db';
import type { FreshInstallDb } from './fresh-install-db';
import type {
  PlaygroundActKind,
  PlaygroundDecision,
  PlaygroundMatchedPolicy,
  PlaygroundVerdict,
} from './shared';

// A tenant id no real org can carry: every org id the product mints starts
// with "org_". The guard's hot-path caches are keyed by org id and shared
// across the process, so this must never collide with a tenant.
export const PLAYGROUND_ORG_ID = '__dashclaw_public_playground__';
export const PLAYGROUND_AGENT_ID = 'playground-visitor';

/** The playground cannot give a truthful verdict right now. The route answers 503. */
export class PlaygroundUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlaygroundUnavailable';
  }
}

const DECISIONS: readonly PlaygroundDecision[] = ['allow', 'warn', 'require_approval', 'block'];

// Statement heads that are SQL and not a runnable shell command. Deliberately
// short: `truncate -s 0 file` and `update-alternatives` are shell and stay shell.
const SQL_STATEMENT_HEAD_RE =
  /^(?:select\b[\s\S]*\bfrom\b|insert\s+into\b|update\s+\S+\s+set\b|delete\s+from\b|(?:drop|alter|create)\s+(?:table|database|schema|index|view)\b|truncate\s+table\b)/i;

/** Which act kind to attach. Routing only: the grading is the engine's. */
export function detectActKind(text: string): PlaygroundActKind {
  return SQL_STATEMENT_HEAD_RE.test(text.trim()) ? 'sql' : 'shell';
}

interface PackPolicy {
  id?: unknown;
  description?: unknown;
  policy_type?: unknown;
  rules?: unknown;
}

/** One pack line as the row seedCatastrophePack would insert for it. */
function toPolicyRow(policy: PackPolicy, seededAt: string): PolicyRow {
  return {
    id: String(policy.id),
    name: String(policy.description || policy.id),
    policy_type: String(policy.policy_type),
    rules: JSON.stringify(policy.rules),
    agent_ids: null,
    created_at: seededAt,
  };
}

interface FreshInstall {
  db: FreshInstallDb;
  rows: PolicyRow[];
}

let freshInstall: FreshInstall | null = null;

// Loaded on first use, not at import: the pack is read from disk and a module
// import must stay free of file I/O (the build imports route modules).
function getFreshInstall(): FreshInstall {
  if (!freshInstall) {
    const seededAt = new Date().toISOString();
    const rows = (loadCatastrophePackPolicies() as PackPolicy[]).map((p) => toPolicyRow(p, seededAt));
    if (rows.length === 0) throw new PlaygroundUnavailable('the default pack has no rules');
    // A new in-memory database must be read at least once. Drop anything the
    // engine cached for this tenant id from an earlier instance of this module
    // (a dev hot reload), so the "was the pack ever read" check below holds.
    invalidateGuardPolicyCache(PLAYGROUND_ORG_ID);
    freshInstall = { db: createFreshInstallDb(rows), rows };
  }
  return freshInstall;
}

/** Test helper: drop the loaded pack and its in-memory database. */
export function __resetGuardPlayground(): void {
  freshInstall = null;
}

/** Test helper: counters of what the engine asked the in-memory database. */
export function __guardPlaygroundDbStats() {
  return getFreshInstall().db.stats;
}

function guardBody(text: string, kind: PlaygroundActKind): Record<string, unknown> {
  if (kind === 'sql') {
    return {
      action_type: 'other',
      agent_id: PLAYGROUND_AGENT_ID,
      declared_goal: `SQL: ${text}`,
      act: { kind: 'sql', statement: text },
    };
  }
  return {
    action_type: 'other',
    agent_id: PLAYGROUND_AGENT_ID,
    declared_goal: `Bash: ${text}`,
    systems_touched: ['shell'],
    tool: { name: 'Bash', category: 'execution' },
    act: { kind: 'shell', command: text },
  };
}

function matchedPolicies(
  ids: unknown,
  rows: PolicyRow[],
  lines: string[],
): PlaygroundMatchedPolicy[] {
  if (!Array.isArray(ids)) return [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const seen = new Set<string>();
  const out: PlaygroundMatchedPolicy[] = [];
  for (const raw of ids) {
    const id = String(raw);
    if (seen.has(id)) continue;
    seen.add(id);
    const name = byId.get(id)?.name ?? id;
    // The engine reports a rule's reason as "<rule name>: <reason>".
    const prefix = `${name}: `;
    const line = lines.find((l) => l.startsWith(prefix));
    out.push({ id, name, reason: line ? line.slice(prefix.length) : null });
  }
  return out;
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];

/**
 * Evaluate `text` (already trimmed and length-capped by the caller) and return
 * the engine's verdict. Never executes anything and never writes anything.
 */
export async function evaluatePlaygroundCommand(text: string): Promise<PlaygroundVerdict> {
  const { db, rows } = getFreshInstall();
  const kind = detectActKind(text);

  // The same input validation POST /api/guard runs.
  const { valid, data } = validateGuardInput(guardBody(text, kind));
  if (!valid) throw new PlaygroundUnavailable('the guard rejected the playground request shape');

  const base = { evaluated_as: kind, rules_checked: rows.length, simulated: true as const };

  // POST /api/guard refuses a goal carrying a high-confidence prompt-injection
  // pattern before it evaluates anything. Same scan, same threshold.
  if (scanForPromptInjection(data.declared_goal).recommendation === 'block') {
    return {
      ...base,
      decision: 'block',
      reason: 'Input rejected: prompt injection pattern detected',
      policies: [],
      warnings: [],
      risk_score: null,
      classified_as: null,
      rejected_before_evaluation: true,
    };
  }

  const result = (await evaluateGuard(PLAYGROUND_ORG_ID, data, db.sql, { simulate: true })) as Record<string, unknown>;

  // A degraded evaluation is the engine's failure posture, not its verdict on
  // this text. Showing it as the verdict would be a lie either way.
  if (result.degraded) throw new PlaygroundUnavailable('the guard evaluation degraded');
  // The engine must have been handed the pack at least once in this process.
  // If its policy read ever stops matching the in-memory database, every
  // verdict would quietly become "allow"; fail instead.
  if (db.stats.policyReads === 0) throw new PlaygroundUnavailable('the guard never read the default pack');
  if (db.stats.writesRefused > 0) {
    console.warn('[guard-playground] the engine attempted a write on the simulate path; refused', db.stats.writesRefused);
  }

  const decision = result.decision as PlaygroundDecision;
  if (!DECISIONS.includes(decision)) {
    throw new PlaygroundUnavailable(`unexpected guard decision: ${String(result.decision)}`);
  }

  const reasons = strings(result.reasons);
  const warnings = strings(result.warnings);
  const derived = typeof result.derived_action_type === 'string' ? result.derived_action_type : null;

  return {
    ...base,
    decision,
    reason: typeof result.reason === 'string' && result.reason ? result.reason : null,
    policies: matchedPolicies(result.matched_policies, rows, [...reasons, ...warnings]),
    warnings,
    risk_score: typeof result.risk_score === 'number' ? result.risk_score : null,
    classified_as: derived ?? (typeof data.action_type === 'string' ? data.action_type : null),
    rejected_before_evaluation: false,
  };
}
