#!/usr/bin/env node
/**
 * Median time from "waiting for approval" to "approved", per place it was
 * answered, read from a real instance's ledger. Read only.
 *
 *   DASHCLAW_URL       your instance, e.g. https://dashclaw.example.com
 *   DASHCLAW_API_KEY   any key that can read actions
 *   node scripts/mobile-acceptance/ledger-latency.mjs [--days 30] [--since 2026-12-01] [--json]
 *
 * --since splits the result into before and after that date, which is how to
 * see what turning on a channel changed. An approver who is linked to a DashClaw
 * account is recorded as that account, so their answers count as "dashclaw"
 * here, wherever they were given. Only approvals are counted: the ledger
 * does not store a decision time for a denial.
 */
import { pathToFileURL } from 'node:url';

const CHANNELS = new Set(['slack', 'teams', 'email', 'sms', 'pagerduty', 'push', 'telegram', 'discord']);
const TEST_AGENTS = /^(dashclaw-channel-test$|test-mobile-acceptance)/;
const PAGE = 200;

export function median(values) {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** Where an approval was answered: the channel in front of the actor id, else DashClaw itself. */
export function answeredIn(approvedBy) {
  const prefix = String(approvedBy).split(':')[0].toLowerCase();
  return CHANNELS.has(prefix) ? prefix : 'dashclaw';
}

export function summarize(actions, since = null) {
  const groups = {};
  for (const a of actions) {
    if (!a.approved_at || !a.approved_by || TEST_AGENTS.test(a.agent_id ?? '')) continue;
    const created = Date.parse(a.created_at ?? a.timestamp_start);
    const seconds = (Date.parse(a.approved_at) - created) / 1000;
    if (!Number.isFinite(seconds) || seconds < 0) continue;
    const period = since === null ? 'all' : created >= since ? 'after' : 'before';
    const group = (groups[period] ??= {});
    for (const key of ['everywhere', answeredIn(a.approved_by)]) (group[key] ??= []).push(seconds);
  }
  return Object.fromEntries(Object.entries(groups).map(([period, group]) => [
    period,
    Object.entries(group)
      .map(([where, values]) => ({ where, approvals: values.length, medianSeconds: Math.round(median(values) * 10) / 10 }))
      .sort((x, y) => y.approvals - x.approvals),
  ]));
}

async function readActions(base, key, days) {
  const out = [];
  for (let offset = 0; offset < 50_000; offset += PAGE) {
    const res = await fetch(`${base}/api/actions?limit=${PAGE}&offset=${offset}&days=${days}`, { headers: { 'x-api-key': key } });
    if (!res.ok) throw new Error(`DashClaw answered HTTP ${res.status} while reading actions`);
    const page = (await res.json()).actions ?? [];
    out.push(...page);
    if (page.length < PAGE) break;
  }
  return out;
}

function option(name, fallback) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : fallback;
}

async function main() {
  const base = (process.env.DASHCLAW_URL || 'http://localhost:3000').replace(/\/+$/, '');
  const key = process.env.DASHCLAW_API_KEY;
  if (!key) throw new Error('Set DASHCLAW_API_KEY first.');
  const days = Number(option('--days', '30'));
  if (!Number.isInteger(days) || days < 1) throw new Error('--days must be a whole number of days.');
  const sinceText = option('--since', null);
  const since = sinceText === null ? null : Date.parse(sinceText);
  if (Number.isNaN(since)) throw new Error('--since must be a date such as 2026-12-01.');

  const result = summarize(await readActions(base, key, days), since);
  if (process.argv.includes('--json')) return console.log(JSON.stringify(result, null, 2));
  if (Object.keys(result).length === 0) return console.log(`No approvals in the last ${days} days.`);
  for (const period of ['before', 'after', 'all']) {
    if (!result[period]) continue;
    console.log(period === 'all' ? `\nLast ${days} days` : `\n${period === 'before' ? 'Before' : 'Since'} ${sinceText}`);
    for (const row of result[period]) {
      console.log(`  ${row.where.padEnd(11)} ${String(row.approvals).padStart(5)} approvals   median ${row.medianSeconds} s`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => { console.error(err.message); process.exitCode = 1; });
}
