export const dynamic = 'force-dynamic';
export const revalidate = 0;

import { NextResponse } from 'next/server';
import { getSql } from '../../../lib/db';
import { getOrgId, getOrgRole, getUserId } from '../../../lib/org';
import { findPolicyByName } from '../../../lib/repositories/guardrails.repository';
import { loadPackPolicies, importPolicies } from '../../../lib/guardrails/import-pack';
import { inferPolicyType, AVAILABLE_PACKS } from '../../../lib/policyPackPreviews';
import { applyRepoPack } from '../../../lib/repo-pack/apply';

const VALID_PACKS = AVAILABLE_PACKS;

/**
 * POST /api/policies/import — Import a policy pack or raw YAML
 * Body: { pack: string } OR { yaml: string }
 *
 * OR { repo_pack: { root_hash, policies: [{ name, policy_type, rules }] } }
 *   The owner's "Turn on this pack" for a pack written from their repository
 *   (/policies/packs). Unlike a static pack, a repository's rows are rewritten
 *   as the repository changes: rows that repository wrote before (same name
 *   and the same `rules._repo` marker) are UPDATED in place, never skipped by
 *   name. The rows must be the stored proposal's (409 STALE_REPO_PACK
 *   otherwise), the Short List cap is checked before anything is written (409
 *   SHORT_LIST_FULL names the lines to turn off), and the stored proposal is
 *   marked applied.
 */
export async function POST(request: Request) {
  try {
    const sql = getSql();
    const orgId = getOrgId(request);
    const role = getOrgRole(request);

    if (role !== 'admin') {
      return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
    }

    const body = await request.json();
    const { pack, yaml: rawYaml } = body;

    if (body.repo_pack !== undefined) {
      const outcome = await applyRepoPack(sql, orgId, body.repo_pack, getUserId(request) || null);
      return NextResponse.json(outcome.body, { status: outcome.status });
    }

    if (!pack && !rawYaml) {
      return NextResponse.json({ error: 'Either pack or yaml is required' }, { status: 400 });
    }

    let policies;

    if (pack) {
      if (!VALID_PACKS.includes(pack)) {
        return NextResponse.json({ error: `Invalid pack. Choose from: ${VALID_PACKS.join(', ')}` }, { status: 400 });
      }

      // Load the pack's policies.yml (extracted lib — shared with trial seeding)
      try {
        policies = await loadPackPolicies(pack);
      } catch {
        return NextResponse.json({ error: `Pack file not found: ${pack}` }, { status: 404 });
      }
    } else {
      // Parse raw YAML
      const jsYaml = await import('js-yaml');
      const doc = jsYaml.load(rawYaml) as { policies?: unknown[] };
      policies = doc.policies || [];
    }

    const url = new URL(request.url);
    const preview = url.searchParams.get('preview') === 'true';

    if (preview) {
      const previewPolicies = [];
      for (const policy of policies as Array<Record<string, unknown>>) {
        const name = (policy.description || policy.id) as string;
        const policyType = inferPolicyType(policy);
        const existing = await findPolicyByName(sql, orgId, name);
        previewPolicies.push({
          name,
          policy_type: policyType,
          rules: policy.rules ? JSON.stringify(policy.rules) : JSON.stringify(policy.rule || {}),
          conflict: existing.length > 0,
          conflict_reason: existing.length > 0 ? 'Policy with this name already exists' : undefined,
        });
      }
      return NextResponse.json({
        preview: true,
        would_create: previewPolicies.filter(p => !p.conflict).length,
        would_skip: previewPolicies.filter(p => p.conflict).length,
        policies: previewPolicies,
      });
    }

    const { imported, skipped, errors, watched, short_listed, dormant } = await importPolicies(
      sql, orgId, policies as Array<Record<string, unknown>>,
    );

    return NextResponse.json({
      imported: imported.length,
      skipped: skipped.length,
      skipped_names: skipped,
      // Bucket split for the install banner (Short List, spec 2.3): `watched`
      // rules record and never interrupt; `short_listed` rules kept their
      // interrupting action because the pack opted them in and a slot was free.
      watched,
      short_listed,
      // Rules installed dormant (active = 0) because their type has no Watch
      // tier; a human promotes them from /policies.
      dormant,
      errors,
      policies: imported,
    }, { status: 201 });
  } catch (err) {
    console.error('[POLICIES/IMPORT] POST error:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
