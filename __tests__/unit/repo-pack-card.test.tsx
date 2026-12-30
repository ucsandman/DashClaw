import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: React.ReactNode }) => <a href={href} {...props}>{children}</a>,
}));

import PackGallery from '@/policies/packs/PackGallery';
import type { RepoPackView } from '@/lib/repo-pack/proposal';

const HASH = '0123456789abcdef';
const NOTHING_ON = { cap: 10, used_now: 5, used_after: 7, over_by: 0, candidates: [] };

function pack(over: Partial<RepoPackView> = {}): RepoPackView {
  return {
    repo: { name: 'shop', root_hash: HASH },
    status: 'proposed',
    generated_at: '2026-12-29T10:00:00.000Z',
    sent_by: { kind: 'key', name: 'build box' },
    decided_at: null,
    generator: 'g1',
    pack_hash: 'h1',
    lines: [
      { tier: 'hold', policy: 'shop: ship commands', sentence: 'Ask before shipping to production: npm run deploy.', names: ['npm run deploy'], evidence: [{ file: 'package.json', line: 7, note: 'deploy runs vercel deploy.' }] },
      { tier: 'watch', policy: 'Rate limit', sentence: 'Record a burst of actions.', names: [], evidence: [] },
      { tier: 'free', policy: null, sentence: 'Free to delete without asking: dist.', names: ['dist'], evidence: [] },
    ] as unknown as RepoPackView['lines'],
    open_questions: ['Is staging.example production?'],
    never_asked: [
      { what: 'Hosts taken as not production', names: ['db.staging.acme.example', 'localhost'] },
      { what: 'Commands taken as changing nothing until `--apply` is given', names: ['npm run backfill'] },
      { what: 'Deletes that name no database, except with a command this pack takes as production by default', names: [] },
    ],
    policies: [{ name: 'shop: ship commands', policy_type: 'repo_boundary', rules: { _repo: HASH, commands: ['npm run deploy'] } }] as unknown as RepoPackView['policies'],
    replay: {
      calls: 240, interrupts_now: 1, interrupts_with_pack: 3,
      stopped: [{ text: 'npm run deploy', reason: '`npm run deploy` is one of this repository\'s ship commands.', decision: 'require_approval', policy: 'shop: ship commands', stopped_now: true }],
    },
    push_choice: null,
    changes: {
      changes: [{ name: 'shop: ship commands', change: 'add', interrupts: true, lets_through: [] }],
      stale: [], has_applied: false, slots: NOTHING_ON,
    },
    ...over,
  };
}

type Reply = { status?: number; body: unknown };
/** Serves the page's read from `views` (one per load, the last repeats) and each write from `replies`. */
function serve(views: RepoPackView[][], replies: Record<string, Reply> = {}) {
  let load = 0;
  const calls: Array<{ url: string; method: string; body: unknown }> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit = {}) => {
    const method = options.method ?? 'GET';
    if (method === 'GET') {
      const repo_packs = views[Math.min(load, views.length - 1)];
      load += 1;
      return { ok: true, status: 200, json: async () => ({ templates: [], repo_packs }) };
    }
    calls.push({ url: String(url), method, body: options.body ? JSON.parse(String(options.body)) : null });
    const { status = 200, body } = replies[`${method} ${String(url).split('?')[0]}`] ?? { body: {} };
    return { ok: status < 400, status, json: async () => body };
  }));
  return calls;
}

const card = async () => within(await screen.findByRole('article', { name: 'Pack for shop' }));
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('"Written from this repository" on /policies/packs', () => {
  it('explains itself when no pack has been written', async () => {
    serve([[]]);
    const { container } = render(<PackGallery />);
    expect(await screen.findByRole('heading', { name: 'Written from this repository' })).toBeTruthy();
    expect(screen.getByText(/One is written the next time an agent session starts/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Turn on this pack' })).toBeNull();
    // The anchor /connect links to.
    expect(container.querySelector('#repository-pack')).not.toBeNull();
  });

  it('shows the replay, the evidence, the open question and what is free to delete', async () => {
    serve([[pack()]]);
    render(<PackGallery />);
    const view = await card();
    expect(view.getByText(/On your last/).textContent).toBe(
      'On your last 240 recorded actions this pack would have interrupted you 3 times. Your rules today would have interrupted you 1 time.',
    );
    expect(view.getByText('The latest 1 call it would have stopped')).toBeTruthy();
    expect(view.getByText(/Your rules today stop this too/)).toBeTruthy();
    expect(view.getByText('package.json:7')).toBeTruthy();
    expect(view.getByText('Is staging.example production?')).toBeTruthy();
    expect(view.getByText('Free to delete without asking: dist.')).toBeTruthy();
    // Nothing has been turned on yet, so there is nothing to compare with.
    expect(view.queryByRole('button', { name: 'See what changes' })).toBeNull();
  });

  it('says so when no recorded calls were found', async () => {
    serve([[pack({ replay: { calls: 0, interrupts_now: 0, interrupts_with_pack: 0, stopped: [] } })]]);
    render(<PackGallery />);
    expect((await card()).getByText(/nothing to try this pack on yet/)).toBeTruthy();
  });

  it('"Turn on this pack" posts exactly the rows on screen and reports what happened', async () => {
    const on = pack({
      status: 'applied', decided_at: '2026-12-29T11:00:00.000Z',
      changes: { changes: [{ name: 'shop: ship commands', change: 'same', id: 'gp_1' }], stale: [], has_applied: true, slots: NOTHING_ON },
    });
    const calls = serve([[pack()], [on]], {
      'POST /api/policies/import': { status: 201, body: { added: ['shop: ship commands'], updated: [], unchanged: [], kept: ['A'], kept_off: ['B'], stale: ['C'], errors: [] } },
    });
    render(<PackGallery />);
    await card();
    click('Turn on this pack');
    const status = await screen.findByRole('status');
    expect(status.textContent).toContain('This pack is on: 1 line added, 1 line already there.');
    expect(status.textContent).toContain('Off before, and left off: B.');
    expect(calls).toEqual([{ url: '/api/policies/import', method: 'POST', body: { repo_pack: { root_hash: HASH, policies: pack().policies } } }]);
    expect(screen.queryByRole('button', { name: 'Turn on this pack' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Not now' })).toBeNull();
    click('Show its lines');
    expect(screen.getByText('Ask before shipping to production: npm run deploy.')).toBeTruthy();
    // "Your rules today" was measured before the pack was on.
    expect(screen.getByText(/On your last/).textContent).toBe('On your last 240 recorded actions this pack would have interrupted you 3 times.');
    expect(screen.queryByText(/Your rules today/)).toBeNull();
  });

  it('names what to turn off when the Short List is full, and turns it off with a click', async () => {
    const full = pack({
      changes: { changes: [{ name: 'shop: ship commands', change: 'add', interrupts: true, lets_through: [] }], stale: [], has_applied: false, slots: { cap: 10, used_now: 10, used_after: 11, over_by: 1, candidates: [{ id: 'gp_9', name: 'Old line' }] } },
    });
    const calls = serve([[full], [pack()]], { 'PATCH /api/policies': { body: { policy: { id: 'gp_9', active: 0 } } } });
    render(<PackGallery />);
    await card();
    expect(screen.getByRole('group', { name: 'Make room on the Short List' }).textContent).toContain('this pack needs 1 more slot');
    expect((screen.getByRole('button', { name: 'Turn on this pack' }) as HTMLButtonElement).disabled).toBe(true);
    click('Turn off Old line');
    await waitFor(() => expect(screen.queryByRole('group', { name: 'Make room on the Short List' })).toBeNull());
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'PATCH', body: { id: 'gp_9', active: false } });
    expect((screen.getByRole('button', { name: 'Turn on this pack' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('shows the same help when the list filled up after the page loaded', async () => {
    serve([[pack()]], {
      'POST /api/policies/import': { status: 409, body: { code: 'SHORT_LIST_FULL', error: 'full', over_by: 2, turn_off_candidates: [{ id: 'gp_9', name: 'Old line' }] } },
    });
    render(<PackGallery />);
    await card();
    click('Turn on this pack');
    expect((await screen.findByRole('alert')).textContent).toContain('this pack needs 2 more slots');
    expect(screen.getByRole('button', { name: 'Turn off Old line' })).toBeTruthy();
  });

  it('"See what changes" compares with the pack that is on', async () => {
    serve([[pack({
      changes: {
        changes: [
          { name: 'shop: ship commands', change: 'update', id: 'gp_1', added: ['ship command: npm run deploy:eu'], removed: ['ship command: npm run old'], turns_on: false, interrupts: true,
            lets_through: [{ what: 'Hosts taken as not production', names: ['db.new.acme.example', 'db.live.acme.example'] }],
            no_longer_lets_through: [{ what: 'Folders and files free to delete', names: ['uploads'] }] },
          { name: 'shop: files git cannot bring back', change: 'add', interrupts: true, lets_through: [{ what: 'Folders and files free to delete', names: ['dist'] }] },
          { name: 'Machine trust files', change: 'kept', id: 'gp_2', active: false },
          { name: 'Rate limit', change: 'kept', id: 'gp_3', active: true },
        ],
        stale: [{ id: 'gp_4', name: 'shop: production changes', interrupts: true }], has_applied: true, slots: NOTHING_ON,
      },
    })]]);
    render(<PackGallery />);
    const view = await card();
    expect(view.getByText(/This pack differs from the one you turned on/)).toBeTruthy();
    click('See what changes');
    const text = screen.getByRole('region', { name: 'What changes' }).textContent;
    expect(text).toContain('shop: ship commands is rewritten.');
    expect(text).toContain('Adds ship command: npm run deploy:eu.');
    expect(text).toContain('Drops ship command: npm run old.');
    expect(text).toContain('Never asked about from now onHosts taken as not production: db.new.acme.example, db.live.acme.example.');
    expect(text).toContain('No longer let throughFolders and files free to delete: uploads.');
    expect(text).toContain('shop: files git cannot bring back is new.Never asked aboutFolders and files free to delete: dist.');
    expect(text).toContain('Machine trust files is off now and stays off.');
    expect(text).toContain('shop: production changes is no longer part of the pack. It can still stop your agent until you turn it off.');
    expect(text).toContain('1 line stays as it is.');
  });

  it('"Not now" sets it aside, "Show it again" brings it back', async () => {
    const calls = serve([[pack()], [pack({ status: 'dismissed', decided_at: '2026-12-29T11:00:00.000Z' })], [pack()]]);
    render(<PackGallery />);
    await card();
    click('Not now');
    await screen.findByRole('button', { name: 'Show it again' });
    expect(screen.getByText(/Nothing from it is on\./)).toBeTruthy();
    expect(screen.queryByText(/On your last/)).toBeNull();
    click('Show it again');
    await screen.findByRole('button', { name: 'Turn on this pack' });
    expect(calls.map((c) => c.body)).toEqual([
      { repo_pack: { root_hash: HASH, pack_hash: 'h1', status: 'dismissed' } },
      { repo_pack: { root_hash: HASH, pack_hash: 'h1', status: 'proposed' } },
    ]);
  });

  it('shows the newer pack when the one on screen was replaced before "Not now"', async () => {
    serve([[pack()], [pack({ pack_hash: 'h2', open_questions: ['A question from the newer pack?'] })]], {
      'POST /api/policies/generate': { status: 409, body: { code: 'STALE_REPO_PACK', error: 'A newer pack was written.' } },
    });
    render(<PackGallery />);
    await card();
    click('Not now');
    expect((await screen.findByRole('alert')).textContent).toBe('A newer pack was written.');
    expect(await screen.findByText('A question from the newer pack?')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Show it again' })).toBeNull();
  });

  it('lists what a new pack never asks about, closed and with the number in sight', async () => {
    serve([[pack()]]);
    render(<PackGallery />);
    await card();
    const group = within(screen.getByRole('group', { name: 'Never asked about' }));
    const summary = group.getByText('4 things it lets through');
    expect((summary.closest('details') as HTMLDetailsElement).open).toBe(false);
    expect(group.getByText('db.staging.acme.example')).toBeTruthy();
    expect(group.getByRole('list', { name: 'Commands taken as changing nothing until --apply is given', hidden: true }).textContent).toBe('npm run backfill');
    expect(group.getByText(/^Deletes that name no database/)).toBeTruthy();
  });

  it('says who sent the digest and when', async () => {
    const line = async (sent_by: RepoPackView['sent_by']) => {
      serve([[pack({ sent_by })]]);
      const { unmount } = render(<PackGallery />);
      const text = (await card()).getByText(/^(Sent|Written)/).textContent;
      unmount();
      return text;
    };
    expect(await line({ kind: 'key', name: 'build box' })).toMatch(/^Sent by the API key "build box" on .*2026/);
    expect(await line({ kind: 'user', name: 'Sam Reed' })).toMatch(/^Sent by Sam Reed on .*2026/);
    expect(await line({ kind: 'operator', name: null })).toMatch(/^Sent by the main API key of this server on /);
    expect(await line({ kind: 'unknown', name: null })).toMatch(/^Sent by an unknown sender on /);
    expect(await line(null)).toMatch(/^Written .*2026/);
  });

  it('says what leaves the machine and that blanking is best effort, with a pack and without one', async () => {
    for (const packs of [[pack()], []]) {
      serve([packs]);
      const { unmount } = render(<PackGallery />);
      const text = (await screen.findByText(/are sent to this DashClaw server only/)).textContent;
      expect(text).toMatch(/^Names, hosts, commands and settings/);
      expect(text).toContain('Values that look like secrets are blanked before they leave your machine. That is best effort');
      expect(screen.queryByText(/secret values removed/)).toBeNull();
      unmount();
    }
  });

  it('does not claim nothing is on when an earlier pack still is', async () => {
    serve([[pack({ status: 'dismissed', changes: { changes: [], stale: [], has_applied: true, slots: NOTHING_ON } })]]);
    render(<PackGallery />);
    const view = await card();
    expect(view.getByText(/The lines you turned on from an earlier one stay as they are/)).toBeTruthy();
    expect(view.queryByText(/Nothing from it is on/)).toBeNull();
  });

  describe('pushes to a branch that deploys', () => {
    const same = [{ name: 'shop: ship commands', change: 'same' as const, id: 'gp_1' }];
    const recordLine = { tier: 'watch', policy: 'shop: pushes that deploy', sentence: 'Record, without stopping: push to main.', names: ['push to main'], evidence: [] };
    const asking = (over: Partial<RepoPackView> = {}) => pack({ push_choice: { current: 'ask', branches: ['main'], policy: 'shop: ship commands' }, ...over });
    const recording = (over: Partial<RepoPackView> = {}) => pack({
      push_choice: { current: 'record', branches: ['main'], policy: 'shop: pushes that deploy' },
      lines: [...pack().lines, recordLine] as unknown as RepoPackView['lines'],
      replay: { calls: 240, interrupts_now: 1, interrupts_with_pack: 1, stopped: [] },
      ...over,
    });
    const lineOf = (button: HTMLElement) => button.closest('li')?.textContent ?? '';

    it('has one quiet button on the ship line, and one on the recorded line', async () => {
      const calls = serve([[asking()], [recording()], [asking()]]);
      render(<PackGallery />);
      await card();
      const only = screen.getByRole('button', { name: 'Only record pushes to main' });
      expect(lineOf(only)).toContain('Ask before shipping to production');
      fireEvent.click(only);
      const ask = await screen.findByRole('button', { name: 'Ask before pushes to main' });
      expect(lineOf(ask)).toContain('Record, without stopping: push to main.');
      expect(screen.queryByRole('button', { name: 'Only record pushes to main' })).toBeNull();
      // The numbers follow the choice, and nothing is claimed to be on.
      expect(screen.getByText(/On your last/).textContent).toContain('this pack would have interrupted you 1 time');
      expect((await screen.findByRole('status')).textContent).toBe('Saved. It takes effect when you turn on this pack.');
      fireEvent.click(ask);
      await screen.findByRole('button', { name: 'Only record pushes to main' });
      expect(calls).toEqual(['record', 'ask'].map((ship_pushes) => ({
        url: '/api/policies/generate', method: 'POST', body: { repo_pack: { root_hash: HASH, pack_hash: 'h1', choices: { ship_pushes } } },
      })));
    });

    it('is absent when no branch deploys, and names every branch when several do', async () => {
      serve([[pack()]]);
      const { unmount } = render(<PackGallery />);
      await card();
      expect(screen.queryByRole('button', { name: /pushes to/ })).toBeNull();
      unmount();
      serve([[asking({ push_choice: { current: 'ask', branches: ['main', 'release'], policy: 'shop: ship commands' } })]]);
      render(<PackGallery />);
      await card();
      expect(screen.getByRole('button', { name: 'Only record pushes to main and release' })).toBeTruthy();
    });

    it('on a pack that is on, becomes a change the owner still has to turn on', async () => {
      const on = { status: 'applied' as const, changes: { changes: same, stale: [], has_applied: true, slots: NOTHING_ON } };
      serve([[asking(on)], [recording({
        changes: {
          changes: [
            { name: 'shop: ship commands', change: 'update', id: 'gp_1', added: [], removed: ['branch: main'], turns_on: false, interrupts: true, lets_through: [], no_longer_lets_through: [] },
            { name: 'shop: pushes that deploy', change: 'add', interrupts: false, lets_through: [] },
          ],
          stale: [], has_applied: true, slots: NOTHING_ON,
        },
      })]]);
      render(<PackGallery />);
      await card();
      expect(screen.queryByRole('button', { name: 'Turn on this pack' })).toBeNull();
      click('Show its lines');
      click('Only record pushes to main');
      await screen.findByRole('button', { name: 'Turn on this pack' });
      expect(screen.getByText(/That one stays as it is until you turn on this one/)).toBeTruthy();
      click('See what changes');
      const text = screen.getByRole('region', { name: 'What changes' }).textContent;
      expect(text).toContain('Drops branch: main.');
      expect(text).toContain('shop: pushes that deploy is new. It only records.');
    });

    it('a choice that is taken back leads to the pack that is on already', async () => {
      serve([[asking({ status: 'proposed', changes: { changes: same, stale: [], has_applied: true, slots: NOTHING_ON } })]]);
      render(<PackGallery />);
      expect((await card()).getByText(/^This pack is on\./)).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Turn on this pack' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Not now' })).toBeNull();
    });

    it('lists what an older pack left on, says whether it stops anything, and turns it off with a click', async () => {
      const left = (stale: Array<{ id: string; name: string; interrupts: boolean }>) =>
        asking({ status: 'applied', changes: { changes: same, stale, has_applied: true, slots: NOTHING_ON } });
      const calls = serve([
        [left([{ id: 'gp_7', name: 'shop: pushes that deploy', interrupts: false }, { id: 'gp_8', name: 'shop: old line', interrupts: true }])],
        [left([{ id: 'gp_8', name: 'shop: old line', interrupts: true }])],
      ], { 'PATCH /api/policies': { body: { policy: { id: 'gp_7', active: 0 } } } });
      render(<PackGallery />);
      await card();
      const text = screen.getByRole('group', { name: 'Left on from the older pack' }).textContent;
      expect(text).toContain('shop: pushes that deploy only records. It stops nothing.');
      expect(text).toContain('shop: old line can still stop your agent.');
      click('Turn off shop: pushes that deploy');
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Turn off shop: pushes that deploy' })).toBeNull());
      expect(calls[0]).toMatchObject({ method: 'PATCH', body: { id: 'gp_7', active: false } });
    });

    it('tells a member that the choice is an admin\'s', async () => {
      serve([[asking()]], { 'POST /api/policies/generate': { status: 403, body: { error: 'Admin access required' } } });
      render(<PackGallery />);
      await card();
      click('Only record pushes to main');
      expect((await screen.findByRole('alert')).textContent).toBe('Only an admin can change this.');
    });
  });

  it('tells a member that turning on a pack is an admin\'s click', async () => {
    serve([[pack()]], { 'POST /api/policies/import': { status: 403, body: { error: 'Forbidden' } } });
    render(<PackGallery />);
    await card();
    click('Turn on this pack');
    expect((await screen.findByRole('alert')).textContent).toBe('Only an admin can turn on a pack.');
  });

  it('uses no dash as sentence punctuation in its own copy', async () => {
    serve([[pack()]]);
    render(<PackGallery />);
    await card();
    expect(screen.getByRole('region', { name: 'Written from this repository' }).textContent).not.toMatch(/[—–]| - /);
  });
});
