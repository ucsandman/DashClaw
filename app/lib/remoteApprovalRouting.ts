import { RISK_HIGH_MIN, RISK_MEDIUM_MIN } from './riskThresholds';

export const REMOTE_APPROVAL_ROUTING_KEY = 'REMOTE_APPROVAL_ROUTING';

/** Every place outside the dashboard a request can be sent to. */
export const REMOTE_APPROVAL_CHANNELS = [
  'telegram', 'discord', 'slack', 'teams', 'email', 'sms', 'pagerduty', 'push',
] as const;
export type RemoteApprovalChannel = (typeof REMOTE_APPROVAL_CHANNELS)[number];

/** 'both' predates the other channels and still means Telegram and Discord. */
export type RemoteApprovalDestination = RemoteApprovalChannel | 'both' | 'all' | 'dashboard';

export const REMOTE_APPROVAL_DESTINATIONS: readonly RemoteApprovalDestination[] = [
  'dashboard', 'all', 'both', ...REMOTE_APPROVAL_CHANNELS,
];

export function destinationIncludes(destination: RemoteApprovalDestination, channel: RemoteApprovalChannel): boolean {
  if (destination === 'all') return true;
  if (destination === 'both') return channel === 'telegram' || channel === 'discord';
  return destination === channel;
}

export interface RemoteApprovalRule {
  agent?: string;
  environment?: string;
  category?: string;
  risk?: 'low' | 'medium' | 'high';
  policy?: string;
  destination: RemoteApprovalDestination;
}

export function parseRemoteApprovalRouting(value: unknown): RemoteApprovalRule[] | null {
  let parsed: unknown;
  try {
    parsed = typeof value === 'string' ? JSON.parse(value) : value;
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length > 20) return null;
  const fields = ['agent', 'environment', 'category', 'risk', 'policy'] as const;
  for (const rule of parsed) {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return null;
    if (!REMOTE_APPROVAL_DESTINATIONS.includes(rule.destination)) return null;
    if (Object.keys(rule).some((key) => key !== 'destination' && !fields.some((field) => field === key))) return null;
    if (fields.some((field) => rule[field] !== undefined &&
      (typeof rule[field] !== 'string' || !/^[\w.:-]{1,128}$/.test(rule[field])))) return null;
    if (rule.risk !== undefined && !['low', 'medium', 'high'].includes(rule.risk)) return null;
  }
  return parsed;
}

export function selectRemoteApprovalDestination(
  rules: RemoteApprovalRule[],
  input: {
    agent: unknown;
    environment: unknown;
    category: unknown;
    riskScore: number | null;
    policies: string[];
  },
): RemoteApprovalDestination {
  const risk = input.riskScore === null ? null
    : input.riskScore >= RISK_HIGH_MIN ? 'high' : input.riskScore >= RISK_MEDIUM_MIN ? 'medium' : 'low';
  return rules.find((rule) =>
    (!rule.agent || rule.agent === input.agent) &&
    (!rule.environment || rule.environment === input.environment) &&
    (!rule.category || rule.category === input.category) &&
    (!rule.risk || rule.risk === risk) &&
    (!rule.policy || input.policies.includes(rule.policy)))?.destination ?? 'dashboard';
}
