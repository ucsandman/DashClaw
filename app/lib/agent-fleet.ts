// Shared, pure helpers for the Agents pages (/fleet and /fleet/[agentId]).
// No I/O and no React, so the rules the pages state are tested without a page.

import { baseAgentId } from './agent-identity-resolve';
import { successRate } from './success-rate';

/** The window every count on the Agents pages covers. */
export const FLEET_WINDOW_DAYS = 7;
/** An agent with nothing in this many days moves to the folded quiet list. */
export const QUIET_AFTER_DAYS = 30;

const DAY_MS = 86_400_000;

/** One agent's counts over the window, as GET /api/agents?include=activity returns them. */
export interface AgentActivity {
  total: number;
  completed: number;
  failed: number;
  blocked: number;
  unknown: number;
  /** Approvals a person can still answer, whatever their age. */
  waiting: number;
  /** What the newest action in the window asked for. */
  last_goal: string | null;
}

export function fleetPath(agentId: string): string {
  return `/fleet/${encodeURIComponent(agentId)}`;
}

/** The agent id from a route segment, which Next may hand over still encoded. */
export function agentIdFromSegment(segment: string | string[] | undefined): string {
  const raw = Array.isArray(segment) ? segment[0] ?? '' : segment ?? '';
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function ageMs(iso: unknown, now: number): number | null {
  if (typeof iso !== 'string' || !iso) return null;
  const at = Date.parse(iso);
  return Number.isFinite(at) ? Math.max(0, now - at) : null;
}

/** "4m ago", or null when there is no readable time. */
export function ago(iso: unknown, now: number = Date.now()): string | null {
  const ms = ageMs(iso, now);
  if (ms === null) return null;
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / 1440)}d ago`;
}

export function isWithinDays(iso: unknown, days: number, now: number = Date.now()): boolean {
  const ms = ageMs(iso, now);
  return ms !== null && ms <= days * DAY_MS;
}

/**
 * True for an agent with nothing in the last month. One that still waits for an
 * answer is never quiet: folding it away would hide the approval.
 */
export function isQuiet(agent: { last_active?: string | null; activity?: AgentActivity | null }, now: number = Date.now()): boolean {
  return !agent.activity?.waiting && !isWithinDays(agent.last_active, QUIET_AFTER_DAYS, now);
}

/**
 * The success rate as the Decisions page works it out, so one agent never shows
 * two different numbers. No known outcome is said in words: 0% would read as
 * failure.
 */
export function agentSuccess(stats: Partial<AgentActivity> | null | undefined): { label: string; percent: number | null; title: string } {
  const total = Number(stats?.total) || 0;
  if (total === 0) return { label: 'No actions', percent: null, title: `No actions in the last ${FLEET_WINDOW_DAYS} days.` };
  if (total - (Number(stats?.unknown) || 0) <= 0) {
    return { label: 'Not reported', percent: null, title: 'None of these actions reported how it ended.' };
  }
  const { label, title } = successRate(stats ?? {});
  return { label, percent: parseInt(label, 10), title };
}

export type Pairing = 'paired' | 'parent' | 'none';

/** Whether an agent has a pairing of its own, uses its parent's, or has none. */
export function pairingOf(agentId: string, pairedIds: ReadonlySet<string>): Pairing {
  if (pairedIds.has(agentId)) return 'paired';
  const base = baseAgentId(agentId);
  return base && pairedIds.has(base) ? 'parent' : 'none';
}

interface ScopedPolicy {
  policy_type?: string | null;
  agent_ids?: string | null;
}

/**
 * Who a policy covers, read the way the guard reads it (loadApplicablePolicies
 * in guard/caches.ts): a sub agent also gets its parent's policies, and a
 * hard_deny or execution_profile covers every agent whose identity is not
 * verified, whatever its scope says. Null means that it never reaches this agent.
 */
export function policyReach(policy: ScopedPolicy, agentId: string): 'every' | 'named' | 'parent' | 'unverified' | null {
  if (!policy.agent_ids) return 'every';
  const everyUnverified = policy.policy_type === 'hard_deny' || policy.policy_type === 'execution_profile';
  let scoped: unknown;
  try {
    scoped = JSON.parse(policy.agent_ids);
  } catch {
    return everyUnverified ? 'unverified' : null;
  }
  if (!Array.isArray(scoped) || scoped.length === 0) return 'every';
  if (scoped.includes(agentId)) return 'named';
  const base = baseAgentId(agentId);
  if (base && scoped.includes(base)) return 'parent';
  return everyUnverified ? 'unverified' : null;
}
