import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { TARGET_KINDS } from '@/lib/guard/repo-boundary';
import { neverAsked, newlyNeverAsked, packNeverAsked } from '@/lib/guardrails/repo-pack-exemptions';
import { planRepoPackImport } from '@/lib/guardrails/import-pack';

const HASH = '0123456789abcdef';
const row = (rules: Record<string, unknown>, name = 'shop: production changes') => ({ name, policy_type: 'repo_boundary', rules: { action: 'require_approval', short_list: true, _repo: HASH, ...rules } });
const live = (rules: Record<string, unknown>, name?: string) => ({ ...row(rules, name), id: 'gp_1', active: 1 });

describe('what a repository rule lets through', () => {
  it('says every exempting field in plain words, grouped by the reason', () => {
    expect(neverAsked({
      boundary: 'production',
      safe: { host: ['db.staging.example', 'localhost'], stage: ['staging'], db: [] },
      reads: [
        { run: 'make logs' }, { run: 'npm run check', unless: [] },
        { run: 'npm run backfill', unless: ['--apply', 'APPLY'] },
        { run: './scripts/tf.sh', as: 'terraform', skip: 1 }, { run: './scripts/sql.sh', as: 'psql' },
      ],
      scoped: ['npm run migrate'], free: ['dist'],
      safe_default: [{ run: 'serverless deploy', unless: ['--stage', 'STAGE'] }, { run: 'npm run sync' }],
    })).toEqual([
      { what: 'Hosts taken as not production', names: ['db.staging.example', 'localhost'] },
      { what: 'Environments taken as not production', names: ['staging'] },
      { what: 'Commands taken as changing nothing', names: ['make logs', 'npm run check'] },
      { what: 'Commands taken as changing nothing until `--apply` or `APPLY` is given', names: ['npm run backfill'] },
      { what: 'Commands judged only by what they hand to `terraform`, after their first word', names: ['./scripts/tf.sh'] },
      { what: 'Commands judged only by what they hand to `psql`', names: ['./scripts/sql.sh'] },
      { what: 'Commands asked about only when they are given production', names: ['npm run migrate'] },
      { what: 'Commands that go to a test target unless another is named, for instance with `--stage` or `STAGE`', names: ['serverless deploy'] },
      { what: 'Commands that go to a test target unless another is named', names: ['npm run sync'] },
      { what: 'Folders and files free to delete', names: ['dist'] },
      { what: 'Deletes that name no database, except with a command this pack takes as production by default', names: [] },
    ]);
    expect(neverAsked({ boundary: 'production', unproven_db: true })).toEqual([]);
    expect(neverAsked({ boundary: 'deploy', commands: ['make ship'] })).toEqual([]);
  });

  it('has words for every kind of name the guard knows', () => {
    for (const kind of TARGET_KINDS) expect(neverAsked({ safe: { [kind]: ['x'] } })[0]!.what).not.toContain('(');
  });

  it('lists a pack once per name, and compares two lists by name and reason', () => {
    const pack = packNeverAsked([row({ boundary: 'deploy', safe: { host: ['a'] } }), row({ boundary: 'deploy', safe: { host: ['a', 'b'] } }), { policy_type: 'rate_limit', rules: { free: ['x'] } }]);
    expect(pack).toEqual([{ what: 'Hosts taken as not production', names: ['a', 'b'] }]);
    expect(newlyNeverAsked(pack, [{ what: 'Hosts taken as not production', names: ['b', 'c'] }, { what: 'Folders and files free to delete', names: ['a'] }]))
      .toEqual([{ what: 'Hosts taken as not production', names: ['c'] }, { what: 'Folders and files free to delete', names: ['a'] }]);
  });

  it('a rewrite reports new and dropped exemptions apart from what it asks about', () => {
    const before = { boundary: 'production', targets: { host: ['db.live'] }, safe: { host: ['db.staging'] }, reads: [{ run: 'npm run backfill', unless: ['--apply'] }], unproven_db: true };
    const now = { ...before, targets: { host: ['db.live', 'db.eu'] }, safe: { host: ['db.staging', 'db.live2'] }, reads: [{ run: 'npm run backfill' }], unproven_db: undefined, common_forms: true };
    const { changes: [change] } = planRepoPackImport([live(before)], [row(now)], HASH);
    expect(change).toMatchObject({
      change: 'update',
      added: ['production host: db.eu', 'the forms every repository shares, such as names that say production and scripts that say they ship'],
      removed: ['deletes in a database whose address the repository does not show'],
      lets_through: [
        { what: 'Hosts taken as not production', names: ['db.live2'] },
        // The same command, no longer stopped by --apply.
        { what: 'Commands taken as changing nothing', names: ['npm run backfill'] },
        { what: 'Deletes that name no database, except with a command this pack takes as production by default', names: [] },
      ],
      no_longer_lets_through: [{ what: 'Commands taken as changing nothing until `--apply` is given', names: ['npm run backfill'] }],
    });
  });

  it('a new line reports only what the lines that are on do not let through already', () => {
    const { changes } = planRepoPackImport([live({ boundary: 'deploy', safe: { host: ['a'] } }, 'shop: ship commands')], [
      row({ boundary: 'deploy', safe: { host: ['a', 'b'] } }, 'shop: pushes that deploy'),
    ], HASH);
    expect(changes).toEqual([{ name: 'shop: pushes that deploy', change: 'add', interrupts: true, lets_through: [{ what: 'Hosts taken as not production', names: ['b'] }] }]);
  });

  // A field the guard reads and the comparison does not know must not vanish.
  it('no field of a rule can change without a word in the comparison', () => {
    const source = readFileSync('app/lib/guard/repo-boundary.ts', 'utf8');
    const body = /export interface RepoBoundaryRules \{([\s\S]*?)\n\}/.exec(source)![1]!;
    const fields = [...body.matchAll(/^ {2}(\w+)\??: ([^;]+);/gm)].filter(([, name]) => !name!.startsWith('_'));
    expect(fields.length).toBeGreaterThan(15);
    for (const [, name, type] of fields) {
      const value = type!.trim() === 'TargetSet' ? { host: ['x'] } : /^(?:ReadOnlyRun|SafeDefaultRun)\[\]$/.test(type!.trim()) ? [{ run: 'x' }] : type!.endsWith('[]') ? ['x'] : type!.trim() === 'boolean' ? true : name === 'action' ? 'warn' : 'x';
      const { changes: [change] } = planRepoPackImport([live({ boundary: 'irreplaceable' })], [row({ boundary: 'irreplaceable', [name!]: value })], HASH);
      const said = change!.change === 'update' ? change!.added.length + change!.lets_through.length : 0;
      expect(said, name).toBeGreaterThan(0);
    }
  });
});
