// The simulated "first hold". One definition of the act both one-click paths
// use: the hosted trial card on /connect (app/lib/hosted/browser-action.js) and
// the self-hosted demo hold (POST /api/approvals/demo). Nothing is ever run:
// the guard only grades the act.
//
// Plain .js so .jsx/.tsx client components and server code can both import it.

export const FIRST_HOLD_ACT = Object.freeze({ kind: 'shell', command: 'git push --force origin main' });

// Identity of the self-hosted demo record. The agent id is listed in
// app/lib/synthetic-agents.js, so demo rows stay out of calibration, posture,
// coverage and policy tuning.
export const DEMO_HOLD_AGENT_ID = 'dashclaw-demo';
export const DEMO_HOLD_AGENT_NAME = 'Demo (nothing runs)';
export const DEMO_HOLD_ACTION_TYPE = 'demo.first_hold';
// No 'Label: payload' shape: the plain-language reader would take the label for
// a tool name instead of showing this sentence as the headline.
export const DEMO_HOLD_GOAL = 'Demo only. Pretend force push over main. Nothing is pushed.';
// created_by of the record: a system principal, so whoever clicked the button
// may also approve it (the separation of duties check compares principals).
// It is also the only field that PROVES a row is the demo. See isDemoHold.
export const DEMO_HOLD_PRINCIPAL = 'system:demo-hold';
export const DEMO_HOLD_OUTPUT = 'Demo only. Nothing was run.';

// Path segments with a meaning of their own under /api/approvals/. An action
// carrying one of them as its id could not be answered there.
const RESERVED_ACTION_IDS = new Set(['demo', 'bulk', 'floods']);

/**
 * Why a client may not send these fields, or null when it may. The operator
 * learns that the demo card is harmless, so no agent may use the demo's names.
 * This is the second line of defence: nothing trusts the names alone, see
 * isDemoHold.
 *
 * @returns {{ error: string, code: string } | null}
 */
export function reservedNameError({ agent_id, action_type, action_id } = {}) {
  const same = (value, name) => String(value ?? '').trim().toLowerCase() === name;
  if (same(agent_id, DEMO_HOLD_AGENT_ID)) {
    return { error: `agent_id "${DEMO_HOLD_AGENT_ID}" is reserved for the built-in demo. Choose another agent id.`, code: 'RESERVED_AGENT_ID' };
  }
  if (same(action_type, DEMO_HOLD_ACTION_TYPE)) {
    return { error: `action_type "${DEMO_HOLD_ACTION_TYPE}" is reserved for the built-in demo.`, code: 'RESERVED_ACTION_TYPE' };
  }
  if (RESERVED_ACTION_IDS.has(String(action_id ?? '').trim().toLowerCase())) {
    return { error: `action_id "${action_id}" is reserved. Leave action_id out and one is created for you.`, code: 'RESERVED_ACTION_ID' };
  }
  return null;
}

/**
 * True only for a row the demo route itself created. The approval card tells
 * the operator "this is a demo, nothing runs" on the strength of this answer,
 * so it must not rest on agent_id or action_type alone: any governed agent
 * chooses those in its own request and could dress a real action as the demo.
 * created_by is set by the server from the authenticated principal, never from
 * a request body, and no credential resolves to DEMO_HOLD_PRINCIPAL.
 */
export function isDemoHold(row) {
  return row?.created_by === DEMO_HOLD_PRINCIPAL
    && row?.agent_id === DEMO_HOLD_AGENT_ID
    && row?.action_type === DEMO_HOLD_ACTION_TYPE;
}
