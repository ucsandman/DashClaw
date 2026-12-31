// app/lib/setup/catastrophe-pack.mjs
//
// Seeds the "catastrophe-only" policy pack — the default guardrails for every
// newly-created self-hosted org. Plain .mjs so scripts/auto-migrate.mjs (run
// via bare `node`, cannot import .ts) can call it at org birth.
//
// The naming formula (`policy.description || policy.id`) is byte-identical to
// importPolicies() (app/lib/guardrails/import-pack.ts) and the standalone seed
// script, so a later UI import of the same pack SKIPS the seeded rows by name
// instead of duplicating them. Do NOT import from app/lib/**/*.ts or `@/`.

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import * as jsYaml from 'js-yaml';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Resolved relative to THIS module, never process.cwd() — auto-migrate may run
// from anywhere (Vercel buildCommand, `dashclaw up`, `npm run db:migrate`).
const PACK_PATH = join(
  __dirname,
  '..',
  'guardrails',
  'packs',
  'catastrophe-only',
  'policies.yml',
);

/** Parse the catastrophe-only pack's policies.yml. */
export function loadCatastrophePackPolicies() {
  const doc = jsYaml.load(readFileSync(PACK_PATH, 'utf-8'));
  return (doc && doc.policies) || [];
}

/**
 * Seed the catastrophe-only pack into `orgId`. Idempotent per policy name:
 * skips any policy whose name already exists (second-layer defence; the caller
 * gates on org creation). Returns { imported, skipped }.
 * @param {(strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown[]>} sql postgres.js tag
 * @param {string} orgId
 */
export async function seedCatastrophePack(sql, orgId) {
  const policies = loadCatastrophePackPolicies();
  let imported = 0;
  let skipped = 0;

  for (const policy of policies) {
    const name = policy.description || policy.id;
    const existing = await sql`
      SELECT id FROM guard_policies
      WHERE org_id = ${orgId} AND name = ${name}
      LIMIT 1
    `;

    if (existing.length > 0) {
      skipped += 1;
      continue;
    }

    const id = `gp_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
    const now = new Date().toISOString();
    const rules = JSON.stringify(policy.rules);

    await sql`
      INSERT INTO guard_policies (id, org_id, name, policy_type, rules, active, created_at, updated_at)
      VALUES (${id}, ${orgId}, ${name}, ${policy.policy_type}, ${rules}, 1, ${now}, ${now})
    `;
    imported += 1;
  }

  // The org was born with every line, so one it deletes later stays deleted.
  // Not worth failing for: without the note, a line deleted before the next deploy comes back once.
  try {
    await writeSeededLines(sql, orgId, new Set([...(await readSeededLines(sql, orgId)), ...LATE_ADDED_LINE_IDS]));
  } catch { /* the lines themselves are in */ }
  return { imported, skipped };
}

// Rows seeded by the pre-2026-08-21 packs carried `action: block` on the
// risk-100 line. Nothing in the default packs refuses outright any more — the
// runtime cannot tell "wipe the disk" from "ship the site" at score 100, so it
// holds for the human instead (a Vercel deploy was being refused). Flip every
// seeded row still on the old shape, by its seeded name, in place: the policy
// keeps its id, so grants/decisions that reference it stay attached.
const BLOCK_TO_HOLD = [
  ['Catastrophe Pack — Block Mass-Destructive Operations', 'Catastrophe Pack — Hold Mass-Destructive Operations for Approval'],
  ['Claude Code Starter — Block Mass-Destructive Operations', 'Claude Code Starter — Hold Mass-Destructive Operations for Approval'],
];

/**
 * Re-point already-seeded "Block Mass-Destructive" rows at require_approval.
 * Idempotent (matches the old name only); touches every org. Returns the
 * number of rows flipped.
 * @param {(strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown[]>} sql postgres.js tag
 */
export async function holdMassDestructive(sql) {
  let updated = 0;
  const now = new Date().toISOString();
  for (const [oldName, newName] of BLOCK_TO_HOLD) {
    const rows = await sql`
      UPDATE guard_policies
      SET name = ${newName},
          rules = (rules::jsonb || '{"action":"require_approval"}'::jsonb)::text,
          updated_at = ${now}
      WHERE name = ${oldName}
      RETURNING id
    `;
    updated += rows.length;
  }
  return updated;
}

// A pack line added after an org was seeded never reaches that org: seeding
// runs at org birth only. The real-money line (2026-09-04) has to land in
// every org that carries the pack, so it is seeded by name into each org that
// already holds the pack's mass-destructive line. Each line is added to an org
// ONCE: what was added is remembered in the org's settings, so a line an
// operator later deletes or renames stays that way on every later deploy. An
// org that deleted the real-money line before this memory existed (2026-12-29)
// gets it back one last time.
const PACK_ANCHOR_LINE = 'Catastrophe Pack — Hold Mass-Destructive Operations for Approval';
// 2026-12-29: the four lines that hold on what the guard engine read the act
// to DO (`effect_<kind>` flags). An org seeded before them keeps holding only
// what the regex classifier recognises, so they arrive here too. THIS CHANGES
// BEHAVIOUR FOR EXISTING INSTALLS: after the next migrate, destructive
// database / cloud / git commands, secrets leaving, guard tampering and
// unreadable code are held for approval where they ran before. The Short
// List cap (10) is not checked here, as it was not for the spend line: an org
// that already has interrupting lines of its own can end up above the cap
// until the operator removes or switches off a line.
const LATE_ADDED_LINE_IDS = [
  'hold_real_money_spend',
  'hold_database_cloud_git_destruction',
  'hold_secrets_leaving',
  'hold_guard_tamper_persist_system',
  'hold_unreadable_code',
];

// Which late-added lines an org already received: a JSON list of pack line ids,
// written only here. Not a key the settings API accepts, so no caller can set it.
const SEEDED_LINES_KEY = 'CATASTROPHE_PACK_SEEDED_LINES';

/** The remembered line ids. Unreadable means none: a line is then added again rather than lost. */
async function readSeededLines(sql, orgId) {
  try {
    const rows = await sql`
      SELECT value FROM settings WHERE org_id = ${orgId} AND key = ${SEEDED_LINES_KEY} AND agent_id IS NULL
    `;
    const ids = JSON.parse(rows[0]?.value ?? '[]');
    return new Set(Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : []);
  } catch {
    return new Set();
  }
}

async function writeSeededLines(sql, orgId, ids) {
  const value = JSON.stringify([...ids].sort());
  await sql`
    INSERT INTO settings (org_id, agent_id, key, value, category, encrypted, updated_at)
    VALUES (${orgId}, ${null}, ${SEEDED_LINES_KEY}, ${value}, 'system', false, NOW())
    ON CONFLICT (org_id, COALESCE(agent_id, ''), key) DO UPDATE SET value = ${value}, updated_at = NOW()
  `;
}

/**
 * Seed pack lines added after the pack shipped into every org that already
 * carries the pack, each line once per org. An org that switched the pack's
 * first line off gets them switched off. Returns the number of rows inserted.
 * @param {(strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown[]>} sql postgres.js tag
 */
export async function seedLateAddedPackLines(sql) {
  if (typeof sql.begin !== 'function') return addLatePackLines(sql);
  // Two deploys can run this at once: the second waits, then finds nothing to add.
  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('dashclaw:catastrophe-pack'))`;
    return addLatePackLines(tx);
  });
}

async function addLatePackLines(sql) {
  const policies = loadCatastrophePackPolicies().filter((p) => LATE_ADDED_LINE_IDS.includes(p.id));
  if (policies.length === 0) return 0;
  const orgs = await sql`
    SELECT org_id, MAX(active) AS active FROM guard_policies WHERE name = ${PACK_ANCHOR_LINE} GROUP BY org_id
  `;
  let inserted = 0;
  for (const { org_id: orgId, active } of orgs) {
    const seeded = await readSeededLines(sql, orgId);
    const known = seeded.size;
    for (const policy of policies) {
      if (seeded.has(policy.id)) continue;
      const name = policy.description || policy.id;
      const existing = await sql`
        SELECT id FROM guard_policies WHERE org_id = ${orgId} AND name = ${name} LIMIT 1
      `;
      if (existing.length === 0) {
        const id = `gp_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
        const now = new Date().toISOString();
        const rules = JSON.stringify(policy.rules);
        await sql`
          INSERT INTO guard_policies (id, org_id, name, policy_type, rules, active, created_at, updated_at)
          VALUES (${id}, ${orgId}, ${name}, ${policy.policy_type}, ${rules}, ${Number(active) === 0 ? 0 : 1}, ${now}, ${now})
        `;
        inserted += 1;
      }
      seeded.add(policy.id);
    }
    if (seeded.size > known) await writeSeededLines(sql, orgId, seeded);
  }
  return inserted;
}

// The mass-destructive line keys on the classifier's `protected_target` flag,
// not on the score (2026-08-21): risk saturates at 100 for `cat .env.example`
// or a heredoc line containing `dd `, and the bare threshold held every one of
// them. Seeded rows that predate the flag gate get it added in place (same id,
// grants/decisions stay attached); rows an operator already tuned are left
// alone because the merge only fires when the key is absent.
const FLAG_GATED_LINES = BLOCK_TO_HOLD.map(([, newName]) => newName);

/**
 * Add `only_evidence_flags: ["protected_target"]` to every seeded
 * "Hold Mass-Destructive" row that does not carry the key yet. Idempotent;
 * touches every org. Returns the number of rows updated.
 * @param {(strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown[]>} sql postgres.js tag
 */
export async function gateMassDestructiveOnEvidence(sql) {
  let updated = 0;
  const now = new Date().toISOString();
  for (const name of FLAG_GATED_LINES) {
    const rows = await sql`
      UPDATE guard_policies
      SET rules = (rules::jsonb || '{"only_evidence_flags":["protected_target"]}'::jsonb)::text,
          updated_at = ${now}
      WHERE name = ${name}
        AND NOT (rules::jsonb ? 'only_evidence_flags')
      RETURNING id
    `;
    updated += rows.length;
  }
  return updated;
}

// 2026-12-29: two seeded lines changed their KEY, not their name. The
// mass-destructive line now fires on the engine's filesystem and disk effects
// at any score, with `protected_target` kept as the fallback for an act the
// engine could not read; the real-money line also fires on `effect_spend`,
// at any score. A stored row is re-keyed in place (same id, grants and
// decisions stay attached) ONLY when its WHOLE rules object is one this pack
// shipped. A row an operator touched in any way is left alone: with the action
// set to `block`, say, a re-key would make it refuse at every score where it
// used to refuse only at 100. The new values are read from policies.yml so the
// two can never drift.
const EFFECT_REKEYED_LINES = [
  {
    id: 'hold_mass_destructive',
    shipped: [
      { threshold: 100, action: 'require_approval', only_evidence_flags: ['protected_target'], except_git_push: { force: true }, short_list: true },
      // Seeded before 2026-08-20, then flipped and gated by the two steps above.
      { threshold: 100, action: 'require_approval', only_evidence_flags: ['protected_target'] },
    ],
  },
  {
    id: 'hold_real_money_spend',
    shipped: [{ threshold: 70, action: 'require_approval', ungrantable: true, only_evidence_flags: ['spend'], short_list: true }],
  },
];

/**
 * Re-key the seeded mass-destructive and real-money lines onto the engine's
 * effect flags, in every org, when the stored rule is exactly a shipped one.
 * Idempotent. Returns the number of rows updated.
 * @param {(strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown[]>} sql postgres.js tag
 */
export async function keyPackLinesOnEffects(sql) {
  const byId = new Map(loadCatastrophePackPolicies().map((p) => [p.id, p]));
  let updated = 0;
  const now = new Date().toISOString();
  for (const line of EFFECT_REKEYED_LINES) {
    const policy = byId.get(line.id);
    if (!policy || !policy.rules || !Array.isArray(policy.rules.only_evidence_flags)) continue;
    const name = policy.description || policy.id;
    const patch = JSON.stringify({
      threshold: policy.rules.threshold,
      only_evidence_flags: policy.rules.only_evidence_flags,
    });
    for (const shape of line.shipped) {
      const shipped = JSON.stringify(shape);
      // `::text::jsonb`, never `::jsonb` alone: postgres.js encodes a parameter it
      // sees cast to jsonb as JSON itself, so the text would arrive as one quoted
      // JSON string, match nothing and (in the merge) corrupt the rule.
      const rows = await sql`
        UPDATE guard_policies
        SET rules = ((rules::jsonb - 'except_git_push') || ${patch}::text::jsonb)::text,
            updated_at = ${now}
        WHERE name = ${name}
          AND rules::jsonb = ${shipped}::text::jsonb
        RETURNING id
      `;
      updated += rows.length;
    }
  }
  return updated;
}
