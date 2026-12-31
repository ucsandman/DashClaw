/**
 * Where each provider's API lives, and the one switch that points all of them
 * at the local channel emulator.
 *
 * DASHCLAW_CHANNEL_EMULATOR_URL exists so the mobile acceptance harness can
 * prove every channel end to end without a Slack workspace, a phone number or
 * a pager. It is honored ONLY for a loopback address: a bot token or auth
 * token can never be sent to another machine by setting it, whatever value an
 * operator (or an agent that can write env files) puts there.
 */

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

let warned = false;

/** The emulator origin, or null when unset or not loopback. */
export function channelEmulatorUrl(): string | null {
  const raw = process.env.DASHCLAW_CHANNEL_EMULATOR_URL;
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' || !LOOPBACK_HOSTS.has(url.hostname) || url.username || url.password) {
    if (!warned) {
      warned = true;
      console.error('[approval-channels] DASHCLAW_CHANNEL_EMULATOR_URL ignored: only an http loopback address is accepted');
    }
    return null;
  }
  if (!warned) {
    warned = true;
    console.warn(`[approval-channels] EMULATOR MODE: approval channels talk to ${url.origin}, not the real providers`);
  }
  return url.origin;
}

export function isEmulatorMode(): boolean {
  return channelEmulatorUrl() !== null;
}

export type ProviderApi =
  | 'slack'
  | 'twilio'
  | 'pagerdutyEvents'
  | 'resend'
  | 'sendgrid'
  | 'teamsLogin'
  | 'botFrameworkOpenId'
  | 'telegram'
  | 'discord';

const REAL: Record<ProviderApi, string> = {
  slack: 'https://slack.com/api',
  twilio: 'https://api.twilio.com',
  pagerdutyEvents: 'https://events.pagerduty.com',
  resend: 'https://api.resend.com',
  sendgrid: 'https://api.sendgrid.com',
  teamsLogin: 'https://login.microsoftonline.com',
  botFrameworkOpenId: 'https://login.botframework.com/v1/.well-known/openidconfiguration',
  telegram: 'https://api.telegram.org',
  discord: 'https://discord.com/api/v10',
};

/** Path under the emulator origin that stands in for each provider API. */
const EMULATED: Record<ProviderApi, string> = {
  slack: '/slack/api',
  twilio: '/twilio',
  pagerdutyEvents: '/pagerduty',
  resend: '/resend',
  sendgrid: '/sendgrid',
  teamsLogin: '/teams/login',
  botFrameworkOpenId: '/teams/botframework/.well-known/openidconfiguration',
  telegram: '/telegram',
  discord: '/discord/api/v10',
};

/** Base URL for a provider API, no trailing slash. */
export function providerApiBase(api: ProviderApi): string {
  const emulator = channelEmulatorUrl();
  return emulator ? `${emulator}${EMULATED[api]}` : REAL[api];
}

/**
 * This instance's public origin, no trailing slash. The same derivation the
 * outbound approval webhooks use, so a link in an email and a link in a
 * webhook always point at the same host.
 */
export function publicBaseUrl(): string {
  const raw = process.env.NEXTAUTH_URL
    || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : 'http://localhost:3000');
  return raw.replace(/\/+$/, '');
}

/** Hosts a Web Push subscription endpoint may live on. Anything else is refused (SSRF). */
const PUSH_SERVICE_HOST_SUFFIXES = [
  'fcm.googleapis.com',
  'android.googleapis.com',
  'updates.push.services.mozilla.com',
  'push.services.mozilla.com',
  'notify.windows.com',
  'push.apple.com',
];

/** True when `endpoint` is an https URL on a known push service (or the loopback emulator). */
export function isAllowedPushEndpoint(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  const emulator = channelEmulatorUrl();
  if (emulator && url.origin === emulator) return true;
  if (url.protocol !== 'https:') return false;
  const host = url.hostname.toLowerCase();
  return PUSH_SERVICE_HOST_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`));
}

/** Hosts a Bot Framework serviceUrl may live on. Anything else is refused (SSRF). */
const TEAMS_SERVICE_HOST_SUFFIXES = [
  // Not the bare trafficmanager.net: anyone can register a name under it.
  'smba.trafficmanager.net',
  'botframework.com',
  'teams.microsoft.com',
  // No US government hosts: that cloud signs with another issuer, which teams.ts does not accept.
];

/** True when `serviceUrl` is an https URL on a known Bot Framework host (or the loopback emulator). */
export function isAllowedTeamsServiceUrl(serviceUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(serviceUrl);
  } catch {
    return false;
  }
  const emulator = channelEmulatorUrl();
  if (emulator && url.origin === emulator) return true;
  if (url.protocol !== 'https:') return false;
  const host = url.hostname.toLowerCase();
  return TEAMS_SERVICE_HOST_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`));
}

/** Discord may block API requests whose User-Agent is not in this form. */
export const DISCORD_USER_AGENT = `DiscordBot (https://github.com/ucsandman/DashClaw, ${process.env.NEXT_PUBLIC_DASHCLAW_VERSION || '1'})`;
