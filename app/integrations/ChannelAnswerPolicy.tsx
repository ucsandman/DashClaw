'use client';

import { useEffect, useId, useState } from 'react';

/**
 * Inside one channel's row on /integrations: which requests the channel may
 * answer, and which DashClaw admin each of its approvers is.
 *
 * The rule itself lives in app/lib/approval-channels/policy.ts and is enforced
 * on the server. These controls only write its two settings.
 */

export interface ChannelApprover {
  /** Channel identity, e.g. "slack:U123". */
  id: string;
  adminId: string | null;
  linkedOnServer?: boolean;
}

export interface LinkableAdmin {
  id: string;
  label: string;
}

interface PolicyChannel {
  id: string;
  label: string;
  answersAny: boolean;
  approvers: ChannelApprover[];
}

interface ChannelAnswerPolicyProps {
  channel: PolicyChannel;
  admins: LinkableAdmin[];
  /** A save is running somewhere in the section, or this is the demo. */
  disabled: boolean;
  /** The question whether to answer any request was opened: show who that would be, as of now. */
  onConfirmOpen?: () => void;
  onAnswerAny: (next: boolean) => void;
  onLink: (approverId: string, adminId: string | null) => void;
}

const SERVER_LINK: Record<string, string> = {
  telegram: 'TELEGRAM_APPROVER_DASHCLAW_USER_ID',
  discord: 'DISCORD_APPROVER_DASHCLAW_USER_ID',
};

/** What else can answer once the channel takes any request, where the provider leaves a way. */
const CONFIRM_WARNING: Record<string, string> = {
  pagerduty: 'An account level PagerDuty API key can write a note in anyone\'s name, so it can answer as an approver. Do not switch this on while an agent holds such a key.',
  slack: 'Use a Slack app that only DashClaw uses. Whoever holds its bot token can change what a card says.',
};

const FOCUS = 'focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/40';
const OPTION = 'flex cursor-pointer items-start gap-2 text-secondary has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-60';
const SMALL_BUTTON = `rounded-md border px-2.5 py-1 text-xs font-medium transition-colors ${FOCUS} disabled:cursor-not-allowed disabled:opacity-50`;

function approverName(id: string): string {
  return id.slice(id.indexOf(':') + 1);
}

export default function ChannelAnswerPolicy({ channel, admins, disabled, onConfirmOpen, onAnswerAny, onLink }: ChannelAnswerPolicyProps) {
  const group = useId();
  // Letting a channel answer anything takes a second click. Going back to safe does not.
  const [confirming, setConfirming] = useState(false);
  useEffect(() => {
    if (channel.answersAny) setConfirming(false);
  }, [channel.answersAny]);

  const serverLink = SERVER_LINK[channel.id];
  const adminLabel = (id: string) => admins.find((admin) => admin.id === id)?.label ?? null;

  return (
    <>
      <fieldset className="max-w-3xl">
        <legend className="font-medium text-secondary">Can answer</legend>
        <div className="mt-1 space-y-1.5">
          <label className={OPTION}>
            <input
              type="radio"
              name={group}
              checked={!channel.answersAny && !confirming}
              disabled={disabled}
              onChange={() => {
                setConfirming(false);
                if (channel.answersAny) onAnswerAny(false);
              }}
              className={`mt-0.5 accent-brand ${FOCUS}`}
            />
            <span>
              Safe requests only
              <span className="block text-tertiary">
                Only a low risk directory listing (pwd, ls, ls -a or ls -l) gets Approve and Deny here. Everything else arrives as a link to review in DashClaw, with none of the agent&apos;s own words.
              </span>
            </span>
          </label>
          <label className={OPTION}>
            <input
              type="radio"
              name={group}
              checked={channel.answersAny || confirming}
              disabled={disabled}
              onChange={() => {
                setConfirming(true);
                onConfirmOpen?.();
              }}
              className={`mt-0.5 accent-brand ${FOCUS}`}
            />
            <span>
              Any request
              <span className="block text-tertiary">
                Every request arrives in full and can be answered here, whatever its risk. One with a masked secret is answered in DashClaw.
              </span>
            </span>
          </label>
        </div>
        {confirming && !channel.answersAny && (
          <div role="alert" className="mt-2 rounded-lg border border-warning/20 bg-warning-subtle px-3 py-2 text-secondary">
            <p>
              {channel.id === 'push'
                ? 'Any signed in admin with notifications on will be able to approve high risk requests from the notification.'
                : `Everyone on the ${channel.label} approver list will be able to approve high risk requests, and ${channel.label} will receive the full text of each one.`}
            </p>
            {channel.id !== 'push' && (
              <p className="mt-2 break-words">
                {channel.approvers.length === 0
                  ? 'Nobody is on the list yet.'
                  : `On the list now: ${channel.approvers.map((approver) => {
                    const admin = approver.adminId ? adminLabel(approver.adminId) : null;
                    return `${approverName(approver.id)} (${admin ?? 'not linked to an admin'})`;
                  }).join(', ')}.`}
              </p>
            )}
            {CONFIRM_WARNING[channel.id] && <p className="mt-2">{CONFIRM_WARNING[channel.id]}</p>}
            <div className="mt-2 flex flex-wrap gap-2">
              <button
                type="button"
                disabled={disabled}
                onClick={() => onAnswerAny(true)}
                className={`${SMALL_BUTTON} border-warning/30 text-warning hover:border-warning/60`}
              >
                Let {channel.label} answer any request
              </button>
              <button
                type="button"
                onClick={() => setConfirming(false)}
                className={`${SMALL_BUTTON} border-border text-secondary hover:border-border-hover`}
              >
                Keep safe requests only
              </button>
            </div>
          </div>
        )}
      </fieldset>

      <div className="max-w-3xl">
        <p className="font-medium text-secondary">Approver accounts</p>
        {channel.id === 'push' ? (
          <p className="mt-1 text-tertiary">Each phone answers as the admin who is signed in on it.</p>
        ) : (
          <>
            <p className="mt-1 text-tertiary">
              {channel.answersAny
                ? 'Link each approver to their DashClaw admin account. An approver who is not linked can answer what an agent created, but nothing a signed in person created. Nobody can answer a request they created.'
                : 'A safe request is answered by a DashClaw admin, so say which admin each approver is. Nobody can answer a request they created.'}
            </p>
            {channel.approvers.length === 0 && (
              <p className="mt-1 text-secondary">No approver is set up on this channel yet.</p>
            )}
            <ul className="mt-2 space-y-2">
              {channel.approvers.map((approver) => {
                const name = approverName(approver.id);
                const known = approver.adminId ? adminLabel(approver.adminId) : null;
                return (
                  <li key={approver.id} data-approver={approver.id} className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <span className="min-w-0 break-all font-mono text-[12px] text-secondary">{name}</span>
                    {approver.linkedOnServer ? (
                      <span className={approver.adminId && known ? 'text-secondary' : 'text-warning'}>
                        {!approver.adminId && 'Not linked to an admin.'}
                        {approver.adminId && (known ? `Answers as ${known}.` : `Linked to ${approver.adminId}, who is not an admin here.`)}
                      </span>
                    ) : (
                      <select
                        aria-label={`DashClaw admin for ${name} on ${channel.label}`}
                        value={approver.adminId ?? ''}
                        disabled={disabled}
                        onChange={(event) => onLink(approver.id, event.target.value || null)}
                        className={`max-w-full rounded-md border border-border bg-surface-tertiary px-2 py-1 text-xs text-primary ${FOCUS} disabled:opacity-60`}
                      >
                        <option value="">Not linked to an admin</option>
                        {admins.map((admin) => <option key={admin.id} value={admin.id}>{admin.label}</option>)}
                        {approver.adminId && !known && (
                          <option value={approver.adminId}>{approver.adminId} (not an admin any more)</option>
                        )}
                      </select>
                    )}
                  </li>
                );
              })}
            </ul>
            {serverLink && (
              <p className="mt-2 text-tertiary">
                Set on the server with <span className="font-mono text-[11px]">{serverLink}</span>. Your own id is under Settings, as Your user ID.
              </p>
            )}
          </>
        )}
      </div>
    </>
  );
}
