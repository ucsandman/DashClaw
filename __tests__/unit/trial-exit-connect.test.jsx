import { describe, expect, it, afterEach, beforeEach, vi } from 'vitest';
import { render, cleanup, fireEvent, waitFor, screen, within, act } from '@testing-library/react';

/**
 * The trial exit question on /connect.
 *
 * The trial cookie expires with the trial, so an expired visitor looks
 * anonymous. The browser therefore remembers the trial end time
 * (localStorage `dashclaw_trial_ends_at`) while /connect shows an active
 * workspace, and a later anonymous render shows the "trial ended" notice with
 * the one optional question once that time has passed. Leaving on purpose
 * takes the same notice through a sessionStorage mark. Answering or skipping
 * clears the memory. Nothing here touches auth.
 */
vi.mock('@/components/PublicNavbar', () => ({ default: () => null }));
vi.mock('@/components/PublicFooter', () => ({ default: () => null }));
vi.mock('@/connect/HostedProvisionSection', () => ({ default: () => null }));
vi.mock('@/connect/FirstGovernedActionCard', () => ({ default: () => null }));
// Fetches /api/policies/summary on mount. Not under test, and it would share
// the fetch mock the exit question is asserted against.
vi.mock('@/connect/ShortListReceipt', () => ({ default: () => null }));
vi.mock('next/headers', () => ({
  headers: async () => ({ get: () => 'dashclaw-trial-session=tok' }),
}));
vi.mock('@/lib/sessionViewer.mjs', () => ({
  getViewerContextFromCookieHeader: vi.fn(),
}));
vi.mock('@/lib/db', () => ({ getSql: () => ({}) }));
vi.mock('@/lib/repositories/hosted-workspace.repository', () => ({
  getHostedWorkspace: vi.fn(),
}));

import ConnectPage from '@/connect/page';
import LeaveTrialButton from '@/connect/LeaveTrialButton';
import TrialExitQuestion from '@/connect/TrialExitQuestion';
import HostedProvisionClient from '@/connect/HostedProvisionClient';
import {
  TRIAL_EXIT_CHOICES,
  TRIAL_EXIT_COMMENT_LABEL,
  TRIAL_ENDS_AT_STORAGE_KEY,
  TRIAL_LEFT_STORAGE_KEY,
} from '@/connect/trialExitReasons';
import {
  rememberTrialEndsAt,
  readTrialExitMemory,
  clearTrialExitMemory,
  markTrialLeft,
} from '@/connect/trialExitStorage';
import { getViewerContextFromCookieHeader } from '@/lib/sessionViewer.mjs';
import { getHostedWorkspace } from '@/lib/repositories/hosted-workspace.repository';

const PAST = '2020-01-01T00:00:00.000Z';
const FUTURE = '2999-01-01T00:00:00.000Z';
const ENDED_TITLE = 'The trial you opened in this browser has ended.';
const SERVER_ENDED_TITLE = 'This trial workspace is no longer available.';
const LEFT_TITLE = 'You left the trial workspace in this browser.';

function anonymousViewer() {
  vi.mocked(getViewerContextFromCookieHeader).mockResolvedValue({
    isAuthenticated: false,
    authType: null,
    session: null,
  });
}

function trialViewer(trialEndsAt = FUTURE) {
  vi.mocked(getViewerContextFromCookieHeader).mockResolvedValue({
    isAuthenticated: true,
    authType: 'trial',
    session: { orgId: 'org_trial_1' },
  });
  vi.mocked(getHostedWorkspace).mockResolvedValue({
    orgId: 'org_trial_1',
    hostedMode: true,
    trialEndsAt,
    trialActionCap: 10000,
    trialActionsUsed: 3,
  });
}

async function renderConnect(searchParams = {}) {
  const ui = await ConnectPage({ searchParams: Promise.resolve(searchParams) });
  return render(ui);
}

function mockExitFetch(response = { ok: true, status: 202, json: async () => ({ ok: true }) }) {
  const fetchMock = vi.fn().mockResolvedValue(response);
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  vi.mocked(getViewerContextFromCookieHeader).mockReset();
  vi.mocked(getHostedWorkspace).mockReset();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('browser memory of a trial (trialExitStorage)', () => {
  it('remembers a valid end time as an ISO string and ignores anything else', () => {
    expect(rememberTrialEndsAt('Wed Jan 20 2027 00:00:00 GMT+0000')).toBe(true);
    expect(window.localStorage.getItem(TRIAL_ENDS_AT_STORAGE_KEY)).toBe('2027-01-20T00:00:00.000Z');
    window.localStorage.clear();
    for (const junk of [null, undefined, '', 'soon', 12, {}]) expect(rememberTrialEndsAt(junk)).toBe(false);
    expect(window.localStorage.getItem(TRIAL_ENDS_AT_STORAGE_KEY)).toBeNull();
  });

  it('reads nothing, an ended trial, or a deliberate leave', () => {
    expect(readTrialExitMemory()).toBeNull();
    window.localStorage.setItem(TRIAL_ENDS_AT_STORAGE_KEY, FUTURE);
    expect(readTrialExitMemory()).toBeNull();
    window.localStorage.setItem(TRIAL_ENDS_AT_STORAGE_KEY, PAST);
    expect(readTrialExitMemory()).toBe('stored-expired');
    window.localStorage.setItem(TRIAL_ENDS_AT_STORAGE_KEY, 'not a date');
    expect(readTrialExitMemory()).toBeNull();
    markTrialLeft();
    expect(readTrialExitMemory()).toBe('left');
    clearTrialExitMemory();
    expect(window.localStorage.getItem(TRIAL_ENDS_AT_STORAGE_KEY)).toBeNull();
    expect(window.sessionStorage.getItem(TRIAL_LEFT_STORAGE_KEY)).toBeNull();
    expect(readTrialExitMemory()).toBeNull();
  });

  it('never throws when storage is blocked', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('SecurityError');
    });
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError');
    });
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new Error('SecurityError');
    });
    expect(rememberTrialEndsAt(FUTURE)).toBe(false);
    expect(markTrialLeft()).toBe(false);
    expect(readTrialExitMemory()).toBeNull();
    expect(clearTrialExitMemory()).toBe(false);
  });
});

describe('/connect with an active trial workspace', () => {
  it('writes the trial end time to localStorage and shows no exit notice', async () => {
    vi.stubEnv('DASHCLAW_HOSTED', 'true');
    trialViewer('2027-01-20T00:00:00.000Z');

    const { container } = await renderConnect();

    await waitFor(() => {
      expect(window.localStorage.getItem(TRIAL_ENDS_AT_STORAGE_KEY)).toBe('2027-01-20T00:00:00.000Z');
    });
    expect(container.textContent).toContain('Your trial workspace');
    expect(container.textContent).not.toContain('What stopped you?');
    expect(container.textContent).not.toContain(ENDED_TITLE);
  });

  it('a live workspace clears a stale "left" mark', async () => {
    vi.stubEnv('DASHCLAW_HOSTED', 'true');
    window.sessionStorage.setItem(TRIAL_LEFT_STORAGE_KEY, '1');
    trialViewer();

    await renderConnect();

    await waitFor(() => expect(window.sessionStorage.getItem(TRIAL_LEFT_STORAGE_KEY)).toBeNull());
  });
});

describe('/connect for an anonymous returning browser (the localStorage expired path)', () => {
  it('stored end time has passed: shows the trial ended notice with the question', async () => {
    vi.stubEnv('DASHCLAW_HOSTED', 'true');
    window.localStorage.setItem(TRIAL_ENDS_AT_STORAGE_KEY, PAST);
    anonymousViewer();

    await renderConnect();

    expect(screen.getByRole('heading', { name: ENDED_TITLE })).toBeTruthy();
    const group = screen.getByRole('group', { name: 'What stopped you?' });
    const radios = within(group).getAllByRole('radio');
    expect(radios).toHaveLength(6);
    for (const choice of TRIAL_EXIT_CHOICES) {
      expect(within(group).getByRole('radio', { name: choice.label }).value).toBe(choice.code);
    }
    const comment = screen.getByLabelText(TRIAL_EXIT_COMMENT_LABEL);
    expect(comment.tagName).toBe('TEXTAREA');
    expect(comment.maxLength).toBe(500);
    // No email, no account, no identifier field of any kind.
    expect(document.querySelector('input[type="email"], input[type="text"], input[type="password"]')).toBeNull();
  });

  it('answering posts the reason and comment, thanks in one line, and clears the stored key', async () => {
    vi.stubEnv('DASHCLAW_HOSTED', 'true');
    window.localStorage.setItem(TRIAL_ENDS_AT_STORAGE_KEY, PAST);
    anonymousViewer();
    const fetchMock = mockExitFetch();

    await renderConnect();

    const send = screen.getByRole('button', { name: 'Send answer' });
    expect(send.disabled).toBe(true);
    fireEvent.click(screen.getByRole('radio', { name: 'It interrupted me too often' }));
    fireEvent.change(screen.getByLabelText(TRIAL_EXIT_COMMENT_LABEL), {
      target: { value: 'Every npm install asked me.' },
    });
    expect(send.disabled).toBe(false);
    fireEvent.click(send);

    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Thanks. Your answer was sent.'));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/hosted/exit');
    expect(init.method).toBe('POST');
    // The route answers 415 to anything but JSON.
    expect(init.headers).toEqual({ 'content-type': 'application/json' });
    expect(JSON.parse(init.body)).toEqual({ reason: 'too_noisy', comment: 'Every npm install asked me.' });
    // Nothing but the two fields leaves the browser.
    expect(Object.keys(JSON.parse(init.body))).toEqual(['reason', 'comment']);

    expect(window.localStorage.getItem(TRIAL_ENDS_AT_STORAGE_KEY)).toBeNull();
    // The notice stays on screen with the thank you line; only the form is gone.
    expect(screen.getByRole('heading', { name: ENDED_TITLE })).toBeTruthy();
    expect(screen.queryByRole('group', { name: 'What stopped you?' })).toBeNull();
  });

  it('skipping closes the question, sends nothing, and clears the stored key', async () => {
    vi.stubEnv('DASHCLAW_HOSTED', 'true');
    window.localStorage.setItem(TRIAL_ENDS_AT_STORAGE_KEY, PAST);
    anonymousViewer();
    const fetchMock = mockExitFetch();

    await renderConnect();
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }));

    expect(screen.queryByRole('group', { name: 'What stopped you?' })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(TRIAL_ENDS_AT_STORAGE_KEY)).toBeNull();
  });

  it('stored end time is still in the future: no notice, and the key is kept', async () => {
    vi.stubEnv('DASHCLAW_HOSTED', 'true');
    window.localStorage.setItem(TRIAL_ENDS_AT_STORAGE_KEY, FUTURE);
    anonymousViewer();

    const { container } = await renderConnect();

    expect(container.textContent).not.toContain(ENDED_TITLE);
    expect(container.textContent).not.toContain('What stopped you?');
    expect(window.localStorage.getItem(TRIAL_ENDS_AT_STORAGE_KEY)).toBe(FUTURE);
  });

  it('nothing stored: a first time visitor sees no notice and no question', async () => {
    vi.stubEnv('DASHCLAW_HOSTED', 'true');
    anonymousViewer();

    const { container } = await renderConnect();

    expect(container.textContent).not.toContain('Trial ended');
    expect(container.textContent).not.toContain('What stopped you?');
  });

  it('the middleware redirect (?trial=expired) shows the server notice with the same question', async () => {
    vi.stubEnv('DASHCLAW_HOSTED', 'true');
    anonymousViewer();

    await renderConnect({ trial: 'expired' });

    expect(screen.getByRole('heading', { name: SERVER_ENDED_TITLE })).toBeTruthy();
    expect(screen.getByRole('group', { name: 'What stopped you?' })).toBeTruthy();
  });

  it('a signed-in visitor (claimed workspace, operator) is never asked, and the stale key is cleared', async () => {
    vi.stubEnv('DASHCLAW_HOSTED', 'true');
    window.localStorage.setItem(TRIAL_ENDS_AT_STORAGE_KEY, PAST);
    vi.mocked(getViewerContextFromCookieHeader).mockResolvedValue({
      isAuthenticated: true,
      authType: 'nextauth',
      session: { orgId: 'org_claimed', role: 'admin', userId: 'usr_1' },
    });

    const { container } = await renderConnect();

    expect(container.textContent).not.toContain(ENDED_TITLE);
    expect(container.textContent).not.toContain('What stopped you?');
    await waitFor(() => expect(window.localStorage.getItem(TRIAL_ENDS_AT_STORAGE_KEY)).toBeNull());
  });

  it('off hosted: the browser memory is ignored and the question never renders', async () => {
    window.localStorage.setItem(TRIAL_ENDS_AT_STORAGE_KEY, PAST);
    window.sessionStorage.setItem(TRIAL_LEFT_STORAGE_KEY, '1');

    const { container } = await renderConnect();
    expect(container.textContent).not.toContain('Trial ended');
    expect(container.textContent).not.toContain('What stopped you?');
    cleanup();

    const expired = await renderConnect({ trial: 'expired' });
    expect(expired.container.textContent).toContain(SERVER_ENDED_TITLE);
    expect(expired.container.textContent).not.toContain('What stopped you?');
    expect(vi.mocked(getViewerContextFromCookieHeader)).not.toHaveBeenCalled();
  });
});

describe('leaving on purpose', () => {
  it('"Leave anyway" stays a plain link, marks the leave, and is never blocked', () => {
    render(<LeaveTrialButton />);
    fireEvent.click(screen.getByRole('button', { name: /leave workspace/i }));
    const link = screen.getByRole('link', { name: 'Leave anyway' });
    expect(link.getAttribute('href')).toBe('/connect?leave=trial');

    // jsdom cannot navigate. Record whether the component cancelled the click,
    // then cancel it ourselves so the test does not try to load a page.
    let cancelledByComponent = null;
    const probe = (event) => {
      cancelledByComponent = event.defaultPrevented;
      event.preventDefault();
    };
    document.addEventListener('click', probe);
    fireEvent.click(link);
    document.removeEventListener('click', probe);

    expect(cancelledByComponent).toBe(false);
    expect(window.sessionStorage.getItem(TRIAL_LEFT_STORAGE_KEY)).toBe('1');
  });

  it('leaving still works when storage is blocked', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('SecurityError');
    });
    render(<LeaveTrialButton />);
    fireEvent.click(screen.getByRole('button', { name: /leave workspace/i }));
    const link = screen.getByRole('link', { name: 'Leave anyway' });
    let cancelledByComponent = null;
    const probe = (event) => {
      cancelledByComponent = event.defaultPrevented;
      event.preventDefault();
    };
    document.addEventListener('click', probe);
    expect(() => fireEvent.click(link)).not.toThrow();
    document.removeEventListener('click', probe);
    expect(cancelledByComponent).toBe(false);
  });

  it('the page they land on offers the question once, then forgets', async () => {
    vi.stubEnv('DASHCLAW_HOSTED', 'true');
    window.sessionStorage.setItem(TRIAL_LEFT_STORAGE_KEY, '1');
    window.localStorage.setItem(TRIAL_ENDS_AT_STORAGE_KEY, FUTURE);
    anonymousViewer();
    const fetchMock = mockExitFetch();

    await renderConnect();

    expect(screen.getByRole('heading', { name: LEFT_TITLE })).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: 'I moved to self hosting' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }));

    await waitFor(() => expect(screen.getByRole('status')).toBeTruthy());
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ reason: 'self_hosting' });
    expect(window.sessionStorage.getItem(TRIAL_LEFT_STORAGE_KEY)).toBeNull();
    expect(window.localStorage.getItem(TRIAL_ENDS_AT_STORAGE_KEY)).toBeNull();
  });
});

describe('TrialExitQuestion', () => {
  it('is keyboard operable: real radios in one group, a labelled textarea, and Enter submits', async () => {
    const fetchMock = mockExitFetch();
    const onClosed = vi.fn();
    const { container } = render(<TrialExitQuestion onClosed={onClosed} />);

    const radios = screen.getAllByRole('radio');
    expect(new Set(radios.map((r) => r.name)).size).toBe(1);
    expect(radios.every((r) => r.tagName === 'INPUT' && !r.className.includes('sr-only'))).toBe(true);
    expect(screen.getByRole('button', { name: 'Send answer' }).getAttribute('type')).toBe('submit');
    expect(screen.getByRole('button', { name: 'Skip' }).getAttribute('type')).toBe('button');

    fireEvent.click(radios[0]);
    fireEvent.submit(container.querySelector('form'));

    await waitFor(() => expect(onClosed).toHaveBeenCalledWith('answered'));
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ reason: 'just_looking' });
  });

  it('does not submit without a reason', () => {
    const fetchMock = mockExitFetch();
    const { container } = render(<TrialExitQuestion />);
    fireEvent.submit(container.querySelector('form'));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('never keeps more than 500 characters of comment', () => {
    render(<TrialExitQuestion />);
    const comment = screen.getByLabelText(TRIAL_EXIT_COMMENT_LABEL);
    fireEvent.change(comment, { target: { value: 'x'.repeat(900) } });
    expect(comment.value).toHaveLength(500);
  });

  it('a refused answer says so, keeps the form, and does not close', async () => {
    mockExitFetch({ ok: false, status: 400, json: async () => ({ error: 'invalid_request' }) });
    const onClosed = vi.fn();
    render(<TrialExitQuestion onClosed={onClosed} />);
    fireEvent.click(screen.getByRole('radio', { name: 'Something else' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }));

    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Your answer was not sent.'));
    expect(screen.getByRole('group', { name: 'What stopped you?' })).toBeTruthy();
    expect(onClosed).not.toHaveBeenCalled();
  });

  it('a network failure says so and can still be skipped', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const onClosed = vi.fn();
    render(<TrialExitQuestion onClosed={onClosed} />);
    fireEvent.click(screen.getByRole('radio', { name: 'Something else' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }));

    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
    expect(onClosed).toHaveBeenCalledWith('dismissed');
    expect(screen.queryByRole('group', { name: 'What stopped you?' })).toBeNull();
  });

  it('a request that never settles is abandoned, so the form is never stuck sending', async () => {
    vi.useFakeTimers();
    try {
      // Settles only when the caller aborts, like a hung connection.
      const hung = vi.fn((_url, init) => new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')));
      }));
      vi.stubGlobal('fetch', hung);
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const onClosed = vi.fn();
      render(<TrialExitQuestion onClosed={onClosed} />);
      fireEvent.click(screen.getByRole('radio', { name: 'Something else' }));
      fireEvent.click(screen.getByRole('button', { name: 'Send answer' }));

      expect(screen.getByRole('button', { name: 'Sending' }).disabled).toBe(true);
      expect(screen.getByRole('button', { name: 'Skip' }).disabled).toBe(true);

      await act(async () => { await vi.advanceTimersByTimeAsync(8000); });

      expect(screen.getByRole('alert').textContent).toContain('Your answer was not sent.');
      expect(screen.getByRole('button', { name: 'Skip' }).disabled).toBe(false);
      fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
      expect(onClosed).toHaveBeenCalledWith('dismissed');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('minting a workspace', () => {
  it('remembers the new trial end time in this browser', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          workspace_id: 'org_abc',
          api_key: 'oc_live_test123',
          endpoint: 'https://hosted.example.com',
          expires_at: '2027-02-01T00:00:00Z',
          trial_action_cap: 10000,
        }),
      }),
    );
    render(<HostedProvisionClient turnstileSiteKey={null} />);
    fireEvent.click(screen.getByRole('button', { name: /mint trial/i }));

    await waitFor(() => {
      expect(window.localStorage.getItem(TRIAL_ENDS_AT_STORAGE_KEY)).toBe('2027-02-01T00:00:00.000Z');
    });
  });
});
