export const dynamic = 'force-dynamic';
export const revalidate = 0;

/**
 * Approval channel status and the "send a test approval" action.
 *
 * GET  /api/approval-channels                      which channels can deliver and take an answer
 * POST /api/approval-channels { action: 'test' }   send one clearly labelled test approval
 *
 * The provider callbacks live one segment deeper (/api/approval-channels/[channel])
 * and authenticate themselves. This path is NOT public: the normal API key or
 * session auth applies, and both verbs are admin only because the answer says
 * what is configured.
 *
 * No credential is ever returned. A channel reports the NAMES of the settings it
 * still needs, plus what an admin decides here: who its approvers are, which
 * DashClaw admin each of them is, and whether it may answer any request.
 */
import { NextResponse, after } from 'next/server';
import { getSql } from '../../lib/db';
import { getOrgId, getOrgRole, getUserId } from '../../lib/org';
import { apiErrorResponse } from '../../lib/apiErrors';
import { logActivity } from '../../lib/audit';
import { EVENTS, publishOrgEvent } from '../../lib/events';
import { clearApprovalNotifications } from '../../lib/approvalNotifications';
import { listLinkableAdmins } from '../../lib/approval-channels/approver-accounts';
import { channelEnabled, defaultChannelOrgId, loadChannelConfig } from '../../lib/approval-channels/config';
import { isEmulatorMode, publicBaseUrl } from '../../lib/approval-channels/endpoints';
import { publicActorLabel } from '../../lib/approval-channels/message';
import { answersAnyRequest } from '../../lib/approval-channels/policy';
import { APPROVER_LINKS_KEY, parseApproverLinks } from '../../lib/approval-channels/policy-settings';
import { CHANNEL_ADAPTERS } from '../../lib/approval-channels/registry';
import { linkTokensAvailable } from '../../lib/approval-channels/tokens';
import type { AdapterChannel } from '../../lib/approval-channels/types';
import { getRemoteApprovalDestination } from '../../lib/remoteApprovals';
import { recordRunningAction } from '../../lib/guard/route-record';
import {
  expireOverdueApproval,
  isApprovalOverdue,
  updateActionOutcome,
} from '../../lib/repositories/actions.repository';
import { listPushSubscriptionsForOrg } from '../../lib/repositories/push-subscriptions.repository';
import {
  CHANNEL_TEST_AGENT_ID,
  CHANNEL_TEST_PRINCIPAL,
  getLatestChannelTestApproval,
  listNotifiedChannels,
  type ChannelTestApprovalRow,
} from '../../lib/repositories/approval-channel-status.repository';
import type { SqlTag } from '../../lib/types/db';

type ChannelId = AdapterChannel | 'telegram' | 'discord';

interface ChannelApprover {
  /** Channel identity as the links setting spells it, e.g. "slack:U123". */
  id: string;
  adminId: string | null;
  linkedOnServer?: boolean;
}

interface ChannelStatus {
  id: ChannelId;
  label: string;
  /** False only when the channel's off switch is set. */
  enabled: boolean;
  canSend: boolean;
  canReceive: boolean;
  /** Names of the settings (or environment variables) still missing. Never a value. */
  missing: string[];
  /** The URL to register with the provider. Null when the channel has no provider callback. */
  callbackUrl: string | null;
  notes: string;
  /** True when an admin lets this channel answer any request. False is the strict default. */
  answersAny: boolean;
  /**
   * The people on this channel's approver list and the DashClaw admin each one
   * is. `linkedOnServer` marks a link that is an environment variable.
   */
  approvers: ChannelApprover[];
  /** Phone notifications only: how many devices in this org have them turned on. Null when unknown. */
  subscribedDevices?: number | null;
  /** Those devices, so an admin can remove one that was lost. */
  devices?: PushDevice[];
}

interface PushDevice {
  id: string;
  /** The admin who turned notifications on there. */
  adminId: string;
  /** "iPhone", "Android phone", ... from what the browser said about itself. */
  device: string;
  added_at: string;
}

type TestState = 'pending' | 'approved' | 'denied' | 'expired' | 'closed';

interface TestView {
  action_id: string;
  state: TestState;
  created_at: string | null;
  expires_at: string | null;
  /** Who approved it, masked the way every channel shows it. Null unless approved. */
  answered_by: string | null;
  /** Channels that recorded a delivered message for this test. */
  delivered: string[];
}

/** What every channel says about itself, in the words the page shows. */
const ADAPTER_NOTES: Record<AdapterChannel, string> = {
  slack: 'Posts a card with Approve and Deny buttons to one Slack channel. Only the listed members can answer.',
  teams: "Sends a card to each approver's personal chat with the DashClaw bot. Each approver adds the bot to their own chat once.",
  email: 'Sends each approver their own message with single use links. A link stops working the moment the approval is answered anywhere.',
  sms: 'Texts each approver a code and a single use link. They answer by replying YES or NO with the code. Both stop working the moment the approval is answered anywhere.',
  pagerduty: 'Opens an incident. It is answered by an incident note such as "approve K7FMQ3". Acknowledge and Resolve never answer an approval.',
  push: 'Notifies every phone that turned on notifications on the phone approval page (/approve).',
};

/**
 * Telegram and Discord predate the adapters. Their senders and callback
 * routes read process env only (app/lib/telegramApprovals.ts,
 * app/lib/discordApprovals.ts and their routes), so readiness is derived from
 * the same variables here.
 */
interface EnvChannelSpec {
  id: 'telegram' | 'discord';
  label: string;
  /** What the sender needs. */
  sendKeys: string[];
  /** What the callback route needs before it accepts an answer. */
  receiveKeys: string[];
  /** Names the one org whose approvals a callback may resolve. */
  orgKey: string;
  /** 'false' turns the sender off. */
  offSwitch: string;
  /** Which DashClaw admin the approver is. */
  adminKey: string;
  /** Buttons carry a signed one time token, so link signing must be available. */
  needsLinkTokens: boolean;
  callbackPath: string;
  notes: string;
}

const ENV_CHANNELS: readonly EnvChannelSpec[] = [
  {
    id: 'telegram',
    label: 'Telegram',
    sendKeys: ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_ADMIN_CHAT_ID'],
    receiveKeys: ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_ADMIN_CHAT_ID', 'TELEGRAM_WEBHOOK_SECRET'],
    orgKey: 'TELEGRAM_APPROVER_ORG_ID',
    adminKey: 'TELEGRAM_APPROVER_DASHCLAW_USER_ID',
    offSwitch: 'DASHCLAW_ALERTS_TELEGRAM',
    needsLinkTokens: true,
    callbackPath: '/api/telegram/webhook',
    notes: 'Sends a private message with Approve and Deny buttons to one admin.',
  },
  {
    id: 'discord',
    label: 'Discord',
    sendKeys: ['DISCORD_BOT_TOKEN', 'DISCORD_APPROVER_USER_ID'],
    receiveKeys: ['DISCORD_PUBLIC_KEY', 'DISCORD_APPROVER_USER_ID'],
    orgKey: 'DISCORD_APPROVER_ORG_ID',
    adminKey: 'DISCORD_APPROVER_DASHCLAW_USER_ID',
    offSwitch: 'DASHCLAW_ALERTS_DISCORD',
    needsLinkTokens: false,
    callbackPath: '/api/discord/interactions',
    notes: 'Sends a direct message with Approve and Deny buttons to one approver.',
  },
];

const ENV_ONLY_NOTE = 'It is set up with environment variables on the server, once for the whole instance.';

/**
 * The declared goal every channel shows. The first sentence fits a text
 * message and a notification, so the word TEST is never cut off.
 */
const TEST_GOAL = 'TEST approval. Sent by an admin from DashClaw Integrations to check your approval channels. '
  + 'Nothing runs when you approve or deny.';
const TEST_CLOSED_SUMMARY = 'Approval channel test. It was approved and nothing was executed.';

function envSet(name: string): boolean {
  const value = process.env[name];
  return typeof value === 'string' && value !== '';
}

function adminOrRefusal(request: Request): NextResponse | null {
  if (getOrgRole(request) !== 'admin') {
    return NextResponse.json({ error: 'Admin access required for approval channels' }, { status: 403 });
  }
  return null;
}

const DEVICE_KINDS: ReadonlyArray<[RegExp, string]> = [
  [/iPhone|iPod/, 'iPhone'], [/iPad/, 'iPad'], [/Android/, 'Android device'],
  [/Macintosh/, 'Mac'], [/Windows/, 'Windows computer'], [/Linux|CrOS/, 'Linux computer'],
];

/** Devices in this org with phone notifications on. Null when they could not be read. */
async function listSubscribedDevices(sql: SqlTag, orgId: string): Promise<PushDevice[] | null> {
  try {
    return (await listPushSubscriptionsForOrg(sql, orgId)).map((row) => ({
      id: row.id,
      adminId: row.user_id,
      device: DEVICE_KINDS.find(([pattern]) => pattern.test(row.user_agent ?? ''))?.[1] ?? 'Unknown device',
      added_at: row.created_at,
    }));
  } catch (err) {
    console.warn('[approval-channels] push subscriptions read failed:', (err as Error)?.message);
    return null;
  }
}

function envChannelStatus(spec: EnvChannelSpec, orgId: string, base: string, answersAny: boolean): ChannelStatus {
  const boundOrg = process.env[spec.orgKey] || '';
  // The env configuration belongs to the org it names, else to the default org.
  const ownsEnv = boundOrg ? boundOrg === orgId : orgId === defaultChannelOrgId();
  const enabled = process.env[spec.offSwitch] !== 'false';
  // Null unless every sender variable is set, the approver id is a private
  // one, the channel is on, and it is bound to this org.
  const approver = getRemoteApprovalDestination(spec.id, orgId);
  const canSend = spec.sendKeys.every(envSet) && boundOrg === orgId && (approver !== null || !enabled);

  if (!ownsEnv) {
    return {
      id: spec.id,
      label: spec.label,
      enabled,
      answersAny: false,
      approvers: [],
      canSend,
      canReceive: false,
      // Another org's server configuration: nothing here for this org to fill in.
      missing: [],
      callbackUrl: null,
      notes: `${spec.notes} ${ENV_ONLY_NOTE} It takes answers for one org only, and that is not this one.`,
    };
  }

  const linksOk = !spec.needsLinkTokens || linkTokensAvailable();
  const names = [...spec.sendKeys, ...spec.receiveKeys, spec.orgKey];
  const missing = [...new Set(names)].filter((name) => !envSet(name));
  if (!linksOk) missing.push('NEXTAUTH_SECRET');
  return {
    id: spec.id,
    label: spec.label,
    enabled,
    answersAny,
    approvers: approver
      ? [{ id: `${spec.id}:${approver}`, adminId: process.env[spec.adminKey] || null, linkedOnServer: true }]
      : [],
    canSend,
    canReceive: spec.receiveKeys.every(envSet) && boundOrg === orgId && linksOk,
    missing,
    callbackUrl: `${base}${spec.callbackPath}`,
    notes: `${spec.notes} ${ENV_ONLY_NOTE}`,
  };
}

async function buildChannelStatuses(sql: SqlTag, orgId: string): Promise<ChannelStatus[]> {
  const [config, devices] = await Promise.all([
    loadChannelConfig(sql, orgId),
    listSubscribedDevices(sql, orgId),
  ]);
  const base = publicBaseUrl();
  const links = parseApproverLinks(config[APPROVER_LINKS_KEY] ?? '{}') ?? {};
  // A callback for any org but the default one has to say which org it is for.
  const orgQuery = orgId === defaultChannelOrgId() ? '' : `?org=${encodeURIComponent(orgId)}`;

  const adapters: ChannelStatus[] = CHANNEL_ADAPTERS.map((adapter) => {
    const ready = adapter.readiness(config);
    const status: ChannelStatus = {
      id: adapter.id,
      label: adapter.label,
      enabled: channelEnabled(config, adapter.id),
      answersAny: answersAnyRequest(config, adapter.id),
      approvers: (adapter.approvers?.(config) ?? []).map((id) => ({
        id: `${adapter.id}:${id}`, adminId: links[`${adapter.id}:${id}`.toLowerCase()] ?? null,
      })),
      canSend: ready.canSend,
      canReceive: ready.canReceive,
      missing: [...ready.missing],
      // Email and phone notifications have no provider callback to register.
      callbackUrl: adapter.verifyCallback ? `${base}/api/approval-channels/${adapter.id}${orgQuery}` : null,
      notes: ADAPTER_NOTES[adapter.id],
    };
    if (adapter.id === 'push') {
      status.subscribedDevices = devices?.length ?? null;
      status.devices = devices ?? [];
    }
    return status;
  });

  return [...adapters, ...ENV_CHANNELS.map((spec) => (
    envChannelStatus(spec, orgId, base, answersAnyRequest(config, spec.id))
  ))];
}

/** True when a pending approval created now would be handed to this channel. */
function willDeliver(channel: ChannelStatus): boolean {
  if (!channel.enabled || !channel.canSend) return false;
  // With no phone subscribed the push adapter has nobody to notify.
  if (channel.id === 'push') return (channel.subscribedDevices ?? 0) > 0;
  return true;
}

/**
 * Bring the last test approval to rest. An overdue one is expired the same
 * way every other overdue approval is. An approved one is closed as completed,
 * because no agent is waiting to run anything and report an outcome: left at
 * "running" it would later be flagged as a lost outcome.
 */
async function settleTestApproval(
  sql: SqlTag,
  orgId: string,
  latest: ChannelTestApprovalRow | null,
): Promise<ChannelTestApprovalRow | null> {
  if (!latest) return null;
  const actionId = latest.action_id;
  let row = latest;

  if (row.status === 'pending_approval' && isApprovalOverdue(row)) {
    const expired = await expireOverdueApproval(sql, orgId, actionId);
    if (expired) {
      void publishOrgEvent(EVENTS.ACTION_UPDATED, { orgId, action: expired });
      // Rewrites the channel messages and kills the links. After the response: it calls providers.
      after(() => clearApprovalNotifications(sql, {
        orgId, actionId, decision: 'expire', resolvedBy: 'system:expiry', resolvedVia: 'expiry',
      }));
      return { ...row, status: 'expired' };
    }
    // Answered between the read and the flip. Read it again and carry on.
    const reread = await getLatestChannelTestApproval(sql, orgId);
    if (!reread || reread.action_id !== actionId) return reread;
    row = reread;
  }

  if (row.status === 'running') {
    const closed = await updateActionOutcome(
      sql, orgId, actionId,
      { status: 'completed', output_summary: TEST_CLOSED_SUMMARY },
      { gateStatus: 'running', closeSource: 'outcome' },
    );
    if (closed) {
      void publishOrgEvent(EVENTS.ACTION_UPDATED, { orgId, action: closed });
      return { ...row, status: 'completed' };
    }
  }
  return row;
}

function testState(row: ChannelTestApprovalRow): TestState {
  switch (row.status) {
    case 'pending_approval': return 'pending';
    case 'expired': return 'expired';
    case 'failed': return 'denied';
    case 'running':
    case 'completed':
      return row.approved_by ? 'approved' : 'closed';
    default: return 'closed';
  }
}

async function testView(sql: SqlTag, orgId: string, row: ChannelTestApprovalRow | null): Promise<TestView | null> {
  if (!row) return null;
  const state = testState(row);
  return {
    action_id: row.action_id,
    state,
    created_at: row.created_at,
    expires_at: row.approval_expires_at,
    answered_by: state === 'approved' && row.approved_by ? publicActorLabel(row.approved_by) : null,
    delivered: await listNotifiedChannels(sql, orgId, row.action_id),
  };
}

/** GET /api/approval-channels: one entry per channel, and the last test approval. */
export async function GET(request: Request) {
  try {
    const refusal = adminOrRefusal(request);
    if (refusal) return refusal;
    const orgId = getOrgId(request);
    const sql = getSql();

    const [channels, admins, latest] = await Promise.all([
      buildChannelStatuses(sql, orgId),
      listLinkableAdmins(sql, orgId),
      getLatestChannelTestApproval(sql, orgId),
    ]);
    const settled = await settleTestApproval(sql, orgId, latest);

    return NextResponse.json({
      channels,
      // Who an approver can be linked to.
      admins,
      test: await testView(sql, orgId, settled),
      // True when every channel is talking to the local emulator instead of the real providers.
      emulator: isEmulatorMode(),
    });
  } catch (err) {
    return apiErrorResponse(err, 'APPROVAL_CHANNELS');
  }
}

/**
 * POST /api/approval-channels { action: 'test' }
 *
 * Creates one real pending approval through the same function the guard's
 * record path uses (recordRunningAction), so it lands in the Approvals inbox
 * and fans out through fireApprovalSurfaces like any other. What makes it a
 * test: the goal says TEST first, it carries no act and no execution claim
 * (an approved test can never be matched as a grant for a real action), its
 * risk is 0, and no agent is waiting on the answer.
 */
export async function POST(request: Request) {
  try {
    const refusal = adminOrRefusal(request);
    if (refusal) return refusal;

    const body = await request.json().catch(() => null);
    if (body?.action !== 'test') {
      return NextResponse.json({ error: 'Unknown action. The only supported action is "test".' }, { status: 400 });
    }

    const orgId = getOrgId(request);
    const userId = getUserId(request) || 'unknown';
    const sql = getSql();

    // One test at a time.
    const previous = await settleTestApproval(sql, orgId, await getLatestChannelTestApproval(sql, orgId));
    if (previous?.status === 'pending_approval') {
      return NextResponse.json({
        error: 'A test approval is still waiting for an answer. Answer it from any channel or on the Approvals page, or let it expire, then send another.',
        code: 'TEST_APPROVAL_PENDING',
        action_id: previous.action_id,
        expires_at: previous.approval_expires_at,
      }, { status: 409 });
    }

    const channels = await buildChannelStatuses(sql, orgId);
    const attempted = channels.filter(willDeliver).map((channel) => channel.id);
    if (attempted.length === 0) {
      return NextResponse.json({
        error: 'No approval channel can send yet. Finish setting up at least one channel, then send a test.',
        code: 'NO_CHANNEL_READY',
      }, { status: 409 });
    }

    const record = await recordRunningAction(sql, orgId, {
      agent_id: CHANNEL_TEST_AGENT_ID,
      agent_name: 'DashClaw channel test',
      action_type: 'test',
      declared_goal: TEST_GOAL,
      reasoning: 'Test approval sent from the Integrations page. No agent is waiting on the answer.',
      trigger: 'approval_channel_test',
      // 0 on purpose. Resolution feeds every answered approval to risk
      // calibration and this route cannot opt a row out of that. At risk 0 an
      // approved test cannot raise the interrupt threshold and cannot extend
      // relief to anything riskier than 0.
      risk_score: 0,
      reversible: true,
      // Nothing waits on the answer, so an unanswered test expires within the hour.
      self_test: true,
    }, {
      decision: 'require_approval',
      risk_score: 0,
      reason: 'Approval channel test requested by an admin',
      matched_policies: [],
    }, CHANNEL_TEST_PRINCIPAL);

    if (!record.recorded || !record.action_id) {
      return NextResponse.json({ error: 'The test approval could not be created.' }, { status: 500 });
    }

    logActivity({
      orgId, actorId: userId, action: 'approval_channels.test_sent',
      resourceType: 'action', resourceId: record.action_id,
      details: { attempted }, request,
    }, sql);

    // 202: the approval exists, delivery happens after this response. GET
    // reports which channels recorded a delivered message.
    return NextResponse.json({ ok: true, action_id: record.action_id, attempted }, { status: 202 });
  } catch (err) {
    return apiErrorResponse(err, 'APPROVAL_CHANNELS');
  }
}
