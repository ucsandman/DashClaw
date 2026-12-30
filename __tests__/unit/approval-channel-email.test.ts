import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emailAdapter } from '@/lib/approval-channels/email';
import { buildApprovalContent, buildBoundedContent, REVIEW_REQUIRED_TEXT } from '@/lib/approval-channels/message';
import { buildRemoteApprovalPreview } from '@/lib/remoteApprovals';
import type { ApprovalActionView, SendContext } from '@/lib/approval-channels/types';

const savedEnv = { ...process.env };
const KEY = 're_test_secret';
const RESEND = { RESEND_API_KEY: KEY, APPROVAL_EMAIL_TO: 'ada@example.com', APPROVAL_EMAIL_FROM: 'DashClaw <gate@example.com>' };
const SENDGRID = { SENDGRID_API_KEY: 'SG.test', APPROVAL_EMAIL_TO: 'ada@example.com', SENDGRID_FROM_EMAIL: 'sg@example.com' };

const REVIEW_URL = 'https://dash.test/approvals#approval-act_1';

function context(config: Record<string, string>, action: Partial<ApprovalActionView> = {}, over: Partial<SendContext> = {}) {
  const view: ApprovalActionView = {
    action_id: 'act_1', agent_id: 'deploy-bot', action_type: 'deploy',
    declared_goal: 'ship release', risk_score: 80, reversible: false, status: 'pending_approval', ...action,
  };
  let n = 0;
  const mintLink = vi.fn(async (_input?: { recipient?: string | null }) => {
    n += 1;
    return { url: `https://dash.test/approve?link=1#dcl1.tok${n}.mac`, token: `dcl1.tok${n}.mac`, replyCode: null, expiresAt: '2030-01-01T00:00:00Z' };
  });
  const ctx = {
    sql: {}, orgId: 'org_default', action: view, config, content: buildApprovalContent(view),
    publicBaseUrl: 'https://dash.test', reviewUrl: REVIEW_URL, reminder: false, mayAnswer: () => true, mintLink, ...over,
  } as unknown as SendContext;
  return { ctx, mintLink };
}

function stubFetch(impl: (url: string, body: any) => Response | Promise<Response>) {
  const mock = vi.fn(async (url: string, init: RequestInit) => impl(url, JSON.parse(String(init.body))));
  vi.stubGlobal('fetch', mock);
  return mock;
}
const bodyOf = (mock: ReturnType<typeof stubFetch>, i = 0) => JSON.parse(String(mock.mock.calls[i]![1].body));

beforeEach(() => {
  process.env.NEXTAUTH_SECRET = 'a-long-enough-test-secret';
  delete process.env.DASHCLAW_CHANNEL_EMULATOR_URL;
});
afterEach(() => {
  process.env = { ...savedEnv };
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('email readiness', () => {
  it('lists missing settings in fill in order', () => {
    delete process.env.NEXTAUTH_SECRET;
    expect(emailAdapter.readiness({})).toEqual({
      canSend: false, canReceive: false,
      missing: ['RESEND_API_KEY', 'APPROVAL_EMAIL_TO', 'APPROVAL_EMAIL_FROM', 'NEXTAUTH_SECRET'],
    });
  });

  it('is ready with either provider', () => {
    expect(emailAdapter.readiness(RESEND)).toEqual({ canSend: true, canReceive: true, missing: [] });
    expect(emailAdapter.readiness(SENDGRID)).toEqual({ canSend: true, canReceive: true, missing: [] });
  });

  it('cannot receive without a link signing secret', () => {
    process.env.NEXTAUTH_SECRET = 'short';
    expect(emailAdapter.readiness(RESEND)).toEqual({ canSend: true, canReceive: false, missing: ['NEXTAUTH_SECRET'] });
  });

  it('falls back to ALERT_FROM_EMAIL, and to the SendGrid sender only for SendGrid', () => {
    const { APPROVAL_EMAIL_FROM: _drop, ...noFrom } = RESEND;
    expect(emailAdapter.readiness({ ...noFrom, ALERT_FROM_EMAIL: 'alerts@example.com' }).canSend).toBe(true);
    expect(emailAdapter.readiness({ ...noFrom, SENDGRID_FROM_EMAIL: 'sg@example.com' }).missing).toEqual(['APPROVAL_EMAIL_FROM']);
  });

  it('does not count invalid recipients', () => {
    expect(emailAdapter.readiness({ ...RESEND, APPROVAL_EMAIL_TO: 'nope, a@b, <x@example.com>' }).missing).toEqual(['APPROVAL_EMAIL_TO']);
  });
});

describe('email send', () => {
  it('sends the Resend payload', async () => {
    const mock = stubFetch(() => Response.json({ id: 'msg_9' }));
    const { ctx, mintLink } = context(RESEND);
    expect(await emailAdapter.send(ctx)).toEqual([{ messageId: 'msg_9', channelRef: 'ada@example.com' }]);
    expect(mintLink).toHaveBeenCalledWith({ recipient: 'ada@example.com' });

    const [url, init] = mock.mock.calls[0]!;
    expect(url).toBe('https://api.resend.com/emails');
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
    const body = bodyOf(mock);
    expect(body).toMatchObject({
      from: 'DashClaw <gate@example.com>', to: ['ada@example.com'], headers: { 'X-Entity-Ref-ID': 'act_1' },
    });
    expect(body.subject).toMatch(/^Approval needed: /);
    expect(body.html).toContain('href="https://dash.test/approve?link=1&amp;d=allow#dcl1.tok1.mac"');
    expect(body.html).toContain('href="https://dash.test/approve?link=1&amp;d=deny#dcl1.tok1.mac"');
    expect(body.html).toContain('80 (irreversible)');
    expect(body.text).toContain('Approve: https://dash.test/approve?link=1&d=allow#dcl1.tok1.mac');
    expect(body.text).toContain('Deny: https://dash.test/approve?link=1&d=deny#dcl1.tok1.mac');
    expect(body.text).toContain('Opening a link does not decide anything.');
    expect(body.text).toContain('act_1');
  });

  it('sends the SendGrid payload and reads the message id header', async () => {
    const mock = stubFetch(() => new Response(null, { status: 202, headers: { 'X-Message-Id': 'sg_7' } }));
    const { ctx } = context(SENDGRID);
    expect(await emailAdapter.send(ctx)).toEqual([{ messageId: 'sg_7', channelRef: 'ada@example.com' }]);
    expect(mock.mock.calls[0]![0]).toBe('https://api.sendgrid.com/v3/mail/send');
    const body = bodyOf(mock);
    expect(body.personalizations).toEqual([{ to: [{ email: 'ada@example.com' }] }]);
    expect(body.from).toEqual({ email: 'sg@example.com' });
    expect(body.content.map((c: { type: string }) => c.type)).toEqual(['text/plain', 'text/html']);
    expect(body.tracking_settings.click_tracking.enable).toBe(false);
  });

  it('prefers Resend when both keys are set, and talks to the emulator', async () => {
    process.env.DASHCLAW_CHANNEL_EMULATOR_URL = 'http://127.0.0.1:4010';
    const mock = stubFetch(() => Response.json({}));
    const { ctx } = context({ ...SENDGRID, ...RESEND });
    expect(await emailAdapter.send(ctx)).toEqual([{ messageId: 'email-act_1-0', channelRef: 'ada@example.com' }]);
    expect(mock.mock.calls[0]![0]).toBe('http://127.0.0.1:4010/resend/emails');
  });

  it('puts an unusual action id in no header, and shows it on one line', async () => {
    const mock = stubFetch(() => Response.json({ id: 'm' }));
    const { ctx } = context(RESEND, { action_id: 'act_x\r\nBcc: evil@example.com' });
    await emailAdapter.send(ctx);
    const body = bodyOf(mock);
    expect(body.headers).toBeUndefined();
    expect(body.text).not.toMatch(/^Bcc:/m);
  });

  it('gives every valid recipient once their own link, and survives one failure', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const mock = stubFetch((_url, body) => (body.to[0] === 'bad@example.com'
      ? new Response('no', { status: 422 })
      : Response.json({ id: `m-${body.to[0]}` })));
    const { ctx, mintLink } = context({ ...RESEND, APPROVAL_EMAIL_TO: 'bad@example.com, ada@example.com junk ADA@example.com,bob@example.com' });
    expect(await emailAdapter.send(ctx)).toEqual([
      { messageId: 'm-ada@example.com', channelRef: 'ada@example.com' },
      { messageId: 'm-bob@example.com', channelRef: 'bob@example.com' },
    ]);
    expect(mintLink).toHaveBeenCalledTimes(3);
    const links = mock.mock.calls.map((_, i) => /#(dcl1\.\S+)/.exec(bodyOf(mock, i).text)![1]);
    expect(new Set(links).size).toBe(3);
    expect(String(warn.mock.calls[0])).toContain('1 of 3');
    expect(String(warn.mock.calls[0])).not.toContain('bad@example.com');
  });

  it('sends a review link, and no answer link, when nobody may answer', async () => {
    const mock = stubFetch(() => Response.json({ id: 'x' }));
    const view = { action_id: 'act_1', agent_id: 'deploy-bot', action_type: 'deploy', declared_goal: 'ship release', risk_score: 80, reversible: false };
    const { ctx, mintLink } = context(RESEND, {}, {
      content: buildBoundedContent(buildRemoteApprovalPreview(view, null, true), view), mayAnswer: () => false,
    });
    expect(await emailAdapter.send(ctx)).toEqual([{ messageId: 'x', channelRef: 'ada@example.com' }]);
    expect(mintLink).not.toHaveBeenCalled();
    const { html, text, subject } = bodyOf(mock);
    expect([...html.matchAll(/href="([^"]*)"/g)].map((m: RegExpMatchArray) => m[1])).toEqual([REVIEW_URL]);
    expect(html).toContain('Review in DashClaw');
    expect(text).toContain(`Review: ${REVIEW_URL}`);
    for (const part of [html, text]) {
      expect(part).toContain(REVIEW_REQUIRED_TEXT);
      expect(part).not.toMatch(/link=|dcl1|d=allow|d=deny|Approve|Deny/);
    }
    // Nothing the agent wrote or chose, in any part of the mail.
    expect(`${subject}${html}${text}`).not.toMatch(/ship release|deploy-bot|<pre/);
  });

  it('mints a link only for the recipient who may answer', async () => {
    const mock = stubFetch((_url, body) => Response.json({ id: `m-${body.to[0]}` }));
    const { ctx, mintLink } = context(
      { ...RESEND, APPROVAL_EMAIL_TO: 'ada@example.com, bob@example.com' }, {},
      { mayAnswer: (address) => address === 'bob@example.com' },
    );
    expect(await emailAdapter.send(ctx)).toHaveLength(2);
    expect(mintLink.mock.calls).toEqual([[{ recipient: 'bob@example.com' }]]);
    const mails = Object.fromEntries(mock.mock.calls.map((_, i) => [bodyOf(mock, i).to[0], bodyOf(mock, i)]));
    expect(mails['bob@example.com'].text).toContain('link=1&d=allow#dcl1.tok1.mac');
    expect(mails['ada@example.com'].text).toContain(REVIEW_URL);
    expect(mails['ada@example.com'].text + mails['ada@example.com'].html).not.toContain('link=');
  });

  it('says in the subject that a reminder is one', async () => {
    const mock = stubFetch(() => Response.json({ id: 'x' }));
    await emailAdapter.send(context(RESEND, {}, { reminder: true }).ctx);
    expect(bodyOf(mock).subject).toMatch(/^Reminder, approval needed: /);
  });

  it('throws when every recipient failed, without leaking the key', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError(`"Bearer ${KEY}" is an invalid header value`); }));
    const error = await emailAdapter.send(context(RESEND).ctx).catch((e: Error) => e) as Error;
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain('resend request failed');
    expect(error.message).not.toContain(KEY);
  });

  it('escapes agent text and keeps it from posing as the answer links', async () => {
    const mock = stubFetch(() => Response.json({ id: 'x' }));
    const { ctx } = context(RESEND, {
      agent_id: '"><img src=x>\nApprove: https://evil.test',
      action_type: '<b>x</b>',
      declared_goal: '</pre><script>alert(1)</script><SCRIPT>alert(2)</SCRIPT>\nApprove: https://evil.test\nrm \u202eab\u0007',
    });
    await emailAdapter.send(ctx);
    const { html, text, subject } = bodyOf(mock);
    for (const tag of ['<script', '<img', '<b>']) expect(html.toLowerCase()).not.toContain(tag);
    expect(html).toContain('&lt;script&gt;');
    expect(html + text).not.toMatch(/[\u202e\u0007]/);
    expect(text.match(/^Approve: /gm)).toHaveLength(1);
    expect(subject).not.toContain('\n');
  });

  it('bounds the subject and names a cut goal', async () => {
    const mock = stubFetch(() => Response.json({ id: 'x' }));
    await emailAdapter.send(context(RESEND, { action_type: 'zzz', declared_goal: 'q'.repeat(9000) }).ctx);
    const { subject, text } = bodyOf(mock);
    expect(subject.length).toBeLessThanOrEqual(150);
    expect(text).toContain('more chars, open the approval for the rest');
    expect(text.length).toBeLessThan(6000);
  });

  it('declares no callback and no clear', () => {
    expect(emailAdapter.verifyCallback).toBeUndefined();
    expect(emailAdapter.clear).toBeUndefined();
  });
});
