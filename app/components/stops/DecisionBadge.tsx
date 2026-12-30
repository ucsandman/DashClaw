import { Ban, Box, Check, Hand, TriangleAlert } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';

import type { Decision } from './types';
import { decisionLabel } from './verdicts';

/**
 * Decision chip. Every decision pairs an icon with its text label, so the
 * meaning never rests on color. The two decisions that stop a command carry
 * the status colors. The ones that let it run stay neutral, so the eye finds
 * the stops first. Brand orange is not used here: it is reserved for the one
 * primary action on the page.
 */
const TONE: Record<Decision, { icon: LucideIcon; className: string }> = {
  allow: { icon: Check, className: 'border-border-hover bg-surface-tertiary text-text-secondary' },
  warn: { icon: TriangleAlert, className: 'border-status-warning/30 bg-status-warning-subtle text-status-warning' },
  allow_contained: { icon: Box, className: 'border-border-hover bg-surface-tertiary text-text-secondary' },
  require_approval: { icon: Hand, className: 'border-status-info/35 bg-status-info-subtle text-status-info' },
  block: { icon: Ban, className: 'border-status-error/35 bg-status-error-subtle text-status-error' },
};

const FALLBACK = { icon: Check, className: 'border-border-hover bg-surface-tertiary text-text-secondary' };

export default function DecisionBadge({ decision, size = 'sm' }: { decision: Decision; size?: 'sm' | 'md' }) {
  const tone = TONE[decision] ?? FALLBACK;
  const Icon = tone.icon;
  const sizing = size === 'md' ? 'px-3 py-1 text-sm gap-2' : 'px-2 py-0.5 text-xs gap-1.5';
  return (
    <span
      data-decision={decision}
      className={`inline-flex items-center whitespace-nowrap rounded-md border font-medium ${sizing} ${tone.className}`}
    >
      <Icon size={size === 'md' ? 15 : 13} aria-hidden="true" />
      {decisionLabel(decision)}
    </span>
  );
}
