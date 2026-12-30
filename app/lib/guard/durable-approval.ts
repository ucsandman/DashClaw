import { canonicalJsonStringify } from '../canonical-json';
import { sha256 } from '../integrity/canonicalize';
import { effectBinding } from './effect';

export const DURABLE_APPROVAL_PROTOCOL = 2;
export const MAX_APPROVAL_WINDOW_SECONDS = 7 * 24 * 60 * 60;

/** Bind the complete validated intent, excluding transport and identity fields
 * that change between a request and its resume. Identity is bound separately
 * to the middleware principal and the currently resolved agent. */
export function durableIntentDigest(data: Record<string, unknown>): string {
  const intent = { ...data };
  for (const field of ['action', 'intent', 'agent_id', 'agent_name', 'approval_wait_seconds',
    'idempotency_key', 'client_capabilities', 'trigger', 'swarm_id',
    'verification_status', 'replay_status', 'jti', 'act_status', 'act_hash']) {
    delete intent[field];
  }
  // The preview runs again on a resume. The same effect must match whatever its
  // timings were, and another effect must not: nobody approved that one.
  if (intent.observed_effect !== undefined) intent.observed_effect = effectBinding(intent.observed_effect);
  // Canonical key ordering without normalizing text: paths and commands are
  // byte-sensitive, even when two Unicode strings render the same way.
  return sha256(canonicalJsonStringify(intent));
}

export function attachRecordedApproval(response: Record<string, unknown>, result: { approvalExpiresAt?: string }) {
  if (!result.approvalExpiresAt) return;
  response.approval_mode = 'durable';
  response.approval_expires_at = result.approvalExpiresAt;
  response.strict_execution_claim = true;
  // A retry still refers to the original row. Its approval is redeemable only
  // through a fresh resume claim, and a current hard block takes precedence.
  if (response.decision !== 'block') response.decision = 'require_approval';
}
