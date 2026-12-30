// Server half of the /stops harness, shared by scripts/stops/generate.mjs and
// __tests__/unit/stops-verdicts.test.js so both compute a verdict the same way.
//
// Nothing in this file decides anything about a command. It only wires the
// product's own code together:
//   - packs are installed by the functions the product installs them with
//     (seedCatastrophePack at org birth, loadPackPolicies + importPolicies for
//     POST /api/policies/import, the POST /api/policies/modes/import handler
//     for a policy mode),
//   - a hook context goes through the same steps POST /api/guard runs before
//     it evaluates (validateGuardInput, the attribution fields, the prompt
//     injection scan, resolveAgentIdentity, the outbound secret scan),
//   - the verdict comes from evaluateGuard.
//
// The database is an in-memory guard_policies table. Every other table reads
// as empty, which is the state of an org that has just been created: no
// settings, no history, no grants, no plans. Any statement this file does not
// recognise throws, so a change in the product's SQL fails the generator and
// the test instead of silently changing a verdict.

import { validateGuardInput, boundedIdField, enforcementModeField } from '../../../app/lib/validate.js';
import { evaluateGuard } from '../../../app/lib/guard.ts';
import { statedConfidence } from '../../../app/lib/guard/route-record.ts';
import { resolveAgentIdentity } from '../../../app/lib/guard-identity.ts';
import { scanForPromptInjection } from '../../../app/lib/promptInjection.ts';
import { scanSensitiveData } from '../../../app/lib/security.ts';
import { getSettings } from '../../../app/lib/repositories/settings.repository.ts';
import { seedCatastrophePack } from '../../../app/lib/setup/catastrophe-pack.mjs';
import { loadPackPolicies, importPolicies } from '../../../app/lib/guardrails/import-pack.ts';
import { PACK_PREVIEWS, AVAILABLE_PACKS } from '../../../app/lib/policyPackPreviews.ts';
import { POLICY_MODE_CATALOG, AVAILABLE_MODES } from '../../../app/lib/policy-modes/catalog.ts';
import { describeAction } from '../../../app/lib/plain-language/index.ts';
import { shortListTier, isShortListLine, parseRules } from '../../../app/lib/guardrails/short-list.ts';
import { decompilePolicyForm, compilePolicyPayload } from '../../../app/policies/lib/policyFormModel.js';
import { expandVerdicts, stopCandidates, compareCandidates, stopModeBeforeRecipe } from '../../../app/lib/stops/choose.js';

/** The pack seedCatastrophePack installs: every fresh install and hosted trial. */
export const DEFAULT_PACK_ID = 'catastrophe-only';

export const HOOK_FILE = 'hooks/dashclaw_pretool.py';
export const EVALUATOR_FILE = 'app/lib/guard/evaluate.ts';

const INTERRUPTING = new Set(['require_approval', 'block']);

/** True for the two decisions that stop a tool call. */
export function isStop(decision) {
  return INTERRUPTING.has(decision);
}

// ---------------------------------------------------------------------------
// In-memory database
// ---------------------------------------------------------------------------

function splitTopLevel(list) {
  const parts = [];
  let depth = 0;
  let quote = false;
  let current = '';
  for (const ch of list) {
    if (ch === "'") quote = !quote;
    if (!quote && ch === '(') depth += 1;
    if (!quote && ch === ')') depth -= 1;
    if (!quote && depth === 0 && ch === ',') {
      parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function resolveToken(token, values) {
  const placeholder = /^\$(\d+)$/.exec(token);
  if (placeholder) return values[Number(placeholder[1]) - 1];
  if (/^-?\d+$/.test(token)) return Number(token);
  if (/^null$/i.test(token)) return null;
  const quoted = /^'(.*)'$/.exec(token);
  if (quoted) return quoted[1];
  throw new Error(`[stops harness] cannot read SQL value "${token}"`);
}

const EXECUTION_POLICY_TYPES = new Set(['hard_deny', 'execution_profile']);

/** loadOrgPolicies in app/lib/guard/caches.ts, with whitespace collapsed. */
const GUARD_POLICY_READ = [
  'SELECT id, name, policy_type, rules, agent_ids, created_at,',
  "CASE WHEN policy_type IN ('hard_deny', 'execution_profile') THEN",
  "encode(sha256(convert_to(jsonb_build_array(id, policy_type, rules, agent_ids)::text, 'UTF8')), 'hex')",
  'END AS execution_policy_version',
  'FROM guard_policies WHERE org_id = $1 AND active = 1',
].join(' ');

function unexpected(query) {
  return new Error(`[stops harness] unexpected SQL, the harness needs updating: ${query.slice(0, 160)}`);
}

/**
 * A postgres-tag-shaped client backed by one in-memory guard_policies table.
 * Supports exactly the statements the pack installers and the guard issue.
 */
export function createMemoryDb() {
  const policies = [];

  function insertPolicy(query, values) {
    const match = /^INSERT INTO guard_policies \(([^)]+)\) VALUES \((.+)\)( RETURNING \*)?$/i.exec(query);
    if (!match) throw unexpected(query);
    const columns = match[1].split(',').map((c) => c.trim());
    const tokens = splitTopLevel(match[2]);
    if (columns.length !== tokens.length) throw unexpected(query);
    const row = { agent_ids: null };
    columns.forEach((column, i) => {
      row[column] = resolveToken(tokens[i], values);
    });
    if (policies.some((p) => p.org_id === row.org_id && p.name === row.name)) {
      // Same constraint the real table carries (guard_policies_org_name_unique).
      throw Object.assign(new Error('duplicate key value violates unique constraint "guard_policies_org_name_unique"'), { code: '23505' });
    }
    policies.push(row);
    return match[3] ? [{ ...row }] : [];
  }

  function selectPolicies(query, values) {
    const byName = /^SELECT id FROM guard_policies WHERE org_id = \$1 AND name = \$2( LIMIT 1)?$/i.exec(query);
    if (byName) {
      return policies
        .filter((p) => p.org_id === values[0] && p.name === values[1])
        .map((p) => ({ id: p.id }));
    }
    const active = /^SELECT (\*|id, name, policy_type, rules, agent_ids, created_at) FROM guard_policies WHERE org_id = \$1 AND active = 1( ORDER BY created_at DESC)?$/i.exec(query);
    if (active) {
      const rows = policies.filter((p) => p.org_id === values[0] && Number(p.active) === 1).map((p) => ({ ...p }));
      return active[2] ? rows.reverse() : rows;
    }
    // The guard's own policy read. The database fingerprints execution policies
    // (hard_deny, execution_profile) and returns NULL for every other type. No
    // pack ships one; if that changes this must compute the real fingerprint.
    if (query === GUARD_POLICY_READ) {
      return policies
        .filter((p) => p.org_id === values[0] && Number(p.active) === 1)
        .map((p) => {
          if (EXECUTION_POLICY_TYPES.has(p.policy_type)) {
            throw new Error(`[stops harness] ${p.policy_type} needs a policy fingerprint this harness does not compute`);
          }
          return { ...p, execution_policy_version: null };
        });
    }
    // PATCH /api/policies reads the stored row before it validates an edit.
    if (/^SELECT policy_type, rules, active FROM guard_policies WHERE id = \$1 AND org_id = \$2$/i.test(query)) {
      return policies
        .filter((p) => p.id === values[0] && p.org_id === values[1])
        .map((p) => ({ policy_type: p.policy_type, rules: p.rules, active: p.active }));
    }
    throw unexpected(query);
  }

  function updatePolicy(query, values) {
    // reactivateModePolicy: only reached when a mode is applied twice to one org.
    const reactivate = /^UPDATE guard_policies SET active = 1, policy_type = \$1, rules = \$2, updated_at = \$3 WHERE id = \$4 AND org_id = \$5 RETURNING \*$/i.exec(query);
    if (reactivate) {
      const row = policies.find((p) => p.id === values[3] && p.org_id === values[4]);
      if (!row) return [];
      Object.assign(row, { active: 1, policy_type: values[0], rules: values[1], updated_at: values[2] });
      return [{ ...row }];
    }
    // PATCH /api/policies: a SET list it builds from the fields in the request.
    const patch = /^UPDATE guard_policies SET (.+) WHERE id = \$1 AND org_id = \$2 RETURNING \*$/i.exec(query);
    if (!patch) throw unexpected(query);
    const changes = {};
    for (const assignment of patch[1].split(', ')) {
      const parts = /^(name|rules|policy_type|active|agent_ids|updated_at) = \$(\d+)$/.exec(assignment);
      if (!parts) throw unexpected(query);
      changes[parts[1]] = values[Number(parts[2]) - 1];
    }
    const row = policies.find((p) => p.id === values[0] && p.org_id === values[1]);
    if (!row) return [];
    Object.assign(row, changes);
    return [{ ...row }];
  }

  function run(text, values, discardOtherWrites) {
    const query = text.replace(/\s+/g, ' ').trim();
    if (/^INSERT INTO guard_policies\b/i.test(query)) return insertPolicy(query, values);
    if (/^UPDATE guard_policies\b/i.test(query)) return updatePolicy(query, values);
    if (/^(SELECT|WITH)\b/i.test(query)) {
      // The table a read is driven by: the first FROM that names a table
      // (a FROM that opens a subquery is skipped).
      const source = /\bFROM ([a-z_][a-z0-9_]*)/i.exec(query)?.[1]?.toLowerCase();
      if (source === 'guard_policies') return selectPolicies(query, values);
      // Every other table is empty on a newly created org, so a read driven
      // by one returns no rows, whatever it joins.
      return [];
    }
    // Any other write means the harness left its evaluate-only lane. The one
    // caller that opts out is the parity check against the real guard route,
    // which records its decision as the product does. Those rows are dropped.
    if (discardOtherWrites && !/\bguard_policies\b/i.test(query)) return [];
    throw unexpected(query);
  }

  function client(discardOtherWrites) {
    const sql = (strings, ...values) => {
      const text = String.raw({ raw: strings }, ...values.map((_, i) => `$${i + 1}`));
      try {
        return Promise.resolve(run(text, values, discardOtherWrites));
      } catch (err) {
        return Promise.reject(err);
      }
    };
    sql.query = async (text, params = []) => run(text, params, discardOtherWrites);
    return sql;
  }

  return {
    /** Strict client: any write outside guard_policies throws. */
    sql: client(false),
    /** Same table, for the real guard route. Its own record writes are dropped. */
    routeSql: client(true),
    /** Every row of one org, active or dormant, in insertion order. */
    rows: (orgId) => policies.filter((p) => p.org_id === orgId).map((p) => ({ ...p })),
    nameOf: (orgId, id) => policies.find((p) => p.org_id === orgId && p.id === id)?.name ?? id,
  };
}

// ---------------------------------------------------------------------------
// Packs
// ---------------------------------------------------------------------------

/**
 * Every pack the product offers, default first, then the gallery order, then
 * the policy modes. `summary` is the product's own description, unedited.
 */
export function listPacks() {
  const packs = [];
  const preview = (id) => PACK_PREVIEWS[id];
  if (!preview(DEFAULT_PACK_ID)) throw new Error(`default pack ${DEFAULT_PACK_ID} is not in PACK_PREVIEWS`);
  packs.push({ id: DEFAULT_PACK_ID, kind: 'pack', name: preview(DEFAULT_PACK_ID).name, isDefault: true, summary: preview(DEFAULT_PACK_ID).description });
  for (const id of AVAILABLE_PACKS) {
    if (id === DEFAULT_PACK_ID) continue;
    packs.push({ id, kind: 'pack', name: preview(id).name, isDefault: false, summary: preview(id).description });
  }
  for (const modeId of AVAILABLE_MODES) {
    const mode = POLICY_MODE_CATALOG[modeId];
    packs.push({ id: `mode:${modeId}`, kind: 'mode', name: mode.name, isDefault: false, summary: mode.description });
  }
  return packs;
}

async function patchPolicyThroughRoute(db, orgId, body) {
  const { PATCH } = await import('../../../app/api/policies/route.ts');
  const previous = globalThis.__dashclaw_sql;
  globalThis.__dashclaw_sql = db.sql;
  try {
    const response = await PATCH({
      headers: new Headers({ 'x-org-id': orgId, 'x-org-role': 'admin' }),
      json: async () => structuredClone(body),
    });
    const json = await response.json();
    return { ok: response.status === 200, status: response.status, error: json?.error ? String(json.error) : null };
  } finally {
    globalThis.__dashclaw_sql = previous;
  }
}

function listTier(row) {
  const rules = parseRules(row.rules);
  if (Number(row.active) !== 1) return 'OFF';
  if (!isShortListLine(row.policy_type, rules)) return 'WATCH_OFF_LIST';
  return shortListTier(row.policy_type, rules);
}

/**
 * Put one installed rule on the Short List as a hold, with the writes the
 * /policies screen makes. The form code is the product's own
 * (app/policies/lib/policyFormModel.js) and every write goes through the real
 * PATCH /api/policies handler, so its validation and the ten line cap apply.
 *
 *   'switch-on'    A rule whose type has no Watch tier installs off. The Short
 *                  List section lists it with an On button
 *                  (ShortListSection.tsx: patchPolicy(id, { active: true })).
 *   'edit-set-hold-tick-save'
 *                  Rule list, Edit. The editor loads the row into its form.
 *                  The person sets the rule's action to Require Approval,
 *                  ticks "Interrupts unattended runs (Short List)" and presses
 *                  Save changes (Ledger.tsx openEdit and handleSave).
 *   'edit-tick-save'
 *                  The same, for a rule of type warn_action_type. Its editor
 *                  has no action control, so the person only ticks the box and
 *                  saves. That puts the rule on the list, still as a warning.
 *   'hold-instead' A rule that is on the list but still in the WATCH tier gets
 *                  a "Hold instead" button there, which asks "Make it a hold?"
 *                  on the second press (ShortListSection.tsx promote).
 *
 * Returns { steps, tier, kind, rewrote, error }. `tier` is what the rule ended
 * up as: HOLD or BLOCK when it can now interrupt, anything else when it cannot.
 */
export async function promoteRuleThroughUi(db, orgId, ruleId) {
  const read = () => db.rows(orgId).find((row) => row.id === ruleId);
  const steps = [];
  let result = { ok: true, error: null };
  let row = read();
  if (!row) throw new Error(`no rule ${ruleId} in ${orgId}`);
  const before = parseRules(row.rules);
  const interrupts = () => ['HOLD', 'BLOCK'].includes(listTier(read()));

  if (Number(row.active) !== 1) {
    steps.push('switch-on');
    result = await patchPolicyThroughRoute(db, orgId, { id: ruleId, active: true });
  } else if (!interrupts()) {
    steps.push(row.policy_type === 'warn_action_type' ? 'edit-tick-save' : 'edit-set-hold-tick-save');
    const form = {
      ...decompilePolicyForm(row),
      action: 'require_approval',
      escalateAction: 'require_approval',
      enforcement: 'require_approval',
      shortList: true,
    };
    result = await patchPolicyThroughRoute(db, orgId, { id: ruleId, ...compilePolicyPayload(form) });
    row = read();
    if (result.ok && listTier(row) === 'WATCH') {
      steps.push('hold-instead');
      const rules = { ...parseRules(row.rules), action: 'require_approval', short_list: true };
      result = await patchPolicyThroughRoute(
        db,
        orgId,
        row.policy_type === 'rate_limit' ? { id: ruleId, rules } : { id: ruleId, policy_type: 'require_approval', rules },
      );
    }
  }
  const after = read();
  return {
    steps,
    tier: listTier(after),
    kind: ruleKind(after.policy_type, parseRules(after.rules)),
    rewrote: rewrittenKeys(before, parseRules(after.rules)),
    error: result.ok ? null : `${result.status} ${result.error || ''}`.trim(),
  };
}

// The keys a promotion is meant to change. Any other difference between the
// stored rule and the rule after the editor saved it is the editor rewriting
// the rule, and is recorded so a page never leans on it.
const PROMOTION_KEYS = new Set(['action', 'escalate_action', 'enforcement', 'short_list']);

function rewrittenKeys(before, after) {
  const same = (key) => JSON.stringify(before[key]) === JSON.stringify(after[key]);
  const keys = (source) => Object.keys(source).filter((key) => !PROMOTION_KEYS.has(key));
  return {
    dropped: keys(before).filter((key) => !(key in after)).sort(),
    changed: keys(before).filter((key) => key in after && !same(key)).sort(),
    added: keys(after).filter((key) => !(key in before)).sort(),
  };
}

async function applyModeThroughRoute(db, orgId, modeId) {
  // The demotion a mode goes through lives in the route handler, so the
  // handler itself is called. getSql() returns globalThis.__dashclaw_sql when
  // it is set (app/lib/db.ts), which is how the in-memory table gets in.
  const { POST } = await import('../../../app/api/policies/modes/import/route.ts');
  const previous = globalThis.__dashclaw_sql;
  globalThis.__dashclaw_sql = db.sql;
  try {
    const response = await POST({
      headers: new Headers({ 'x-org-id': orgId, 'x-org-role': 'admin' }),
      json: async () => ({ mode_id: modeId }),
    });
    const body = await response.json();
    if (response.status !== 201) throw new Error(`mode import answered ${response.status}: ${JSON.stringify(body)}`);
    return body;
  } finally {
    globalThis.__dashclaw_sql = previous;
  }
}

function summarizeInstall(db, orgId) {
  const rows = db.rows(orgId);
  return {
    lines: rows.length,
    active: rows.filter((r) => Number(r.active) === 1).length,
    dormant: rows.filter((r) => Number(r.active) !== 1).length,
  };
}

/**
 * Install one pack into an empty org the way the product installs it.
 *
 * `variant`:
 *   'installed'    what a click on Install (or org birth, for the default) leaves behind.
 *   'short_listed' the same install, then every rule of the pack is put on the
 *                  Short List as a hold with the writes the /policies screen
 *                  makes (promoteRuleThroughUi). Packs only, not modes.
 *
 * Returns { orgId, install, promotions } or throws. The caller decides what a
 * throw means. `promotions` maps rule name to { steps, tier, error }.
 */
export async function installPack(db, pack, variant = 'installed', only = null) {
  const tag = only === null ? variant : `only_${only}`;
  const orgId = `org_stops_${tag}_${pack.id}`.replace(/[^a-z0-9]+/gi, '_');
  if (db.rows(orgId).length > 0) throw new Error(`org ${orgId} already holds policies`);

  if (pack.kind === 'mode') {
    if (variant !== 'installed') throw new Error('the Short List variant is computed for packs only');
    const body = await applyModeThroughRoute(db, orgId, pack.id.slice('mode:'.length));
    if (body.errors?.length) throw new Error(`mode import errors: ${body.errors.join('; ')}`);
  } else if (pack.id === DEFAULT_PACK_ID) {
    await seedCatastrophePack(db.sql, orgId);
  } else {
    const result = await importPolicies(db.sql, orgId, await loadPackPolicies(pack.id));
    if (result.errors.length) throw new Error(`pack import errors: ${result.errors.join('; ')}`);
  }

  const promotions = {};
  if (variant === 'short_listed') {
    for (const row of db.rows(orgId)) {
      if (only !== null && row.name !== only) continue;
      promotions[row.name] = await promoteRuleThroughUi(db, orgId, row.id);
    }
    if (only !== null && !promotions[only]) throw new Error(`pack ${pack.id} has no rule named "${only}"`);
  }
  return { orgId, install: summarizeInstall(db, orgId), promotions };
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

/**
 * One hook context through the steps POST /api/guard runs, in the route's
 * order, then evaluateGuard. Left out: the org rate limit, the idempotency
 * replay (harness contexts carry no idempotency_key), and everything after the
 * verdict (the action record, the execution claim). evaluateGuard runs with
 * simulate: true, which skips the audit write and the passes that only act on
 * state a new org does not have (webhook policies, an external verdict
 * provider, operator grants, plan grants).
 *
 * Returns the contract's Verdict fields, without `pack`.
 */
export async function evaluateHookContext(db, orgId, hookContext) {
  // Code that reaches for the process database instead of the one it was
  // handed gets the in-memory table too. A real database is never touched.
  const previous = globalThis.__dashclaw_sql;
  globalThis.__dashclaw_sql = db.sql;
  try {
    return await evaluateOnce(db, orgId, hookContext);
  } finally {
    globalThis.__dashclaw_sql = previous;
  }
}

async function evaluateOnce(db, orgId, hookContext) {
  const body = structuredClone(hookContext);
  const { valid, data, errors } = validateGuardInput(body);
  if (!valid) throw new Error(`guard input failed validation: ${errors.join('; ')}`);

  data.harness_session_id = boundedIdField(body?.harness_session_id);
  data.subagent_uuid = boundedIdField(body?.subagent_uuid);
  data.containment_instance = boundedIdField(body?.containment_instance);
  data.enforcement_mode = enforcementModeField(body?.enforcement_mode);
  const stated = statedConfidence(body?.confidence);
  if (stated === undefined) delete data.confidence;
  else data.confidence = stated;

  const goalText = data.declared_goal || '';
  if (goalText) {
    const injectionScan = scanForPromptInjection(goalText);
    if (injectionScan.recommendation === 'block') {
      // The route answers HTTP 400 here and never evaluates. The catalog must
      // not contain such a run: there would be no evaluator verdict to show.
      throw new Error('the guard route rejects this declared_goal as prompt injection before evaluating it');
    }
  }

  await resolveAgentIdentity({ headers: new Headers() }, data, db.sql);

  if (data.content) {
    const scan = scanSensitiveData(data.content);
    if (!scan.clean) {
      const general = await getSettings(db.sql, orgId, { category: 'general' });
      const blockOn = general.some((s) => s.key === 'DASHCLAW_AUTOSCAN_BLOCK' && String(s.value).toLowerCase() === 'true');
      if (blockOn) {
        return { decision: 'block', riskScore: 0, matchedPolicies: [], reasons: ['Secret or credential detected in outbound content'] };
      }
    }
  }

  const result = await evaluateGuard(orgId, data, db.sql, { includeSignals: false, computeSignals: null, simulate: true });
  // A guard that errors or runs out of time answers with its fail closed
  // decision. That is not a verdict on the command, so it must never be stored
  // as one.
  if (result.degraded) {
    throw new Error(`the guard did not finish evaluating, so there is no verdict: ${[...(result.reasons || []), ...(result.warnings || [])].join('; ')}`);
  }
  return {
    decision: result.decision,
    riskScore: result.risk_score,
    matchedPolicies: (result.matched_policies || []).map((id) => db.nameOf(orgId, id)),
    reasons: [...(result.reasons || [])],
  };
}

/** The plain language sentence the /approvals card shows for this action. */
export function describeHookContext(hookContext, riskScore) {
  const plain = describeAction({
    action_type: hookContext.action_type ?? null,
    declared_goal: hookContext.declared_goal ?? null,
    risk_score: riskScore,
    target: hookContext.target ?? null,
    intel: hookContext.intel ?? null,
  });
  if (!plain || plain.confidence === 'unknown') return null;
  return { headline: plain.headline, confidence: plain.confidence };
}

/**
 * Install every pack and return the ones that loaded plus the ones that did
 * not. `loaded` entries: { pack, orgId, install, shortListed: { orgId, install } | null }.
 */
export async function installAllPacks(db) {
  const loaded = [];
  const skippedPacks = [];
  for (const pack of listPacks()) {
    let installed;
    try {
      installed = await installPack(db, pack, 'installed');
    } catch (err) {
      skippedPacks.push({ id: pack.id, reason: String(err?.message || err) });
      continue;
    }
    if (installed.install.lines === 0) {
      skippedPacks.push({ id: pack.id, reason: 'the importer produced no policy rows for this pack' });
      continue;
    }
    let shortListed = null;
    if (pack.kind === 'pack' && !pack.isDefault) {
      try {
        shortListed = await installPack(db, pack, 'short_listed');
      } catch (err) {
        shortListed = { error: String(err?.message || err) };
      }
    }
    loaded.push({ pack, ...installed, shortListed });
  }
  return { loaded, skippedPacks };
}

// ---------------------------------------------------------------------------
// Whole catalog
// ---------------------------------------------------------------------------

function interruptingLines(db, orgId) {
  return db
    .rows(orgId)
    .filter((row) => Number(row.active) === 1)
    .filter((row) => shortListTier(row.policy_type, parseRules(row.rules)) !== 'WATCH').length;
}

/**
 * How a rule decides what it applies to, read from its stored type and rules:
 *   'named'      it lists action types, paths or evidence flags
 *   'threshold'  it fires on the risk score alone
 *   'other'      anything else (role envelopes, test status gates, rate limits)
 */
function ruleKind(policyType, rules) {
  if (policyType === 'risk_threshold') {
    return Array.isArray(rules.only_evidence_flags) && rules.only_evidence_flags.length > 0 ? 'named' : 'threshold';
  }
  if (['require_approval', 'block_action_type', 'warn_action_type', 'protected_path'].includes(policyType)) return 'named';
  return 'other';
}

export function describePromotion(promotion) {
  const { dropped, changed, added } = promotion.rewrote;
  return {
    steps: promotion.steps,
    tier: promotion.tier,
    kind: promotion.kind,
    exact: !promotion.error && dropped.length + changed.length + added.length === 0,
    rewrote: promotion.rewrote,
    error: promotion.error,
  };
}

function describeRules(db, orgId, shortListed) {
  return db.rows(orgId).map((row) => {
    const promotion = shortListed?.promotions?.[row.name] || null;
    return {
      name: row.name,
      // As the product installed it.
      type: row.policy_type,
      active: Number(row.active) === 1,
      tier: listTier(row),
      kind: ruleKind(row.policy_type, parseRules(row.rules)),
      // What it took on the /policies screen to make it a hold, where it ended
      // up, and what else the editor changed in the rule on the way. `exact`
      // is true when the promotion changed nothing but the decision and the
      // Short List flag. null for the default pack and for policy modes.
      promotion: promotion ? describePromotion(promotion) : null,
    };
  });
}

/** The `packs` array of the generated file, from the result of installAllPacks. */
export function describeLoadedPacks(db, loaded) {
  return loaded.map(({ pack, orgId, install, shortListed }) => ({
    id: pack.id,
    name: pack.name,
    isDefault: pack.isDefault,
    summary: pack.summary,
    kind: pack.kind,
    // What the install left in the org: every line, the active ones, the ones
    // parked dormant, and how many of the active ones can interrupt an agent.
    install: { ...install, interrupting: interruptingLines(db, orgId) },
    shortListedInstall: shortListed?.orgId
      ? { ...shortListed.install, interrupting: interruptingLines(db, shortListed.orgId) }
      : null,
    rules: describeRules(db, orgId, shortListed),
  }));
}

/**
 * The exact state a /stops page describes for an entry that nothing stops as
 * installed: one pack installed, and ONE of its rules put on the Short List
 * with the /policies controls. Every other rule of the pack stays as
 * installed. Every candidate (pack, rule) is really run, on the headline call
 * and on the safe twin, and the best one that stops the headline is kept.
 *
 * Returns { [entry slug]: { pack, rule, steps, exact, headline, safeTwin } }.
 * An entry with no recipe is one no single rule stops.
 */
export async function buildRecipes(db, loaded, packs, entries, runs, hookContexts) {
  const packById = new Map(loaded.map((entry) => [entry.pack.id, entry.pack]));
  const orgs = new Map();
  const recipes = {};
  for (const entry of entries) {
    const headlineRun = entry.runs[0];
    const headline = expandVerdicts(runs[headlineRun.id].verdicts);
    if (stopModeBeforeRecipe(packs, headline) !== 'short-list') continue;
    const tried = [];
    for (const candidate of stopCandidates(packs, headline, 'shortListed')) {
      if (!candidate.rule) continue;
      const key = `${candidate.pack}|${candidate.rule.name}`;
      if (!orgs.has(key)) {
        orgs.set(key, await installPack(db, packById.get(candidate.pack), 'short_listed', candidate.rule.name));
      }
      const { orgId, promotions } = orgs.get(key);
      const verdict = await evaluateHookContext(db, orgId, hookContexts[headlineRun.id]);
      if (!isStop(verdict.decision)) continue;
      const safeTwin = entry.safeTwinRun ? await evaluateHookContext(db, orgId, hookContexts[entry.safeTwinRun.id]) : null;
      tried.push({
        ...candidate,
        twinStopped: Boolean(safeTwin && isStop(safeTwin.decision)),
        recipe: {
          pack: candidate.pack,
          rule: candidate.rule.name,
          steps: promotions[candidate.rule.name].steps,
          exact: describePromotion(promotions[candidate.rule.name]).exact,
          headline: verdict,
          safeTwin,
        },
      });
    }
    tried.sort(compareCandidates);
    if (tried.length === 0) continue;
    recipes[entry.slug] = {
      ...tried[0].recipe,
      // Every single rule recipe that stops the headline call, best first.
      options: tried.map(({ recipe }) => ({
        pack: recipe.pack,
        rule: recipe.rule,
        steps: recipe.steps,
        exact: recipe.exact,
        decision: recipe.headline.decision,
        safeTwinDecision: recipe.safeTwin ? recipe.safeTwin.decision : null,
      })),
    };
  }
  return recipes;
}

/**
 * Stored in place of a `whenShortListed` verdict that is identical to the
 * installed one. Most are, and writing each twice doubled the generated file.
 * app/lib/stops/index.js expands it back.
 */
export const SAME_AS_INSTALLED = 'same';

/**
 * Every run through every loaded pack.
 * `hookContexts` maps run id to the guard context the real hook built for it.
 * Returns the `runs` object of the generated file.
 */
export async function evaluateRuns(db, loaded, runs, hookContexts) {
  const out = {};
  for (const run of runs) {
    const context = hookContexts[run.id];
    if (!context) throw new Error(`no hook context for run "${run.id}"`);
    const verdicts = [];
    for (const entry of loaded) {
      const verdict = await evaluateHookContext(db, entry.orgId, context);
      let whenShortListed = null;
      if (entry.shortListed?.orgId) {
        const optedIn = await evaluateHookContext(db, entry.shortListed.orgId, context);
        whenShortListed = JSON.stringify(optedIn) === JSON.stringify(verdict) ? SAME_AS_INSTALLED : optedIn;
      }
      verdicts.push({ pack: entry.pack.id, ...verdict, whenShortListed });
    }
    const defaultVerdict = verdicts.find((v, i) => loaded[i].pack.isDefault);
    out[run.id] = {
      tool: run.tool,
      input: run.input,
      hook: {
        actionType: context.action_type,
        riskScore: context.risk_score,
        declaredGoal: context.declared_goal,
      },
      plain: describeHookContext(context, defaultVerdict.riskScore),
      verdicts,
    };
  }
  return out;
}
