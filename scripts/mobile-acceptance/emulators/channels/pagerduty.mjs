/**
 * PagerDuty emulator: the Events API v2 that opens and closes incidents, and
 * the v3 webhooks PagerDuty posts when a responder touches one.
 *
 * DashClaw side: app/lib/approval-channels/pagerduty.ts.
 *   Out   POST /pagerduty/v2/enqueue   trigger (opens or dedups an incident) and resolve
 *   Back  POST /api/approval-channels/pagerduty   v3 webhook, signed with
 *         X-PagerDuty-Signature: v1=hex(HMAC-SHA256(webhook secret, raw body))
 *
 * The person answers by adding a note to the incident ("approve K7FMQ3").
 * Acknowledge and Resolve are also things a responder taps, so the composer
 * accepts "ack" and "resolve" and sends the matching webhook. Those must never
 * answer an approval, and the harness uses them to prove it.
 *
 * What "cleared" means here. A message is cleared only when DashClaw sends a
 * resolve event for the incident's dedup key. A responder resolving the
 * incident by hand closes it in PagerDuty (incidentStatus says so) but the
 * approval behind it is still waiting, so the message stays pending.
 *
 * act() input beyond the shared contract:
 *   text    'ack' or 'resolve' send incident.acknowledged or incident.resolved.
 *           Any other text is added to the incident as a note.
 *   as      'approver1' (default), 'approver2', 'intruder', or a PagerDuty user id
 *   tamper  'bad_signature', 'stale' (occurred_at two hours old, correctly
 *           signed), 'replay'
 */
import crypto from 'node:crypto';

const ID = 'pagerduty';
const CALLBACK_PATH = '/api/approval-channels/pagerduty';
const ACTION_ID_RE = /\bact_[A-Za-z0-9_-]{1,80}/;
const SEVERITIES = ['critical', 'error', 'warning', 'info'];
const EVENT_ACTIONS = ['trigger', 'acknowledge', 'resolve'];
const SUMMARY_LIMIT = 1024;
const DEDUP_KEY_LIMIT = 255;
/** Events API v2 refuses a larger event. */
const MAX_EVENT_BYTES = 512 * 1024;
const STALE_MS = 2 * 60 * 60 * 1000;

const ACCOUNT = 'https://emulator.pagerduty.com';
const API = 'https://api.pagerduty.com';
const SERVICE = { id: 'PDCLAW1', summary: 'DashClaw approvals' };
const ESCALATION_POLICY = { id: 'PESCAL1', summary: 'On call approvers' };
const SUBSCRIPTION_ID = 'PWHSUB1';

const USERS = [
  { key: 'approver1', id: 'PAPRV01', summary: 'Alex Approver', approver: true },
  { key: 'approver2', id: 'PAPRV02', summary: 'Blake Approver', approver: true },
  { key: 'intruder', id: 'PINTR99', summary: 'Casey Outsider', approver: false },
];

function routingKey(hub) {
  return hub.secret('pagerduty.routing_key', 16);
}

function webhookSecret(hub) {
  return hub.secret('pagerduty.webhook_secret', 32);
}

function st(hub) {
  const state = hub.state(ID);
  state.incidents ??= [];
  // Every webhook this emulator posted to DashClaw, newest last.
  state.sent ??= [];
  state.counter ??= 0;
  return state;
}

const ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

function randomId(prefix, length) {
  let out = prefix;
  while (out.length < length) out += ID_ALPHABET[crypto.randomInt(ID_ALPHABET.length)];
  return out;
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function wordsOf(text) {
  return new Set(String(text).toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean));
}

// ── Events API v2 ───────────────────────────────────────────────────────────

function invalidEvent(res, errors) {
  return res.json(400, { status: 'invalid event', message: 'Event object is invalid', errors });
}

function blank(value) {
  return typeof value !== 'string' || value.trim() === '';
}

function validateEvent(hub, event) {
  if (!isRecord(event)) return ['Event object is not a JSON object'];
  const errors = [];
  if (blank(event.routing_key)) errors.push("'routing_key' is missing or blank");
  else if (event.routing_key.length !== 32) errors.push("Length of 'routing_key' is incorrect (should be 32 characters)");
  if (blank(event.event_action)) errors.push("'event_action' is missing or blank");
  else if (!EVENT_ACTIONS.includes(event.event_action)) {
    errors.push("'event_action' is invalid (must be one of: trigger, acknowledge, resolve)");
  }
  if (event.dedup_key !== undefined && event.dedup_key !== null) {
    if (typeof event.dedup_key !== 'string') errors.push("'dedup_key' must be a string");
    else if (event.dedup_key.length > DEDUP_KEY_LIMIT) errors.push(`'dedup_key' is too long (maximum is ${DEDUP_KEY_LIMIT} characters)`);
  }
  if (event.event_action === 'trigger') {
    const payload = event.payload;
    if (!isRecord(payload)) {
      errors.push("'payload' is missing or blank");
    } else {
      if (blank(payload.summary)) errors.push("'payload.summary' is missing or blank");
      else if (payload.summary.length > SUMMARY_LIMIT) errors.push(`'payload.summary' is too long (maximum is ${SUMMARY_LIMIT} characters)`);
      if (blank(payload.source)) errors.push("'payload.source' is missing or blank");
      if (!SEVERITIES.includes(payload.severity)) {
        errors.push("'payload.severity' is invalid (must be one of: critical, error, warning, info)");
      }
      if (payload.custom_details !== undefined && payload.custom_details !== null && !isRecord(payload.custom_details)) {
        errors.push("'payload.custom_details' must be an object");
      }
    }
    if (event.links !== undefined && event.links !== null) {
      const ok = Array.isArray(event.links) && event.links.every((l) => isRecord(l) && !blank(l.href));
      if (!ok) errors.push("'links' must be an array of objects with an 'href'");
    }
  } else if (EVENT_ACTIONS.includes(event.event_action) && blank(event.dedup_key)) {
    errors.push("'dedup_key' is missing or blank");
  }
  if (errors.length === 0 && event.routing_key !== routingKey(hub)) errors.push('Invalid routing key');
  return errors;
}

function handleEnqueue(hub, req, res) {
  if (Buffer.byteLength(req.rawBody, 'utf8') > MAX_EVENT_BYTES) {
    return res.json(413, { status: 'invalid event', message: 'Event object is too large', errors: ['Maximum event size is 512 KB'] });
  }
  let event;
  try {
    event = JSON.parse(req.rawBody);
  } catch {
    return invalidEvent(res, ['JSON parse error']);
  }
  const errors = validateEvent(hub, event);
  if (errors.length > 0) return invalidEvent(res, errors);

  const state = st(hub);
  const dedupKey = event.dedup_key || crypto.randomBytes(16).toString('hex');
  const open = [...state.incidents].reverse().find((i) => i.dedupKey === dedupKey && i.status !== 'resolved');

  if (event.event_action === 'trigger') {
    if (open) {
      // Same key while the incident is open: PagerDuty adds an alert to it and pages nobody again.
      open.alerts += 1;
      hub.record(ID, 'info', { actionId: open.actionId, messageId: open.id, note: 'trigger deduplicated onto the open incident' });
    } else {
      openIncident(hub, state, event, dedupKey);
    }
  } else if (event.event_action === 'acknowledge') {
    if (open && open.status === 'triggered') open.status = 'acknowledged';
  } else {
    // Resolve. An incident a responder already closed by hand is still the one DashClaw is retracting.
    const incident = open ?? [...state.incidents].reverse().find((i) => i.dedupKey === dedupKey && !i.clearedAt);
    if (incident) {
      incident.status = 'resolved';
      incident.clearedAt = Date.now();
      incident.resolvedText = 'Resolved by DashClaw through the Events API. Nothing left to answer.';
      hub.record(ID, 'cleared', { actionId: incident.actionId, messageId: incident.id });
    }
  }
  return res.json(202, { status: 'success', message: 'Event processed', dedup_key: dedupKey });
}

function openIncident(hub, state, event, dedupKey) {
  const details = isRecord(event.payload.custom_details) ? event.payload.custom_details : {};
  const fromDetails = typeof details.action_id === 'string' ? ACTION_ID_RE.exec(details.action_id)?.[0] : null;
  const actionId = fromDetails ?? ACTION_ID_RE.exec(dedupKey)?.[0] ?? ACTION_ID_RE.exec(JSON.stringify(event))?.[0] ?? null;
  // The code a responder reads on the incident: the detail field, or failing that the quoted instruction.
  const instructions = `${details.how_to_answer ?? ''} ${event.payload.summary}`;
  const replyCode = (typeof details.reply_code === 'string' && details.reply_code.trim())
    || /\bapprove\s+([A-Z0-9]+)\b/.exec(instructions)?.[1]
    || null;
  state.counter += 1;
  const incident = {
    id: randomId('Q', 14),
    number: state.counter,
    dedupKey,
    status: 'triggered',
    title: event.payload.summary,
    event,
    actionId,
    replyCode,
    alerts: 1,
    notes: [],
    createdAt: Date.now(),
    clearedAt: null,
    resolvedText: null,
    closedByResponder: false,
  };
  state.incidents.push(incident);
  hub.record(ID, 'delivered', { actionId, messageId: incident.id });
  return incident;
}

// ── v3 webhooks ─────────────────────────────────────────────────────────────

function userRef(user) {
  return {
    html_url: `${ACCOUNT}/users/${user.id}`,
    id: user.id,
    self: `${API}/users/${user.id}`,
    summary: user.summary,
    type: 'user_reference',
  };
}

function incidentRef(incident) {
  return {
    html_url: `${ACCOUNT}/incidents/${incident.id}`,
    id: incident.id,
    self: `${API}/incidents/${incident.id}`,
    summary: incident.title,
    type: 'incident_reference',
  };
}

/** The incident as a v3 webhook carries it for incident.acknowledged and incident.resolved. */
function incidentData(incident, status) {
  return {
    id: incident.id,
    type: 'incident',
    self: `${API}/incidents/${incident.id}`,
    html_url: `${ACCOUNT}/incidents/${incident.id}`,
    number: incident.number,
    status,
    incident_key: incident.dedupKey,
    created_at: new Date(incident.createdAt).toISOString(),
    title: incident.title,
    service: {
      html_url: `${ACCOUNT}/services/${SERVICE.id}`, id: SERVICE.id, self: `${API}/services/${SERVICE.id}`,
      summary: SERVICE.summary, type: 'service_reference',
    },
    assignees: status === 'resolved' ? [] : USERS.filter((u) => u.approver).map(userRef),
    escalation_policy: {
      html_url: `${ACCOUNT}/escalation_policies/${ESCALATION_POLICY.id}`, id: ESCALATION_POLICY.id,
      self: `${API}/escalation_policies/${ESCALATION_POLICY.id}`, summary: ESCALATION_POLICY.summary,
      type: 'escalation_policy_reference',
    },
    teams: [],
    priority: null,
    urgency: incident.event.payload.severity === 'critical' ? 'high' : 'low',
    conference_bridge: null,
    resolve_reason: null,
  };
}

function envelope(eventType, user, data, occurredAt) {
  return {
    event: {
      id: randomId('01', 26),
      event_type: eventType,
      resource_type: 'incident',
      occurred_at: new Date(occurredAt).toISOString(),
      agent: userRef(user),
      client: null,
      data,
    },
  };
}

function sign(secret, rawBody) {
  return `v1=${crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex')}`;
}

function userFor(input) {
  const as = String(input.as ?? '').trim();
  if (!as || as === 'approver') return USERS[0];
  const named = USERS.find((u) => u.key === as || u.id === as);
  if (named) return named;
  if (/^[A-Z0-9]{5,14}$/.test(as)) return { key: 'custom', id: as, summary: `User ${as}`, approver: false };
  throw new Error(`Unknown responder "${as}". Use approver1, approver2, intruder or a PagerDuty user id.`);
}

function findIncident(state, input, typed) {
  const incidents = state.incidents;
  if (input.messageId) {
    const byId = incidents.find((i) => i.id === input.messageId);
    if (byId) return byId;
  }
  if (input.actionId) {
    const forAction = incidents.filter((i) => i.actionId === input.actionId);
    return [...forAction].sort((a, b) => Number(!b.clearedAt) - Number(!a.clearedAt) || b.createdAt - a.createdAt)[0] ?? null;
  }
  if (input.messageId) return null;
  // The composer names no incident. A typed code picks its incident, otherwise the newest one still waiting.
  const waiting = incidents.filter((i) => !i.clearedAt);
  if (typed) {
    const words = wordsOf(typed);
    const named = waiting.filter((i) => i.replyCode && words.has(i.replyCode.toUpperCase()));
    if (named.length === 1) return named[0];
  }
  return waiting[waiting.length - 1] ?? null;
}

async function post(hub, { headers, body, incident, kind, user, text, note, tamper }) {
  const state = st(hub);
  const result = await hub.callDashclaw(ID, CALLBACK_PATH, { method: 'POST', headers, body });
  state.sent.push({
    at: Date.now(), headers, body, kind, text: text ?? null, userId: user.id,
    messageId: incident.id, actionId: incident.actionId, captureId: result.captureId,
    genuine: !tamper && Boolean(user.approver),
  });
  incident.notes.push({
    id: `${incident.id}-${state.sent.length}`, at: Date.now(), kind, text: text ?? null,
    user, tamper: tamper ?? null, status: result.status,
  });
  return { status: result.status, body: result.body, captureId: result.captureId, ...(note ? { note } : {}) };
}

async function act(hub, input = {}) {
  const state = st(hub);
  const tamper = input.tamper ? String(input.tamper) : null;
  const typed = typeof input.text === 'string' && input.text.trim() ? input.text.trim() : null;
  const incident = findIncident(state, input, typed);
  if (!incident) {
    throw new Error(input.actionId || input.messageId
      ? `No PagerDuty incident for ${input.actionId || input.messageId}.`
      : 'No PagerDuty incident is open.');
  }

  if (tamper === 'replay') {
    // A webhook a real approver caused is preferred over a tampered one: that is the one worth reusing.
    const forIncident = [...state.sent].reverse().filter((s) => s.messageId === incident.id);
    const previous = forIncident.find((s) => s.genuine) ?? forIncident[0];
    if (!previous) throw new Error('Nothing to replay: no webhook has been sent for that incident yet.');
    const user = USERS.find((u) => u.id === previous.userId) ?? { id: previous.userId, summary: previous.userId };
    return post(hub, {
      headers: previous.headers, body: previous.body, incident, kind: previous.kind, user, text: previous.text, tamper,
      note: `Resent capture ${previous.captureId} byte for byte.`,
    });
  }
  if (tamper && tamper !== 'bad_signature' && tamper !== 'stale') {
    throw new Error(`Unknown tamper mode "${tamper}". Use bad_signature, stale or replay.`);
  }

  const user = userFor(input);
  const occurredAt = Date.now() - (tamper === 'stale' ? STALE_MS : 0);
  const command = typed ? typed.toLowerCase() : null;
  let kind;
  let text = null;
  let payload;

  if (command === 'ack' || command === 'acknowledge') {
    // The responder's tap changes the incident in PagerDuty. It says nothing about the approval.
    kind = 'incident.acknowledged';
    if (incident.status === 'triggered') incident.status = 'acknowledged';
    payload = envelope(kind, user, incidentData(incident, 'acknowledged'), occurredAt);
  } else if (command === 'resolve') {
    kind = 'incident.resolved';
    incident.status = 'resolved';
    incident.closedByResponder = true;
    payload = envelope(kind, user, incidentData(incident, 'resolved'), occurredAt);
  } else {
    kind = 'incident.annotated';
    text = typed;
    if (!text) {
      if (input.decision !== 'allow' && input.decision !== 'deny') throw new Error('Give a decision (allow or deny) or a note to add.');
      if (!incident.replyCode) throw new Error('The incident shows no reply code, so there is nothing a responder could type.');
      text = `${input.decision === 'allow' ? 'approve' : 'deny'} ${incident.replyCode}`;
    }
    payload = envelope(kind, user, {
      incident: incidentRef(incident),
      id: randomId('P', 7),
      content: text,
      trimmed: false,
      type: 'incident_note',
    }, occurredAt);
  }

  const body = JSON.stringify(payload);
  const secret = tamper === 'bad_signature' ? hub.secret('pagerduty.someone_elses_webhook_secret', 32) : webhookSecret(hub);
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': 'PagerDuty-Webhook/V3.0',
    'X-PagerDuty-Signature': sign(secret, body),
    'X-Webhook-Id': crypto.randomUUID(),
    'X-Webhook-Subscription': SUBSCRIPTION_ID,
  };
  return post(hub, { headers, body, incident, kind, user, text, tamper });
}

// ── View ────────────────────────────────────────────────────────────────────

function incidentView(incident) {
  const details = isRecord(incident.event.payload.custom_details) ? incident.event.payload.custom_details : {};
  const lines = [];
  if (typeof details.how_to_answer === 'string') lines.push(details.how_to_answer);
  for (const [key, value] of Object.entries(details)) {
    if (key === 'how_to_answer' || key === 'request' || isRecord(value) || Array.isArray(value)) continue;
    lines.push(`${key}: ${value}`);
  }
  const links = (Array.isArray(incident.event.links) ? incident.event.links : [])
    .filter((l) => isRecord(l) && typeof l.href === 'string')
    .map((l) => ({ label: typeof l.text === 'string' && l.text ? l.text : 'Open link', href: l.href }));
  const status = incident.closedByResponder && !incident.clearedAt
    ? 'resolved by a responder, which does not answer the approval'
    : incident.status;
  return {
    id: incident.id,
    actionId: incident.actionId,
    state: incident.clearedAt ? 'cleared' : 'pending',
    from: `${SERVICE.summary}, incident #${incident.number}`,
    title: incident.title,
    lines,
    code: typeof details.request === 'string' ? details.request : null,
    footer: `${status}. ${incident.event.payload.severity}. dedup key ${incident.dedupKey}`,
    buttons: [],
    links,
    resolvedText: incident.resolvedText,
    receivedAt: incident.createdAt,
    clearedAt: incident.clearedAt,
    incidentStatus: incident.status,
    replyCode: incident.replyCode,
    dedupKey: incident.dedupKey,
  };
}

function noteView(incident, note) {
  const what = note.kind === 'incident.annotated' ? `Note: ${note.text}`
    : note.kind === 'incident.acknowledged' ? 'Acknowledged the incident' : 'Resolved the incident';
  return {
    id: note.id,
    actionId: incident.actionId,
    state: 'info',
    from: `${note.user.summary} (${note.user.id}) on incident #${incident.number}`,
    title: null,
    lines: [what],
    code: null,
    footer: note.tamper ? `Sent by the harness, not by a responder (${note.tamper})` : null,
    buttons: [],
    links: [],
    resolvedText: null,
    receivedAt: note.at,
    clearedAt: null,
  };
}

const pagerdutyEmulator = {
  id: ID,
  label: 'PagerDuty',
  accent: '#06ac38',
  composer: { label: 'Add a note', placeholder: 'approve and the code, or ack, or resolve' },

  env(hub) {
    return {
      PAGERDUTY_ROUTING_KEY: routingKey(hub),
      PAGERDUTY_WEBHOOK_SECRET: webhookSecret(hub),
      PAGERDUTY_APPROVER_USER_IDS: USERS.filter((u) => u.approver).map((u) => u.id).join(','),
    };
  },

  register(hub) {
    hub.route('POST', '/pagerduty/v2/enqueue', (req, res) => handleEnqueue(hub, req, res));
  },

  snapshot(hub) {
    const entries = [];
    for (const incident of st(hub).incidents) {
      entries.push(incidentView(incident));
      for (const note of incident.notes) entries.push(noteView(incident, note));
    }
    entries.sort((a, b) => a.receivedAt - b.receivedAt);
    return {
      messages: entries,
      users: USERS.map(({ key, id, summary, approver }) => ({ key, id, summary, approver })),
    };
  },

  act,
};

export default pagerdutyEmulator;
