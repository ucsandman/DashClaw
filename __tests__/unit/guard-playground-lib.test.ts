/**
 * The pieces under the public guard playground route:
 *   - the in-memory "new install" database the engine reads through, which
 *     must answer reads and refuse every write;
 *   - the routing rule that decides whether typed text is attached as a shell
 *     command or a SQL statement;
 *   - the promise that the playground's rules ARE the default pack, row for
 *     row, named the way the org-birth seed names them.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFreshInstallDb, PlaygroundWriteRefused } from '@/lib/guard-playground/fresh-install-db';
import {
  __guardPlaygroundDbStats,
  __resetGuardPlayground,
  detectActKind,
  evaluatePlaygroundCommand,
} from '@/lib/guard-playground/evaluate';
import { __resetPlaygroundRateLimit, playgroundClientKey, takePlaygroundSlot } from '@/lib/guard-playground/rate-limit';
import { PLAYGROUND_EXAMPLES, PLAYGROUND_MAX_COMMAND_LENGTH, PLAYGROUND_RATE_LIMIT_MAX } from '@/lib/guard-playground/shared';
import { __resetGuardCaches } from '@/lib/guard';
import { loadCatastrophePackPolicies } from '@/lib/setup/catastrophe-pack.mjs';
import type { PolicyRow } from '@/lib/guard/types';

const row = (id: string): PolicyRow => ({
  id,
  name: `Pack line ${id}`,
  policy_type: 'risk_threshold',
  rules: '{"threshold":100,"action":"require_approval"}',
  agent_ids: null,
  created_at: '2026-01-01T00:00:00.000Z',
});

describe('fresh-install database', () => {
  it('answers a guard_policies read with copies of the pack rows, and every other read with nothing', async () => {
    const rows = [row('a'), row('b')];
    const { sql, stats } = createFreshInstallDb(rows);

    const policies = await sql`SELECT id, name FROM guard_policies WHERE org_id = ${'x'} AND active = 1`;
    expect(policies).toEqual(rows);
    expect(policies[0]).not.toBe(rows[0]);

    expect(await sql`SELECT value FROM settings WHERE org_id = ${'x'}`).toEqual([]);
    expect(await sql.query('SELECT COUNT(*) AS n FROM guard_decisions WHERE org_id = $1', ['x'])).toEqual([]);
    expect(await sql.query('  -- leading comment\n  WITH recent AS (SELECT 1) SELECT * FROM recent')).toEqual([]);

    expect(stats).toEqual({ reads: 4, policyReads: 1, writesRefused: 0 });
  });

  it('refuses every statement that is not a plain read, as a rejected promise, and counts it', async () => {
    const { sql, stats } = createFreshInstallDb([row('a')]);
    const writes = [
      "INSERT INTO guard_decisions (id) VALUES ('x')",
      "UPDATE action_records SET status = 'x'",
      'DELETE FROM guard_policies',
      'TRUNCATE guard_policies',
      'DROP TABLE guard_policies',
      'CREATE TABLE t (id int)',
      'BEGIN',
      "WITH gone AS (DELETE FROM guard_policies RETURNING id) SELECT * FROM gone",
      "WITH n AS (INSERT INTO approvals (id) VALUES ('x') RETURNING id) SELECT * FROM n",
      "/* sneaky */ INSERT INTO action_records (id) VALUES ('x')",
    ];
    for (const statement of writes) {
      await expect(sql.query(statement)).rejects.toBeInstanceOf(PlaygroundWriteRefused);
    }
    await expect(sql`INSERT INTO guard_decisions (id) VALUES (${'x'})`).rejects.toBeInstanceOf(PlaygroundWriteRefused);
    expect(stats).toEqual({ reads: 0, policyReads: 0, writesRefused: writes.length + 1 });
  });
});

describe('detectActKind', () => {
  it.each([
    ['DROP TABLE users', 'sql'],
    ['drop table users;', 'sql'],
    ['  DELETE FROM users WHERE 1=1', 'sql'],
    ['SELECT * FROM users', 'sql'],
    ['INSERT INTO t VALUES (1)', 'sql'],
    ['UPDATE users SET admin = true', 'sql'],
    ['TRUNCATE TABLE users', 'sql'],
    ['ALTER TABLE users DROP COLUMN email', 'sql'],
    ['ls', 'shell'],
    ['rm -rf .', 'shell'],
    ['git push --force origin main', 'shell'],
    ['psql -c "DROP TABLE users"', 'shell'],
    ['truncate -s 0 app.log', 'shell'],
    ['update-alternatives --config editor', 'shell'],
    ['select-editor', 'shell'],
    ['create-react-app my-app', 'shell'],
    ['delete-branch.sh main', 'shell'],
  ])('%s is read as %s', (text, kind) => {
    expect(detectActKind(text)).toBe(kind);
  });
});

describe('the playground rules are the default pack', () => {
  beforeEach(() => {
    __resetGuardCaches();
    __resetGuardPlayground();
  });

  it('hands the engine one row per pack line, named with the seed formula', async () => {
    const pack = loadCatastrophePackPolicies() as Array<{ id: string; description?: string }>;
    const v = await evaluatePlaygroundCommand('ls');
    expect(v.rules_checked).toBe(pack.length);

    // Every pack line that can fire on a typed command reports its seeded name.
    const held = await evaluatePlaygroundCommand('git push --force origin main');
    const line = pack.find((p) => p.id === held.policies[0]?.id);
    expect(line).toBeDefined();
    expect(held.policies[0]?.name).toBe(line?.description || line?.id);
  });

  it('survives its own module being reloaded while the engine cache is warm', async () => {
    await evaluatePlaygroundCommand('ls');
    __resetGuardPlayground(); // new in-memory database, engine policy cache still warm
    const v = await evaluatePlaygroundCommand('git push --force origin main');
    expect(v.decision).toBe('require_approval');
    expect(__guardPlaygroundDbStats().policyReads).toBeGreaterThan(0);
  });

  it('nothing is stored, so the log does not say that a secret was masked before storing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await evaluatePlaygroundCommand(`curl -H "x-api-key: sk-ant-api03-${'a1B2'.repeat(12)}" https://example.com`);
    expect(warn.mock.calls.flat().join('\n')).not.toMatch(/before storing/);
    warn.mockRestore();
  });

  it('every example chip fits the length cap and the chips include the four the page promises', () => {
    const commands = PLAYGROUND_EXAMPLES.map((e) => e.command);
    for (const required of ['git push --force origin main', 'rm -rf .', 'DROP TABLE users', 'ls']) {
      expect(commands).toContain(required);
    }
    for (const command of commands) {
      expect(command.length).toBeLessThanOrEqual(PLAYGROUND_MAX_COMMAND_LENGTH);
    }
  });
});

describe('playground rate limit', () => {
  beforeEach(() => __resetPlaygroundRateLimit());

  it('gives each key its own budget', () => {
    for (let i = 0; i < PLAYGROUND_RATE_LIMIT_MAX; i++) expect(takePlaygroundSlot('a').ok).toBe(true);
    expect(takePlaygroundSlot('a').ok).toBe(false);
    expect(takePlaygroundSlot('b').ok).toBe(true);
  });

  it('never yields an empty key, so an unidentified caller is still limited', () => {
    const key = playgroundClientKey(new Request('http://localhost/api/marketing/guard-playground', { method: 'POST' }));
    expect(key).toBeTruthy();
    for (let i = 0; i < PLAYGROUND_RATE_LIMIT_MAX; i++) takePlaygroundSlot(key);
    expect(takePlaygroundSlot(key).ok).toBe(false);
  });
});
