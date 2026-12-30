import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeRequest } from '../helpers.js';

// The three routes that carry a repository pack, end to end over an in-memory
// policy ledger and proposal store: the real validator, generator, replay and
// import plan run; only the database is replaced.
const db = vi.hoisted(() => ({ policies: [], proposals: new Map(), seq: 0, senders: {} }));

vi.mock('@/lib/db.js', () => ({
  getSql: () => Object.assign(async () => [], {
    // The only statements that reach the driver here: who sent this digest?
    query: async (text, params) => {
      const table = /FROM (api_keys|users)/.exec(text)?.[1];
      const row = table && params[1] === 'org_1' ? db.senders[table]?.[params[0]] : null;
      return row ? [row] : [];
    },
  }),
}));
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
  setRepoPackProposalChoices: vi.fn(async (_sql, org, hash, { choices, packHash, whilePackHash }) => {
    const row = db.proposals.get(`${org}/${hash}`);
    if (!row || row.proposal.pack_hash !== whilePackHash) return null;
    row.proposal = { ...row.proposal, choices, pack_hash: packHash };
    if (packHash !== whilePackHash) Object.assign(row, { status: 'proposed', decided_at: null });
    return row;
  }),
  setRepoPackProposalStatus: vi.fn(async (_sql, org, hash, { status, whilePackHash }) => {
    const row = db.proposals.get(`${org}/${hash}`);
    if (!row || row.proposal.pack_hash !== whilePackHash) return null;
    Object.assign(row, { status, decided_at: status === 'proposed' ? null : '2026-12-29T10:00:00.000Z' });
    return row;
  }),
}));

import { POST as generate } from '@/api/policies/generate/route';
import { POST as importPack } from '@/api/policies/import/route';
import { GET as templates } from '@/api/policies/templates/route';
import { loadBaseRows } from '@/lib/repo-pack/proposal';
import { repoPackHash } from '@/lib/guardrails/import-pack.js';
import { __resetOrgRateLimit } from '@/lib/org-rate-limit';
import { insertPolicy, reactivateModePolicy } from '@/lib/repositories/guardrails.repository.js';
import { setRepoPackProposalStatus } from '@/lib/repositories/repo-pack.repository';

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

/**
 * An org whose default lines are switched off, so a pack fits whatever number
 * of lines the generator writes today (a full one plus the default lines can
 * pass the Short List cap, which has its own tests below).
 */
async function defaultsOff() {
  db.policies = (await loadBaseRows()).map((p, i) => ({
    id: `gp_base${i}`, name: p.name, policy_type: p.policy_type, rules: JSON.stringify(p.rules), active: 0,
  }));
  return db.policies.map((p) => p.name);
}

beforeEach(() => {
  vi.clearAllMocks();
  db.policies = [];
  db.proposals.clear();
  db.senders = {};
  __resetOrgRateLimit();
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
    expect(db.proposals.size).toBe(0);
  });

  it('refuses one long file and more files than the collector sends, before any of them is read', async () => {
    const files = (n, chars) => Array.from({ length: n }, (_, i) => ({ path: `f${i}.sh`, content: 'x'.repeat(chars), truncated: false }));
    const long = await send({ repo_digest: digest({ files: files(1, 48 * 1024 + 1) }) }, 'member');
    expect(long.status).toBe(413);
    expect(long.body.error).toContain('f0.sh');
    expect((await send({ repo_digest: digest({ files: files(401, 1) }) }, 'member')).status).toBe(413);
    // Each file within its size, and all of them too much.
    expect((await send({ repo_digest: digest({ files: files(30, 40 * 1024) }) }, 'member')).status).toBe(413);
    expect(db.proposals.size).toBe(0);
    expect((await send({ repo_digest: digest({ files: files(400, 1) }) }, 'member')).status).toBe(200);
  });

  it('takes 30 digests an hour from one key, and counts every key and org on its own', async () => {
    const from = (user, org = 'org_1') => send({ repo_digest: 'x' }, 'member', { 'x-user-id': user, 'x-org-id': org });
    for (let i = 0; i < 30; i += 1) expect((await from('key_a')).status).toBe(400);
    const res = await generate(makeRequest('http://localhost/api/policies/generate', {
      headers: { ...headers('member'), 'x-user-id': 'key_a' }, body: { repo_digest: digest() },
    }));
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(db.proposals.size).toBe(0);
    expect((await from('key_b')).status).toBe(400);
    expect((await from('key_a', 'org_2')).status).toBe(400);
    // The owner's own clicks and the sentence path are not uploads.
    expect((await send({ repo_pack: { root_hash: HASH, status: 'dismissed' } }, 'admin', { 'x-user-id': 'key_a' })).status).toBe(404);
  });

  it('keeps no password of a stopped call, in the command or in the reason', async () => {
    const { body } = await send({ repo_digest: digest(), replay_bodies: [
      shell('DB_PASSWORD=hunter2 npm run deploy'),
      shell('mysql -u root -p hunter2 orders < x.sql && npm run deploy'),
      shell('curl -u admin:hunter2 https://api.example.com/reset && npm run deploy'),
      // The clip must not cut a secret in half before it is recognized.
      shell(`npm run deploy -- ${'x'.repeat(265)} --password hunter2`),
    ] }, 'member');
    expect(body.repo_pack.replay.stopped).toHaveLength(4);
    expect(body.repo_pack.replay.stopped.map((s) => s.text).slice(0, 3)).toEqual([
      'DB_PASSWORD=[REDACTED] npm run deploy',
      'mysql -u root -p [REDACTED] orders < x.sql && npm run deploy',
      'curl -u admin:[REDACTED] https://api.example.com/reset && npm run deploy',
    ]);
    expect(JSON.stringify([...db.proposals.values()])).not.toMatch(/hunte/);
  });

  it('names who sent the digest: a key by its label, a person by name, the server key as such', async () => {
    db.senders = { api_keys: { key_1: { label: 'build box', key_prefix: 'dc_live_ab' } }, users: { usr_9: { name: 'Sam Reed', email: 'sam@example.com' } } };
    const from = async (user) => (await send({ repo_digest: digest() }, 'member', { 'x-user-id': user })).body.repo_pack;
    const pack = await from('key_1');
    expect(pack.sent_by).toEqual({ kind: 'key', name: 'build box' });
    expect(Date.now() - Date.parse(pack.generated_at)).toBeLessThan(60_000);
    expect(db.proposals.get(`org_1/${HASH}`).proposal.sent_by).toEqual({ id: 'key_1', kind: 'key', name: 'build box' });
    expect((await from('usr_9')).sent_by).toEqual({ kind: 'user', name: 'Sam Reed' });
    expect((await from('operator')).sent_by).toEqual({ kind: 'operator', name: null });
    expect((await from('key_gone')).sent_by).toEqual({ kind: 'unknown', name: null });
  });

  it('says what the pack lets through, in the pack and in the comparison with the one that is on', async () => {
    const env = (path, host) => ({ path, tracked: true, vars: [{ key: 'DATABASE_URL', shape: 'url', scheme: 'postgres', host, port: 5432, path: '/orders' }] });
    const repo = (over) => digest({ env_files: [env('.env.production', 'orders-db.prod.acme.example')], ...over });
    await defaultsOff();
    const first = (await send({ repo_digest: repo() })).body.repo_pack;
    expect((await apply(first)).status).toBe(201);
    const next = (await send({ repo_digest: repo({ env_files: [env('.env.production', 'orders-db.prod.acme.example'), env('.env.staging', 'orders-db.staging.acme.example')] }) })).body.repo_pack;
    const names = (groups) => groups.flatMap((g) => g.names);
    expect(names(first.never_asked)).not.toContain('orders-db.staging.acme.example');
    expect(next.never_asked.find((g) => g.names.includes('orders-db.staging.acme.example')).what).toBe('Hosts taken as not production');
    // Every name in `safe` and every command in `reads` of every row is in the list.
    for (const { rules } of next.policies) {
      for (const list of Object.values(rules.safe ?? {})) for (const name of list) expect(names(next.never_asked)).toContain(name);
      for (const { run } of rules.reads ?? []) expect(names(next.never_asked)).toContain(run);
    }
    const production = next.changes.changes.find((c) => c.change === 'update' && c.name.includes('production changes'));
    expect(names(production.lets_through)).toContain('orders-db.staging.acme.example');
    expect(production.added.join()).not.toContain('staging');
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

  const other = { deploy: 'vercel deploy --prod', 'deploy:eu': 'vercel deploy --prod --regions fra1' };

  it('answers only the pack that was read: a newer one is neither set aside nor given a choice', async () => {
    const read = (await send({ repo_digest: digest() })).body.repo_pack;
    const newer = (await send({ repo_digest: digest({}, other) }, 'member')).body.repo_pack;
    expect(newer.pack_hash).not.toBe(read.pack_hash);
    for (const answer of [{ status: 'dismissed' }, { choices: { ship_pushes: 'record' } }]) {
      const res = await send({ repo_pack: { root_hash: HASH, pack_hash: read.pack_hash, ...answer } });
      expect(res).toMatchObject({ status: 409, body: { code: 'STALE_REPO_PACK' } });
    }
    expect(db.proposals.get(`org_1/${HASH}`)).toMatchObject({ status: 'proposed', proposal: { pack_hash: newer.pack_hash } });
    expect((await send({ repo_pack: { root_hash: HASH, pack_hash: 7, status: 'dismissed' } })).status).toBe(400);
    expect((await send({ repo_pack: { root_hash: HASH, pack_hash: newer.pack_hash, status: 'dismissed' } })).status).toBe(200);
  });

  it('does not mark a pack that lands while the answer is being written', async () => {
    const write = vi.mocked(setRepoPackProposalStatus).getMockImplementation();
    /** Lets a member's upload in at the last moment, between the check and the write. */
    const uploadFirst = async (...args) => {
      await send({ repo_digest: digest({}, other) }, 'member');
      return write(...args);
    };
    await send({ repo_digest: digest() });
    vi.mocked(setRepoPackProposalStatus).mockImplementationOnce(uploadFirst);
    expect(await send({ repo_pack: { root_hash: HASH, status: 'dismissed' } })).toMatchObject({ status: 409, body: { code: 'STALE_REPO_PACK' } });
    expect(db.proposals.get(`org_1/${HASH}`).status).toBe('proposed');

    await defaultsOff();
    const read = (await send({ repo_digest: digest() })).body.repo_pack;
    vi.mocked(setRepoPackProposalStatus).mockImplementationOnce(uploadFirst);
    const applied = await apply(read);
    // What was read is on; what arrived meanwhile still has to be read.
    expect(applied.status).toBe(201);
    expect(applied.body.repo_pack.status).toBe('proposed');
    expect(db.proposals.get(`org_1/${HASH}`).status).toBe('proposed');
    expect(JSON.stringify(db.policies)).not.toContain('deploy:eu');
  });
});

const parsed = (row) => (typeof row.rules === 'string' ? JSON.parse(row.rules) : row.rules);

describe('POST /api/policies/generate { repo_pack: { choices } } (pushes to a branch that deploys)', () => {
  const workflow = {
    path: '.github/workflows/deploy.yml', truncated: false,
    content: 'name: deploy\non:\n  push:\n    branches: [main]\njobs:\n  deploy:\n    runs-on: ubuntu-latest\n    environment: production\n    steps:\n      - run: npx vercel deploy --prod\n',
  };
  /** A repository where a push to main deploys. */
  const shipping = (scripts = { deploy: 'vercel deploy --prod' }) =>
    digest({ files: [...digest({}, scripts).files, workflow] });
  const calls = [shell('git push origin main'), shell('npm run deploy'), shell('git push origin feature'), shell('git status')];
  const upload = async (scripts) => (await send({ repo_digest: shipping(scripts), replay_bodies: calls }, 'member')).body.repo_pack;
  const choose = (value, role) => send({ repo_pack: { root_hash: HASH, choices: { ship_pushes: value } } }, role);
  const stored = () => db.proposals.get(`org_1/${HASH}`);

  it('asks by default, and stores what both answers would have stopped', async () => {
    const pack = await upload();
    expect(pack.push_choice).toMatchObject({ current: 'ask', branches: ['main'] });
    expect(pack.lines.find((l) => l.policy === pack.push_choice.policy).tier).toBe('hold');
    expect(pack.replay).toMatchObject({ calls: 4, interrupts_with_pack: 2 });
    expect(stored().proposal.replay_recording).toMatchObject({ calls: 4, interrupts_with_pack: 1, interrupts_now: pack.replay.interrupts_now });
    expect(stored().proposal.replay_recording.stopped.map((s) => s.text)).toEqual(['npm run deploy']);
  });

  it('shows the other numbers, lines and rows at once, without a new upload', async () => {
    const asking = await upload();
    const { status, body: { repo_pack: pack } } = await choose('record');
    expect(status).toBe(200);
    expect(pack.push_choice).toMatchObject({ current: 'record', branches: ['main'] });
    expect(pack.replay).toMatchObject({ calls: 4, interrupts_with_pack: 1 });
    expect(pack.lines.find((l) => l.policy === pack.push_choice.policy).tier).toBe('watch');
    const row = pack.policies.find((p) => p.name === pack.push_choice.policy);
    expect(row.rules).toMatchObject({ action: 'warn', branches: ['main'] });
    expect(row.rules.short_list).toBeUndefined();
    // The generator's own form stays stored, so the choice can be taken back.
    const back = (await choose('ask')).body.repo_pack;
    expect(back.policies).toEqual(asking.policies);
    expect(back.replay).toEqual(asking.replay);
  });

  it('is an admin\'s click, and knows only its two answers', async () => {
    await upload();
    const before = JSON.stringify(stored());
    expect((await choose('record', 'member')).status).toBe(403);
    expect((await choose('block')).status).toBe(400);
    expect((await send({ repo_pack: { root_hash: HASH, choices: null } })).status).toBe(400);
    expect((await send({ repo_pack: { root_hash: HASH, choices: { ship_pushes: 'record', other: 1 } } })).status).toBe(400);
    expect((await send({ repo_pack: { root_hash: HASH, status: 'dismissed', choices: { ship_pushes: 'record' } } })).status).toBe(400);
    expect((await send({ repo_pack: { root_hash: 'f'.repeat(16), choices: { ship_pushes: 'record' } } })).status).toBe(404);
    expect(JSON.stringify(stored())).toBe(before);
  });

  it('is not offered when no branch deploys', async () => {
    const pack = (await send({ repo_digest: digest() })).body.repo_pack;
    expect(pack.push_choice).toBeNull();
    expect((await choose('record')).status).toBe(400);
  });

  it('survives a new digest, even one that changes the pack', async () => {
    await upload();
    await choose('record');
    expect((await upload()).push_choice.current).toBe('record');
    const next = await upload({ deploy: 'vercel deploy --prod', 'deploy:eu': 'vercel deploy --prod --regions fra1' });
    expect(next.push_choice.current).toBe('record');
    expect(JSON.stringify(next.policies)).toContain('deploy:eu');
    expect(next.replay.interrupts_with_pack).toBe(1);
  });

  it('never changes a rule that is on: the owner turns the pack on again', async () => {
    await defaultsOff();
    const asking = await upload();
    expect((await apply(asking)).status).toBe(201);
    const ship = asking.push_choice.policy;
    const live = JSON.stringify(db.policies);
    vi.mocked(insertPolicy).mockClear();

    const chosen = (await choose('record')).body.repo_pack;
    expect(JSON.stringify(db.policies)).toBe(live);
    expect(insertPolicy).not.toHaveBeenCalled();
    expect(reactivateModePolicy).not.toHaveBeenCalled();
    expect(chosen.status).toBe('proposed');
    expect(chosen.changes.changes.find((c) => c.name === ship)).toMatchObject({ change: 'update' });
    expect(chosen.changes.changes.find((c) => c.name === chosen.push_choice.policy)).toEqual({
      name: chosen.push_choice.policy, change: 'add', interrupts: false, lets_through: [],
    });
    // The rows of the other answer are no longer the proposal.
    expect((await apply(asking)).body.code).toBe('STALE_REPO_PACK');

    expect((await apply(chosen)).status).toBe(201);
    expect(JSON.parse(own(ship).rules).branches).toEqual([]);
    expect(JSON.parse(own(chosen.push_choice.policy).rules)).toMatchObject({ action: 'warn', branches: ['main'] });
    // Nothing is left pending: the row that only records was stored as written.
    const again = await upload();
    expect(again.status).toBe('applied');
    expect(again.changes.changes.filter((c) => c.change === 'add' || c.change === 'update')).toEqual([]);

    // Back to asking: the recording row is left over, and is said to stop nothing.
    const back = (await choose('ask')).body.repo_pack;
    expect((await apply(back)).body.stale).toEqual([chosen.push_choice.policy]);
    expect((await upload()).changes.stale).toEqual([
      expect.objectContaining({ name: chosen.push_choice.policy, interrupts: false }),
    ]);
  });

  it('rewrites the asking line in place when pushes were all it held, so nothing is left on that stops', async () => {
    await defaultsOff();
    await upload();
    // A row that holds the pushes and nothing else.
    const row = stored();
    const at = row.proposal.pack.policies.findIndex((p) => p.rules.boundary === 'deploy');
    Object.assign(row.proposal.pack.policies[at].rules, { commands: [], tags: [] });
    delete row.proposal.pack.policies[at].rules.common_forms;
    row.proposal.pack_hash = repoPackHash(row.proposal.pack.policies);
    const [asking] = (await (await templates(makeRequest('http://localhost/api/policies/templates', { headers: headers('admin') }))).json()).repo_packs;
    expect((await apply(asking)).status).toBe(201);
    const { id } = own(asking.push_choice.policy);
    const chosen = (await choose('record')).body.repo_pack;
    expect(chosen.policies.find((p) => p.name === asking.push_choice.policy).rules.action).toBe('warn');
    // The choice alone changes nothing that is live.
    expect(parsed(own(asking.push_choice.policy)).action).toBe('require_approval');
    expect((await apply(chosen)).status).toBe(201);
    expect(own(asking.push_choice.policy).id).toBe(id);
    expect(parsed(own(asking.push_choice.policy)).action).toBe('warn');
    const [after] = (await (await templates(makeRequest('http://localhost/api/policies/templates', { headers: headers('admin') }))).json()).repo_packs;
    expect(after.changes.stale).toEqual([]);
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
    const defaults = await defaultsOff();
    const first = (await send({ repo_digest: digest() })).body.repo_pack;
    const on = await apply(first);
    expect(on.status).toBe(201);
    expect(on.body.repo_pack.status).toBe('applied');
    expect(on.body.added).toEqual(first.policies.map((p) => p.name).filter((n) => !defaults.includes(n)));
    expect(on.body.kept_off.sort()).toEqual([...defaults].sort());
    expect(on.body.errors).toEqual([]);
    const ship = first.policies.find((p) => p.rules.boundary === 'deploy');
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
    // Only these two lines matter here, so the pack is planned, not written:
    // the card shows this same plan, and the apply executes it.
    const { changes } = (await send({ repo_digest: digest() })).body.repo_pack;
    expect(changes.changes.find((c) => c.name === a.name)).toEqual({ name: a.name, change: 'kept', id: 'gp_a', active: true });
    expect(changes.changes.find((c) => c.name === b.name)).toEqual({ name: b.name, change: 'kept', id: 'gp_b', active: false });
    for (const p of pack.policies.filter((q) => !q.rules._repo && q !== a && q !== b)) {
      db.policies.push({ id: `gp_${p.name}`, name: p.name, policy_type: p.policy_type, rules: JSON.stringify(p.rules), active: 0 });
    }
    const { status, body } = await apply(pack);
    expect(status).toBe(201);
    expect(body.kept).toEqual([a.name]);
    expect(body.kept_off).toContain(b.name);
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
    await defaultsOff();
    const mine = (await send({ repo_digest: digest() })).body.repo_pack;
    expect((await apply(mine)).status).toBe(201);
    // Make room for the second one. A line that is off still holds its name.
    for (const p of db.policies) p.active = 0;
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
    await defaultsOff();
    const first = (await send({ repo_digest: digest() })).body.repo_pack;
    expect((await apply(first)).status).toBe(201);
    // A line an older generator wrote for this checkout.
    db.policies.push({ id: 'gp_old', name: 'shop: old line', policy_type: 'repo_boundary', active: 1, rules: JSON.stringify({ action: 'warn', boundary: 'deploy', commands: ['make old'], _repo: HASH }) });
    const next = (await send({ repo_digest: digest({}, { deploy: 'vercel deploy --prod', test: 'vitest' }) })).body.repo_pack;
    const { body } = await apply(next);
    expect(body.stale).toEqual(['shop: old line']);
    expect(own('shop: old line').active).toBe(1);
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
