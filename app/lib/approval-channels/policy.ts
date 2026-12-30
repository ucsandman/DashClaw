/**
 * What a channel may show and who may answer there. One gate, asked twice:
 * when a request is sent (does this message get buttons, a link or a code?)
 * and again when an answer comes back (is it still allowed right now?).
 *
 * Strict is the default on every channel. It is the rule Telegram and Discord
 * follow since 5.41, in app/lib/remoteApprovals.ts:
 *   - the message carries fixed descriptions, never text an agent wrote;
 *   - only a request buildRemoteApprovalPreview() calls interactive can be
 *     answered there, and everything else is a link to the full review;
 *   - the person answering is linked to a current DashClaw admin who did not
 *     create the request.
 *
 * An admin can let ONE channel answer any request with the switch
 * DASHCLAW_APPROVALS_ANY_<CHANNEL>. Such a channel shows the full request and
 * takes an answer to it from anyone on its approver list. Nobody may answer a
 * request they created, in either mode. And no channel answers a request it
 * cannot show: a command whose client hid part of it without saying what, or
 * one that DashClaw stored differently from what the approval covers.
 *
 * The switch, the approver links and the routing rules are read from this
 * org's settings only, never from the environment, so there is one place to
 * look and every change has an audit entry.
 */
import { computeActContentHash } from '../act-content-hash';
import { isUnboundMaskedAct } from '../act-fingerprint';
import { getActionRecord } from '../repositories/actions.repository';
import {
  buildRemoteApprovalPreview,
  getRemoteApprovalDestination,
  guardedAct,
  loadRemoteApprovalGuard,
  remoteApprovalAllowedOn,
  type RemoteApprovalAction,
  type RemoteApprovalPreview,
} from '../remoteApprovals';
import { REMOTE_APPROVAL_ROUTING_KEY } from '../remoteApprovalRouting';
import type { SqlTag } from '../types/db';
import { listLinkableAdmins } from './approver-accounts';
import { channelEnabled, loadChannelConfig } from './config';
import { buildApprovalContent, buildBoundedContent, maskMayHideACommand, storedActorId } from './message';
import { answerAnyKey, APPROVER_LINKS_KEY, parseApproverLinks } from './policy-settings';
import { CHANNEL_TEST_AGENT_ID, CHANNEL_TEST_PRINCIPAL } from './test-approval';
import type { ApprovalActionView, ApprovalChannel, ApprovalMessageContent, ChannelConfig } from './types';

/** True only when an admin switched this channel to "answer any request". Anything but 'true' is strict. */
export function answersAnyRequest(config: ChannelConfig, channel: ApprovalChannel): boolean {
  return config[answerAnyKey(channel)] === 'true';
}

/** The two channels set up on the server have one approver each, and link that person there too. */
const SERVER_CHANNELS = {
  telegram: { admin: 'TELEGRAM_APPROVER_DASHCLAW_USER_ID', receives: 'TELEGRAM_WEBHOOK_SECRET' },
  discord: { admin: 'DISCORD_APPROVER_DASHCLAW_USER_ID', receives: 'DISCORD_PUBLIC_KEY' },
} as const;

/**
 * Created by the "Send test approval" button. The server stamps created_by on
 * every request. A workspace import can carry any row, so the test is also
 * held to what makes it harmless: it names no act, and approving it releases
 * nothing.
 */
function isTestRequest(action: RemoteApprovalAction): boolean {
  return action.created_by === CHANNEL_TEST_PRINCIPAL && action.agent_id === CHANNEL_TEST_AGENT_ID
    && !action.act_content_hash && !action.guard_decision_id;
}

/**
 * Creators that are not a person: an API key, the instance key, an agent
 * connected through OAuth, DashClaw itself, and local development without a key.
 * Anybody else who creates a request is a signed in person.
 */
const MACHINE_CREATOR_RE = /^(?:key_|oauth:|system:|operator$|dev$)/;

export interface Approver {
  /** What the action row stores: the linked admin's id, else the masked channel identity. */
  recordedAs: string;
  /** The linked DashClaw admin, when there is one. */
  adminId: string | null;
}

export interface ApprovalGate {
  /** The full action row this gate was built from. */
  action: RemoteApprovalAction;
  config: ChannelConfig;
  /** Whether the org's routing rules send this request to this channel at all. */
  routedTo(channel: ApprovalChannel): boolean;
  /** Whether this request reads in full on this channel. False means fixed descriptions only. */
  showsFullRequest(channel: ApprovalChannel): boolean;
  /** Who this person answers as, or null when they may not answer this request on this channel. */
  approver(channel: ApprovalChannel, actorId: string): Approver | null;
  /** The bounded facts for one approver. `interactive` is true only when they may answer. */
  preview(channel: ApprovalChannel, actorId: string): RemoteApprovalPreview;
  /** The words this channel may carry. */
  content(channel: ApprovalChannel): ApprovalMessageContent;
}

/**
 * Build the gate for one request. Throws when any part of the policy cannot
 * be read, on the way out as well as on the way in: a request that is not sent
 * is still waiting in DashClaw, while one sent against unread rules may reach
 * a place the admin ruled out.
 */
export async function loadApprovalGate(
  sql: SqlTag,
  orgId: string,
  actionId: string,
  options: { config?: ChannelConfig } = {},
): Promise<ApprovalGate | null> {
  const [action, config] = await Promise.all([
    getActionRecord(sql, orgId, actionId) as Promise<RemoteApprovalAction | null>,
    options.config ?? loadChannelConfig(sql, orgId, { failClosed: true }),
  ]);
  if (!action) return null;

  const links = parseApproverLinks(config[APPROVER_LINKS_KEY] ?? '{}') ?? {};
  const mayBeLinked = Object.keys(links).length > 0
    || Object.values(SERVER_CHANNELS).some(({ admin }) => process.env[admin]);
  const [guard, linkable] = await Promise.all([
    loadRemoteApprovalGuard(sql, orgId, action),
    mayBeLinked ? listLinkableAdmins(sql, orgId) : [],
  ]);
  const admins = new Set(linkable.map((admin) => admin.id));
  const createdBy = typeof action.created_by === 'string' ? action.created_by : '';
  const test = isTestRequest(action);
  const eligible = buildRemoteApprovalPreview(action, guard, true).choices.length > 0;

  const linkedAdmin = (channel: ApprovalChannel, actorId: string): string | null => {
    // A phone notification is answered by the signed in person themselves.
    if (channel === 'push') return actorId.slice('push:'.length) || null;
    if (channel === 'telegram' || channel === 'discord') return process.env[SERVER_CHANNELS[channel].admin] || null;
    return links[actorId.toLowerCase()] ?? null;
  };

  // A message can show the act the guard stored. The approval covers the one
  // act_content_hash was made from. They differ when DashClaw masked a secret
  // on the way in, or when the guard decision is gone. And a secret that is
  // masked only in the message may stand where a second command runs.
  const act = guardedAct(guard);
  const hiddenPart = isUnboundMaskedAct(act) || (action.act_content_hash ?? null) !== computeActContentHash(act)
    || maskMayHideACommand(action as unknown as ApprovalActionView, guard?.context);

  const approver: ApprovalGate['approver'] = (channel, actorId) => {
    if (!actorId.startsWith(`${channel}:`) || actorId.length <= channel.length + 1) return null;
    // Turning a channel off also stops the messages that are already out.
    if (channel !== 'telegram' && channel !== 'discord' && !channelEnabled(config, channel)) return null;
    if (channel === 'telegram' || channel === 'discord') {
      // Only the one person the server names, and only while a press can be verified.
      if (actorId !== `${channel}:${getRemoteApprovalDestination(channel, orgId)}`) return null;
      if (!process.env[SERVER_CHANNELS[channel].receives]) return null;
    }
    const adminId = linkedAdmin(channel, actorId);
    if (createdBy && (createdBy === actorId || createdBy === adminId)) return null;
    // A person created this one, and nothing says who is answering. It could be
    // the same person, so they answer in DashClaw, or an admin links them.
    if (createdBy && !adminId && !MACHINE_CREATOR_RE.test(createdBy)) return null;
    // Part of what this approval covers is not in the message, and a second
    // command may be in there. Only the DashClaw page can say so.
    if (hiddenPart) return null;
    // A link is a statement about who this is. If that person is no longer an
    // admin here, the channel identity stops working too, in either mode. The
    // phone's own route checks the signed in person's role itself.
    if (adminId && channel !== 'push' && !admins.has(adminId)) return null;
    const answersAs = { recordedAs: adminId ?? storedActorId(actorId), adminId };
    if (answersAnyRequest(config, channel) || test) return answersAs;
    return eligible && adminId && createdBy ? answersAs : null;
  };

  const showsFullRequest = (channel: ApprovalChannel) => answersAnyRequest(config, channel) || test;

  return {
    action,
    config,
    // The admin asked for the test on every channel, so no rule holds it back.
    routedTo: (channel) => test || remoteApprovalAllowedOn(channel, config[REMOTE_APPROVAL_ROUTING_KEY], action, guard),
    showsFullRequest,
    approver,
    preview: (channel, actorId) => buildRemoteApprovalPreview(action, guard, approver(channel, actorId) !== null),
    content: (channel) => (showsFullRequest(channel)
      ? buildApprovalContent(action as unknown as ApprovalActionView, guard?.context)
      // The description of an eligible request is a fixed sentence, so it is
      // the same for a reader who may not answer it.
      : buildBoundedContent(buildRemoteApprovalPreview(action, guard, true), action as unknown as ApprovalActionView)),
  };
}
