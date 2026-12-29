import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeRequest } from '../helpers.js';

// The three routes that carry a repository pack, end to end over an in-memory
// policy ledger and proposal store: the real validator, generator, replay and
// import plan run; only the database is replaced.
const db = vi.hoisted(() => ({ policies: [], proposals: new Map(), seq: 0 }));

vi.mock('@/lib/db.js', () => ({ getSql: () => Object.assign(async () => [], { query: async () => [] }) }));
vi.mock('@/lib/repositories/guardrails.repository.js', () => ({
  getAllPolicies: vi.fn(async () => db.policies.map((p) => ({ ...p }))),
  getActivePolicies: vi.fn(async () => db.policies.filter((p) => p.active === 1).map((p) => ({ ...p }))),
  findPolicyByName: vi.fn(async (_sql, _org, name) => db.policies.filter((p) => p.name === name)),
  insertPolicy: vi.fn(async (_sql, _org, { id, name, policyType, rules }) => {
    const row = { id, name, policy_type: policyType, rules, active: 1 };
    db.policies.push(row);
    return row;
  }),
  reactivateModePolicy: vi.fn(async (_sql, _org, id, { policyType, rules }) => {
    const row = db.policies.find((p) => p.id === id);
    Object.assign(row, { policy_type: policyType, rules, active: 1 });
    return row;
  }),
}));
vi.mock('@/lib/repositories/repo-pack.repository', async (original) => ({
  ...(await original()),
  upsertRepoPackProposal: vi.fn(async (_sql, org, p) => {
    const key = `${org}/${p.rootHash}`;
    const old = db.proposals.get(key);
    const keep = old && old.proposal.pack_hash === p.proposal.pack_hash;
    const row = {
      id: 'rpp_1', org_id: org, root_hash: p.rootHash, repo_name: p.repoName, digest_hash: p.digestHash,
      proposal: JSON.parse(JSON.stringify(p.proposal)), generated_at: p.generatedAt,
      status: keep ? old.status : 'proposed', decided_at: keep ? old.decided_at : null, decided_by: null,
    };
    db.proposals.set(key, row);
    return row;
  }),
  getRepoPackProposal: vi.fn(async (_sql, org, hash) => db.proposals.get(`${org}/${hash}`) ?? null),
  listRepoPackProposals: vi.fn(async (_sql, org) => [...db.proposals.values()].filter((r) => r.org_id === org)),
  setRepoPackProposalStatus: vi.fn(async (_sql, org, hash, status) => {
    const row = db.proposals.get(`${org}/${hash}`);
    if (!row) return null;
    Object.assign(row, { status, decided_at: status === 'proposed' ? null : '2026-12-29T10:00:00.000Z' });
    return row;
  }),
}));

import { POST as generate } from '@/api/policies/generate/route';
import { POST as importPack } from '@/api/policies/import/route';
import { GET as templates } from '@/api/policies/templates/route';
import { insertPolicy, reactivateModePolicy } from '@/lib/repositories/guardrails.repository.js';

const HASH = '0123456789abcdef';
const ROOT = '/home/dev/shop';

function digest(over = {}, scripts = { deploy: 'vercel deploy --prod' }) {
  return {
    version: 1,
    collected_at: '2026-12-29T10:00:00Z',
    repo: { name: 'shop', root_hash: HASH },
    git: { is_repo: true, default_branch: 'main', current_branch: 'main', branches: ['main'], remotes: [], tags: [] },
    tree: { tracked_top: ['package.json', 'src'], tracked_dirs: ['src'], tracked_count: 12, untracked_present: [{ path: '.env', dir: false, files: 1, bytes: 80 }] },
    files: [{ path: 'package.json', content: JSON.stringify({ name: 'shop', scripts }), truncated: false }],
    env_files: [{ path: '.env', tracked: false, vars: [{ key: 'STRIPE_SECRET_KEY', shape: 'secret' }] }],
    ...over,
  };
}

const shell = (command) => ({
  action_type: 'shell', declared_goal: command, tool: { name: 'Bash' }, act: { kind: 'shell', command },
  intel: { workspace: { root: ROOT, id: HASH, cwd: ROOT, home: '/home/dev', branch: 'main' } },
});

const headers = (role) => ({ 'x-org-id': 'org_1', 'x-org-role': role, 'x-user-id': 'usr_1' });
const call = async (route, path, body, role = 'admin', extra = {}) => {
  const res = await route(makeRequest(`http://localhost/api/policies/${path}`, { headers: { ...headers(role), ...extra }, body }));
  return { status: res.status, body: await res.json() };
};
const send = (body, role, extra) => call(generate, 'generate', body, role, extra);
const apply = (pack, role) => call(importPack, 'import', { repo_pack: { root_hash: pack.repo.root_hash, policies: pack.policies } }, role);

const own = (name) => db.policies.find((p) => p.name === name);
const filler = (n) => ({
  id: `gp_f${n}`, name: `Filler ${n}`, policy_type: 'require_approval', active: 1,
  rules: JSON.stringify({ action_types: [`x${n}`], action: 'require_approval', short_list: true }),
});

beforeEach(() => {
  vi.clearAllMocks();
  db.policies = [];
  db.proposals.clear();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('POST /api/policies/generate { repo_digest }', () => {
  it('stores a proposal a member may send, and never writes a policy', async () => {
    const res = await send({ repo_digest: digest(), replay_bodies: [shell('npm run deploy'), shell('git status')] }, 'member');
    expect(res.status).toBe(200);
    const pack = res.body.repo_pack;
    expect(pack).toMatchObject({ repo: { name: 'shop', root_hash: HASH }, status: 'proposed' });
    expect(pack.policies.length).toBeGreaterThan(0);
    expect(pack.lines.length).toBeGreaterThan(0);
    expect(pack.replay).toMatchObject({ calls: 2, interrupts_now: 0, interrupts_with_pack: 1 });
    expect(pack.replay.stopped).toHaveLength(1);
    expect(pack.replay.stopped[0]).toMatchObject({ text: 'npm run deploy', stopped_now: false });
    expect(pack.replay.stopped[0].reason).not.toBe('');
    expect(insertPolicy).not.toHaveBeenCalled();
    expect(reactivateModePolicy).not.toHaveBeenCalled();
    expect(db.policies).toEqual([]);
  });

  it('keeps at most 30 stopped calls, clipped to 300 characters, with a token on the command line removed', async () => {
    const token = `ghp_${'a1B2'.repeat(9)}`;
    const bodies = [shell(`GH_TOKEN=${token} npm run deploy -- ${'x'.repeat(600)}`), ...Array.from({ length: 40 }, () => shell('npm run deploy'))];
    const { body } = await send({ repo_digest: digest(), replay_bodies: bodies });
    expect(body.repo_pack.replay.interrupts_with_pack).toBe(41);
    expect(body.repo_pack.replay.stopped).toHaveLength(30);
    expect(body.repo_pack.replay.stopped[0].text.length).toBeLessThanOrEqual(300);
    expect(JSON.stringify([...db.proposals.values()])).not.toContain(token);
  });

  it('says there was nothing to replay when no calls were sent', async () => {
    const { status, body } = await send({ repo_digest: digest() });
    expect(status).toBe(200);
    expect(body.repo_pack.replay).toEqual({ calls: 0, interrupts_now: 0, interrupts_with_pack: 0, stopped: [] });
  });

  it('refuses a digest of another version, a bad shape and an oversized body', async () => {
    expect((await send({ repo_digest: { ...digest(), version: 2 } })).status).toBe(400);
    expect((await send({ repo_digest: 'x' })).status).toBe(400);
    const bad = await send({ repo_digest: digest({ repo: { name: '', root_hash: '../x' }, files: [{ path: 1 }] }) });
    expect(bad.status).toBe(400);
    expect(bad.body.details).toHaveLength(3);
    expect((await send({ repo_digest: digest(), replay_bodies: 'x' })).status).toBe(400);
    expect((await send({ repo_digest: digest() }, 'member', { 'content-length': String(3 * 1024 * 1024) })).status).toBe(413);
    expect((await send({ repo_digest: digest({ files: [{ path: 'a', content: 'x'.repeat(2 * 1024 * 1024) }] }) })).status).toBe(413);
    expect(db.proposals.size).toBe(0);
  });
});

describe('POST /api/policies/generate { repo_pack } (Not now, Show it again)', () => {
  it('is the owner\'s: a member is refused, and applied is not reachable from here', async () => {
    await send({ repo_digest: digest() });
    expect((await send({ repo_pack: { root_hash: HASH, status: 'dismissed' } }, 'member')).status).toBe(403);
    expect((await send({ repo_pack: { root_hash: HASH, status: 'applied' } })).status).toBe(400);
    expect((await send({ repo_pack: { root_hash: 'nope', status: 'dismissed' } })).status).toBe(400);
    expect((await send({ repo_pack: { root_hash: 'f'.repeat(16), status: 'dismissed' } })).status).toBe(404);
    expect((await send({ repo_pack: { root_hash: HASH, status: 'dismissed' } })).body.repo_pack.status).toBe('dismissed');
    expect((await send({ repo_pack: { root_hash: HASH, status: 'proposed' } })).body.repo_pack.status).toBe('proposed');
  });
});

describe('POST /api/policies/import { repo_pack } (Turn on this pack)', () => {
  it('needs an admin and a stored proposal with these very rows', async () => {
    const { body: { repo_pack: pack } } = await send({ repo_digest: digest() });
    expect((await apply(pack, 'member')).status).toBe(403);
    expect((await apply({ ...pack, repo: { root_hash: 'f'.repeat(16) }, policies: pack.policies.filter((p) => !p.rules._repo) })).status).toBe(404);
    const edited = await apply({ ...pack, policies: pack.policies.slice(1) });
    expect(edited.status).toBe(409);
    expect(edited.body.code).toBe('STALE_REPO_PACK');
    expect((await apply({ ...pack, policies: [{ name: 'x', policy_type: 'nope', rules: {} }] })).status).toBe(400);
    expect(db.policies).toEqual([]);
    expect(db.proposals.get(`org_1/${HASH}`).status).toBe('proposed');
  });

  it('creates the rows, then rewrites its own rows in place when the repository changed', async () => {
    const first = (await send({ repo_digest: digest() })).body.repo_pack;
    const on = await apply(first);
    expect(on.status).toBe(201);
    expect(on.body.repo_pack.status).toBe('applied');
    expect(on.body.added).toHaveLength(first.policies.length);
    expect(on.body.errors).toEqual([]);
    const ship = first.policies.find((p) => JSON.stringify(p.rules).includes('npm run deploy'));
    const { id } = own(ship.name);

    // The same rows again: the verdict stands and a second click writes nothing.
    const again = (await send({ repo_digest: digest() })).body.repo_pack;
    expect(again.status).toBe('applied');
    vi.mocked(insertPolicy).mockClear();
    expect((await apply(again)).body).toMatchObject({ added: [], updated: [] });
    expect(insertPolicy).not.toHaveBeenCalled();

    // A new ship command: back to proposed, nothing changed until the click.
    const next = (await send({ repo_digest: digest({}, { deploy: 'vercel deploy --prod', 'deploy:eu': 'vercel deploy --prod --regions fra1' }) })).body.repo_pack;
    expect(next.status).toBe('proposed');
    expect(own(ship.name).rules).not.toContain('deploy:eu');
    const change = next.changes.changes.find((c) => c.name === ship.name);
    expect(change).toMatchObject({ change: 'update', id });
    expect(change.added.join()).toContain('deploy:eu');
    const second = await apply(next);
    expect(second.body.updated).toContain(ship.name);
    expect(second.body.added).toEqual([]);
    expect(own(ship.name)).toMatchObject({ id, active: 1 });
    expect(own(ship.name).rules).toContain('deploy:eu');
  });

  it('leaves a line of the same name that this repository did not write, on or off', async () => {
    const pack = (await send({ repo_digest: digest() })).body.repo_pack;
    const [a, b] = pack.policies.filter((p) => !p.rules._repo);
    db.policies.push(
      { id: 'gp_a', name: a.name, policy_type: a.policy_type, rules: '{"mine":true}', active: 1 },
      { id: 'gp_b', name: b.name, policy_type: b.policy_type, rules: '{"mine":true}', active: 0 },
    );
    const { body } = await apply(pack);
    expect(body.kept).toEqual([a.name]);
    expect(body.kept_off).toEqual([b.name]);
    expect(own(a.name).rules).toBe('{"mine":true}');
    expect(own(b.name)).toMatchObject({ rules: '{"mine":true}', active: 0 });
  });

  it('writes nothing when the Short List is full, and names what to turn off', async () => {
    db.policies = Array.from({ length: 9 }, (_, i) => filler(i));
    const pack = (await send({ repo_digest: digest() })).body.repo_pack;
    expect(pack.changes.slots.over_by).toBeGreaterThan(0);
    const res = await apply(pack);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('SHORT_LIST_FULL');
    expect(res.body.over_by).toBe(pack.changes.slots.over_by);
    expect(res.body.error).toContain('"Filler 0"');
    expect(res.body.turn_off_candidates).toContainEqual({ id: 'gp_f0', name: 'Filler 0' });
    expect(db.policies).toHaveLength(9);
    expect(db.proposals.get(`org_1/${HASH}`).status).toBe('proposed');
  });

  it('gives a second checkout of the same repository its own lines instead of skipping them', async () => {
    const other = 'fedcba9876543210';
    const mine = (await send({ repo_digest: digest() })).body.repo_pack;
    await apply(mine);
    // Make room, as the owner would: the default lines are not needed twice.
    for (const p of db.policies) if (!JSON.parse(p.rules)._repo) p.active = 0;
    const theirs = (await send({ repo_digest: digest({ repo: { name: 'shop', root_hash: other } }) })).body.repo_pack;
    const res = await apply(theirs);
    expect(res.status).toBe(201);
    const ownRows = theirs.policies.filter((p) => p.rules._repo);
    expect(res.body.added).toEqual(expect.arrayContaining(ownRows.map((p) => `${p.name} (fedcba)`)));
    for (const p of ownRows) expect(JSON.parse(own(p.name).rules)._repo).toBe(HASH);
    // And a rewrite of the second one finds its own rows again.
    const again = (await send({ repo_digest: digest({ repo: { name: 'shop', root_hash: other } }) })).body.repo_pack;
    expect(again.changes.changes.filter((c) => c.change === 'add')).toEqual([]);
  });

  it('reports a line the pack no longer has, and leaves it on', async () => {
    const first = (await send({ repo_digest: digest() })).body.repo_pack;
    await apply(first);
    const next = (await send({ repo_digest: digest({}, { test: 'vitest' }) })).body.repo_pack;
    const gone = first.policies.filter((p) => p.rules._repo && !next.policies.some((q) => q.name === p.name));
    expect(gone.length).toBeGreaterThan(0);
    const { body } = await apply(next);
    expect(body.stale).toEqual(gone.map((p) => p.name));
    for (const p of gone) expect(own(p.name).active).toBe(1);
  });
});

describe('GET /api/policies/templates', () => {
  const get = async (extra = {}) => (await templates(makeRequest('http://localhost/api/policies/templates', { headers: { ...headers('member'), ...extra } }))).json();

  it('carries the org\'s repository packs beside the catalog', async () => {
    await send({ repo_digest: digest() });
    const data = await get();
    expect(data.templates.length).toBeGreaterThan(0);
    expect(data.repo_packs).toHaveLength(1);
    expect(data.repo_packs[0]).toMatchObject({ repo: { root_hash: HASH }, status: 'proposed' });
    expect((await get({ 'x-org-id': 'org_2' })).repo_packs).toEqual([]);
    expect((await get({ 'x-dashclaw-demo': '1' })).repo_packs).toEqual([]);
  });

  it('still answers with the catalog when the proposals cannot be read', async () => {
    const repo = await import('@/lib/repositories/repo-pack.repository');
    vi.mocked(repo.listRepoPackProposals).mockRejectedValueOnce(new Error('relation does not exist'));
    const data = await get();
    expect(data.templates.length).toBeGreaterThan(0);
    expect(data.repo_packs).toEqual([]);
  });
});
