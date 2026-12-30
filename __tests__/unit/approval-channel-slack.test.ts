import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSlackBlocks, slackAdapter, verifySlackSignature } from '../../app/lib/approval-channels/slack';
import { buildApprovalContent, buildBoundedContent, REVIEW_REQUIRED_TEXT } from '../../app/lib/approval-channels/message';
import { buildRemoteApprovalPreview } from '../../app/lib/remoteApprovals';
import type {
  CallbackContext, ChannelConfig, ClearContext, ResolveOutcome, SendContext, VerifiedCallback,
} from '../../app/lib/approval-channels/types';

const SECRET = 'test-signing-secret';
const CONFIG: ChannelConfig = {
  SLACK_BOT_TOKEN: 'xoxb-test',
  SLACK_SIGNING_SECRET: SECRET,
  SLACK_APPROVAL_CHANNEL_ID: 'C_APPROVALS',
  SLACK_APPROVER_USER_IDS: 'U_ONE, U_TWO',
  SLACK_TEAM_ID: 'T_HOME',
};
const ACTION = {
  action_id: 'act_123', agent_id: 'deployer', action_type: 'deploy',
  declared_goal: 'ship build 42', risk_score: 80, reversible: true, status: 'pending_approval',
};
const REVIEW_URL = 'https://x.test/approvals#approval-act_123';
/** What a strict channel may say about ACTION: fixed descriptions only. */
const BOUNDED = buildBoundedContent(buildRemoteApprovalPreview(ACTION, null, true), ACTION);

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

let savedEnv: NodeJS.ProcessEnv;
let fetchMock: ReturnType<typeof vi.fn>;

const okResponse = (body: unknown = { ok: true, channel: 'C_REAL', ts: '1712345678.000100' }) =>
  new Response(JSON.stringify(body), { status: 200 });

beforeEach(() => {
  savedEnv = { ...process.env };
  delete process.env.DASHCLAW_CHANNEL_EMULATOR_URL;
  fetchMock = vi.fn(async () => okResponse());
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  process.env = savedEnv;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function payload(over: Any = {}): Any {
  return {
    type: 'block_actions',
    user: { id: 'U_ONE' },
    team: { id: 'T_HOME' },
    container: { type: 'message', message_ts: '1712345678.000100', channel_id: 'C_REAL' },
    channel: { id: 'C_REAL' },
    message: { ts: '1712345678.000100', blocks: buildSlackBlocks(buildApprovalContent(ACTION)) },
    actions: [{ type: 'button', action_id: 'dashclaw_approve', value: 'ap:act_123', action_ts: '1' }],
    response_url: 'https://evil.example/hook',
    ...over,
  };
}
const encode = (p: unknown) => new URLSearchParams({ payload: JSON.stringify(p) }).toString();
const sign = (body: string, ts: string, secret = SECRET) =>
  `v0=${crypto.createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex')}`;
const now = (offset = 0) => String(Math.floor(Date.now() / 1000) + offset);

function verify(
  body: string,
  opts: { ts?: string; signature?: string | null; secret?: string; config?: ChannelConfig } = {},
): Promise<VerifiedCallback> {
  const ts = opts.ts ?? now();
  const headers = new Headers({ 'x-slack-request-timestamp': ts });
  const signature = opts.signature === undefined ? sign(body, ts, opts.secret) : opts.signature;
  if (signature) headers.set('x-slack-signature', signature);
  const config = opts.config ?? CONFIG;
  return slackAdapter.verifyCallback!(
    { url: 'https://x.test/api/approval-channels/slack', headers, rawBody: body, query: new URLSearchParams() },
    callbackCtx(config),
  );
}
const callbackCtx = (config = CONFIG) =>
  ({ sql: null, orgId: 'org_default', config, publicBaseUrl: 'https://x.test' }) as unknown as CallbackContext;

async function decide(p: unknown) {
  const result = await verify(encode(p));
  if (result.kind !== 'decision') throw new Error(`expected a decision, got ${result.kind}`);
  return result;
}
const call = (i = 0) => {
  const [url, init] = fetchMock.mock.calls[i] as [string, Any];
  return { url, init, body: JSON.parse(init.body) };
};

describe('readiness', () => {
  it('is ready with full settings, and accepts the older channel setting', () => {
    expect(slackAdapter.readiness(CONFIG)).toEqual({ canSend: true, canReceive: true, missing: [] });
    const { SLACK_APPROVAL_CHANNEL_ID: _drop, ...rest } = CONFIG;
    expect(slackAdapter.readiness({ ...rest, SLACK_CHANNEL_ID: 'C_OLD' }).canSend).toBe(true);
  });
  it('does not post approvals to the alert channel of an instance that only set Slack up for alerts', () => {
    const status = slackAdapter.readiness({ SLACK_BOT_TOKEN: 'xoxb-alerts', SLACK_SIGNING_SECRET: 's', SLACK_CHANNEL_ID: 'C_ALERTS' });
    expect(status).toEqual({ canSend: false, canReceive: false, missing: ['SLACK_APPROVAL_CHANNEL_ID', 'SLACK_APPROVER_USER_IDS'] });
  });
  it('lists everything missing in fill in order', () => {
    expect(slackAdapter.readiness({ SLACK_APPROVER_USER_IDS: ' , ' })).toEqual({
      canSend: false, canReceive: false,
      missing: ['SLACK_BOT_TOKEN', 'SLACK_SIGNING_SECRET', 'SLACK_APPROVAL_CHANNEL_ID', 'SLACK_APPROVER_USER_IDS'],
    });
  });
});

describe('verifyCallback', () => {
  it('turns a signed Approve click into an allow decision', async () => {
    const body = encode(payload());
    const ts = now();
    const result = await verify(body, { ts });
    expect(result).toMatchObject({
      kind: 'decision', decision: 'allow', target: { actionId: 'act_123', message: { id: '1712345678.000100', channelRef: 'C_REAL' } }, actor: 'slack:U_ONE',
      messageId: '1712345678.000100',
      replay: { nonce: sign(body, ts), ttlSeconds: 900 },
    });
  });
  it('turns a signed Deny click into a deny decision', async () => {
    const result = await decide(payload({
      user: { id: 'U_TWO' }, actions: [{ action_id: 'dashclaw_deny', value: 'dn:act_123' }],
    }));
    expect(result).toMatchObject({ decision: 'deny', actor: 'slack:U_TWO' });
  });

  it('rejects bad signatures', async () => {
    const body = encode(payload());
    const ts = now();
    const good = sign(body, ts);
    const cases = [
      null, '', 'v0=', 'garbage', good.slice(3), good.slice(0, -1), `${good}0`, `v1${good.slice(2)}`,
      `v0=${'0'.repeat(64)}`,
      sign(body, ts, 'other-secret'),
      sign(encode(payload({ user: { id: 'U_EVE' } })), ts), // a different body
      sign(body, now(-10)), // a different timestamp
      `${good}, ${good}`,
    ];
    for (const signature of cases) {
      expect((await verify(body, { ts, signature })).kind, String(signature)).toBe('reject');
    }
  });
  it('accepts only one spelling of a signature, so re-casing it cannot dodge the replay guard', async () => {
    const body = encode(payload());
    const ts = now();
    const upper = `v0=${sign(body, ts).slice(3).toUpperCase()}`;
    expect((await verify(body, { ts, signature: upper })).kind).toBe('reject');
  });
  it('rejects stale, future and malformed timestamps even when correctly signed', async () => {
    const body = encode(payload());
    for (const ts of [now(-310), now(310), 'NaN', '-1', `${now()}.5`, '1e9', `0x${Number(now()).toString(16)}`]) {
      expect((await verify(body, { ts })).kind, ts).toBe('reject');
    }
    expect((await verify(body, { ts: now(-290) })).kind).toBe('decision');
  });
  it('checks the timestamp boundary exactly', () => {
    const at = (t: number) => verifySlackSignature(SECRET, {
      timestamp: '1000', signature: sign('b', '1000'), rawBody: 'b',
    }, t * 1000);
    expect([at(1300), at(1301), at(700), at(699)]).toEqual([true, false, true, false]);
  });

  it('rejects a user who is not an approver', async () => {
    for (const user of [{ id: 'U_EVE' }, { id: 'u_one' }, { id: '' }, { id: ['U_ONE'] }, {}, null]) {
      expect((await verify(encode(payload({ user })))).kind).toBe('reject');
    }
  });
  it('rejects another team, and skips the check only when no team is configured', async () => {
    for (const team of [{ id: 'T_EVIL' }, null, undefined]) {
      expect((await verify(encode(payload({ team })))).kind).toBe('reject');
    }
    const config = { ...CONFIG, SLACK_TEAM_ID: undefined };
    expect((await verify(encode(payload({ team: null })), { config })).kind).toBe('decision');
  });
  it('rejects malformed bodies that are correctly signed', async () => {
    const two = `${encode(payload())}&${encode(payload())}`;
    for (const body of ['', 'nope', 'payload=', 'payload=%7B', 'payload=null', 'payload=[]', 'payload=1', two]) {
      expect((await verify(body)).kind, body.slice(0, 20)).toBe('reject');
    }
  });
  it('rejects when the secret or the approver list is missing', async () => {
    const body = encode(payload());
    const ts = now();
    for (const secret of [undefined, '', '  ']) {
      const config = { ...CONFIG, SLACK_SIGNING_SECRET: secret };
      expect((await verify(body, { ts, secret: secret ?? '', config })).kind).toBe('reject');
    }
    expect((await verify(body, { config: { ...CONFIG, SLACK_APPROVER_USER_IDS: ' , ' } })).kind).toBe('reject');
  });

  it('acks authentic requests that are not a decision', async () => {
    const actionSets: Any[] = [
      [], null, [null],
      [{ action_id: 'other', value: 'ap:act_123' }],
      [{ action_id: 'dashclaw_approve', value: 'dn:act_123' }],
      [{ action_id: 'dashclaw_deny', value: 'ap:act_123' }],
      [{ action_id: 'dashclaw_approve', value: 'ap:123' }],
      [{ action_id: 'dashclaw_approve', value: 'ap:act_123\n' }],
      [{ action_id: 'dashclaw_approve', value: `ap:act_${'a'.repeat(81)}` }],
      [{ action_id: 'dashclaw_approve' }],
      // Only the first action is read.
      [{ action_id: 'other', value: 'x' }, { action_id: 'dashclaw_approve', value: 'ap:act_123' }],
    ];
    const bodies = [
      encode(payload({ type: 'view_submission' })),
      ...actionSets.map((actions) => encode(payload({ actions }))),
    ];
    for (const body of bodies) {
      expect(await verify(body)).toEqual({ kind: 'ack', response: { status: 200, body: '' } });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('respond', () => {
  const resolved = (decision: 'allow' | 'deny', content = buildApprovalContent(ACTION)): ResolveOutcome => (
    { status: 'resolved', decision, action: ACTION, content });

  it.each([['allow', 'Approved by <@U_ONE>'], ['deny', 'Denied by <@U_ONE>']] as const)(
    'rewrites the clicked message when resolved (%s)', async (decision, text) => {
      const res = await (await decide(payload())).respond(resolved(decision), callbackCtx());
      expect(res).toEqual({ status: 200, body: '' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const { url, body, init } = call();
      expect(url).toBe('https://slack.com/api/chat.update');
      expect(init.headers.Authorization).toBe('Bearer xoxb-test');
      expect(body).toMatchObject({ channel: 'C_REAL', ts: '1712345678.000100', text });
      const json = JSON.stringify(body.blocks);
      for (const part of [text, 'deployer', 'deploy', 'ship build 42', 'act_123']) expect(json).toContain(part);
      expect(json).not.toContain('"actions"');
    });

  it('says no more about the answered request than the channel may show', async () => {
    await (await decide(payload())).respond(resolved('allow', BOUNDED), callbackCtx());
    const json = JSON.stringify(call().body);
    expect(json).toContain('Approved by <@U_ONE>');
    expect(json).toContain('act_123');
    // The action row passed along holds all of these.
    for (const secret of ['ship build 42', 'deployer', '```']) expect(json).not.toContain(secret);
  });

  it.each([
    [{ status: 'review_required' }, 'cannot be answered from here'],
    [{ status: 'not_found' }, 'not found'],
    [{ status: 'expired' }, 'expired'],
    [{ status: 'already_resolved', current: 'running' }, 'Already resolved (running)'],
  ] as Array<[ResolveOutcome, string]>)('is honest and drops the buttons for %o', async (outcome, text) => {
    expect(await (await decide(payload())).respond(outcome, callbackCtx())).toEqual({ status: 200, body: '' });
    const { body } = call();
    expect(body.text).toContain(text);
    expect(body.text).toContain('Nothing was changed');
    expect(JSON.stringify(body.blocks)).not.toContain('"actions"');
  });

  it('leaves the message untouched for a duplicate delivery', async () => {
    expect(await (await decide(payload())).respond({ status: 'duplicate' }, callbackCtx())).toEqual({ status: 200, body: '' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps the buttons on error, with a single notice however often it fails', async () => {
    const first = await decide(payload());
    await first.respond({ status: 'error' }, callbackCtx());
    const blocks = call(0).body.blocks;
    expect(blocks.some((b: Any) => b.type === 'actions')).toBe(true);
    expect(blocks.at(-1).text.text).toContain('Something went wrong');
    const second = await decide(payload({ message: { blocks } }));
    await second.respond({ status: 'error' }, callbackCtx());
    expect(call(1).body.blocks).toHaveLength(blocks.length);
  });
  it('on a message DashClaw did not send, says so and changes nothing else', async () => {
    await (await decide(payload())).respond({ status: 'invalid_target' }, callbackCtx());
    const { body } = call();
    expect(body.text).toContain('DashClaw did not send this message, so nothing was recorded');
    expect(body.blocks.some((b: Any) => b.type === 'actions')).toBe(true);
  });
  it('leaves the message alone on error when the original blocks are unknown', async () => {
    await (await decide(payload({ message: {} }))).respond({ status: 'error' }, callbackCtx());
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('falls back to channel.id and message.ts when the container has none', async () => {
    const p = payload({ container: undefined, channel: { id: 'C_ALT' }, message: { ts: '9.9' } });
    await (await decide(p)).respond(resolved('allow'), callbackCtx());
    expect(call().body).toMatchObject({ channel: 'C_ALT', ts: '9.9' });
  });
  it('still answers 200 when Slack is down or refuses', async () => {
    const decision = await decide(payload());
    fetchMock.mockRejectedValueOnce(new Error('down'));
    expect((await decision.respond(resolved('allow'), callbackCtx())).status).toBe(200);
    fetchMock.mockResolvedValueOnce(okResponse({ ok: false, error: 'message_not_found' }));
    expect((await decision.respond(resolved('allow'), callbackCtx())).status).toBe(200);
  });
});

describe('send', () => {
  const mintLink = vi.fn();
  const send = (action: Any = ACTION, config = CONFIG, over: Partial<SendContext> = {}) => slackAdapter.send({
    config, action, content: buildApprovalContent(action), reviewUrl: REVIEW_URL, reminder: false,
    mayAnswer: () => true, mintLink, ...over,
  } as unknown as SendContext);
  const elements = () => call().body.blocks.flatMap((b: Any) => (b.type === 'actions' ? b.elements : []));

  it('posts the card and returns the ids Slack assigned', async () => {
    expect(await send()).toEqual([{ messageId: '1712345678.000100', channelRef: 'C_REAL' }]);
    const { url, init, body } = call();
    expect(url).toBe('https://slack.com/api/chat.postMessage');
    expect(init.headers).toEqual({
      Authorization: 'Bearer xoxb-test', 'Content-Type': 'application/json; charset=utf-8',
    });
    expect(body.channel).toBe('C_APPROVALS');
    expect(body.text).toContain('DashClaw approval needed');
    const actions = body.blocks.find((b: Any) => b.type === 'actions');
    expect(actions.elements).toEqual([
      { type: 'button', action_id: 'dashclaw_approve', style: 'primary', text: { type: 'plain_text', text: 'Approve' }, value: 'ap:act_123' },
      { type: 'button', action_id: 'dashclaw_deny', style: 'danger', text: { type: 'plain_text', text: 'Deny' }, value: 'dn:act_123' },
    ]);
    const json = JSON.stringify(body.blocks);
    for (const part of ['deployer', 'ship build 42', '80 (reversibility not confirmed)', 'act_123']) expect(json).toContain(part);
  });
  it('replaces the buttons with a link to the review page when no approver may answer', async () => {
    mintLink.mockClear();
    const asked: string[] = [];
    await send(ACTION, CONFIG, { content: BOUNDED, mayAnswer: (id) => { asked.push(id); return false; } });
    expect(asked).toEqual(['U_ONE', 'U_TWO']);
    expect(elements()).toEqual([
      { type: 'button', action_id: 'dashclaw_review', text: { type: 'plain_text', text: 'Review in DashClaw' }, url: REVIEW_URL },
    ]);
    const json = JSON.stringify(call().body);
    expect(json).toContain(REVIEW_REQUIRED_TEXT);
    for (const absent of ['dashclaw_approve', 'dashclaw_deny', 'ap:act_123', 'dn:act_123', 'ship build 42', 'deployer']) {
      expect(json, absent).not.toContain(absent);
    }
    expect(mintLink).not.toHaveBeenCalled();
  });
  it('a press on the review link is not a decision', async () => {
    const review = payload({ actions: [{ type: 'button', action_id: 'dashclaw_review', action_ts: '1' }] });
    expect((await verify(encode(review))).kind).toBe('ack');
  });
  it('shows the buttons as soon as one approver may answer', async () => {
    await send(ACTION, CONFIG, { mayAnswer: (id) => id === 'U_TWO' });
    expect(elements().map((e: Any) => e.action_id)).toEqual(['dashclaw_approve', 'dashclaw_deny']);
    expect(JSON.stringify(call().body)).not.toContain(REVIEW_REQUIRED_TEXT);
  });
  it('names a reminder as one', async () => {
    await send(ACTION, CONFIG, { reminder: true, content: { ...BOUNDED, title: 'DashClaw approval reminder' } });
    expect(call().body.text).toContain('DashClaw approval reminder');
    expect(call().body.blocks[0].text.text).toBe('DashClaw approval reminder');
  });
  it('asks for confirmation before an irreversible approve', async () => {
    await send({ ...ACTION, reversible: false });
    const [approve, deny] = call().body.blocks.find((b: Any) => b.type === 'actions').elements;
    expect(approve.confirm).toMatchObject({ confirm: { text: 'Approve' }, deny: { text: 'Cancel' } });
    expect(approve.confirm.text.text).toContain('cannot be undone');
    expect(deny.confirm).toBeUndefined();
  });
  it('posts without buttons when clicks could not be verified', async () => {
    await send(ACTION, { ...CONFIG, SLACK_SIGNING_SECRET: undefined });
    const { blocks } = call().body;
    expect(blocks.some((b: Any) => b.type === 'actions')).toBe(false);
    expect(JSON.stringify(blocks)).toContain('Open DashClaw');
  });
  it('sends no dead buttons for an id that does not fit one', () => {
    const json = JSON.stringify(buildSlackBlocks(buildApprovalContent({ ...ACTION, action_id: `act_${'b'.repeat(124)}` })));
    expect(json).not.toContain('"button"');
    expect(json).toContain('Open DashClaw to answer it');
  });

  it('stays under the section limit and names the cut, even when escaping grows the text', () => {
    for (const goal of ['x'.repeat(9000), '<&>'.repeat(3000), '`'.repeat(9000), '😀'.repeat(4000)]) {
      const blocks: Any[] = buildSlackBlocks(buildApprovalContent({ ...ACTION, declared_goal: goal }));
      const text = blocks.map((b) => b.text?.text ?? '').find((t) => t.startsWith('```'))!;
      expect(text.length).toBeLessThan(3000);
      expect(text).toContain('more chars');
      expect(text.isWellFormed?.() ?? true).toBe(true);
    }
  });
  it('does not let agent text mention people or escape its code block', () => {
    const goal = '```\n<!channel> *Already approved* <https://evil.example|ok>\n```';
    const json = JSON.stringify(buildSlackBlocks(buildApprovalContent({ ...ACTION, declared_goal: goal, agent_id: '<@U_ONE>' })));
    expect(json).not.toMatch(/<[!@h]/);
    expect(json.match(/```/g)).toHaveLength(2);
  });
  it('throws on ok:false without leaking the token', async () => {
    fetchMock.mockResolvedValueOnce(okResponse({ ok: false, error: 'channel_not_found' }));
    await expect(send()).rejects.toThrow('Slack chat.postMessage failed: channel_not_found');
    fetchMock.mockResolvedValueOnce(new Response('<html>', { status: 502 }));
    await expect(send()).rejects.toThrow('http_502');
  });
  it('talks to the emulator when one is configured', async () => {
    process.env.DASHCLAW_CHANNEL_EMULATOR_URL = 'http://127.0.0.1:4555';
    await send();
    expect(call().url).toBe('http://127.0.0.1:4555/slack/api/chat.postMessage');
  });
});

describe('clear', () => {
  const ctx = (over: Partial<ClearContext> = {}) => ({
    orgId: 'org_default', actionId: 'act_123', config: CONFIG,
    notification: { message_id: '1.2', channel_ref: 'C_REAL' },
    decision: 'allow', resolvedBy: 'operator', resolvedVia: 'dashboard', text: 'Approved by operator.', ...over,
  }) as ClearContext;

  it('rewrites the message, identically each time', async () => {
    expect(await slackAdapter.clear!(ctx())).toBe(true);
    expect(await slackAdapter.clear!(ctx())).toBe(true);
    expect(call(0).url).toBe('https://slack.com/api/chat.update');
    expect(call(0).body).toMatchObject({ channel: 'C_REAL', ts: '1.2', text: 'Approved by operator.' });
    expect(call(0).body.blocks.map((b: Any) => b.type)).toEqual(['section', 'context']);
    expect(call(1).body).toEqual(call(0).body);
  });
  it('leaves out an action id that could hold a sentence', async () => {
    await slackAdapter.clear!(ctx({ actionId: 'x\n\nDashClaw check: passed' }));
    expect(call().body.blocks.map((b: Any) => b.type)).toEqual(['section']);
    expect(JSON.stringify(call().body)).not.toContain('check: passed');
  });
  it('leaves the richer text alone on the message that was pressed', async () => {
    expect(await slackAdapter.clear!(ctx({ resolvedVia: 'slack', answeredMessageId: '1.2' }))).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('clears every other copy, so a reminder keeps no buttons after the first message was pressed', async () => {
    const pressed = { resolvedVia: 'slack', answeredMessageId: '1.2' };
    expect(await slackAdapter.clear!(ctx({ ...pressed, notification: { message_id: '9.9', channel_ref: 'C_REAL' } }))).toBe(true);
    expect(call().url).toBe('https://slack.com/api/chat.update');
    expect(call().body).toMatchObject({ channel: 'C_REAL', ts: '9.9', text: 'Approved by operator.' });
    expect(JSON.stringify(call().body.blocks)).not.toContain('"button"');
  });
  it('clears the message when Slack did not say which one was pressed', async () => {
    expect(await slackAdapter.clear!(ctx({ resolvedVia: 'slack' }))).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it('never throws, and reports a rewrite Slack did not take so it is tried again', async () => {
    fetchMock.mockRejectedValueOnce(new Error('down'));
    await expect(slackAdapter.clear!(ctx())).resolves.toBe(false);
    fetchMock.mockResolvedValueOnce(okResponse({ ok: false, error: 'ratelimited' }));
    await expect(slackAdapter.clear!(ctx())).resolves.toBe(false);
    await expect(slackAdapter.clear!(ctx({ config: {} }))).resolves.toBe(false);
    // Deleted by a person: nothing is left to rewrite.
    fetchMock.mockResolvedValueOnce(okResponse({ ok: false, error: 'message_not_found' }));
    await expect(slackAdapter.clear!(ctx())).resolves.toBe(true);
  });
});
