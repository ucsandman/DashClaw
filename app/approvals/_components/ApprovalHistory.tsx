'use client';

import { useCallback, useEffect, useState } from 'react';
import { Badge } from '../../components/ui/Badge';
import { EntityLink } from '../../components/context-menu/EntityLink';

interface HistoryEntry {
  id: string;
  action: 'action.allowed' | 'action.denyed';
  resource_id: string;
  actor_id: string;
  actor_name?: string | null;
  created_at: string;
  details?: string | { source?: unknown } | null;
}

function decisionSource(value: HistoryEntry['details']): string {
  try {
    const details = typeof value === 'string' ? JSON.parse(value) : value;
    if (details?.source === 'discord') return 'Discord';
    if (details?.source === 'telegram') return 'Telegram';
    if (details?.source === 'permission_grant') return 'Permission grant';
  } catch { /* Old audit rows may not have structured details. */ }
  return 'Approval API';
}

export default function ApprovalHistory({ revision }: { revision: number }) {
  const [open, setOpen] = useState(false);
  const [history, setHistory] = useState<HistoryEntry[] | null>(null);
  const [error, setError] = useState(false);
  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const results = await Promise.all(['action.allowed', 'action.denyed'].map(async (event) => {
        const response = await fetch(`/api/activity?resource_type=action&action=${event}&limit=20`, { cache: 'no-store', signal });
        if (!response.ok) throw new Error('Approval history unavailable');
        const payload: { events?: HistoryEntry[] } = await response.json();
        if (!Array.isArray(payload.events)) throw new Error('Approval history unavailable');
        return payload.events;
      }));
      if (signal?.aborted) return;
      setHistory(results.flat().sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)).slice(0, 20));
      setError(false);
    } catch {
      if (!signal?.aborted) setError(true);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [open, load, revision]);

  return (
    <details className="mt-8 rounded-xl border border-border bg-surface-secondary" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer rounded-xl px-4 py-3 text-sm font-semibold text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand">
        Decision history
      </summary>
      {open && <div className="border-t border-border p-4">
        <p className="mb-2 text-xs text-tertiary">Up to 20 recent recorded one-action decisions across this workspace.</p>
        {error && <p role="alert" className="text-sm text-error">Approval history could not be loaded. <button type="button" className="underline" onClick={() => void load()}>Retry</button></p>}
        {!error && history === null && <p role="status" className="text-sm text-tertiary">Loading history…</p>}
        {history?.length === 0 && <p className="text-sm text-tertiary">No recent decisions recorded.</p>}
        {Boolean(history?.length) && <ul className="divide-y divide-border">
          {history?.map((event) => (
            <li key={event.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5 text-xs text-secondary">
              <Badge variant={event.action === 'action.allowed' ? 'success' : 'error'} size="xs">{event.action === 'action.allowed' ? 'Approved' : 'Denied'}</Badge>
              <EntityLink type="decision" id={event.resource_id} name={event.resource_id} className="min-w-0 break-all font-mono" />
              <span className="ml-auto">{event.actor_name || event.actor_id}</span>
              <span className="text-tertiary">{decisionSource(event.details)}</span>
              <time dateTime={event.created_at} className="tabular-nums text-tertiary">{new Date(event.created_at).toLocaleString()}</time>
            </li>
          ))}
        </ul>}
      </div>}
    </details>
  );
}
