import { RISK_HIGH_MIN, RISK_MEDIUM_MIN } from './riskThresholds';

export const REMOTE_APPROVAL_ROUTING_KEY = 'REMOTE_APPROVAL_ROUTING';

export type RemoteApprovalDestination = 'telegram' | 'discord' | 'both' | 'dashboard';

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
    if (!['telegram', 'discord', 'both', 'dashboard'].includes(rule.destination)) return null;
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
