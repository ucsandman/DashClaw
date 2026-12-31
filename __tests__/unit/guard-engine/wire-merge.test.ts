/**
 * How the engine's reading joins the older classifier's grade
 * (mergeEngineReading in app/lib/guard/evidence.ts, rules 1 to 6 there).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Effect, EngineResult } from '@/lib/guard/engine/types';

const broken = vi.hoisted(() => ({ on: false }));
vi.mock('@/lib/guard/engine', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/guard/engine')>();
  return {
    ...real,
    analyzeAct: (act: unknown) => {
      if (broken.on) throw new Error('engine down');
      return real.analyzeAct(act);
    },
  };
});

import { classifyAct, classifyActLegacy, mergeEngineReading, readActWithEngine, type EvidenceClassification } from '@/lib/guard/evidence';
import { isContainableAct } from '@/lib/guard/containment';
import { ACT_CAPABILITIES, foldEvidenceIntoContext } from '@/lib/guard/evaluate.finalize';
import { NEVER_PRECEDENTED, precedentEligible } from '@/lib/policy-shapes';

afterEach(() => {
  broken.on = false;
});

const legacy = (over: Partial<EvidenceClassification> = {}): EvidenceClassification => ({
  derived_action_type: 'security',
  base_risk: 80,
  modifiers: [{ reason: 'because', delta: 20 }],
  reversible_hint: null,
  flags: ['destructive', 'protected_target'],
  ...over,
});
const effect = (kind: Effect['kind'], harm: Effect['harm']): Effect => ({ kind, harm, rule: 'test.rule', sure: true });
const engine = (over: Partial<EngineResult> = {}): EngineResult => ({
  parsed: true, understood: false, effects: [], harm: 'none', flags: [], sentence: 's', confident: true, reversible: null, ...over,
});
const understood = (over: Partial<EngineResult> = {}): EngineResult => engine({ understood: true, ...over });
const stop = engine({ harm: 'stop', effects: [effect('delete', 'stop')], flags: ['effect_stop', 'effect_delete'] });
const gray = engine({ harm: 'gray', effects: [effect('delete', 'gray')], flags: ['effect_gray'] });

describe('rule 1: type, risk and modifiers come from the classifier', () => {
  it.each([['stop', stop], ['gray', gray], ['nothing', engine()]])('unchanged when the engine found %s', (_n, e) => {
    const l = legacy();
    const m = mergeEngineReading(l, e);
    expect(m).toMatchObject({ derived_action_type: 'security', base_risk: 80, modifiers: l.modifiers });
  });

  it('holds on real commands: scores do not move', () => {
    for (const command of ['rm -rf ~', 'ls -la', 'cat .env', 'git push --force origin main', 'terraform destroy', 'npm test', 'rm -rf dist']) {
      const act = { kind: 'shell', command };
      const before = classifyActLegacy(act);
      const after = classifyAct(act);
      expect(after?.base_risk, command).toBe(before?.base_risk);
      expect(after?.modifiers, command).toEqual(before?.modifiers);
      expect(after?.derived_action_type, command).toBe(before?.derived_action_type);
    }
  });
});

describe('rule 2: the engine flags are appended', () => {
  it('after the classifier flags, once each', () => {
    expect(mergeEngineReading(legacy(), stop)?.flags).toEqual(['destructive', 'protected_target', 'effect_stop', 'effect_delete']);
    expect(mergeEngineReading(legacy({ flags: ['effect_delete'] }), stop)?.flags).toEqual(['effect_delete', 'effect_stop']);
  });

  it('a stop always carries effect_stop, and a flag of another shape is dropped', () => {
    const odd = engine({ harm: 'stop', effects: [effect('delete', 'stop')], flags: ['effect_delete', 'protected_target', 'EFFECT_X', 'effect_a b', 7 as unknown as string] });
    expect(mergeEngineReading(legacy({ flags: [] }), odd)?.flags).toEqual(['effect_stop', 'effect_delete']);
  });

  it('does not touch the classification it was given', () => {
    const l = legacy();
    mergeEngineReading(l, stop);
    expect(l).toEqual(legacy());
  });
});

describe('rule 3: protected_target goes only when the engine understood the act and found nothing', () => {
  it('dropped, and only that flag', () => {
    expect(mergeEngineReading(legacy(), understood())?.flags).toEqual(['destructive']);
    expect(mergeEngineReading(legacy(), engine())?.flags).toEqual(['destructive', 'protected_target']);
  });

  it('kept next to a gray effect', () => {
    expect(mergeEngineReading(legacy(), gray)?.flags).toEqual(['destructive', 'protected_target', 'effect_gray']);
  });

  it('a heredoc that merely contains mkfs is let go exactly when the engine says it understood it; a real one never', () => {
    const heredoc = { kind: 'shell', command: "cat > notes.md <<'EOF'\nnever run mkfs /dev/sda1 here\nEOF" };
    const vouched = readActWithEngine(heredoc)?.understood === true;
    expect(classifyAct(heredoc)?.flags.includes('protected_target')).toBe(!vouched);
    expect(classifyAct({ kind: 'shell', command: 'mkfs.ext4 /dev/sda1' })?.flags).toContain('effect_device_write');
  });
});

describe('rule 4: an engine that cannot answer never loosens anything', () => {
  it('unread: the classifier flags stand', () => {
    expect(mergeEngineReading(legacy(), engine({ parsed: false }))?.flags).toEqual(['destructive', 'protected_target']);
  });

  it('no reading: the classification is returned as it was', () => {
    const l = legacy();
    expect(mergeEngineReading(l, null)).toBe(l);
    expect(mergeEngineReading(null, null)).toBeNull();
  });

  it('an engine that throws leaves exactly the older grade, and the guard does not crash', () => {
    const act = { kind: 'shell', command: 'rm -rf ~' };
    broken.on = true;
    expect(readActWithEngine(act)).toBeNull();
    expect(classifyAct(act)).toEqual(classifyActLegacy(act));
    expect(classifyAct(act)?.flags).toContain('protected_target');
  });

  it('a malformed result is survived', () => {
    const bad = { parsed: true, harm: 'stop' } as unknown as EngineResult;
    expect(mergeEngineReading(legacy(), bad)?.flags).toContain('effect_stop');
    expect(mergeEngineReading(null, bad)?.flags).toEqual(['effect_stop']);
  });
});

describe('rule 5: a stop is never called reversible', () => {
  it.each([[true, null, null], [true, false, false], [null, false, false], [false, null, false], [true, true, null]] as const)(
    'classifier says %s, engine says %s: %s',
    (l, e, want) => {
      expect(mergeEngineReading(legacy({ reversible_hint: l }), { ...stop, reversible: e })?.reversible_hint).toBe(want);
    },
  );

  it('without a stop the classifier hint is kept', () => {
    expect(mergeEngineReading(legacy({ reversible_hint: true }), engine({ reversible: false }))?.reversible_hint).toBe(true);
  });
});

describe('rule 6: an act only the engine reads', () => {
  it('stop: security/80, naming the rule', () => {
    expect(mergeEngineReading(null, { ...stop, reversible: false })).toEqual({
      derived_action_type: 'security', base_risk: 80, modifiers: [{ reason: 'guard engine: delete (test.rule)', delta: 0 }],
      reversible_hint: false, flags: ['effect_stop', 'effect_delete'],
    });
  });

  it('gray: other/0; nothing: null', () => {
    expect(mergeEngineReading(null, gray)).toMatchObject({ derived_action_type: 'other', base_risk: 0, flags: ['effect_gray'] });
    expect(mergeEngineReading(null, engine())).toBeNull();
  });

  it('is what a tool act gets', () => {
    expect(classifyAct({ kind: 'tool', tool: { name: 'mcp__github__delete_repository', input_excerpt: '{"repo":"a"}' } })?.flags).toEqual(['effect_stop', 'effect_cloud_destroy']);
    expect(classifyAct({ kind: 'tool', tool: { name: 'mcp__github__get_issue', input_excerpt: '{"number":1}' } })).toBeNull();
  });
});

describe('what the fold puts on the context', () => {
  it('a write lands in write_paths, a read does not', () => {
    const write = { act: { kind: 'file', file: { path: '.env', content_excerpt: 'A=1' } } } as never as Parameters<typeof foldEvidenceIntoContext>[0];
    foldEvidenceIntoContext(write);
    expect(write.write_paths).toEqual(['.env']);
    const readCtx = { act: { kind: 'file', file: { path: '.env', op: 'read' } } } as never as Parameters<typeof foldEvidenceIntoContext>[0];
    foldEvidenceIntoContext(readCtx);
    expect(readCtx.write_paths).toBeUndefined();
    expect(readCtx.evidence_flags).toEqual(['secret_exposure', 'effect_gray']);
  });

  it('every file of a patch counts: write paths, the older flags and the engine', () => {
    const file = { path: 'src/a.ts', op: 'edit', content_excerpt: 'x', paths: ['src/a.ts', '.env', '.github/workflows/ci.yml'] };
    const patch = { act: { kind: 'file', file } } as never as Parameters<typeof foldEvidenceIntoContext>[0];
    foldEvidenceIntoContext(patch);
    expect(patch.write_paths).toEqual(['src/a.ts', '.env', '.github/workflows/ci.yml']);
    expect(classifyActLegacy({ kind: 'file', file })?.flags).toEqual(['sensitive_path', 'ci_config']);
    expect(classifyActLegacy({ kind: 'file', file: { ...file, paths: undefined } })?.flags).toEqual([]);
  });

  it('the server says which act shapes it reads', () => {
    expect(ACT_CAPABILITIES).toEqual(['tool', 'file_read', 'long_command']);
  });
});

describe('who else reads the flags', () => {
  const ctx = (command: string) => ({ act: { kind: 'shell', command } }) as never as Parameters<typeof isContainableAct>[0];

  it('a stop is not contained, a gray file change still is', () => {
    expect(isContainableAct(ctx('rm -rf ~')).eligible).toBe(false);
    // gray is the engine saying "defensible either way": exactly what a worktree is for
    expect(classifyAct({ kind: 'shell', command: 'git checkout -- .' })?.flags).toEqual(['effect_gray']);
    expect(isContainableAct(ctx('git checkout -- .')).eligible).toBe(true);
  });

  it('a database act may be contained on a branch unless it also does something else', () => {
    expect(isContainableAct(ctx('psql $DATABASE_URL -c "DROP TABLE users"')).eligible).toBe(true);
    expect(isContainableAct(ctx('psql $DATABASE_URL -c "DROP TABLE users" && rm -rf ~')).eligible).toBe(false);
  });

  it('no engine stop can be auto-approved by a learned precedent, and the one learnable shape still can', () => {
    const learnable = classifyAct({ kind: 'shell', command: 'rm -rf dist' });
    expect(precedentEligible(learnable?.derived_action_type ?? '', learnable?.flags ?? [])).toBe(true);
    expect(precedentEligible('cleanup', ['destructive', 'regenerable_artifact', 'effect_stop'])).toBe(false);
    for (const flag of ['effect_secret_send', 'effect_guard_tamper', 'effect_persist', 'effect_system', 'effect_spend']) {
      expect(NEVER_PRECEDENTED.has(flag), flag).toBe(true);
    }
  });
});
