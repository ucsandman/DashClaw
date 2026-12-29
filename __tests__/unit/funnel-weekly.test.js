import { describe, expect, it } from 'vitest';
import {
  allTimeBySource,
  formatReport,
  isCompleteWeek,
  readGoal,
  weeklyRows,
} from '../../scripts/funnel-weekly.mjs';

const NOW = new Date('2026-12-29T12:00:00Z'); // a Tuesday; the week of 2026-12-28 is open

const funnel = {
  computedAt: '2026-12-29T12:00:00.000Z',
  cohorts: [
    { weekStart: '2026-12-21', minted: 30, bySource: [{ source: 'stops', minted: 14 }, { source: 'news.ycombinator.com', minted: 9 }, { source: 'drill', minted: 4 }, { source: 'drill-claimed', minted: 1 }, { source: 'direct', minted: 2 }] },
    { weekStart: '2026-12-28', minted: 3, bySource: [{ source: 'drill', minted: 2 }, { source: 'stops', minted: 1 }] },
    { weekStart: '2026-12-14', minted: 2 },
  ],
  annotations: {
    bySource: [
      { source: 'unknown', minted: 12, firstAction: 1 },
      { source: 'drill', minted: 8, firstAction: 8 },
      { source: 'github.com', minted: 11, firstAction: 2 },
    ],
  },
};

describe('isCompleteWeek', () => {
  it('is true only once the full seven days have passed', () => {
    expect(isCompleteWeek('2026-12-21', NOW)).toBe(true);
    expect(isCompleteWeek('2026-12-28', NOW)).toBe(false);
    expect(isCompleteWeek('2026-12-22', new Date('2026-12-28T23:59:59Z'))).toBe(false);
    expect(isCompleteWeek('2026-12-22', new Date('2026-12-29T00:00:00Z'))).toBe(true);
  });

  it('treats a malformed week start as not complete', () => {
    expect(isCompleteWeek('not-a-date', NOW)).toBe(false);
  });
});

describe('weeklyRows', () => {
  const rows = weeklyRows(funnel, NOW);

  it('orders weeks newest first', () => {
    expect(rows.map((row) => row.weekStart)).toEqual(['2026-12-28', '2026-12-21', '2026-12-14']);
  });

  it('sets aside only the server forced drill label', () => {
    const week = rows.find((row) => row.weekStart === '2026-12-21');
    expect(week.drill).toBe(4);
    expect(week.strangers).toBe(26);
    expect(week.sources.map((s) => s.source)).not.toContain('drill');
  });

  it('counts a claimed drill as a stranger and still reports it', () => {
    const week = rows.find((row) => row.weekStart === '2026-12-21');
    expect(week.drillClaimed).toBe(1);
    expect(week.sources.find((s) => s.source === 'drill-claimed').minted).toBe(1);
  });

  it('refuses to guess strangers for a week with no source split', () => {
    const week = rows.find((row) => row.weekStart === '2026-12-14');
    expect(week.split).toBe(false);
    expect(week.strangers).toBeNull();
    expect(week.drill).toBeNull();
  });

  it('returns no rows for a funnel without cohorts', () => {
    expect(weeklyRows({}, NOW)).toEqual([]);
    expect(weeklyRows(null, NOW)).toEqual([]);
  });
});

describe('weeks the endpoint leaves out', () => {
  const NOW = new Date('2026-12-29T12:00:00Z');
  const week = (weekStart, minted) => ({ weekStart, minted, bySource: [{ source: 'hn', minted }] });

  it('fills every missing week up to today with a known zero', () => {
    const rows = weeklyRows({ cohorts: [week('2026-12-07', 3), week('2026-11-23', 4)] }, NOW);
    expect(rows.map((row) => [row.weekStart, row.strangers, row.complete])).toEqual([
      ['2026-12-28', 0, false],
      ['2026-12-21', 0, true],
      ['2026-12-14', 0, true],
      ['2026-12-07', 3, true],
      ['2026-11-30', 0, true],
      ['2026-11-23', 4, true],
    ]);
  });

  it('does not call the goal reached on an old good week followed by silence', () => {
    const goal = readGoal(weeklyRows({ cohorts: [week('2026-11-23', 40)] }, NOW), 25);
    expect(goal).toEqual({ week: '2026-12-21', strangers: 0, target: 25, reached: false });
  });

  it('invents nothing when there are no cohorts at all', () => {
    expect(weeklyRows({ cohorts: [] }, NOW)).toEqual([]);
  });
});

describe('readGoal', () => {
  it('judges the newest ended week, not the open one', () => {
    expect(readGoal(weeklyRows(funnel, NOW), 25)).toEqual({ week: '2026-12-21', strangers: 26, target: 25, reached: true });
  });

  it('is not reached when strangers fall short even if drills would cover the gap', () => {
    const short = { cohorts: [{ weekStart: '2026-12-21', minted: 30, bySource: [{ source: 'drill', minted: 10 }, { source: 'stops', minted: 20 }] }] };
    expect(readGoal(weeklyRows(short, NOW), 25).reached).toBe(false);
  });

  it('has no reading, rather than a miss, when no ended week carries a split', () => {
    const old = { cohorts: [{ weekStart: '2026-12-21', minted: 40 }, { weekStart: '2026-12-28', minted: 3, bySource: [] }] };
    expect(readGoal(weeklyRows(old, NOW), 25)).toEqual({ week: null, strangers: null, target: 25, reached: null });
  });
});

describe('allTimeBySource', () => {
  it('keeps drill mints out of strangers and out of the source list', () => {
    const all = allTimeBySource(funnel);
    expect(all).toMatchObject({ minted: 31, drill: 8, strangers: 23 });
    expect(all.sources.map((s) => s.source)).toEqual(['unknown', 'github.com']);
  });

  it('handles a funnel with no annotations', () => {
    expect(allTimeBySource({})).toEqual({ minted: 0, drill: 0, strangers: 0, sources: [] });
  });
});

describe('formatReport', () => {
  const report = formatReport(funnel, { target: 25, now: NOW, origin: 'test' });

  it('states the reading against the goal', () => {
    expect(report).toContain('Goal 25 a week: 26 strangers in the week starting 2026-12-21. Reached.');
  });

  it('labels drill mints in every week that has a split', () => {
    expect(report).toContain('| 2026-12-21 | ended | 30 | 4 | 26 |');
    expect(report).toContain('| 2026-12-28 | open | 3 | 2 | 1 |');
  });

  it('says so when a week cannot be split', () => {
    expect(report).toContain('| 2026-12-14 | ended | 2 | not published | unknown | not published |');
    expect(report).toContain('predates the weekly split');
  });

  it('says there is no reading when nothing can be judged', () => {
    expect(formatReport({ cohorts: [] }, { now: NOW })).toContain('there is no reading');
  });
});
