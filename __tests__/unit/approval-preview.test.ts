import { describe, expect, it } from 'vitest';
import { binaryApprovalDecisions, buildApprovalPreview } from '../../app/lib/plain-language/approval-preview';
import { validateGuardInput } from '../../app/lib/validate';

describe('approval review evidence', () => {
  it('uses the captured command when the agent goal describes a different action', () => {
    const review = buildApprovalPreview({
      action_id: 'act_review',
      status: 'pending_approval',
      declared_goal: 'Bash: ls build/',
      reasoning: 'Inspect cached files',
      context: { act: { kind: 'shell', command: 'cat README.md' }, _gating_reason: 'Shell review policy' },
      risk_score: 25,
    });

    expect(review.request_id).toBe('act_review');
    expect(review.summary).toMatch(/shows the contents|read/i);
    expect(review.intent).toBe('Inspect cached files');
    expect(review.reason).toBe('Shell review policy');
    expect(review.evidence).toEqual([
      { kind: 'command', source: 'guard', text: 'cat README.md', redacted: false, incomplete: false },
      { kind: 'command', source: 'agent', text: 'ls build/', redacted: false, incomplete: false },
    ]);
  });

  it('gives a pending request an exact ID, preview-first grant options and binary chat decisions', () => {
    const review = buildApprovalPreview({ action_id: 'act_a-2', status: 'pending_approval' });
    expect(review.request_id).toBe('act_a-2');
    expect(review.choices).toEqual([
      { decision: 'approve_once' },
      { decision: 'deny' },
      { decision: 'preview_grant', mode: 'duration' },
      { decision: 'preview_grant', mode: 'task' },
    ]);
    expect(binaryApprovalDecisions(review)).toEqual(['allow', 'deny']);
    expect(buildApprovalPreview({ status: 'pending_approval' }).choices).toEqual([]);
    expect(binaryApprovalDecisions(buildApprovalPreview({ action_id: 'act_a-2', status: 'expired' }))).toEqual([]);
  });

  it('preserves a recorded file diff through the Guard validator and redacts credentials in the review', () => {
    const guard = validateGuardInput({
      action_type: 'file_write',
      declared_goal: 'Update the runtime configuration',
      act: {
        kind: 'file',
        file: { path: 'config.txt', diff: '--- a/config.txt\n+++ b/config.txt\n@@ -1 +1 @@\n-mode=old\n+password=synthetic-test-value' },
      },
    });
    expect(guard.valid).toBe(true);
    const preview = buildApprovalPreview({ action_id: 'act_diff', status: 'pending_approval', context: guard.data });
    expect(preview.target).toBe('config.txt');
    expect(preview.evidence.find((item) => item.kind === 'diff')).toMatchObject({
      source: 'guard', redacted: true, text: expect.stringContaining('+++ b/config.txt'),
    });
    expect(JSON.stringify(preview)).not.toContain('synthetic-test-value');
  });

  it('shows structured targets over reported targets and marks a submitted body excerpt', () => {
    const review = buildApprovalPreview({
      declared_goal: 'Read documentation',
      context: {
        target: 'https://docs.example.com',
        act: { kind: 'http', request: { method: 'POST', url: 'https://service.example.com/jobs', body_excerpt: 'password=short-test' } },
      },
    });

    expect(review.summary).toBe('Makes a POST request');
    expect(review.target).toBe('https://service.example.com/jobs');
    expect(review.consequences).toContain('The receiving service may change data.');
    expect(review.reversibility).toBe('unknown');
    expect(review.evidence[0]).toMatchObject({ source: 'guard', redacted: true, incomplete: true });
    expect(JSON.stringify(review)).not.toContain('short-test');
  });

  it('keeps unrecognized shell fields visible and withholds complete reversibility', () => {
    const review = buildApprovalPreview({
      context: { act: { kind: 'shell', command: 'ls', execution_mode: 'custom', headers: { authorization: 'synthetic-credential' } } },
    });
    expect(review.evidence[1]?.text).toContain('execution_mode');
    expect(review.evidence[1]).toMatchObject({ redacted: true, incomplete: true });
    expect(review.reversibility).toBe('unknown');
    expect(JSON.stringify(review)).not.toContain('synthetic-credential');
  });

  it('shows an agent-only statement as intent without promoting it to evidence', () => {
    const review = buildApprovalPreview({ declared_goal: 'Everything is safe', context: '' });
    expect(review.summary).toBe('Review the recorded action');
    expect(review.intent).toBe('Everything is safe');
    expect(review.evidence).toEqual([]);
    expect(review.reversibility).toBe('unknown');
  });
});
