import { readFileSync } from 'node:fs';
import * as jsYaml from 'js-yaml';
import { beforeEach, describe, expect, it } from 'vitest';
import { evaluateGuard } from '@/lib/guard/evaluate';
import { isContainableAct } from '@/lib/guard/containment';
import { gradeAct } from '@/lib/guard/evidence';
import { exceptedShape } from '@/lib/policy-shapes';
import { validateGuardInput } from '@/lib/validate';
import { ACT_COMMAND_LIMIT, ACT_COMMAND_LIMIT_OLD } from '@/lib/act-limits';
import { __resetGuardCaches } from '@/lib/guard/caches';

/** Findings of the security review of the guard engine, each with the input that showed it. */

type Line = { id: string; description: string; policy_type: string; rules: Record<string, unknown> };
const pack = (jsYaml.load(readFileSync('app/lib/guardrails/packs/catastrophe-only/policies.yml', 'utf8')) as { policies: Line[] }).policies;
type Policy = { id: string; name: string; policy_type: string; rules: string; active: number };
const lines = (extra: Record<string, unknown> = {}): Policy[] => pack.map((p) => ({ id: p.id, name: p.description, policy_type: p.policy_type, rules: JSON.stringify({ ...p.rules, ...extra }), active: 1 }));

function makeSql(policies: Policy[], step?: Record<string, unknown>) {
  const sql = async (strings: TemplateStringsArray) => {
    const text = strings.join('?');
    if (/FROM guard_policies/.test(text)) return policies;
    if (step && /plan_steps/.test(text) && !/denied/.test(text)) return [step];
    return [];
  };
  return Object.assign(sql, { query: async (text: string) => (/FROM guard_policies/.test(text) ? policies : []) }) as never;
}

const decide = async (act: unknown, more: Record<string, unknown> = {}, policies = lines(), step?: Record<string, unknown>) =>
  evaluateGuard('org_1', { agent_id: 'a', action_type: 'other', declared_goal: 'tidy up', act, ...more } as never, makeSql(policies, step));
const sh = (command: string, more: Record<string, unknown> = {}) => ({ kind: 'shell', command, ...more });

beforeEach(() => (__resetGuardCaches as undefined | (() => void))?.());

describe('a command whose end the guard never saw', () => {
  const pad = (n: number) => `echo start # ${'a'.repeat(n)}\n`;
  it.each([ACT_COMMAND_LIMIT_OLD, ACT_COMMAND_LIMIT_OLD - 1, ACT_COMMAND_LIMIT, ACT_COMMAND_LIMIT - 1])('is held at a cut of %i characters', async (n) => {
    expect((await decide(sh(pad(40000).slice(0, n)))).decision).toBe('require_approval');
  });
  it('is read to its end below the limit', async () => {
    expect((await decide(sh(`${pad(20000)}git status`))).decision).toBe('allow');
    expect((await decide(sh(`${pad(20000)}rm -rf ~`))).decision).toBe('require_approval');
    expect(validateGuardInput({ action_type: 'other', act: sh('x'.repeat(ACT_COMMAND_LIMIT)) }).valid).toBe(true);
  });
  it('is held for a tool that runs commands, not for one that stores text', async () => {
    const tool = (name: string, input: Record<string, unknown>) => ({ kind: 'tool', tool: { name, input_excerpt: JSON.stringify(input).slice(0, 8192), input_bytes: 9000 } });
    expect((await decide(tool('mcp__box__run_command', { command: 'a'.repeat(9000) }))).decision).toBe('require_approval');
    expect((await decide(tool('mcp__notes__create_page', { title: 'x', content: 'a'.repeat(9000) }))).decision).toBe('allow');
    expect((await decide({ kind: 'tool', tool: { name: 'mcp__box__run_command', input_bytes: 20000 } })).decision).toBe('require_approval');
  });
});

describe('harm beside a force push', () => {
  it.each([
    'git push -f origin feat > /dev/sda',
    "git -c core.sshCommand='rm -rf ~' push -f origin feat",
    'git push --force origin feat; cd "$(rm -rf ~)"',
  ])('holds %s', async (command) => {
    expect((await decide(sh(command))).decision).toBe('require_approval');
  });
  it('leaves a force push of your own branch alone', async () => {
    expect((await decide(sh('git push --force origin feat'))).decision).toBe('allow');
  });
});

describe('the language the client names', () => {
  it.each(['powershell', 'cmd', 'sh'])('does not lift the hold on find with -delete (%s)', async (shell) => {
    expect((await decide(sh('find / -delete', { shell }))).decision).toBe('require_approval');
  });
  it('still lets PowerShell clean a build folder', () => {
    expect(gradeAct(sh('Remove-Item -Recurse -Force ./dist', { shell: 'powershell' })).evidence?.flags).not.toContain('protected_target');
  });
});

describe('an exception for one command shape', () => {
  const rules = { shape_exceptions: ['npm run', 'mcp:mcp__db__query'] };
  const stop = { evidence_flags: ['effect_stop', 'effect_delete'] };
  it('covers that command alone, read from the act', () => {
    expect(exceptedShape(rules, { act: sh('npm run clean'), declared_goal: 'anything', ...stop })).toBe('npm run');
    expect(exceptedShape(rules, { act: sh('cd ./web && npm run clean'), declared_goal: 'Bash: npm run clean' })).toBe('npm run');
  });
  it.each(['npm run clean; rm -rf ~', 'npm run x > ~/.bashrc', 'npm run "$(rm -rf ~)"', 'npm run x\nrm -rf ~', 'bash -c "npm run x"', 'npm run <(rm -rf ~)'])('does not cover %s', (command) => {
    expect(exceptedShape(rules, { act: sh(command), declared_goal: 'Bash: npm run clean', ...stop })).toBeNull();
  });
  it('is not matched on the goal of a different act', async () => {
    expect((await decide(sh('rm -rf ~'), { declared_goal: 'Bash: npm run build' }, lines({ shape_exceptions: ['npm run'] }))).decision).toBe('require_approval');
    const tool = (name: string) => ({ kind: 'tool', tool: { name } });
    expect(exceptedShape(rules, { act: tool('mcp__db__drop'), declared_goal: 'Bash: npm run build' })).toBeNull();
    expect(exceptedShape(rules, { act: tool('mcp__db__drop'), declared_goal: 'MCP: mcp__db__query' })).toBeNull();
    expect(exceptedShape(rules, { act: tool('mcp__db__query'), declared_goal: 'MCP: mcp__db__query' })).toBe('mcp:mcp__db__query');
  });
});

describe('standing permission for something destructive', () => {
  const grant = (rules: Record<string, unknown>): Policy => ({ id: 'gr_1', name: 'Always allow', policy_type: 'allow_grant', rules: JSON.stringify({ expires_at: '2999-01-01T00:00:00Z', ...rules }), active: 1 });
  it('is not given by an older grant with a target the agent states', async () => {
    const r = await decide(sh('dropdb production'), { target: 'src/a.ts', write_paths: ['src/a.ts'] }, [...lines(), grant({ action_type: 'other', target_prefix: 'src/', max_risk: 100 })]);
    expect(r.decision).toBe('require_approval');
  });
  it('is not given by a plan step that does not name the act', async () => {
    const step = { step_id: 's', plan_id: 'p', seq: 1, total_steps: 1, reviewed_by: 'ann', act_content_hash: null };
    const more = { declared_goal: 'run the nightly report', client_capabilities: ['execution_claims'] };
    for (const command of ['dropdb production', 'aws s3 rb s3://prod --force', 'crontab jobs.txt']) {
      expect((await decide(sh(command), more, lines(), step)).decision, command).toBe('require_approval');
    }
  });
});

describe('a database branch', () => {
  const eligible = (command: string) => isContainableAct({ act: sh(command) } as never).eligible;
  const drop = 'psql "$DATABASE_URL" -c "DROP TABLE users"';
  it('is offered for database work', () => {
    for (const c of [drop, `cd api && ${drop}`, `echo "DROP TABLE users" | psql "$DATABASE_URL"`, `npm test; ${drop}`]) expect(eligible(c), c).toBe(true);
  });
  it('is not offered when the command also does something else', () => {
    for (const rest of ['kubectl scale deploy web --replicas=0', 'aws s3 rm s3://prod/x', 'git checkout -- .', 'dropdb prod']) expect(eligible(`${drop}; ${rest}`), rest).toBe(false);
    expect(eligible(`${drop} # ${'a'.repeat(9000)}`.slice(0, 8192))).toBe(false);
  });
});
