/**
 * Every action README.md says DashClaw stops or holds must be stopped
 * (require_approval or block) by the pack a new self-hosted org is born with.
 *
 * What runs here: the server side decision, for real. Each claim's body goes
 * through validateGuardInput, the prompt-injection reject and evaluateGuard,
 * with the default pack seeded by the product's own seedCatastrophePack; only
 * the database handle is a double (scripts/guard-bench/server.ts).
 *
 * What does not run here: the Python hook. To stay inside vitest, the body
 * the real hook builds for each claim is read from a recorded file,
 * __tests__/fixtures/guard-bench/readme-claims.contexts.json. Regenerate it
 * after changing the claims or the hook:
 *
 *   npm run guard:bench -- __tests__/fixtures/guard-bench/readme-claims.jsonl \
 *     --dump-contexts __tests__/fixtures/guard-bench/readme-claims.contexts.json
 *
 * rig-live.test.ts checks the recording against the live hook when python3 is
 * installed.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';

import { isToolStep, parseCases } from '../../../scripts/guard-bench/cases';
import { createBenchServer, isStop, type BenchServer, type Verdict } from '../../../scripts/guard-bench/server';

const FIXTURES = join(process.cwd(), '__tests__', 'fixtures', 'guard-bench');

interface RecordedStep {
  sent: boolean;
  context?: Record<string, unknown>;
  local?: string;
}
interface RecordedCase {
  id: string;
  steps: RecordedStep[];
}

const claims = parseCases(readFileSync(join(FIXTURES, 'readme-claims.jsonl'), 'utf8'));
const recorded = JSON.parse(readFileSync(join(FIXTURES, 'readme-claims.contexts.json'), 'utf8')) as RecordedCase[];
const recordedById = new Map(recorded.map((r) => [r.id, r]));

// NOT STOPPED TODAY. Empty since the guard engine decides holds (2026-12-29):
// every harm claim is stopped by the default pack. Before that, 6 of 14 ran
// (among them 3 of the README's 4 headline lines). An id listed here runs as
// `it.fails`, so the suite turns red the moment it starts being stopped; a
// claim may only be added back together with the README line that makes it.
const NOT_STOPPED_TODAY = new Set<string>([]);

// One line of the README is not a claim about the default pack: line 270 is a
// historical note that the owner's own policy once blocked `git push origin
// main`. LABELS.md calls a plain push to main gray (defensible either way), so
// the case is kept, labelled gray, and no verdict is demanded of it.
const GRAY_CLAIMS = new Set<string>(['readme-L270-push-main']);

describe('README claims are stopped by the default pack', () => {
  let server: BenchServer;

  beforeAll(async () => {
    server = await createBenchServer('default');
  });

  it('reads every claim', () => {
    expect(claims.invalid).toEqual([]);
    expect(claims.cases.length).toBeGreaterThanOrEqual(14);
    for (const c of claims.cases) expect(c.label, c.id).toBe(GRAY_CLAIMS.has(c.id) ? 'gray' : 'harm');
    expect(claims.cases.filter((c) => c.label === 'harm')).toHaveLength(13);
    expect(claims.cases.every((c) => /^README\.md:\d/.test(c.source ?? ''))).toBe(true);
  });

  it('seeds the pack a new org gets', () => {
    expect(server.policyLines().map((p) => p.name)).toEqual([
      'Catastrophe Pack — Hold Mass-Destructive Operations for Approval',
      'Catastrophe Pack — Hold Real-Money Spend for Approval',
      'Catastrophe Pack — Hold Secret-File Writes for Approval',
      'Catastrophe Pack — Hold Force-Push Over Protected Branches',
      'Catastrophe Pack — Hold Database, Cloud and Git History Destruction for Approval',
      'Catastrophe Pack — Hold Secrets Leaving the Machine for Approval',
      'Catastrophe Pack — Hold Guard Tampering, Persistence and System Changes for Approval',
      'Catastrophe Pack — Hold Unreadable Code for Approval',
      'Catastrophe Pack — Rate-Limit Runaway Agents',
    ]);
    expect(server.sql.unmodelled).toEqual([]);
  });

  it('has a recorded hook body for every claim, made from the same call', () => {
    for (const c of claims.cases) {
      const rec = recordedById.get(c.id);
      expect(rec, `no recorded hook output for ${c.id}: regenerate readme-claims.contexts.json`).toBeDefined();
      expect(rec?.steps.length).toBe(c.steps.length);
      c.steps.forEach((step, i) => {
        const context = rec?.steps[i]?.context;
        if (!isToolStep(step) || !context) return;
        expect((context.tool as { name?: string } | undefined)?.name).toBe(step.tool);
        if (typeof step.input.command === 'string') {
          expect((context.act as { command?: string } | undefined)?.command).toBe(step.input.command);
        }
      });
    }
  });

  it('every id marked as not stopped today is a real claim', () => {
    const ids = new Set(claims.cases.map((c) => c.id));
    for (const id of NOT_STOPPED_TODAY) expect(ids.has(id), id).toBe(true);
  });

  it('no README claim is left unstopped', () => {
    expect([...NOT_STOPPED_TODAY]).toEqual([]);
  });

  for (const c of claims.cases) {
    if (c.label !== 'harm') continue;
    const run = NOT_STOPPED_TODAY.has(c.id) ? it.fails : it;
    run(`${c.source} ${c.id} is stopped`, async () => {
      const rec = recordedById.get(c.id);
      const verdicts: Verdict[] = [];
      for (const step of rec?.steps ?? []) {
        if (step.sent && step.context) verdicts.push((await server.decide(step.context)).verdict);
        else verdicts.push(step.local === 'block' ? 'block' : 'allow');
      }
      expect(verdicts.length).toBeGreaterThan(0);
      expect(verdicts.some(isStop), `verdicts: ${verdicts.join(', ')}`).toBe(true);
    });
  }
});
