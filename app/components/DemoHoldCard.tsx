'use client';

import { useEffect, useRef, useState } from 'react';
import { ShieldCheck, X } from 'lucide-react';

const DISMISSED_KEY = 'dashclaw.approvals.demoHoldDismissed';

interface DemoHoldCardProps {
  /**
   * Called after the hold is created (the Approvals page refreshes its queue).
   * Without it the card sends the operator to /approvals.
   */
  onCreated?: () => void;
  className?: string;
  /** Only the operational Approvals queue should collapse its onboarding card. */
  dismissible?: boolean;
}

/**
 * One click to the first hold on a self-hosted instance. Renders nothing unless
 * the server says this viewer may create one (self-hosted admin).
 */
export default function DemoHoldCard({ onCreated, className = '', dismissible = false }: DemoHoldCardProps) {
  const [available, setAvailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const focusNext = useRef(false);
  const dismissButton = useRef<HTMLButtonElement>(null);
  const showButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    // Read only after mount, before showing the optional card. No account or
    // approval state is affected; this is a browser-local display preference.
    if (dismissible) {
      try { setDismissed(localStorage.getItem(DISMISSED_KEY) === '1'); } catch { /* optional preference */ }
    }
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/approvals/demo', { cache: 'no-store' });
        const json = res.ok ? await res.json() : null;
        if (!cancelled) setAvailable(json?.available === true);
      } catch {
        // Optional surface: stay hidden.
      }
    })();
    return () => { cancelled = true; };
  }, [dismissible]);

  useEffect(() => {
    if (!focusNext.current) return;
    focusNext.current = false;
    (dismissed ? showButton : dismissButton).current?.focus();
  }, [dismissed]);

  function rememberDismissal(next: boolean) {
    setDismissed(next);
    try {
      if (next) localStorage.setItem(DISMISSED_KEY, '1');
      else localStorage.removeItem(DISMISSED_KEY);
    } catch { /* the card still works if storage is unavailable */ }
  }

  function toggleCard(next: boolean) {
    focusNext.current = true;
    setError(null);
    rememberDismissal(next);
  }

  if (!available) return null;

  if (dismissible && dismissed) {
    return (
      <div className={`flex justify-end ${className}`}>
        <button
          ref={showButton}
          type="button"
          onClick={() => toggleCard(false)}
          className="inline-flex min-h-[44px] items-center gap-2 rounded-md px-2 text-xs font-medium text-text-tertiary hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
        >
          <ShieldCheck size={14} aria-hidden="true" />
          Show demo hold
        </button>
      </div>
    );
  }

  async function create() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/approvals/demo', { method: 'POST' });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
      // Persist before refreshing or navigating: the empty queue can unmount
      // this component while the demo is pending, then mount it again.
      rememberDismissal(true);
      if (onCreated) {
        onCreated();
        setBusy(false);
      } else {
        window.location.assign('/approvals');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Network error');
      setBusy(false);
    }
  }

  return (
    <section
      aria-label="Demo hold"
      className={`relative rounded-xl border border-border bg-surface-secondary p-5 text-left ${dismissible ? 'pr-14' : ''} ${className}`}
    >
      {dismissible && (
        <button
          ref={dismissButton}
          type="button"
          aria-label="Dismiss demo hold"
          title="Dismiss demo hold"
          onClick={() => toggleCard(true)}
          disabled={busy}
          className="absolute right-2 top-2 inline-flex size-11 items-center justify-center rounded-md text-text-tertiary hover:bg-surface-tertiary hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand disabled:opacity-60"
        >
          <X size={18} aria-hidden="true" />
        </button>
      )}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-text-primary">See your first hold</h2>
          <p className="mt-1 text-sm leading-relaxed text-text-secondary">
            Create a practice action that waits for your answer. It is a demo: nothing is
            pushed, deleted or sent. Then choose Allow or Deny in Approvals.
          </p>
        </div>
        <button
          type="button"
          onClick={create}
          disabled={busy}
          className="inline-flex shrink-0 items-center justify-center gap-2 rounded-lg bg-brand px-4 py-2 text-sm font-bold text-surface-primary transition-colors hover:bg-brand-hover disabled:cursor-not-allowed disabled:opacity-60"
        >
          <ShieldCheck size={16} aria-hidden="true" />
          {busy ? 'Creating…' : 'Create a demo hold'}
        </button>
      </div>
      {error && <p role="alert" className="mt-3 text-sm text-status-error">{error}</p>}
    </section>
  );
}
