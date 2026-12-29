#!/usr/bin/env node
/**
 * Keep .gitignore's derived-files block in step with release.json.
 *
 *   node scripts/release/gitignore.mjs           check (exit 1 on drift or on a tracked derived file)
 *   node scripts/release/gitignore.mjs --write   rewrite the block
 *
 * release.json is the one list of derived files. This block is the only other
 * place the list appears, and the unit test runs this check, so the two cannot
 * drift apart and a derived file cannot be committed by accident.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const { isCheckout } = createRequire(import.meta.url)('./lib/versions.cjs');

const BEGIN = '# >>> derived files (managed from release.json: node scripts/release/gitignore.mjs --write) >>>';
const END = '# <<< derived files <<<';

export function expectedBlock(manifest) {
  const lines = manifest.derived.map((d) => `/${d.path.endsWith('/**') ? `${d.path.slice(0, -3)}/` : d.path}`);
  return [
    BEGIN,
    '# Built by `npm run derive` from the sources named in release.json. Never commit',
    '# these on main; the release workflow commits them only on the release commit.',
    ...lines,
    END,
  ].join('\n');
}

export function check(root) {
  const manifest = JSON.parse(readFileSync(join(root, 'release.json'), 'utf8'));
  const text = readFileSync(join(root, '.gitignore'), 'utf8').replace(/\r\n/g, '\n');
  const problems = [];
  const start = text.indexOf(BEGIN);
  const end = text.indexOf(END);
  const expected = expectedBlock(manifest);
  if (start < 0 || end < 0 || text.slice(start, end + END.length) !== expected) {
    problems.push('.gitignore derived block is out of step with release.json (run: node scripts/release/gitignore.mjs --write)');
  }
  let tracked = [];
  // A tree that is not the top of its own checkout (a release tarball) has no
  // index of ours to inspect.
  if (!isCheckout(root)) return { problems, expected };
  try {
    const specs = manifest.derived.map((d) => (d.path.endsWith('/**') ? d.path.slice(0, -3) : d.path));
    tracked = execFileSync('git', ['ls-files', '--', ...specs], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\n').filter(Boolean);
  } catch {
    /* not a git checkout (release tarball): nothing to check */
  }
  // On a release commit the derived files are tracked on purpose. A release
  // commit never reaches main or a pull request, so in CI for those two the
  // exception does not apply: committing the stamp file cannot switch this off.
  let isRelease = false;
  if (!/^refs\/(heads\/main$|pull\/)/.test(process.env.GITHUB_REF || '')) {
    try {
      execFileSync('git', ['cat-file', '-e', 'HEAD:release/stamp.json'], { cwd: root, stdio: 'ignore' });
      isRelease = true;
    } catch { /* a normal commit */ }
  }
  if (!isRelease && tracked.length) {
    problems.push(`derived files are tracked by git, remove them with \`git rm --cached\`:\n  ${tracked.join('\n  ')}`);
  }
  return { problems, expected };
}

function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  if (process.argv.includes('--write')) {
    const manifest = JSON.parse(readFileSync(join(root, 'release.json'), 'utf8'));
    const path = join(root, '.gitignore');
    let text = readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
    const start = text.indexOf(BEGIN);
    const end = text.indexOf(END);
    const block = expectedBlock(manifest);
    text = start >= 0 && end >= 0
      ? text.slice(0, start) + block + text.slice(end + END.length)
      : `${text.replace(/\n*$/, '\n')}\n${block}\n`;
    writeFileSync(path, text);
    process.stdout.write('.gitignore derived block written\n');
    return;
  }
  const { problems } = check(root);
  if (problems.length) {
    process.stderr.write(`${problems.join('\n')}\n`);
    process.exit(1);
  }
  process.stdout.write('derived files: ignored, untracked, and in step with release.json\n');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
