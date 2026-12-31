/**
 * Repository for approval_channel_tokens: the stored half of a signed approval
 * link and of a typed reply code. A row is what makes either single-use.
 */
import type { SqlTag } from '../types/db';

export interface ApprovalChannelTokenRow {
  id: string;
  org_id: string;
  action_id: string;
  channel: string;
  recipient: string | null;
  token_hash: string | null;
  reply_code: string | null;
  expires_at: string;
  consumed_at: string | null;
  consumed_decision: string | null;
  created_at: string;
}

export interface InsertChannelTokenInput {
  id: string;
  orgId: string;
  actionId: string;
  channel: string;
  recipient?: string | null;
  tokenHash?: string | null;
  replyCode?: string | null;
  expiresAt: string;
}

/**
 * Insert a token row. Returns false when the reply code collides with another
 * live code in the same org and channel (the caller picks a new code).
 */
export async function insertChannelToken(sql: SqlTag, input: InsertChannelTokenInput): Promise<boolean> {
  const rows = await sql`
    INSERT INTO approval_channel_tokens
      (id, org_id, action_id, channel, recipient, token_hash, reply_code, expires_at)
    VALUES
      (${input.id}, ${input.orgId}, ${input.actionId}, ${input.channel}, ${input.recipient ?? null},
       ${input.tokenHash ?? null}, ${input.replyCode ?? null}, ${input.expiresAt})
    ON CONFLICT DO NOTHING
    RETURNING id
  `;
  return rows.length > 0;
}

export async function getChannelToken(sql: SqlTag, id: string): Promise<ApprovalChannelTokenRow | null> {
  const rows = await sql`SELECT * FROM approval_channel_tokens WHERE id = ${id} LIMIT 1`;
  return (rows[0] as unknown as ApprovalChannelTokenRow) || null;
}

/**
 * Atomically spend a token. Exactly one caller gets the row back; everyone
 * else (a second click, a replay, a scanner that followed the link) gets null.
 */
export async function consumeChannelToken(
  sql: SqlTag,
  input: { id: string; orgId: string; decision: string },
): Promise<ApprovalChannelTokenRow | null> {
  const rows = await sql`
    UPDATE approval_channel_tokens
    SET consumed_at = NOW(), consumed_decision = ${input.decision}
    WHERE id = ${input.id}
      AND org_id = ${input.orgId}
      AND consumed_at IS NULL
      AND expires_at > NOW()
    RETURNING *
  `;
  return (rows[0] as unknown as ApprovalChannelTokenRow) || null;
}

/**
 * Kill a live token that was presented on a request that failed
 * authentication. Returns true when a live row was burned.
 */
export async function burnChannelToken(
  sql: SqlTag,
  input: { id: string; orgId: string; channel: string },
): Promise<boolean> {
  const rows = await sql`
    UPDATE approval_channel_tokens
    SET consumed_at = NOW(), consumed_decision = 'compromised'
    WHERE id = ${input.id}
      AND org_id = ${input.orgId}
      AND channel = ${input.channel}
      AND consumed_at IS NULL
    RETURNING id
  `;
  return rows.length > 0;
}

/** Give a token back after a failed resolve so a transient error does not burn the person's link. */
export async function releaseChannelToken(sql: SqlTag, id: string, orgId: string): Promise<void> {
  await sql`
    UPDATE approval_channel_tokens
    SET consumed_at = NULL, consumed_decision = NULL
    WHERE id = ${id} AND org_id = ${orgId} AND consumed_decision IN ('allow', 'deny')
  `;
}

/** The live (unspent, unexpired) token a typed reply code refers to, or null. */
export async function findLiveTokenByReplyCode(
  sql: SqlTag,
  input: { orgId: string; channel: string; replyCode: string },
): Promise<ApprovalChannelTokenRow | null> {
  const rows = await sql`
    SELECT * FROM approval_channel_tokens
    WHERE org_id = ${input.orgId}
      AND channel = ${input.channel}
      AND reply_code = ${input.replyCode}
      AND consumed_at IS NULL
      AND expires_at > NOW()
    LIMIT 1
  `;
  return (rows[0] as unknown as ApprovalChannelTokenRow) || null;
}

/** The code one recipient was sent for one action, spent or not. Used to say WHICH request was answered. */
export async function getReplyCodeForRecipient(
  sql: SqlTag,
  input: { orgId: string; actionId: string; channel: string; recipient: string },
): Promise<string | null> {
  const rows = await sql`
    SELECT reply_code FROM approval_channel_tokens
    WHERE org_id = ${input.orgId}
      AND action_id = ${input.actionId}
      AND channel = ${input.channel}
      AND recipient = ${input.recipient}
      AND reply_code IS NOT NULL
    ORDER BY created_at DESC
    LIMIT 1
  `;
  return (rows[0]?.reply_code as string | undefined) ?? null;
}

/**
 * Kill every live token for an action once it is resolved or expired, so a
 * link in an old email stops working the moment the question is answered.
 */
export async function supersedeTokensForAction(sql: SqlTag, orgId: string, actionId: string): Promise<void> {
  await sql`
    UPDATE approval_channel_tokens
    SET consumed_at = NOW(), consumed_decision = 'superseded'
    WHERE org_id = ${orgId} AND action_id = ${actionId} AND consumed_at IS NULL
  `;
}

export interface LinkedActionView {
  action_id: string;
  agent_id: string | null;
  action_type: string | null;
  declared_goal: string | null;
  risk_score: number | null;
  reversible: number | null;
  status: string | null;
  approval_expires_at: string | null;
  created_at: string | null;
}

/** The few facts the link confirm page shows about the action a token points at. */
export async function getLinkedActionView(sql: SqlTag, orgId: string, actionId: string): Promise<LinkedActionView | null> {
  const rows = await sql`
    SELECT action_id, agent_id, action_type, declared_goal, risk_score, reversible,
           status, approval_expires_at, created_at
    FROM action_records
    WHERE action_id = ${actionId} AND org_id = ${orgId}
    LIMIT 1
  `;
  return (rows[0] as unknown as LinkedActionView) || null;
}

/** Drop rows that expired more than a day ago. Keeps the table (and the reply-code space) small. */
export async function pruneExpiredChannelTokens(sql: SqlTag, orgId: string): Promise<void> {
  await sql`
    DELETE FROM approval_channel_tokens
    WHERE org_id = ${orgId} AND expires_at < NOW() - INTERVAL '1 day'
  `;
}
