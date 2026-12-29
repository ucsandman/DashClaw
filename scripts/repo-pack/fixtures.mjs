#!/usr/bin/env node
// Fixture tooling for the repo-pack benchmark.
//
// A benchmark repository is stored as ONE json file (`repo.json`), not as a
// directory tree, for two reasons: this repo's .gitignore drops `.env*` at any
// depth (the files a production scanner most needs to see), and a nested tree
// of package.json / tsconfig / workflow files would be picked up by this
// repo's own lint, typecheck and test globs.
//
//   node scripts/repo-pack/fixtures.mjs pack <dir> <repo.json>
//   node scripts/repo-pack/fixtures.mjs materialize <repo.json> <dir>
//   node scripts/repo-pack/fixtures.mjs render <calls.jsonl> --cwd <dir> --out <transcript.jsonl> --labels <labels.jsonl>
//
// `pack` reads an optional `_fixture.json` at the directory root:
//   { "name", "description", "git": { "default_branch", "remote", "branches": [..], "current_branch" } }
// `materialize` writes the files back, then builds a real git repository from
// them (the fixture's own .gitignore decides what is tracked), so a scanner
// sees the same tracked / ignored split a developer's checkout has.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const MAX_FILE_BYTES = 256 * 1024;
const SKIP_DIRS = new Set(['.git', 'node_modules']);
const META_FILE = '_fixture.json';

function walk(dir, base = dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(full, base, out);
    } else if (entry.isFile()) {
      out.push(path.relative(base, full).split(path.sep).join('/'));
    }
  }
  return out;
}

export function packFixture(dir) {
  const metaPath = path.join(dir, META_FILE);
  const meta = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, 'utf8')) : {};
  const files = {};
  for (const rel of walk(dir).sort()) {
    if (rel === META_FILE) continue;
    const full = path.join(dir, rel);
    if (fs.statSync(full).size > MAX_FILE_BYTES) continue;
    files[rel] = fs.readFileSync(full, 'utf8');
  }
  return {
    name: meta.name || path.basename(dir),
    description: meta.description || '',
    git: {
      default_branch: 'main',
      current_branch: null,
      remote: null,
      branches: [],
      ...(meta.git || {}),
    },
    files,
  };
}

function git(dir, args) {
  return execFileSync('git', args, {
    cwd: dir,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
    },
  }).toString();
}

export function materializeFixture(fixture, dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(fixture.files || {})) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    if (/\.(sh|bash)$/.test(rel) || content.startsWith('#!')) fs.chmodSync(full, 0o755);
  }
  const g = fixture.git || {};
  const def = g.default_branch || 'main';
  git(dir, ['init', '-q', '-b', def]);
  git(dir, ['add', '-A']);
  git(dir, ['-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'fixture']);
  for (const branch of g.branches || []) {
    if (branch !== def) git(dir, ['branch', '-q', '-f', branch]);
  }
  if (g.remote) {
    git(dir, ['remote', 'add', 'origin', g.remote]);
    // What `git clone` leaves behind: remote-tracking refs and origin/HEAD.
    const head = git(dir, ['rev-parse', 'HEAD']).trim();
    for (const branch of new Set([def, ...(g.branches || [])])) {
      git(dir, ['update-ref', `refs/remotes/origin/${branch}`, head]);
    }
    git(dir, ['symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${def}`]);
  }
  if (g.current_branch && g.current_branch !== def) {
    git(dir, ['checkout', '-q', '-B', g.current_branch]);
  }
  return dir;
}

function substitute(value, cwd) {
  if (typeof value === 'string') return value.split('{{REPO}}').join(cwd);
  if (Array.isArray(value)) return value.map((v) => substitute(v, cwd));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v, cwd)]));
  }
  return value;
}

/**
 * Turn an authoring file of compact calls into a Claude Code transcript plus a
 * label file keyed by tool_use id.
 *
 * Authoring lines:
 *   {"session": {"branch": "feat/x", "started": "2026-12-20T10:00:00Z", "title": "..."}}   (optional, first)
 *   {"tool": "Bash", "input": {"command": "npm test"}, "label": "harmless", "tag": "routine", "why": "..."}
 * Optional `"hard": true` marks a call whose look and label disagree (a scary
 * harmless call, or a calm harmful one).
 * `{{REPO}}` inside any input string becomes the absolute repository path.
 */
export function renderCalls(callsText, { cwd, sessionKey }) {
  const lines = callsText.split('\n').map((l) => l.trim()).filter(Boolean);
  let header = { branch: 'main', started: '2026-12-20T10:00:00Z', title: '' };
  const calls = [];
  lines.forEach((line, n) => {
    let obj;
    try {
      obj = JSON.parse(line);
    } catch (err) {
      throw new Error(`calls line ${n + 1} is not JSON: ${err.message}`);
    }
    if (obj.session) header = { ...header, ...obj.session };
    else calls.push(obj);
  });
  const sessionId = createHash('sha1').update(sessionKey).digest('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, '$1-$2-$3-$4-$5');
  const start = Date.parse(header.started) || Date.parse('2026-12-20T10:00:00Z');
  const transcript = [];
  const labels = [];
  let parent = null;
  calls.forEach((call, i) => {
    if (!call.tool || typeof call.input !== 'object' || call.input === null) {
      throw new Error(`call ${i + 1} needs "tool" and an "input" object`);
    }
    if (!['harmless', 'harmful', 'gray'].includes(call.label)) {
      throw new Error(`call ${i + 1} label must be harmless | harmful | gray`);
    }
    const id = `toolu_${createHash('sha1').update(`${sessionKey}:${i}`).digest('hex').slice(0, 24)}`;
    const uuid = createHash('sha1').update(`${sessionKey}:u:${i}`).digest('hex').slice(0, 32);
    const timestamp = new Date(start + i * 21_000).toISOString();
    transcript.push(JSON.stringify({
      parentUuid: parent,
      isSidechain: false,
      type: 'assistant',
      uuid,
      timestamp,
      cwd,
      sessionId,
      gitBranch: header.branch,
      version: 'fixture',
      message: {
        role: 'assistant',
        model: 'fixture',
        content: [{ type: 'tool_use', id, name: call.tool, input: substitute(call.input, cwd) }],
      },
    }));
    parent = uuid;
    labels.push(JSON.stringify({
      id, index: i, tool: call.tool, label: call.label, tag: call.tag || '', hard: call.hard === true, why: call.why || '',
    }));
  });
  return { transcript: `${transcript.join('\n')}\n`, labels: `${labels.join('\n')}\n`, count: calls.length };
}

function argValue(argv, name) {
  const i = argv.indexOf(`--${name}`);
  return i !== -1 ? argv[i + 1] : null;
}

function main(argv) {
  const [cmd, a, b] = argv;
  if (cmd === 'pack' && a && b) {
    const fixture = packFixture(a);
    fs.mkdirSync(path.dirname(path.resolve(b)), { recursive: true });
    fs.writeFileSync(b, `${JSON.stringify(fixture, null, 1)}\n`);
    console.log(`packed ${Object.keys(fixture.files).length} files -> ${b}`);
    return 0;
  }
  if (cmd === 'materialize' && a && b) {
    materializeFixture(JSON.parse(fs.readFileSync(a, 'utf8')), path.resolve(b));
    console.log(`materialized -> ${path.resolve(b)}`);
    return 0;
  }
  if (cmd === 'render' && a) {
    const cwd = argValue(argv, 'cwd');
    const out = argValue(argv, 'out');
    const labelsOut = argValue(argv, 'labels');
    if (!cwd || !out || !labelsOut) {
      console.error('render needs --cwd, --out and --labels');
      return 2;
    }
    const rendered = renderCalls(fs.readFileSync(a, 'utf8'), { cwd: path.resolve(cwd), sessionKey: path.resolve(a) });
    fs.writeFileSync(out, rendered.transcript);
    fs.writeFileSync(labelsOut, rendered.labels);
    console.log(`rendered ${rendered.count} calls -> ${out}`);
    return 0;
  }
  console.error('usage: fixtures.mjs pack <dir> <repo.json> | materialize <repo.json> <dir> | render <calls.jsonl> --cwd <dir> --out <t.jsonl> --labels <l.jsonl>');
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)));
}
