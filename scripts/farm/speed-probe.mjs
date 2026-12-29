// Temporary: where do the seconds of a first run go on Windows? Removed once
// the answer is in cli/lib/up.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

const loadTar = (dir) => createRequire(join(dir, 'x.js'))('tar');

if (!isMainThread) {
  const { file, cwd, part, parts, deps, only, noMtime } = workerData;
  const tar = loadTar(deps);
  let n = 0;
  const wanted = only ? new RegExp(only) : null;
  tar.x({ file, cwd, strip: 1, sync: true, noMtime, filter: (p, e) => e.type === 'File' && (!wanted || wanted.test(p)) && n++ % parts === part });
  parentPort.postMessage(n);
} else {
  const root = mkdtempSync(join(tmpdir(), 'probe-'));
  const dir = (name) => { const d = join(root, name); mkdirSync(d, { recursive: true }); return d; };
  const out = [];
  const timed = async (name, fn) => {
    const t = performance.now();
    let note = '';
    try { note = (await fn()) ?? ''; } catch (e) { note = `failed: ${e.message.split('\n')[0].slice(0, 120)}`; }
    const line = `${((performance.now() - t) / 1000).toFixed(1).padStart(6)}s  ${name}  ${note}`;
    out.push(line); console.log(line);
  };
  const sh = (cmd, cwd) => { const r = spawnSync(cmd, { shell: true, cwd, encoding: 'utf8' }); return `exit ${r.status} ${(r.status ? r.stderr : '').trim().split('\n').pop().slice(0, 140)}`; };
  const get = async (url, file) => { const b = Buffer.from(await (await fetch(url)).arrayBuffer()); writeFileSync(file, b); return `${(b.length / 1e6).toFixed(1)} MB`; };
  const target = process.argv[2];
  const PG = '18.4.0-beta.17';

  await timed('docker --version', () => sh('docker --version'));
  await timed('docker info', () => sh('docker info --format "{{.OSType}}"'));
  await timed('docker run postgres:16-alpine', () => sh('docker run --rm postgres:16-alpine true'));

  const deps = dir('deps'); writeFileSync(join(deps, 'package.json'), '{}');
  await timed('npm install tar yaml (cold cache)', () => sh(`npm install tar@7 yaml --no-audit --no-fund --cache "${dir('c1')}"`, deps));
  const epg = dir('epg'); writeFileSync(join(epg, 'package.json'), '{}');
  await timed('npm install embedded-postgres (cold cache)', () => sh(`npm install embedded-postgres@${PG} --no-audit --no-fund --cache "${dir('c2')}"`, epg));

  const pgFile = join(root, 'pg.tgz'); const nextFile = join(root, 'next.tgz');
  await timed('download postgres package', () => get(`https://registry.npmjs.org/@embedded-postgres/${target}/-/${target}-${PG}.tgz`, pgFile));
  await timed('download next package', () => get('https://registry.npmjs.org/next/-/next-16.0.0.tgz', nextFile));

  const tar = loadTar(deps);
  const app = String.raw`/dist/(?!compiled/(?:@babel|babel|webpack))`;
  const workers = (file, cwd, parts, only, noMtime = true) => Promise.all(Array.from({ length: parts }, (_, part) => new Promise((ok, no) => {
    const w = new Worker(fileURLToPath(import.meta.url), { workerData: { file, cwd, part, parts, deps, only, noMtime } });
    w.on('message', (n) => { ok(n); }); w.on('error', no);
  }))).then((r) => `${r.reduce((a, b) => a + b, 0)} files`);
  const PG_NEEDED = String.raw`/native/(?!share/(?:locale|doc|man)|include)`;
  for (const round of [1, 2]) {
    await timed(`app: tar.x as today #${round}`, () => tar.x({ file: nextFile, cwd: dir(`a${round}`), strip: 1, filter: (p) => new RegExp(app).test(p) }));
    await timed(`app: 1 worker, sync #${round}`, () => workers(nextFile, dir(`b${round}`), 1, app));
    await timed(`app: 4 workers #${round}`, () => workers(nextFile, dir(`c${round}`), 4, app));
    await timed(`app: 8 workers #${round}`, () => workers(nextFile, dir(`d${round}`), 8, app));
    await timed(`postgres: tar.x #${round}`, () => tar.x({ file: pgFile, cwd: dir(`e${round}`), strip: 1 }));
    await timed(`postgres: 4 workers, all #${round}`, () => workers(pgFile, dir(`f${round}`), 4, null));
    await timed(`postgres: 4 workers, needed #${round}`, () => workers(pgFile, dir(`g${round}`), 4, PG_NEEDED));
  }
  const exe = process.platform === 'win32' ? '.exe' : '';
  await timed('initdb from the needed files', () => sh(`"${join(root, 'g1', 'native', 'bin', `initdb${exe}`)}" -D "${join(root, 'data')}" -U postgres -A trust --no-sync -E UTF8 --no-locale`));
  if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, `\`\`\`\n${out.join('\n')}\n\`\`\`\n`);
  void readFileSync;
}
