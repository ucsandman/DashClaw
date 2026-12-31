// Reads everything policy.mjs needs from the GitHub and npm registry APIs.
// Repository content is only ever parsed as JSON. Nothing from a pull request
// is checked out, installed or executed.
import { registryLookups } from './policy.mjs';

const API = 'https://api.github.com';
const SHA = /^[0-9a-f]{40}$/;

/** A client that can only read, unless allowWrite is set by the merge command. */
export function createClient({ token, repo, allowWrite = false, fetchImpl = fetch }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? '')) throw new Error('GITHUB_REPOSITORY must be owner/name');
  const base = `${API}/repos/${repo}`;

  async function send(method, url, { body, raw } = {}) {
    if (method !== 'GET' && !allowWrite) throw new Error(`read-only client refused ${method} ${url}`);
    for (let attempt = 1; ; attempt++) {
      const res = await fetchImpl(url, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          'user-agent': 'dependency-maintenance',
        },
        ...(body && { body: JSON.stringify(body) }),
      });
      if (res.ok) return res;
      if (method === 'GET' && res.status >= 500 && attempt < 3) {
        await new Promise((r) => setTimeout(r, attempt * 1000));
        continue;
      }
      const error = new Error(`${method} ${url.replace(base, '')} returned HTTP ${res.status}`);
      error.status = res.status;
      throw error;
    }
  }

  async function request(method, path, options) {
    const res = await send(method, base + path, options);
    return res.status === 204 ? null : res.json();
  }
  const get = (path) => request('GET', path);

  /** Follows every page. `field` names the list inside an envelope. */
  async function list(path, field) {
    const items = [];
    let url = `${base}${path}${path.includes('?') ? '&' : '?'}per_page=100`;
    while (url) {
      const res = await send('GET', url);
      const data = await res.json();
      items.push(...(field ? data[field] : data));
      url = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get('link') ?? '')?.[1];
      if (url && !url.startsWith(`${API}/`)) throw new Error('unexpected pagination link');
    }
    return items;
  }

  /** A JSON file at one commit, or null when it is not there. */
  async function file(path, sha) {
    try {
      const encoded = path.split('/').map(encodeURIComponent).join('/');
      return await (await send('GET', `${base}/contents/${encoded}?ref=${sha}`, { raw: true })).json();
    } catch (e) {
      if (e.status === 404) return null;
      throw e;
    }
  }
  return { get, list, file, request };
}

/**
 * Open pull requests that are from Dependabot or claim to be. Forks are left out:
 * Dependabot never uses one, and anyone could open them to flood the report.
 */
export async function listCandidates(gh, policy) {
  const open = await gh.list('/pulls?state=open');
  return open.filter((p) => p.head.repo?.full_name === p.base.repo.full_name
    && (p.user?.id === policy.author.id || p.head.ref.startsWith('dependabot/')));
}

export async function baseHead(gh, policy) {
  return (await gh.get(`/git/ref/heads/${policy.baseBranch}`)).object.sha;
}

export const listAlerts = (gh) => gh.list('/dependabot/alerts?state=open');

async function readPull(gh, number) {
  for (let attempt = 1; ; attempt++) {
    const pr = await gh.get(`/pulls/${number}`);
    if (pr.mergeable !== null || attempt === 4) return pr;
    await new Promise((r) => setTimeout(r, 2000));
  }
}

async function readRegistry(lookups, fetchImpl) {
  const out = {};
  for (const { name, version } of lookups) {
    const res = await fetchImpl(`https://registry.npmjs.org/${name.replace('/', '%2f')}`);
    if (!res.ok) continue;
    const doc = await res.json();
    out[`${name}@${version}`] = {
      publishedAt: doc.time?.[version],
      integrity: doc.versions?.[version]?.dist?.integrity,
    };
  }
  return out;
}

/** Reads one pull request at a fixed head commit and a fixed base commit. */
export async function collect(gh, policy, number, { baseSha, fetchImpl = fetch }) {
  const pr = await readPull(gh, number);
  const head = pr.head.sha;
  if (!SHA.test(head) || !SHA.test(baseSha)) throw new Error('unexpected commit id');
  const [commits, files, reviews, compare, runs, checkRuns, statuses] = await Promise.all([
    gh.list(`/pulls/${number}/commits`),
    gh.list(`/pulls/${number}/files`),
    gh.list(`/pulls/${number}/reviews`),
    gh.get(`/compare/${baseSha}...${head}`),
    gh.list(`/actions/runs?head_sha=${head}&event=pull_request`, 'workflow_runs'),
    gh.list(`/commits/${head}/check-runs`, 'check_runs'),
    gh.list(`/commits/${head}/status`, 'statuses'),
  ]);
  const required = new Set(policy.requiredChecks.map((c) => c.workflow));
  const relevant = runs.filter((r) => required.has(r.path?.split('@')[0]));
  await Promise.all(relevant.map(async (r) => {
    r.jobs = await gh.list(`/actions/runs/${r.id}/jobs`, 'jobs');
  }));

  const mergeBaseSha = compare.merge_base_commit.sha;
  const lockPath = files.find((f) => /(^|\/)package-lock\.json$/.test(f.filename))?.filename;
  const manifestPath = lockPath?.replace(/package-lock\.json$/, 'package.json');
  const [lockBefore, lockHead, lockMain, manifestBefore, manifestHead] = lockPath
    ? await Promise.all([
      gh.file(lockPath, mergeBaseSha), gh.file(lockPath, head), gh.file(lockPath, baseSha),
      gh.file(manifestPath, mergeBaseSha), gh.file(manifestPath, head),
    ])
    : [];
  const snapshot = {
    pr, commits, files, reviews, baseSha, mergeBaseSha,
    behindBy: compare.behind_by,
    lock: { before: lockBefore, head: lockHead, main: lockMain },
    manifest: { before: manifestBefore, head: manifestHead },
    runs: relevant, checkRuns, statuses,
  };
  snapshot.registry = await readRegistry(registryLookups(snapshot, policy), fetchImpl);
  return snapshot;
}
