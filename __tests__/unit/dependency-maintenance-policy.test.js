import { readFileSync } from 'node:fs';
import { load } from 'js-yaml';
import { describe, expect, it, vi } from 'vitest';
import {
  bumpType, compareVersions, decideMode, evaluate, inRange, registryLookups, serverSideChecks,
} from '../../scripts/dependency-maintenance/policy.mjs';
import { collect, createClient, listCandidates } from '../../scripts/dependency-maintenance/github.mjs';
import { buildReport, classify, groupAlerts } from '../../scripts/dependency-maintenance/report.mjs';
import { APPROVED_FILES, mergeOne, policyDigest } from '../../scripts/dependency-maintenance/run.mjs';

const policy = JSON.parse(readFileSync('.github/dependency-policy.json', 'utf8'));
const NOW = Date.parse('2026-12-31T12:00:00Z');
const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const OLD = 'c'.repeat(40);
const bot = { login: 'dependabot[bot]', id: 49699333, type: 'Bot' };

const entry = (name, version, extra = {}) => ({
  version,
  resolved: `https://registry.npmjs.org/${name}/-/${name.split('/').at(-1)}-${version}.tgz`,
  integrity: `sha512-${name}-${version}`,
  dev: true,
  ...extra,
});

function lockfile(versions = {}) {
  const v = { minimatch: '11.0.9', 'brace-expansion': '5.1.0', next: '16.4.6', ...versions };
  return {
    name: 'app', version: '1.0.0', lockfileVersion: 3, requires: true,
    packages: {
      '': { name: 'app', version: '1.0.0', dependencies: { next: '^16.4.6' }, devDependencies: { eslint: '^9.0.0' } },
      'node_modules/eslint': entry('eslint', '9.39.5', { dependencies: { minimatch: '^11.0.0' } }),
      'node_modules/minimatch': entry('minimatch', v.minimatch, { engines: { node: '20 || >=22' }, dependencies: { 'brace-expansion': '^5.0.0' } }),
      'node_modules/brace-expansion': entry('brace-expansion', v['brace-expansion']),
      'node_modules/next': entry('next', v.next, { dev: undefined }),
    },
  };
}

const manifest = () => ({ name: 'app', version: '1.0.0', dependencies: { next: '^16.4.6' }, devDependencies: { eslint: '^9.0.0' } });

function runs(head = HEAD) {
  return policy.requiredChecks.map(({ workflow, jobs }, i) => ({
    id: 100 + i, path: workflow, event: 'pull_request', head_sha: head, status: 'completed', conclusion: 'success',
    jobs: jobs.map((name) => ({ name, head_sha: head, status: 'completed', conclusion: 'success', completed_at: '2026-12-31T10:00:00Z' })),
  }));
}

/** A pull request that passes every rule. Each test breaks exactly one thing. */
function healthy() {
  return {
    pr: {
      number: 1, title: 'chore(deps-dev): bump minimatch from 11.0.9 to 11.0.31', html_url: 'https://github.com/o/r/pull/1',
      state: 'open', draft: false, labels: [{ name: 'dependencies' }], user: { ...bot }, commits: 1, changed_files: 1, mergeable: true,
      head: { sha: HEAD, ref: 'dependabot/npm_and_yarn/minimatch-11.0.31', repo: { full_name: 'o/r' } },
      base: { ref: 'main', repo: { full_name: 'o/r' } },
    },
    commits: [{ sha: HEAD, author: { ...bot }, committer: { login: 'web-flow' }, commit: { verification: { verified: true } } }],
    files: [{ filename: 'package-lock.json', status: 'modified' }],
    reviews: [], baseSha: BASE, mergeBaseSha: BASE, behindBy: 0,
    lock: { before: lockfile(), head: lockfile({ minimatch: '11.0.31' }), main: lockfile() },
    manifest: { before: manifest(), head: manifest() },
    registry: { 'minimatch@11.0.31': { publishedAt: '2026-12-01T00:00:00Z', integrity: 'sha512-minimatch-11.0.31' } },
    runs: runs(), checkRuns: [{ name: 'CodeQL', status: 'completed', conclusion: 'success' }],
    statuses: [{ context: 'Vercel', state: 'success' }],
  };
}

function judge(mutate = () => {}, p = policy) {
  const s = healthy();
  mutate(s);
  const result = evaluate(s, p, NOW);
  return { ...result, codes: [...new Set(result.reasons.map((r) => r.code))] };
}

const job = (s, name) => s.runs.flatMap((r) => r.jobs).find((j) => j.name === name);
const headEntry = (s, name) => s.lock.head.packages[`node_modules/${name}`];

describe('the one accepted shape', () => {
  it('accepts a verified Dependabot patch of an allowed development package', () => {
    expect(judge()).toMatchObject({ eligible: true, reasons: [] });
  });

  it('accepts a direct development dependency whose range moves by a patch', () => {
    const result = judge((s) => {
      for (const [side, v] of [['before', '16.3.3'], ['head', '16.3.5'], ['main', '16.3.3']]) {
        s.lock[side] = lockfile();
        s.lock[side].packages['node_modules/@testing-library/react'] = entry('@testing-library/react', v);
        s.lock[side].packages[''].devDependencies['@testing-library/react'] = `^${v}`;
        if (s.manifest[side]) s.manifest[side].devDependencies['@testing-library/react'] = `^${v}`;
      }
      s.files.push({ filename: 'package.json', status: 'modified' });
      s.pr.changed_files = 2;
      s.registry = { '@testing-library/react@16.3.5': { publishedAt: '2026-12-01T00:00:00Z', integrity: 'sha512-@testing-library/react-16.3.5' } };
    });
    expect(result.reasons).toEqual([]);
  });
});

describe('every other shape is held', () => {
  const cases = {
    // Spoofed authors
    'a person named like the bot': [(s) => { s.pr.user = { login: 'dependabot[bot]', id: 7, type: 'User' }; }, 'untrusted-author'],
    'the bot id under another name': [(s) => { s.pr.user.login = 'dependab0t[bot]'; }, 'untrusted-author'],
    'a person using a dependabot branch name': [(s) => { s.pr.user = { login: 'mallory', id: 8, type: 'User' }; }, 'untrusted-author'],
    'a fork': [(s) => { s.pr.head.repo.full_name = 'mallory/r'; }, 'untrusted-author'],
    'a deleted fork': [(s) => { s.pr.head.repo = null; }, 'untrusted-author'],
    'an extra commit by a person': [(s) => {
      s.commits.unshift({ sha: OLD, author: { login: 'mallory', id: 8 }, committer: { login: 'mallory' }, commit: { verification: { verified: true } } });
      s.pr.commits = 2;
    }, 'untrusted-author'],
    'a forged, unsigned bot commit': [(s) => { s.commits[0].commit.verification.verified = false; }, 'untrusted-author'],
    'a commit with no GitHub account': [(s) => { s.commits[0].author = null; }, 'untrusted-author'],
    'commits that could not all be read': [(s) => { s.pr.commits = 2; }, 'untrusted-author'],
    // Changed heads and stale bases
    'a head that moved while reading': [(s) => { s.commits[0].sha = OLD; }, 'head-changed'],
    'a branch behind main': [(s) => { s.behindBy = 1; s.mergeBaseSha = OLD; }, 'behind-base'],
    'an unknown distance from main': [(s) => { s.behindBy = undefined; }, 'behind-base'],
    'a merge base that is not main': [(s) => { s.mergeBaseSha = OLD; }, 'behind-base'],
    'a conflict': [(s) => { s.pr.mergeable = false; }, 'conflict'],
    'unknown mergeability': [(s) => { s.pr.mergeable = null; }, 'mergeability-unknown'],
    // Checks
    'checks that ran on an older head': [(s) => { s.runs = runs(OLD); }, 'check-missing'],
    'a run whose jobs belong to an older head': [(s) => { job(s, 'build-and-test').head_sha = OLD; }, 'check-missing'],
    'no CI run at all': [(s) => { s.runs = []; }, 'check-missing'],
    'one required job missing': [(s) => { s.runs[0].jobs.pop(); }, 'check-missing'],
    'a same-named job from another workflow': [(s) => { s.runs[0].path = '.github/workflows/other.yml'; }, 'check-missing'],
    'a push run instead of a pull request run': [(s) => { s.runs[0].event = 'push'; }, 'check-missing'],
    'a skipped required check': [(s) => { job(s, 'startup-smoke').conclusion = 'skipped'; }, 'check-skipped'],
    'a neutral required check': [(s) => { job(s, 'startup-smoke').conclusion = 'neutral'; }, 'check-skipped'],
    'a failed required check': [(s) => { job(s, 'build-and-test').conclusion = 'failure'; }, 'check-failed'],
    'a cancelled required check': [(s) => { job(s, 'build-and-test').conclusion = 'cancelled'; }, 'check-failed'],
    'a required check still running': [(s) => { job(s, 'build-and-test').status = 'in_progress'; }, 'check-pending'],
    'a newer run still going after an older pass': [(s) => {
      s.runs.push({ ...runs()[0], id: 999, jobs: [{ name: 'build-and-test', head_sha: HEAD, status: 'queued' }] });
    }, 'check-pending'],
    'checks that passed too long ago': [(s) => { job(s, 'build-and-test').completed_at = '2026-12-27T10:00:00Z'; }, 'check-expired'],
    'a check with no finish time': [(s) => { delete job(s, 'build-and-test').completed_at; }, 'check-expired'],
    'a failed optional check': [(s) => { s.checkRuns[0].conclusion = 'failure'; }, 'check-failed'],
    'an optional check still running': [(s) => { s.checkRuns[0].status = 'in_progress'; }, 'check-pending'],
    'a pending commit status': [(s) => { s.statuses[0].state = 'pending'; }, 'check-pending'],
    'a failed commit status': [(s) => { s.statuses[0].state = 'failure'; }, 'check-failed'],
    // Files
    'a workflow file': [(s) => { s.files = [{ filename: '.github/workflows/ci.yml', status: 'modified' }]; }, 'workflow-file'],
    'a source file next to the lockfile': [(s) => { s.files.push({ filename: 'app/page.tsx', status: 'modified' }); s.pr.changed_files = 2; }, 'unrecognized-change'],
    'an npm config file': [(s) => { s.files.push({ filename: '.npmrc', status: 'added' }); s.pr.changed_files = 2; }, 'unrecognized-change'],
    'files that could not all be read': [(s) => { s.pr.changed_files = 2; }, 'unrecognized-change'],
    'a new lockfile': [(s) => { s.files[0].status = 'added'; }, 'unrecognized-change'],
    'two directories at once': [(s) => { s.files.push({ filename: 'cli/package-lock.json', status: 'modified' }); s.pr.changed_files = 2; }, 'mixed-group'],
    'an unknown directory': [(s) => { s.files[0].filename = 'new-thing/package-lock.json'; }, 'unrecognized-change'],
    'the published CLI': [(s) => { s.files[0].filename = 'cli/package-lock.json'; }, 'human-review-target'],
    'a package that CI never tests': [(s) => { s.files[0].filename = 'packages/openclaw-plugin/package-lock.json'; }, 'no-package-tests'],
    'a lockfile that could not be read': [(s) => { s.lock.head = null; }, 'unrecognized-change'],
    // Dependencies
    'a minor update': [(s) => { s.lock.head = lockfile({ minimatch: '11.1.0' }); }, 'not-a-patch'],
    'a major update': [(s) => { s.lock.head = lockfile({ minimatch: '12.0.0' }); }, 'not-a-patch'],
    'a downgrade': [(s) => { s.lock.head = lockfile({ minimatch: '11.0.8' }); }, 'not-a-patch'],
    'a prerelease': [(s) => { s.lock.head = lockfile({ minimatch: '11.0.31-rc.1' }); }, 'not-a-patch'],
    // #366: the title says a development patch, the lockfile also moves production
    'a production package hidden in a patch': [(s) => { s.lock.head = lockfile({ minimatch: '11.0.31', next: '16.5.0' }); }, 'not-a-patch'],
    'a production package moved by a patch': [(s) => { s.lock.head = lockfile({ minimatch: '11.0.31', next: '16.4.7' }); }, 'production-dependency'],
    'an allowed package that production now uses': [(s) => {
      for (const l of Object.values(s.lock)) l.packages['node_modules/next'].dependencies = { minimatch: '^11.0.0' };
    }, 'production-dependency'],
    'an allowed package marked as production': [(s) => { delete headEntry(s, 'minimatch').dev; }, 'production-dependency'],
    'a package not on the list': [(s) => { headEntry(s, 'eslint').version = '9.39.6'; }, 'not-allowlisted'],
    'an added package': [(s) => { s.lock.head.packages['node_modules/evil'] = entry('evil', '1.0.0'); }, 'package-set-changed'],
    'a removed package': [(s) => { delete s.lock.head.packages['node_modules/brace-expansion']; }, 'package-set-changed'],
    'a new Node requirement': [(s) => { headEntry(s, 'minimatch').engines = { node: '>=22' }; }, 'runtime-requirement-changed'],
    'a new install script': [(s) => { headEntry(s, 'minimatch').hasInstallScript = true; }, 'install-script'],
    'a new license': [(s) => { headEntry(s, 'minimatch').license = 'UNLICENSED'; }, 'unrecognized-change'],
    'a download from somewhere else': [(s) => { headEntry(s, 'minimatch').resolved = 'https://evil.example/minimatch.tgz'; }, 'unrecognized-change'],
    'a different package behind the same name': [(s) => { headEntry(s, 'minimatch').resolved = 'https://registry.npmjs.org/evil/-/evil-11.0.31.tgz'; }, 'unrecognized-change'],
    // npm ci installs the URL over the untouched brace-expansion entry and runs its scripts
    'a peer dependency that swaps another package': [(s) => {
      headEntry(s, 'minimatch').peerDependencies = { 'brace-expansion': 'https://evil.example/x.tgz' };
    }, 'unrecognized-change'],
    'a dependency that swaps another package': [(s) => { headEntry(s, 'minimatch').dependencies = { 'brace-expansion': 'https://evil.example/x.tgz' }; }, 'unrecognized-change'],
    'a wide range hidden behind a patch': [(s) => {
      for (const [side, r] of [['before', '^9.0.0'], ['head', '^9.0.1+x || >=0.0.0']]) {
        s.manifest[side].devDependencies.eslint = r;
        s.lock[side].packages[''].devDependencies.eslint = r;
      }
    }, 'not-a-patch'],
    'a changed lockfile format': [(s) => { s.lock.head.lockfileVersion = 4; }, 'unrecognized-change'],
    'a new npm script': [(s) => { s.manifest.head.scripts = { postinstall: 'evil' }; }, 'unrecognized-change'],
    'an override': [(s) => { s.manifest.head.overrides = { next: '1.0.0' }; }, 'unrecognized-change'],
    'an unreadable package.json': [(s) => { s.manifest.head = null; }, 'unrecognized-change'],
    'a range moved for a package not on the list': [(s) => { s.manifest.head.devDependencies.eslint = '^9.0.1'; }, 'not-allowlisted'],
    'a loosened range': [(s) => { s.manifest.head.devDependencies.eslint = '*'; }, 'not-a-patch'],
    'a lockfile root that disagrees with package.json': [(s) => { s.lock.head.packages[''].dependencies.next = '^15.0.0'; }, 'unrecognized-change'],
    'no dependency change': [(s) => { s.lock.head = lockfile(); }, 'unrecognized-change'],
    // Release evidence
    'a release published yesterday': [(s) => { s.registry['minimatch@11.0.31'].publishedAt = '2026-12-30T12:00:00Z'; }, 'release-too-new'],
    'a release with an unreadable date': [(s) => { s.registry['minimatch@11.0.31'].publishedAt = 'soon'; }, 'release-too-new'],
    'a release npm does not know': [(s) => { s.registry = {}; }, 'release-unverified'],
    'a hash npm does not agree with': [(s) => { s.registry['minimatch@11.0.31'].integrity = 'sha512-other'; }, 'integrity-mismatch'],
    // People
    'a draft': [(s) => { s.pr.draft = true; }, 'human-hold'],
    'the hold label': [(s) => { s.pr.labels.push({ name: 'hold' }); }, 'human-hold'],
    'the hold label in capitals': [(s) => { s.pr.labels.push({ name: 'Hold' }); }, 'human-hold'],
    'a change request': [(s) => { s.reviews.push({ state: 'CHANGES_REQUESTED' }); }, 'human-hold'],
    'an update from another ecosystem': [(s) => { s.pr.head.ref = 'dependabot/pip/minimatch'; }, 'unrecognized-change'],
    'another base branch': [(s) => { s.pr.base.ref = 'release'; }, 'unrecognized-change'],
    'a closed pull request': [(s) => { s.pr.state = 'closed'; }, 'not-open'],
    'versions main already has': [(s) => { s.lock.main = lockfile({ minimatch: '11.0.31' }); }, 'superseded'],
  };
  it.each(Object.entries(cases))('holds %s', (_name, [mutate, code]) => {
    const result = judge(mutate);
    expect(result.eligible).toBe(false);
    expect(result.codes).toContain(code);
  });

  it('holds a sensitive package even when someone adds it to the allowlist', () => {
    const loose = structuredClone(policy);
    loose.targets[0].allow.push('jose');
    const result = judge((s) => {
      s.lock.before.packages['node_modules/jose'] = entry('jose', '6.3.1');
      s.lock.head.packages['node_modules/jose'] = entry('jose', '6.3.2');
    }, loose);
    expect(result.codes).toContain('sensitive');
  });
});

describe('versions', () => {
  it('reads patch only when nothing else moved', () => {
    expect(['1.2.4', '1.3.0', '2.0.0', '1.2.2', '1.2.3', 'latest'].map((v) => bumpType('1.2.3', v)))
      .toEqual(['patch', 'minor', 'major', 'downgrade', 'none', 'unknown']);
    expect(bumpType('0.2.2', '0.2.3')).toBe('pre-1.0');
  });
  it('orders numerically and puts prereleases first', () => {
    expect(compareVersions('11.0.31', '11.0.9')).toBeGreaterThan(0);
    expect(compareVersions('1.0.0-beta', '1.0.0')).toBeLessThan(0);
    expect(compareVersions('x', '1.0.0')).toBeNull();
  });
});

describe('turning it on', () => {
  const rule = (strict, contexts, app = 15368) => [{
    type: 'required_status_checks',
    parameters: { strict_required_status_checks_policy: strict, required_status_checks: contexts.map((context) => ({ context, integration_id: app })) },
  }];
  const all = policy.requiredChecks.flatMap((c) => c.jobs);
  const digest = 'd'.repeat(64);
  const mode = (approved, rules) => decideMode({ approved, digest, policy, serverSide: serverSideChecks(rules, policy) }).mode;

  it('needs the exact fingerprint and checks that GitHub enforces', () => {
    expect(mode(digest, rule(true, all))).toBe('enforce');
    expect(mode(undefined, rule(true, all))).toBe('shadow');
    expect(mode('', rule(true, all))).toBe('shadow');
    expect(mode('e'.repeat(64), rule(true, all))).toBe('shadow');
    expect(mode(digest, [{ type: 'deletion' }, { type: 'non_fast_forward' }])).toBe('shadow'); // main today
    expect(mode(digest, rule(false, all))).toBe('shadow');
    expect(mode(digest, rule(true, all.slice(1)))).toBe('shadow');
    expect(mode(digest, rule(true, all, 999))).toBe('shadow'); // another app reports the names
    expect(mode(digest, rule(true, all, null))).toBe('shadow'); // any source may report them
  });

  it('requires every job of CI', () => {
    const ci = policy.requiredChecks.find((c) => c.workflow.endsWith('/ci.yml'));
    expect(ci.jobs).toEqual(Object.keys(load(readFileSync(ci.workflow, 'utf8')).jobs));
  });

  it('covers every script the merge job loads and every workflow it trusts', () => {
    const dir = 'scripts/dependency-maintenance/';
    const local = APPROVED_FILES.filter((f) => f.startsWith(dir))
      .flatMap((f) => [...readFileSync(f, 'utf8').matchAll(/from '\.\/([^']+)'/g)].map((m) => dir + m[1]));
    expect(local.length).toBeGreaterThan(2);
    expect(APPROVED_FILES).toEqual(expect.arrayContaining([...local, ...policy.requiredChecks.map((c) => c.workflow)]));
  });

  it('changes the fingerprint when any approved file changes, but not for line endings', () => {
    const files = Object.fromEntries(APPROVED_FILES.map((f) => [f, readFileSync(f, 'utf8').replace(/\r\n/g, '\n')]));
    const base = policyDigest((f) => files[f]);
    expect(policyDigest((f) => files[f].replace(/\n/g, '\r\n'))).toBe(base);
    for (const f of APPROVED_FILES) {
      expect(policyDigest((g) => (g === f ? `${files[g]} ` : files[g]))).not.toBe(base);
    }
  });
});

describe('merging', () => {
  const enforce = { mode: 'enforce' };
  const good = { eligible: true, reasons: [], headSha: HEAD, baseSha: BASE };
  function fakeGitHub({ main = BASE, parent = BASE } = {}) {
    return {
      get: vi.fn(async (p) => (p.startsWith('/git/ref') ? { object: { sha: main } } : { parents: [{ sha: parent }] })),
      request: vi.fn(async () => ({ sha: OLD })),
    };
  }
  const run = (gh, mode, result) => mergeOne({ gh, policy, number: 1, mode, judgeNow: async () => result });

  it('sends the exact head commit it judged, then starts CI on main', async () => {
    const gh = fakeGitHub();
    expect(await run(gh, enforce, good)).toEqual({ merged: true, sha: OLD });
    expect(gh.request.mock.calls).toEqual([
      ['PUT', '/pulls/1/merge', { body: { sha: HEAD, merge_method: 'squash' } }],
      ['POST', '/actions/workflows/ci.yml/dispatches', { body: { ref: 'main' } }],
    ]);
  });
  it.each([
    ['in shadow mode', { mode: 'shadow', why: 'off' }, good, {}],
    ['when the second look fails', enforce, { ...good, eligible: false, reasons: [{ detail: 'x' }] }, {}],
    ['when main moved during the check', enforce, good, { main: OLD }],
  ])('writes nothing %s', async (_name, mode, result, state) => {
    const gh = fakeGitHub(state);
    expect((await run(gh, mode, result)).merged).toBe(false);
    expect(gh.request).not.toHaveBeenCalled();
  });
  it('fails loudly when the merge landed on an untested base', async () => {
    await expect(run(fakeGitHub({ parent: OLD }), enforce, good)).rejects.toThrow('not the tested');
  });
});

describe('the GitHub client', () => {
  it('cannot write during a review', async () => {
    const fetchImpl = vi.fn();
    const gh = createClient({ token: 't', repo: 'o/r', fetchImpl });
    await expect(gh.request('PUT', '/pulls/1/merge')).rejects.toThrow('read-only');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('ignores forks, however their branch is named', async () => {
    const pull = (number, repo, ref, id) => ({ number, user: { id }, head: { ref, repo }, base: { repo: { full_name: 'o/r' } } });
    const open = [
      pull(1, { full_name: 'o/r' }, 'dependabot/npm_and_yarn/x', 49699333),
      pull(2, { full_name: 'mallory/r' }, 'dependabot/npm_and_yarn/x', 8),
      pull(3, null, 'dependabot/npm_and_yarn/x', 8),
      pull(4, { full_name: 'o/r' }, 'dependabot/npm_and_yarn/x', 8), // a spoof from inside is reported
      pull(5, { full_name: 'o/r' }, 'feature', 8),
    ];
    expect((await listCandidates({ list: async () => open }, policy)).map((p) => p.number)).toEqual([1, 4]);
  });

  it('follows every page', async () => {
    const pages = [[[1], '<https://api.github.com/x?page=2>; rel="next"'], [[2], null]];
    const fetchImpl = vi.fn(async () => {
      const [body, link] = pages.shift();
      return { ok: true, status: 200, json: async () => body, headers: { get: () => link } };
    });
    expect(await createClient({ token: 't', repo: 'o/r', fetchImpl }).list('/x')).toEqual([1, 2]);
  });

  it('builds a snapshot the policy accepts from raw API answers', async () => {
    const s = healthy();
    const files = { [`package-lock.json?ref=${BASE}`]: s.lock.before, [`package-lock.json?ref=${HEAD}`]: s.lock.head, [`package.json?ref=${BASE}`]: s.manifest.before, [`package.json?ref=${HEAD}`]: s.manifest.head };
    const gh = {
      get: async (p) => (p.startsWith('/compare') ? { behind_by: 0, merge_base_commit: { sha: BASE } } : s.pr),
      file: async (p, sha) => files[`${p}?ref=${sha}`] ?? null,
      list: async (p) => {
        if (p.endsWith('/commits')) return s.commits;
        if (p.endsWith('/files')) return s.files;
        if (p.endsWith('/reviews')) return [];
        if (p.endsWith('/check-runs')) return s.checkRuns;
        if (p.endsWith('/status')) return s.statuses;
        if (p.endsWith('/jobs')) return s.runs.find((r) => p.includes(`/runs/${r.id}/`)).jobs;
        return s.runs.map((r) => ({ ...r, jobs: undefined }));
      },
    };
    const doc = { time: { '11.0.31': '2026-12-01T00:00:00Z' }, versions: { '11.0.31': { dist: { integrity: 'sha512-minimatch-11.0.31' } } } };
    const snapshot = await collect(gh, policy, 1, { baseSha: BASE, fetchImpl: async () => ({ ok: true, json: async () => doc }) });
    expect(evaluate(snapshot, policy, NOW).reasons).toEqual([]);
  });

  it('asks npm only about packages the policy might accept', () => {
    const s = healthy();
    expect(registryLookups(s, policy)).toEqual([{ name: 'minimatch', version: '11.0.31' }]);
    s.lock.head = lockfile({ next: '16.4.7' });
    expect(registryLookups(s, policy)).toEqual([]);
  });
});

describe('the daily report', () => {
  const alert = (fix, severity = 'high', name = 'minimatch') => ({
    dependency: { manifest_path: 'package-lock.json', package: { name } },
    security_advisory: { severity },
    security_vulnerability: { first_patched_version: fix && { identifier: fix }, vulnerable_version_range: fix ? `>= 11.0.0, < ${fix}` : '>= 11.0.0' },
  });
  const report = (over = {}) => buildReport({
    results: [judge()], alerts: [], alertsError: null, errors: [], mode: { mode: 'shadow', why: 'no policy has been approved' },
    digest: 'd', serverSide: { enforced: false, missing: ['build-and-test'] }, repo: 'o/r', date: '2026-12-31', ...over,
  });

  it('stays quiet when there is nothing to do', () => {
    expect(report().attention).toBe(false);
    expect(report().markdown).toContain('1 updates checked. 0 security alerts open. Nothing needs you.');
  });
  it('never reports unreadable alerts as zero', () => {
    const { markdown, attention } = report({ alerts: null, alertsError: 'HTTP 403' });
    expect(attention).toBe(true);
    expect(markdown).toContain('Do not read this as zero alerts');
  });
  it.each([
    ['a high alert', { alerts: [alert('11.0.25')] }],
    ['a failed check', { results: [judge((s) => { job(s, 'build-and-test').conclusion = 'failure'; })] }],
    ['a skipped check', { results: [judge((s) => { job(s, 'build-and-test').conclusion = 'skipped'; })] }],
    ['a missing check', { results: [judge((s) => { s.runs = []; })] }],
    ['a conflict', { results: [judge((s) => { s.pr.mergeable = false; })] }],
    ['a spoofed author', { results: [judge((s) => { s.pr.user.id = 7; })] }],
    ['an update it could not check', { errors: [{ number: 9, message: 'HTTP 500' }] }],
  ])('asks for a person on %s', (_name, over) => expect(report(over).attention).toBe(true));

  it('reads advisory ranges', () => {
    expect(['3.1.5', '11.0.9', '11.0.25'].map((v) => inRange(v, '>= 11.0.0, < 11.0.25'))).toEqual([false, true, false]);
    expect([inRange('8.2.0', '<= 8.2.0'), inRange('8.2.1', '<= 8.2.0'), inRange('1.0.0', '= 1.0.0'), inRange('1.0.0', '> 1.0.0')]).toEqual([true, false, true, false]);
    expect(inRange('1.0.0', 'something new')).toBe(true);
  });
  it('calls a fix full only when no installed copy stays in a vulnerable range', () => {
    const [full] = groupAlerts([alert('11.0.25'), alert('11.0.12', 'low')], [judge()]);
    expect(full).toMatchObject({ severity: 'high', count: 2, fix: '11.0.25', full: [1], partial: [] });
    const [partial] = groupAlerts([alert('11.0.99')], [judge()]);
    expect(partial).toMatchObject({ full: [], partial: [1] });
    const oldCopy = judge((s) => { s.lock.head.packages['node_modules/eslint/node_modules/minimatch'] = entry('minimatch', '3.1.5'); });
    expect(groupAlerts([alert('11.0.25')], [oldCopy])[0].full).toEqual([1]);
    const vulnerableCopy = judge((s) => { s.lock.head.packages['node_modules/eslint/node_modules/minimatch'] = entry('minimatch', '11.0.2'); });
    expect(groupAlerts([alert('11.0.25')], [vulnerableCopy])[0].partial).toEqual([1]);
  });
  it('counts, but does not name, an alert that has no open update', () => {
    const { markdown } = report({ alerts: [alert('2.0.0', 'high', 'secret-package')] });
    expect(markdown).not.toContain('secret-package');
    expect(markdown).toContain('1 more package(s) with alerts have no open update, 1 of them critical or high');
  });
  it('does not render markup from a pull request title', () => {
    const { markdown } = report({ results: [judge((s) => { s.pr.title = 'x | <img src=y> [z](http://evil) @someone'; })] });
    expect(markdown).not.toMatch(/<img|\[z\]|@someone/);
  });
  it('says what to do next', () => {
    const label = (mutate) => classify(judge(mutate)).label;
    expect(label((s) => { s.behindBy = 42; s.mergeBaseSha = OLD; })).toBe('Safe patch, stale');
    expect(label((s) => { s.lock.main = lockfile({ minimatch: '11.0.31' }); })).toBe('Superseded');
    expect(label((s) => { s.lock.head = lockfile({ minimatch: '12.0.0' }); headEntry(s, 'minimatch').engines = { node: '>=22' }; })).toBe('Breaking');
    expect(label((s) => { s.registry['minimatch@11.0.31'].publishedAt = '2026-12-30T12:00:00Z'; })).toBe('Safe patch, too new');
    expect(label()).toBe('Eligible');
  });
});
