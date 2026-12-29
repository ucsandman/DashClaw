import ObservedEffect from './ObservedEffect';
import { describeAction } from '../lib/plain-language';
import { describeEffect } from '../lib/plain-language/effect';

/*
 * One approval card, reduced to the three things effect preview is about: the
 * command, what its text says, and what the preview saw. Static example data,
 * labeled as such. Both sentences come from the functions the real card uses,
 * so this cannot promise wording the product does not have.
 */

const COMMAND = 'make clean';

const TEXT_SAYS = describeAction({ action_type: 'build', declared_goal: `Bash: ${COMMAND}`, risk_score: 0 }).headline;

const PREVIEW_SAW = describeEffect({
  v: 1,
  status: 'observed',
  network: 'cut',
  findings: [
    { code: 'files_deleted_unrecoverable', count: 4, paths: ['uploads/logo.png', 'notes/q3-draft.md'] },
    { code: 'regenerable_removed', count: 214, paths: ['dist'] },
  ],
});

function Label({ children }: { children: React.ReactNode }) {
  return <dt className="mb-1.5 text-xs text-text-tertiary">{children}</dt>;
}

export default function EffectPreviewExample() {
  return (
    <figure className="min-w-0 overflow-hidden rounded-xl border border-border bg-surface-secondary">
      <figcaption className="flex items-center justify-between border-b border-border px-5 py-3">
        <span className="font-mono text-[11px] uppercase tracking-[0.18em] text-text-tertiary">Approval card</span>
        <span className="rounded-full border border-border px-2 py-0.5 font-mono text-[10px] text-text-tertiary">example</span>
      </figcaption>
      <dl className="space-y-4 p-5 text-sm">
        <div>
          <Label>The command</Label>
          <dd className="font-mono text-text-primary">{COMMAND}</dd>
        </div>
        <div>
          <Label>What the text says</Label>
          <dd className="text-text-secondary">{TEXT_SAYS}</dd>
        </div>
        <div>
          <Label>What the preview saw</Label>
          <dd><ObservedEffect effect={PREVIEW_SAW} /></dd>
        </div>
      </dl>
    </figure>
  );
}
