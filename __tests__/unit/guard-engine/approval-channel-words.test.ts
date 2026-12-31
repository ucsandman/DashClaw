import { describe, expect, it } from 'vitest';
import { buildApprovalContent, buildBoundedContent } from '@/lib/approval-channels/message';
import { buildRemoteApprovalPreview } from '@/lib/remoteApprovals';
import { STOP_PHRASES } from '@/lib/plain-language';

const context = {
  act: { kind: 'tool', tool: { name: 'mcp__postgres__query', input_excerpt: '{"sql":"DROP TABLE users"}' } },
  evidence_flags: ['effect_stop', 'effect_db_destroy'],
  _reading: { from: 'act', harm: 'stop', stops: ['db_destroy'], sentence: 'Deletes the table "users".', confident: true, parsed: true, reversible: false },
};
const action = { action_id: 'act_1', status: 'pending_approval', agent_id: 'a', action_type: 'api', declared_goal: 'MCP: postgres/query', risk_score: 90 } as never;

describe('what a message in an approval channel says about a destructive act', () => {
  it('names the effect in fixed words, says it is final and offers no answer', () => {
    const preview = buildRemoteApprovalPreview(action, { context, decision: 'require_approval' }, true);
    const content = buildBoundedContent(preview, action);
    expect(preview.choices).toEqual([]);
    expect(content.reversibleLabel).toBe('irreversible');
    expect(content.plainLines).toContain(`${STOP_PHRASES.db_destroy} This cannot be undone.`);
    expect(JSON.stringify(content)).not.toMatch(/users|DROP/);
  });

  it('shows what the guard read, and the act, where an admin let the channel answer any request', () => {
    const content = buildApprovalContent(action, context);
    expect(content.summary).toMatch(/^Deletes the table "users": /);
    expect(content.reversibleLabel).toBe('irreversible');
    expect(content.goal).toContain('DROP TABLE users');
  });
});
