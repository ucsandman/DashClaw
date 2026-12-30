/**
 * Reads behind GET and POST /api/approval-channels: the last test approval
 * that route sent for an org, and the channels that recorded a delivery for it.
 */
import type { SqlTag } from '../types/db';

import { CHANNEL_TEST_AGENT_ID, CHANNEL_TEST_PRINCIPAL } from '../approval-channels/test-approval';

export { CHANNEL_TEST_AGENT_ID, CHANNEL_TEST_PRINCIPAL };

export interface ChannelTestApprovalRow {
  action_id: string;
  status: string;
  approval_expires_at: string | null;
  created_at: string | null;
  approved_by: string | null;
}

function isoOrNull(value: unknown): string | null {
  if (value == null || value === '') return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** The most recent test approval sent from the approval channels page, or null. */
export async function getLatestChannelTestApproval(
  sql: SqlTag,
  orgId: string,
): Promise<ChannelTestApprovalRow | null> {
  const rows = await sql`
    SELECT action_id, status, approval_expires_at, created_at, approved_by
    FROM action_records
    WHERE org_id = ${orgId}
      AND agent_id = ${CHANNEL_TEST_AGENT_ID}
      AND created_by = ${CHANNEL_TEST_PRINCIPAL}
    ORDER BY created_at DESC
    LIMIT 1
  `;
  const row = rows[0];
  if (!row) return null;
  return {
    action_id: String(row.action_id),
    status: String(row.status ?? ''),
    approval_expires_at: isoOrNull(row.approval_expires_at),
    created_at: isoOrNull(row.created_at),
    approved_by: row.approved_by == null || row.approved_by === '' ? null : String(row.approved_by),
  };
}

/** Channels that recorded at least one delivered message for an action. */
export async function listNotifiedChannels(sql: SqlTag, orgId: string, actionId: string): Promise<string[]> {
  const rows = await sql`
    SELECT DISTINCT channel
    FROM approval_notifications
    WHERE org_id = ${orgId} AND action_id = ${actionId}
  `;
  return rows.map((row) => String(row.channel));
}
