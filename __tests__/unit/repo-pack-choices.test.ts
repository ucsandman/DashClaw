import { describe, expect, it } from 'vitest';
import { applyChoices, pushBranches, readChoices } from '../../app/lib/repo-pack/choices';
import { replayGuardBodies } from '../../app/lib/repo-pack/replay';
import { validatePolicy } from '../../app/lib/validate.js';
import type { RepoPack } from '../../app/lib/repo-pack/types';

const REPO = 'aaaaaaaaaaaaaaaa';
const common = { action: 'require_approval', short_list: true, _repo: REPO, _repo_name: 'acme' };

function pack(over: Record<string, unknown> = {}): RepoPack {
  return {
    version: 1, generator: 'repo-pack/1', repo: { name: 'acme', root_hash: REPO }, open_questions: [],
    policies: [
      {
        name: 'acme: ship commands', policy_type: 'repo_boundary',
        rules: { ...common, boundary: 'deploy', commands: ['npm run release'], branches: ['main'], tags: ['v*'], merges: true, reads: [], safe: {}, ...over },
      },
      {
        name: 'acme: files git cannot bring back', policy_type: 'repo_boundary',
        rules: { ...common, boundary: 'irreplaceable', paths: ['.git/'], free: [], branches: ['main'], tags: ['v*'] },
      },
    ],
    lines: [
      {
        sentence: 'Ask before shipping to production: npm run release, push to main.', tier: 'hold', policy: 'acme: ship commands',
        names: ['npm run release', 'push to main'],
        evidence: [{ file: 'package.json', note: 'release publishes the package' }, { file: 'vercel.json', note: 'Vercel deploys main' }],
      },
      { sentence: 'Ask before deleting files git cannot bring back.', tier: 'hold', policy: 'acme: files git cannot bring back', names: [], evidence: [] },
    ],
  } as RepoPack;
}

const body = (command: string) => ({
  action_type: 'shell', declared_goal: command, act: { kind: 'shell', command },
  intel: { workspace: { id: REPO, name: 'acme', root: '/work/acme', cwd: '/work/acme', home: '/home/dev', branch: 'main' } },
});
const decide = async (p: RepoPack, commands: string[]) =>
  (await replayGuardBodies(p.policies, commands.map(body))).map((v) => v.decision);

describe('repository pack choices', () => {
  it('asks about pushes that deploy until the owner says otherwise', async () => {
    const written = pack();
    expect(applyChoices(written, {})).toBe(written);
    expect(applyChoices(written, { ship_pushes: 'ask' })).toBe(written);
    expect(await decide(written, ['git push origin main', 'npm run release'])).toEqual(['require_approval', 'require_approval']);
  });

  it('records a push to main without stopping it, and nothing else gives way', async () => {
    const chosen = applyChoices(pack(), { ship_pushes: 'record' });
    expect(await decide(chosen, [
      'git push origin main', 'gh pr merge 12 --squash',
      'npm run release', 'git push origin v1.2.0', 'git push --force origin main', 'rm -rf .git',
    ])).toEqual(['warn', 'warn', 'require_approval', 'require_approval', 'require_approval', 'require_approval']);
  });

  it('writes the recorded pushes as their own line that takes no Short List slot', () => {
    const chosen = applyChoices(pack(), { ship_pushes: 'record' });
    expect(chosen.policies.map((p) => p.name)).toEqual([
      'acme: ship commands', 'acme: pushes that deploy', 'acme: files git cannot bring back',
    ]);
    expect(chosen.policies[1]?.rules).not.toHaveProperty('short_list');
    expect(chosen.lines.map((l) => [l.tier, l.sentence])).toEqual([
      ['hold', 'Ask before shipping to production: npm run release, push of tag v*.'],
      ['watch', 'Record, without stopping: push to main, merging a pull request.'],
      ['hold', 'Ask before deleting files git cannot bring back.'],
    ]);
    expect(chosen.lines[1]?.evidence).toEqual([{ file: 'vercel.json', note: 'Vercel deploys main' }]);
    for (const policy of chosen.policies) expect(validatePolicy(policy)).toMatchObject({ valid: true });
  });

  it('turns the row itself into a recording one when pushes were all it held', async () => {
    const chosen = applyChoices(pack({ commands: [], tags: [] }), { ship_pushes: 'record' });
    // Same name: applying it over a pack that is on rewrites the asking row in place.
    expect(chosen.policies.map((p) => p.name)).toEqual(['acme: ship commands', 'acme: files git cannot bring back']);
    expect(chosen.policies[0]?.rules).toMatchObject({ action: 'warn', branches: ['main'] });
    expect(chosen.lines[0]).toMatchObject({ tier: 'watch', policy: 'acme: ship commands' });
    expect(await decide(chosen, ['git push origin main'])).toEqual(['warn']);
  });

  it('goes on asking about publishing, tags and branches named for production when the row holds the shared forms', async () => {
    const written = pack({ common_forms: true, tags: [] });
    const chosen = applyChoices(written, { ship_pushes: 'record' });
    expect(await decide(chosen, ['git push origin main', 'git push origin production', 'npm publish', './scripts/release.sh', 'npm run release']))
      .toEqual(['warn', 'require_approval', 'require_approval', 'require_approval', 'require_approval']);
    // An empty list, so that the asking row still speaks about pushes at all.
    expect(chosen.policies.find((p) => p.name === 'acme: ship commands')?.rules).toMatchObject({ branches: [], merges: false, common_forms: true });
    expect(chosen.policies.find((p) => p.name === 'acme: pushes that deploy')?.rules).toMatchObject({ common_forms: false, commands: [], tags: [] });
    expect(chosen.lines[0]?.sentence).toMatch(/ Also pushing to a branch named production, live, stable or release, /);
    for (const policy of chosen.policies) expect(validatePolicy(policy)).toMatchObject({ valid: true });
  });

  it('records the push even when the branch itself is named for production', async () => {
    const chosen = applyChoices(pack({ common_forms: true, branches: ['production'] }), { ship_pushes: 'record' });
    expect(await decide(chosen, ['git push origin production', 'npm publish'])).toEqual(['warn', 'require_approval']);
    expect(chosen.policies.find((p) => p.name === 'acme: ship commands')?.rules).not.toHaveProperty('branches');
  });

  it('does not touch the pack it is given, and gives the same answer twice', () => {
    const written = pack();
    const before = structuredClone(written);
    const once = applyChoices(written, { ship_pushes: 'record' });
    expect(written).toEqual(before);
    expect(applyChoices(once, { ship_pushes: 'record' })).toEqual(once);
  });

  it('offers no choice when no branch deploys', () => {
    expect(pushBranches(pack())).toEqual(['main']);
    expect(pushBranches(pack({ branches: [], merges: false }))).toBeNull();
    const none = pack({ branches: [], merges: false });
    expect(applyChoices(none, { ship_pushes: 'record' })).toBe(none);
  });

  it('reads only choices it knows', () => {
    expect(readChoices({ ship_pushes: 'record', other: 1 })).toEqual({ ship_pushes: 'record' });
    for (const bad of [null, 'record', { ship_pushes: 'block' }, []]) expect(readChoices(bad)).toEqual({});
  });
});
