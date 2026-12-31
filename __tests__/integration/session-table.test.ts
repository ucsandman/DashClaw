/**
 * Real PostgreSQL coverage for listSessionTable: it counts a session's actions
 * with one running count for each agent, and must agree with listSessions, which
 * checks each session against each action. Runs on both drivers the app supports.
 *
 * Needs a migrated database. Every row belongs to an org made for this run and
 * is deleted at the end.
 *
 * PowerShell: $env:INTEGRATION_DATABASE_URL = 'postgresql://...'; npx vitest run __tests__/integration/session-table.test.ts
 */
import { randomUUID } from 'node:crypto';
import { neonConfig } from '@neondatabase/serverless';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getSql } from '../../app/lib/db';
import { listSessions, listSessionTable } from '../../app/lib/sessions';
import { startNeonHttpProxy } from '../fixtures/neon-http-proxy';

const DATABASE_URL = process.env.INTEGRATION_DATABASE_URL;
type AppGlobal = { __dashclaw_sql?: { end?: (opts?: unknown) => Promise<unknown> } };

describe.runIf(Boolean(DATABASE_URL)).each(['postgres', 'neon'])('the sessions table, on the %s driver', (driver) => {
  const run = randomUUID().replaceAll('-', '').slice(0, 12);
  const org = `org_sessions_${run}`;
  const agents = ['agent_a', 'agent_a:explore', 'agent_b'];
  const statuses = ['running', 'completed', 'failed', 'blocked', 'finished'];
  let db: ReturnType<typeof postgres>;
  let sql: any;
  let proxy: Awaited<ReturnType<typeof startNeonHttpProxy>> | undefined;
  let previousEndpoint: typeof neonConfig.fetchEndpoint;

  beforeAll(async () => {
    db = postgres(DATABASE_URL!, { max: 1 });
    vi.stubEnv('DATABASE_URL', DATABASE_URL!);
    vi.stubEnv('DASHCLAW_DB_DRIVER', driver);
    if (driver === 'neon') {
      proxy = await startNeonHttpProxy(DATABASE_URL!);
      previousEndpoint = neonConfig.fetchEndpoint;
      neonConfig.fetchEndpoint = proxy.endpoint;
    }
    (globalThis as AppGlobal).__dashclaw_sql = undefined;
    sql = getSql();
    await db`INSERT INTO organizations (id, name, slug) VALUES (${org}, 'sessions fixture', ${org})`;

    // Whole minutes, so that sessions often start or end exactly at an action,
    // overlap each other, and one ends before it starts.
    const start = Date.now() - 600 * 60_000;
    const minute = (n: number) => new Date(start + n * 60_000);
    for (let i = 0; i < 60; i++) {
      const from = (i * 37) % 500;
      await db`
        INSERT INTO agent_sessions (id, org_id, agent_id, status, workspace, created_at, updated_at, last_activity)
        VALUES (${`sess_${run}_${i}`}, ${org}, ${agents[i % 3]!}, ${statuses[i % 5]!}, ${i % 4 ? `w${i}` : null},
          ${minute(from)}, ${minute(i === 31 ? from - 5 : from + ((i * 13) % 90))}, ${minute(from)})`;
    }
    for (let i = 0; i < 200; i++) {
      const at = minute((i * 23) % 590);
      await db`
        INSERT INTO action_records (action_id, org_id, agent_id, action_type, declared_goal, status, timestamp_start, created_at, session_id)
        VALUES (${`act_${run}_${i}`}, ${org}, ${agents[(i * 7) % 3]!}, 'research', 'read', 'completed', ${at.toISOString()}, ${at},
          ${i % 5 === 0 ? `sess_${run}_${i % 60}` : null})`;
    }
  });

  afterAll(async () => {
    await db`DELETE FROM action_records WHERE org_id = ${org}`;
    await db`DELETE FROM agent_sessions WHERE org_id = ${org}`;
    await db`DELETE FROM organizations WHERE id = ${org}`;
    await (globalThis as AppGlobal).__dashclaw_sql?.end?.({ timeout: 5 });
    (globalThis as AppGlobal).__dashclaw_sql = undefined;
    if (proxy) {
      neonConfig.fetchEndpoint = previousEndpoint;
      await proxy.close();
    }
    await db.end({ timeout: 5 });
    vi.unstubAllEnvs();
  });

  const pick = (rows: any[]) => rows
    .map((r) => [r.id, r.action_count, new Date(r.last_activity).getTime()])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));

  it('counts the same actions and finds the same last activity as the full list', async () => {
    const full = await listSessions(sql, org, { limit: 200 });
    const { sessions, total } = await listSessionTable(sql, org);
    expect(total).toBe(60);
    expect(full.filter((s) => s.action_count > 0).length).toBeGreaterThan(20);
    expect(pick(sessions)).toEqual(pick(full));
  });

  it('answers the newest first, with the number of all sessions when it stops early', async () => {
    const { sessions, total } = await listSessionTable(sql, org, { limit: 7 });
    const full = await listSessions(sql, org, { limit: 200 });
    expect(total).toBe(60);
    expect(sessions).toHaveLength(7);
    expect(sessions.map((s) => +new Date(s.updated_at))).toEqual(full.slice(0, 7).map((s) => +new Date(s.updated_at)));
    const byId = new Map(full.map((s) => [s.id, s.action_count]));
    for (const s of sessions) expect(s.action_count).toBe(byId.get(s.id));
  });

  it('keeps to one agent and to one org', async () => {
    const { sessions, total } = await listSessionTable(sql, org, { agent_id: 'agent_b' });
    expect(total).toBe(20);
    expect(new Set(sessions.map((s) => s.agent_id))).toEqual(new Set(['agent_b']));
    expect(await listSessionTable(sql, `${org}_other`)).toEqual({ sessions: [], total: 0 });
  });
});
