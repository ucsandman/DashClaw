'use client';

import { useEffect, useRef, useState } from 'react';
import { Check, Copy, AlertCircle, Sparkles, ArrowRight } from 'lucide-react';
import { STACK_OPTIONS, renderTemplate } from './hostedTemplates.js';
import { rememberTrialEndsAt } from './trialExitStorage';
import TrialUnavailable from './TrialUnavailable';

function CopyButton({ value, label = 'Copy config' }) {
  const [copied, setCopied] = useState(false);
  async function onClick() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }
  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex items-center gap-1.5 rounded-full border border-border bg-surface-tertiary px-3 py-1.5 text-xs text-text-secondary transition-colors hover:border-border-hover hover:text-text-primary"
    >
      {copied ? <Check size={12} className="text-success" /> : <Copy size={12} />}
      {copied ? 'Copied' : label}
    </button>
  );
}

// The human check takes a moment to answer. A click that arrives first waits
// for it instead of failing.
const CHECK_WAIT_MS = 10_000;
const CHECK_POLL_MS = 200;
const CHECK_NOT_READY = 'The human check has not finished. Wait a moment and try again. If it stays empty, reload the page.';

function readTurnstileToken() {
  const form = document.getElementById('dashclaw-turnstile-form');
  return form ? new FormData(form).get('cf-turnstile-response') || '' : '';
}

async function waitForTurnstileToken() {
  const deadline = Date.now() + CHECK_WAIT_MS;
  let token = readTurnstileToken();
  while (!token && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, CHECK_POLL_MS));
    token = readTurnstileToken();
  }
  return token;
}

function mintErrorMessage(status, body) {
  if (typeof body.error === 'string' && body.error.startsWith('turnstile verification failed')) {
    return 'The human check did not go through. Try again.';
  }
  if (status === 429) return 'Too many trials were started from your network today. Try again tomorrow.';
  if (body.full) return 'All trial places are taken right now.';
  if (body.busy) return 'A lot of people are starting trials right now. Try again in a little while.';
  // A 403 here comes from the host's own firewall, which answers for the route
  // when signups are switched off there.
  if (body.paused || status === 403) return 'New trials are paused right now.';
  if (status >= 500) return 'The trial could not be started. Try again in a minute.';
  return body.error || `HTTP ${status}`;
}

// The visitor did nothing wrong and cannot fix it: offer the way that needs no
// place on this server. A failed human check is theirs to retry instead.
function canRunLocallyInstead(status) {
  return status === 403 || status === 429 || status >= 500;
}

export default function HostedProvisionClient({ turnstileSiteKey }) {
  const [selected, setSelected] = useState('claude-code');
  const [state, setState] = useState({ status: 'idle' });
  const checkRef = useRef(null);

  // Cloudflare's script draws the widget by itself only when it first loads.
  // Someone who comes back to this page through a link gets an empty box, so
  // draw it here when the script is already on the page.
  useEffect(() => {
    const el = checkRef.current;
    if (turnstileSiteKey && el && el.childElementCount === 0 && window.turnstile?.render) {
      window.turnstile.render(el, { sitekey: turnstileSiteKey, theme: 'dark' });
    }
  }, [turnstileSiteKey]);

  function fail(error, runLocally = false) {
    // A token works once, so every retry needs a new one.
    if (checkRef.current?.childElementCount) window.turnstile?.reset?.(checkRef.current);
    setState({ status: 'error', error, runLocally });
  }

  async function onMint() {
    setState({ status: 'loading' });
    try {
      const turnstileToken = turnstileSiteKey ? await waitForTurnstileToken() : '';
      if (turnstileSiteKey && !turnstileToken) {
        fail(CHECK_NOT_READY);
        return;
      }
      // v6.4 reach attribution: the referrer + any UTM params already on this
      // page's URL, sent once with the mint. Sanitized and resolved server-side.
      const params = new URLSearchParams(window.location.search);
      const source = {
        referrer: document.referrer || undefined,
        utm_source: params.get('utm_source') || undefined,
        utm_medium: params.get('utm_medium') || undefined,
        utm_campaign: params.get('utm_campaign') || undefined,
      };
      const res = await fetch('/api/hosted/workspaces', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ turnstile_token: turnstileToken, source }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        fail(mintErrorMessage(res.status, body), canRunLocallyInstead(res.status));
        return;
      }
      const body = await res.json();
      // Browser only: remember when this trial ends, so the same browser can
      // be shown the honest "trial ended" notice after the cookie expires.
      rememberTrialEndsAt(body.expires_at);
      setState({ status: 'success', data: body });
    } catch (err) {
      fail(err.message || 'Network error');
    }
  }

  const selectedOption = STACK_OPTIONS.find((s) => s.id === selected);
  const rendered = state.status === 'success' ? renderTemplate(selected, {
    endpoint: state.data.endpoint,
    apiKey: state.data.api_key,
    workspaceId: state.data.workspace_id,
  }) : null;

  return (
    <div className="space-y-6">
      <form id="dashclaw-turnstile-form" onSubmit={(e) => e.preventDefault()}>
        <fieldset>
          <legend className="sr-only">Choose your agent stack</legend>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {STACK_OPTIONS.map((opt) => (
              <label
                key={opt.id}
                className={`flex cursor-pointer flex-col gap-1 rounded-2xl border p-4 transition-colors ${
                  selected === opt.id
                    ? 'border-brand bg-surface-tertiary'
                    : 'border-border bg-surface-tertiary hover:border-border-hover'
                }`}
              >
                <input
                  type="radio"
                  name="stack"
                  value={opt.id}
                  checked={selected === opt.id}
                  onChange={() => setSelected(opt.id)}
                  className="sr-only"
                  aria-label={opt.label}
                />
                <span className="text-sm font-semibold text-text-primary">{opt.label}</span>
                <span className="text-xs text-text-tertiary">{opt.description}</span>
              </label>
            ))}
          </div>
        </fieldset>

        {turnstileSiteKey ? (
          <div className="mt-4">
            <div ref={checkRef} className="cf-turnstile" data-sitekey={turnstileSiteKey} data-theme="dark" />
          </div>
        ) : null}
      </form>

      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={onMint}
          disabled={state.status === 'loading'}
          className="inline-flex items-center gap-2 rounded-full border border-brand bg-brand/10 px-5 py-2.5 text-sm font-semibold text-brand transition-colors hover:bg-brand/15 disabled:cursor-not-allowed disabled:opacity-60"
        >
          <Sparkles size={14} />
          {state.status === 'loading' ? 'Minting...' : `Mint trial workspace for ${selectedOption.label}`}
        </button>
        {state.status === 'error' && !state.runLocally ? (
          <div className="flex items-center gap-1.5 text-xs text-status-error">
            <AlertCircle size={12} />
            <span>{state.error}</span>
          </div>
        ) : null}
      </div>

      {state.status === 'error' && state.runLocally ? <TrialUnavailable>{state.error}</TrialUnavailable> : null}

      {state.status === 'success' ? (
        <div className="space-y-4 rounded-2xl border border-border bg-surface-tertiary p-5">
          <div className="flex flex-wrap items-baseline justify-between gap-3">
            <div>
              <p className="text-[11px] font-semibold uppercase tracking-[0.2em] text-text-tertiary">Trial workspace</p>
              <p className="mt-1 font-mono text-sm text-text-primary">{state.data.workspace_id}</p>
              <p className="mt-0.5 text-xs text-text-tertiary">
                Expires <time dateTime={state.data.expires_at}>{new Date(state.data.expires_at).toLocaleDateString()}</time> · cap {state.data.trial_action_cap.toLocaleString()} actions
              </p>
            </div>
            <span className="rounded-full border border-brand/30 bg-brand/10 px-2.5 py-0.5 text-[11px] font-medium text-brand">
              Save this API key now, it won&rsquo;t be shown again
            </span>
          </div>

          <div>
            <div className="flex items-center justify-between">
              <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-text-tertiary">API key</p>
              <CopyButton value={state.data.api_key} label="Copy key" />
            </div>
            <pre className="mt-2 overflow-x-auto rounded-xl border border-border bg-surface-primary p-4 font-mono text-xs text-text-primary">
              {state.data.api_key}
            </pre>
            <p className="mt-2 text-xs text-text-tertiary">
              Did a DashClaw command in your terminal open this page? Paste this key there.
            </p>
          </div>

          <div>
            <div className="flex items-center justify-between">
              <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-text-tertiary">
                Config for {selectedOption.label} ({rendered.language})
              </p>
              <CopyButton value={rendered.code} />
            </div>
            <pre className="mt-2 overflow-x-auto rounded-xl border border-border bg-surface-primary p-4 text-xs leading-relaxed text-text-secondary">
              {rendered.code}
            </pre>
            {rendered.note ? (
              <p className="mt-2 text-xs leading-relaxed text-text-tertiary">{rendered.note}</p>
            ) : null}
          </div>

          {/* v5.1: the mint also set a trial session cookie — the dashboard
              is now a real destination, and losing this tab no longer
              orphans the workspace. Only shown when the server actually
              signed the browser in (data.session); if it couldn't (no
              NEXTAUTH_SECRET), we don't promise a dashboard that would bounce
              them to /login. */}
          {state.data.session ? (
            <div className="flex flex-wrap items-center gap-3 border-t border-border pt-4">
              {/* The guided card is rendered server-side from the session cookie
                  set by this mint, so it needs a full page load. The mint
                  happens on /connect itself, where this href is only a
                  fragment change and loads nothing, hence the reload. */}
              <a
                href="/connect#first-action"
                onClick={(e) => {
                  e.preventDefault();
                  window.location.hash = 'first-action';
                  window.location.reload();
                }}
                className="inline-flex items-center gap-1.5 rounded-lg bg-brand px-4 py-2 text-sm font-bold text-surface-primary transition-colors hover:bg-brand-hover"
              >
                See a command get stopped
                <ArrowRight size={14} className="shrink-0" aria-hidden="true" />
              </a>
              <a
                href="/approvals"
                className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface-tertiary px-4 py-2 text-sm font-semibold text-text-secondary transition-colors hover:border-border-hover hover:text-text-primary"
              >
                Open your dashboard
                <ArrowRight size={14} aria-hidden="true" />
              </a>
              <p className="max-w-md text-xs leading-relaxed text-text-tertiary">
                Your browser now holds a session for this workspace. Come back
                to your dashboard anytime until the trial ends. The key above is
                shown once; your dashboard is not.
              </p>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
