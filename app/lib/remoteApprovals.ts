import { matchedPolicyIds } from './approval-flood';
import { computeActContentHash } from './act-content-hash';
import { normalizeObservedEffect, observedNotificationLine } from './guard/effect-preview';
import { binaryApprovalDecisions, buildApprovalPreview, type BinaryApprovalDecision } from './plain-language/approval-preview';
import { getGuardDecisionById } from './repositories/guardrails.repository';
import { getActionRecord } from './repositories/actions.repository';
import { getTeamOrgAndMembers } from './repositories/orgsTeam.repository';
import { getSettings } from './repositories/settings.repository';
import {
  parseRemoteApprovalRouting,
  REMOTE_APPROVAL_ROUTING_KEY,
  selectRemoteApprovalDestination,
} from './remoteApprovalRouting';
import type { SqlTag } from './types/db';
import { RISK_MEDIUM_MIN } from './riskThresholds';

export type ApprovalChannel = 'telegram' | 'discord';
export type RemoteApprovalAction = Record<string, unknown>;
export const REMOTE_APPROVAL_CALLBACK = /^(ap|dn):(act_[a-z0-9_-]{1,57})$/;

const SAFE_CATEGORIES = new Set([
  'review', 'apply', 'security', 'api', 'deploy', 'build', 'spend', 'cleanup', 'other',
]);
const KNOWN_AGENTS = new Set(['claude-code', 'codex', 'openclaw', 'hermes']);
const READ_ONLY_COMMANDS = new Map([
  ['pwd', 'Print the current directory'],
  ['ls', 'List names in the current directory'],
  ['ls -a', 'List names, including hidden entries, in the current directory'],
  ['ls -l', 'List names and metadata in the current directory'],
]);

function object(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'string') {
    try { return object(JSON.parse(value)); } catch { return null; }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function riskScore(value: unknown): number | null {
  const n = typeof value === 'number' || (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value))
    ? Number(value) : NaN;
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;
}

function containsOnly(value: unknown, accepted?: string): boolean {
  if (value == null) return true;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return false; }
  }
  return Array.isArray(value) && value.every((entry) => accepted !== undefined && entry === accepted);
}

export function approvalReviewUrl(actionId: string): string | null {
  const configured = process.env.NEXTAUTH_URL || process.env.NEXT_PUBLIC_APP_URL ||
    (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : null);
  try {
    if (!configured || !REMOTE_APPROVAL_CALLBACK.test(`ap:${actionId}`)) return null;
    const base = new URL(configured);
    if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password) return null;
    return new URL(`/approvals#approval-${encodeURIComponent(actionId)}`, base).href;
  } catch {
    return null;
  }
}

export function getRemoteApprovalDestination(channel: ApprovalChannel, orgId?: string): string | null {
  if (channel === 'telegram') {
    const chat = process.env.TELEGRAM_ADMIN_CHAT_ID;
    return orgId && process.env.TELEGRAM_APPROVER_ORG_ID === orgId && process.env.TELEGRAM_BOT_TOKEN &&
      process.env.DASHCLAW_ALERTS_TELEGRAM !== 'false' && chat && /^\d+$/.test(chat) ? chat : null;
  }
  const user = process.env.DISCORD_APPROVER_USER_ID;
  return orgId && process.env.DISCORD_APPROVER_ORG_ID === orgId && process.env.DISCORD_BOT_TOKEN &&
    process.env.DASHCLAW_ALERTS_DISCORD !== 'false' && user && /^\d+$/.test(user) ? user : null;
}

export async function remoteApprovalOperator(
  sql: SqlTag,
  orgId: string,
  channel: ApprovalChannel,
  action: RemoteApprovalAction,
): Promise<string | null> {
  if (channel === 'telegram' ? !process.env.TELEGRAM_WEBHOOK_SECRET : !process.env.DISCORD_PUBLIC_KEY) return null;
  const operatorId = channel === 'telegram' ? process.env.TELEGRAM_APPROVER_DASHCLAW_USER_ID
    : process.env.DISCORD_APPROVER_DASHCLAW_USER_ID;
  if (!operatorId || typeof action.created_by !== 'string' || !action.created_by ||
      action.created_by === operatorId || action.created_by === `${channel}:${getRemoteApprovalDestination(channel, orgId)}`) return null;
  const { members } = await getTeamOrgAndMembers(sql, orgId);
  return members.some((member) => member.id === operatorId && member.role === 'admin') ? operatorId : null;
}

export async function loadRemoteApprovalGuard(sql: SqlTag, orgId: string, action: RemoteApprovalAction) {
  return typeof action.guard_decision_id === 'string'
    ? getGuardDecisionById(sql, orgId, action.guard_decision_id)
    : null;
}

export async function remoteApprovalChannels(
  sql: SqlTag,
  orgId: string,
  action: RemoteApprovalAction,
  guard: Record<string, unknown> | null,
): Promise<ApprovalChannel[]> {
  const configured = (['telegram', 'discord'] as const).filter((channel) => getRemoteApprovalDestination(channel, orgId));
  if (!configured.length) return [];
  const rows = await getSettings(sql, orgId, { key: REMOTE_APPROVAL_ROUTING_KEY });
  if (!rows.length) return configured;
  const rules = parseRemoteApprovalRouting(rows[0]?.value);
  if (!rules) return [];
  const destination = selectRemoteApprovalDestination(rules, {
    agent: guard?.agent_id ?? action.agent_id,
    environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
    category: action.action_type,
    riskScore: riskScore(action.risk_score),
    policies: matchedPolicyIds(guard),
  });
  return configured.filter((channel) => destination === 'both' || destination === channel);
}

export interface RemoteApprovalPreview {
  actionId: string;
  category: string;
  risk: number | null;
  expiry: string | null;
  policyCount: number;
  reviewUrl: string | null;
  interactive: boolean;
  choices: BinaryApprovalDecision[];
  agent: string;
  summary: string;
  target: string;
  consequence: string;
  reason: string;
}

export function buildRemoteApprovalPreview(
  action: RemoteApprovalAction,
  guard: Record<string, unknown> | null = null,
  operatorAuthorized = false,
): RemoteApprovalPreview {
  const actionId = typeof action.action_id === 'string' && REMOTE_APPROVAL_CALLBACK.test(`ap:${action.action_id}`)
    ? action.action_id : '';
  const risk = riskScore(action.risk_score);
  const context = object(guard?.context);
  const act = object(context?.act);
  const category = typeof action.action_type === 'string' && SAFE_CATEGORIES.has(action.action_type)
    ? action.action_type : 'other';
  const deadline = action.approval_expires_at instanceof Date || typeof action.approval_expires_at === 'string'
    ? new Date(action.approval_expires_at).getTime() : NaN;
  const expiry = Number.isFinite(deadline) ? new Date(deadline).toISOString() : null;
  const reviewUrl = approvalReviewUrl(actionId);
  const approvalEvidence = buildApprovalPreview({
    action_id: actionId, status: typeof action.status === 'string' ? action.status : null,
    context, risk_score: risk,
  });
  const actionReversible = action.reversible === true || action.reversible === 1;
  const safeCommand = act?.kind === 'shell' && typeof act.command === 'string'
    ? READ_ONLY_COMMANDS.get(act.command) : undefined;
  const intel = object(context?.intel);
  const shellIntel = object(intel?.bash);
  const tool = object(context?.tool);
  const bashTool = !context?.tool || (tool?.name === 'Bash' &&
    (tool.category === undefined || tool.category === 'execution') &&
    (tool.required_permission === undefined || tool.required_permission === 'execute'));
  const cleanShell = act && Object.keys(act).every((key) => key === 'kind' || key === 'command') &&
    bashTool && (!context?.tool_name || context.tool_name === 'Bash') &&
    !context?.content && context?.reversible !== false &&
    containsOnly(context?.write_paths) && containsOnly(context?.systems_touched, 'shell') &&
    containsOnly(action.systems_touched, 'shell') && containsOnly(action.side_effects) &&
    containsOnly(action.artifacts_created) &&
    (!shellIntel?.intent || shellIntel.intent === 'readonly') && shellIntel?.reversible !== false && !context?.act_truncated &&
    !context?.act_incomplete && typeof action.act_content_hash === 'string' &&
    action.act_content_hash === computeActContentHash(act);
  // The outbound message renders fixed descriptions of known operations and
  // classifies opaque evidence without forwarding arbitrary strings.
  // Guard evidence must establish the full action, including the absence of a target.
  // Harm that was seen, or could not be ruled out, needs the full card.
  const observedEffect = normalizeObservedEffect(context?.observed_effect);
  const previewClear = !observedEffect || observedEffect.verdict === 'harmless';
  const interactive = Boolean(previewClear && operatorAuthorized && actionId && reviewUrl && deadline > Date.now() &&
    action.status === 'pending_approval' && risk !== null && risk < RISK_MEDIUM_MIN && category === 'review' &&
    actionReversible && !action.containment_status && guard?.decision === 'require_approval' &&
    safeCommand && cleanShell && action.declared_goal === 'Bash: ' + act.command && !approvalEvidence.target &&
    approvalEvidence.confidence === 'high' && approvalEvidence.reversibility !== 'irreversible' &&
    approvalEvidence.evidence.length === 1 && approvalEvidence.evidence[0]?.source === 'guard');
  // Effect preview (RFC 2026-12-29): what was observed outranks the guess below.
  const observed = observedNotificationLine(context?.observed_effect);
  const policyCount = matchedPolicyIds(guard).length;
  const matchedAgent = guard?.agent_id ?? action.agent_id;
  const agent = typeof matchedAgent === 'string' && KNOWN_AGENTS.has(matchedAgent)
    ? matchedAgent : 'See DashClaw';
  const kind = act?.kind;
  const summary = interactive ? safeCommand!
    : kind === 'shell' ? 'Shell command'
      : kind === 'file' ? 'File operation'
        : kind === 'http' ? 'HTTP request'
          : kind === 'sql' ? 'Database operation'
            : act ? 'Tool operation' : 'Recorded action';
  const target = interactive ? 'Current directory'
    : kind === 'file' ? 'File path in DashClaw'
      : kind === 'http' ? 'Endpoint in DashClaw'
        : kind === 'sql' ? 'Database target in DashClaw'
          : approvalEvidence.target ? 'Target recorded in DashClaw' : 'See DashClaw for target';
  const consequence = observed && !interactive ? observed
    : interactive ? 'The recorded command reads local information'
    : approvalEvidence.reversibility === 'irreversible' ? 'May make irreversible changes'
      : 'Review effects in DashClaw';
  const reason = policyCount > 0 ? `Matched ${policyCount} governance ${policyCount === 1 ? 'policy' : 'policies'}`
    : 'Guard requires operator review';
  const choices = interactive ? binaryApprovalDecisions(approvalEvidence) : [];
  return { actionId, category, risk, expiry, policyCount, reviewUrl, interactive, choices, agent, summary, target, consequence, reason };
}

export async function prepareRemoteApproval(
  sql: SqlTag,
  orgId: string,
  actionId: string,
  channel: ApprovalChannel,
) {
  const action = await getActionRecord(sql, orgId, actionId);
  if (!action || action.status !== 'pending_approval') return null;
  const guard = await loadRemoteApprovalGuard(sql, orgId, action);
  const channels = await remoteApprovalChannels(sql, orgId, action, guard);
  if (!channels.includes(channel)) return null;
  const operatorId = await remoteApprovalOperator(sql, orgId, channel, action);
  return { action, operatorId, preview: buildRemoteApprovalPreview(action, guard, Boolean(operatorId)) };
}
