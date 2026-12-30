import { computeActContentHash } from '../act-content-hash';
import { isUnboundMaskedAct } from '../act-fingerprint';
import { RISK_HIGH_MIN } from '../riskThresholds';
import type { ActInput } from './evidence';
import type { GuardEvalContext } from './types';

export type PermissionMode = 'duration' | 'task';
export type TaskRevision = { id: string; revision: string };

export interface PermissionBinding {
  principal_id: string;
  agent_id: string;
  action_type: string;
  resource: string;
  act_content_hash: string;
}

export function permissionMode(value: unknown): value is PermissionMode {
  return value === 'duration' || value === 'task';
}

function exactResource(act: ActInput, context: GuardEvalContext): string | null {
  if (act.kind !== 'http' || !act.request || Object.keys(act).some((key) => key !== 'kind' && key !== 'request')) return null;
  const method = act.request?.method;
  const url = act.request?.url;
  // The rest of the wire evidence cannot establish an exact destination or
  // complete payload. Query strings and credentials can contain secrets.
  if ((method !== 'GET' && method !== 'HEAD') || typeof url !== 'string' || Object.keys(act.request).some((key) => key !== 'method' && key !== 'url')) return null;
  if (context.target !== undefined && context.target !== url) return null;
  if (context.write_paths !== undefined && (!Array.isArray(context.write_paths) || context.write_paths.length !== 0)) return null;
  try {
    const parsed = new URL(url);
    if (!['https:', 'http:'].includes(parsed.protocol) || url !== parsed.href || parsed.username || parsed.password || /[?#]/.test(url)) return null;
    return `${method} ${url}`;
  } catch { return null; }
}

/** Build a scope from verified, policy-graded context and structured act evidence. */
export function permissionBinding(context: GuardEvalContext): PermissionBinding | null {
  const { _execution_principal_id: principal, agent_id: agent, action_type: actionType, act } = context;
  if (context.verification_status !== 'verified' || !nonempty(principal) || !nonempty(agent) || actionType !== 'api') return null;
  if (principal === 'operator' || principal === 'dev' || principal.startsWith('trial:')) return null;
  if (context.declared_action_type && context.declared_action_type !== actionType) return null;
  if (!act || typeof act !== 'object' || Array.isArray(act) || isUnboundMaskedAct(act)) return null;
  const resource = exactResource(act as ActInput, context);
  const hash = computeActContentHash(act);
  return resource && hash ? { principal_id: principal, agent_id: agent, action_type: actionType, resource, act_content_hash: hash } : null;
}

export function samePermissionBinding(rules: Record<string, unknown>, binding: PermissionBinding): boolean {
  return Object.entries(binding).every(([key, value]) => rules[key] === value);
}

export function permissionRiskCovered(risk: number): boolean {
  return typeof risk === 'number' && Number.isFinite(risk) && risk >= 0 && risk < RISK_HIGH_MIN;
}

export function permissionTask(value: unknown): TaskRevision | null {
  if (!value || typeof value !== 'object') return null;
  const { id, revision } = value as Partial<TaskRevision>;
  return nonempty(id) && nonempty(revision) ? { id, revision } : null;
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}
