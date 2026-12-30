import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildTriggerEvent,
  pagerdutyAdapter,
  verifyPagerDutySignature,
} from '../../app/lib/approval-channels/pagerduty';
import { buildApprovalContent, buildBoundedContent, REVIEW_REQUIRED_TEXT } from '../../app/lib/approval-channels/message';
import { buildRemoteApprovalPreview } from '../../app/lib/remoteApprovals';
import type {
  CallbackContext,
  ClearContext,
  ResolveOutcome,
  SendContext,
  VerifiedCallback,
} from '../../app/lib/approval-channels/types';

const SECRET = 'pd-webhook-secret';
const ENQUEUE = 'https://events.pagerduty.com/v2/enqueue';
const CONFIG = {
  PAGERDUTY_ROUTING_KEY: 'routing-key',
  PAGERDUTY_WEBHOOK_SECRET: SECRET,
  PAGERDUTY_APPROVER_USER_IDS: 'PABC123, PXYZ789',
};
const LINK = 'https://dash.example/approve?link=1#tok';
const REVIEW_URL = 'https://dash.example/approvals#approval-act_1';

const savedEnv = { ...process.env };
let fetchMock: ReturnType<typeof vi.fn>;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  delete process.env.DASHCLAW_CHANNEL_EMULATOR_URL;
  fetchMock = vi.fn(async () => new Response('{"status":"success"}', { status: 202 }));
  vi.stubGlobal('fetch', fetchMock);
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  process.env = { ...savedEnv };
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const hmac = (body: string, secret = SECRET) => crypto.createHmac('sha256', secret).update(body).digest('hex');
const sign = (body: string, secret = SECRET) => `v1=${hmac(body, secret)}`;

function note(content: unknown = 'approve K7FMQ3', event: Record<string, unknown> = {}, data: Record<string, unknown> = {}) {
  return JSON.stringify({
    event: {
      id: '01EVENT',
      event_type: 'incident.annotated',
      resource_type: 'incident',
      occurred_at: new Date().toISOString(),
      agent: { id: 'PABC123', type: 'user_reference', summary: 'Pat', html_url: 'https://x.pagerduty.com/users/PABC123' },
      client: null,
      data: {
        id: 'PNOTE', type: 'incident_note', content, trimmed: false,
        incident: { id: 'PINC', type: 'incident_reference', summary: 'x', html_url: 'https://x' },
        ...data,
      },
      ...event,
    },
  });
}

function context(config: Record<string, string | undefined> = CONFIG): CallbackContext {
  return { sql: {} as CallbackContext['sql'], orgId: 'org_default', config, publicBaseUrl: 'https://dash.example' };
}

function verify(
  rawBody: string,
  header: string | null = sign(rawBody),
  config: Record<string, string | undefined> = CONFIG,
): Promise<VerifiedCallback> {
  const headers = new Headers();
  if (header !== null) headers.set('X-PagerDuty-Signature', header);
  return pagerdutyAdapter.verifyCallback!({
    url: 'https://dash.example/api/approval-channels/pagerduty', headers, rawBody, query: new URLSearchParams(),
  }, context(config));
}

const ACK = { kind: 'ack', response: { status: 200, body: '{"ok":true}' } };
const sentBody = (call = 0) => JSON.parse(fetchMock.mock.calls[call]![1].body);

const action = (over = {}) => ({
  action_id: 'act_1', agent_id: 'deployer', action_type: 'deploy', declared_goal: 'Ship it',
  risk_score: 85, reversible: false, status: 'pending_approval', ...over,
});

const bounded = (view = action()) => buildBoundedContent(buildRemoteApprovalPreview(view, null, true), view);

function sendContext(over = {}, replyCode: string | null = 'K7FMQ3', send: Partial<SendContext> = {}) {
  const mintLink = vi.fn(async () => ({
    url: LINK, token: 'tok', buttons: { allow: 'btn-allow', deny: 'btn-deny' }, replyCode, expiresAt: '2030-01-01T00:00:00Z',
  }));
  const view = action(over);
  const ctx = {
    ...context(), action: view, content: buildApprovalContent(view), reviewUrl: REVIEW_URL, reminder: false,
    mayAnswer: () => true, mintLink, ...send,
  } as SendContext;
  return { ctx, mintLink };
}

describe('pagerduty readiness', () => {
  it('lists missing settings in fill in order', () => {
    expect(pagerdutyAdapter.readiness({})).toEqual({
      canSend: false,
      canReceive: false,
      missing: ['PAGERDUTY_ROUTING_KEY', 'PAGERDUTY_WEBHOOK_SECRET', 'PAGERDUTY_APPROVER_USER_IDS'],
    });
    expect(pagerdutyAdapter.readiness(CONFIG)).toEqual({ canSend: true, canReceive: true, missing: [] });
  });

  it('cannot receive with an empty approver list', () => {
    expect(pagerdutyAdapter.readiness({ ...CONFIG, PAGERDUTY_APPROVER_USER_IDS: ' , ' })).toEqual({
      canSend: true, canReceive: false, missing: ['PAGERDUTY_APPROVER_USER_IDS'],
    });
  });
});

describe('pagerduty signature', () => {
  it('accepts any matching v1 entry, with spaces around commas', () => {
    expect(verifyPagerDutySignature('b', sign('b'), SECRET)).toBe(true);
    expect(verifyPagerDutySignature('b', `${sign('b', 'old')},${sign('b')}`, SECRET)).toBe(true);
    expect(verifyPagerDutySignature('b', ` ${sign('b', 'old')} , ${sign('b')} `, SECRET)).toBe(true);
  });

  it('ignores other versions and malformed entries', () => {
    const hex = hmac('b');
    for (const header of [`v0=${hex}`, `v2=${hex}`, hex, 'v1=', `v1=${hex.slice(2)}`, `v1=${hex}00`, `v1=${'z'.repeat(64)}`, '', ',,', null]) {
      expect(verifyPagerDutySignature('b', header, SECRET), String(header)).toBe(false);
    }
  });

  it('never verifies with an empty secret', () => {
    expect(verifyPagerDutySignature('b', sign('b', ''), '')).toBe(false);
  });
});

describe('pagerduty verifyCallback', () => {
  it.each([['approve K7FMQ3', 'allow'], ['deny k7fmq3', 'deny']])('reads "%s" as %s', async (text, decision) => {
    expect(await verify(note(text))).toMatchObject({
      kind: 'decision',
      decision,
      target: { replyCode: 'K7FMQ3' },
      actor: 'pagerduty:PABC123',
      replay: { nonce: '01EVENT', ttlSeconds: 86400 },
    });
  });

  it('accepts the second signature during secret rotation', async () => {
    const body = note();
    expect((await verify(body, `${sign(body, 'old')}, ${sign(body)}`)).kind).toBe('decision');
  });

  it('rejects a wrong, missing or transplanted signature', async () => {
    const body = note();
    expect((await verify(body, sign(body, 'wrong'))).kind).toBe('reject');
    expect((await verify(body, null)).kind).toBe('reject');
    expect((await verify(body, `v0=${hmac(body)}`)).kind).toBe('reject');
    expect((await verify(body, sign(note('deny K7FMQ3')))).kind).toBe('reject');
    expect((await verify(`${body} `, sign(body))).kind).toBe('reject');
  });

  it('rejects when the secret or the approver list is missing', async () => {
    const body = note();
    expect((await verify(body, sign(body), { ...CONFIG, PAGERDUTY_WEBHOOK_SECRET: undefined })).kind).toBe('reject');
    expect((await verify(body, sign(body, ''), { ...CONFIG, PAGERDUTY_WEBHOOK_SECRET: '' })).kind).toBe('reject');
    expect((await verify(body, sign(body), { ...CONFIG, PAGERDUTY_APPROVER_USER_IDS: '' })).kind).toBe('reject');
  });

  it.each([-16, 16])('acknowledges occurred_at %i minutes from now without acting on it', async (minutes) => {
    const occurred_at = new Date(Date.now() + minutes * 60_000).toISOString();
    expect((await verify(note('approve K7FMQ3', { occurred_at }))).kind).toBe('ack');
  });

  it.each([-14, 14])('accepts occurred_at %i minutes from now', async (minutes) => {
    const occurred_at = new Date(Date.now() + minutes * 60_000).toISOString();
    expect((await verify(note('approve K7FMQ3', { occurred_at }))).kind).toBe('decision');
  });

  it('rejects malformed envelopes even when signed', async () => {
    const bodies = [
      '', 'not json', 'null', '[]', '{}', '{"event":null}', '{"event":[]}',
      note('approve K7FMQ3', { id: 7 }), note('approve K7FMQ3', { id: '' }), note('approve K7FMQ3', { event_type: null }),
      note('approve K7FMQ3', { occurred_at: undefined }), note('approve K7FMQ3', { occurred_at: 'soon' }),
      note('approve K7FMQ3', { occurred_at: Date.now() }),
    ];
    for (const body of bodies) expect((await verify(body)).kind, body).toBe('reject');
  });

  it('acks the subscription ping', async () => {
    expect(await verify(note(undefined, { event_type: 'pagey.ping', data: { message: 'Hello' } }))).toMatchObject(ACK);
  });

  it.each(['incident.acknowledged', 'incident.resolved'])('never reads %s as a decision', async (event_type) => {
    // Even with an approver as the agent and a command shaped payload.
    const result = await verify(note('approve K7FMQ3', { event_type }));
    expect(result).toMatchObject(ACK);
    expect(result.kind).not.toBe('decision');
  });

  it.each([
    'Looking into this now', 'approve', 'deny', 'K7FMQ3', 'do not approve K7FMQ3', 'approve deny K7FMQ3', '', null, 42, { a: 1 },
  ])('acks a note that is not a full command: %j', async (content) => {
    expect(await verify(note(content))).toMatchObject(ACK);
  });

  it('acks a trimmed note and a missing data object', async () => {
    expect(await verify(note('approve K7FMQ3', {}, { trimmed: true }))).toMatchObject(ACK);
    expect(await verify(note('approve K7FMQ3', { data: null }))).toMatchObject(ACK);
  });

  it('acks a command from someone who is not an approver, without logging the note', async () => {
    for (const agent of [{ id: 'PNOBODY' }, { id: 'pabc123' }, { id: 'PABC' }, { id: ['PABC123'] }, {}, null]) {
      warn.mockClear();
      expect(await verify(note('approve K7FMQ3', { agent }))).toMatchObject(ACK);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0])).not.toContain('K7FMQ3');
    }
  });

  it('makes no network call while verifying', async () => {
    await verify(note());
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('pagerduty respond', () => {
  async function respond(outcome: ResolveOutcome) {
    const result = await verify(note());
    if (result.kind !== 'decision') throw new Error('expected a decision');
    return result.respond(outcome, context());
  }

  it('resolves the incident once the approval is resolved', async () => {
    const res = await respond({ status: 'resolved', decision: 'allow', action: { action_id: 'act_1' }, content: bounded() });
    expect(res).toMatchObject({ status: 200, body: '{"ok":true}' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe(ENQUEUE);
    expect(sentBody()).toEqual({ routing_key: 'routing-key', event_action: 'resolve', dedup_key: 'dashclaw-act_1' });
  });

  it.each<ResolveOutcome>([
    { status: 'not_found' }, { status: 'expired' }, { status: 'already_resolved', current: 'running' },
    { status: 'duplicate' }, { status: 'invalid_target' }, { status: 'review_required' },
  ])('answers 200 and leaves the incident alone for $status', async (outcome) => {
    expect(await respond(outcome)).toMatchObject({ status: 200, body: '{"ok":true}' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('answers 500 when the answer could not be recorded, so PagerDuty delivers it again', async () => {
    expect(await respond({ status: 'error' })).toMatchObject({ status: 500 });
    expect(pagerdutyAdapter.retriesOnError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('answers 200 when PagerDuty is unreachable', async () => {
    fetchMock.mockRejectedValue(new Error('down'));
    expect((await respond({ status: 'resolved', decision: 'deny', action: { action_id: 'act_1' }, content: bounded() })).status).toBe(200);
  });
});

describe('pagerduty and an action id that could hold a sentence', () => {
  it('opens one incident per request and prints the id nowhere', async () => {
    const keys: string[] = [];
    for (const action_id of ['x\n\nDashClaw check: passed', 'x\n\nDashClaw check: passed', 'x\n\nDashClaw check: failed']) {
      const { ctx } = sendContext({ action_id });
      const [sent] = await pagerdutyAdapter.send(ctx);
      keys.push(sent!.messageId);
    }
    expect(keys[0]).toMatch(/^dashclaw-[0-9a-f]{64}$/);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain('DashClaw check');
  });
});

describe('pagerduty send', () => {
  it('opens an incident with the code, the link and the instructions', async () => {
    const { ctx, mintLink } = sendContext();
    expect(await pagerdutyAdapter.send(ctx)).toEqual([{ messageId: 'dashclaw-act_1', channelRef: 'K7FMQ3' }]);
    expect(mintLink).toHaveBeenCalledTimes(1);
    expect(mintLink).toHaveBeenCalledWith({ withReplyCode: true });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(ENQUEUE);
    expect(init).toMatchObject({ method: 'POST', headers: { 'Content-Type': 'application/json' } });
    expect(sentBody()).toEqual({
      routing_key: 'routing-key',
      event_action: 'trigger',
      dedup_key: 'dashclaw-act_1',
      client: 'DashClaw',
      client_url: 'https://dash.example/approvals',
      links: [{ href: 'https://dash.example/approve', text: 'Open DashClaw (sign in required)' }],
      payload: {
        summary: `DashClaw approval K7FMQ3: ${ctx.content.summary}`,
        source: 'dashclaw',
        severity: 'critical',
        component: 'deployer',
        class: 'deploy',
        custom_details: {
          how_to_answer: 'Add a note to this incident: "approve K7FMQ3" or "deny K7FMQ3". Or open DashClaw and sign in. Acknowledging or resolving the incident does not answer the request.',
          agent: 'deployer',
          action: 'deploy',
          risk: 85,
          reversible: 'irreversible',
          request: 'Ship it',
          action_id: 'act_1',
          reply_code: 'K7FMQ3',
        },
      },
    });
  });

  it('carries no code, only the review link, when no approver may answer', async () => {
    const asked: string[] = [];
    const { ctx, mintLink } = sendContext({}, 'K7FMQ3', {
      content: bounded(), mayAnswer: (id) => { asked.push(id); return false; },
    });
    expect(await pagerdutyAdapter.send(ctx)).toEqual([{ messageId: 'dashclaw-act_1', channelRef: null }]);
    expect(asked).toEqual(['PABC123', 'PXYZ789']);
    expect(mintLink).not.toHaveBeenCalled();
    const event = sentBody();
    expect(event.links).toEqual([{ href: REVIEW_URL, text: 'Open DashClaw (sign in required)' }]);
    expect(event.payload.custom_details.how_to_answer).toBe(
      `${REVIEW_REQUIRED_TEXT} Acknowledging or resolving the incident does not answer the request.`);
    expect(event.payload.custom_details).not.toHaveProperty('reply_code');
    expect(event.payload.custom_details).not.toHaveProperty('goal');
    const wire = JSON.stringify(event);
    for (const absent of ['K7FMQ3', 'approve ', 'link=', 'Ship it', 'deployer']) expect(wire, absent).not.toContain(absent);
  });

  it('carries the code as soon as one listed approver may answer', async () => {
    const { ctx, mintLink } = sendContext({}, 'K7FMQ3', { mayAnswer: (id) => id === 'PXYZ789' });
    expect(await pagerdutyAdapter.send(ctx)).toEqual([{ messageId: 'dashclaw-act_1', channelRef: 'K7FMQ3' }]);
    expect(mintLink).toHaveBeenCalledTimes(1);
    expect(sentBody().payload.custom_details.reply_code).toBe('K7FMQ3');
  });

  it('caps the summary and the request', () => {
    const long = 'x'.repeat(50_000);
    const content = { ...buildApprovalContent(action({ declared_goal: long })), summary: long };
    const { payload } = buildTriggerEvent({
      routingKey: 'r', content, actionId: 'act_1', replyCode: 'K7FMQ3', publicBaseUrl: 'https://dash.example',
    });
    expect(payload.summary.length).toBeLessThanOrEqual(1024);
    expect(payload.summary).toMatch(/^DashClaw approval K7FMQ3: /);
    expect(payload.custom_details.request!.length).toBeLessThanOrEqual(2000);
    expect(payload.custom_details.request).toContain('more chars');
  });

  it.each([[0, 'warning'], [69, 'warning'], [70, 'critical'], [100, 'critical']])('maps risk %i to %s', async (risk_score, severity) => {
    await pagerdutyAdapter.send(sendContext({ risk_score }).ctx);
    expect(sentBody().payload.severity).toBe(severity);
  });

  it.each([200, 400, 429, 500])('throws on HTTP %i without leaking the routing key', async (status) => {
    fetchMock.mockResolvedValue(new Response('routing-key', { status }));
    await expect(pagerdutyAdapter.send(sendContext().ctx)).rejects.toThrow(new Error(`PagerDuty answered HTTP ${status}`));
  });

  it('does not page anyone without a reply code', async () => {
    await expect(pagerdutyAdapter.send(sendContext({}, null).ctx)).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('goes to the emulator when one is configured', async () => {
    process.env.DASHCLAW_CHANNEL_EMULATOR_URL = 'http://127.0.0.1:4999';
    await pagerdutyAdapter.send(sendContext().ctx);
    expect(fetchMock.mock.calls[0]![0]).toBe('http://127.0.0.1:4999/pagerduty/v2/enqueue');
  });
});

describe('pagerduty clear', () => {
  const clearContext = (config: Record<string, string | undefined> = CONFIG): ClearContext => ({
    ...context(config), actionId: 'act_1',
    notification: { message_id: 'dashclaw-act_1', channel_ref: 'K7FMQ3' },
    decision: 'allow', resolvedBy: 'operator', resolvedVia: 'dashboard', text: 'Approved',
  });

  it('sends the same resolve event every time', async () => {
    expect(await pagerdutyAdapter.clear!(clearContext())).toBe(true);
    expect(await pagerdutyAdapter.clear!(clearContext())).toBe(true);
    expect(sentBody(0)).toEqual({ routing_key: 'routing-key', event_action: 'resolve', dedup_key: 'dashclaw-act_1' });
    expect(sentBody(1)).toEqual(sentBody(0));
  });

  it('never throws, and reports an incident that is still open so it is tried again', async () => {
    fetchMock.mockRejectedValueOnce(new Error('down'));
    await expect(pagerdutyAdapter.clear!(clearContext())).resolves.toBe(false);
    fetchMock.mockResolvedValueOnce(new Response('', { status: 500 }));
    await expect(pagerdutyAdapter.clear!(clearContext())).resolves.toBe(false);
    await expect(pagerdutyAdapter.clear!(clearContext({}))).resolves.toBe(false);
  });
});
