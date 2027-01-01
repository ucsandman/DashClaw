'use client';

import { useEffect, useState } from 'react';
import { ShieldCheck } from 'lucide-react';

interface DemoHoldCardProps {
  /**
   * Called after the hold is created (the Approvals page refreshes its queue).
   * Without it the card sends the operator to /approvals.
   */
  onCreated?: () => void;
  className?: string;
}

/**
 * One click to the first hold on a self-hosted instance. Renders nothing unless
 * the server says this viewer may create one (self-hosted admin).
 */
export default function DemoHoldCard({ onCreated, className = '' }: DemoHoldCardProps) {
  const [available, setAvailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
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
  }, []);

  if (!available) return null;

  async function create() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/approvals/demo', { method: 'POST' });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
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
      className={`rounded-xl border border-border bg-surface-secondary p-5 text-left ${className}`}
    >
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
