'use client';

import { BellOff } from 'lucide-react';
import type { PermissionMode } from '../../lib/guard/scoped-permissions';

export type { PermissionMode };

export interface PermissionPreview {
  mode: PermissionMode;
  preview_id: string;
  scope: string;
  agent_id: string;
  target: string;
  task_id: string | null;
  task_revision?: string | null;
  expires_at: string;
  matching_count: number;
  matched_ids?: string[];
  nonmatching_count: number;
  nonmatching_ids?: string[];
  truncated: boolean;
}

const TTL_CHOICES = [
  { hours: 1, label: '1 hour' },
  { hours: 24, label: '24 hours' },
  { hours: 168, label: '7 days' },
  { hours: 720, label: '30 days' },
];

interface PermissionPanelProps {
  actionId: string;
  mode: PermissionMode;
  modes: PermissionMode[];
  onModeChange: (mode: PermissionMode) => void;
  preview: PermissionPreview | null;
  ttlHours: number;
  onTtlChange: (hours: number) => void;
  onConfirm: () => void;
  onCancel: () => void;
  previewError?: string | null;
  busy: boolean;
}

export default function DontAskAgainPanel({
  actionId, mode, modes, onModeChange, preview, ttlHours, onTtlChange, onConfirm, onCancel, previewError, busy,
}: PermissionPanelProps) {
  const extras = Math.max(0, (preview?.matching_count ?? 1) - 1);
  const matches = preview?.matched_ids?.filter((id) => id !== actionId).slice(0, 5) ?? [];
  const exclusions = preview?.nonmatching_ids?.slice(0, 5) ?? [];
  const fieldClass = 'rounded-md border border-border bg-surface-secondary px-2 py-1.5 text-xs text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand disabled:opacity-50';

  return (
    <div role="group" aria-label="Review permission scope" className="mt-4 space-y-3 rounded-lg border border-border bg-surface-tertiary p-4">
      <div className="flex items-center gap-1.5 text-xs font-semibold text-secondary">
        <BellOff size={12} aria-hidden="true" /> Permission scope
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-xs text-secondary">
          Applies to
          <select value={mode} onChange={(event) => onModeChange(event.target.value === 'task' ? 'task' : 'duration')} disabled={busy} className={fieldClass}>
            {modes.includes('duration') && <option value="duration">For a duration</option>}
            {modes.includes('task') && <option value="task">This task</option>}
          </select>
        </label>
        <label className="flex items-center gap-2 text-xs text-secondary">
          {mode === 'task' ? 'Maximum duration' : 'Duration'}
          <select value={ttlHours} onChange={(event) => onTtlChange(Number(event.target.value))} disabled={busy} className={fieldClass}>
            {TTL_CHOICES.map((choice) => <option key={choice.hours} value={choice.hours}>{choice.label}</option>)}
          </select>
        </label>
      </div>
      {preview && (
        <dl className="grid gap-3 rounded-lg border border-border bg-surface-secondary p-3 text-xs sm:grid-cols-2">
          <div className="min-w-0"><dt className="text-tertiary">Exact scope</dt><dd className="break-all font-mono text-secondary">{preview.scope} · {preview.target}</dd></div>
          <div className="min-w-0"><dt className="text-tertiary">Agent</dt><dd className="break-all font-mono text-secondary">{preview.agent_id}</dd></div>
          {preview.task_id && <div className="min-w-0"><dt className="text-tertiary">Assigned task</dt><dd className="break-all text-secondary"><span className="font-mono">{preview.task_id}</span> · until the task changes</dd></div>}
          <div className="min-w-0"><dt className="text-tertiary">{mode === 'task' ? 'Expires no later than' : 'Expires around'}</dt><dd className="text-secondary">{new Date(preview.expires_at).toLocaleString()}</dd></div>
          <div className="sm:col-span-2">
            <dt className="text-tertiary">Waiting actions</dt>
            <dd className="text-secondary">
              Only this action is approved now. {extras > 0 && <>{preview.truncated ? 'At least ' : ''}{extras} other matching {extras === 1 ? 'action stays' : 'actions stay'} in the queue. </>}
              {preview.nonmatching_count > 0 && <>{preview.nonmatching_count} checked outside this scope. </>}
              {preview.truncated && 'Queue scan limited.'}
            </dd>
          </div>
        </dl>
      )}
      {matches.length > 0 && (
        <details className="rounded-lg border border-border px-3 py-2 text-xs text-secondary">
          <summary className="cursor-pointer rounded font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand">Matching requests ({matches.length} listed)</summary>
          <ul className="mt-2 max-h-32 space-y-1 overflow-auto">
            {matches.map((id) => <li key={id}><a href={`/decisions/${encodeURIComponent(id)}`} className="break-all font-mono underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand">{id}</a></li>)}
          </ul>
        </details>
      )}
      {exclusions.length > 0 && (
        <details className="rounded-lg border border-border px-3 py-2 text-xs text-secondary">
          <summary className="cursor-pointer rounded font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand">Examples outside this scope ({exclusions.length})</summary>
          <ul className="mt-2 max-h-32 space-y-1 overflow-auto">
            {exclusions.map((id) => <li key={id}><a href={`/decisions/${encodeURIComponent(id)}`} className="break-all font-mono underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand">{id}</a></li>)}
          </ul>
        </details>
      )}
      {previewError && <p className="text-xs text-error" role="alert">{previewError}</p>}
      {!preview && !previewError && <p className="text-xs text-tertiary" role="status">Checking scope…</p>}
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={onCancel} disabled={busy} className="rounded-lg border border-border px-3 py-2 text-sm font-medium text-secondary focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand disabled:opacity-50">
          Cancel
        </button>
        <button type="button" onClick={onConfirm} disabled={busy || !preview || Boolean(previewError)} className="flex-1 rounded-lg border border-success/20 bg-success-subtle px-3 py-2 text-sm font-semibold text-success focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand disabled:opacity-50">
          {busy ? 'Working…' : 'Grant permission and approve this action'}
        </button>
      </div>
    </div>
  );
}
