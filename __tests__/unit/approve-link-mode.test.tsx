import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import crypto from 'node:crypto';
import LinkApproval from '@/approve/LinkApproval';

const ID = 'SECRETROWIDAAAAAAAAAAA';
const TOKEN = `dcl1.${ID}.SECRETMACBBBBBBBBBBBBB`;
/** What the page must send for an intent: the row id and a proof, never the token. */
const sent = (intent: string, extra: Record<string, unknown> = {}) => ({
  id: ID,
  intent,
  proof: crypto.createHmac('sha256', TOKEN).update(`dashclaw-link.v1:${intent}`).digest('base64url'),
  ...extra,
});
const ACTION = {
  action_id: 'act_1', agent_id: 'deploy-bot', action_type: 'deploy', declared_goal: 'kubectl apply -f prod.yaml',
  risk_score: 82, reversible_label: 'irreversible', summary: 'deploy: kubectl', plain_lines: ['Deploys to production', 'This cannot be undone.'],
};
const PENDING = { state: 'pending', channel: 'sms', expires_at: '2030-01-01T00:00:00Z', action: ACTION };

type Reply = { status: number; body: unknown } | Error;
let calls: Array<Record<string, unknown>>;

/** Answer each intent from `replies`; the last entry of a list repeats. */
function stubApi(replies: { preview: Reply | Reply[]; decide?: Reply | Promise<Reply> }) {
  const previews = [replies.preview].flat();
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    calls.push(body);
    const reply = body.intent === 'preview'
      ? (previews.length > 1 ? previews.shift()! : previews[0]!)
      : await replies.decide!;
    if (reply instanceof Error) throw reply;
    return Response.json(reply.body, { status: reply.status });
  }));
}
const ok = (body: unknown): Reply => ({ status: 200, body });
const decisions = () => calls.filter((c) => c.intent !== 'preview');
const mount = (d: string | null = null) => render(<LinkApproval token={TOKEN} initialDecision={d} />);
const allowButton = () => screen.findByRole('button', { name: 'Allow action act_1' });
const denyButton = () => screen.findByRole('button', { name: 'Deny action act_1' });

beforeEach(() => {
  calls = [];
  window.history.replaceState(null, '', `/approve?link=1&d=allow&keep=1#${TOKEN}`);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('approve link mode', () => {
  it('shows a labelled loading state, then the card, and scrubs the URL', async () => {
    stubApi({ preview: ok(PENDING) });
    const { container } = mount();
    expect(screen.getByLabelText('Loading approval')).toBeTruthy();
    // The token is replaced by a harmless marker and kept for a refresh of this tab only.
    expect(window.location.search).toBe('?link=opened&keep=1');
    expect(window.location.href).not.toContain(TOKEN);
    expect(window.sessionStorage.getItem('dashclaw-approve-link')).toBe(TOKEN);
    await allowButton();
    await denyButton();
    expect(screen.getByRole('heading', { name: 'Deploys to production' })).toBeTruthy();
    for (const text of ['This cannot be undone.', 'deploy-bot', 'irreversible', 'kubectl apply -f prod.yaml', 'Sent to you by text message', 'Link expires']) {
      expect(container.textContent).toContain(text);
    }
    expect(screen.getByLabelText('Risk score 82')).toBeTruthy();
    expect(container.innerHTML).not.toContain('SECRET');
    expect(calls).toEqual([sent('preview')]);
    expect(JSON.stringify(calls)).not.toContain(TOKEN);
  });

  it('opens a request whose id is not printed', async () => {
    stubApi({ preview: ok({ ...PENDING, action: { ...ACTION, action_id: '' } }) });
    const { container } = mount();
    expect(await screen.findByRole('button', { name: 'Allow action' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Deny action' })).toBeTruthy();
    expect(container.textContent).toContain('kubectl apply -f prod.yaml');
  });

  it('posts allow exactly once when tapped twice', async () => {
    let release!: (r: Reply) => void;
    stubApi({ preview: ok(PENDING), decide: new Promise<Reply>((r) => { release = r; }) });
    mount();
    const button = await allowButton();
    // One act: both taps land before React re-renders the disabled state.
    act(() => {
      button.click();
      button.click();
    });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(((await denyButton()) as HTMLButtonElement).disabled).toBe(true);
    release(ok({ outcome: { status: 'resolved', decision: 'allow' } }));
    const title = await screen.findByText('Approved. The agent may proceed.');
    expect(document.activeElement).toBe(title);
    expect(decisions()).toEqual([sent('allow')]);
    expect(JSON.stringify(calls)).not.toContain(TOKEN);
  });

  it('denies only after the confirm step, with the note', async () => {
    stubApi({ preview: ok(PENDING), decide: ok({ outcome: { status: 'resolved', decision: 'deny' } }) });
    mount();
    fireEvent.click(await denyButton());
    expect(decisions()).toHaveLength(0);
    fireEvent.change(screen.getByLabelText('Tell the agent why (optional)'), { target: { value: '  not today ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm deny' }));
    await screen.findByText('Denied. The agent was stopped.');
    expect(decisions()).toEqual([sent('deny', { reasoning: 'not today' })]);
  });

  it.each(['allow', 'deny'])('initialDecision %s scrolls and emphasises but never submits', async (d) => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    stubApi({ preview: ok(PENDING) });
    mount(d);
    const chosen = d === 'allow' ? await allowButton() : await denyButton();
    const other = d === 'allow' ? await denyButton() : await allowButton();
    await waitFor(() => expect(scroll.mock.contexts).toContain(chosen));
    expect(chosen.className).toContain('ring-1');
    expect(other.className).not.toContain('ring-1');
    expect(screen.queryByRole('button', { name: 'Confirm deny' })).toBeNull();
    expect(decisions()).toHaveLength(0);
  });

  it.each([
    ['resolved', ok({ state: 'resolved', channel: 'email', current: 'running', action: ACTION }), 'Already answered', 'It was approved'],
    ['expired', ok({ state: 'expired', channel: 'email', action: ACTION }), 'This approval expired', 'was not approved'],
    ['review', ok({ state: 'review', channel: 'email', action: { ...ACTION, declared_goal: '' } }), 'Answer this one in DashClaw', 'cannot be answered from a link'],
    ['invalid', { status: 404, body: { state: 'invalid' } }, 'This link is not valid', 'approval queue'],
  ] as Array<[string, Reply, string, string]>)('renders the %s preview state', async (_name, preview, title, detail) => {
    stubApi({ preview });
    const { container } = mount();
    await screen.findByText(title);
    expect(container.textContent).toContain(detail);
    const link = screen.getByRole('link', { name: 'Open the approval queue' });
    expect(link.getAttribute('href')).toBe('/approve');
    expect(link.getAttribute('rel')).toBe('noreferrer');
    expect(screen.queryByRole('button')).toBeNull();
    expect(container.innerHTML).not.toContain('SECRET');
  });

  it.each([
    [410, { status: 'expired' }, 'This approval expired'],
    [409, { status: 'already_resolved', current: 'failed' }, 'Already answered'],
    [409, { status: 'duplicate' }, 'Already answered'],
    [403, { status: 'review_required' }, 'Answer this one in DashClaw'],
    [404, { status: 'invalid_target' }, 'This link is not valid'],
    [404, { status: 'not_found' }, 'This link is not valid'],
  ])('renders the terminal state for a %i decision answer %o', async (status, outcome, title) => {
    stubApi({ preview: ok(PENDING), decide: { status, body: { outcome } } });
    mount();
    fireEvent.click(await allowButton());
    await screen.findByText(title);
    expect(decisions()).toHaveLength(1);
  });

  it.each([
    ['a network error', new TypeError('offline') as Reply, /Could not reach DashClaw\. Check the connection/],
    ['a server error', { status: 500, body: { outcome: { status: 'error' } } } as Reply, /could not confirm your answer/],
  ])('after %s, Reload runs the preview only', async (_name, decide, message) => {
    stubApi({ preview: [ok(PENDING), ok({ state: 'resolved', channel: 'sms', current: 'running', action: ACTION })], decide });
    mount();
    fireEvent.click(await allowButton());
    await screen.findByText(message);
    expect(decisions()).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    await screen.findByText('Already answered');
    expect(decisions()).toHaveLength(1);
    expect(calls.filter((c) => c.intent === 'preview')).toHaveLength(2);
  });
});
