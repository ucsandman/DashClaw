/**
 * The DashClaw admins a channel approver can be linked to: the org's current
 * admins, and the password sign in of a self hosted instance. That one has no
 * row in the users table, but it is the account Settings shows as "Your user
 * ID", so a one person instance could not link anybody without it.
 */
import { getTeamOrgAndMembers } from '../repositories/orgsTeam.repository';
import type { SqlTag } from '../types/db';

/** The principal app/api/auth/local signs in as. */
export const LOCAL_ADMIN_ID = 'usr_local_admin';

/** Whether somebody can still sign in to this org with the instance's one password. */
export function localAdminSignsIn(orgId: string): boolean {
  return Boolean(process.env.DASHCLAW_LOCAL_ADMIN_PASSWORD) && orgId === (process.env.DASHCLAW_API_KEY_ORG || 'org_default');
}

export interface LinkableAdmin {
  id: string;
  label: string;
}

export async function listLinkableAdmins(sql: SqlTag, orgId: string): Promise<LinkableAdmin[]> {
  const { members } = await getTeamOrgAndMembers(sql, orgId);
  const admins = members
    .filter((member) => member.role === 'admin' && member.id)
    .map((member) => ({ id: String(member.id), label: String(member.name || member.email || member.id) }));
  if (localAdminSignsIn(orgId) && !admins.some((admin) => admin.id === LOCAL_ADMIN_ID)) {
    admins.push({ id: LOCAL_ADMIN_ID, label: 'Local admin (password sign in)' });
  }
  return admins;
}
