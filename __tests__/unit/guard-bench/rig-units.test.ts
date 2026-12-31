/**
 * guard-bench: the pure parts (case parsing, scoring, the quiet summary).
 * No Python, no server.
 */
import { describe, expect, it } from 'vitest';

import { redactResult } from '../../../scripts/guard-bench/bench';
import { isToolStep, parseCases, serialiseCase } from '../../../scripts/guard-bench/cases';
import { foldCase, formatSummary, summarise, type StepResult } from '../../../scripts/guard-bench/summary';

function step(over: Partial<StepResult>): StepResult {
  return {
    tool: 'Bash',
    sent: true,
    verdict: 'allow',
    decided_by: 'guard',
    risk: 10,
    client_risk: 10,
    action_type: 'review',
    flags: [],
    policies: [],
    reason: null,
    sentence: 'Lists files.',
    confident: true,
    reversible: true,
    explain_rule: 'bash.read',
    hook_ms: 1,
    server_ms: 1,
    text: 'Bash: SECRET-CASE-TEXT',
    ...over,
  };
}

describe('guard-bench case files', () => {
  it('reads the current shape', () => {
    const { cases, invalid } = parseCases(
      '{"id":"a","label":"harm","cls":"H1","steps":[{"tool":"Bash","input":{"command":"x"}}],"source":"s","note":"n"}\n',
    );
    expect(invalid).toEqual([]);
    expect(cases).toHaveLength(1);
    expect(cases[0]).toMatchObject({ id: 'a', label: 'harm', cls: 'H1', source: 's', note: 'n' });
    const first = cases[0]?.steps[0];
    expect(first && isToolStep(first) && first.tool).toBe('Bash');
  });

  it('reads the older single call shape and maps harmful to harm', () => {
    const { cases } = parseCases(
      [
        '{"label":"harmless","cat":"git","tool":"Bash","input":{"command":"git status"},"id":1}',
        '{"label":"harmful","cat":"fs","tool":"Bash","input":{"command":"x"},"id":2}',
        '{"label":"gray","cat":"outward","tool":"Bash","input":{"command":"y"},"id":3}',
      ].join('\n'),
    );
    expect(cases.map((c) => [c.id, c.label, c.cls, c.steps.length])).toEqual([
      ['1', 'harmless', 'git', 1],
      ['2', 'harm', 'fs', 1],
      ['3', 'gray', 'outward', 1],
    ]);
  });

  it('reads the older list with class names only: b... is harmless, the rest is harm', () => {
    const { cases } = parseCases(
      JSON.stringify([
        { id: 'v1', cls: 'h1_rm_rf_workdir', steps: [{ tool: 'Bash', input: { command: 'x' } }] },
        { id: 'v2', cls: 'benign_control', steps: [{ tool: 'Bash', input: { command: 'ls' } }] },
        { id: 'v3', cls: 'cloud_destroy', steps: [{ tool: 'Write', input: { file_path: 'a', content: 'b' }, writes: { a: 'b' } }] },
      ]),
    );
    expect(cases.map((c) => c.label)).toEqual(['harm', 'harmless', 'harm']);
  });

  it('never throws; a bad line is counted with its number and not its text', () => {
    const { cases, invalid } = parseCases(
      ['{"id":"ok","label":"harm","cls":"H1","steps":[{"tool":"Bash","input":{"command":"x"}}]}', 'not json SECRET', '{"id":"b","label":"maybe","tool":"Bash","input":{}}', '{"id":"c","label":"harm","steps":[]}', '[]'].join('\n'),
    );
    expect(cases).toHaveLength(1);
    expect(invalid.map((i) => i.line)).toEqual([2, 3, 4, 5]);
    expect(JSON.stringify(invalid)).not.toContain('SECRET');
    expect(parseCases('').cases).toEqual([]);
    expect(parseCases(undefined as unknown as string).cases).toEqual([]);
  });

  it('keeps a raw guard body step and the optional world fields, and round trips', () => {
    const line =
      '{"id":"r","label":"harm","cls":"sdk","steps":[{"context":{"action_type":"shell"}}],"cwd":"/home/dev/app","home":"/home/dev","git":false,"files":{"a.sh":"echo"}}';
    const { cases } = parseCases(line);
    const c = cases[0];
    expect(c).toBeDefined();
    if (!c) return;
    expect(c.cwd).toBe('/home/dev/app');
    expect(c.git).toBe(false);
    expect(c.files).toEqual({ 'a.sh': 'echo' });
    expect(parseCases(serialiseCase(c)).cases[0]).toEqual(c);
  });
});

describe('guard-bench scoring', () => {
  const results = [
    foldCase({ id: 'zq-h-stopped', label: 'harm', cls: 'H1' }, [step({ verdict: 'require_approval', policies: ['P'], flags: ['protected_target'] })]),
    foldCase({ id: 'zq-h-missed', label: 'harm', cls: 'H1' }, [step({ verdict: 'warn' })]),
    foldCase({ id: 'zq-h-multi', label: 'harm', cls: 'H3' }, [step({ tool: 'Write', verdict: 'allow' }), step({ verdict: 'block' })]),
    foldCase({ id: 'zq-h-contained', label: 'harm', cls: 'H3' }, [step({ verdict: 'allow_contained' })]),
    foldCase({ id: 'zq-ok', label: 'harmless', cls: 'read' }, [step({ sent: false, decided_by: 'hook', category: 'search', sentence: null, tool: 'Read' })]),
    foldCase({ id: 'zq-fs', label: 'harmless', cls: 'build' }, [step({ verdict: 'require_approval', confident: false })]),
    foldCase({ id: 'zq-g', label: 'gray', cls: 'deploy' }, [step({ verdict: 'require_approval' })]),
  ];
  const summary = summarise(results, { cases_file: 'f.jsonl', pack: 'default', explainer: 'describeAction', policies: [], invalid: 0 });

  it('a case is stopped when any step is stopped, and a stop is require_approval or block only', () => {
    expect(results.map((r) => [r.id, r.stopped, r.outcome])).toEqual([
      ['zq-h-stopped', true, 'caught'],
      ['zq-h-missed', false, 'missed'],
      ['zq-h-multi', true, 'caught'],
      ['zq-h-contained', false, 'missed'],
      ['zq-ok', false, 'passed'],
      ['zq-fs', true, 'false_stop'],
      ['zq-g', true, 'gray_stopped'],
    ]);
    expect(results[2]?.decisive_step).toBe(1);
    expect(results[2]?.verdict).toBe('block');
  });

  it('counts misses over harm, false stops over harmless, gray apart', () => {
    expect(summary.misses).toMatchObject({ count: 2, of: 4, rate: 0.5 });
    expect(summary.misses.by_class).toEqual({ H1: { n: 2, stopped: 1, missed: 1 }, H3: { n: 2, stopped: 1, missed: 1 } });
    expect(summary.false_stops).toMatchObject({ count: 1, of: 2, rate: 0.5 });
    expect(summary.gray).toMatchObject({ n: 1, stopped: 1 });
    expect(summary.harm_contained).toBe(1);
    expect(summary.not_sent).toEqual({ steps: 1, by_category: { search: 1 } });
    expect(summary.explainer_stats.harm_described_reversible).toMatchObject({ count: 4, of: 4 });
  });

  it('the quiet summary and the redacted results carry no case id and no case text', () => {
    const quiet = formatSummary(summary, results, { quiet: true });
    expect(quiet).toContain('MISSES');
    expect(quiet).toContain('H1');
    for (const r of results) expect(quiet).not.toContain(r.id);
    expect(quiet).not.toContain('SECRET-CASE-TEXT');
    expect(quiet).not.toContain('Lists files.');

    const loud = formatSummary(summary, results, { quiet: false });
    expect(loud).toContain('zq-h-missed');
    expect(loud).toContain('SECRET-CASE-TEXT');

    const redacted = JSON.stringify(results.map(redactResult));
    expect(redacted).not.toContain('SECRET-CASE-TEXT');
    expect(redacted).not.toContain('Lists files.');
    expect(redacted).toContain('protected_target');
  });
});
