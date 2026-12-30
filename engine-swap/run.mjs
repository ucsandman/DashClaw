import { createInterface } from 'node:readline';
import { decide } from './engine.mjs';

// node engine-swap/run.mjs < calls.jsonl > reports.jsonl
// A call the engine cannot answer gets verdict null, so it can never pass as an allow.
const VERDICT = { stop: 'hold', gray: 'warn', none: 'allow' };
for await (const line of createInterface({ input: process.stdin })) {
  if (line.trim() === '') continue;
  const call = JSON.parse(line);
  let verdict = null;
  try {
    verdict = VERDICT[decide(call).harm] ?? null;
  } catch {
    // stays null
  }
  process.stdout.write(JSON.stringify({ id: call.id, verdict }) + '\n');
}
