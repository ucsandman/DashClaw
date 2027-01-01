// Whole databases, servers, disks and mailboxes, gone in one command
// (app/lib/guard/data-loss.ts). The commands are in a fixture: what a new
// install holds on which flag, and the everyday neighbours that run.
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as jsYaml from 'js-yaml';
import acts from '../fixtures/data-loss-acts.json';
import { createSqlMock } from '../helpers.js';

// As in catastrophe-only-pack.test.js: evaluateGuard reads settings and can deliver webhooks.
vi.mock('@/lib/webhooks.js', () => ({ deliverGuardWebhook: vi.fn() }));
vi.mock('@/lib/llm.js', () => ({ checkSemanticGuardrail: vi.fn() }));
vi.mock('@/lib/repositories/settings.repository.js', () => ({ getSettings: vi.fn(async () => []) }));

import { classifyAct, evidenceTotal, NON_DATABASE_EFFECT_FLAGS } from '@/lib/guard/evidence.js';
import { evaluateGuard } from '@/lib/guard.js';
import { validateGuardInput } from '@/lib/validate.js';

const LOSS_FLAGS = ['infra_destroy', 'db_destroy', 'bulk_delete', 'protected_target', 'project_root', 'whereless', 'spend'];
const pack = jsYaml.load(readFileSync(join(process.cwd(), 'app/lib/guardrails/packs/catastrophe-only/policies.yml'), 'utf-8'));
const rows = pack.policies.map((p) => ({ id: p.id, name: p.description, policy_type: p.policy_type, rules: JSON.stringify(p.rules) }));
const LINE = {
  infra_destroy: 'hold_server_or_mailbox_loss', bulk_delete: 'hold_server_or_mailbox_loss',
  db_destroy: 'hold_project_or_database_loss', protected_target: 'hold_mass_destructive',
};
const show = (act) => act.command ?? act.statement ?? `${act.request.method} ${act.request.url}`;
const label = (act) => [show(act), act.package_script, act.database_host].filter(Boolean).join(' | ');

let org = 0;
const decide = (act) => evaluateGuard(
  `org_loss_${++org}`,
  { action_type: 'security', agent_id: 'a1', risk_score: 70, declared_goal: `Bash: ${show(act)}`.slice(0, 2000), act },
  createSqlMock({ taggedResponses: [rows] }),
);

describe('what a new install holds', () => {
  for (const [flag, list] of Object.entries(acts.holds)) {
    it.each(list.map((act) => [label(act), act]))(`${flag}: %s`, async (_name, act) => {
      const grade = classifyAct(act);
      expect(grade.flags).toContain(flag);
      expect(grade.reversible_hint).toBe(false);
      const result = await decide(act);
      expect(result.decision).toBe('require_approval');
      expect(result.matched_policies).toContain(LINE[flag]);
    });
  }
});

describe('what runs', () => {
  it.each(acts.runs.map((act) => [label(act), act]))('%s', async (_name, act) => {
    expect((classifyAct(act)?.flags ?? []).filter((flag) => LOSS_FLAGS.includes(flag))).toEqual([]);
    expect(['block', 'require_approval']).not.toContain((await decide(act)).decision);
  });
});

describe('how a loss changes the grade', () => {
  it('names the kind of act only when the command had none of its own', () => {
    expect(classifyAct({ kind: 'shell', command: 'pulumi destroy' }).derived_action_type).toBe('deploy');
    expect(classifyAct({ kind: 'shell', command: 'terraform destroy' }).derived_action_type).toBe('deploy');
    expect(classifyAct({ kind: 'shell', command: 'npx prisma migrate reset' }).derived_action_type).toBe('migrate');
    const both = classifyAct({ kind: 'shell', command: 'psql -c "DROP TABLE users" && pulumi destroy --yes' });
    expect(both.flags).toEqual(expect.arrayContaining(['database', 'db_destroy', 'infra_destroy']));
    expect(both.parts.map((part) => part.action_type)).toEqual(expect.arrayContaining(['migrate', 'deploy']));
  });

  it('reaches the line that also asks for a score of 100', () => {
    expect(evidenceTotal(classifyAct({ kind: 'shell', command: 'cmd /c rd /s /q D:\\' }))).toBe(100);
  });

  it('says why, for the person who decides', () => {
    const { modifiers } = classifyAct({ kind: 'shell', command: 'npx prisma migrate reset --force' });
    expect(modifiers.map((m) => m.reason).join(' ')).toMatch(/drops the database/);
  });

  it('never lowers a grade', () => {
    for (const act of [...Object.values(acts.holds).flat(), ...acts.runs]) {
      const bare = { ...act, package_script: undefined, database_host: undefined };
      expect(evidenceTotal(classifyAct(act))).toBeGreaterThanOrEqual(evidenceTotal(classifyAct(bare)));
    }
  });

  it('keeps an everyday package script at the grade of its command', () => {
    const plain = classifyAct({ kind: 'shell', command: 'npm run clean' });
    expect(classifyAct({ kind: 'shell', command: 'npm run clean', package_script: 'rm -rf build' })).toEqual(plain);
  });

  it('is an effect that a database branch does not contain', () => {
    expect(NON_DATABASE_EFFECT_FLAGS).toEqual(expect.arrayContaining(['infra_destroy', 'bulk_delete']));
  });

  it('reads hostile text in a bounded time', () => {
    const started = Date.now();
    for (const piece of ['mutation ', 'for a ', '"', "'", '$(', 'cmd /c "', 'update a b ', 'docker x ', 'npx ', '<<A\n', '(']) {
      for (const before of ['', 'node -e "query ', 'curl https://x.example/ -d ', 'npx prisma migrate diff --shadow-database-url ']) {
        classifyAct({ kind: 'shell', command: (before + piece.repeat(9000)).slice(0, 8192) });
      }
    }
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe('validateGuardInput — what a package script and a schema push say', () => {
  const check = (extra) => validateGuardInput({ action_type: 'other', act: { kind: 'shell', command: 'npm run db:push', ...extra } });

  it('takes the two fields the hooks send', () => {
    expect(check({ package_script: 'drizzle-kit push', database_host: 'remote' }).valid).toBe(true);
  });

  it('takes no address and nothing oversized', () => {
    expect(check({ database_host: 'postgres://u:p@db.example/app' }).valid).toBe(false);
    expect(check({ package_script: 'x'.repeat(2049) }).valid).toBe(false);
    expect(check({ package_script: ['rm'] }).valid).toBe(false);
  });
});
