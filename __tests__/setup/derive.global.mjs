/**
 * Derived files are not committed, so a fresh clone has none. Build them once
 * before the suite, so `npm ci && npx vitest run` works with no other step.
 */
import { derive } from '../../scripts/release/derive.mjs';

const DONE = Symbol.for('dashclaw.derived');

export default async function setup() {
  // Both vitest projects inherit this file; derive once per run.
  if (globalThis[DONE]) return;
  globalThis[DONE] = true;
  try {
    await derive(process.cwd(), { quiet: true });
  } catch (error) {
    console.warn(`[derive.global] derive failed, tests that read derived files may fail: ${String(error.message).split('\n')[0]}`);
  }
}
