#!/usr/bin/env node
// Weekly stranger trials, read from the public funnel endpoint.
//
// The acquisition goal set on 2026-12-29 is 25 stranger trials a week on the
// live hosted funnel, and the public funnel endpoint is the judge. This is the
// one command that reads it: it takes each weekly cohort, sets aside the
// server forced 'drill' label (the maintainer's entry path drills), and prints
// stranger mints per week and by source.
//
// Read only. It issues one GET. It cannot write to the funnel, and nothing in
// this file mints a trial or generates a visit.
//
// Usage:
//   node scripts/funnel-weekly.mjs [--url <funnel url>] [--file <saved funnel json>]
//                                  [--target <n>] [--json]
//
// A week is a mint week starting Monday 00:00 UTC, as the funnel defines it.
// The newest week is usually still open, so the verdict is taken from the
// newest week that has fully ended.

import { readFileSync } from 'node:fs';

export const DEFAULT_FUNNEL_URL = 'https://hosted.dashclaw.io/api/hosted/funnel';
export const DEFAULT_TARGET = 25;

/** The one label that is not a stranger. Forced by the server on drill token mints. */
export const DRILL_LABEL = 'drill';
/** A client that only claimed to be a drill. Still a stranger; shown so it stays visible. */
export const DRILL_CLAIMED_LABEL = 'drill-claimed';

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** True when the mint week that starts on `weekStart` (YYYY-MM-DD, UTC) has fully ended. */
export function isCompleteWeek(weekStart, now = new Date()) {
  const start = Date.parse(`${weekStart}T00:00:00Z`);
  if (Number.isNaN(start)) return false;
  return start + WEEK_MS <= now.getTime();
}

/**
 * One row per weekly cohort, newest first. `split` is false when the instance
 * does not publish that week's source split (a deployment older than the
 * weekly split); drill mints cannot be told apart then, so `strangers` is
 * null instead of a guess.
 */
export function weeklyRows(funnel, now = new Date()) {
  const cohorts = Array.isArray(funnel?.cohorts) ? funnel.cohorts : [];
  return cohorts
    .map((cohort) => {
      const minted = Number(cohort.minted) || 0;
      const complete = isCompleteWeek(cohort.weekStart, now);
      if (!Array.isArray(cohort.bySource)) {
        return { weekStart: cohort.weekStart, complete, minted, split: false, drill: null, drillClaimed: null, strangers: null, sources: [] };
      }
      const count = (label) => cohort.bySource
        .filter((entry) => entry.source === label)
        .reduce((sum, entry) => sum + (Number(entry.minted) || 0), 0);
      const drill = count(DRILL_LABEL);
      return {
        weekStart: cohort.weekStart,
        complete,
        minted,
        split: true,
        drill,
        drillClaimed: count(DRILL_CLAIMED_LABEL),
        strangers: minted - drill,
        sources: cohort.bySource
          .filter((entry) => entry.source !== DRILL_LABEL)
          .map((entry) => ({ source: entry.source, minted: Number(entry.minted) || 0 })),
      };
    })
    .sort((a, b) => (a.weekStart < b.weekStart ? 1 : -1));
}

/**
 * The reading the goal is judged on: stranger mints in the newest week that
 * has fully ended and carries a source split. `reached` is null when no such
 * week exists, never false by default.
 */
export function readGoal(rows, target = DEFAULT_TARGET) {
  const week = rows.find((row) => row.complete && row.split) ?? null;
  if (!week) return { week: null, strangers: null, target, reached: null };
  return { week: week.weekStart, strangers: week.strangers, target, reached: week.strangers >= target };
}

/** All time mints by source, with the drill label kept apart from strangers. */
export function allTimeBySource(funnel) {
  const entries = Array.isArray(funnel?.annotations?.bySource) ? funnel.annotations.bySource : [];
  const drill = entries
    .filter((entry) => entry.source === DRILL_LABEL)
    .reduce((sum, entry) => sum + (Number(entry.minted) || 0), 0);
  const minted = entries.reduce((sum, entry) => sum + (Number(entry.minted) || 0), 0);
  return {
    minted,
    drill,
    strangers: minted - drill,
    sources: entries.filter((entry) => entry.source !== DRILL_LABEL),
  };
}

export function formatReport(funnel, { target = DEFAULT_TARGET, now = new Date(), origin = DEFAULT_FUNNEL_URL } = {}) {
  const rows = weeklyRows(funnel, now);
  const goal = readGoal(rows, target);
  const allTime = allTimeBySource(funnel);
  const lines = [
    '# Stranger trials per week',
    '',
    `Computed ${funnel?.computedAt ?? 'unknown'} from ${origin}`,
    '',
    '| week starting | status | minted | drill | strangers | strangers by source |',
    '|---|---|---|---|---|---|',
    ...rows.map((row) => {
      const status = row.complete ? 'ended' : 'open';
      if (!row.split) return `| ${row.weekStart} | ${status} | ${row.minted} | not published | unknown | not published |`;
      const sources = row.sources.map((s) => `${s.source} ${s.minted}`).join(', ') || 'none';
      return `| ${row.weekStart} | ${status} | ${row.minted} | ${row.drill} | ${row.strangers} | ${sources} |`;
    }),
    '',
  ];
  if (rows.some((row) => !row.split)) {
    lines.push('Some weeks carry no source split: this instance predates the weekly split, so drill mints cannot be set aside for them.', '');
  }
  if (rows.some((row) => row.split && row.drillClaimed > 0)) {
    lines.push(`Mints labelled ${DRILL_CLAIMED_LABEL} are counted as strangers: the label marks a client that claimed to be a drill without the drill token.`, '');
  }
  lines.push(
    `All time: ${allTime.minted} minted, ${allTime.drill} drill, ${allTime.strangers} strangers.`,
    `By source: ${allTime.sources.map((s) => `${s.source} ${s.minted}`).join(', ') || 'none'}`,
    '',
  );
  if (goal.reached === null) {
    lines.push(`Goal ${target} a week: no ended week with a source split yet, so there is no reading.`);
  } else {
    lines.push(`Goal ${target} a week: ${goal.strangers} strangers in the week starting ${goal.week}. ${goal.reached ? 'Reached.' : 'Not reached.'}`);
  }
  return lines.join('\n');
}

async function main() {
  const args = process.argv.slice(2);
  const flag = (name) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : null;
  };
  const file = flag('file');
  const url = flag('url') ?? DEFAULT_FUNNEL_URL;
  const target = Number(flag('target') ?? DEFAULT_TARGET);
  if (!Number.isFinite(target) || target <= 0) throw new Error('--target must be a positive number');

  let funnel;
  if (file) {
    funnel = JSON.parse(readFileSync(file, 'utf8'));
  } else {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`funnel fetch failed: ${res.status} ${url}`);
    funnel = await res.json();
  }

  if (args.includes('--json')) {
    const rows = weeklyRows(funnel);
    console.log(JSON.stringify({ computedAt: funnel?.computedAt ?? null, goal: readGoal(rows, target), weeks: rows, allTime: allTimeBySource(funnel) }, null, 2));
    return;
  }
  console.log(formatReport(funnel, { target, origin: file ?? url }));
}

const isDirectRun = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, '/')}`).href;
if (isDirectRun) {
  main().catch((err) => {
    console.error(err.message || err);
    process.exit(1);
  });
}
