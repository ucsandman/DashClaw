/**
 * app/lib/repositories/hosted-workspace.repository.ts — v4.6 funnel truth:
 * live-facts SQL shape, snapshot-before-delete (fail-closed), cap-0 skip,
 * pure funnel math (truthful zeros, week-1 eligibility, cohorts, median).
 * Spec: docs/superpowers/specs/2026-07-05-funnel-truth-design.md
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  queryLiveTrialFacts,
  snapshotTrialFunnelFacts,
  deleteHostedWorkspace,
  findExpiredWorkspaces,
  computeFunnelAggregates,
  getTrialFunnel,
  splitDrillMints,
  SOURCE_ROLLUP_CAP,
  WEEKLY_SOURCE_ROLLUP_CAP,
  DRILL_SOURCE_LABEL,
  DRILL_CLAIMED_SOURCE_LABEL,
  PINNED_SOURCE_LABELS,
  type TrialFunnelFacts,
} from '../../app/lib/repositories/hosted-workspace.repository';
import type { SqlTag } from '../../app/lib/types/db';

type Call = { text: string; values: unknown[] };

function makeSqlMock(responses: unknown[][], opts: { failOn?: (text: string) => boolean } = {}) {
  const queue = [...responses];
  const calls: Call[] = [];
  const fn = vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join(' ');
    calls.push({ text, values });
    if (opts.failOn?.(text)) return Promise.reject(new Error('injected failure'));
    return Promise.resolve(queue.shift() ?? []);
  }) as unknown as SqlTag & { calls: Call[]; query: ReturnType<typeof vi.fn> };
  (fn as unknown as { calls: Call[] }).calls = calls;
  (fn as unknown as { query: unknown }).query = vi.fn(async () => []);
  return fn;
}

beforeEach(() => vi.clearAllMocks());

const factsRow = {
  org_id: 'org_abc',
  minted_at_ms: 1_000,
  key_used: true,
  first_action_at_ms: 5_000,
  last_action_at_ms: 700_000_000, // ≥ 7 days after mint
  action_count: 42,
  // v5.3 sharpened facts
  first_key_used_at_ms: 4_000,
  first_seen_at_ms: 1_500,
  last_seen_at_ms: 600_000_000,
  first_action_agent_id: 'my-agent',
};

// ─────────────────────────────────────────────────────────────── facts ─────

describe('queryLiveTrialFacts', () => {
  it('filters to real mints and excludes synthetic traffic in SQL', async () => {
    const sql = makeSqlMock([[factsRow]]);
    const facts = await queryLiveTrialFacts(sql, null);
    const { text } = sql.calls[0]!;
    expect(text).toContain('hosted_mode = TRUE');
    expect(text).toContain('trial_action_cap > 0');
    expect(text).toContain('NOT LIKE ALL');
    expect(text).toContain('::timestamptz');
    expect(text).toContain('last_used_at IS NOT NULL');
    expect(text).toContain('first_used_at IS NOT NULL'); // v5.3: first key use timing
    expect(text).toContain('trial_first_seen_at');       // v5.3: visit stamps
    expect(facts).toEqual([{
      orgId: 'org_abc', mintedAtMs: 1000, keyUsed: true,
      firstActionAtMs: 5000, lastActionAtMs: 700_000_000,
      actionCount: 42, frozenRetainedWeek1: null, archived: false,
      firstKeyUsedAtMs: 4000, firstSeenAtMs: 1500, lastSeenAtMs: 600_000_000,
      mintSource: null, // factsRow carries no mint_source → unknown, never guessed (v6.4)
      firstActionVia: 'agent',
      graduatedAtMs: null, // factsRow carries no exported_at → not graduated (v7.2)
    }]);
  });

  it('coerces pg string numerics and null activity', async () => {
    const sql = makeSqlMock([[{
      org_id: 'org_x', minted_at_ms: '1000', key_used: false,
      first_action_at_ms: null, last_action_at_ms: null, action_count: '0',
    }]]);
    const [f] = await queryLiveTrialFacts(sql, 'org_x');
    expect(f).toMatchObject({
      mintedAtMs: 1000, keyUsed: false, firstActionAtMs: null, actionCount: 0,
      firstKeyUsedAtMs: null, firstSeenAtMs: null, lastSeenAtMs: null,
      firstActionVia: null, // no action → no door, never guessed
    });
  });

  it('recognizes the browser door by the pinned agent id (v5.3)', async () => {
    const sql = makeSqlMock([[{ ...factsRow, first_action_agent_id: 'browser-first-action' }]]);
    const [f] = await queryLiveTrialFacts(sql, null);
    expect(f!.firstActionVia).toBe('browser');
  });
});

// ──────────────────────────────────────────────────────────── snapshot ─────

describe('snapshotTrialFunnelFacts', () => {
  it('inserts a frozen row with retained_week1 computed from last activity', async () => {
    // Call order: facts query, raw-source select (v6.4), snapshot INSERT.
    const sql = makeSqlMock([[factsRow], [{ raw: { utm_source: 'reddit' } }], []]);
    const r = await snapshotTrialFunnelFacts(sql, 'org_abc');
    expect(r.snapshotted).toBe(true);
    const insert = sql.calls[2]!;
    expect(insert.text).toContain('INSERT INTO hosted_trial_snapshots');
    expect(insert.text).toContain('ON CONFLICT (org_id) DO NOTHING');
    // values: orgId, mintedAtMs, keyUsed, firstIso, lastIso, count, retained,
    //         firstKeyUsedIso, firstSeenIso, lastSeenIso, firstActionVia (v5.3)
    expect(insert.values[0]).toBe('org_abc');
    expect(insert.values[6]).toBe(true); // 700_000_000ms - 1000ms ≥ 7 days
    expect(insert.values[7]).toBe(new Date(4_000).toISOString());
    expect(insert.values[8]).toBe(new Date(1_500).toISOString());
    expect(insert.values[9]).toBe(new Date(600_000_000).toISOString());
    expect(insert.values[10]).toBe('agent');
    // v6.4: mint_source (null here — factsRow predates capture) + frozen raw.
    expect(insert.values[11]).toBeNull();
    expect(insert.values[12]).toBe(JSON.stringify({ utm_source: 'reddit' }));
  });

  it('skips cap-0 placeholders (no facts row → no insert)', async () => {
    const sql = makeSqlMock([[]]);
    const r = await snapshotTrialFunnelFacts(sql, 'org_full');
    expect(r.snapshotted).toBe(false);
    expect(sql.calls).toHaveLength(1);
  });
});

describe('deleteHostedWorkspace (v4.6 fail-closed snapshot)', () => {
  it('snapshots before the child sweep and before the org delete', async () => {
    const sql = makeSqlMock([
      [{ hosted_mode: true }], // existence check
      [],                      // revoke keys
      [factsRow],              // snapshot: facts
      [],                      // snapshot: insert
      [],                      // children catalog query
      [],                      // DELETE FROM organizations
    ]);
    await deleteHostedWorkspace(sql, 'org_abc');
    const texts = sql.calls.map((c) => c.text);
    const snapIdx = texts.findIndex((t) => t.includes('INSERT INTO hosted_trial_snapshots'));
    const orgDeleteIdx = texts.findIndex((t) => t.includes('DELETE FROM organizations'));
    expect(snapIdx).toBeGreaterThan(-1);
    expect(orgDeleteIdx).toBeGreaterThan(snapIdx);
  });

  it('leaves no funnel row for the empty org a claim discards', async () => {
    const sql = makeSqlMock([[{ hosted_mode: true }], [], [], []]);
    await expect(deleteHostedWorkspace(sql, 'org_abc', { countInFunnel: false })).resolves.toMatchObject({ deleted: true });
    const texts = sql.calls.map((c) => c.text);
    expect(texts.some((t) => t.includes('hosted_trial_snapshots'))).toBe(false);
    expect(texts.some((t) => t.includes('DELETE FROM organizations'))).toBe(true);
  });

  it('aborts the delete when the snapshot write fails', async () => {
    const sql = makeSqlMock(
      [[{ hosted_mode: true }], [], [factsRow]],
      { failOn: (t) => t.includes('INSERT INTO hosted_trial_snapshots') },
    );
    await expect(deleteHostedWorkspace(sql, 'org_abc')).rejects.toThrow('injected failure');
    const texts = sql.calls.map((c) => c.text);
    expect(texts.some((t) => t.includes('DELETE FROM organizations'))).toBe(false);
  });

  it('refuses to delete a claimed org — claimed means owned (v5.13)', async () => {
    const sql = makeSqlMock([[{ hosted_mode: true, claimed_at: '2026-08-09T00:00:00Z' }]]);
    await expect(deleteHostedWorkspace(sql, 'org_claimed')).rejects.toThrow('claimed');
    expect(sql.calls).toHaveLength(1); // nothing after the existence check ran
  });
});

describe('findExpiredWorkspaces (v5.13 claim exclusion)', () => {
  it('sweeps only unclaimed expired trials', async () => {
    const sql = makeSqlMock([[{ id: 'org_expired' }]]);
    const ids = await findExpiredWorkspaces(sql, { now: new Date('2026-08-09T00:00:00Z') });
    expect(ids).toEqual(['org_expired']);
    const { text } = sql.calls[0]!;
    expect(text).toContain('claimed_at IS NULL');
    expect(text).toContain('trial_ends_at IS NOT NULL');
  });
});

// ─────────────────────────────────────────────────────────── aggregates ────

const DAY = 86_400_000;
const NOW = new Date('2026-07-05T00:00:00.000Z');
const mk = (over: Partial<TrialFunnelFacts>): TrialFunnelFacts => ({
  orgId: 'org_1', mintedAtMs: NOW.getTime() - 10 * DAY, keyUsed: false,
  firstActionAtMs: null, lastActionAtMs: null, actionCount: 0,
  frozenRetainedWeek1: null, archived: false,
  firstKeyUsedAtMs: null, firstSeenAtMs: null, lastSeenAtMs: null,
  mintSource: null, firstActionVia: null, graduatedAtMs: null, ...over,
});

describe('computeFunnelAggregates', () => {
  it('returns truthful zeros on no facts', () => {
    const agg = computeFunnelAggregates([], NOW);
    expect(agg.funnel).toEqual({ minted: 0, keyUsed: 0, firstAction: 0, retainedWeek1: 0, week1Eligible: 0, week1Pending: 0 });
    expect(agg.medianHoursToFirstAction).toBeNull();
    expect(agg.cohorts).toEqual([]);
    expect(agg.source).toEqual({ live: 0, archived: 0, truthfulSince: null });
    expect(agg.annotations).toEqual({
      returned: 0, returnedNeverConnected: 0,
      medianHoursToFirstKeyUse: null,
      firstActionVia: { browser: 0, agent: 0 },
      graduated: 0,
      bySource: [],
      exitReasons: [],
    });
    expect(agg.drill).toEqual({ minted: 0, keyUsed: 0, firstAction: 0, retainedWeek1: 0, week1Eligible: 0, graduated: 0 });
  });

  // A drill is the maintainers' own scripted walk of mint, key, first action
  // and export. Counted with strangers it once made the live funnel show key
  // use and graduations that no stranger had done.
  it('drill mints move no number that describes strangers', () => {
    const minted = NOW.getTime() - 10 * DAY;
    const stranger = mk({ orgId: 's', mintedAtMs: minted, mintSource: 'reddit' });
    const drill = mk({
      orgId: 'd', mintedAtMs: minted - DAY, mintSource: 'drill', keyUsed: true,
      firstKeyUsedAtMs: minted, firstActionAtMs: minted, lastActionAtMs: minted + 8 * DAY,
      firstSeenAtMs: minted, lastSeenAtMs: minted + 8 * DAY, firstActionVia: 'agent',
      graduatedAtMs: minted + DAY,
    });
    const archivedDrill = mk({
      orgId: 'da', mintedAtMs: minted, mintSource: 'drill', archived: true, frozenRetainedWeek1: true, keyUsed: true,
    });
    const withDrills = computeFunnelAggregates([stranger, drill, archivedDrill], NOW);
    const withoutDrills = computeFunnelAggregates([stranger], NOW);

    // The splits by source keep drills, under their own label. Take that label
    // out and nothing else may differ.
    const strangersOnly = ({ drill: _drill, cohorts, annotations, ...rest }: typeof withDrills) => ({
      ...rest,
      annotations: { ...annotations, bySource: annotations.bySource.filter((s) => s.source !== 'drill') },
      cohorts: cohorts.map((c) => ({ weekStart: c.weekStart, strangers: splitDrillMints(c.bySource).strangers })).filter((c) => c.strangers > 0),
    });
    expect(strangersOnly(withDrills)).toEqual(strangersOnly(withoutDrills));
    const { drill: counted } = withDrills;
    expect(withoutDrills.drill.minted).toBe(0);
    expect(withDrills.funnel).toMatchObject({ minted: 1, keyUsed: 0, firstAction: 0, retainedWeek1: 0 });
    expect(withDrills.annotations.bySource).toEqual([
      { source: 'drill', minted: 2, firstAction: 1 }, { source: 'reddit', minted: 1, firstAction: 0 },
    ]);
    expect(counted).toEqual({ minted: 2, keyUsed: 2, firstAction: 1, retainedWeek1: 2, week1Eligible: 2, graduated: 1 });
  });

  it('a caller that only claims to be a drill is still counted as a stranger', () => {
    // resolveMintSource rewrites a self reported "drill" to "drill-claimed".
    const agg = computeFunnelAggregates([mk({ mintSource: 'drill-claimed' })], NOW);
    expect(agg.funnel.minted).toBe(1);
    expect(agg.drill.minted).toBe(0);
  });

  it('a young org is week1Pending, never not-retained', () => {
    const agg = computeFunnelAggregates([mk({ mintedAtMs: NOW.getTime() - 2 * DAY })], NOW);
    expect(agg.funnel.week1Eligible).toBe(0);
    expect(agg.funnel.week1Pending).toBe(1);
    expect(agg.funnel.retainedWeek1).toBe(0);
  });

  it('retention: eligible + activity ≥7d after mint = retained; eligible without = not', () => {
    const minted = NOW.getTime() - 10 * DAY;
    const agg = computeFunnelAggregates([
      mk({ orgId: 'a', mintedAtMs: minted, lastActionAtMs: minted + 8 * DAY, firstActionAtMs: minted + DAY, keyUsed: true }),
      mk({ orgId: 'b', mintedAtMs: minted, lastActionAtMs: minted + 2 * DAY, firstActionAtMs: minted + 2 * DAY }),
    ], NOW);
    expect(agg.funnel).toMatchObject({ minted: 2, keyUsed: 1, firstAction: 2, retainedWeek1: 1, week1Eligible: 2, week1Pending: 0 });
  });

  it('archived rows use the frozen retained_week1 verdict', () => {
    const agg = computeFunnelAggregates([
      mk({ orgId: 'a', archived: true, frozenRetainedWeek1: true, mintedAtMs: NOW.getTime() - 40 * DAY }),
      mk({ orgId: 'b', archived: true, frozenRetainedWeek1: false, mintedAtMs: NOW.getTime() - 40 * DAY, lastActionAtMs: NOW.getTime() - 1 * DAY }),
    ], NOW);
    expect(agg.funnel.retainedWeek1).toBe(1);
    expect(agg.source).toMatchObject({ live: 0, archived: 2 });
  });

  it('median hours to first action (even count → average of middles, 1dp)', () => {
    const minted = NOW.getTime() - 10 * DAY;
    const agg = computeFunnelAggregates([
      mk({ orgId: 'a', mintedAtMs: minted, firstActionAtMs: minted + 3_600_000 }),
      mk({ orgId: 'b', mintedAtMs: minted, firstActionAtMs: minted + 2 * 3_600_000 }),
    ], NOW);
    expect(agg.medianHoursToFirstAction).toBe(1.5);
  });

  it('cohorts group by UTC Monday mint week, newest first, max 8', () => {
    const facts = Array.from({ length: 10 }, (_, i) =>
      mk({ orgId: `o${i}`, mintedAtMs: NOW.getTime() - i * 7 * DAY }));
    const agg = computeFunnelAggregates(facts, NOW);
    expect(agg.cohorts).toHaveLength(8);
    expect(agg.cohorts[0]!.weekStart > agg.cohorts[1]!.weekStart).toBe(true);
    expect(agg.cohorts.every((c) => /^\d{4}-\d{2}-\d{2}$/.test(c.weekStart))).toBe(true);
  });

  it('returned needs a seen-stamp beyond the mint sitting; NULL stamps are unknown, not "gone" (v5.3)', () => {
    const minted = NOW.getTime() - 10 * DAY;
    const HOUR = 3_600_000;
    const agg = computeFunnelAggregates([
      mk({ orgId: 'a', mintedAtMs: minted, lastSeenAtMs: minted + HOUR }),          // exactly 1h = mint sitting
      mk({ orgId: 'b', mintedAtMs: minted, lastSeenAtMs: minted + HOUR + 1 }),      // returned
      mk({ orgId: 'c', mintedAtMs: minted, lastSeenAtMs: null }),                   // unknown — counts nowhere
      mk({ orgId: 'd', mintedAtMs: minted, lastSeenAtMs: minted + 2 * DAY, keyUsed: true }), // returned AND connected
    ], NOW);
    expect(agg.annotations.returned).toBe(2);
    expect(agg.annotations.returnedNeverConnected).toBe(1); // only b: d used the key
  });

  it('a browser first action still counts as returnedNeverConnected=false (v5.3)', () => {
    const minted = NOW.getTime() - 10 * DAY;
    const agg = computeFunnelAggregates([
      mk({ mintedAtMs: minted, lastSeenAtMs: minted + 2 * DAY, firstActionAtMs: minted + 2 * DAY, firstActionVia: 'browser' }),
    ], NOW);
    expect(agg.annotations.returned).toBe(1);
    expect(agg.annotations.returnedNeverConnected).toBe(0);
    expect(agg.annotations.firstActionVia).toEqual({ browser: 1, agent: 0 });
  });

  it('median hours to first key use, over orgs with first_used_at evidence only (v5.3)', () => {
    const minted = NOW.getTime() - 10 * DAY;
    const HOUR = 3_600_000;
    const agg = computeFunnelAggregates([
      mk({ orgId: 'a', mintedAtMs: minted, firstKeyUsedAtMs: minted + HOUR }),
      mk({ orgId: 'b', mintedAtMs: minted, firstKeyUsedAtMs: minted + 2 * HOUR }),
      mk({ orgId: 'c', mintedAtMs: minted, keyUsed: true, firstKeyUsedAtMs: null }), // pre-v5.3 use: whether, not when
    ], NOW);
    expect(agg.annotations.medianHoursToFirstKeyUse).toBe(1.5);
  });

  it('firstActionVia buckets: unknown (pre-v5.3 archived) rows count in neither (v5.3)', () => {
    const agg = computeFunnelAggregates([
      mk({ orgId: 'a', firstActionAtMs: 1, firstActionVia: 'browser' }),
      mk({ orgId: 'b', firstActionAtMs: 1, firstActionVia: 'agent' }),
      mk({ orgId: 'c', archived: true, frozenRetainedWeek1: false, firstActionAtMs: 1, firstActionVia: null }),
    ], NOW);
    expect(agg.funnel.firstAction).toBe(3);
    expect(agg.annotations.firstActionVia).toEqual({ browser: 1, agent: 1 });
  });

  it('truthfulSince is the earliest mint across live + archived', () => {
    const agg = computeFunnelAggregates([
      mk({ mintedAtMs: Date.parse('2026-07-01T00:00:00Z') }),
      mk({ orgId: 'o2', archived: true, frozenRetainedWeek1: false, mintedAtMs: Date.parse('2026-06-01T00:00:00Z') }),
    ], NOW);
    expect(agg.source.truthfulSince).toBe('2026-06-01T00:00:00.000Z');
  });
});

// v6.4 reach attribution — per-channel annotation.
describe('computeFunnelAggregates bySource (v6.4)', () => {
  it('buckets by mint source with truthful zeros; null = explicit unknown', () => {
    const agg = computeFunnelAggregates([
      mk({ orgId: 'a', mintSource: 'reddit', firstActionAtMs: 1 }),
      mk({ orgId: 'b', mintSource: 'reddit' }),
      mk({ orgId: 'c', mintSource: 'direct' }),
      mk({ orgId: 'd', mintSource: null }), // pre-v6.4 mint
    ], NOW);
    expect(agg.annotations.bySource).toEqual([
      { source: 'reddit', minted: 2, firstAction: 1 },
      { source: 'direct', minted: 1, firstAction: 0 }, // zero rendered, never hidden
      { source: 'unknown', minted: 1, firstAction: 0 },
    ]);
  });

  it('rolls labels beyond the cap into other (public route, attacker-mintable labels)', () => {
    const facts = Array.from({ length: SOURCE_ROLLUP_CAP + 3 }, (_, i) =>
      mk({ orgId: `o${i}`, mintSource: `src-${String(i).padStart(2, '0')}` }),
    );
    // Make the first source dominant so ordering is deterministic.
    facts.push(mk({ orgId: 'dup', mintSource: 'src-00', firstActionAtMs: 1 }));
    const agg = computeFunnelAggregates(facts, NOW);
    expect(agg.annotations.bySource).toHaveLength(SOURCE_ROLLUP_CAP + 1);
    const other = agg.annotations.bySource.at(-1)!;
    expect(other.source).toBe('other');
    expect(other.minted).toBe(3); // cap + 3 distinct labels + 1 dup − top cap = 3 rolled up
  });

  it('the all time cap is 20 labels', () => {
    expect(SOURCE_ROLLUP_CAP).toBe(20);
    const facts = Array.from({ length: 20 }, (_, i) => mk({ orgId: `o${i}`, mintSource: `src-${i}` }));
    const agg = computeFunnelAggregates(facts, NOW);
    expect(agg.annotations.bySource).toHaveLength(20);
    expect(agg.annotations.bySource.some((s) => s.source === 'other')).toBe(false);
  });

  it('never folds a drill label into other, however many junk labels outrank it', () => {
    const facts = [
      // 25 junk labels with 2 mints each outrank the single drill mints.
      ...Array.from({ length: 25 }, (_, i) => [
        mk({ orgId: `j${i}a`, mintSource: `junk-${String(i).padStart(2, '0')}` }),
        mk({ orgId: `j${i}b`, mintSource: `junk-${String(i).padStart(2, '0')}` }),
      ]).flat(),
      mk({ orgId: 'd1', mintSource: 'drill', firstActionAtMs: 1 }),
      mk({ orgId: 'd2', mintSource: 'drill-claimed' }),
    ];
    const by = computeFunnelAggregates(facts, NOW).annotations.bySource;
    expect(by.find((s) => s.source === 'drill')).toEqual({ source: 'drill', minted: 1, firstAction: 1 });
    expect(by.find((s) => s.source === 'drill-claimed')).toEqual({ source: 'drill-claimed', minted: 1, firstAction: 0 });
    expect(by.at(-1)).toEqual({ source: 'other', minted: 10, firstAction: 0 }); // 5 junk labels × 2
    expect(by.reduce((n, s) => n + s.minted, 0)).toBe(facts.length);
  });

  it('a real label named other merges into the rollup instead of appearing twice', () => {
    const facts = [
      mk({ orgId: 'x1', mintSource: 'other' }),
      mk({ orgId: 'x2', mintSource: 'other' }),
      ...Array.from({ length: SOURCE_ROLLUP_CAP + 2 }, (_, i) => mk({ orgId: `o${i}`, mintSource: `src-${String(i).padStart(2, '0')}` })),
    ];
    const by = computeFunnelAggregates(facts, NOW).annotations.bySource;
    expect(by.filter((s) => s.source === 'other')).toHaveLength(1);
    expect(by.reduce((n, s) => n + s.minted, 0)).toBe(facts.length);
  });
});

// Weekly split by source: drill traffic stays labelled week by week.
describe('computeFunnelAggregates cohorts[].bySource (weekly split)', () => {
  const week = (weeksAgo: number) => NOW.getTime() - weeksAgo * 7 * DAY;

  it('splits each mint week by source with the all time label rules', () => {
    const agg = computeFunnelAggregates([
      mk({ orgId: 'a', mintedAtMs: week(0), mintSource: 'reddit' }),
      mk({ orgId: 'b', mintedAtMs: week(0), mintSource: 'reddit' }),
      mk({ orgId: 'c', mintedAtMs: week(0), mintSource: 'drill' }),
      mk({ orgId: 'd', mintedAtMs: week(0), mintSource: null }), // pre-v6.4 mint
      mk({ orgId: 'e', mintedAtMs: week(1), mintSource: 'drill' }),
      mk({ orgId: 'f', mintedAtMs: week(1), mintSource: 'drill-claimed' }),
      mk({ orgId: 'g', mintedAtMs: week(1), mintSource: 'direct' }),
    ], NOW);
    expect(agg.cohorts).toHaveLength(2);
    expect(agg.cohorts[0]!.bySource).toEqual([
      { source: 'reddit', minted: 2 },
      { source: 'drill', minted: 1 },
      { source: 'unknown', minted: 1 },
    ]);
    expect(agg.cohorts[1]!.bySource).toEqual([
      { source: 'direct', minted: 1 },
      { source: 'drill', minted: 1 },
      { source: 'drill-claimed', minted: 1 },
    ]);
  });

  it('each week sums to its minted count, and the weekly split carries mint counts only', () => {
    const facts = Array.from({ length: 30 }, (_, i) =>
      mk({ orgId: `o${i}`, mintedAtMs: week(i % 3), mintSource: ['hn', 'drill', 'direct', null][i % 4] ?? null, firstActionAtMs: i }));
    const agg = computeFunnelAggregates(facts, NOW);
    for (const cohort of agg.cohorts) {
      expect(cohort.bySource.reduce((n, s) => n + s.minted, 0)).toBe(cohort.minted);
      for (const entry of cohort.bySource) expect(Object.keys(entry)).toEqual(['source', 'minted']);
    }
  });

  it('caps each week at 10 labels then other, and still keeps drill and drill-claimed out of other', () => {
    expect(WEEKLY_SOURCE_ROLLUP_CAP).toBe(10);
    const facts = [
      ...Array.from({ length: 14 }, (_, i) => [
        mk({ orgId: `j${i}a`, mintedAtMs: week(0), mintSource: `junk-${String(i).padStart(2, '0')}` }),
        mk({ orgId: `j${i}b`, mintedAtMs: week(0), mintSource: `junk-${String(i).padStart(2, '0')}` }),
      ]).flat(),
      mk({ orgId: 'd1', mintedAtMs: week(0), mintSource: 'drill' }),
      mk({ orgId: 'd2', mintedAtMs: week(0), mintSource: 'drill-claimed' }),
    ];
    const cohort = computeFunnelAggregates(facts, NOW).cohorts[0]!;
    expect(cohort.minted).toBe(30);
    expect(cohort.bySource).toHaveLength(WEEKLY_SOURCE_ROLLUP_CAP + PINNED_SOURCE_LABELS.length + 1);
    expect(cohort.bySource.slice(0, 10).every((s) => s.source.startsWith('junk-') && s.minted === 2)).toBe(true);
    expect(cohort.bySource.at(-1)).toEqual({ source: 'other', minted: 8 }); // 4 junk labels × 2
    // Stranger mints stay exact from the public split alone: only the server
    // forced drill mint comes off. The claimed one is a stranger, and visible.
    expect(splitDrillMints(cohort.bySource)).toEqual({ minted: 30, drill: 1, drillClaimed: 1, strangers: 29 });
  });

  it('a week with no drill mints reads as zero drill, all strangers', () => {
    const agg = computeFunnelAggregates([
      mk({ orgId: 'a', mintedAtMs: week(0), mintSource: 'hn' }),
      mk({ orgId: 'b', mintedAtMs: week(0), mintSource: null }),
    ], NOW);
    expect(splitDrillMints(agg.cohorts[0]!.bySource)).toEqual({ minted: 2, drill: 0, drillClaimed: 0, strangers: 2 });
  });
});

describe('splitDrillMints', () => {
  it('subtracts only the server forced drill label; drill-claimed stays a stranger and is reported', () => {
    expect(DRILL_SOURCE_LABEL).toBe('drill');
    expect(DRILL_CLAIMED_SOURCE_LABEL).toBe('drill-claimed');
    expect(PINNED_SOURCE_LABELS).toEqual(['drill', 'drill-claimed']);
    expect(splitDrillMints([
      { source: 'reddit', minted: 4 },
      { source: 'drill', minted: 3 },
      { source: 'drill-claimed', minted: 1 },
      { source: 'unknown', minted: 2 },
      { source: 'other', minted: 5 },
    ])).toEqual({ minted: 15, drill: 3, drillClaimed: 1, strangers: 12 });
    expect(splitDrillMints([])).toEqual({ minted: 0, drill: 0, drillClaimed: 0, strangers: 0 });
  });

  it('a stranger cannot select out of measurement by claiming to be a drill', () => {
    // Every mint of the week claimed utm_source=drill. All of them still count.
    expect(splitDrillMints([{ source: 'drill-claimed', minted: 7 }]))
      .toEqual({ minted: 7, drill: 0, drillClaimed: 7, strangers: 7 });
  });
});

describe('getTrialFunnel', () => {
  it('merges live facts with snapshot facts', async () => {
    const sql = makeSqlMock([
      [factsRow],                                 // live
      [{ org_id: 'org_gone', minted_at_ms: 1000, key_used: true,
         first_action_at_ms: 2000, last_action_at_ms: 3000,
         action_count: 5, retained_week1: true }], // snapshots
    ]);
    const agg = await getTrialFunnel(sql, { now: NOW });
    expect(agg.funnel.minted).toBe(2);
    expect(agg.source).toMatchObject({ live: 1, archived: 1 });
  });

  it('exposes exit answers as counts by reason code, and never the text', async () => {
    const sql = makeSqlMock([
      [factsRow], // live
      [],         // snapshots
      [           // exit answers; a wider row than the query asks for must still leak nothing
        { reason: 'too_noisy', count: 2, comment: 'reach me at stranger@example.com' },
        { reason: 'stranger@example.com typed this as a reason', count: 7 },
      ],
    ]);
    const agg = await getTrialFunnel(sql, { now: NOW });
    expect(agg.annotations.exitReasons).toEqual([
      { reason: 'just_looking', count: 0 },
      { reason: 'setup_too_hard', count: 0 },
      { reason: 'did_not_catch', count: 0 },
      { reason: 'too_noisy', count: 2 },
      { reason: 'self_hosting', count: 0 },
      { reason: 'other', count: 0 },
    ]);
    const serialized = JSON.stringify(agg);
    expect(serialized).not.toMatch(/stranger|example\.com|comment/);
    // The third query is the exit count read, and it never selects the comment.
    const exitQuery = (sql as unknown as { calls: Call[] }).calls[2]!;
    expect(exitQuery.text).toContain('FROM feedback');
    expect(exitQuery.text).not.toMatch(/comment/i);
  });

  it('a failed exit answer read never fails the funnel: empty exitReasons, error logged', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const sql = makeSqlMock([[factsRow], []], { failOn: (text) => text.includes('FROM feedback') });
    const agg = await getTrialFunnel(sql, { now: NOW });
    expect(agg.funnel.minted).toBe(1);
    expect(agg.annotations.exitReasons).toEqual([]);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    errorSpy.mockRestore();
  });
});
