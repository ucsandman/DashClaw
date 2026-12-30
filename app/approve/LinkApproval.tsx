'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle, Check, CheckCircle2, Clock, Info, Link2Off, Loader2, X, XCircle,
} from 'lucide-react';
import DashClawLogo from '../components/DashClawLogo';
import { linkRequestBody } from './linkProof';

/**
 * Link mode of the phone approval page: one approval, opened from a signed
 * link in an email or a text message.
 *
 * The token in the link is the credential. It sits behind the `#`, which a
 * browser never sends. It leaves the address bar before the first request goes
 * out and is kept only in component state and this tab's session storage (so a
 * refresh works). Opening the link never answers
 * anything, and a decision is never sent twice on its own.
 */

const ENDPOINT = '/api/approval-channels/link';
const UNREACHABLE = 'Could not reach DashClaw. Check the connection, then reload this page to see whether your answer was recorded.';
const UNCONFIRMED = 'DashClaw could not confirm your answer. Reload this page to see whether it was recorded.';

type Decision = 'allow' | 'deny';

interface LinkAction {
  action_id: string;
  agent_id: string;
  action_type: string;
  declared_goal: string;
  risk_score: number;
  reversible_label: string;
  summary: string;
  plain_lines: string[];
}

type View =
  | { kind: 'loading' }
  | { kind: 'pending'; action: LinkAction; channel: string; expiresAt: string | null }
  | { kind: 'decided'; decision: Decision }
  | { kind: 'answered'; current: string | null }
  | { kind: 'expired' }
  /** Still waiting, but not answerable from a link. */
  | { kind: 'review' }
  | { kind: 'invalid' }
  | { kind: 'failed'; message: string };

const CHANNEL_NAMES: Record<string, string> = {
  email: 'email',
  sms: 'text message',
  pagerduty: 'PagerDuty',
  teams: 'Microsoft Teams',
};

const STATUS_WORDS: Record<string, string> = {
  running: 'It was approved and the agent may proceed.',
  completed: 'It was approved and the agent has finished.',
  failed: 'The action was denied, or it was approved and then failed.',
  cancelled: 'The action was cancelled.',
  pending_approval: 'This link was already used. Open the approval queue to see where the request stands.',
};

function answeredText(current: string | null): string {
  if (!current) return 'Someone already answered this request. Nothing was changed.';
  return STATUS_WORDS[current] ?? `Current status: ${current.replace(/_/g, ' ')}.`;
}

function expiryText(expiresAt: string | null): string | null {
  if (!expiresAt) return null;
  const at = new Date(expiresAt);
  if (Number.isNaN(at.getTime())) return null;
  const sameDay = at.toDateString() === new Date().toDateString();
  const time = at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return sameDay ? `Link expires at ${time}` : `Link expires ${at.toLocaleDateString()} at ${time}`;
}

function safeVibrate(pattern: number | number[]) {
  try {
    navigator.vibrate?.(pattern);
  } catch {
    // Vibration unsupported. Not fatal.
  }
}

/** What the address bar shows in place of the token once the page has read it. */
export const LINK_OPENED_MARKER = 'opened';
export const LINK_SESSION_KEY = 'dashclaw-approve-link';

/**
 * Take the token out of the address bar, so it is not left in history or in a
 * screenshot. The address keeps a harmless marker and the
 * token moves to this tab's session storage, so a refresh of the same tab
 * still shows the approval instead of the sign in page.
 */
function scrubUrl(token: string) {
  if (!token) return;
  const url = new URL(window.location.href);
  try {
    window.sessionStorage.setItem(LINK_SESSION_KEY, token);
  } catch {
    // Storage unavailable (private mode). A refresh will ask for the link again.
  }
  url.searchParams.set('link', LINK_OPENED_MARKER);
  url.searchParams.delete('d');
  window.history.replaceState(null, '', `${url.pathname}${url.search}`);
}

async function post(body: Record<string, unknown>): Promise<{ status: number; json: any }> {
  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}

/** Forget the token once nothing more can be done with it. */
function forgetLink() {
  try {
    window.sessionStorage.removeItem(LINK_SESSION_KEY);
  } catch {
    // Storage unavailable. Nothing was stored.
  }
}

async function loadPreview(token: string): Promise<View> {
  try {
    const body = await linkRequestBody(token, 'preview');
    if (!body) return { kind: 'invalid' };
    const { status, json } = await post(body);
    if (status === 404 || json?.state === 'invalid') return { kind: 'invalid' };
    if (json?.state === 'expired') return { kind: 'expired' };
    if (json?.state === 'resolved') return { kind: 'answered', current: json.current || null };
    if (json?.state === 'review') return { kind: 'review' };
    if (json?.state === 'pending' && json.action) {
      return {
        kind: 'pending', action: json.action, channel: String(json.channel ?? ''), expiresAt: json.expires_at ?? null,
      };
    }
    return { kind: 'failed', message: 'DashClaw could not load this approval. Reload to try again.' };
  } catch {
    return { kind: 'failed', message: 'Could not reach DashClaw. Check the connection, then reload.' };
  }
}

async function sendDecision(token: string, decision: Decision, note: string): Promise<View> {
  try {
    const body = await linkRequestBody(token, decision, note ? { reasoning: note } : {});
    if (!body) return { kind: 'invalid' };
    const { json } = await post(body);
    const outcome = json?.outcome;
    switch (outcome?.status) {
      case 'resolved':
        return { kind: 'decided', decision: outcome.decision === 'allow' ? 'allow' : 'deny' };
      case 'expired':
        return { kind: 'expired' };
      case 'review_required':
        return { kind: 'review' };
      case 'already_resolved':
        return { kind: 'answered', current: outcome.current || null };
      case 'duplicate':
        return { kind: 'answered', current: null };
      case 'invalid_target':
      case 'not_found':
        return { kind: 'invalid' };
      default:
        return { kind: 'failed', message: UNCONFIRMED };
    }
  } catch {
    return { kind: 'failed', message: UNREACHABLE };
  }
}

function Header() {
  return (
    <header
      className="fixed inset-x-0 top-0 z-20 border-b border-border bg-surface-primary/90 backdrop-blur-sm"
      style={{ paddingTop: 'env(safe-area-inset-top, 0px)' }}
    >
      <div className="flex h-14 items-center gap-2 px-4">
        <DashClawLogo size={20} />
        <span className="text-sm font-semibold text-white">Approvals</span>
      </div>
    </header>
  );
}

function QueueLink() {
  // A plain anchor on purpose: the page picks its mode when it loads, so a
  // client-side navigation to the same path would stay in link mode.
  return (
    <>
      <a
        href="/approve"
        rel="noreferrer"
        className="inline-flex min-h-[44px] items-center justify-center rounded-lg border border-border px-4 text-sm font-semibold text-secondary transition-colors hover:border-border-hover"
      >
        Open the approval queue
      </a>
      <p className="mt-2 text-xs text-tertiary">Requires sign in.</p>
    </>
  );
}

function terminalContent(view: View): { icon: React.ReactNode; title: string; detail: string } | null {
  switch (view.kind) {
    case 'decided':
      return view.decision === 'allow'
        ? { icon: <CheckCircle2 className="text-success" size={48} aria-hidden="true" />, title: 'Approved. The agent may proceed.', detail: 'Your answer was recorded. You can close this page.' }
        : { icon: <XCircle className="text-error" size={48} aria-hidden="true" />, title: 'Denied. The agent was stopped.', detail: 'Your answer was recorded. You can close this page.' };
    case 'answered':
      return { icon: <Info className="text-secondary" size={48} aria-hidden="true" />, title: 'Already answered', detail: answeredText(view.current) };
    case 'expired':
      return { icon: <Clock className="text-warning" size={48} aria-hidden="true" />, title: 'This approval expired', detail: 'The agent stopped waiting for an answer. The action was not approved.' };
    case 'review':
      return { icon: <Info className="text-warning" size={48} aria-hidden="true" />, title: 'Answer this one in DashClaw', detail: 'This request is still waiting, but it cannot be answered from a link. Open the approval queue to see it in full.' };
    case 'invalid':
      return { icon: <Link2Off className="text-secondary" size={48} aria-hidden="true" />, title: 'This link is not valid', detail: 'It may have expired or been cut short by a mail or message app. Open the approval queue to find the request.' };
    default:
      return null;
  }
}

export default function LinkApproval({ token: initialToken, initialDecision }: { token: string; initialDecision: string | null }) {
  const [token] = useState(initialToken);
  const [view, setView] = useState<View>({ kind: 'loading' });
  const [submitting, setSubmitting] = useState<Decision | null>(null);
  const [denying, setDenying] = useState(false);
  const [note, setNote] = useState('');
  // A ref, not state: two taps can land before the disabled buttons render.
  const inFlight = useRef(false);
  const allowRef = useRef<HTMLButtonElement | null>(null);
  const denyRef = useRef<HTMLButtonElement | null>(null);
  const titleRef = useRef<HTMLHeadingElement | null>(null);

  const suggested: Decision | null = initialDecision === 'allow' || initialDecision === 'deny' ? initialDecision : null;

  useEffect(() => {
    let live = true;
    scrubUrl(token);
    void loadPreview(token).then((next) => {
      if (live) setView(next);
    });
    return () => {
      live = false;
    };
  }, [token]);

  const terminal = terminalContent(view);

  useEffect(() => {
    if (view.kind === 'pending') {
      const button = suggested === 'allow' ? allowRef.current : suggested === 'deny' ? denyRef.current : null;
      button?.scrollIntoView?.({ block: 'nearest' });
    } else if (view.kind !== 'loading') {
      // The tapped button is gone. Put focus where the result is read out.
      titleRef.current?.focus();
    }
  }, [view, suggested]);


  // Once the approval is answered, expired or the link is dead, the token has
  // no further use: drop it from this tab's storage.
  useEffect(() => {
    if (view.kind === 'decided' || view.kind === 'answered' || view.kind === 'expired' || view.kind === 'review' || view.kind === 'invalid') {
      forgetLink();
    }
  }, [view.kind]);
  const reload = useCallback(async () => {
    setView({ kind: 'loading' });
    setView(await loadPreview(token));
  }, [token]);

  const decide = useCallback(async (decision: Decision) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSubmitting(decision);
    safeVibrate(decision === 'allow' ? 10 : [10, 50, 10]);
    const next = await sendDecision(token, decision, decision === 'deny' ? note.trim() : '');
    setView(next);
    setDenying(false);
    setSubmitting(null);
    inFlight.current = false;
  }, [token, note]);

  let body: React.ReactNode;
  if (view.kind === 'loading') {
    body = (
      <div className="flex justify-center py-20" role="status" aria-label="Loading approval">
        <Loader2 className="animate-spin text-tertiary motion-reduce:animate-none" size={24} aria-hidden="true" />
      </div>
    );
  } else if (terminal) {
    body = (
      <div className="flex flex-col items-center py-16 text-center">
        <div className="mb-4">{terminal.icon}</div>
        <h1 ref={titleRef} tabIndex={-1} className="mb-2 text-base font-semibold text-white focus:outline-none">
          {terminal.title}
        </h1>
        <p className="mb-6 max-w-sm break-words text-sm text-secondary">{terminal.detail}</p>
        <QueueLink />
      </div>
    );
  } else if (view.kind === 'failed') {
    body = (
      <div className="flex flex-col items-center py-16 text-center">
        <AlertTriangle className="mb-4 text-warning" size={48} aria-hidden="true" />
        <h1 ref={titleRef} tabIndex={-1} className="mb-2 text-base font-semibold text-white focus:outline-none">
          No answer from DashClaw
        </h1>
        <p role="alert" className="mb-6 max-w-sm text-sm text-secondary">{view.message}</p>
        <button
          type="button"
          onClick={reload}
          className="mb-3 inline-flex min-h-[44px] items-center justify-center rounded-lg border border-active/30 bg-brand/10 px-6 text-sm font-semibold text-brand transition-colors hover:border-active/50 hover:bg-brand/20"
        >
          Reload
        </button>
        <QueueLink />
      </div>
    );
  } else if (view.kind === 'pending') {
    const { action } = view;
    const risk = Number(action.risk_score) || 0;
    const riskColor = risk >= 70 ? 'text-error' : risk >= 40 ? 'text-warning' : 'text-secondary';
    const lines = action.plain_lines?.length ? action.plain_lines : [action.summary];
    const sentBy = CHANNEL_NAMES[view.channel];
    const expires = expiryText(view.expiresAt);
    const busy = submitting !== null;
    body = (
      <>
        <p className="mb-4 text-sm text-secondary">
          {suggested
            ? `Nothing is decided yet. Tap ${suggested === 'allow' ? 'Allow' : 'Deny'} below to confirm your answer.`
            : '1 action awaiting your decision'}
        </p>
        <article className="rounded-xl border border-border bg-surface-secondary p-4">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <h1 className="break-words text-base font-semibold text-white">{lines[0]}</h1>
              {lines.slice(1).map((line) => (
                <p key={line} className="mt-1 break-words text-sm text-secondary">{line}</p>
              ))}
              <p className="mt-1 break-words text-sm text-secondary">{action.agent_id}</p>
            </div>
            <div
              className={`shrink-0 text-2xl font-semibold tabular-nums ${riskColor}`}
              aria-label={`Risk score ${risk}`}
            >
              {risk}
            </div>
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <span className="inline-flex max-w-full items-center break-all rounded-md border border-border-hover bg-white/[0.02] px-2 py-0.5 font-mono text-xs font-medium text-secondary">
              {action.action_type}
            </span>
            <span className={`text-xs ${action.reversible_label === 'irreversible' ? 'font-semibold text-error' : 'text-tertiary'}`}>
              {action.reversible_label}
            </span>
          </div>

          <pre
            tabIndex={0}
            role="region"
            aria-label="Declared goal"
            className="mt-3 max-h-64 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-white/[0.02] p-2.5 font-mono text-xs text-secondary [overflow-wrap:anywhere]"
          >
            {action.declared_goal}
          </pre>

          <p className="mt-3 text-xs text-tertiary">
            {[sentBy && `Sent to you by ${sentBy}`, expires].filter(Boolean).join('. ')}
          </p>

          <div className="mt-4 grid grid-cols-2 gap-2">
            <button
              ref={allowRef}
              type="button"
              onClick={() => decide('allow')}
              disabled={busy}
              className={`inline-flex min-h-[48px] items-center justify-center gap-2 rounded-lg border bg-success-subtle px-4 text-sm font-semibold text-success transition-colors hover:border-success/50 disabled:cursor-not-allowed disabled:opacity-50 ${
                suggested === 'allow' ? 'border-success ring-1 ring-success' : 'border-success/30'
              }`}
              aria-label={`Allow action ${action.action_id}`.trim()}
            >
              {submitting === 'allow' ? <Loader2 size={16} className="animate-spin" /> : <Check size={16} />}
              Allow
            </button>
            <button
              ref={denyRef}
              type="button"
              onClick={() => setDenying((open) => !open)}
              disabled={busy}
              className={`inline-flex min-h-[48px] items-center justify-center gap-2 rounded-lg border bg-error-subtle px-4 text-sm font-semibold text-error transition-colors hover:border-error/50 disabled:cursor-not-allowed disabled:opacity-50 ${
                suggested === 'deny' ? 'border-error ring-1 ring-error' : 'border-error/30'
              }`}
              aria-label={`Deny action ${action.action_id}`.trim()}
              aria-expanded={denying}
            >
              {submitting === 'deny' ? <Loader2 size={16} className="animate-spin" /> : <X size={16} />}
              Deny
            </button>
          </div>

          {denying && (
            <div className="mt-3 rounded-lg border border-error/20 bg-white/[0.02] p-3">
              <label htmlFor="link-deny-note" className="mb-1.5 block text-xs font-medium text-secondary">
                Tell the agent why (optional)
              </label>
              <textarea
                id="link-deny-note"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                disabled={busy}
                rows={2}
                maxLength={2000}
                placeholder="The agent sees this note when the action is denied."
                className="w-full resize-y rounded-lg border border-border bg-surface-primary px-3 py-2 text-sm text-white placeholder:text-tertiary focus:border-border-active focus:outline-none"
              />
              <div className="mt-2 grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setDenying(false)}
                  disabled={busy}
                  className="min-h-[44px] rounded-lg border border-border px-3 text-sm text-secondary transition-colors hover:border-border-hover disabled:cursor-not-allowed disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => decide('deny')}
                  disabled={busy}
                  className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg border border-error/30 bg-error-subtle px-3 text-sm font-semibold text-error transition-colors hover:border-error/50 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <X size={16} /> Confirm deny
                </button>
              </div>
            </div>
          )}
        </article>
        {action.action_id && <p className="mt-3 break-all text-center font-mono text-xs text-tertiary">{action.action_id}</p>}
      </>
    );
  }

  return (
    <div>
      <Header />
      <main
        className="mx-auto w-full max-w-xl px-4"
        style={{
          paddingTop: 'calc(env(safe-area-inset-top, 0px) + 4.25rem)',
          paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 3rem)',
        }}
      >
        {body}
      </main>
    </div>
  );
}
