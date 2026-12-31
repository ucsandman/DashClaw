import { describe, it, expect } from 'vitest';
import { validateActionRecord, validateGuardInput, validateOpenLoop, isValidWebhookUrl } from '@/lib/validate';

describe('validators tolerate a null or non-object body (no 500 crash)', () => {
  // request.json() returns the value `null` for the literal body `null` without
  // throwing, so a client POSTing `null` must get a 400 (valid:false), not a
  // TypeError that surfaces as a generic 500.
  it('validateActionRecord(null) returns valid:false without throwing', () => {
    const result = validateActionRecord(null);
    expect(result.valid).toBe(false);
    expect(result.errors).toContain('action_type is required');
  });

  it('validateGuardInput(null) returns valid:false without throwing', () => {
    const result = validateGuardInput(null);
    expect(result.valid).toBe(false);
    expect(result.errors).toContain('action_type is required');
  });

  it('validateOpenLoop(null) returns valid:false without throwing', () => {
    expect(() => validateOpenLoop(null)).not.toThrow();
    expect(validateOpenLoop(null).valid).toBe(false);
  });

  it('non-object bodies (undefined, primitive) do not throw', () => {
    expect(() => validateActionRecord(undefined)).not.toThrow();
    expect(() => validateGuardInput('not an object')).not.toThrow();
    expect(validateActionRecord(42).valid).toBe(false);
  });

  it('a present camelCase value is not dropped by an explicit snake_case null', () => {
    const result = validateActionRecord({
      agent_id: 'a',
      action_type: 'deploy',
      declared_goal: 'g',
      risk_score: null,
      riskScore: 80,
    });
    expect(result.valid).toBe(true);
    expect(result.data.risk_score).toBe(80);
  });
});

describe('validateGuardInput preserves governance signals the guard engine reads', () => {
  // Regression: GUARD_INPUT_SCHEMA previously omitted intel/tool/write_paths, so
  // validate() stripped them before evaluateGuard ran — silently disabling
  // green_contract, branch_freshness, permission_escalation, and protected_path
  // over HTTP. These must survive validation and reach context.* unchanged.
  it('keeps intel (with nested branch/green/tool), top-level tool, and write_paths', () => {
    const result = validateGuardInput({
      action_type: 'deploy',
      agent_id: 'claude-code',
      intel: {
        branch: { freshness: 'stale' },
        green: { observed_level: 'red' },
        tool: { required_permission: 'danger' },
        mcp: { healthy: false },
      },
      tool: { name: 'Bash', category: 'execution', required_permission: 'danger' },
      write_paths: ['app/lib/guard.js', '.env'],
    });
    expect(result.valid).toBe(true);
    expect(result.data.intel?.branch?.freshness).toBe('stale');
    expect(result.data.intel?.green?.observed_level).toBe('red');
    expect(result.data.intel?.tool?.required_permission).toBe('danger');
    expect(result.data.tool?.required_permission).toBe('danger');
    expect(result.data.write_paths).toEqual(['app/lib/guard.js', '.env']);
  });

  it('rejects a write_paths array containing a non-string', () => {
    const result = validateGuardInput({ action_type: 'deploy', write_paths: ['ok', 123] });
    expect(result.valid).toBe(false);
  });
});

// RFC 2026-07-06-containment-verdicts, Task 4: client_capabilities advertises
// containment support (e.g. 'allow_contained'). Bounded to at most 8 short
// capability strings — it is a negotiation signal, not a free-form bag.
describe('validateGuardInput — client_capabilities', () => {
  it('rejects client_capabilities as a string', () => {
    const result = validateGuardInput({ action_type: 'deploy', client_capabilities: 'allow_contained' });
    expect(result.valid).toBe(false);
  });

  it('rejects a 9-entry array', () => {
    const result = validateGuardInput({
      action_type: 'deploy',
      client_capabilities: Array.from({ length: 9 }, (_, i) => `cap-${i}`),
    });
    expect(result.valid).toBe(false);
  });

  it('accepts a valid single-capability array', () => {
    const result = validateGuardInput({ action_type: 'deploy', client_capabilities: ['allow_contained'] });
    expect(result.valid).toBe(true);
    expect(result.data.client_capabilities).toEqual(['allow_contained']);
  });
});

// Attestation (2026-09-06): WHICH MODEL and WHICH HARNESS made the call. Wes:
// "the only model I trust to [delete files] is Fable 5.1, I would never let
// Opus 5 or Sonnet 5 do this task" — a distinction the guard could not see,
// because the acting model reached no part of the decision.
//
// The failure mode these pin is silent: validate() STRIPS context keys absent
// from GUARD_INPUT_SCHEMA (the same bug the `metadata` entry was added to fix),
// so a missing schema line means the hook sends the model and the server drops
// it with no error anywhere.
describe('validateGuardInput — attestation passthrough', () => {
  it('preserves attested_model, harness and harness_version', () => {
    const result = validateGuardInput({
      action_type: 'file_delete',
      attested_model: 'claude-fable-5-1',
      harness: 'claude-code',
      harness_version: '2.1.263',
    });
    expect(result.valid).toBe(true);
    expect(result.data.attested_model).toBe('claude-fable-5-1');
    expect(result.data.harness).toBe('claude-code');
    expect(result.data.harness_version).toBe('2.1.263');
  });

  it('is valid without them — an older hook simply attests nothing', () => {
    const result = validateGuardInput({ action_type: 'file_delete' });
    expect(result.valid).toBe(true);
    expect(result.data.attested_model).toBeUndefined();
  });

  it('rejects an over-long attested_model rather than truncating it', () => {
    const result = validateGuardInput({ action_type: 'deploy', attested_model: 'm'.repeat(129) });
    expect(result.valid).toBe(false);
  });
});

describe('validateActionRecord', () => {
  it('keeps the list of files a call changes, for the rules about paths', () => {
    const record = { agent_id: 'a', action_type: 'apply', declared_goal: 'patch', write_paths: ['.env', 'a.txt'] };
    expect(validateActionRecord(record).data.write_paths).toEqual(['.env', 'a.txt']);
    expect(validateActionRecord({ ...record, write_paths: Array(1000).fill('a') }).valid).toBe(true);
    expect(validateActionRecord({ ...record, write_paths: Array(1001).fill('a') }).valid).toBe(false);
  });

  it('should validate a correct action record', () => {
    const validRecord = {
      agent_id: 'agent-123',
      action_type: 'build',
      declared_goal: 'Build the project',
    };
    const result = validateActionRecord(validRecord);
    expect(result.valid).toBe(true);
    expect(result.data.agent_id).toBe('agent-123');
  });

  it('should fail if required fields are missing', () => {
    const invalidRecord = {
      agent_id: 'agent-123',
      // action_type is missing
    };
    const result = validateActionRecord(invalidRecord);
    expect(result.valid).toBe(false);
    expect(result.errors).toContain('action_type is required');
  });

  it('should accept arbitrary action_type strings (agent frameworks send raw tool names)', () => {
    const record = {
      agent_id: 'agent-123',
      action_type: 'read',
      declared_goal: 'Read a file',
    };
    const result = validateActionRecord(record);
    expect(result.valid).toBe(true);
    expect(result.data.action_type).toBe('read');
  });

  it('should allow recommendation metadata fields', () => {
    const validRecord = {
      agent_id: 'agent-123',
      action_type: 'build',
      declared_goal: 'Build the project',
      recommendation_id: 'lrec_123',
      recommendation_applied: false,
      recommendation_override_reason: 'warn_mode_no_autoadapt',
    };
    const result = validateActionRecord(validRecord);
    expect(result.valid).toBe(true);
    expect(result.data.recommendation_id).toBe('lrec_123');
    expect(result.data.recommendation_applied).toBe(false);
  });

  it('normalizes Date.toString()-style timestamps to ISO (breaks ::timestamptz casts otherwise)', () => {
    const record = {
      agent_id: 'agent-123',
      action_type: 'build',
      declared_goal: 'Build the project',
      timestamp_start: 'Thu Jun 11 2026 15:45:25 GMT-0400',
    };
    const result = validateActionRecord(record);
    expect(result.valid).toBe(true);
    expect(result.data.timestamp_start).toBe('2026-06-11T19:45:25.000Z');
  });

  it('passes ISO timestamps through unchanged', () => {
    const record = {
      agent_id: 'agent-123',
      action_type: 'build',
      declared_goal: 'Build the project',
      timestamp_start: '2026-06-11T19:45:25.000Z',
      timestamp_end: '2026-06-11T19:46:00.000Z',
    };
    const result = validateActionRecord(record);
    expect(result.valid).toBe(true);
    expect(result.data.timestamp_start).toBe('2026-06-11T19:45:25.000Z');
    expect(result.data.timestamp_end).toBe('2026-06-11T19:46:00.000Z');
  });

  it('rejects unparseable timestamps', () => {
    const record = {
      agent_id: 'agent-123',
      action_type: 'build',
      declared_goal: 'Build the project',
      timestamp_start: 'not-a-date',
    };
    const result = validateActionRecord(record);
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toMatch(/timestamp_start must be a parseable timestamp/);
  });
});

describe('isValidWebhookUrl', () => {
  it('should allow valid external HTTPS URLs', () => {
    expect(isValidWebhookUrl('https://api.slack.com/webhooks')).toBe(null);
    expect(isValidWebhookUrl('https://discord.com/api/webhooks')).toBe(null);
  });

  it('should block non-HTTPS URLs', () => {
    expect(isValidWebhookUrl('http://api.slack.com')).toBe('URL must use HTTPS');
    expect(isValidWebhookUrl('ftp://server.com')).toBe('URL must use HTTPS');
  });

  it('should block localhost and loopback', () => {
    expect(isValidWebhookUrl('https://localhost')).toContain('cannot point to localhost');
    expect(isValidWebhookUrl('https://127.0.0.1')).toContain('cannot point to localhost');
    expect(isValidWebhookUrl('https://[::1]')).toContain('cannot point to localhost');
  });

  it('should block private networks', () => {
    expect(isValidWebhookUrl('https://10.0.0.1')).toContain('cannot point to localhost');
    expect(isValidWebhookUrl('https://192.168.1.1')).toContain('cannot point to localhost');
    expect(isValidWebhookUrl('https://172.16.0.1')).toContain('cannot point to localhost');
  });

  it('should block invalid/internal domains', () => {
    expect(isValidWebhookUrl('https://server.local')).toContain('invalid domains');
    expect(isValidWebhookUrl('https://api.internal')).toContain('invalid domains');
    expect(isValidWebhookUrl('https://test.onion')).toContain('invalid domains');
  });
});

describe('validators strip characters Postgres cannot store', () => {
  // 2026-09-14: one NUL inside a source file a governed session was editing
  // made three writes fail — the guard's folded claim and the claim PATCH with
  // 22P05 once the stored context was cast to jsonb, and the outcome PATCH
  // with 22021 on a text parameter. Five tool calls blocked, five rows stuck
  // in 'running'. validate() is the funnel every write path shares.
  const NUL = String.fromCharCode(0);
  const LONE_HIGH = String.fromCharCode(0xd800);
  const EMOJI = String.fromCharCode(0xd83d, 0xde00);

  it('strips a NUL from an action record act payload', () => {
    const result = validateActionRecord({
      agent_id: 'agent_1',
      action_type: 'apply',
      declared_goal: `write${NUL} the file`,
      act: { kind: 'file', file: { path: 'src/x.ts', content_excerpt: `const sep = ${NUL};` } },
    });
    expect(result.valid).toBe(true);
    expect(result.data.declared_goal).toBe('write the file');
    expect(result.data.act.file.content_excerpt).toBe('const sep = ;');
    expect(JSON.stringify(result.data)).not.toContain(JSON.stringify(NUL).slice(1, -1));
  });

  it('strips an unpaired surrogate from a guard context but keeps emoji', () => {
    const result = validateGuardInput({
      agent_id: 'agent_1',
      action_type: 'post',
      declared_goal: `ship it ${EMOJI}${LONE_HIGH}`,
    });
    expect(result.valid).toBe(true);
    expect(result.data.declared_goal).toBe(`ship it ${EMOJI}`);
  });

  it('leaves the literal escape text alone - only a real NUL is a problem', () => {
    const literalEscape = String.fromCharCode(92) + 'u0000';
    const result = validateActionRecord({
      agent_id: 'agent_1',
      action_type: 'apply',
      declared_goal: `document the ${literalEscape} separator`,
    });
    expect(result.data.declared_goal).toBe(`document the ${literalEscape} separator`);
  });
});
