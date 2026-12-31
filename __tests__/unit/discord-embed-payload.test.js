import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApprovalContent } from '../../app/lib/approval-channels/message';
import { buildEmbedPayload } from '../../app/lib/discordApprovals.js';

const action = {
  action_id: 'act_550e8400-e29b-41d4-a716-446655440000',
  agent_id: 'claude-code', action_type: 'deploy', risk_score: 80, reversible: false,
  declared_goal: 'Private deploy example',
};
const reviewButton = {
  type: 2, style: 5, label: 'Review in DashClaw',
  url: 'https://dashclaw.example/approvals#approval-' + action.action_id,
};

beforeEach(() => vi.stubEnv('NEXTAUTH_URL', 'https://dashclaw.example'));
afterEach(() => vi.unstubAllEnvs());

describe('the bounded message', () => {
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
    expect(payload.components).toEqual([{ type: 1, components: [reviewButton] }]);
    expect(payload.allowed_mentions).toEqual({ parse: [] });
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

  it('labels a reminder', () => {
    expect(buildEmbedPayload(action, undefined, { reminder: true }).embeds[0].title).toBe('DashClaw approval reminder');
  });
});

describe('the full message, for a channel an admin lets answer any request', () => {
  const full = (over = {}, { answerable = true, ...options } = {}) => {
    const row = { ...action, ...over };
    return buildEmbedPayload(row, undefined, { ...options, full: { content: buildApprovalContent(row), answerable } });
  };

  it('has exactly the fields Agent, Action, Risk score and Request', () => {
    const embed = full().embeds[0];
    expect(embed.fields).toEqual([
      { name: 'Agent', value: 'claude-code', inline: true },
      { name: 'Action', value: 'deploy', inline: true },
      { name: 'Risk score', value: '80, irreversible', inline: true },
      { name: 'Request', value: 'Private deploy example', inline: false },
    ]);
    // Brand orange, the one hex allowed in code.
    expect(embed.color).toBe(0xf97316);
    expect(embed.footer).toEqual({ text: action.action_id });
    expect(full({}, { reminder: true }).embeds[0].title).toBe('DashClaw approval reminder');
  });

  it('shows the full goal up to the 1024 character field limit, then cuts with an honest marker (v5.11.2)', () => {
    // The operator judges the approval by this string. The old 200 character
    // cut made real commands unjudgeable (field report 2026-08-07).
    const fits = 'x'.repeat(1024);
    expect(full({ declared_goal: fits }).embeds[0].fields[3].value).toBe(fits);

    const { value } = full({ declared_goal: 'y'.repeat(2000) }).embeds[0].fields[3];
    expect(value.length).toBeLessThanOrEqual(1024);
    const kept = value.match(/^y+/)[0].length;
    expect(kept).toBeGreaterThan(950);
    expect(value).toContain(`(+${2000 - kept} more chars, open the approval for the rest)`);
  });

  it('keeps every field within the limit for the longest agent and action type', () => {
    const { fields } = full({ agent_id: 'a'.repeat(3000), action_type: 't'.repeat(3000) }).embeds[0];
    expect(fields.every((field) => field.value.length <= 1024)).toBe(true);
  });

  it('has Approve and Deny next to the review link, on a request that only the dashboard could answer before', () => {
    expect(full().components).toEqual([{ type: 1, components: [
      { type: 2, style: 3, label: 'Approve', custom_id: 'ap:' + action.action_id },
      { type: 2, style: 4, label: 'Deny', custom_id: 'dn:' + action.action_id },
      reviewButton,
    ] }]);
  });

  it('has only the review link when this person may not answer', () => {
    const payload = full({}, { answerable: false });
    expect(payload.components).toEqual([{ type: 1, components: [reviewButton] }]);
    expect(payload.embeds[0].description).toContain('Full review required in DashClaw.');
    expect(payload.embeds[0].fields[3].value).toBe(action.declared_goal);
  });

  it('keeps the whole action id in the buttons, within the 100 characters Discord allows', () => {
    const longId = 'act_' + 'a'.repeat(57);
    const [approve, deny] = full({ action_id: longId }).components[0].components;
    expect([approve.custom_id, deny.custom_id]).toEqual([`ap:${longId}`, `dn:${longId}`]);
    expect(approve.custom_id.length).toBeLessThanOrEqual(100);
  });

  it.each([`act_${'b'.repeat(124)}`, 'my-own-id', 'act_with space'])('sends no dead buttons for the caller chosen id %j', (action_id) => {
    const payload = full({ action_id });
    expect(payload.components).toEqual([]);
    expect(payload.embeds[0].description).toContain('Open the Approvals inbox');
  });

  it('puts the plain-language sentence and its warnings above the exact command', () => {
    const embed = full({ declared_goal: 'Bash: rm -rf /tmp/build' }).embeds[0];
    // Sentence AND warnings: a card that showed the consequence but dropped
    // the warning withheld the line the operator needed (F2, 2026-08-11).
    expect(embed.description).toBe([
      'Removes "/tmp/build" in a temporary folder and everything in it (rm).',
      'Deleted files do not go to the Recycle Bin.',
      'This is the agent\'s own description. No command was recorded.',
    ].join('\n'));
    // Exact command is never hidden or replaced.
    expect(embed.fields[3]).toMatchObject({ name: 'Request', value: 'Bash: rm -rf /tmp/build' });
  });

  it('claims no meaning when the translator has no confident read', () => {
    expect(full({ declared_goal: 'Bash: some-tool --mystery-flag' }).embeds[0].description)
      .toBe('This is the agent\'s own description. No command was recorded.');
  });

  it('keeps the description intact even when the Request field is cut for length (field report 2026-08-07)', () => {
    const embed = full({ declared_goal: `Bash: rm -rf /tmp/${'a'.repeat(4000)}` }).embeds[0];
    // The third line is the point of F2: this goal is past the hook's 2000 character
    // record cap, and the channel now says so instead of the operator finding
    // out only if they open the card.
    expect(embed.description).toBe([
      `Removes "/tmp/${'a'.repeat(54)}…" in a temporary folder and everything in it (rm).`,
      'Deleted files do not go to the Recycle Bin.',
      'This command was too long to record in full, so I can only read the start of it.',
      'This is the agent\'s own description. No command was recorded.',
    ].join('\n'));
    expect(embed.fields[3].value).toContain('more chars');
  });
});
