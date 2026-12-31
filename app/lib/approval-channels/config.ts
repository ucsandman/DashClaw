/**
 * Channel configuration: one flat map of setting name to value per org.
 *
 * Two sources, same key names:
 *   1. Org settings (the /integrations page). This is the click path.
 *   2. Process env, for the instance's default org only. This is how Telegram
 *      and Discord have always been configured, and what a self-hoster with a
 *      single org reaches for first.
 *
 * Env never reaches a second org: on a multi-tenant instance one tenant must
 * not be able to borrow the operator's Slack app or receive its approvals.
 *
 * In emulator mode credentials come from env ONLY. The harness supplies
 * throwaway secrets through env, and real secrets stored for the org are never
 * loaded into a process that is talking to an emulator. The on and off switches
 * hold no secret, so they still work there.
 */
import { readSettingValue } from '../setting-value';
import { getSettings } from '../repositories/settings.repository';
import type { SqlTag } from '../types/db';
import { isEmulatorMode } from './endpoints';
import { CHANNEL_POLICY_KEYS } from './policy-settings';
import type { AdapterChannel, ChannelConfig } from './types';

/** Every setting an approval channel reads. Also the allowlist for what is copied out of env. */
export const CHANNEL_CONFIG_KEYS = [
  // Slack
  'SLACK_BOT_TOKEN', 'SLACK_SIGNING_SECRET', 'SLACK_APPROVAL_CHANNEL_ID', 'SLACK_CHANNEL_ID',
  'SLACK_APPROVER_USER_IDS', 'SLACK_TEAM_ID',
  // Microsoft Teams (Bot Framework)
  'TEAMS_APP_ID', 'TEAMS_APP_PASSWORD', 'TEAMS_TENANT_ID', 'TEAMS_APPROVER_AAD_IDS',
  'TEAMS_CONVERSATION_REF',
  // Email
  'RESEND_API_KEY', 'SENDGRID_API_KEY', 'SENDGRID_FROM_EMAIL', 'APPROVAL_EMAIL_TO',
  'APPROVAL_EMAIL_FROM', 'ALERT_FROM_EMAIL',
  // SMS (Twilio)
  'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_PHONE_NUMBER', 'SMS_APPROVER_NUMBERS',
  // PagerDuty
  'PAGERDUTY_ROUTING_KEY', 'PAGERDUTY_WEBHOOK_SECRET', 'PAGERDUTY_APPROVER_USER_IDS',
  // Web push (phone app)
  'VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_SUBJECT',
  // Per-channel off switches ('false' disables; anything else leaves it on)
  'DASHCLAW_APPROVALS_SLACK', 'DASHCLAW_APPROVALS_TEAMS', 'DASHCLAW_APPROVALS_EMAIL',
  'DASHCLAW_APPROVALS_SMS', 'DASHCLAW_APPROVALS_PAGERDUTY', 'DASHCLAW_APPROVALS_PUSH',
] as const;

/** Never copied out of env: see policy-settings.ts. */
const POLICY_KEY_SET: ReadonlySet<string> = new Set(CHANNEL_POLICY_KEYS);

const KEY_SET: ReadonlySet<string> = new Set([...CHANNEL_CONFIG_KEYS, ...CHANNEL_POLICY_KEYS]);

/** Settings DashClaw writes itself while running (never a secret). */
const RUNTIME_WRITTEN_KEYS: ReadonlySet<string> = new Set(['TEAMS_CONVERSATION_REF']);

/** The per-channel on and off switches: DASHCLAW_APPROVALS_SLACK and friends. */
function isSwitch(key: string): boolean {
  return key.startsWith('DASHCLAW_APPROVALS_');
}

const ORG_ID_RE = /^org_[A-Za-z0-9_-]{1,64}$/;

/** The org that env-level channel configuration belongs to. */
export function defaultChannelOrgId(): string {
  const configured = process.env.DASHCLAW_APPROVAL_CHANNEL_ORG_ID;
  return configured && ORG_ID_RE.test(configured) ? configured : 'org_default';
}

/**
 * Which org an inbound callback is for: the `org` query parameter on the
 * callback URL the operator registered with the provider, else the default
 * org. The value only selects WHICH secret must verify the request. It grants
 * nothing by itself, and a callback verified with org A's secret can only ever
 * resolve org A's actions.
 */
export function resolveCallbackOrgId(query: URLSearchParams): string | null {
  const raw = query.get('org');
  if (raw === null || raw === '') return defaultChannelOrgId();
  return ORG_ID_RE.test(raw) ? raw : null;
}

function envConfig(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of CHANNEL_CONFIG_KEYS) {
    const value = process.env[key];
    if (typeof value === 'string' && value !== '') out[key] = value;
  }
  return out;
}

/** Load the merged channel configuration for one org. Org settings win over env. */
export async function loadChannelConfig(
  sql: SqlTag,
  orgId: string,
  options: { failClosed?: boolean } = {},
): Promise<ChannelConfig> {
  const isDefaultOrg = orgId === defaultChannelOrgId();
  const config: Record<string, string> = isDefaultOrg ? envConfig() : {};
  // Under the local emulator only env is trusted for credentials, so a stored
  // real secret is never sent to the emulator. Keys DashClaw writes itself at
  // runtime (no secret in them) are still read, so install flows can be tested.
  const emulated = isEmulatorMode();

  let rows: Record<string, unknown>[] = [];
  try {
    rows = await getSettings(sql, orgId);
  } catch (err) {
    // An inbound decision must never be judged against a configuration we
    // could not fully read: a stored off switch or a shortened approver list
    // would be silently ignored. The caller answers "try again later".
    if (options.failClosed) throw err;
    // Sending: settings unavailable (fresh schema, transient DB error) falls
    // back to env so an env-configured instance keeps delivering approvals.
    console.warn('[approval-channels] settings read failed; using env only:', (err as Error)?.message);
    return config;
  }
  for (const row of rows) {
    const key = String(row.key ?? '');
    if (!KEY_SET.has(key)) continue;
    if (emulated && !isSwitch(key) && !POLICY_KEY_SET.has(key) && (!RUNTIME_WRITTEN_KEYS.has(key) || key in config)) continue;
    const { value, unreadable } = readSettingValue(orgId, row);
    // The environment value it replaced does not come back: that may be the
    // very secret somebody rotated away. The Slack workspace check is optional,
    // so an empty value would switch it off: keep one that matches no workspace.
    if (unreadable && key === 'SLACK_TEAM_ID') config[key] = 'unreadable';
    else if (unreadable) delete config[key];
    else if (value) config[key] = value;
  }
  return config;
}

/** False only when the channel's off switch is explicitly 'false'. */
export function channelEnabled(config: ChannelConfig, channel: AdapterChannel): boolean {
  return config[`DASHCLAW_APPROVALS_${channel.toUpperCase()}`] !== 'false';
}

/** Split a comma or whitespace separated list setting into trimmed, non-empty entries. */
export function listSetting(value: string | undefined): string[] {
  if (!value) return [];
  return value.split(/[\s,]+/).map((v) => v.trim()).filter(Boolean);
}
