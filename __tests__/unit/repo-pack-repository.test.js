import { beforeEach, describe, expect, it } from 'vitest';
import { createSqlMock } from '../helpers.js';
import {
  MAX_OPEN_PROPOSALS_PER_ORG,
  ROOT_HASH_RE,
  _resetRepoPackTableCheck,
  describeSender,
  getRepoPackProposal,
  listRepoPackProposals,
  setRepoPackProposalChoices,
  setRepoPackProposalStatus,
  upsertRepoPackProposal,
} from '@/lib/repositories/repo-pack.repository';

const HASH = '0123456789abcdef';
const ROW = {
  id: 'rpp_1', org_id: 'org_1', root_hash: HASH, repo_name: 'shop', status: 'proposed', digest_hash: 'd',
  proposal: { pack_hash: 'p' }, generated_at: '2026-12-29T10:00:00.000Z', decided_at: null, decided_by: null,
};

/** The one statement that is not the CREATE TABLE / INDEX guard. */
const main = (sql) => sql.queryCalls.filter((c) => !/CREATE (TABLE|INDEX|UNIQUE)/i.test(c.text)).at(-1);

/** Answers the last statement with `rows`, and every table check with nothing. */
function sqlReturning(rows) {
  const sql = createSqlMock();
  const calls = sql.queryCalls;
  sql.query = async (text, params = []) => {
    calls.push({ text, params });
    return /CREATE /i.test(text) ? [] : rows;
  };
  return sql;
}

beforeEach(() => _resetRepoPackTableCheck());

describe('repo-pack.repository', () => {
  it('stores one row per org and checkout, and keeps the verdict only while the rows are the same', async () => {
    const sql = sqlReturning([ROW]);
    const row = await upsertRepoPackProposal(sql, 'org_1', {
      rootHash: HASH, repoName: 'shop', digestHash: 'd', proposal: { pack_hash: 'p' }, generatedAt: ROW.generated_at,
    });
    expect(row).toMatchObject({ root_hash: HASH, status: 'proposed', proposal: { pack_hash: 'p' } });
    const call = sql.queryCalls.find((c) => /INSERT INTO repo_pack_proposals/.test(c.text));
    expect(call.text).toMatch(/ON CONFLICT \(org_id, root_hash\)/);
    expect(call.text).toMatch(/pack_hash/);
    // ::jsonb alone stores a JSON string under the local driver, and the
    // pack_hash comparison above then never matches.
    expect(call.text).toContain('::text::jsonb');
    expect(call.params).toContain('org_1');
    expect(call.params).toContain(HASH);
    // The prune that follows only ever looks at the same org.
    expect(main(sql).text).toMatch(/DELETE FROM repo_pack_proposals\s+WHERE org_id = \$1/);
    expect(main(sql).params).toEqual(['org_1', MAX_OPEN_PROPOSALS_PER_ORG]);
  });

  it('pushes out only proposals nobody has answered, the oldest first', async () => {
    const sql = sqlReturning([ROW]);
    await upsertRepoPackProposal(sql, 'org_1', {
      rootHash: HASH, repoName: 'shop', digestHash: 'd', proposal: { pack_hash: 'p' }, generatedAt: ROW.generated_at,
    });
    const prune = main(sql).text;
    // The newest ones are skipped, so what is left to delete is the oldest.
    expect(prune).toMatch(/ORDER BY generated_at DESC, id DESC OFFSET \$2/);
    const spared = /AND NOT \(([\s\S]*?)\)\s+ORDER BY/.exec(prune)[1];
    expect(spared).toContain("status <> 'proposed'");
    expect(spared).toContain('decided_at IS NOT NULL');
    expect(spared).toContain("proposal->'choices'");
    expect(spared).toContain("proposal->>'answered'");
    // A changed digest re-opens the verdict. The mark that there was one stays,
    // or a member could re-open a row first and push it out after.
    const upsert = sql.queryCalls.find((c) => /INSERT INTO repo_pack_proposals/.test(c.text)).text;
    expect(upsert).toMatch(/proposal = EXCLUDED\.proposal \|\| CASE\s+WHEN repo_pack_proposals\.status <> 'proposed' OR repo_pack_proposals\.proposal->>'answered' = 'true'\s+THEN '\{"answered": true\}'::jsonb/);
  });

  it('every read and write is scoped to the org', async () => {
    const sql = sqlReturning([ROW]);
    expect(await listRepoPackProposals(sql, 'org_1')).toHaveLength(1);
    expect(main(sql).text).toMatch(/WHERE org_id = \$1/);
    expect(main(sql).params[0]).toBe('org_1');
    expect((await getRepoPackProposal(sql, 'org_1', HASH)).id).toBe('rpp_1');
    expect(main(sql).params).toEqual(['org_1', HASH]);
    await setRepoPackProposalStatus(sql, 'org_1', HASH, { status: 'dismissed', decidedBy: 'usr_1', whilePackHash: 'p' });
    // A verdict lands on the rows it was given for, or nowhere.
    expect(main(sql).text).toMatch(/WHERE org_id = \$1 AND root_hash = \$2 AND proposal->>'pack_hash' = \$5::text/);
    expect(main(sql).params).toEqual(['org_1', HASH, 'dismissed', 'usr_1', 'p']);
  });

  it('saves a choice only on the rows it was made on, and re-opens the verdict only when the rows change', async () => {
    const sql = sqlReturning([ROW]);
    const row = await setRepoPackProposalChoices(sql, 'org_1', HASH, { choices: { ship_pushes: 'record' }, packHash: 'new', whilePackHash: 'old' });
    expect(row.id).toBe('rpp_1');
    const { text, params } = main(sql);
    expect(text).toMatch(/UPDATE repo_pack_proposals/);
    expect(text).toMatch(/WHERE org_id = \$1 AND root_hash = \$2 AND proposal->>'pack_hash' = \$5/);
    expect(text).toMatch(/status = CASE WHEN \$4::text = \$5::text THEN status ELSE 'proposed' END/);
    expect(params).toEqual(['org_1', HASH, JSON.stringify({ choices: { ship_pushes: 'record' }, pack_hash: 'new' }), 'new', 'old']);
    expect(await setRepoPackProposalChoices(sqlReturning([]), 'org_1', HASH, { choices: {}, packHash: 'a', whilePackHash: 'b' })).toBeNull();
  });

  it('answers null when the org holds no proposal for that checkout', async () => {
    const sql = sqlReturning([]);
    expect(await getRepoPackProposal(sql, 'org_1', HASH)).toBeNull();
    expect(await setRepoPackProposalStatus(sql, 'org_1', HASH, { status: 'applied', decidedBy: null, whilePackHash: 'p' })).toBeNull();
  });

  it('looks up a sender inside the org only, and never fails on one it does not know', async () => {
    const sql = sqlReturning([{ label: '', key_prefix: 'dc_live_ab' }]);
    expect(await describeSender(sql, 'org_1', 'key_1')).toEqual({ id: 'key_1', kind: 'key', name: 'dc_live_ab' });
    expect(main(sql).text).toMatch(/WHERE id = \$1 AND org_id = \$2/);
    expect(main(sql).params).toEqual(['key_1', 'org_1']);
    expect(await describeSender(sqlReturning([]), 'org_1', 'key_x')).toEqual({ id: 'key_x', kind: 'unknown', name: null });
    expect(await describeSender(sqlReturning([]), 'org_1', 'operator')).toEqual({ id: 'operator', kind: 'operator', name: null });
  });

  it('reads a proposal column that arrives as text', async () => {
    const sql = sqlReturning([{ ...ROW, proposal: JSON.stringify({ pack_hash: 'p' }) }]);
    expect((await getRepoPackProposal(sql, 'org_1', HASH)).proposal).toEqual({ pack_hash: 'p' });
  });

  it('accepts only the collector\'s own checkout id shape', () => {
    expect(ROOT_HASH_RE.test(HASH)).toBe(true);
    for (const bad of ['', 'ABCDEF0123456789', `${HASH}0`, '../../etc/passwd']) expect(ROOT_HASH_RE.test(bad)).toBe(false);
  });
});
