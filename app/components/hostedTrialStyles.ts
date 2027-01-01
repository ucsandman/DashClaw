/**
 * Shared button classes for every hosted trial link, so a wrapper that builds
 * its own href (app/components/stops/StopsTrialCta.tsx) stays visually
 * identical to this component.
 *
 * secondary keeps brand orange a signal (.impeccable #2): where the install
 * path is the one primary action, the hosted trial is the quiet second door.
 */
export function hostedTrialCtaClassName(variant: 'primary' | 'secondary' = 'primary'): string {
  return variant === 'secondary'
    ? 'px-6 py-2.5 rounded-lg bg-surface-tertiary border border-border-hover text-text-secondary text-sm font-medium hover:bg-surface-elevated hover:text-text-primary transition-colors inline-flex items-center justify-center gap-2 whitespace-nowrap'
    : 'px-8 py-3 rounded-lg bg-brand text-surface-primary text-sm font-bold hover:bg-brand-hover transition-all hover:scale-105 inline-flex items-center justify-center gap-2 shadow-xl shadow-brand/20 whitespace-nowrap';
}
