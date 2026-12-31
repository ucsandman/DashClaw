/**
 * The stored half of the channel policy: which settings hold it and what they
 * may contain. Kept apart from policy.ts so the settings repository, the
 * settings route and the Integrations page can use it without loading the gate.
 */
import { REMOTE_APPROVAL_CHANNELS, REMOTE_APPROVAL_ROUTING_KEY, type RemoteApprovalChannel } from '../remoteApprovalRouting';

const ANSWER_ANY_PREFIX = 'DASHCLAW_APPROVALS_ANY_';

/** Which DashClaw admin each channel approver is, as JSON. */
export const APPROVER_LINKS_KEY = 'APPROVAL_APPROVER_LINKS';

export function answerAnyKey(channel: RemoteApprovalChannel): string {
  return `${ANSWER_ANY_PREFIX}${channel.toUpperCase()}`;
}

/** The "answer any request" switches, one per channel. */
export const ANSWER_ANY_KEYS: readonly string[] = REMOTE_APPROVAL_CHANNELS.map(answerAnyKey);

/**
 * Who may answer what. Read from this org's settings only, never from env. None
 * of them is a secret.
 */
export const CHANNEL_POLICY_KEYS: readonly string[] = [...ANSWER_ANY_KEYS, APPROVER_LINKS_KEY, REMOTE_APPROVAL_ROUTING_KEY];

const LINK_ACTOR_RE = /^(?:slack|teams|email|sms|pagerduty):[^\s"\\]{1,254}$/;
const LINK_ADMIN_RE = /^[\w.:-]{1,128}$/;
const MAX_LINKS = 200;

/**
 * Channel identity to DashClaw admin, e.g. {"slack:U123": "usr_ann"}. Null
 * when the stored value is not exactly that shape, so a bad save is refused
 * and a bad row links nobody.
 */
export function parseApproverLinks(value: unknown): Record<string, string> | null {
  let parsed: unknown;
  try {
    parsed = typeof value === 'string' ? JSON.parse(value) : value;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.length > MAX_LINKS) return null;
  const links: Record<string, string> = Object.create(null);
  for (const [actor, admin] of entries) {
    if (!LINK_ACTOR_RE.test(actor) || typeof admin !== 'string' || !LINK_ADMIN_RE.test(admin)) return null;
    links[actor.toLowerCase()] = admin;
  }
  return links;
}

/**
 * True for a write that lets a channel answer more than it could: a switch
 * turned on, or a change to who the approvers are. Only a signed in person may
 * make it. An API key, which an agent may hold, can still turn a switch off.
 * `value` is undefined when the setting is being deleted.
 */
export function widensChannelPolicy(key: unknown, value: unknown): boolean {
  if (key === APPROVER_LINKS_KEY) return true;
  return typeof key === 'string' && ANSWER_ANY_KEYS.includes(key) && value !== undefined && value !== 'false';
}

/** What decides who a channel's answers come from: its approver list, and what proves or delivers an answer. */
const IDENTITY_KEYS: Partial<Record<RemoteApprovalChannel, readonly string[]>> = {
  slack: ['SLACK_APPROVER_USER_IDS', 'SLACK_SIGNING_SECRET', 'SLACK_TEAM_ID', 'SLACK_BOT_TOKEN', 'SLACK_APPROVAL_CHANNEL_ID', 'SLACK_CHANNEL_ID'],
  teams: ['TEAMS_APPROVER_AAD_IDS', 'TEAMS_APP_ID', 'TEAMS_APP_PASSWORD', 'TEAMS_TENANT_ID', 'TEAMS_CONVERSATION_REF'],
  email: ['APPROVAL_EMAIL_TO', 'APPROVAL_EMAIL_FROM', 'RESEND_API_KEY', 'SENDGRID_API_KEY', 'SENDGRID_FROM_EMAIL', 'ALERT_FROM_EMAIL'],
  sms: ['SMS_APPROVER_NUMBERS', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_PHONE_NUMBER'],
  pagerduty: ['PAGERDUTY_APPROVER_USER_IDS', 'PAGERDUTY_WEBHOOK_SECRET', 'PAGERDUTY_ROUTING_KEY'],
};

/**
 * The channels this write could hand to somebody else, or hand more requests
 * to. Harmless on a strict channel, where a person has to link every approver.
 * On a channel that answers any request it needs a signed in person: otherwise
 * a key could put its own mailbox on the list and approve its own requests.
 */
export function channelsReachedBy(key: unknown, value: unknown): readonly RemoteApprovalChannel[] {
  if (key === REMOTE_APPROVAL_ROUTING_KEY) return REMOTE_APPROVAL_CHANNELS;
  return REMOTE_APPROVAL_CHANNELS.filter((channel) => (
    IDENTITY_KEYS[channel]?.includes(String(key))
    || (key === `DASHCLAW_APPROVALS_${channel.toUpperCase()}` && value !== 'false')
  ));
}
