/**
 * The "Send test approval" button on the Integrations page creates a real
 * pending approval under this agent id, so every channel is exercised by the
 * real delivery path. It is a drill, not a judgement about an agent's work,
 * so nothing may learn from how it is answered.
 */
export const CHANNEL_TEST_AGENT_ID = 'dashclaw-channel-test';

/**
 * created_by for a test approval. It is not a credential anyone holds, which
 * has two effects, both wanted. The admin who pressed the button can answer
 * their own test from any surface (separation of duties compares created_by
 * with the approver). And a client that creates a request cannot make DashClaw
 * mistake it for one of its own: created_by comes from the authenticated
 * principal, never from the request body. A strict channel relies on that when
 * it lets a test approval be answered, and also checks that it names no act.
 */
export const CHANNEL_TEST_PRINCIPAL = 'system:approval-channel-test';

export function isChannelTestAgent(agentId: string | null | undefined): boolean {
  return agentId === CHANNEL_TEST_AGENT_ID;
}
