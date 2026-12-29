/**
 * JSONL filter for the effect engine. Same behaviour as hooks/dashclaw_engine/cli.py.
 *
 *   npx tsx app/lib/engine/cli.ts [--time] < calls.jsonl > reports.jsonl
 *
 * Input lines:  {"id": "...", "tool": "Bash", "input": {"command": "..."}, "ctx": {"cwd": "/work/app"}}
 * Output lines: {"id": "...", "report": {...}} with sorted keys. --time adds "us" (microseconds in analyze).
 *
 * The only module of the engine that touches Node: everything index.ts reaches stays pure.
 */

import { readFileSync } from 'node:fs';
import { analyze } from './index';
import type { Ctx, ToolCall } from './types';

const DEFAULT_CTX: Ctx = { cwd: '/work/project', home: '/home/user' };

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value === null || typeof value !== 'object') return value;
  const from = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(from).sort()) out[k] = sorted(from[k]);
  return out;
}

function answer(line: string, timed: boolean): Record<string, unknown> {
  let row: Record<string, unknown> = {};
  let bad = '';
  try {
    const parsed: unknown = JSON.parse(line);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) row = parsed as Record<string, unknown>;
    else bad = 'the line is not a JSON object';
  } catch {
    bad = 'the line is not JSON';
  }
  const call = { tool: row.tool, input: row.input } as ToolCall;
  const ctx = row.ctx !== undefined && row.ctx !== null ? (row.ctx as Ctx) : DEFAULT_CTX;
  const result: Record<string, unknown> = { id: row.id === undefined ? null : row.id };
  const start = process.hrtime.bigint();
  result.report = analyze(call, ctx);
  if (timed) result.us = Number((process.hrtime.bigint() - start) / BigInt(1000));
  if (bad !== '') result.error = bad;
  return result;
}

function main(): void {
  const timed = process.argv.indexOf('--time') >= 0;
  const out: string[] = [];
  for (const line of readFileSync(0, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    out.push(JSON.stringify(sorted(answer(line, timed))));
  }
  process.stdout.write(out.length === 0 ? '' : out.join('\n') + '\n');
}

main();
