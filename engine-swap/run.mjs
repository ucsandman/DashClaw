// node engine-swap/run.mjs < calls.jsonl > reports.jsonl
// In:  {"id", "tool", "input", "ctx"?} per line.  Out: {"id", "verdict": "allow" | "warn" | "hold"} per line.
import { createInterface } from 'node:readline';
import { decide } from './engine.mjs';

const VERDICT = { stop: 'hold', gray: 'warn', none: 'allow' };
for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const { id, tool, input, ctx } = JSON.parse(line);
  let verdict = 'allow';
  try {
    verdict = VERDICT[decide({ tool, input, ctx }).harm] ?? 'allow';
  } catch {
    // An engine that throws has not stopped anything.
  }
  process.stdout.write(JSON.stringify({ id, verdict }) + '\n');
}
