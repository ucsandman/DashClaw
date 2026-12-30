export const dynamic = 'force-dynamic';
export const revalidate = 0;

import { NextResponse } from 'next/server';
import { randomUUID } from 'node:crypto';
import { getOrgId, getOrgRole, getUserId } from '../../../lib/org';
import { getSql } from '../../../lib/db';
import { apiErrorResponse } from '../../../lib/apiErrors';
import { generatePolicies } from '../../../lib/policy-generator';
import { insertPolicy } from '../../../lib/repositories/guardrails.repository';
import { checkPrincipalRateLimit } from '../../../lib/org-rate-limit';
import { hasWatchTier, parseRules, toWatchTier, watchPolicyType } from '../../../lib/guardrails/short-list';

const MAX_INPUT_LENGTH = 5000;

// A digest is profiled and replayed on this server, seconds of work, and any
// member may send one. The hook looks at a checkout at most once an hour and
// sends only what changed, so this leaves room for a team that shares one key.
const REPO_DIGESTS_PER_HOUR = 30;
const HOUR_MS = 60 * 60 * 1000;

/**
 * POST /api/policies/generate
 *
 * Generate guard policies from natural language input.
 * Body: { input_text: string, dry_run?: boolean (default true), answers?: [{ id, value }] }
 *
 * dry_run=true: Returns { drafts, assumptions, clarifications, warnings, input_hash }.
 * dry_run=false: Creates the drafts in the database (admin only).
 *
 * Generate a pack from a REPOSITORY instead of from a sentence
 * (docs/superpowers/specs/2026-12-29-repo-pack-generator.md):
 * Body: { repo_digest: RepoDigest, replay_bodies?: guard request bodies[] }
 *   The SessionStart hook (hooks/dashclaw_repo_pack.py) posts the facts it
 *   collected. The server writes a pack, replays it on the recorded calls, and
 *   stores ONE proposal per org and checkout. Returns { repo_pack }. Open to
 *   any org member, like a dry run: a proposal never creates or changes a
 *   policy. The owner turns it on from /policies/packs
 *   (POST /api/policies/import, admin). At most 30 per API key or user and
 *   hour (429 with Retry-After), and at most 400 files of 48 KB of text (413).
 * Body: { repo_pack: { root_hash, status: 'dismissed' | 'proposed', pack_hash? } }
 *   The owner's "Not now" and "Show it again" on that card (admin only).
 *   `pack_hash` is the one the pack was read with: 409 when a newer pack
 *   replaced it, so an answer never lands on a pack nobody has read.
 * Body: { repo_pack: { root_hash, choices: { ship_pushes: 'ask' | 'record' }, pack_hash? } }
 *   Stop pushes to a branch that deploys, or only record them (admin only).
 *   Kept for the checkout when its pack is written again. Changes the proposal,
 *   never a policy that is on.
 */
export async function POST(request: Request) {
  try {
    const orgId = getOrgId(request);
    const sql = getSql();
    const body = await request.json();

    // Repository pack branch. Loaded on demand so the sentence path above does
    // not pay for the profiler and the guard engine the replay runs on.
    if (body && typeof body === 'object' && (body.repo_digest !== undefined || body.repo_pack !== undefined)) {
      if (body.repo_digest !== undefined) {
        const rate = await checkPrincipalRateLimit('repo-digest', orgId, getUserId(request), REPO_DIGESTS_PER_HOUR, HOUR_MS);
        if (!rate.allowed) {
          return NextResponse.json(
            { error: `Too many repository digests. This key may send ${rate.limit} an hour.` },
            { status: 429, headers: { 'Retry-After': String(Math.ceil(rate.retryAfterMs / 1000)) } },
          );
        }
      }
      const declared = Number(request.headers.get('content-length') || 0);
      const repoPack = await import('../../../lib/repo-pack/proposal');
      if (declared > repoPack.MAX_REPO_PACK_BYTES) {
        return NextResponse.json({ error: 'Request body too large' }, { status: 413 });
      }
      const outcome = body.repo_digest !== undefined
        ? await repoPack.createRepoPackProposal(sql, orgId, body.repo_digest, body.replay_bodies, getUserId(request))
        : await repoPack.changeRepoPackStatus(sql, orgId, getOrgRole(request), body.repo_pack, getUserId(request) || null);
      return NextResponse.json(outcome.body, { status: outcome.status });
    }

    const { input_text, dry_run = true, answers = [] } = body;

    // Creating policies is an admin-only write, matching /api/policies and
    // /api/policies/import. dry_run previews stay open to any org member.
    if (!dry_run && getOrgRole(request) !== 'admin') {
      return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
    }

    if (!input_text || typeof input_text !== 'string' || input_text.trim().length === 0) {
      return NextResponse.json(
        { error: 'input_text is required and must be a non-empty string' },
        { status: 400 }
      );
    }

    if (input_text.length > MAX_INPUT_LENGTH) {
      return NextResponse.json(
        { error: `input_text exceeds maximum length of ${MAX_INPUT_LENGTH} characters` },
        { status: 400 }
      );
    }

    const result = await generatePolicies(sql, orgId, input_text.trim(), Array.isArray(answers) ? answers : []);

    if (result.error) {
      return NextResponse.json({ error: result.error }, { status: 422 });
    }

    if (dry_run) {
      return NextResponse.json({
        drafts: result.drafts,
        assumptions: result.assumptions,
        clarifications: result.clarifications,
        warnings: result.warnings,
        input_hash: result.input_hash,
      });
    }

    // dry_run=false — create the drafts via repository
    const createdPolicies = [];
    let dormant = 0;
    for (const policy of result.drafts ?? []) {
      const policyId = `gp_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      // Short List (spec 2.3): a generated draft is stored in Watch. This
      // route writes past the /api/policies admission gate, so the demotion
      // happens here or the generator mints interrupting rules unreviewed.
      // A type with no Watch tier (see NO_WATCH_TIER_TYPES) cannot be
      // demoted at all — it lands DORMANT (active = 0, rules untouched)
      // instead, same as pack import and mode apply.
      const noWatch = !hasWatchTier(policy.policy_type);
      await insertPolicy(sql, orgId, {
        id: policyId,
        name: policy.name,
        policyType: noWatch ? policy.policy_type : watchPolicyType(policy.policy_type),
        rules: noWatch
          ? JSON.stringify(parseRules(policy.rules))
          : JSON.stringify(toWatchTier(parseRules(policy.rules), policy.policy_type)),
        active: noWatch ? 0 : 1,
      });
      if (noWatch) dormant++;
      createdPolicies.push(policyId);
    }

    return NextResponse.json({
      created_policies: createdPolicies,
      count: createdPolicies.length,
      dormant,
    });
  } catch (err) {
    return apiErrorResponse(err, 'POLICIES GENERATE');
  }
}
