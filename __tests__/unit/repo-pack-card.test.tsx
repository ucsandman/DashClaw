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
    decided_at: null,
    generator: 'g1',
    lines: [
      { tier: 'hold', policy: 'shop: ship commands', sentence: 'Ask before shipping to production: npm run deploy.', names: ['npm run deploy'], evidence: [{ file: 'package.json', line: 7, note: 'deploy runs vercel deploy.' }] },
      { tier: 'watch', policy: 'Rate limit', sentence: 'Record a burst of actions.', names: [], evidence: [] },
      { tier: 'free', policy: null, sentence: 'Free to delete without asking: dist.', names: ['dist'], evidence: [] },
    ] as unknown as RepoPackView['lines'],
    open_questions: ['Is staging.example production?'],
    policies: [{ name: 'shop: ship commands', policy_type: 'repo_boundary', rules: { _repo: HASH, commands: ['npm run deploy'] } }] as unknown as RepoPackView['policies'],
    replay: {
      calls: 240, interrupts_now: 1, interrupts_with_pack: 3,
      stopped: [{ text: 'npm run deploy', reason: '`npm run deploy` is one of this repository\'s ship commands.', decision: 'require_approval', policy: 'shop: ship commands', stopped_now: true }],
    },
    changes: {
      changes: [{ name: 'shop: ship commands', change: 'add', interrupts: true }],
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
    expect(status.textContent).toContain('Still on from the older pack: C.');
    expect(calls).toEqual([{ url: '/api/policies/import', method: 'POST', body: { repo_pack: { root_hash: HASH, policies: pack().policies } } }]);
    expect(screen.queryByRole('button', { name: 'Turn on this pack' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Not now' })).toBeNull();
    click('Show its lines');
    expect(screen.getByText('Ask before shipping to production: npm run deploy.')).toBeTruthy();
  });

  it('names what to turn off when the Short List is full, and turns it off with a click', async () => {
    const full = pack({
      changes: { changes: [{ name: 'shop: ship commands', change: 'add', interrupts: true }], stale: [], has_applied: false, slots: { cap: 10, used_now: 10, used_after: 11, over_by: 1, candidates: [{ id: 'gp_9', name: 'Old line' }] } },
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
          { name: 'shop: ship commands', change: 'update', id: 'gp_1', added: ['ship command: npm run deploy:eu'], removed: ['ship command: npm run old'], turns_on: false, interrupts: true },
          { name: 'Machine trust files', change: 'kept', id: 'gp_2', active: false },
          { name: 'Rate limit', change: 'kept', id: 'gp_3', active: true },
        ],
        stale: [{ id: 'gp_4', name: 'shop: production changes' }], has_applied: true, slots: NOTHING_ON,
      },
    })]]);
    render(<PackGallery />);
    const view = await card();
    expect(view.getByText(/The repository changed since you turned on its last pack/)).toBeTruthy();
    click('See what changes');
    const text = screen.getByRole('region', { name: 'What changes' }).textContent;
    expect(text).toContain('shop: ship commands is rewritten.');
    expect(text).toContain('Adds ship command: npm run deploy:eu.');
    expect(text).toContain('Drops ship command: npm run old.');
    expect(text).toContain('Machine trust files is off now and stays off.');
    expect(text).toContain('shop: production changes is no longer part of the pack. It stays on until you turn it off.');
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
      { repo_pack: { root_hash: HASH, status: 'dismissed' } },
      { repo_pack: { root_hash: HASH, status: 'proposed' } },
    ]);
  });

  it('does not claim nothing is on when an earlier pack still is', async () => {
    serve([[pack({ status: 'dismissed', changes: { changes: [], stale: [], has_applied: true, slots: NOTHING_ON } })]]);
    render(<PackGallery />);
    const view = await card();
    expect(view.getByText(/The lines you turned on from an earlier one stay as they are/)).toBeTruthy();
    expect(view.queryByText(/Nothing from it is on/)).toBeNull();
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
