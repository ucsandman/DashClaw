import { describe, expect, it } from 'vitest';
import { sanitizeObservedEffect } from '@/lib/observed-effect.js';
import { validateGuardInput } from '@/lib/validate.js';

const effect = (extra = {}) => ({ v: 1, status: 'observed', exit_code: 0, timed_out: false, findings: [{ code: 'no_changes' }], ...extra });
const guardBody = (observed_effect) => ({ action_type: 'other', declared_goal: 'Bash: x', observed_effect });

describe('sanitizeObservedEffect', () => {
  it('keeps the documented shape and drops everything else', () => {
    const out = sanitizeObservedEffect(effect({
      verdict: 'harmless',
      surprise: 'x',
      method: 'overlay',
      network: 'cut',
      run_ms: 12.7,
      changed: { created: 1, modified: 2, deleted: 3, extra: 4 },
      findings: [{ code: 'files_created', count: 2, paths: ['a', 'b'], detail: { note: 'n', nested: { a: 1 } }, extra: true }],
    }));
    expect(out).toEqual({
      v: 1, status: 'observed', method: 'overlay', network: 'cut', exit_code: 0, timed_out: false, run_ms: 12,
      changed: { created: 1, modified: 2, deleted: 3 },
      findings: [{ code: 'files_created', count: 2, paths: ['a', 'b'], detail: { note: 'n' } }],
    });
  });

  it('never keeps the verdict the client claims', () => {
    expect(sanitizeObservedEffect(effect({ verdict: 'harmless' }))).not.toHaveProperty('verdict');
  });

  it('caps strings, paths, findings and counts', () => {
    const out = sanitizeObservedEffect(effect({
      status: 'unavailable',
      reason: 'r'.repeat(500),
      detail: 'd'.repeat(500),
      findings: Array.from({ length: 40 }, () => ({
        code: 'files_created', count: 1e300, paths: Array.from({ length: 9 }, () => 'p'.repeat(900)), detail: { note: 's'.repeat(900) },
      })),
    }));
    expect(out.reason).toHaveLength(60);
    expect(out.detail).toHaveLength(160);
    expect(out.findings).toHaveLength(24);
    expect(out.findings[0].paths).toHaveLength(5);
    expect(out.findings[0].paths[0]).toHaveLength(200);
    expect(out.findings[0].detail.note).toHaveLength(160);
    expect(Number.isSafeInteger(out.findings[0].count)).toBe(true);
  });

  it('strips control characters and invisible direction marks from names', () => {
    const out = sanitizeObservedEffect(effect({ findings: [{ code: 'files_created', paths: ['a\u0000b\nc\u001b[31m', 'safe\u202egnp.exe'] }] }));
    expect(out.findings[0].paths).toEqual(['ab c [31m', 'safegnp.exe']);
  });

  it('marks the effect partial when a finding had to be dropped', () => {
    expect(sanitizeObservedEffect(effect({ findings: [{ code: 'no_changes' }, { code: 7 }] })).status).toBe('partial');
    expect(sanitizeObservedEffect(effect({ findings: Array.from({ length: 25 }, () => ({ code: 'files_created' })) })).status).toBe('partial');
    expect(sanitizeObservedEffect(effect({ findings: 'none' })).status).toBe('partial');
    expect(sanitizeObservedEffect(effect({ timed_out: true })).status).toBe('partial');
  });

  it('is idempotent, because a stored context is sanitised again', () => {
    const once = sanitizeObservedEffect(effect({ findings: [{ code: 'files_created', count: 3, paths: ['é'.repeat(300)] }] }));
    expect(sanitizeObservedEffect(once)).toEqual(once);
  });

  it('gives prototype keys nowhere to land', () => {
    const raw = JSON.parse(`{"v":1,"status":"observed","__proto__":{"polluted":1},"constructor":{"prototype":{"polluted":1}},
      "findings":[{"code":"files_created","__proto__":{"count":9},"detail":{"__proto__":{"polluted":1},"constructor":"x","prototype":"y","ok":1}},
                  {"code":"__proto__"},{"code":"constructor"}]}`);
    const out = sanitizeObservedEffect(raw);
    expect({}.polluted).toBeUndefined();
    expect(out.polluted).toBeUndefined();
    expect(out.findings[0]).toEqual({ code: 'files_created', detail: { ok: 1 } });
    expect(Object.getPrototypeOf(out.findings[0].detail)).toBe(Object.prototype);
  });

  it.each([
    ['null', null], ['a string', 'observed'], ['a number', 4], ['an array', []], ['no status', { findings: [] }],
    ['a made up status', { status: 'fine' }], ['an inherited status', Object.create({ status: 'observed' })],
  ])('reads %s as no effect', (_name, raw) => {
    expect(sanitizeObservedEffect(raw)).toBeNull();
  });
});

describe('validateGuardInput with an observed_effect', () => {
  it.each([
    ['garbage', 'garbage'], ['null', null], ['a list', [1, 2]], ['a wrong status', { status: 9 }],
    ['a deep object', { status: 'observed', findings: [{ code: { a: 1 }, paths: 'x', detail: [] }] }],
  ])('never fails the call for %s', (_name, raw) => {
    const out = validateGuardInput(guardBody(raw));
    expect(out.errors).toEqual([]);
    expect(out.valid).toBe(true);
  });

  it('drops what it cannot read and keeps what it can', () => {
    expect(validateGuardInput(guardBody('garbage')).data).not.toHaveProperty('observed_effect');
    expect(validateGuardInput(guardBody(effect())).data.observed_effect.status).toBe('observed');
  });
});
