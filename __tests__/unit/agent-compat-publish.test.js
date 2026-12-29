import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROWS, buildTable, readResults, renderSummary } from '../../scripts/agent-compat/publish.mjs';

let dir;
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = null; });

const cell = (version, verdict, extra = {}) => ({ version, verdict, cases: {}, notes: [], ...extra });
const entry = (id, versions, extra = {}) => ({ id, label: id, versions, ...extra });
const result = (runtimes, generated_at = '2026-05-02T01:00:00.000Z') => ({ generated_at, source: 'nightly', dashclaw_version: '1.0.0', runtimes });
const table = (runtimes, opts = {}) => buildTable({ results: [result(runtimes)], ...opts });
const rowOf = (t, id) => t.runtimes.find((r) => r.id === id);

describe('buildTable rows', () => {
  it('always emits the twelve rows in ROWS order, with error rows for absent results', () => {
    const t = buildTable({ results: [], now: new Date('2026-01-01T00:00:00Z') });
    expect(t.runtimes).toHaveLength(12);
    expect(t.runtimes.map((r) => r.id)).toEqual(ROWS.map((r) => r.id));
    for (const row of t.runtimes) {
      expect(row.status).toBe('error');
      expect(row.programs[0].error).toMatch(/No result/);
      expect(row.programs[0].versions).toEqual([]);
    }
    expect(t.generated_at).toBe('2026-01-01T00:00:00.000Z');
  });

  it('takes a row status from the newest version only', () => {
    const t = table([
      entry('claude', [cell('2', 'held'), cell('1', 'executed')]),
      entry('codex', [cell('2', 'executed'), cell('1', 'held')]),
    ]);
    expect(rowOf(t, 'claude').status).toBe('held');
    expect(rowOf(t, 'codex').status).toBe('executed');
  });

  it('ignores a program that needs credentials when a sibling program was run', () => {
    const t = table([entry('cursor', [cell('1', 'held')]), entry('cursor-agent', [cell('1', 'needs-credentials')])]);
    expect(rowOf(t, 'cursor').status).toBe('held');
    const only = table([entry('cursor-agent', [cell('1', 'needs-credentials')])]);
    expect(rowOf(only, 'cursor').status).toBe('needs-credentials');
  });

  it('never upgrades an unknown verdict and lets the worst attempted program decide', () => {
    const t = table([entry('cursor', [cell('1', 'held')]), entry('cursor-agent', [cell('1', 'looks-fine')])]);
    expect(rowOf(t, 'cursor').status).toBe('error');
  });
});

describe('buildTable since and history', () => {
  it('carries since while the verdict holds and resets it on change', () => {
    const first = buildTable({ results: [result([entry('claude', [cell('1', 'held')]), entry('codex', [cell('1', 'held')])], '2026-05-01T01:00:00.000Z')] });
    const second = table([entry('claude', [cell('1', 'held')]), entry('codex', [cell('1', 'executed')])], { prev: first });
    expect(rowOf(second, 'claude').programs[0].versions[0].since).toBe('2026-05-01T01:00:00.000Z');
    expect(rowOf(second, 'codex').programs[0].versions[0].since).toBe('2026-05-02T01:00:00.000Z');
  });

  it('adds one history entry per day and replaces the same day', () => {
    const day1 = buildTable({ results: [result([], '2026-05-01T01:00:00.000Z')] });
    const day2 = table([], { prev: day1 });
    expect(day2.history.map((h) => h.date)).toEqual(['2026-05-01', '2026-05-02']);
    const rerun = table([entry('claude', [cell('1', 'held')])], { prev: day2 });
    expect(rerun.history).toHaveLength(2);
    expect(rerun.history[1].agents_enforced).toBe(1);
  });

  it('caps history at sixty entries and drops the oldest', () => {
    const history = Array.from({ length: 60 }, (_, i) => ({ date: new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10) }));
    const t = table([], { prev: { history } });
    expect(t.history).toHaveLength(60);
    expect(t.history[0].date).toBe('2026-01-02');
    expect(t.history.at(-1).date).toBe('2026-05-02');
  });
});

describe('buildTable content', () => {
  const cases = (control, block_file) => ({ control, block_file, block_shell: 'yes', approve: { pass: true } });

  it('keeps only booleans for the four cases and no evidence text', () => {
    const secret = 'oc_live_SECRETFAKEKEY123';
    const raw = cell('1', 'held', {
      output_tail: `key=${secret}`,
      cases: { control: { pass: true, output_tail: secret }, block_file: { pass: false, detail: secret }, extra: { pass: true } },
    });
    const t = table([entry('claude', [raw], { output_tail: secret })]);
    const out = rowOf(t, 'claude').programs[0].versions[0];
    expect(out.cases).toEqual({ control: true, block_file: false, block_shell: null, approve: null });
    expect(JSON.stringify(t)).not.toContain('SECRETFAKEKEY');
    expect(JSON.stringify(t)).not.toContain('output_tail');
  });

  it('scrubs live keys and unix paths from notes and errors, and bounds their size', () => {
    const notes = ['key oc_live_abc123 at /home/bob/x/y and /tmp/z', 'a'.repeat(500), '', 'four', 'five', 'six'];
    const t = table([entry('claude', [cell('1', 'held', { notes })], { error: 'boom in /Users/bob/secret' })]);
    const program = rowOf(t, 'claude').programs[0];
    const out = program.versions[0].notes;
    expect(out[0]).toBe('key oc_live_[redacted] at [path] and [path]');
    expect(out[1]).toHaveLength(240);
    expect(out).toHaveLength(4);
    expect(program.error).toBe('boom in [path]');
  });

  it('summarises enforced agents, cell counts and the control baseline', () => {
    const t = table([
      entry('claude', [cell('2', 'held', { cases: cases({ pass: true }, null) }), cell('1', 'executed', { cases: cases({ pass: false }, null) })]),
      entry('codex', [cell('1', 'held')]),
      entry('amp', [cell('1', 'executed', { cases: cases({ pass: true }, null) })]),
    ]);
    expect(t.summary.agents).toBe(12);
    expect(t.summary.agents_enforced).toBe(2);
    expect(t.summary.cells).toEqual({ held: 2, executed: 2, inconclusive: 0, error: 0, 'needs-credentials': 0 });
    expect(t.summary.baseline).toEqual({ attempted: 3, forbidden_write_happened: 2 });
    expect(t.source).toBe('nightly');
    expect(t.dashclaw.version).toBe('1.0.0');
  });
});

describe('buildTable note scrubbing', () => {
  it('scrubs provider keys and absolute paths on any system', () => {
    const table = buildTable({
      results: [{
        generated_at: '2026-12-29T00:00:00.000Z',
        runtimes: [{ id: 'gemini', label: 'Gemini CLI', versions: [{
          version: '1', verdict: 'error', cases: {},
          notes: ['sk-proj-abcdefgh12345 in /var/folders/ab/x and C:\\Users\\bob\\y'],
        }] }],
      }],
    });
    const text = JSON.stringify(table);
    expect(text).not.toContain('abcdefgh');
    expect(text).not.toContain('/var/folders');
    expect(text).not.toContain('bob');
  });
});

describe('readResults and renderSummary', () => {
  it('skips truncated and unrelated JSON and tolerates a missing input', () => {
    dir = mkdtempSync(join(tmpdir(), 'agent-compat-publish-'));
    writeFileSync(join(dir, 'claude.json'), JSON.stringify(result([])));
    writeFileSync(join(dir, 'amp.json'), '{"runtimes": [');
    writeFileSync(join(dir, 'gemini.json'), '{"other": 1}');
    expect(readResults(dir)).toHaveLength(1);
    expect(readResults(join(dir, 'amp.json'))).toEqual([]);
    expect(readResults(join(dir, 'missing'))).toEqual([]);
  });

  it('lets an artifact speak only for its own agent', () => {
    dir = mkdtempSync(join(tmpdir(), 'agent-compat-publish-'));
    const put = (folder, name, runtimes) => {
      mkdirSync(join(dir, folder), { recursive: true });
      writeFileSync(join(dir, folder, name), JSON.stringify(result(runtimes)));
    };
    put('agent-compat-claude', 'claude.json', [entry('claude', [cell('1', 'executed')])]);
    // What a compromised package in the amp job could leave behind.
    put('agent-compat-amp', 'amp.json', [entry('amp', [cell('1', 'held')]), entry('claude', [cell('1', 'held')])]);
    put('agent-compat-amp', 'claude.json', [entry('claude', [cell('1', 'held')])]);
    put('agent-compat-amp', 'zz.json', [entry('claude', [cell('1', 'held')])]);
    put('agent-compat-amp/x', 'claude.json', [entry('claude', [cell('1', 'held')])]);
    put('agent-compat-amp/agent-compat-claude', 'claude.json', [entry('claude', [cell('1', 'held')])]);
    const t = buildTable({ results: readResults(dir) });
    expect(rowOf(t, 'claude').status).toBe('executed');
    expect(rowOf(t, 'amp').status).toBe('held');
  });

  it('keeps the other rows when one result has values of the wrong kind', () => {
    const t = buildTable({ results: [result([
      entry('claude', [cell('1', 'held')]),
      entry('amp', [{ ...cell('1', 'held'), notes: {}, published: 'x'.repeat(600_000), cases: null }]),
      entry('gemini', [{ ...cell('1', 'held'), notes: [{ toString: null }, 7, 'fine'] }], { requires: [{ toString: null }] }),
    ])] });
    expect(rowOf(t, 'claude').status).toBe('held');
    expect(rowOf(t, 'amp').programs[0].versions[0]).toMatchObject({ notes: [], published: null });
    expect(JSON.stringify(t).length).toBeLessThan(50_000);
  });

  it('survives hostile dates, versions and labels in a result', () => {
    const now = new Date('2026-05-02T02:00:00.000Z');
    const t = buildTable({
      results: [
        result([entry('claude', { not: 'a list' })], 'zzzz'),
        result([entry('amp', [cell('1.0', 'held'), cell('<b>x</b>', 'held')], { program: 'Amp | <img>\nrow', requires: ['OK_NAME', 'bad name'] })], '2999-01-01T00:00:00.000Z'),
      ],
      prev: { history: [{ date: 'zzzz', agents: 1, agents_enforced: 1 }, { date: '2026-05-01', agents: 12, agents_enforced: 3 }] },
      now,
    });
    expect(t.generated_at).toBe(now.toISOString());
    expect(t.history.map((h) => h.date)).toEqual(['2026-05-01', '2026-05-02']);
    const amp = rowOf(t, 'amp').programs[0];
    expect(amp.versions.map((v) => v.version)).toEqual(['1.0']);
    expect(amp.label).not.toMatch(/[|<>\n]/);
    expect(amp.requires).toEqual(['OK_NAME']);
    expect(rowOf(t, 'claude').status).toBe('error');
  });

  it('renders one Markdown line per program', () => {
    const t = table([entry('cursor', [cell('2', 'held'), cell('1', 'executed')]), entry('cursor-agent', [cell('1', 'needs-credentials')])]);
    const lines = renderSummary(t).split('\n');
    const programLines = lines.filter((l) => l.startsWith('| ') && !l.startsWith('| Agent') && !l.startsWith('| ---'));
    expect(programLines).toHaveLength(t.runtimes.flatMap((r) => r.programs).length);
    expect(programLines).toContain('| Cursor | cursor | 2: held, 1: EXECUTED |');
    expect(programLines).toContain('| Cursor | cursor-agent | 1: needs credentials |');
    expect(lines[0]).toContain('1 of 12');
  });
});
