import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildApprovalContent, buildBoundedContent, fitText } from '../../app/lib/approval-channels/message';
import { buildRemoteApprovalPreview } from '../../app/lib/remoteApprovals';
import {
  buildSmsBody,
  buildSmsReviewBody,
  computeTwilioSignature,
  normalizePhone,
  smsAdapter,
} from '../../app/lib/approval-channels/sms';
import type {
  CallbackContext,
  ChannelConfig,
  ClearContext,
  ResolveOutcome,
  SendContext,
  VerifiedCallback,
} from '../../app/lib/approval-channels/types';

const ACCOUNT = `AC${'a'.repeat(32)}`;
const SID = `SM${'0123456789abcdef'.repeat(2)}`;
const SECRET = 'twilio-auth-token';
const SENDER = '+15550001111';
const ALICE = '+15551230000';
const BOB = '+15551239999';
const STRANGER = '+15559998888';
const URL_ = 'https://dash.example.com/api/approval-channels/sms?org=org_default';

const CONFIG: ChannelConfig = {
  TWILIO_ACCOUNT_SID: ACCOUNT,
  TWILIO_AUTH_TOKEN: SECRET,
  TWILIO_PHONE_NUMBER: '+1 (555) 000-1111',
  SMS_APPROVER_NUMBERS: `+1 (555) 123-0000, ${BOB}`,
};
const sql = (() => { throw new Error('no direct sql'); }) as unknown as CallbackContext['sql'];

type Fields = [string, string][];
const fields = (over: Record<string, string | null> = {}): Fields => Object.entries({
  ToCountry: 'US', SmsMessageSid: SID, NumMedia: '0', FromCity: 'NEW YORK', Body: 'YES K7FMQ3',
  FromCountry: 'US', To: SENDER, MessageSid: SID, AccountSid: ACCOUNT, From: ALICE,
  ApiVersion: '2010-04-01', ...over,
}).filter((e): e is [string, string] => e[1] !== null);

/** Independent implementation of Twilio's scheme, so the adapter is not checked against itself. */
function sign(list: Fields, url = URL_, token = SECRET): string {
  const sorted = list.map((f, i) => ({ f, i })).sort((x, y) => (
    x.f[0] < y.f[0] ? -1 : x.f[0] > y.f[0] ? 1 : x.i - y.i));
  return crypto.createHmac('sha1', token)
    .update(url + sorted.map(({ f }) => f[0] + f[1]).join('')).digest('base64');
}

function verify(list: Fields, opts: {
  signature?: string | null; url?: string; config?: ChannelConfig; rawBody?: string;
} = {}): Promise<VerifiedCallback> {
  const url = opts.url ?? URL_;
  const signature = opts.signature === undefined ? sign(list) : opts.signature;
  return smsAdapter.verifyCallback!({
    url,
    headers: new Headers(signature === null ? {} : { 'X-Twilio-Signature': signature }),
    rawBody: opts.rawBody ?? new URLSearchParams(list).toString(),
    query: new URL(url).searchParams,
  }, { sql, orgId: 'org_default', config: opts.config ?? CONFIG, publicBaseUrl: 'https://dash.example.com' });
}

const expectDecision = (r: VerifiedCallback) => {
  if (r.kind !== 'decision') throw new Error(`expected a decision, got ${JSON.stringify(r)}`);
  return r;
};
const expectAck = (r: VerifiedCallback) => {
  if (r.kind !== 'ack') throw new Error(`expected an ack, got ${JSON.stringify(r)}`);
  return r.response.body as string;
};

const fetchMock = vi.fn();
const savedEnv = { ...process.env };

beforeEach(() => {
  delete process.env.DASHCLAW_CHANNEL_EMULATOR_URL;
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset().mockImplementation(async () => (
    new Response(JSON.stringify({ sid: SID, status: 'queued' }), { status: 201 })));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  process.env = { ...savedEnv };
});

describe('settings', () => {
  it('normalizes numbers and refuses anything that is not E.164', () => {
    expect(normalizePhone(' +1 (555) 123-0000 ')).toBe(ALICE);
    for (const bad of ['5551230000', 'whatsapp:+15551230000', '+1555', '', null, undefined]) {
      expect(normalizePhone(bad)).toBeNull();
    }
  });

  it('needs all four settings, listed in fill in order', () => {
    expect(smsAdapter.readiness(CONFIG)).toEqual({ canSend: true, canReceive: true, missing: [] });
    expect(smsAdapter.readiness({})).toEqual({
      canSend: false,
      canReceive: false,
      missing: ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_PHONE_NUMBER', 'SMS_APPROVER_NUMBERS'],
    });
    expect(smsAdapter.readiness({ ...CONFIG, SMS_APPROVER_NUMBERS: ' , ' }).canReceive).toBe(false);
  });
});

describe('acceptsRecipient', () => {
  it('accepts only numbers on the current approver list', () => {
    expect(smsAdapter.acceptsRecipient!(CONFIG, ALICE)).toBe(true);
    expect(smsAdapter.acceptsRecipient!(CONFIG, '+1 555 123 9999')).toBe(true);
    for (const other of [STRANGER, SENDER, '5551230000', '', null]) {
      expect(smsAdapter.acceptsRecipient!(CONFIG, other)).toBe(false);
    }
    expect(smsAdapter.acceptsRecipient!({ ...CONFIG, SMS_APPROVER_NUMBERS: BOB }, ALICE)).toBe(false);
    expect(smsAdapter.acceptsRecipient!({}, ALICE)).toBe(false);
  });
});

describe('verifyCallback: authenticity', () => {
  it('accepts a signed reply', async () => {
    const list = fields();
    expect(computeTwilioSignature(SECRET, URL_, new URLSearchParams(list))).toBe(sign(list));
    expect(expectDecision(await verify(list))).toMatchObject({
      decision: 'allow',
      target: { replyCode: 'K7FMQ3', recipient: ALICE },
      actor: `sms:${ALICE}`,
      replay: { nonce: SID, ttlSeconds: 315360000 },
    });
  });

  it('signs non ASCII text and plus signs as decoded', async () => {
    expect((await verify(fields({ Body: 'olé + ñ 👍' }))).kind).toBe('ack');
  });

  it('rejects a wrong, missing or differently keyed signature', async () => {
    const list = fields();
    expect((await verify(list, { signature: 'AAAA' })).kind).toBe('reject');
    expect((await verify(list, { signature: null })).kind).toBe('reject');
    expect((await verify(list, { signature: sign(list, URL_, 'other') })).kind).toBe('reject');
  });

  it('rejects a signature made over another URL', async () => {
    const list = fields();
    const url = URL_.replace('org_default', 'org_other');
    expect((await verify(list, { url, signature: sign(list) })).kind).toBe('reject');
  });

  it('rejects a field changed, added or removed after signing', async () => {
    const signature = sign(fields());
    expect((await verify(fields({ Body: 'NO K7FMQ3' }), { signature })).kind).toBe('reject');
    expect((await verify(fields({ Extra: '1' }), { signature })).kind).toBe('reject');
    expect((await verify(fields({ NumMedia: null }), { signature })).kind).toBe('reject');
  });

  it('signs each distinct value of a repeated field in sorted order, as Twilio does, but refuses repeats of fields it acts on', async () => {
    const signature = sign([...fields(), ['Tag', 'a'], ['Tag', 'b']]);
    const arrived: Fields = [...fields(), ['Tag', 'b'], ['Tag', 'a'], ['Tag', 'b']];
    expect((await verify(arrived, { signature })).kind).toBe('decision');
    expect((await verify([...arrived, ['Tag', 'c']], { signature })).kind).toBe('reject');
    for (const [name, value] of fields().filter(([n]) => ['From', 'To', 'Body', 'MessageSid', 'AccountSid'].includes(n))) {
      expect((await verify([...fields(), [name, value]])).kind).toBe('reject');
    }
  });

  it('rejects malformed bodies even when signed', async () => {
    expect((await verify([], { rawBody: '' })).kind).toBe('reject');
    expect((await verify([['{"Body":"YES K7FMQ3"}', '']])).kind).toBe('reject');
  });

  it.each(Object.keys(CONFIG))('rejects when %s is not set', async (key) => {
    expect((await verify(fields(), { config: { ...CONFIG, [key]: undefined } })).kind).toBe('reject');
  });

  it.each([
    ['sender not on the list', { From: STRANGER }],
    ['wrong destination', { To: '+15550002222' }],
    ['wrong account', { AccountSid: `AC${'b'.repeat(32)}` }],
    ['missing sid', { MessageSid: null }],
    ['bad sid', { MessageSid: 'SM123' }],
  ])('rejects: %s', async (_name, over) => {
    expect((await verify(fields(over))).kind).toBe('reject');
  });
});

describe('verifyCallback: moved field boundaries', () => {
  /** Same signed characters, cut into different fields. */
  async function recut(original: Fields, forged: Fields) {
    expect(sign(forged)).toBe(sign(original));
    return verify(forged, { signature: sign(original) });
  }
  const without = (list: Fields, ...names: string[]) => list.filter(([n]) => !names.includes(n));

  it('a stranger cannot smuggle an approver number inside the text', async () => {
    const original = fields({ From: STRANGER, Body: `YES K7FMQ3From${ALICE}FromA` });
    const forged: Fields = [...without(original, 'Body', 'From'),
      ['Body', 'YES K7FMQ3'], ['From', ALICE], ['FromA', `From${STRANGER}`]];
    expect((await recut(original, forged)).kind).toBe('reject');
  });

  it('an approver sentence cannot be cut down to a command', async () => {
    const original = fields({ Body: "YES K7FMQ3. Don't" });
    const forged: Fields = [...without(original, 'Body'), ['Body', 'YES K7FMQ3. '], ["Don't", '']];
    expect((await recut(original, forged)).kind).toBe('reject');
  });

  it('the tail of an org id cannot be moved into a plainly named field', async () => {
    // "?org=org_a1" with the "1" dropped and an empty field named "1" signs the same.
    const base = URL_.split('?')[0] as string;
    const original = fields();
    const forged: Fields = [...original, ['1', '']];
    const signature = sign(original, `${base}?org=org_a1`);
    expect(sign(forged, `${base}?org=org_a`)).toBe(signature);
    expect(await verify(forged, { url: `${base}?org=org_a`, signature }))
      .toEqual({ kind: 'reject', reason: 'unexpected leading parameter' });
    // Same idea with a letter that sorts before AccountSid.
    const letter: Fields = [...original, ['A', '']];
    expect(sign(letter, `${base}?org=org_a`)).toBe(sign(original, `${base}?org=org_aA`));
    expect((await verify(letter, { url: `${base}?org=org_a`, signature: sign(original, `${base}?org=org_aA`) })).kind)
      .toBe('reject');
  });

  it('the org query cannot be moved from the URL into a field', async () => {
    const base = URL_.split('?')[0] as string;
    const original = fields();
    const forged: Fields = [...original, ['?org', '=org_a']];
    const signature = sign(original, `${base}?org=org_a`);
    expect(sign(forged, base)).toBe(signature);
    expect((await verify(original, { url: `${base}?org=org_a`, signature })).kind).toBe('decision');
    expect(await verify(forged, { url: base, signature }))
      .toEqual({ kind: 'reject', reason: 'unexpected parameter name' });
  });

  it.each(['Media-Url', 'a b', 'x=y', '&org', 'Tag.1', ''])('rejects a signed field named %j', async (name) => {
    expect(await verify([...fields(), [name, 'v']]))
      .toEqual({ kind: 'reject', reason: 'unexpected parameter name' });
  });

  it('a command quoted after the word Body cannot be cut out', async () => {
    const original = fields({ Body: 'why BodyYES K7FMQ3' });
    const forged: Fields = [...without(original, 'Body', 'ApiVersion'),
      ['ApiVersion', '2010-04-01Bodywhy '], ['Body', 'YES K7FMQ3']];
    expect((await recut(original, forged)).kind).toBe('reject');
  });
});

describe('verifyCallback: commands', () => {
  it.each([
    ['yes k7fmq3', 'allow'], ['Yes K7fMq3', 'allow'], ['K7FMQ3 no', 'deny'], ['nO k7fmq3.', 'deny'], ['Deny K7FMQ3', 'deny'],
  ])('reads %s', async (Body, decision) => {
    expect(expectDecision(await verify(fields({ Body })))).toMatchObject({
      decision, target: { replyCode: 'K7FMQ3', recipient: ALICE },
    });
  });

  it.each(['yes but not K7FMQ3', 'no, approve K7FMQ3', 'K7FMQ3', 'From who?', '', 'STOP'])(
    'answers %j with help', async (Body) => {
      expect(expectAck(await verify(fields({ Body })))).toContain('Reply YES and the code from the request');
    });

  it('stays silent when Twilio already handled a carrier keyword', async () => {
    expect(expectAck(await verify(fields({ Body: 'STOP', OptOutType: 'STOP' })))).toContain('<Response/>');
  });

  // `sql` throws when used, so these also prove that nothing is looked up.
  it.each(['yes', 'YES', 'y', 'ok', 'no', 'NO', 'deny'])('bare %s decides nothing and asks for the code', async (Body) => {
    expect(expectAck(await verify(fields({ Body }))))
      .toContain('Reply with the code from the request, for example YES K7FMQ3 or NO K7FMQ3.');
  });

  it('a code of the old four character length is not a command', async () => {
    expect(expectAck(await verify(fields({ Body: 'YES K7FM' })))).toContain('Reply YES and the code');
  });
});

const ACTION = {
  action_id: 'act_1', agent_id: 'deploy-bot', action_type: 'custom_thing', declared_goal: 'rotate the key',
  risk_score: 80, reversible: false, status: 'pending_approval',
};
/** What a strict channel may say about ACTION: fixed descriptions only. */
const BOUNDED = buildBoundedContent(buildRemoteApprovalPreview(ACTION, null, true), ACTION);
const REVIEW_URL = 'https://d.example/approvals#approval-act_1';

describe('respond', () => {
  const outcomes: [ResolveOutcome, string][] = [
    [{ status: 'resolved', decision: 'allow', action: {}, content: BOUNDED }, '<Message>Approved. The agent may proceed.</Message>'],
    [{ status: 'resolved', decision: 'deny', action: {}, content: BOUNDED }, '<Message>Denied.'],
    [{ status: 'review_required' }, '<Message>This request cannot be answered from here. Nothing was changed.'],
    [{ status: 'not_found' }, '<Message>That approval was not found'],
    [{ status: 'invalid_target' }, '<Message>That approval was not found'],
    [{ status: 'expired' }, '<Message>This approval expired'],
    [{ status: 'already_resolved', current: `<a href="x">&'` },
      '(&lt;a href=&quot;x&quot;&gt;&amp;&apos;)'],
    [{ status: 'error' }, '<Message>Something went wrong'],
    [{ status: 'duplicate' }, '<?xml version="1.0" encoding="UTF-8"?><Response/>'],
  ];
  it.each(outcomes)('%j', async (outcome, expected) => {
    const res = await expectDecision(await verify(fields())).respond(outcome, {} as CallbackContext);
    expect(res).toMatchObject({ status: 200, headers: { 'Content-Type': 'text/xml' } });
    expect(res.body).toContain(expected);
    if (outcome.status === 'duplicate') expect(res.body).toBe(expected);
  });
});

const LINK = { url: 'https://d.example/approve?link=1#tok', replyCode: 'K7FMQ3' };

describe('buildSmsBody', () => {
  const content = { ...buildApprovalContent(ACTION), plainLines: [], summary: 'custom_thing: rotate the key' };

  it('uses the agreed wording', () => {
    expect(buildSmsBody(content, LINK)).toBe(
      'DashClaw: deploy-bot says: custom_thing: rotate the key (risk 80, cannot be undone, its own words). '
      + 'Reply YES K7FMQ3 to approve or NO K7FMQ3 to deny. https://d.example/approve?link=1#tok');
    expect(buildSmsBody({ ...content, reversibleLabel: 'reversible', agentWordsOnly: false }, LINK))
      .toMatch(/^DashClaw: deploy-bot wants to: custom_thing: rotate the key \(risk 80\)\./);
  });

  it('names no agent and no goal for a strict channel, and still carries the code', () => {
    expect(buildSmsBody(BOUNDED, LINK)).toBe(
      'DashClaw approval: Recorded action (risk 80, cannot be undone). '
      + 'Reply YES K7FMQ3 to approve or NO K7FMQ3 to deny. https://d.example/approve?link=1#tok');
  });

  it('a request that is not answered by text says so and carries only the review page', () => {
    expect(buildSmsReviewBody(BOUNDED, REVIEW_URL)).toBe(
      `DashClaw: approval needed. Recorded action (risk 80). Open DashClaw to review and answer: ${REVIEW_URL}`);
  });

  it('caps a very long goal at 300 characters and says how much was cut', () => {
    const goal = 'x'.repeat(5000);
    const long = { ...content, agent: 'a'.repeat(200), goal, fullSummary: `custom_thing: ${goal}`, summary: fitText(`custom_thing: ${goal}`, 140) };
    const body = buildSmsBody(long, LINK);
    expect(body.length).toBeLessThanOrEqual(300);
    expect(body).toContain('more chars');
    expect(body.endsWith(`Reply YES K7FMQ3 to approve or NO K7FMQ3 to deny. ${LINK.url}`)).toBe(true);
    const cut = Number(/\+(\d+) more chars/.exec(body)![1]);
    const shown = /custom_thing: (x+)/.exec(body)![1]!.length;
    expect(shown + cut).toBe(goal.length);
  });

  it('stays within 300 characters with a real link in the worst case', () => {
    const url = 'https://dash.example.com/approve?link=1#dcl1.AAAAAAAAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBBB';
    const goal = 'x'.repeat(5000);
    const body = buildSmsBody(
      { ...content, agent: 'a'.repeat(200), risk: 100, goal, fullSummary: `custom_thing: ${goal}`, summary: fitText(`custom_thing: ${goal}`, 140) },
      { url, replyCode: 'K7FMQ3' },
    );
    expect(body.length).toBeLessThanOrEqual(300);
    expect(body.endsWith(`Reply YES K7FMQ3 to approve or NO K7FMQ3 to deny. ${url}`)).toBe(true);
    // Enough of the request survives to judge it.
    expect(/custom_thing: x+/.exec(body)![0].length).toBeGreaterThanOrEqual(40);
  });

  it('never cuts a long link, and still says what is being approved', () => {
    const url = `https://d.example/approve?link=1#${'t'.repeat(300)}`;
    const body = buildSmsBody({ ...content, summary: 'y'.repeat(60) }, { ...LINK, url });
    expect(body).toContain('y'.repeat(60));
    expect(body.endsWith(url)).toBe(true);
  });

  it('says that there is more whenever the words do not cover the whole request', () => {
    const partial = { ...content, summaryIsWhole: false };
    expect(buildSmsBody(partial, LINK)).toContain('custom_thing: rotate the key (see link for the rest) (risk 80');
    // Also when the words alone fill the message.
    for (let length = 100; length <= 140; length += 1) {
      const body = buildSmsBody({ ...partial, summary: 'y'.repeat(length), fullSummary: 'y'.repeat(length) }, LINK);
      expect(body, String(length)).toMatch(/see link/);
      expect(body.length).toBeLessThanOrEqual(300);
    }
  });

  it.each([
    ['a command', { kind: 'shell', command: `some-tool --account main --move-to ${'other '.repeat(40)}`, truncated: true }, 'some-tool --account main'],
    ['a request to a host', { kind: 'http', request: { method: 'POST', url: `https://api.example/${'x'.repeat(200)}` } }, 'https://api.example/x'],
  ])('starts with what was recorded, never with a note about it: %s', (_name, act, shown) => {
    const body = buildSmsBody(buildApprovalContent({ ...ACTION, declared_goal: 'Bash: git status' }, { act }), LINK);
    expect(body).toContain(shown);
    expect(body).toContain('see link');
    expect(body).not.toMatch(/recorded only part|git status/);
    expect(body.length).toBeLessThanOrEqual(300);
  });

  it('keeps to one line in the plain SMS alphabet', () => {
    const body = buildSmsBody({ ...content, summary: 'say \u201chi\u201d \u2014 now\u2026\n\u202eok' }, LINK);
    expect(body).toContain('say "hi" - now... ok');
  });
});

describe('send', () => {
  const ctx = (over: Partial<SendContext> = {}) => {
    const mintLink = vi.fn(async (input?: { recipient?: string | null }) => ({
      ...LINK, token: 'tok', expiresAt: 'x', replyCode: input?.recipient === ALICE ? 'K7FMQ3' : 'C3DFG4',
    }));
    return {
      mintLink,
      value: {
        sql, orgId: 'org_default', action: ACTION, config: CONFIG, content: buildApprovalContent(ACTION),
        publicBaseUrl: 'https://d.example', reviewUrl: REVIEW_URL, reminder: false, mayAnswer: () => true, mintLink, ...over,
      } as unknown as SendContext,
    };
  };
  const texts = () => Object.fromEntries(fetchMock.mock.calls.map(([, init]) => {
    const form = new URLSearchParams(init.body);
    return [form.get('To'), form.get('Body') as string];
  }));

  it('texts no code and no signed link when nobody may answer', async () => {
    const { value, mintLink } = ctx({ content: BOUNDED, mayAnswer: () => false });
    expect(await smsAdapter.send(value)).toEqual([
      { messageId: SID, channelRef: ALICE }, { messageId: SID, channelRef: BOB },
    ]);
    expect(mintLink).not.toHaveBeenCalled();
    for (const body of [texts()[ALICE], texts()[BOB]]) {
      expect(body).toContain(REVIEW_URL);
      expect(body).not.toMatch(/YES|K7FMQ3|C3DFG4|link=|rotate the key|deploy-bot/);
    }
  });

  it('mints a code only for the phone that may answer', async () => {
    const { value, mintLink } = ctx({ mayAnswer: (number) => number === BOB });
    await smsAdapter.send(value);
    expect(mintLink.mock.calls).toEqual([[{ recipient: BOB, withReplyCode: true }]]);
    expect(texts()[BOB]).toContain('YES C3DFG4');
    expect(texts()[ALICE]).toContain(REVIEW_URL);
    expect(texts()[ALICE]).not.toMatch(/YES|C3DFG4|link=/);
  });

  it('texts each approver with their own code', async () => {
    const { value, mintLink } = ctx();
    expect(await smsAdapter.send(value)).toEqual([
      { messageId: SID, channelRef: ALICE }, { messageId: SID, channelRef: BOB },
    ]);
    expect(mintLink).toHaveBeenCalledWith({ recipient: ALICE, withReplyCode: true });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${ACCOUNT}/Messages.json`);
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({
      Authorization: `Basic ${Buffer.from(`${ACCOUNT}:${SECRET}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    });
    const form = new URLSearchParams(init.body);
    expect([form.get('To'), form.get('From')]).toEqual([ALICE, SENDER]);
    expect(form.get('Body')).toContain('YES K7FMQ3');
    expect(new URLSearchParams(fetchMock.mock.calls[1]![1].body).get('Body')).toContain('YES C3DFG4');
  });

  it('keeps the delivered texts when one fails, and throws when all fail', async () => {
    const failure = async () => new Response(JSON.stringify({ code: 21211, message: `bad ${ALICE}` }), { status: 400 });
    fetchMock.mockImplementationOnce(failure);
    expect(await smsAdapter.send(ctx().value)).toHaveLength(1);
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain(ALICE);
    fetchMock.mockImplementation(failure);
    await expect(smsAdapter.send(ctx().value)).rejects.toThrow('Twilio answered 400 (Twilio error 21211)');
  });

  it('goes to the loopback emulator when one is set', async () => {
    process.env.DASHCLAW_CHANNEL_EMULATOR_URL = 'http://127.0.0.1:4999';
    await smsAdapter.send(ctx().value);
    expect(fetchMock.mock.calls[0]![0]).toBe(`http://127.0.0.1:4999/twilio/2010-04-01/Accounts/${ACCOUNT}/Messages.json`);
  });
});

describe('clear', () => {
  let n = 0;
  const ctx = (over: Partial<ClearContext> = {}): ClearContext => {
    n += 1;
    return {
      sql, orgId: 'org_default', actionId: 'act_1', config: CONFIG, decision: 'allow',
      notification: { message_id: `SMclear${n}`, channel_ref: ALICE },
      resolvedBy: 'operator', resolvedVia: 'dashboard', text: 'Approved by operator.', ...over,
    };
  };

  it('sends one follow up text, once', async () => {
    const c = ctx();
    expect(await smsAdapter.clear!(c)).toBe(true);
    expect(await smsAdapter.clear!(c)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const form = new URLSearchParams(fetchMock.mock.calls[0]![1].body);
    expect([form.get('To'), form.get('Body')]).toEqual([ALICE, 'DashClaw: Approved by operator.']);
  });

  it('names the request by its code, because one phone can hold several', async () => {
    const lookup = vi.fn(async () => [{ reply_code: 'K7FMQ3' }]);
    await smsAdapter.clear!(ctx({ sql: lookup as unknown as ClearContext['sql'] }));
    const form = new URLSearchParams(fetchMock.mock.calls[0]![1].body);
    expect(form.get('Body')).toBe('DashClaw: Request K7FMQ3: Approved by operator.');
    // The lookup is scoped to this org, action and phone.
    expect(lookup.mock.calls[0]!.slice(1)).toEqual(['org_default', 'act_1', 'sms', ALICE]);
  });

  it('skips only the person who answered by SMS, and does send expiry notices', async () => {
    expect(await smsAdapter.clear!(ctx({ resolvedBy: `sms:${ALICE}`, resolvedVia: 'sms' }))).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    await smsAdapter.clear!(ctx({ resolvedBy: `sms:${BOB}`, resolvedVia: 'sms' }));
    await smsAdapter.clear!(ctx({ decision: 'expire', resolvedBy: 'system:expiry', resolvedVia: 'expiry' }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('never throws, and reports a text that was not sent so it is tried again', async () => {
    fetchMock.mockRejectedValueOnce(new Error('offline'));
    const c = ctx();
    await expect(smsAdapter.clear!(c)).resolves.toBe(false);
    await expect(smsAdapter.clear!(c)).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // Nobody to text: nothing is left to do.
    await expect(smsAdapter.clear!(ctx({ config: {} }))).resolves.toBe(true);
    await expect(smsAdapter.clear!(ctx({ notification: { message_id: 'x', channel_ref: null } }))).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
