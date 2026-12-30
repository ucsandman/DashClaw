import { NextResponse } from 'next/server';
import { isHostedMode } from './flag';
import { getSql } from '../db';
import { getOrgId } from '../org';
import { getHostedWorkspace } from '../repositories/hosted-workspace.repository';

/**
 * Operator/cross-tenant guard for hosted instances (v5.1).
 *
 * v5.1 gave hosted-trial workspaces a browser session with `x-org-role:
 * admin` — admin of the *trial's own org*, exactly like an OAuth personal
 * org. But "admin" alone gates several routes that are really INSTANCE
 * OPERATOR surfaces (inspect/delete any trial, create new tenants, run the
 * cleanup sweep, reveal the bootstrap key). Before v5.1 no untrusted
 * stranger ever held an admin session on the hosted instance, so role-only
 * gating was safe; now it is a cross-tenant hole. This helper draws the line
 * the role no longer can: a hosted-trial principal may never perform an
 * operator/cross-tenant operation.
 *
 * Returns a 403 NextResponse to short-circuit with, or null to proceed.
 *
 * - Off-hosted (self-host / the maintainer's instance): no trial principals
 *   exist, so this is a mechanical no-op — the operator keeps full access
 *   and un-migrated self-host schemas are never queried.
 * - On hosted: the caller may proceed ONLY if their own org is positively
 *   confirmed non-trial (the operator org is not `hosted_mode`). A trial org
 *   is denied; a lookup failure is denied too (fail closed — we never let an
 *   unverifiable caller through an operator-power route).
 */
export async function denyTrialPrincipal(request: Request): Promise<NextResponse | null> {
  if (!isHostedMode()) return null;
  try {
    const org = await getHostedWorkspace(getSql(), getOrgId(request));
    if (org && !org.hostedMode) return null; // confirmed operator / non-trial org
    return NextResponse.json(
      { error: 'Not available for trial workspaces' },
      { status: 403 },
    );
  } catch {
    return NextResponse.json(
      { error: 'Unable to verify workspace' },
      { status: 403 },
    );
  }
}

/** The verified viewer shape app/lib/sessionViewer.mjs returns. */
export type HostedViewer = {
  isAuthenticated?: boolean;
  authType?: string | null;
  session?: unknown;
};

/**
 * Is this viewer the OPERATOR of the hosted instance? The page-side twin of
 * denyTrialPrincipal, for server components on public page paths such as
 * /setup, where middleware forwards no trusted principal headers. Pass the
 * cookie-verified viewer (getViewerContextFromCookieHeader), never anything
 * read from request headers.
 *
 * Every condition must hold, and any doubt is a no (fail closed):
 * - the instance is hosted (off hosted there is no operator-only data here);
 * - a real signed-in principal, not a trial session, with the same fields
 *   middleware.js resolveSessionPrincipal requires;
 * - role admin or owner;
 * - the viewer's org IS the operator org, the one the bootstrap key and the
 *   local admin session belong to. Same expression as the "Operator
 *   organization required" check in app/api/keys/reveal/route.ts and
 *   handleOperatorKey in middleware.js. Being an admin of some other
 *   non-trial org is not enough: a tenant the operator created is still a
 *   tenant;
 * - that org is positively confirmed non-trial, as in denyTrialPrincipal.
 */
export async function isHostedOperatorViewer(viewer: HostedViewer | null | undefined): Promise<boolean> {
  if (!isHostedMode()) return false;
  if (!viewer?.isAuthenticated || viewer.authType === 'trial') return false;
  const session = (viewer.session ?? {}) as { orgId?: unknown; role?: unknown; userId?: unknown; sub?: unknown };
  const orgId = typeof session.orgId === 'string' ? session.orgId.trim() : '';
  const role = typeof session.role === 'string' ? session.role.trim() : '';
  const hasUser =
    (typeof session.userId === 'string' && session.userId.trim().length > 0) ||
    (viewer.authType === 'local' && session.sub === 'local-admin');
  if (!orgId || !hasUser || (role !== 'admin' && role !== 'owner')) return false;
  const operatorOrgId = process.env.DASHCLAW_API_KEY_ORG || 'org_default';
  if (orgId !== operatorOrgId) return false;
  try {
    const org = await getHostedWorkspace(getSql(), orgId);
    return Boolean(org && org.hostedMode === false);
  } catch (err) {
    console.error('[HOSTED] operator check failed, access withheld:', (err as Error)?.message);
    return false;
  }
}
