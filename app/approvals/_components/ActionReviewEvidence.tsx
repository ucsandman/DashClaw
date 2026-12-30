import { AlertTriangle } from 'lucide-react';
import ObservedEffect, { hasObservedEffect, reasonBesideEffect } from '../../components/ObservedEffect';
import type { ApprovalEvidence, ApprovalPreview } from '../../lib/plain-language/approval-preview';

const evidenceLabels: Record<ApprovalEvidence['kind'], string> = {
  command: 'Command',
  tool: 'Tool input',
  diff: 'Diff',
  record: 'Submitted request',
};

const reversibilityLabels: Record<ApprovalPreview['reversibility'], string> = {
  reversible: 'Likely reversible. Confirm an undo path before proceeding.',
  irreversible: 'Potentially irreversible.',
  unknown: 'Unknown from the recorded evidence.',
};

export default function ActionReviewEvidence({ preview, boundActLabel, requestLabel, restricted = false, effect }: {
  preview: ApprovalPreview;
  boundActLabel?: string;
  requestLabel: string;
  restricted?: boolean;
  /** What a preview of the command saw (describeEffect). */
  effect?: unknown;
}) {
  const redacted = preview.evidence.some((item) => item.redacted);
  const incomplete = preview.evidence.some((item) => item.incomplete);
  const evidenceLabel = boundActLabel && preview.evidence.some((item) => item.source === 'guard') ? boundActLabel : 'Recorded evidence';
  // A preview saw what the command did; the summary only read what it says. So
  // the summary steps back when both exist, and what was seen comes first.
  const observed = hasObservedEffect(effect);
  const reason = reasonBesideEffect(preview.reason, effect);
  return (
    <div className="space-y-3">
      <h3 className={`break-words ${observed ? 'text-base font-medium text-secondary' : 'text-lg font-semibold text-primary'}`}>{preview.summary}</h3>
      <ObservedEffect effect={effect} />
      <dl className="grid gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
        <div className="min-w-0">
          <dt className="text-xs font-medium text-tertiary">Target</dt>
          <dd className="break-words text-secondary">{preview.target || 'No target recorded'}</dd>
        </div>
        <div className="min-w-0">
          <dt className="text-xs font-medium text-tertiary">Why review was required</dt>
          <dd className="break-words text-secondary">{reason ? `Held because: ${reason}` : preview.reason && observed ? 'Held because of what the preview saw' : 'No guard explanation recorded'}</dd>
        </div>
        <div className="min-w-0">
          <dt className="text-xs font-medium text-tertiary">Reversibility</dt>
          <dd className={preview.reversibility === 'irreversible' ? 'font-medium text-error' : 'text-secondary'}>{observed && preview.reversibility === 'reversible' ? 'The preview above shows what it changes.' : reversibilityLabels[preview.reversibility]}</dd>
        </div>
        {preview.intent && (
          <div className="min-w-0">
            <dt className="text-xs font-medium text-tertiary"><span>{requestLabel}</span> · Agent-stated intent</dt>
            <dd className="break-words text-secondary">{preview.intent}</dd>
          </div>
        )}
      </dl>
      {preview.consequences.length > 0 && (
        <div className="space-y-1 rounded-lg border border-warning/20 bg-warning-subtle px-3 py-2 text-sm text-warning">
          <p className="flex items-center gap-2 font-medium"><AlertTriangle size={14} aria-hidden="true" /> Potential consequences</p>
          <ul className="ml-5 list-disc space-y-1">
            {preview.consequences.map((consequence, index) => <li key={index}>{consequence}</li>)}
          </ul>
        </div>
      )}
      {restricted ? <p className="text-xs text-tertiary">Administrators can review the recorded evidence.</p> : <details className="rounded-lg border border-border bg-surface-tertiary">
        <summary className="cursor-pointer rounded-lg px-3 py-2 text-sm font-medium text-secondary focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand">
          {evidenceLabel}{redacted ? ' (redacted)' : ''}{incomplete ? ' · incomplete' : ''}{preview.evidence.length === 0 ? ' · unavailable' : ''}
        </summary>
        <div className="space-y-3 p-3 pt-1">
          {preview.evidence.length === 0 && <p className="text-xs text-tertiary">No command, tool input, or diff was recorded.</p>}
          {preview.evidence.map((item, index) => (
            <div key={`${item.kind}-${index}`}>
              <p className="mb-1 text-xs text-tertiary">
                {evidenceLabels[item.kind]} · {item.source === 'guard' ? 'Captured at the guard' : 'Reported by the agent'}
                {item.redacted && ' · redacted'}{item.incomplete && ' · incomplete'}
              </p>
              <pre tabIndex={0} className="max-h-60 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-border bg-surface-secondary p-2.5 font-mono text-xs text-secondary focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand">
                {item.text}
              </pre>
            </div>
          ))}
        </div>
      </details>}
    </div>
  );
}
