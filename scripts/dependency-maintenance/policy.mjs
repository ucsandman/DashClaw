// Decides whether one Dependabot pull request may merge without a person.
// Pure functions: no network, no clock, no file access, so every rule is
// testable. Anything this file does not recognize is held.
// Policy data: .github/dependency-policy.json. Docs: docs/dependency-maintenance.md

const DAY = 86_400_000;
const REGISTRY = 'https://registry.npmjs.org/';
const GITHUB_ACTIONS_APP = 15368;
// The only lockfile fields a patch release may change. Everything else needs a
// person. dependencies and peerDependencies above all: npm ci follows a URL put
// there and installs it in place of another, unchanged package.
const PATCH_FIELDS = new Set(['version', 'resolved', 'integrity', 'funding']);

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function same(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => same(v, b[i]));
  }
  if (!isObject(a) || !isObject(b)) return false;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every((k) => same(a[k], b[k]));
}

function parse(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(?:\+.*)?$/.exec(version ?? '');
  return m && { n: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ?? '' };
}

/** Negative when a < b, 0 when equal, positive when a > b, null when unreadable. */
export function compareVersions(a, b) {
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) if (x.n[i] !== y.n[i]) return x.n[i] - y.n[i];
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return x.pre < y.pre ? -1 : 1;
}

/** 'patch' only for a stable x.y.Z raise with x >= 1. */
export function bumpType(from, to) {
  const a = parse(from);
  const b = parse(to);
  if (!a || !b || a.pre || b.pre) return 'unknown';
  if (compareVersions(from, to) === 0) return 'none';
  if (compareVersions(from, to) > 0) return 'downgrade';
  if (a.n[0] !== b.n[0]) return 'major';
  if (a.n[0] === 0) return 'pre-1.0';
  return a.n[1] !== b.n[1] ? 'minor' : 'patch';
}

/** Reads GitHub advisory ranges such as ">= 8.0.0, < 8.23.4". Unreadable means true. */
export function inRange(version, range) {
  return String(range).split(',').every((part) => {
    const [, op, bound] = /^\s*(>=|<=|>|<|=)\s*(\S+)\s*$/.exec(part) ?? [];
    const c = compareVersions(version, bound);
    if (c === null) return true;
    return { '>=': c >= 0, '<=': c <= 0, '>': c > 0, '<': c < 0, '=': c === 0 }[op];
  });
}

export function matches(name, patterns = []) {
  return patterns.some((p) => (p.endsWith('*') ? name.startsWith(p.slice(0, -1)) : p === name));
}

const nameOf = (key) => key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);

/** Every installed package that differs between two parsed lockfiles. */
export function diffLock(before, after) {
  const a = before.packages ?? {};
  const b = after.packages ?? {};
  const diff = { changed: [], added: [], removed: [], shape: [] };
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (key !== 'packages' && !same(before[key], after[key])) diff.shape.push(key);
  }
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (key === '' || same(a[key], b[key])) continue;
    const name = nameOf(key);
    if (!a[key]) diff.added.push({ key, name, to: b[key].version });
    else if (!b[key]) diff.removed.push({ key, name, from: a[key].version });
    else {
      const fields = [...new Set([...Object.keys(a[key]), ...Object.keys(b[key])])]
        .filter((f) => !same(a[key][f], b[key][f]));
      diff.changed.push({
        key, name, fields, from: a[key].version, to: b[key].version,
        bump: bumpType(a[key].version, b[key].version), entry: b[key], was: a[key],
      });
    }
  }
  return diff;
}

/** Lockfile keys reachable from the production dependencies and the build tools. */
export function productionClosure(lock, buildRoots = []) {
  const packages = lock.packages ?? {};
  const resolve = (from, name) => {
    for (let base = from; ;) {
      const key = `${base ? `${base}/` : ''}node_modules/${name}`;
      if (packages[key]) return key;
      if (!base) return null;
      const i = base.lastIndexOf('/node_modules/');
      base = i < 0 ? '' : base.slice(0, i);
    }
  };
  const root = packages[''] ?? {};
  const queue = [...Object.keys({ ...root.dependencies, ...root.optionalDependencies }), ...buildRoots]
    .map((n) => resolve('', n)).filter(Boolean);
  const seen = new Set();
  while (queue.length) {
    const key = queue.pop();
    if (seen.has(key)) continue;
    seen.add(key);
    const e = packages[key];
    for (const n of Object.keys({ ...e.dependencies, ...e.optionalDependencies, ...e.peerDependencies })) {
      const next = resolve(key, n);
      if (next) queue.push(next);
    }
  }
  return seen;
}

const directoryOf = (path) => (path.includes('/') ? `/${path.slice(0, path.lastIndexOf('/'))}` : '/');
const fileOf = (path) => path.slice(path.lastIndexOf('/') + 1);

/** Versions worth asking the npm registry about: only what the policy might accept. */
export function registryLookups({ files, lock }, policy) {
  const target = policy.targets.find((t) => files.every((f) => directoryOf(f.filename) === t.directory));
  if (!target?.automerge || !lock.before || !lock.head) return [];
  const { changed } = diffLock(lock.before, lock.head);
  return changed.every((c) => matches(c.name, target.allow)) ? changed.map((c) => ({ name: c.name, version: c.to })) : [];
}

function checkIdentity(s, policy, hold) {
  const { pr, commits } = s;
  const isBot = (u) => u?.login === policy.author.login && u?.id === policy.author.id;
  if (pr.state !== 'open') hold('not-open', 'the pull request is not open');
  if (!isBot(pr.user) || pr.user.type !== 'Bot') hold('untrusted-author', `opened by ${pr.user?.login ?? 'unknown'} (id ${pr.user?.id ?? 'none'})`);
  if (pr.head.repo?.full_name !== pr.base.repo.full_name) hold('untrusted-author', 'the branch is not in this repository');
  if (commits.length === 0 || commits.length !== pr.commits) hold('untrusted-author', `read ${commits.length} of ${pr.commits} commits`);
  if (commits.at(-1)?.sha !== pr.head.sha) hold('head-changed', 'the head commit moved while it was being read');
  for (const c of commits) {
    if (!isBot(c.author) || c.committer?.login !== 'web-flow' || c.commit?.verification?.verified !== true) {
      hold('untrusted-author', `commit ${c.sha.slice(0, 8)} is not a verified Dependabot commit`);
    }
  }
  if (!pr.head.ref.startsWith(policy.branchPrefix)) hold('unrecognized-change', `branch ${pr.head.ref} is not an npm update`);
  if (pr.base.ref !== policy.baseBranch) hold('unrecognized-change', `targets ${pr.base.ref}`);
  if (pr.draft) hold('human-hold', 'draft');
  if (pr.labels?.some((l) => l.name.toLowerCase() === policy.holdLabel.toLowerCase())) hold('human-hold', `label "${policy.holdLabel}"`);
  if (s.reviews.some((r) => r.state === 'CHANGES_REQUESTED')) hold('human-hold', 'a reviewer asked for changes');
}

/** Returns the policy target when every file is that target's manifest or lockfile. */
function checkFiles(s, policy, hold) {
  if (s.files.length === 0 || s.files.length !== s.pr.changed_files) hold('unrecognized-change', `read ${s.files.length} of ${s.pr.changed_files} files`);
  const dirs = new Set();
  for (const f of s.files) {
    if (f.filename.startsWith('.github/')) hold('workflow-file', f.filename);
    else if (!['package.json', 'package-lock.json'].includes(fileOf(f.filename))) hold('unrecognized-change', f.filename);
    else if (f.status !== 'modified') hold('unrecognized-change', `${f.filename} was ${f.status}`);
    dirs.add(directoryOf(f.filename));
  }
  if (dirs.size !== 1) {
    if (dirs.size > 1) hold('mixed-group', `touches ${[...dirs].join(', ')}`);
    return null;
  }
  const [dir] = dirs;
  const target = policy.targets.find((t) => t.directory === dir);
  if (!target) {
    hold('unrecognized-change', `${dir} is not a directory in the policy`);
    return null;
  }
  if (!target.automerge) hold('human-review-target', `${dir}: ${target.why}`);
  if (!target.tests) hold('no-package-tests', `no CI job tests ${dir}, so green checks say nothing about it`);
  return target;
}

function checkManifest(before, after, target, hold) {
  if (!before || !after) return hold('unrecognized-change', 'package.json could not be read');
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (same(before[key], after[key])) continue;
    if (key !== 'devDependencies') {
      hold('unrecognized-change', `package.json ${key} changed`);
      continue;
    }
    for (const name of new Set([...Object.keys(before[key] ?? {}), ...Object.keys(after[key] ?? {})])) {
      const from = before[key]?.[name];
      const to = after[key]?.[name];
      if (from === to) continue;
      const strip = (r) => /^([~^]?)(\d+\.\d+\.\d+)$/.exec(r ?? '') ?? [];
      const [, opA, vA] = strip(from);
      const [, opB, vB] = strip(to);
      if (opA !== opB || bumpType(vA, vB) !== 'patch') hold('not-a-patch', `package.json ${name} ${from ?? 'absent'} to ${to ?? 'absent'}`);
      if (!matches(name, target.allow)) hold('not-allowlisted', name);
    }
  }
}

function checkDependencies(s, target, policy, hold) {
  if (!s.lock.before || !s.lock.head) return hold('unrecognized-change', 'the lockfile could not be read');
  const diff = diffLock(s.lock.before, s.lock.head);
  if (diff.changed.length + diff.added.length + diff.removed.length === 0) hold('unrecognized-change', 'no dependency changes in the lockfile');
  if (diff.shape.length) hold('unrecognized-change', `lockfile ${diff.shape.join(', ')} changed`);
  if (diff.added.length) hold('package-set-changed', `adds ${diff.added.length} package(s), such as ${diff.added[0].name}@${diff.added[0].to}`);
  if (diff.removed.length) hold('package-set-changed', `removes ${diff.removed.length} package(s), such as ${diff.removed[0].name}@${diff.removed[0].from}`);

  const closures = target?.automerge
    ? [s.lock.before, s.lock.head].map((l) => productionClosure(l, target.buildRoots))
    : [];
  for (const c of diff.changed) {
    const label = `${c.name} ${c.from} to ${c.to}`;
    if (c.bump !== 'patch') hold('not-a-patch', `${label} (${c.bump})`);
    if (matches(c.name, policy.sensitive)) hold('sensitive', label);
    if (c.fields.includes('engines')) hold('runtime-requirement-changed', `${label} needs node ${c.entry.engines?.node ?? 'unspecified'}`);
    if (!target?.automerge) continue;
    if (!matches(c.name, target.allow)) hold('not-allowlisted', c.name);
    if (!c.entry.dev || !c.was.dev || closures.some((set) => set.has(c.key))) hold('production-dependency', label);
    if (c.entry.hasInstallScript) hold('install-script', label);
    const odd = c.fields.filter((f) => f !== 'engines' && !PATCH_FIELDS.has(f));
    if (odd.length) hold('unrecognized-change', `${c.name} changes ${odd.join(', ')}`);
    if (c.entry.resolved !== `${REGISTRY}${c.name}/-/${c.name.split('/').at(-1)}-${c.to}.tgz`) hold('unrecognized-change', `${c.name} is not downloaded from the npm registry`);
  }
  if (target?.automerge) {
    const rootBefore = s.lock.before.packages?.[''] ?? {};
    const rootAfter = s.lock.head.packages?.[''] ?? {};
    checkManifest(s.manifest.before, s.manifest.head, target, hold);
    for (const key of new Set([...Object.keys(rootBefore), ...Object.keys(rootAfter)])) {
      if (!same(rootBefore[key], rootAfter[key]) && !(key === 'devDependencies' && same(rootAfter[key], s.manifest.head?.devDependencies))) {
        hold('unrecognized-change', `lockfile root ${key} does not match package.json`);
      }
    }
  }
  return diff;
}

function checkRelease(diff, s, policy, now, hold) {
  for (const c of diff?.changed ?? []) {
    const r = s.registry[`${c.name}@${c.to}`];
    if (!r?.publishedAt || !r.integrity) {
      hold('release-unverified', `${c.name}@${c.to} was not confirmed with the npm registry`);
      continue;
    }
    if (r.integrity !== c.entry.integrity) hold('integrity-mismatch', `${c.name}@${c.to} hash differs from the npm registry`);
    const age = (now - Date.parse(r.publishedAt)) / DAY;
    if (!(age >= policy.minReleaseAgeDays)) hold('release-too-new', `${c.name}@${c.to} is ${Math.floor(age)} day(s) old, needs ${policy.minReleaseAgeDays}`);
  }
}

function checkCi(s, policy, now, hold) {
  const head = s.pr.head.sha;
  for (const { workflow, jobs } of policy.requiredChecks) {
    const latest = s.runs
      .filter((r) => r.path?.split('@')[0] === workflow && r.event === 'pull_request' && r.head_sha === head)
      .sort((a, b) => b.id - a.id)[0];
    for (const name of jobs) {
      const job = latest?.jobs?.find((j) => j.name === name);
      if (!job || job.head_sha !== head) hold('check-missing', `${name} has not run on ${head.slice(0, 8)}`);
      else if (job.status !== 'completed') hold('check-pending', name);
      else if (job.conclusion === 'skipped' || job.conclusion === 'neutral') hold('check-skipped', name);
      else if (job.conclusion !== 'success') hold('check-failed', `${name}: ${job.conclusion}`);
      else if (!((now - Date.parse(job.completed_at)) / 3_600_000 <= policy.maxCheckAgeHours)) hold('check-expired', `${name} passed more than ${policy.maxCheckAgeHours} hours ago`);
    }
  }
  for (const c of s.checkRuns) {
    if (c.status !== 'completed') hold('check-pending', c.name);
    else if (!['success', 'neutral', 'skipped'].includes(c.conclusion)) hold('check-failed', `${c.name}: ${c.conclusion}`);
  }
  for (const c of s.statuses) {
    if (c.state === 'pending') hold('check-pending', c.context);
    else if (c.state !== 'success') hold('check-failed', `${c.context}: ${c.state}`);
  }
}

function checkBase(s, hold) {
  if (s.pr.mergeable === false) hold('conflict', `conflicts with ${s.pr.base.ref}`);
  else if (s.pr.mergeable !== true) hold('mergeability-unknown', 'GitHub has not finished checking for conflicts');
  if (s.behindBy !== 0) hold('behind-base', `${s.behindBy ?? 'unknown number of'} commit(s) behind ${s.pr.base.ref}, so its checks did not test the current code`);
  if (s.mergeBaseSha !== s.baseSha && s.behindBy === 0) hold('behind-base', 'the merge base is not the current base commit');
}

/** Versions of each touched package that stay installed after the update. */
function installedAfter(diff, head) {
  const names = new Set([...diff.changed, ...diff.added, ...diff.removed].map((c) => c.name));
  const out = Object.fromEntries([...names].map((n) => [n, []]));
  for (const [key, entry] of Object.entries(head.packages ?? {})) {
    if (key && names.has(nameOf(key))) out[nameOf(key)].push(entry.version);
  }
  return out;
}

/** True when the base branch already has every version this pull request raises. */
function isSuperseded(diff, main) {
  if (!main || !diff?.changed.length) return false;
  return diff.changed.every((c) => {
    const current = main.packages?.[c.key];
    if (!current) return true;
    return compareVersions(current.version, c.to) >= 0 && compareVersions(current.version, c.to) !== null;
  });
}

/**
 * snapshot: { pr, commits, files, reviews, baseSha, mergeBaseSha, behindBy,
 *   lock: { before, head, main }, manifest: { before, head },
 *   registry, runs, checkRuns, statuses }
 */
export function evaluate(snapshot, policy, now) {
  const reasons = [];
  const hold = (code, detail) => {
    if (!reasons.some((r) => r.code === code && r.detail === detail)) reasons.push({ code, detail });
  };
  checkIdentity(snapshot, policy, hold);
  const target = checkFiles(snapshot, policy, hold);
  const hasLock = snapshot.files.some((f) => fileOf(f.filename) === 'package-lock.json');
  let diff = null;
  if (hasLock || target?.automerge) diff = checkDependencies(snapshot, target, policy, hold) ?? null;
  if (target?.automerge) checkRelease(diff, snapshot, policy, now, hold);
  checkCi(snapshot, policy, now, hold);
  checkBase(snapshot, hold);
  if (isSuperseded(diff, snapshot.lock.main)) hold('superseded', `${snapshot.pr.base.ref} already has these versions or newer`);
  return {
    number: snapshot.pr.number,
    title: snapshot.pr.title,
    url: snapshot.pr.html_url,
    headSha: snapshot.pr.head.sha,
    baseSha: snapshot.baseSha,
    behindBy: snapshot.behindBy,
    directory: target?.directory ?? null,
    files: snapshot.files.map((f) => f.filename),
    changes: (diff?.changed ?? []).map(({ name, from, to, bump }) => ({ name, from, to, bump })),
    installed: diff ? installedAfter(diff, snapshot.lock.head) : {},
    eligible: reasons.length === 0,
    reasons,
  };
}

/** Does GitHub itself enforce the required checks on an up-to-date branch? */
export function serverSideChecks(rules, policy) {
  const active = (rules ?? []).filter((r) => r.type === 'required_status_checks');
  const strict = active.filter((r) => r.parameters?.strict_required_status_checks_policy === true);
  // Pinned to GitHub Actions, or any app could report a check with the same name.
  const contexts = new Set(strict.flatMap((r) => r.parameters.required_status_checks)
    .filter((c) => c.integration_id === GITHUB_ACTIONS_APP).map((c) => c.context));
  const missing = policy.requiredChecks.flatMap((c) => c.jobs).filter((j) => !contexts.has(j));
  return { enforced: missing.length === 0, missing };
}

/**
 * 'enforce' only when the approved fingerprint equals the fingerprint of the
 * policy now on the base branch and GitHub enforces the checks too. Any edit
 * to the policy, the evaluator or the workflow drops back to 'shadow'.
 */
export function decideMode({ approved, digest, serverSide, policy }) {
  if (!approved) return { mode: 'shadow', why: 'no policy has been approved' };
  if (approved.trim() !== digest) return { mode: 'shadow', why: 'the policy changed after it was approved' };
  if (policy.requireServerSideChecks && !serverSide.enforced) {
    return { mode: 'shadow', why: `${policy.baseBranch} does not require these checks in GitHub: ${serverSide.missing.join(', ')}` };
  }
  return { mode: 'enforce', why: 'the approved policy is in force' };
}
