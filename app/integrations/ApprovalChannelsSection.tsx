'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import {
  ArrowUpRight, Check, CheckCircle2, ChevronRight, CircleDashed, Copy, Loader2, PowerOff, Send,
} from 'lucide-react';
import { answerAnyKey, APPROVER_LINKS_KEY } from '../lib/approval-channels/policy-settings';
import type { RemoteApprovalChannel } from '../lib/remoteApprovalRouting';
import ChannelAnswerPolicy, { type ChannelApprover, type LinkableAdmin } from './ChannelAnswerPolicy';

/**
 * "Approval channels" on /integrations: which of the eight channels can
 * deliver a pending approval and take the answer back, what each one still
 * needs, the callback URL to register with its provider, an on or off switch,
 * which requests it may answer and as whom (ChannelAnswerPolicy), and one
 * button that sends a real, clearly labelled test approval.
 *
 * Reads GET /api/approval-channels, writes the DASHCLAW_APPROVALS_<CHANNEL>
 * switches through POST /api/settings, and sends the test through
 * POST /api/approval-channels. Credentials stay in the page's existing
 * per integration editor, opened from here with onConfigure.
 */

export interface ApprovalChannelStatus {
  id: string;
  label: string;
  enabled: boolean;
  canSend: boolean;
  canReceive: boolean;
  missing: string[];
  callbackUrl: string | null;
  notes: string;
  /** False: only what can be judged safely there. True: an admin let it answer any request. */
  answersAny: boolean;
  approvers: ChannelApprover[];
  subscribedDevices?: number | null;
  devices?: PushDevice[];
}

interface PushDevice {
  id: string;
  adminId: string;
  device: string;
  added_at: string;
}

export interface ApprovalChannelTest {
  action_id: string;
  state: 'pending' | 'approved' | 'denied' | 'expired' | 'closed';
  created_at: string | null;
  expires_at: string | null;
  answered_by: string | null;
  delivered: string[];
}

interface StatusResponse {
  channels: ApprovalChannelStatus[];
  /** Who an approver can be linked to. */
  admins?: LinkableAdmin[];
  test: ApprovalChannelTest | null;
  emulator?: boolean;
}

export type ChannelState = 'ready' | 'sends_only' | 'needs_setup' | 'off';

/**
 * True when somebody can answer a real request here. A channel that answers
 * safe requests only needs an approver who is a current DashClaw admin.
 */
export function hasAnswerer(channel: ApprovalChannelStatus, admins: LinkableAdmin[]): boolean {
  if (channel.answersAny || channel.id === 'push') return true;
  return channel.approvers.some((approver) => admins.some((admin) => admin.id === approver.adminId));
}

/** The one word status a channel row shows. */
export function channelState(channel: ApprovalChannelStatus, admins: LinkableAdmin[] = []): ChannelState {
  if (!channel.enabled) return 'off';
  if (!channel.canSend) return 'needs_setup';
  // Phone notifications need no credentials, but with no phone subscribed nothing is delivered.
  if (channel.id === 'push' && channel.subscribedDevices === 0) return 'needs_setup';
  return channel.canReceive && hasAnswerer(channel, admins) ? 'ready' : 'sends_only';
}

const STATE_UI: Record<ChannelState, { label: string; icon: typeof Check; className: string }> = {
  ready: { label: 'Ready', icon: CheckCircle2, className: 'border-success/20 bg-success-subtle text-success' },
  sends_only: { label: 'Sends only', icon: ArrowUpRight, className: 'border-warning/20 bg-warning-subtle text-warning' },
  needs_setup: { label: 'Needs setup', icon: CircleDashed, className: 'border-border bg-surface-tertiary text-secondary' },
  off: { label: 'Off', icon: PowerOff, className: 'border-border bg-surface-tertiary text-tertiary' },
};

interface ChannelMeta {
  /** The setting the switch writes. Null when the channel is switched by a server environment variable. */
  toggleKey: string | null;
  /** The environment variable that switches it, for channels with no toggleKey. */
  envSwitch?: string;
  /** Which provider screen the callback URL goes on. */
  paste: string | null;
  /** Integration cards on this page that hold the channel's credentials. */
  credentials: Array<{ integration: string; label: string }>;
}

const CHANNEL_META: Record<string, ChannelMeta> = {
  slack: {
    toggleKey: 'DASHCLAW_APPROVALS_SLACK',
    paste: 'Paste it in your Slack app settings under Interactivity and Shortcuts, in the Request URL field.',
    credentials: [{ integration: 'slack', label: 'Slack' }],
  },
  teams: {
    toggleKey: 'DASHCLAW_APPROVALS_TEAMS',
    paste: 'Paste it in the Azure portal on your Azure Bot, under Configuration, in the Messaging endpoint field.',
    credentials: [{ integration: 'teams', label: 'Microsoft Teams' }],
  },
  email: {
    toggleKey: 'DASHCLAW_APPROVALS_EMAIL',
    paste: null,
    credentials: [{ integration: 'resend', label: 'Resend' }, { integration: 'sendgrid', label: 'SendGrid' }],
  },
  sms: {
    toggleKey: 'DASHCLAW_APPROVALS_SMS',
    paste: 'Paste it in Twilio on the phone number\'s Messaging configuration, under "A message comes in", as a Webhook with HTTP POST.',
    credentials: [{ integration: 'twilio', label: 'Twilio' }],
  },
  pagerduty: {
    toggleKey: 'DASHCLAW_APPROVALS_PAGERDUTY',
    paste: 'Paste it in PagerDuty under Integrations, Generic Webhooks (v3), and subscribe it to the event incident.annotated.',
    credentials: [{ integration: 'pagerduty', label: 'PagerDuty' }],
  },
  push: { toggleKey: 'DASHCLAW_APPROVALS_PUSH', paste: null, credentials: [] },
  telegram: {
    toggleKey: null,
    envSwitch: 'DASHCLAW_ALERTS_TELEGRAM',
    paste: 'Register it with Telegram as the bot webhook (setWebhook), with TELEGRAM_WEBHOOK_SECRET as the secret token.',
    credentials: [],
  },
  discord: {
    toggleKey: null,
    envSwitch: 'DASHCLAW_ALERTS_DISCORD',
    paste: 'Paste it in the Discord Developer Portal on your application, under General Information, in the Interactions Endpoint URL field.',
    credentials: [],
  },
};

/** Setting names in the words a person would use. Unknown names are shown as they are. */
const MISSING_LABELS: Record<string, string> = {
  SLACK_BOT_TOKEN: 'The Slack bot token',
  SLACK_SIGNING_SECRET: 'The Slack signing secret, so button clicks can be verified',
  SLACK_APPROVAL_CHANNEL_ID: 'The Slack channel approvals are posted to',
  SLACK_APPROVER_USER_IDS: 'Slack member ids of the people allowed to answer',
  TEAMS_APP_ID: 'The Teams bot app id',
  TEAMS_APP_PASSWORD: 'The Teams bot app password',
  TEAMS_TENANT_ID: 'Your Microsoft tenant id',
  TEAMS_APPROVER_AAD_IDS: 'Microsoft Entra object ids of the people allowed to answer',
  TEAMS_CONVERSATION_REF: 'An approver still has to add the DashClaw bot to their personal Teams chat',
  RESEND_API_KEY: 'An email provider key (Resend or SendGrid)',
  APPROVAL_EMAIL_TO: 'Email addresses of the approvers',
  APPROVAL_EMAIL_FROM: 'A sender address for approval email',
  NEXTAUTH_SECRET: 'NEXTAUTH_SECRET has to be set on the server so approval links can be signed',
  TWILIO_ACCOUNT_SID: 'The Twilio account SID',
  TWILIO_AUTH_TOKEN: 'The Twilio auth token',
  TWILIO_PHONE_NUMBER: 'The Twilio phone number texts are sent from',
  SMS_APPROVER_NUMBERS: 'Phone numbers of the people allowed to answer',
  PAGERDUTY_ROUTING_KEY: 'The PagerDuty Events API routing key',
  PAGERDUTY_WEBHOOK_SECRET: 'The signing secret PagerDuty shows when you create the webhook',
  PAGERDUTY_APPROVER_USER_IDS: 'PagerDuty user ids of the people allowed to answer',
  TELEGRAM_BOT_TOKEN: 'The Telegram bot token',
  TELEGRAM_ADMIN_CHAT_ID: 'The Telegram chat id of the admin who answers',
  TELEGRAM_WEBHOOK_SECRET: 'A webhook secret, so Telegram updates can be verified',
  TELEGRAM_APPROVER_ORG_ID: 'The org whose approvals Telegram may answer',
  DISCORD_BOT_TOKEN: 'The Discord bot token',
  DISCORD_APPROVER_USER_ID: 'The Discord user id of the approver',
  DISCORD_PUBLIC_KEY: 'The Discord application public key, so button clicks can be verified',
  DISCORD_APPROVER_ORG_ID: 'The org whose approvals Discord may answer',
};

/** Items that are not a field anyone types into, so the setting name is not shown beside them. */
const NOT_A_FIELD = new Set(['TEAMS_CONVERSATION_REF', 'NEXTAUTH_SECRET']);

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Sample status for the public demo, where there is no org to read. */
const DEMO_STATUS: StatusResponse = {
  channels: [
    { id: 'slack', label: 'Slack', answersAny: true, approvers: [{ id: 'slack:U0DEMO001', adminId: null }], enabled: true, canSend: true, canReceive: true, missing: [], callbackUrl: 'https://dashclaw.example.com/api/approval-channels/slack', notes: 'Posts a card with Approve and Deny buttons to one Slack channel. Only the listed members can answer.' },
    { id: 'teams', label: 'Microsoft Teams', answersAny: false, approvers: [{ id: 'teams:00000000-0000-4000-8000-000000000001', adminId: null }], enabled: true, canSend: false, canReceive: true, missing: ['TEAMS_CONVERSATION_REF'], callbackUrl: 'https://dashclaw.example.com/api/approval-channels/teams', notes: "Sends a card to each approver's personal chat with the DashClaw bot. Each approver adds the bot to their own chat once." },
    { id: 'email', label: 'Email', answersAny: false, approvers: [{ id: 'email:dana@example.com', adminId: 'usr_demo_admin' }], enabled: true, canSend: true, canReceive: true, missing: [], callbackUrl: null, notes: 'Sends each approver their own message with single use links. A link stops working the moment the approval is answered anywhere.' },
    { id: 'sms', label: 'SMS', answersAny: false, approvers: [{ id: 'sms:+15005550001', adminId: null }], enabled: false, canSend: true, canReceive: true, missing: [], callbackUrl: 'https://dashclaw.example.com/api/approval-channels/sms', notes: 'Texts each approver a code and a single use link. They answer by replying YES or NO with the code. Both stop working the moment the approval is answered anywhere.' },
    { id: 'pagerduty', label: 'PagerDuty', answersAny: false, approvers: [], enabled: true, canSend: true, canReceive: false, missing: ['PAGERDUTY_WEBHOOK_SECRET', 'PAGERDUTY_APPROVER_USER_IDS'], callbackUrl: 'https://dashclaw.example.com/api/approval-channels/pagerduty', notes: 'Opens an incident. It is answered by an incident note such as "approve K7FMQ3". Acknowledge and Resolve never answer an approval.' },
    { id: 'push', label: 'Phone notification', answersAny: false, approvers: [], enabled: true, canSend: true, canReceive: true, missing: [], callbackUrl: null, notes: 'Notifies every phone that turned on notifications on the phone approval page (/approve).', subscribedDevices: 2, devices: [{ id: 'psub_demo_1', adminId: 'usr_demo_admin', device: 'iPhone', added_at: '2026-12-01T09:00:00Z' }, { id: 'psub_demo_2', adminId: 'usr_demo_admin', device: 'Windows computer', added_at: '2026-12-08T14:30:00Z' }] },
    { id: 'telegram', label: 'Telegram', answersAny: false, approvers: [{ id: 'telegram:100200300', adminId: 'usr_demo_admin', linkedOnServer: true }], enabled: true, canSend: true, canReceive: true, missing: [], callbackUrl: 'https://dashclaw.example.com/api/telegram/webhook', notes: 'Sends a private message with Approve and Deny buttons to one admin. It is set up with environment variables on the server, once for the whole instance.' },
    { id: 'discord', label: 'Discord', answersAny: false, approvers: [], enabled: true, canSend: false, canReceive: false, missing: ['DISCORD_BOT_TOKEN', 'DISCORD_APPROVER_USER_ID', 'DISCORD_PUBLIC_KEY', 'DISCORD_APPROVER_ORG_ID'], callbackUrl: 'https://dashclaw.example.com/api/discord/interactions', notes: 'Sends a direct message with Approve and Deny buttons to one approver. It is set up with environment variables on the server, once for the whole instance.' },
  ],
  admins: [{ id: 'usr_demo_admin', label: 'Dana Reyes' }],
  test: null,
};

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** "Slack", "Slack and Email", "Slack, Email and SMS". */
function listNames(names: string[]): string {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

function rowSummary(channel: ApprovalChannelStatus, state: ChannelState): string {
  const isPush = channel.id === 'push';
  const reach = channel.answersAny ? 'Answers any request.' : 'Answers safe requests. The rest open in DashClaw.';
  switch (state) {
    case 'ready':
      return isPush && typeof channel.subscribedDevices === 'number'
        ? `${plural(channel.subscribedDevices, 'phone', 'phones')} subscribed. ${reach}`
        : reach;
    case 'sends_only':
      return channel.canReceive
        ? 'Delivers approvals, but no approver is linked to a DashClaw admin yet.'
        : 'Delivers approvals, but an answer cannot come back yet.';
    case 'needs_setup':
      if (isPush && channel.missing.length === 0) return 'No phone has notifications turned on yet.';
      return channel.missing.length > 0
        ? `${plural(channel.missing.length, 'item', 'items')} still needed.`
        : 'Not set up yet.';
    default:
      return 'Turned off. Nothing is sent here.';
  }
}

/**
 * A channel whose answers cannot reach DashClaw is the one that needs a look,
 * so its details start open. Everything else starts closed: approvers who are
 * not linked yet are named in the row itself.
 */
function initialOpenRows(channels: ApprovalChannelStatus[]): Record<string, boolean> {
  const open: Record<string, boolean> = {};
  for (const channel of channels) {
    if (channelState(channel) === 'sends_only' && !channel.canReceive) open[channel.id] = true;
  }
  return open;
}

function isLocalUrl(url: string | null): boolean {
  if (!url) return false;
  try {
    return LOCAL_HOSTS.has(new URL(url).hostname);
  } catch {
    return false;
  }
}

async function readError(res: Response, fallback: string): Promise<string> {
  const data = await res.json().catch(() => null);
  return typeof data?.error === 'string' && data.error ? data.error : fallback;
}

interface SentTest {
  actionId: string;
  attempted: string[];
  /** Status reads made since it was sent. */
  polls: number;
}

interface ApprovalChannelsSectionProps {
  isAdmin: boolean;
  /** False until the viewer's role is known, so the admin only note does not flash. */
  roleSettled?: boolean;
  /** Public demo: sample status, controls off. */
  demo?: boolean;
  /** Opens the page's credential editor for one integration card. */
  onConfigure?: (integration: string) => void;
  /** Bump after credentials are saved so readiness is read again. */
  refreshKey?: number;
  /** How often delivery of a sent test is checked, and how many times. */
  pollMs?: number;
  maxPolls?: number;
}

const BUTTON_QUIET = 'inline-flex items-center gap-1.5 rounded-md border border-border bg-surface-tertiary px-2.5 py-1 text-xs font-medium text-secondary transition-colors hover:border-border-hover hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/40 disabled:cursor-not-allowed disabled:opacity-50';
const LINK = 'rounded text-brand underline-offset-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/40';

export default function ApprovalChannelsSection({
  isAdmin,
  roleSettled = true,
  demo = false,
  onConfigure,
  refreshKey = 0,
  pollMs = 3000,
  maxPolls = 40,
}: ApprovalChannelsSectionProps) {
  const [data, setData] = useState<StatusResponse | null>(demo ? DEMO_STATUS : null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [openRows, setOpenRows] = useState<Record<string, boolean>>(
    () => (demo ? initialOpenRows(DEMO_STATUS.channels) : {}),
  );
  const [busyRow, setBusyRow] = useState<string | null>(null);
  const [rowError, setRowError] = useState<{ id: string; message: string } | null>(null);
  const [copied, setCopied] = useState<{ id: string; ok: boolean } | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState<SentTest | null>(null);
  const [testError, setTestError] = useState<{ message: string; pending: boolean } | null>(null);
  const openedOnce = useRef(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const canRead = isAdmin && !demo;

  const load = useCallback(async (): Promise<StatusResponse | null> => {
    try {
      const res = await fetch('/api/approval-channels');
      if (!res.ok) throw new Error(await readError(res, `Channel status could not be loaded (HTTP ${res.status}).`));
      const next = (await res.json()) as StatusResponse;
      setData(next);
      setLoadError(null);
      if (!openedOnce.current) {
        openedOnce.current = true;
        setOpenRows(initialOpenRows(next.channels ?? []));
      }
      return next;
    } catch (err) {
      setLoadError((err as Error).message || 'Channel status could not be loaded.');
      return null;
    }
  }, []);

  useEffect(() => {
    if (canRead) void load();
  }, [canRead, load, refreshKey]);

  // After a test is sent, keep reading status until it is answered or the
  // budget runs out. Each read also reports which channels recorded a delivery.
  const sentTest = sent && data?.test?.action_id === sent.actionId ? data.test : null;
  const watching = sent !== null && sent.polls < maxPolls && (!sentTest || sentTest.state === 'pending');
  useEffect(() => {
    if (!watching) return undefined;
    const timer = setTimeout(async () => {
      await load();
      setSent((current) => (current ? { ...current, polls: current.polls + 1 } : current));
    }, pollMs);
    return () => clearTimeout(timer);
  }, [watching, sent, load, pollMs]);

  useEffect(() => () => {
    if (copyTimer.current) clearTimeout(copyTimer.current);
  }, []);

  const labelOf = useCallback(
    (id: string) => data?.channels.find((channel) => channel.id === id)?.label ?? id,
    [data],
  );

  async function toggleChannel(channel: ApprovalChannelStatus) {
    const key = CHANNEL_META[channel.id]?.toggleKey;
    if (!key || busyRow) return;
    const next = !channel.enabled;
    const setEnabled = (enabled: boolean) => setData((current) => (current ? {
      ...current,
      channels: current.channels.map((c) => (c.id === channel.id ? { ...c, enabled } : c)),
    } : current));

    setBusyRow(channel.id);
    setRowError(null);
    setEnabled(next);
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key, value: next ? 'true' : 'false', category: 'integration' }),
      });
      if (!res.ok) throw new Error(await readError(res, `The change was not saved (HTTP ${res.status}).`));
      // Say what the server now reports, not what was asked for.
      const actual = (await load())?.channels.find((c) => c.id === channel.id)?.enabled;
      if (actual !== undefined && actual !== next) {
        throw new Error(`${channel.label} is still ${actual ? 'on' : 'off'}. The server did not apply the change.`);
      }
      setAnnouncement(`${channel.label} approvals turned ${next ? 'on' : 'off'}.`);
    } catch (err) {
      setEnabled(channel.enabled);
      setAnnouncement('');
      setRowError({ id: channel.id, message: (err as Error).message || 'The change was not saved.' });
    } finally {
      setBusyRow(null);
    }
  }

  /** Save one policy setting, then show what the server reports. */
  async function savePolicy(channel: ApprovalChannelStatus, key: string, value: string, done: string) {
    if (busyRow) return;
    setBusyRow(channel.id);
    setRowError(null);
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key, value, category: 'integration' }),
      });
      if (!res.ok) throw new Error(await readError(res, `The change was not saved (HTTP ${res.status}).`));
      if (!await load()) throw new Error('The change was saved, but the new status could not be read. Reload the page.');
      setAnnouncement(done);
    } catch (err) {
      setAnnouncement('');
      setRowError({ id: channel.id, message: (err as Error).message || 'The change was not saved.' });
    } finally {
      setBusyRow(null);
    }
  }

  function saveAnswerAny(channel: ApprovalChannelStatus, next: boolean) {
    void savePolicy(channel, answerAnyKey(channel.id as RemoteApprovalChannel), next ? 'true' : 'false',
      next ? `${channel.label} can now answer any request.` : `${channel.label} now answers safe requests only.`);
  }

  /** The links are one setting, so every other approver's link is sent along unchanged. */
  function saveLink(channel: ApprovalChannelStatus, approverId: string, adminId: string | null) {
    const links: Record<string, string> = {};
    for (const approver of (data?.channels ?? []).flatMap((c) => c.approvers)) {
      const linked = approver.id === approverId ? adminId : approver.adminId;
      if (linked && !approver.linkedOnServer) links[approver.id] = linked;
    }
    void savePolicy(channel, APPROVER_LINKS_KEY, JSON.stringify(links), `${channel.label} approver account saved.`);
  }

  async function removeDevice(channel: ApprovalChannelStatus, device: PushDevice) {
    if (busyRow) return;
    setBusyRow(channel.id);
    setRowError(null);
    try {
      const res = await fetch('/api/push/subscriptions', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: device.id }),
      });
      // 404: it is gone already, which is what was asked for.
      if (!res.ok && res.status !== 404) throw new Error(await readError(res, `The phone was not removed (HTTP ${res.status}).`));
      await load();
      setAnnouncement(`${device.device} removed. It gets no more approval notifications.`);
    } catch (err) {
      setAnnouncement('');
      setRowError({ id: channel.id, message: (err as Error).message || 'The phone was not removed.' });
    } finally {
      setBusyRow(null);
    }
  }

  async function copyUrl(channel: ApprovalChannelStatus) {
    if (!channel.callbackUrl) return;
    let ok = true;
    try {
      await navigator.clipboard.writeText(channel.callbackUrl);
    } catch {
      ok = false;
    }
    setCopied({ id: channel.id, ok });
    setAnnouncement(ok ? `${channel.label} callback URL copied.` : `${channel.label} callback URL could not be copied.`);
    if (copyTimer.current) clearTimeout(copyTimer.current);
    copyTimer.current = setTimeout(() => setCopied(null), 2500);
  }

  async function sendTest() {
    if (sending) return;
    setSending(true);
    setTestError(null);
    setSent(null);
    try {
      const res = await fetch('/api/approval-channels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'test' }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setTestError({
          message: typeof body?.error === 'string' && body.error
            ? body.error
            : `The test approval was not sent (HTTP ${res.status}).`,
          pending: body?.code === 'TEST_APPROVAL_PENDING',
        });
        return;
      }
      setSent({
        actionId: String(body?.action_id ?? ''),
        attempted: Array.isArray(body?.attempted) ? body.attempted.map(String) : [],
        polls: 0,
      });
    } catch {
      setTestError({ message: 'The test approval was not sent. The server could not be reached.', pending: false });
    } finally {
      setSending(false);
    }
  }

  function testResultLines(): string[] {
    if (!sent) return [];
    const lines: string[] = [];
    const attemptedNames = sent.attempted.map(labelOf);
    if (!sentTest) {
      lines.push(`Test approval created. Sending it to ${listNames(attemptedNames)}.`);
      return lines;
    }
    const delivered = sent.attempted.filter((id) => sentTest.delivered.includes(id));
    const waiting = sent.attempted.filter((id) => !sentTest.delivered.includes(id));
    if (delivered.length > 0) lines.push(`Delivered to ${listNames(delivered.map(labelOf))}.`);
    if (waiting.length > 0) {
      lines.push(watching
        ? `No delivery recorded yet for ${listNames(waiting.map(labelOf))}.`
        : `No delivery was recorded for ${listNames(waiting.map(labelOf))}. Check the credentials and the server log.`);
    }
    switch (sentTest.state) {
      case 'pending':
        lines.push(watching
          ? 'Waiting for an answer. Approve or deny it from any of them. Nothing runs either way.'
          : 'Still waiting for an answer. This page has stopped checking.');
        break;
      case 'approved':
        lines.push(`Answered: approved${sentTest.answered_by ? ` by ${sentTest.answered_by}` : ''}. Nothing was executed.`);
        break;
      case 'denied':
        lines.push('Answered: denied. Nothing was executed.');
        break;
      case 'expired':
        lines.push('It expired before anyone answered.');
        break;
      default:
        lines.push('The test approval is closed.');
    }
    return lines;
  }

  const heading = (
    <div className="min-w-0">
      <h2 id="approval-channels-heading" className="text-[11px] font-semibold uppercase tracking-[0.14em] text-tertiary">
        Approval channels
      </h2>
      <p className="mt-1 max-w-2xl text-sm text-secondary">
        Where a pending approval is delivered, and where it can be answered. One answer settles it everywhere.
      </p>
    </div>
  );
  const shell = 'mb-6 scroll-mt-24 overflow-hidden rounded-xl border border-border bg-surface-secondary';

  if (!roleSettled) {
    return (
      <section id="approval-channels" aria-labelledby="approval-channels-heading" aria-busy="true" className={shell}>
        <div className="px-5 py-5">{heading}</div>
      </section>
    );
  }

  if (!isAdmin && !demo) {
    return (
      <section id="approval-channels" aria-labelledby="approval-channels-heading" className={shell}>
        <div className="px-5 py-5">
          {heading}
          <p className="mt-3 text-xs text-tertiary">Only an admin can see and change approval channels.</p>
        </div>
      </section>
    );
  }

  const channels = data?.channels ?? [];
  const allOpen = channels.length > 0 && channels.every((channel) => openRows[channel.id]);
  const pendingOnLoad = !sent && !testError && data?.test?.state === 'pending';
  const localCallback = channels.some((channel) => isLocalUrl(channel.callbackUrl));
  const resultLines = testResultLines();

  return (
    <section id="approval-channels" aria-labelledby="approval-channels-heading" className={shell}>
      <div className="flex flex-wrap items-start justify-between gap-3 px-5 pb-4 pt-5">
        {heading}
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {channels.length > 0 && (
            <button
              type="button"
              onClick={() => setOpenRows(allOpen ? {} : Object.fromEntries(channels.map((c) => [c.id, true])))}
              className={`${BUTTON_QUIET} py-2`}
            >
              {allOpen ? 'Hide all details' : 'Show all details'}
            </button>
          )}
          <button
            type="button"
            onClick={sendTest}
            disabled={sending || demo || !data}
            className="inline-flex items-center gap-2 rounded-lg border border-brand/20 bg-brand/10 px-3 py-2 text-sm font-medium text-brand transition-colors hover:border-brand/40 hover:bg-brand/15 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/40 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {sending
              ? <Loader2 size={14} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
              : <Send size={14} aria-hidden="true" />}
            {sending ? 'Sending' : 'Send test approval'}
          </button>
        </div>
      </div>

      <p className="sr-only" role="status" aria-live="polite">{announcement}</p>

      {demo && (
        <p className="border-t border-border px-5 py-2 text-xs text-tertiary">
          Sample data. The switches and the test button are off in the demo.
        </p>
      )}

      {data?.emulator && (
        <p className="border-t border-border px-5 py-2 text-xs text-warning">
          Emulator mode. Every channel is talking to the local emulator, not to the real providers.
        </p>
      )}

      {localCallback && (
        <p className="border-t border-border px-5 py-2 text-xs text-warning">
          This instance reports a localhost address, so providers cannot reach these callback URLs. Set NEXTAUTH_URL on the server to the public address.
        </p>
      )}

      {testError && (
        <div role="alert" className="border-t border-border bg-error-subtle px-5 py-3 text-sm text-error">
          {testError.message}
          {testError.pending && (
            <>
              {' '}
              <Link href="/approvals" className={LINK}>Open Approvals</Link>
            </>
          )}
        </div>
      )}

      {resultLines.length > 0 && (
        <div role="status" aria-live="polite" className="border-t border-border bg-surface-tertiary px-5 py-3 text-sm text-secondary">
          {resultLines.map((line) => <p key={line}>{line}</p>)}
          <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-tertiary">
            {(!sentTest || sentTest.state === 'pending') && (
              <span>
                It is also waiting in <Link href="/approvals" className={LINK}>Approvals</Link>.
              </span>
            )}
            {!watching && sentTest?.state === 'pending' && (
              <button type="button" onClick={() => void load()} className={BUTTON_QUIET}>Check again</button>
            )}
          </p>
        </div>
      )}

      {pendingOnLoad && (
        <p className="border-t border-border bg-surface-tertiary px-5 py-3 text-sm text-secondary">
          A test approval is still waiting for an answer. Answer it from any channel or in{' '}
          <Link href="/approvals" className={LINK}>Approvals</Link>.
        </p>
      )}

      {loadError && (
        <div role="alert" className="flex flex-wrap items-center gap-3 border-t border-border px-5 py-3 text-sm text-error">
          <span>{loadError}</span>
          <button type="button" onClick={() => void load()} className={BUTTON_QUIET}>Try again</button>
        </div>
      )}

      {!data && !loadError && (
        <div className="space-y-2 border-t border-border px-5 py-4" aria-busy="true">
          <span className="sr-only">Loading channel status</span>
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="h-5 animate-pulse rounded bg-white/5 motion-reduce:animate-none" />
          ))}
        </div>
      )}

      {channels.length > 0 && (
        <ul className="divide-y divide-border border-t border-border">
          {channels.map((channel) => {
            const state = channelState(channel, data?.admins);
            const ui = STATE_UI[state];
            const StateIcon = ui.icon;
            const meta = CHANNEL_META[channel.id];
            const open = Boolean(openRows[channel.id]);
            const detailsId = `approval-channel-${channel.id}-details`;
            const live = state === 'ready' || state === 'sends_only';
            const noPhones = channel.id === 'push' && channel.subscribedDevices === 0;
            return (
              <li key={channel.id} data-channel={channel.id} data-state={state} className="px-5 py-3">
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    aria-expanded={open}
                    aria-controls={detailsId}
                    onClick={() => setOpenRows((current) => ({ ...current, [channel.id]: !open }))}
                    className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1 rounded-md py-1 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
                  >
                    <ChevronRight
                      size={14}
                      aria-hidden="true"
                      className={`shrink-0 text-tertiary transition-transform motion-reduce:transition-none ${open ? 'rotate-90' : ''}`}
                    />
                    <span className="w-36 shrink-0 text-sm font-medium text-white">{channel.label}</span>
                    <span className={`inline-flex shrink-0 items-center gap-1 rounded-md border px-2 py-0.5 text-xs font-medium ${ui.className}`}>
                      <StateIcon size={12} aria-hidden="true" />
                      {ui.label}
                    </span>
                    <span className="min-w-0 text-xs text-tertiary">{rowSummary(channel, state)}</span>
                  </button>

                  {meta?.toggleKey ? (
                    <button
                      type="button"
                      role="switch"
                      aria-checked={channel.enabled}
                      aria-label={`Send approvals to ${channel.label}`}
                      disabled={demo || busyRow !== null}
                      onClick={() => void toggleChannel(channel)}
                      className={`relative h-5 w-10 shrink-0 rounded-full transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/40 focus-visible:ring-offset-2 focus-visible:ring-offset-surface-secondary disabled:cursor-not-allowed disabled:opacity-60 ${
                        // Orange only where approvals are really going out.
                        channel.enabled ? (live ? 'bg-brand' : 'bg-white/25') : 'bg-white/10'
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        className={`absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-white transition-transform motion-reduce:transition-none ${channel.enabled ? 'translate-x-5' : ''}`}
                      />
                    </button>
                  ) : (
                    <span className="shrink-0 text-[11px] text-tertiary">Set on the server</span>
                  )}
                </div>

                {rowError?.id === channel.id && (
                  <p role="alert" className="mt-2 pl-[26px] text-xs text-error">{rowError.message}</p>
                )}

                {/* Always rendered so aria-controls has a target. Closed means hidden from everyone. */}
                <div id={detailsId} hidden={!open} className="mt-3 space-y-3 pb-1 pl-[26px] text-xs">
                  <p className="max-w-3xl text-secondary">{channel.notes}</p>

                  <ChannelAnswerPolicy
                    channel={channel}
                    admins={data?.admins ?? []}
                    disabled={demo || busyRow !== null}
                    // The approver list may have changed since this page was opened.
                    onConfirmOpen={() => void load()}
                    onAnswerAny={(next) => saveAnswerAny(channel, next)}
                    onLink={(approverId, adminId) => saveLink(channel, approverId, adminId)}
                  />

                  {channel.missing.length > 0 && (
                    <div>
                      <p className="font-medium text-secondary">Still needed</p>
                      <ul className="mt-1 list-disc space-y-1 pl-4 text-secondary">
                        {channel.missing.map((key) => (
                          <li key={key}>
                            {MISSING_LABELS[key] ?? key}
                            {MISSING_LABELS[key] && !NOT_A_FIELD.has(key) && (
                              <span className="ml-2 font-mono text-[11px] text-tertiary">{key}</span>
                            )}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {channel.devices && channel.devices.length > 0 && (
                    <div className="max-w-3xl">
                      <p className="font-medium text-secondary">Devices with notifications on</p>
                      <p className="mt-1 text-tertiary">Remove one that was lost or is not used any more. It can only be turned on again from that device.</p>
                      <ul className="mt-2 space-y-2">
                        {channel.devices.map((device) => (
                          <li key={device.id} data-device={device.id} className="flex flex-wrap items-center gap-x-3 gap-y-1">
                            <span className="text-secondary">{device.device}</span>
                            <span className="min-w-0 break-all text-tertiary">
                              {data?.admins?.find((admin) => admin.id === device.adminId)?.label ?? device.adminId}, added {new Date(device.added_at).toLocaleDateString()}
                            </span>
                            <button
                              type="button"
                              disabled={demo || busyRow !== null}
                              onClick={() => void removeDevice(channel, device)}
                              aria-label={`Remove ${device.device} added ${new Date(device.added_at).toLocaleDateString()}`}
                              className={BUTTON_QUIET}
                            >
                              Remove
                            </button>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {noPhones && (
                    <p className="text-secondary">
                      No phone has notifications turned on. Open{' '}
                      <Link href="/approve" className={LINK}>the phone approval page</Link>{' '}
                      on your phone and tap the bell.
                    </p>
                  )}

                  {channel.callbackUrl && (
                    <div>
                      <p className="font-medium text-secondary">Callback URL</p>
                      <div className="mt-1 flex flex-wrap items-center gap-2">
                        <code className="min-w-0 break-all rounded border border-border bg-surface-tertiary px-2 py-1 font-mono text-[12px] text-secondary">
                          {channel.callbackUrl}
                        </code>
                        <button
                          type="button"
                          onClick={() => void copyUrl(channel)}
                          aria-label={`Copy ${channel.label} callback URL`}
                          className={BUTTON_QUIET}
                        >
                          {copied?.id === channel.id && copied.ok
                            ? <Check size={12} aria-hidden="true" />
                            : <Copy size={12} aria-hidden="true" />}
                          {copied?.id === channel.id && copied.ok ? 'Copied' : 'Copy'}
                        </button>
                      </div>
                      {copied?.id === channel.id && !copied.ok && (
                        <p className="mt-1 text-error">Could not copy. Select the URL and copy it by hand.</p>
                      )}
                      {meta?.paste && <p className="mt-1 max-w-3xl text-tertiary">{meta.paste}</p>}
                    </div>
                  )}

                  {meta?.envSwitch && (
                    <p className="text-tertiary">
                      Turned on or off with the <span className="font-mono text-[11px]">{meta.envSwitch}</span> environment variable on the server.
                    </p>
                  )}

                  {onConfigure && meta && meta.credentials.length > 0 && (
                    <div className="flex flex-wrap gap-2">
                      {meta.credentials.map((target) => (
                        <button
                          key={target.integration}
                          type="button"
                          disabled={demo}
                          onClick={() => onConfigure(target.integration)}
                          className={BUTTON_QUIET}
                        >
                          Edit {target.label} credentials
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
