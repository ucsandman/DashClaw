/**
 * Real PostgreSQL regression coverage for protocol-1 execution claims.
 *
 * The suite creates one unique schema and puts it on every pooled connection's
 * search_path. It never reads or mutates application schemas and drops only
 * that fixture schema in teardown. No environment files are loaded here.
 *
 * PowerShell: npx vitest run __tests__/integration/execution-claims.test.ts
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { computeActContentHash } from '../../app/lib/act-content-hash';
import { cancelAction, claimActionExecution, claimRecordedApproval, decisionUsesApproval, ExecutionPolicyChangedError } from '../../app/lib/repositories/actions.repository.execution';
import { invalidateGuardPolicyCache, loadApplicablePolicies } from '../../app/lib/guard/caches';
import { newAccumulator } from '../../app/lib/guard/evaluate.accumulator';
import { applyOperatorApprovalGrant } from '../../app/lib/guard/evaluate.grants';
import { authorizeActionExecutionDetailed } from '../../app/lib/guard/execution';
import type { GuardSql } from '../../app/lib/guard/types';
import type { SqlTag } from '../../app/lib/types/db';

const DATABASE_URL = process.env.INTEGRATION_DATABASE_URL;
const SHOULD_RUN = Boolean(DATABASE_URL);

type Db = ReturnType<typeof postgres>;
type ActionFixture = {
  actionId: string;
  decisionId: string;
  orgId: string;
  agentId: string;
  actionType: string;
  declaredGoal: string;
  actHash: string;
  principalId: string;
};
type ActionOptions = Partial<Omit<ActionFixture, 'actionId' | 'decisionId'>> & {
  authority?: { kind: 'operator' | 'plan'; id: string } | 'self' | null;
  decision?: string;
  decisionContainmentRef?: string;
  containmentStatus?: string | null;
  containmentRef?: string | null;
  identityVerified?: boolean;
  executionProtocol?: number | null;
  parentActionId?: string | null;
  executionPolicyVersions?: string[];
};

describe.runIf(SHOULD_RUN)('execution claims against PostgreSQL', () => {
  const schemaName = `claim_regression_${randomUUID().replaceAll('-', '')}`;
  const prefix = randomUUID().replaceAll('-', '').slice(0, 12);
  const defaults = {
    orgId: 'org_fixture',
    agentId: 'agent_fixture',
    actionType: 'write',
    declaredGoal: 'fixture write',
    actHash: 'hash_fixture',
    principalId: 'key_fixture',
  };
  let sequence = 0;
  let adminDb: Db | undefined;
  let scopedDb: Db | undefined;
  let claimSql: SqlTag;

  const id = (kind: string, suffix: string) => `${kind}_${prefix}_${suffix}_${sequence++}`;

  async function insertDecision(fixture: ActionFixture, options: Pick<ActionOptions, 'authority' | 'decision' | 'decisionContainmentRef' | 'executionPolicyVersions'> = {}) {
    const authority = options.authority === 'self'
      ? { kind: 'operator' as const, id: fixture.actionId }
      : (options.authority ?? null);
    const context = {
      _execution_authorization: authority,
      _execution_act_content_hash: fixture.actHash,
      ...(options.executionPolicyVersions && { _execution_policy_versions: options.executionPolicyVersions }),
      ...(options.decisionContainmentRef
        ? { _execution_containment: { ref: options.decisionContainmentRef } }
        : {}),
    };
    await scopedDb!`
      INSERT INTO guard_decisions (id, org_id, agent_id, action_type, context, decision)
      VALUES (${fixture.decisionId}, ${fixture.orgId}, ${fixture.agentId}, ${fixture.actionType}, ${JSON.stringify(context)}, ${options.decision ?? 'allow'})
    `;
  }

  async function recordAction(suffix: string, options: ActionOptions = {}): Promise<ActionFixture> {
    const fixture: ActionFixture = {
      actionId: id('act', suffix),
      decisionId: id('decision', suffix),
      orgId: options.orgId ?? defaults.orgId,
      agentId: options.agentId ?? defaults.agentId,
      actionType: options.actionType ?? defaults.actionType,
      declaredGoal: options.declaredGoal ?? defaults.declaredGoal,
      actHash: options.actHash ?? defaults.actHash,
      principalId: options.principalId ?? defaults.principalId,
    };
    await insertDecision(fixture, options);
    await scopedDb!`
      INSERT INTO action_records (
        action_id, org_id, agent_id, action_type, declared_goal, act_content_hash,
        status, outcome_status, execution_protocol, guard_decision_id, created_by,
        identity_verified, containment_status, containment_ref, parent_action_id
      ) VALUES (
        ${fixture.actionId}, ${fixture.orgId}, ${fixture.agentId}, ${fixture.actionType},
        ${fixture.declaredGoal}, ${fixture.actHash}, 'running', 'pending',
        ${options.executionProtocol === undefined ? 1 : options.executionProtocol},
        ${fixture.decisionId}, ${fixture.principalId}, ${options.identityVerified ?? false},
        ${options.containmentStatus ?? null}, ${options.containmentRef ?? null},
        ${options.parentActionId ?? null}
      )
    `;
    return fixture;
  }

  async function addDecision(fixture: ActionFixture, options: Pick<ActionOptions, 'authority' | 'decision' | 'decisionContainmentRef' | 'executionPolicyVersions'>) {
    const withDecision = { ...fixture, decisionId: id('decision', 'fresh') };
    await insertDecision(withDecision, options);
    return withDecision;
  }

  function claim(fixture: ActionFixture, overrides: Partial<Parameters<typeof claimActionExecution>[1]> = {}) {
    return claimActionExecution(claimSql, {
      orgId: fixture.orgId,
      actionId: fixture.actionId,
      agentId: fixture.agentId,
      attemptId: randomUUID(),
      actHash: fixture.actHash,
      decisionId: fixture.decisionId,
      principalId: fixture.principalId,
      identityVerified: false,
      ...overrides,
    });
  }

  async function approve(fixture: ActionFixture, minutesAgo = 0) {
    await scopedDb!`
      UPDATE action_records SET approved_by = 'operator', approved_at = NOW() - make_interval(mins => ${minutesAgo}::int)
      WHERE action_id = ${fixture.actionId}
    `;
  }

  async function createPlanGrant(suffix: string, status = 'approved', expiresAt = new Date(Date.now() + 60_000)) {
    const planId = id('plan', suffix);
    const stepId = id('step', suffix);
    await scopedDb!`
      INSERT INTO plan_authorizations (plan_id, org_id, agent_id, status, expires_at)
      VALUES (${planId}, ${defaults.orgId}, ${defaults.agentId}, ${status}, ${expiresAt})
    `;
    await scopedDb!`
      INSERT INTO plan_authorization_steps (
        step_id, plan_id, org_id, action_type, step_goal, act_content_hash, grant_status
      ) VALUES (
        ${stepId}, ${planId}, ${defaults.orgId}, ${defaults.actionType},
        ${defaults.declaredGoal}, ${defaults.actHash}, 'approved'
      )
    `;
    return { planId, stepId };
  }

  beforeAll(async () => {
    adminDb = postgres(DATABASE_URL!, { max: 1 });
    await adminDb`CREATE SCHEMA ${adminDb(schemaName)}`;
    scopedDb = postgres(DATABASE_URL!, {
      max: 20,
      connection: { search_path: schemaName },
    });
    claimSql = {
      query: (text: string, params: unknown[] = []) => scopedDb!.unsafe(text, params as never[]),
    } as unknown as SqlTag;

    const [scope] = await scopedDb`SELECT current_schema() AS name`;
    if (scope?.name !== schemaName) throw new Error(`fixture search_path did not select ${schemaName}`);
    await scopedDb.unsafe(`
      CREATE TABLE guard_decisions (
        id text PRIMARY KEY, org_id text NOT NULL, agent_id text, action_type text,
        context text, decision text NOT NULL
      );
      CREATE TABLE action_records (
        action_id text PRIMARY KEY, org_id text NOT NULL, agent_id text NOT NULL,
        action_type text NOT NULL, declared_goal text, act_content_hash text,
        status text DEFAULT 'running', outcome_status text DEFAULT 'pending',
        execution_protocol integer DEFAULT 1, guard_decision_id text,
        execution_claimed_at timestamptz, execution_attempt_id text,
        execution_guard_decision_id text, created_by text,
        identity_verified boolean, approved_by text, approved_at timestamptz,
        approval_expires_at timestamptz,
        approval_grant_used_at timestamptz, parent_action_id text,
        containment_status text, containment_ref text
      );
      CREATE TABLE plan_authorizations (
        plan_id text PRIMARY KEY, org_id text NOT NULL, agent_id text NOT NULL,
        status text NOT NULL, expires_at timestamptz
      );
      CREATE TABLE plan_authorization_steps (
        step_id text PRIMARY KEY, plan_id text NOT NULL, org_id text NOT NULL,
        action_type text NOT NULL, step_goal text NOT NULL, act_content_hash text,
        grant_status text NOT NULL, grant_used_at timestamptz, matched_action_id text
      );
      CREATE TABLE guard_policies (
        id text PRIMARY KEY, org_id text NOT NULL, policy_type text NOT NULL,
        name text, rules text NOT NULL, agent_ids text, active integer NOT NULL, created_at timestamptz
      );
      CREATE TABLE team_tasks (
        id text PRIMARY KEY, org_id text NOT NULL, status text NOT NULL,
        lead_agent text, updated_at timestamptz NOT NULL
      );
    `);
  }, 30_000);

  it('rejects an initially permissive decision when another replica enables hard deny before the claim', async () => {
    const orgId = 'org_policy_snapshot';
    const policySql = scopedDb as unknown as GuardSql;
    const before = await loadApplicablePolicies(policySql, orgId, defaults.agentId);
    expect(before.executionPolicyVersions).toEqual([]);
    const fixture = await recordAction('policy-enabled', { orgId, executionPolicyVersions: before.executionPolicyVersions ?? undefined });
    const legacy = await recordAction('without-snapshot', { orgId: fixture.orgId });
    const policyId = id('policy', 'hard-deny');
    await adminDb!.unsafe(`INSERT INTO "${schemaName}".guard_policies (id, org_id, policy_type, rules, active)
      VALUES ($1, $2, 'hard_deny', $3, 1)`, [policyId, fixture.orgId, '{"action_types":["write"]}']);
    expect((await loadApplicablePolicies(policySql, orgId, defaults.agentId)).executionPolicyVersions).toEqual([]);
    await expect(claim(fixture)).rejects.toBeInstanceOf(ExecutionPolicyChangedError);
    await expect(claim(legacy)).rejects.toBeInstanceOf(ExecutionPolicyChangedError);
    const [row] = await scopedDb!`SELECT execution_claimed_at FROM action_records WHERE action_id = ${fixture.actionId}`;
    expect(row?.execution_claimed_at).toBeNull();

    await scopedDb!`UPDATE guard_policies SET rules = '{"action_types":["deploy"]}' WHERE id = ${policyId}`;
    invalidateGuardPolicyCache(orgId);
    const current = await loadApplicablePolicies(policySql, orgId, defaults.agentId);
    expect(current.executionPolicyVersions).toHaveLength(1);
    const fresh = await addDecision(fixture, { executionPolicyVersions: current.executionPolicyVersions ?? undefined });
    expect(await claim(fresh)).toMatchObject({ action_id: fixture.actionId });
  });

  afterAll(async () => {
    const errors: Error[] = [];
    try {
      await scopedDb?.end({ timeout: 5 });
    } catch (error) {
      errors.push(new Error('failed to close scoped claim pool', { cause: error }));
    }
    try {
      if (adminDb) await adminDb`DROP SCHEMA IF EXISTS ${adminDb(schemaName)} CASCADE`;
    } catch (error) {
      errors.push(new Error(`failed to drop fixture schema ${schemaName}`, { cause: error }));
    }
    try {
      await adminDb?.end({ timeout: 5 });
    } catch (error) {
      errors.push(new Error('failed to close claim admin pool', { cause: error }));
    }
    if (errors.length > 0) throw new AggregateError(errors, 'execution claim fixture cleanup failed');
  });

  it('allows exactly one of 20 concurrent claims and never reacquires a repeated nonce', async () => {
    const action = await recordAction('concurrent');
    const results = await Promise.all(Array.from({ length: 20 }, () => claim(action)));
    const winners = results.filter((result) => result !== null);
    expect(winners).toHaveLength(1);
    expect(await claim(action, { attemptId: String(winners[0]!.execution_attempt_id) })).toBeNull();
  });

  it('rejects cross-org, agent, act, principal, unverified identity, and legacy protocol claims', async () => {
    const bound = await recordAction('bindings');
    expect(await claim(bound, { orgId: 'org_other' })).toBeNull();
    expect(await claim(bound, { agentId: 'agent_other' })).toBeNull();
    expect(await claim(bound, { actHash: 'hash_other' })).toBeNull();
    expect(await claim(bound, { principalId: 'key_other' })).toBeNull();

    const identityBound = await recordAction('identity', { identityVerified: true });
    expect(await claim(identityBound, { identityVerified: false })).toBeNull();
    expect(await claim(identityBound, { identityVerified: true })).not.toBeNull();

    const legacy = await recordAction('legacy', { executionProtocol: null });
    expect(await claim(legacy)).toBeNull();
  });

  it('keeps operator grants single-use for self and distinct targets and rolls back consumption on target failure', async () => {
    const self = await recordAction('operator_self', { authority: 'self' });
    await approve(self);
    expect(await claim(self)).not.toBeNull();
    expect(await claim(self)).toBeNull();

    const blocked = await recordAction('operator_blocked', { authority: 'self', decision: 'block' });
    await approve(blocked);
    expect(await claim(blocked)).toBeNull();

    const source = await recordAction('operator_source', { decision: 'require_approval' });
    await approve(source);
    const targets = await Promise.all([
      recordAction('operator_target_a', { authority: { kind: 'operator', id: source.actionId } }),
      recordAction('operator_target_b', { authority: { kind: 'operator', id: source.actionId } }),
    ]);
    const results = await Promise.all(targets.map((target) => claim(target)));
    expect(results.filter((result) => result !== null)).toHaveLength(1);

    const rollbackSource = await recordAction('rollback_source', { decision: 'require_approval' });
    await approve(rollbackSource);
    const rollbackTarget = await recordAction('rollback_target', {
      authority: { kind: 'operator', id: rollbackSource.actionId },
    });
    await scopedDb!.unsafe(`
      ALTER TABLE action_records ADD CONSTRAINT reject_failed_attempt
      CHECK (execution_attempt_id IS DISTINCT FROM 'fail-this-attempt')
    `);
    try {
      await expect(claim(rollbackTarget, { attemptId: 'fail-this-attempt' })).rejects.toThrow();
      const [sourceAfterFailure] = await scopedDb!`
        SELECT approval_grant_used_at FROM action_records WHERE action_id = ${rollbackSource.actionId}
      `;
      expect(sourceAfterFailure?.approval_grant_used_at).toBeNull();
      expect(await claim(rollbackTarget)).not.toBeNull();
    } finally {
      await scopedDb!.unsafe('ALTER TABLE action_records DROP CONSTRAINT IF EXISTS reject_failed_attempt');
    }
  });

  it('gives one approval to one of several concurrent claims and refuses the rest strictly', async () => {
    const sql = Object.assign((strings: TemplateStringsArray, ...values: unknown[]) => scopedDb!(strings, ...values as never[]),
      { query: claimSql.query }) as unknown as SqlTag;
    const act = { kind: 'shell', command: 'deploy fixture' };
    const actHash = computeActContentHash(act)!;
    const race = async (authority: { kind: 'operator' | 'plan'; id: string } | null, shared = {}) => {
      const targets = await Promise.all(Array.from({ length: 5 }, (_, i) => recordAction(`race_${i}`, { actHash, authority, ...shared })));
      return Promise.all(targets.map((t) => authorizeActionExecutionDetailed(sql, {
        orgId: t.orgId, actionId: t.actionId, principalId: t.principalId, attemptId: randomUUID(), act,
        identity: { agent_id: t.agentId, verified: false, verification_status: 'unverified' },
        freshDecision: { decision: 'allow', decision_id: t.decisionId },
      })));
    };
    const source = await recordAction('race_source', { actHash, decision: 'require_approval' });
    await approve(source);
    const { stepId } = await createPlanGrant('race_plan');
    await scopedDb!`UPDATE plan_authorization_steps SET act_content_hash = ${actHash} WHERE step_id = ${stepId}`;
    for (const authority of [{ kind: 'operator' as const, id: source.actionId }, { kind: 'plan' as const, id: stepId }]) {
      const outcomes = await race(authority);
      expect(outcomes.filter((o) => o.claim)).toHaveLength(1);
      const losers = outcomes.filter((o) => !o.claim);
      expect(losers).toHaveLength(4);
      for (const loser of losers) expect(loser).toEqual({ claim: null, reason: 'approval_unavailable', strict: true });
    }
    // Five ordinary allows share nothing, so all five run.
    expect((await race(null)).filter((o) => o.claim)).toHaveLength(5);
    const plain = await recordAction('uses_none', { authority: null });
    expect(await decisionUsesApproval(sql, plain.orgId, plain.decisionId)).toBe(false);
  });

  it('keeps an approved row open when a refused call closes its own row', async () => {
    const approved = await recordAction('keep_approved', { decision: 'require_approval' });
    await approve(approved);
    const plain = await recordAction('close_plain', { authority: null });
    const close = (f: ActionFixture, keepApproved?: boolean) => cancelAction(claimSql, {
      orgId: f.orgId, actionId: f.actionId, reason: 'not run', ...(keepApproved && { keepApproved }) });
    const columns = ['close_source text', 'outcome_summary text', 'updated_at timestamptz'];
    for (const column of columns) await scopedDb!.unsafe(`ALTER TABLE action_records ADD COLUMN IF NOT EXISTS ${column}`);
    expect((await close(approved, true)).ok).toBe(false);
    expect((await close(plain, true)).ok).toBe(true);
    // The cancel route itself still closes an approved row when asked to.
    expect((await close(approved)).ok).toBe(true);
  });

  it('lets a late agent use an approval of one exact act for a day, and any other for 15 minutes', async () => {
    const claimSelf = async (minutesAgo: number, options: ActionOptions = {}) => {
      const action = await recordAction('late_self', { authority: 'self', ...options });
      await approve(action, minutesAgo);
      return claim(action);
    };
    expect(await claimSelf(23 * 60)).not.toBeNull();
    expect(await claimSelf(24 * 60 + 1)).toBeNull();
    expect(await claimSelf(16, { actionType: 'containment_promote' })).toBeNull();

    const unbound = await recordAction('late_unbound', { authority: 'self' });
    await approve(unbound, 16);
    await scopedDb!`UPDATE action_records SET act_content_hash = NULL WHERE action_id = ${unbound.actionId}`;
    await scopedDb!`
      UPDATE guard_decisions SET context = (context::jsonb - '_execution_act_content_hash')::text WHERE id = ${unbound.decisionId}
    `;
    expect(await claim(unbound, { actHash: null })).toBeNull();
    await approve(unbound, 14);
    expect(await claim(unbound, { actHash: null })).not.toBeNull();

    const source = await recordAction('late_source', { decision: 'require_approval' });
    await approve(source, 23 * 60);
    const authority = { kind: 'operator' as const, id: source.actionId };
    expect(await claim(await recordAction('late_retry', { authority }))).not.toBeNull();
    expect(await claim(await recordAction('late_retry_again', { authority }))).toBeNull();
  });

  it('selects a late approval of a shell command only for a retry in the same folder', async () => {
    const act = { kind: 'shell', command: 'npm run deploy' };
    const intent = { declaredGoal: 'late folder fixture', actHash: computeActContentHash(act)! };
    const source = await recordAction('late_folder', { ...intent, decision: 'require_approval' });
    await scopedDb!`
      UPDATE guard_decisions SET context = (context::jsonb || '{"cwd":"/repo/a"}'::jsonb)::text WHERE id = ${source.decisionId}
    `;
    const select = async (cwd: string | undefined, actionId?: string) => {
      const acc = newAccumulator();
      acc.highestDecision = 'require_approval';
      await applyOperatorApprovalGrant({
        orgId: source.orgId, sql: scopedDb as unknown as GuardSql,
        context: {
          ...(actionId && { action_id: actionId }), agent_id: source.agentId, action_type: source.actionType,
          declared_goal: source.declaredGoal, act, ...(cwd && { cwd }),
          _execution_principal_id: source.principalId, client_capabilities: ['execution_claims'],
        },
      }, acc);
      return acc.executionAuthorization?.id;
    };

    await approve(source, 60);
    expect(await select('/repo/a')).toBe(source.actionId);
    expect(await select('/repo/b')).toBeUndefined();
    expect(await select(undefined)).toBeUndefined();
    // The approved request itself needs no folder check.
    expect(await select(undefined, source.actionId)).toBe(source.actionId);
    await approve(source, 24 * 60 + 1);
    expect(await select('/repo/a')).toBeUndefined();
  });

  it('keeps a source approval bound to its reviewed row after restrictive policy is removed', async () => {
    const act = { kind: 'http', request: { method: 'GET', url: 'https://example.test/' } };
    const sameIntent = { declaredGoal: 'bound review fixture', actHash: computeActContentHash(act)! };
    const source = await recordAction('bound_review_source', { ...sameIntent, decision: 'require_approval' });
    await scopedDb!`
      UPDATE guard_decisions
      SET context = (context::jsonb || '{"_durable_review_scope":"reviewed-scope"}'::jsonb)::text
      WHERE id = ${source.decisionId} AND org_id = ${source.orgId}
    `;
    await approve(source);
    const retry = await recordAction('bound_review_retry', {
      ...sameIntent, authority: { kind: 'operator', id: source.actionId },
    });
    async function selectApproval(actionId: string) {
      const acc = newAccumulator();
      acc.highestDecision = 'require_approval';
      await applyOperatorApprovalGrant({
        orgId: source.orgId, sql: scopedDb as unknown as GuardSql,
        context: {
          action_id: actionId, agent_id: source.agentId, action_type: source.actionType,
          declared_goal: source.declaredGoal, act,
          _execution_principal_id: source.principalId, client_capabilities: ['execution_claims'],
        },
      }, acc);
      return acc.executionAuthorization;
    }

    expect(await selectApproval(retry.actionId)).toBeUndefined();
    expect(await claim(retry)).toBeNull();
    const [unspent] = await scopedDb!`
      SELECT approval_grant_used_at FROM action_records WHERE action_id = ${source.actionId}
    `;
    expect(unspent?.approval_grant_used_at).toBeNull();

    expect(await selectApproval(source.actionId)).toEqual({ kind: 'operator', id: source.actionId });
    const self = await addDecision(source, { authority: 'self' });
    expect(await claim(self)).toMatchObject({ action_id: source.actionId });
  });

  it('lets another call use a strictly reviewed approval only under the same review', async () => {
    const act = { kind: 'shell', command: 'npm run publish-fixture' };
    const intent = { declaredGoal: 'same review fixture', actHash: computeActContentHash(act)! };
    const stamp = (f: ActionFixture, extra: Record<string, unknown>) => scopedDb!`
      UPDATE guard_decisions SET context = (context::jsonb || ${JSON.stringify(extra)}::text::jsonb)::text WHERE id = ${f.decisionId}
    `;
    const reviewed = async (suffix: string, extra: Record<string, unknown> = {}, minutesAgo = 5 * 60, options: ActionOptions = {}) => {
      const source = await recordAction(suffix, { ...intent, decision: 'require_approval', ...options });
      await stamp(source, { _durable_review_scope: 'scope-a', cwd: '/repo/a', ...extra });
      await approve(source, minutesAgo);
      return source;
    };
    const select = async (source: ActionFixture, extra: Record<string, unknown> = {}) => {
      const acc = newAccumulator();
      acc.highestDecision = 'require_approval';
      await applyOperatorApprovalGrant({
        orgId: source.orgId, sql: scopedDb as unknown as GuardSql,
        context: {
          agent_id: source.agentId, action_type: source.actionType, declared_goal: source.declaredGoal, act,
          cwd: '/repo/a', _durable_review_scope: 'scope-a', _strict_approval_action_id: source.actionId,
          _execution_principal_id: source.principalId, client_capabilities: ['execution_claims'], ...extra,
        },
      }, acc);
      return acc.executionAuthorization?.id;
    };
    const claimWith = async (source: ActionFixture, scope: string | null, overrides = {}) => {
      const retry = await recordAction('same_review_retry', { ...intent, authority: { kind: 'operator', id: source.actionId } });
      if (scope) await stamp(retry, { _durable_review_scope: scope });
      return claim(retry, overrides);
    };

    const source = await reviewed('same_review');
    expect(await select(source)).toBe(source.actionId);
    expect(await select(source, { _durable_review_scope: 'scope-b' })).toBeUndefined();
    expect(await select(source, { _durable_review_scope: undefined })).toBeUndefined();
    expect(await select(source, { _durable_approval_context_digest: 'parked' })).toBeUndefined();
    expect(await select(source, { cwd: '/repo/b' })).toBeUndefined();
    expect(await select(source, { act: { ...act, command: 'npm run other' } })).toBeUndefined();
    // Neither a changed review nor a call without one reaches the approval at the claim.
    expect(await claimWith(source, 'scope-b')).toBeNull();
    expect(await claimWith(source, null)).toBeNull();
    const races = await Promise.all(Array.from({ length: 5 }, () => claimWith(source, 'scope-a')));
    expect(races.filter((result) => result !== null)).toHaveLength(1);
    expect(await select(source)).toBeUndefined();

    // The folder counts from the first minute, not only in the long window.
    const fresh = await reviewed('same_review_fresh', {}, 1);
    expect(await select(fresh, { cwd: '/repo/b' })).toBeUndefined();
    const old = await reviewed('same_review_old', {}, 24 * 60 + 1);
    expect(await select(old)).toBeUndefined();
    expect(await claimWith(old, 'scope-a')).toBeNull();
    // So does the folder of an act that is not a shell command.
    const statement = { kind: 'sql', statement: 'select 1' };
    const query = await reviewed('same_review_sql', {}, 1, { actHash: computeActContentHash(statement)! });
    expect(await select(query, { act: statement, cwd: '/repo/b' })).toBeUndefined();
    expect(await select(query, { act: statement, cwd: undefined })).toBeUndefined();
    expect(await select(query, { act: statement })).toBe(query.actionId);
    // A file approval covers its own row and no other call.
    const write = { kind: 'file', file: { path: 'notes.md' } };
    const file = await reviewed('same_review_file', {}, 1, { actHash: computeActContentHash(write)! });
    expect(await select(file, { act: write })).toBeUndefined();
    expect(await select(file, { act: write, action_id: file.actionId })).toBe(file.actionId);
    // An approval from before the strict rule does not cover a strict call.
    const earlier = await reviewed('same_review_earlier', { _durable_review_scope: null }, 1);
    expect(await select(earlier)).toBeUndefined();
    // A verified agent's approval stays with a verified agent.
    const verified = await reviewed('same_review_verified', {}, 1, { identityVerified: true });
    expect(await select(verified)).toBeUndefined();
    expect(await claimWith(verified, 'scope-a')).toBeNull();
    expect(await select(verified, { verification_status: 'verified' })).toBe(verified.actionId);
    expect(await claimWith(verified, 'scope-a', { identityVerified: true })).not.toBeNull();
  });

  it('consumes one live plan step once and rejects expired or revoked plans', async () => {
    const live = await createPlanGrant('live');
    const targets = await Promise.all([
      recordAction('plan_target_a', { authority: { kind: 'plan', id: live.stepId } }),
      recordAction('plan_target_b', { authority: { kind: 'plan', id: live.stepId } }),
    ]);
    const results = await Promise.all(targets.map((target) => claim(target)));
    expect(results.filter((result) => result !== null)).toHaveLength(1);
    const [consumed] = await scopedDb!`
      SELECT grant_used_at, matched_action_id FROM plan_authorization_steps WHERE step_id = ${live.stepId}
    `;
    expect(consumed?.grant_used_at).not.toBeNull();
    expect(targets.map((target) => target.actionId)).toContain(consumed?.matched_action_id);

    const expired = await createPlanGrant('expired', 'approved', new Date(Date.now() - 60_000));
    const expiredTarget = await recordAction('plan_expired', { authority: { kind: 'plan', id: expired.stepId } });
    expect(await claim(expiredTarget)).toBeNull();

    const revoked = await createPlanGrant('revoked', 'revoked');
    const revokedTarget = await recordAction('plan_revoked', { authority: { kind: 'plan', id: revoked.stepId } });
    expect(await claim(revokedTarget)).toBeNull();
    const inactive = await scopedDb!`
      SELECT step_id, grant_used_at FROM plan_authorization_steps
      WHERE step_id IN (${expired.stepId}, ${revoked.stepId})
    `;
    expect(inactive).toHaveLength(2);
    expect(inactive.every((step) => step.grant_used_at === null)).toBe(true);
  });

  it('gives the run of an approved request without a protocol to one caller', async () => {
    const take = (a: ActionFixture, principalId = a.principalId) => claimRecordedApproval(claimSql, {
      orgId: a.orgId, actionId: a.actionId, principalId, attemptId: randomUUID(),
    });
    const asked = await recordAction('asked', { executionProtocol: null });
    expect((await take(asked)).refusal).toBe('not_approved');
    // Hours pass between the answer and the call that picks it up.
    await approve(asked, 6 * 60);
    expect((await take(asked, 'key_other')).refusal).toBe('other_principal');
    const results = await Promise.all(Array.from({ length: 12 }, () => take(asked)));
    expect(results.filter((r) => r.refusal === null)).toHaveLength(1);
    expect(results.filter((r) => r.refusal === 'already_used')).toHaveLength(11);
    const [row] = await scopedDb!`SELECT execution_attempt_id, execution_claimed_at, approval_grant_used_at FROM action_records WHERE action_id = ${asked.actionId}`;
    expect(row!.execution_attempt_id).toBeTruthy();
    expect(row!.execution_claimed_at).toBeTruthy();
    expect(row!.approval_grant_used_at).toBeTruthy();

    const finished = await recordAction('asked_done', { executionProtocol: null });
    await approve(finished);
    await scopedDb!`UPDATE action_records SET status = 'completed', outcome_status = 'completed' WHERE action_id = ${finished.actionId}`;
    expect((await take(finished)).refusal).toBe('already_used');

    // A record with a protocol is claimed by its own call.
    const own = await recordAction('own_claim', { authority: 'self' });
    await approve(own);
    expect((await take(own)).refusal).toBe('claimed_by_the_call');
    expect(await claim(own)).not.toBeNull();
    expect((await take({ ...asked, actionId: 'act_missing' })).refusal).toBe('not_found');

    // A legacy row names no creator. An imported one arrives with its approval used.
    const legacy = await recordAction('legacy', { executionProtocol: null });
    await approve(legacy);
    await scopedDb!`UPDATE action_records SET created_by = NULL WHERE action_id = ${legacy.actionId}`;
    expect((await take(legacy)).refusal).toBeNull();
    const imported = await recordAction('imported', { executionProtocol: null });
    await approve(imported);
    await scopedDb!`UPDATE action_records SET approval_grant_used_at = NOW() WHERE action_id = ${imported.actionId}`;
    expect((await take(imported)).refusal).toBe('already_used');
  });

  it('rejects a fresh containment requirement for a direct action and accepts the original containment target', async () => {
    const direct = await recordAction('direct_allow');
    const freshContained = await addDecision(direct, {
      decision: 'allow_contained',
      decisionContainmentRef: 'dashclaw/contained-fresh',
    });
    expect(await claim(freshContained)).toBeNull();

    const contained = await recordAction('contained_original', {
      decision: 'allow_contained',
      decisionContainmentRef: 'dashclaw/contained-original',
      containmentStatus: 'contained',
      containmentRef: 'dashclaw/contained-original',
    });
    expect(await claim(contained)).not.toBeNull();
  });
});
