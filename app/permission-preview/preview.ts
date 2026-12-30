import { grantMatches, grantCoversRisk, grantIsExpired, GRANT_DEFAULT_MAX_RISK } from '../lib/policy-shapes';
import { matchesProtectedPath, PROTECTED_PATH_GROUPS } from '../lib/guard/protected-path';

export const scopes = [
  { name: 'This file', target: 'src/components/Button.tsx' },
  { name: 'Components', target: 'src/components/' },
  { name: 'All source files', target: 'src/' },
] as const;

// Deterministic sample policy. Only the selected grant varies across runs.
export const examples = [
  { target: 'src/components/Button.tsx', action_type: 'edit', risk: 15 },
  { target: 'src/components/Header.tsx', action_type: 'edit', risk: 25 },
  { target: 'src/layout.tsx', action_type: 'edit', risk: 30 },
  { target: 'src/.env', action_type: 'edit', risk: 90 },
  { target: 'src/components/theme.ts', action_type: 'edit', risk: 85 },
  { target: 'origin/main', action_type: 'push', risk: 55 },
] as const;

type Example = { target: string; action_type: string; risk: number };
const start = Date.UTC(2026, 0, 1);
const hour = 3600000;

export function previewGrant(example: Example, scope: typeof scopes[number], hours: number, elapsed: number): { verdict: 'Ask' | 'Allowed' | 'Blocked'; reason: string } {
  const rules = {
    target_prefix: scope.target,
    action_type: 'edit',
    expires_at: new Date(start + hours * hour).toISOString(),
    max_risk: GRANT_DEFAULT_MAX_RISK,
  };
  if (matchesProtectedPath(example.target, PROTECTED_PATH_GROUPS.secrets)) {
    return { verdict: 'Blocked', reason: 'The sample policy blocks secret files.' };
  }
  const review = (reason: string) => ({ verdict: 'Ask' as const, reason });
  if (example.action_type !== rules.action_type) return review('File access does not cover Git pushes.');
  if (!grantCoversRisk(rules, example.risk)) return review('Risk score ' + example.risk + ' requires review.');
  if (grantIsExpired(rules, undefined, new Date(start + elapsed * hour))) return review('The grant has expired.');
  if (!grantMatches(rules, example)) return review('Outside the selected scope.');
  return { verdict: 'Allowed', reason: 'Covered by this grant.' };
}
