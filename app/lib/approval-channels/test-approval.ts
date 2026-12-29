/**
 * The "Send test approval" button on the Integrations page creates a real
 * pending approval under this agent id, so every channel is exercised by the
 * real delivery path. It is a drill, not a judgement about an agent's work,
 * so nothing may learn from how it is answered.
 */
export const CHANNEL_TEST_AGENT_ID = 'dashclaw-channel-test';

export function isChannelTestAgent(agentId: string | null | undefined): boolean {
  return agentId === CHANNEL_TEST_AGENT_ID;
}
