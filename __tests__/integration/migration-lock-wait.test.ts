/**
 * A migration that needs action_records while another transaction holds it.
 * Writes queue behind the waiting ALTER TABLE, so the wait has to be short.
 *
 * Runs only with INTEGRATION_DATABASE_URL. Creates and drops its own database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import postgres from 'postgres';
import { runSchemaMigrations } from '../../app/lib/setup/migration-runner.mjs';

const DATABASE_URL = process.env.INTEGRATION_DATABASE_URL;
const NAME = `migration_lock_${process.pid}`;
const FILE = '0085_action_records_confidence_stated.sql';
const migrations = readdirSync('drizzle').filter((f) => f.endsWith('.sql')).sort()
  .map((filename) => ({ filename, content: readFileSync(`drizzle/${filename}`, 'utf8') }));
const rollback = migrations.find((m) => m.filename === FILE)!.content
  .split('\n').filter((line) => line.startsWith('--   ') && line.trim().endsWith(';')).map((line) => line.slice(5)).join('\n');
const sleep = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });

describe.skipIf(!DATABASE_URL)('migration lock wait (PostgreSQL)', () => {
  let admin: postgres.Sql;
  let db: postgres.Sql;
  const open = (max = 1) => {
    const url = new URL(DATABASE_URL!);
    url.pathname = `/${NAME}`;
    return postgres(url.href, { max, onnotice: () => {} });
  };
  const state = async () => (await db`
    SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'action_records' AND column_name = 'confidence_stated') AS has_column,
           EXISTS (SELECT 1 FROM schema_migrations WHERE filename = ${FILE}) AS recorded`)[0];

  /** Holds the table as a long report would, and measures the slowest write meanwhile. */
  async function migrateBehind(readMs: number, lock: { waitMs: number; attempts: number; pauseMs: number }) {
    const runner = open();
    const writer = open();
    const reader = db.begin(async (tx) => { await tx`SELECT count(*) FROM action_records`; await sleep(readMs); });
    await sleep(100);
    let running = true;
    const run = runSchemaMigrations(runner, migrations, { lock })
      .then((result) => ({ result, error: null }), (error: Error) => ({ result: null, error }))
      .finally(() => { running = false; });
    let slowestWrite = 0;
    while (running) {
      const started = performance.now();
      await writer`UPDATE action_records SET status = status WHERE action_id = 'act_lock'`;
      slowestWrite = Math.max(slowestWrite, performance.now() - started);
      await sleep(10);
    }
    const outcome = await run;
    const after = await state();
    await reader;
    await Promise.all([runner.end(), writer.end()]);
    return { ...outcome, slowestWrite, after };
  }

  beforeAll(async () => {
    admin = postgres(DATABASE_URL!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`DROP DATABASE IF EXISTS ${NAME}`);
    await admin.unsafe(`CREATE DATABASE ${NAME}`);
    db = open(4);
    await runSchemaMigrations(db, migrations);
    await db`INSERT INTO organizations (id, name, slug) VALUES ('org_lock', 'lock', 'lock')`;
    await db`INSERT INTO action_records (action_id, org_id, agent_id, action_type, declared_goal, status, timestamp_start)
      VALUES ('act_lock', 'org_lock', 'agent', 'read', 'goal', 'completed', '2027-01-01T00:00:00Z')`;
  }, 120_000);

  // Also proves the rollback written in the migration file.
  beforeEach(async () => {
    const session = open();
    await session.unsafe(rollback);
    await session.end();
    expect(await state()).toEqual({ has_column: false, recorded: false });
  });

  afterAll(async () => {
    await db?.end();
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${NAME}`);
    await admin?.end();
  });

  it('lets writes through while it waits, and applies once the table is free', async () => {
    const { result, error, slowestWrite, after } = await migrateBehind(2500, { waitMs: 300, attempts: 20, pauseMs: 200 });
    expect(error).toBeNull();
    expect(result?.migrationsApplied).toBe(1);
    expect(after).toEqual({ has_column: true, recorded: true });
    expect(slowestWrite).toBeLessThan(1200);
  }, 30_000);

  it('gives up with nothing changed when the table stays busy, and works on a later run', async () => {
    const { error, slowestWrite, after } = await migrateBehind(3000, { waitMs: 200, attempts: 2, pauseMs: 100 });
    expect(error?.message).toMatch(/0085.*nothing was changed/is);
    expect(after).toEqual({ has_column: false, recorded: false });
    expect(slowestWrite).toBeLessThan(1200);
    expect((await runSchemaMigrations(db, migrations)).migrationsApplied).toBe(1);
    expect(await state()).toEqual({ has_column: true, recorded: true });
  }, 30_000);

  it('does not retry any other failure', async () => {
    const broken = [...migrations, { filename: '9999_broken.sql', content: 'ALTER TABLE "no_such_table" ADD COLUMN "x" text;' }];
    const started = performance.now();
    await expect(runSchemaMigrations(db, broken, { lock: { waitMs: 200, attempts: 5, pauseMs: 2000 } })).rejects.toThrow(/9999_broken\.sql failed \(42P01\)/);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(await state()).toEqual({ has_column: false, recorded: false });
  }, 30_000);
});
