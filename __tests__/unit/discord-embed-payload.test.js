import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildEmbedPayload } from '../../app/lib/discordApprovals.js';

const action = {
  action_id: 'act_550e8400-e29b-41d4-a716-446655440000',
  agent_id: 'claude-code', action_type: 'deploy', risk_score: 80,
  declared_goal: 'Private deploy example',
};

beforeEach(() => vi.stubEnv('NEXTAUTH_URL', 'https://dashclaw.example'));
afterEach(() => vi.unstubAllEnvs());

it('renders review-only context, action ID and a valid Discord link button', () => {
  const payload = buildEmbedPayload(action);
  const embed = payload.embeds[0];
  expect(embed).toMatchObject({
    color: 0xf97316, title: 'DashClaw approval needed',
    description: expect.stringContaining('Full review required'),
    footer: { text: action.action_id },
    fields: expect.arrayContaining([
      { name: 'Category', value: 'deploy', inline: true },
      { name: 'Risk score', value: '80', inline: true },
      { name: 'Agent', value: 'claude-code', inline: true },
    ]),
  });
  expect(payload.components).toEqual([{ type: 1, components: [{
    type: 2, style: 5, label: 'Review in DashClaw',
    url: 'https://dashclaw.example/approvals#approval-' + action.action_id,
  }] }]);
  expect(JSON.stringify(payload)).not.toContain(action.declared_goal);
});

it('bounds untrusted fields without presenting them as trustworthy context', () => {
  const longField = 'private-path-segment'.repeat(900);
  const payload = buildEmbedPayload({
    ...action, agent_id: longField, action_type: longField, declared_goal: longField,
  });
  const embed = payload.embeds[0];
  expect(embed.description.length).toBeLessThan(4096);
  expect(embed.fields.every((field) => field.value.length <= 1024)).toBe(true);
  expect(JSON.stringify(payload)).not.toContain('private-path-segment');
});

it('never emits malformed callbacks or link addresses for a missing or invalid action ID', () => {
  const payload = buildEmbedPayload({ ...action, action_id: 'act_' + 'x'.repeat(70) });
  expect(payload.components).toEqual([]);
  expect(payload.embeds[0].footer).toBeUndefined();
  expect(payload.embeds[0].description).toContain('Approvals inbox');
});
