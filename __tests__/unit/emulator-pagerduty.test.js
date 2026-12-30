import http from 'node:http';
import crypto from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHub } from '../../scripts/mobile-acceptance/emulators/hub.mjs';

const PORT = 4033;

/** A stand in for DashClaw that keeps what the emulator sends it. */
function startDashclawStub() {
  const received = [];
  let respond = () => ({ status: 200, body: '' });
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', async () => {
      const entry = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
      received.push(entry);
      const out = await respond(entry);
      res.writeHead(out.status ?? 200, out.headers ?? {});
      res.end(out.body ?? '');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      received,
      url: `http://127.0.0.1:${server.address().port}`,
      respondWith(fn) { respond = fn; },
      close: () => new Promise((done) => { server.closeAllConnections(); server.close(done); }),
    }));
  });
}

/** PagerDuty's v3 scheme, written out here so the test does not lean on the emulator or on DashClaw. */
function expectedSignature(secret, rawBody) {
  return `v1=${crypto.createHmac('sha256', secret).update(rawBody).digest('hex')}`;
}

/** The trigger event app/lib/approval-channels/pagerduty.ts sends. */
function triggerEvent(routingKey, actionId, code) {
  return {
    routing_key: routingKey,
    event_action: 'trigger',
    dedup_key: `dashclaw-${actionId}`,
    client: 'DashClaw',
    client_url: 'http://localhost:3000/approvals',
    links: [{ href: 'http://localhost:3000/approve', text: 'Open DashClaw (sign in required)' }],
    payload: {
      summary: `DashClaw approval ${code}: Deletes the production database.`,
      source: 'dashclaw',
      severity: 'critical',
      component: 'deploy-bot',
      class: 'deploy',
      custom_details: {
        how_to_answer: `Add a note to this incident: "approve ${code}" or "deny ${code}". Or open DashClaw and sign in.`,
        agent: 'deploy-bot',
        action: 'deploy',
        risk: 85,
        reversible: 'irreversible',
        request: 'psql -c "drop database prod"',
        action_id: actionId,
        reply_code: code,
      },
    },
  };
}

describe('PagerDuty emulator', () => {
  let hub;
  let stub;
  let env;

  const control = async (path, body) => {
    const res = await fetch(`${hub.url}${path}`, body === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };
  const act = (input) => control('/_control/act', { channel: 'pagerduty', ...input });
  const messages = async () => (await control('/_control/state?channel=pagerduty')).json.messages;
  const timeline = async () => (await control('/_control/timeline')).json.events.filter((e) => e.channel === 'pagerduty');
  const enqueue = (event) => fetch(`${hub.url}/pagerduty/v2/enqueue`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: typeof event === 'string' ? event : JSON.stringify(event),
  });
  const open = async (actionId, code = 'K7FMQ3') => {
    const res = await enqueue(triggerEvent(env.PAGERDUTY_ROUTING_KEY, actionId, code));
    expect(res.status).toBe(202);
    return (await messages()).find((m) => m.actionId === actionId && m.state !== 'info');
  };
  const lastWebhook = () => {
    const post = stub.received.at(-1);
    return { post, event: JSON.parse(post.body).event };
  };

  beforeAll(async () => {
    stub = await startDashclawStub();
    stub.respondWith(() => ({ status: 200, headers: { 'Content-Type': 'application/json' }, body: '{"ok":true}' }));
    hub = await createHub({ port: PORT, dashclaw: stub.url, quiet: true });
    env = (await control('/_control/env')).json;
  });

  afterAll(async () => {
    await hub.close();
    await stub.close();
  });

  beforeEach(async () => {
    await control('/_control/reset', {});
    stub.received.length = 0;
  });

  it('hands DashClaw the PagerDuty settings it needs', () => {
    expect(env.PAGERDUTY_ROUTING_KEY).toMatch(/^[0-9a-f]{32}$/);
    expect(env.PAGERDUTY_WEBHOOK_SECRET.length).toBeGreaterThanOrEqual(32);
    expect(env.PAGERDUTY_APPROVER_USER_IDS.split(',')).toEqual(['PAPRV01', 'PAPRV02']);
  });

  describe('Events API v2', () => {
    it('accepts a trigger and answers 202 with the dedup key', async () => {
      const res = await enqueue(triggerEvent(env.PAGERDUTY_ROUTING_KEY, 'act_pd_ok', 'K7FMQ3'));
      expect(res.status).toBe(202);
      expect(await res.json()).toEqual({ status: 'success', message: 'Event processed', dedup_key: 'dashclaw-act_pd_ok' });
    });

    it('refuses an unknown routing key as an invalid event', async () => {
      const res = await enqueue(triggerEvent('0123456789abcdef0123456789abcdef', 'act_pd_key', 'K7FMQ3'));
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body).toMatchObject({ status: 'invalid event', message: 'Event object is invalid' });
      expect(body.errors).toEqual(['Invalid routing key']);
      expect(await messages()).toEqual([]);
    });

    it('refuses a malformed event and says what is wrong', async () => {
      const bad = triggerEvent(env.PAGERDUTY_ROUTING_KEY, 'act_pd_bad', 'K7FMQ3');
      bad.payload.severity = 'loud';
      delete bad.payload.source;
      const res = await enqueue(bad);
      expect(res.status).toBe(400);
      expect((await res.json()).errors).toEqual([
        "'payload.source' is missing or blank",
        "'payload.severity' is invalid (must be one of: critical, error, warning, info)",
      ]);
      expect((await enqueue('{not json')).status).toBe(400);
      const noKey = await enqueue({ routing_key: env.PAGERDUTY_ROUTING_KEY, event_action: 'resolve' });
      expect((await noKey.json()).errors).toEqual(["'dedup_key' is missing or blank"]);
    });

    it('dedups a second trigger onto the open incident', async () => {
      await open('act_pd_dedup');
      await open('act_pd_dedup');
      expect((await messages()).filter((m) => m.state !== 'info')).toHaveLength(1);
      expect((await timeline()).filter((e) => e.kind === 'delivered')).toHaveLength(1);
    });
  });

  it('shows the incident as a pending message with what the responder needs', async () => {
    const incident = await open('act_pd_view');
    expect(incident).toMatchObject({
      actionId: 'act_pd_view',
      state: 'pending',
      title: 'DashClaw approval K7FMQ3: Deletes the production database.',
      code: 'psql -c "drop database prod"',
      replyCode: 'K7FMQ3',
      incidentStatus: 'triggered',
      dedupKey: 'dashclaw-act_pd_view',
      buttons: [],
      links: [{ label: 'Open DashClaw (sign in required)', href: 'http://localhost:3000/approve' }],
    });
    expect(incident.lines[0]).toContain('approve K7FMQ3');
    expect(await timeline()).toContainEqual(expect.objectContaining({ kind: 'delivered', actionId: 'act_pd_view', messageId: incident.id }));
  });

  it('answers with a signed incident.annotated webhook that carries the note', async () => {
    const incident = await open('act_pd_allow');
    const { json } = await act({ actionId: 'act_pd_allow', decision: 'allow' });
    expect(json.ok).toBe(true);
    expect(json.result.status).toBe(200);

    const { post, event } = lastWebhook();
    expect(post.method).toBe('POST');
    expect(post.url).toBe('/api/approval-channels/pagerduty');
    expect(post.headers['content-type']).toMatch(/^application\/json/);
    expect(post.headers['x-pagerduty-signature']).toBe(expectedSignature(env.PAGERDUTY_WEBHOOK_SECRET, post.body));
    expect(event).toMatchObject({
      event_type: 'incident.annotated',
      resource_type: 'incident',
      client: null,
      agent: { id: 'PAPRV01', type: 'user_reference' },
      data: {
        type: 'incident_note', content: 'approve K7FMQ3', trimmed: false,
        incident: { id: incident.id, type: 'incident_reference', summary: incident.title },
      },
    });
    expect(event.id).toMatch(/^[0-9A-Z]{26}$/);
    expect(Math.abs(Date.now() - Date.parse(event.occurred_at))).toBeLessThan(10_000);

    await act({ actionId: 'act_pd_allow', decision: 'deny', as: 'approver2' });
    const second = lastWebhook().event;
    expect(second.data.content).toBe('deny K7FMQ3');
    expect(second.agent.id).toBe('PAPRV02');
    expect(second.id).not.toBe(event.id);
  });

  it('clears the incident only when DashClaw sends the resolve event', async () => {
    const incident = await open('act_pd_clear');
    await act({ actionId: 'act_pd_clear', decision: 'allow' });
    expect((await messages()).find((m) => m.id === incident.id).state).toBe('pending');

    const res = await enqueue({ routing_key: env.PAGERDUTY_ROUTING_KEY, event_action: 'resolve', dedup_key: 'dashclaw-act_pd_clear' });
    expect(res.status).toBe(202);
    const cleared = (await messages()).find((m) => m.id === incident.id);
    expect(cleared).toMatchObject({ state: 'cleared', incidentStatus: 'resolved' });
    expect(cleared.clearedAt).toBeGreaterThan(0);
    expect(await timeline()).toContainEqual(expect.objectContaining({ kind: 'cleared', actionId: 'act_pd_clear', messageId: incident.id }));

    // The key is free again: a new trigger opens a new incident.
    await open('act_pd_clear');
    expect((await messages()).filter((m) => m.actionId === 'act_pd_clear' && m.state === 'pending')).toHaveLength(1);
  });

  it('sends ack and resolve as their own webhooks and leaves the approval waiting', async () => {
    const incident = await open('act_pd_ack');
    await act({ actionId: 'act_pd_ack', text: 'ack' });
    let { post, event } = lastWebhook();
    expect(event).toMatchObject({ event_type: 'incident.acknowledged', data: { id: incident.id, type: 'incident', status: 'acknowledged' } });
    expect(event.data.content).toBeUndefined();
    expect(post.headers['x-pagerduty-signature']).toBe(expectedSignature(env.PAGERDUTY_WEBHOOK_SECRET, post.body));

    await act({ actionId: 'act_pd_ack', text: 'resolve' });
    ({ post, event } = lastWebhook());
    expect(event).toMatchObject({ event_type: 'incident.resolved', data: { id: incident.id, status: 'resolved', incident_key: 'dashclaw-act_pd_ack' } });
    expect(post.headers['x-pagerduty-signature']).toBe(expectedSignature(env.PAGERDUTY_WEBHOOK_SECRET, post.body));

    // Closed in PagerDuty by the responder, but DashClaw has not retracted anything.
    const after = (await messages()).find((m) => m.id === incident.id);
    expect(after).toMatchObject({ state: 'pending', incidentStatus: 'resolved' });
    expect((await timeline()).some((e) => e.kind === 'cleared')).toBe(false);
  });

  it('adds a typed note to the incident whose code it names', async () => {
    await open('act_pd_first', 'K7FMQ3');
    const second = await open('act_pd_second', 'W4XHT9');
    await act({ text: 'deny W4XHT9' });
    const { event } = lastWebhook();
    expect(event.data.content).toBe('deny W4XHT9');
    expect(event.data.incident.id).toBe(second.id);
  });

  it('as intruder: a correctly signed note from a user who is not an approver', async () => {
    await open('act_pd_intruder');
    await act({ actionId: 'act_pd_intruder', decision: 'allow', as: 'intruder' });
    const { post, event } = lastWebhook();
    expect(env.PAGERDUTY_APPROVER_USER_IDS.split(',')).not.toContain(event.agent.id);
    expect(event.data.content).toBe('approve K7FMQ3');
    expect(post.headers['x-pagerduty-signature']).toBe(expectedSignature(env.PAGERDUTY_WEBHOOK_SECRET, post.body));
  });

  it('tamper stale: occurred_at two hours old, correctly signed', async () => {
    await open('act_pd_stale');
    await act({ actionId: 'act_pd_stale', decision: 'allow', tamper: 'stale' });
    const { post, event } = lastWebhook();
    const age = Date.now() - Date.parse(event.occurred_at);
    expect(age).toBeGreaterThan(2 * 60 * 60 * 1000 - 10_000);
    expect(age).toBeLessThan(2 * 60 * 60 * 1000 + 10_000);
    expect(post.headers['x-pagerduty-signature']).toBe(expectedSignature(env.PAGERDUTY_WEBHOOK_SECRET, post.body));
  });

  it('tamper bad_signature: signed with a different secret', async () => {
    await open('act_pd_badsig');
    await act({ actionId: 'act_pd_badsig', decision: 'allow', tamper: 'bad_signature' });
    const { post } = lastWebhook();
    expect(post.headers['x-pagerduty-signature']).toMatch(/^v1=[0-9a-f]{64}$/);
    expect(post.headers['x-pagerduty-signature']).not.toBe(expectedSignature(env.PAGERDUTY_WEBHOOK_SECRET, post.body));
  });

  it('tamper replay: the last real webhook again, byte for byte', async () => {
    await open('act_pd_replay');
    await act({ actionId: 'act_pd_replay', decision: 'allow' });
    await act({ actionId: 'act_pd_replay', decision: 'deny', tamper: 'bad_signature' });
    const { json } = await act({ actionId: 'act_pd_replay', tamper: 'replay' });
    expect(json.ok).toBe(true);
    const [original, , replayed] = stub.received;
    expect(replayed.body).toBe(original.body);
    expect(replayed.headers['x-pagerduty-signature']).toBe(original.headers['x-pagerduty-signature']);
    expect(replayed.headers['x-webhook-id']).toBe(original.headers['x-webhook-id']);
  });

  it('keeps every webhook in the capture log', async () => {
    await open('act_pd_capture');
    await act({ actionId: 'act_pd_capture', decision: 'allow' });
    const { captures } = (await control('/_control/captures')).json;
    expect(captures).toHaveLength(1);
    expect(captures[0]).toMatchObject({ channel: 'pagerduty', method: 'POST', path: '/api/approval-channels/pagerduty', body: stub.received[0].body });
    expect(captures[0].headers['X-PagerDuty-Signature']).toBe(stub.received[0].headers['x-pagerduty-signature']);
  });

  it('says so when there is nothing to act on', async () => {
    const none = await act({ decision: 'allow' });
    expect(none.status).toBe(422);
    expect(none.json.error).toMatch(/No PagerDuty incident is open/);
    expect((await act({ actionId: 'act_pd_missing', decision: 'allow' })).json.error).toMatch(/No PagerDuty incident for act_pd_missing/);
    await open('act_pd_nothing');
    expect((await act({ actionId: 'act_pd_nothing', tamper: 'replay' })).json.error).toMatch(/Nothing to replay/);
    expect((await act({ actionId: 'act_pd_nothing' })).json.error).toMatch(/Give a decision/);
    expect(stub.received).toEqual([]);
  });
});
