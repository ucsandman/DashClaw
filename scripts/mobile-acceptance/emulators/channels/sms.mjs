/**
 * SMS emulator: Twilio's Programmable Messaging API plus the handsets it
 * delivers to.
 *
 * DashClaw side: app/lib/approval-channels/sms.ts.
 *   Out   POST /twilio/2010-04-01/Accounts/{AccountSid}/Messages.json
 *         HTTP Basic (account sid : auth token), form body To, From, Body.
 *   Back  POST /api/approval-channels/sms, form encoded, with the parameter set
 *         Twilio posts for an inbound text and a real X-Twilio-Signature.
 *
 * Three handsets exist: two approver phones and one outsider phone. A text
 * DashClaw sends to any other number is refused with Twilio's error 21211.
 *
 * What "cleared" means here. A text cannot be edited or taken back, so the
 * only thing DashClaw can do is send another one. A request is marked cleared
 * when DashClaw says it is finished: either its TwiML answer to the person's
 * own reply states an outcome, or a later text arrives on that phone that is
 * not a new request. That later text is matched to a request by the action id
 * or reply code it names. When it names neither, it clears the request only if
 * exactly one is waiting on that phone, because a person could not tell which
 * one was meant either.
 *
 * The request text carries no action id. To give every view model an actionId
 * the emulator opens the link in the text the way the /approve page does: one
 * read only "preview" request to /api/approval-channels/link, sent through
 * hub.callDashclaw so it shows in the capture log. Set
 * EMULATOR_SMS_ACTION_LOOKUP=off to stop that, and actionId stays null.
 *
 * A request this phone may not answer names no code and no signed link. It
 * carries the address of the full review instead, which ends in the action id.
 * A follow up that names nothing is about such a request, if only one waits.
 *
 * act() input beyond the shared contract:
 *   as      'approver1' (default), 'approver2', 'intruder', or any E.164 number
 *   tamper  'bad_signature', 'replay', 'stale', and 'wrong_phone' (the code
 *           that was texted to one approver phone is sent from the other one)
 *
 * 'stale': Twilio's signature covers the URL and the form fields and nothing
 * else. There is no timestamp, so nothing on the wire can be old. The nearest
 * real event is Twilio delivering a message again later, so 'stale' builds the
 * reply fresh but reuses a MessageSid this emulator already sent, as if an hour
 * had passed since. It is correctly signed.
 */
import crypto from 'node:crypto';

const ID = 'sms';
const API_VERSION = '2010-04-01';
const CALLBACK_PATH = '/api/approval-channels/sms';
const LINK_PATH = '/api/approval-channels/link';
/** Twilio refuses a body longer than this (error 21617). */
const MAX_BODY_CHARS = 1600;
const ACTION_ID_RE = /\bact_[A-Za-z0-9_-]{1,80}/;
const LOOKUP_ATTEMPTS = 4;

const TWILIO = { number: '+14155550100', city: 'SAN FRANCISCO', state: 'CA', zip: '94105', country: 'US' };
const PHONES = [
  { key: 'approver1', number: '+14155550101', label: 'Approver phone 1', city: 'SAN FRANCISCO', state: 'CA', zip: '94110', country: 'US', approver: true },
  { key: 'approver2', number: '+14155550102', label: 'Approver phone 2', city: 'SAN FRANCISCO', state: 'CA', zip: '94117', country: 'US', approver: true },
  { key: 'intruder', number: '+12125550199', label: 'Outsider phone', city: 'NEW YORK', state: 'NY', zip: '10001', country: 'US', approver: false },
];

/** The GSM 7 bit alphabet. Any other character switches the whole text to UCS-2. */
const GSM7 = new Set(
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?'
  + '¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà^{}\\[~]|€',
);

function segments(text) {
  const plain = [...text].every((ch) => GSM7.has(ch));
  if (plain) return text.length <= 160 ? 1 : Math.ceil(text.length / 153);
  return text.length <= 70 ? 1 : Math.ceil(text.length / 67);
}

function credentials(hub) {
  return {
    accountSid: `AC${hub.secret('sms.account_sid', 16)}`,
    authToken: hub.secret('sms.auth_token', 16),
  };
}

function st(hub) {
  const state = hub.state(ID);
  // Every reply this emulator posted to DashClaw, newest last.
  state.sent ??= [];
  return state;
}

function newSid() {
  return `SM${crypto.randomBytes(16).toString('hex')}`;
}

function normalizePhone(raw) {
  const compact = String(raw ?? '').replace(/[\s().-]/g, '');
  return /^\+[1-9]\d{6,14}$/.test(compact) ? compact : null;
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/**
 * X-Twilio-Signature: base64(HMAC-SHA1(token, url + every field sorted by name, name then value, nothing between)).
 * A repeated name is signed once per distinct value, values sorted.
 */
function twilioSignature(authToken, url, params) {
  const sorted = [...new Set(params.keys())].sort()
    .flatMap((name) => [...new Set(params.getAll(name))].sort().map((value) => [name, value]));
  const signed = url + sorted.map(([name, value]) => name + value).join('');
  return crypto.createHmac('sha1', authToken).update(signed, 'utf8').digest('base64');
}

/** The proof /api/approval-channels/link wants: the link token keys an HMAC over the intent. */
function linkProof(token, intent) {
  return crypto.createHmac('sha256', Buffer.from(token, 'utf8')).update(`dashclaw-link.v1:${intent}`).digest('base64url');
}

// ── What a person reads out of a text ───────────────────────────────────────

/** The code after "YES" in the instructions, whatever its length. */
function readReplyCode(text) {
  return /\bYES\s+([A-Z0-9]+)\b/.exec(text)?.[1] ?? null;
}

function readLink(text) {
  const urls = text.match(/https?:\/\/[^\s<>"']+/g) ?? [];
  const cleaned = urls.map((u) => u.replace(/[.,;:!?)]+$/, ''));
  return cleaned.find((u) => /[?&]link=/.test(u)) ?? cleaned[0] ?? null;
}

/**
 * The token of .../approve?link=1#<token>. It sits behind the #, which a browser
 * never sends to a server. A token in the query is not one the page would read.
 */
function linkToken(link) {
  try {
    const url = new URL(link);
    return url.searchParams.has('link') && url.hash.startsWith('#dcl1.') ? url.hash.slice(1) : null;
  } catch {
    return null;
  }
}

/** The action a "review in DashClaw" address is about: .../approvals#approval-act_... */
function reviewedAction(link) {
  try {
    const url = new URL(link);
    return url.pathname === '/approvals' ? /^#approval-(act_[A-Za-z0-9_-]{1,80})$/.exec(url.hash)?.[1] ?? null : null;
  } catch {
    return null;
  }
}

/** DashClaw's reply states an outcome. The wording is outcomeText() in app/lib/approval-channels/message.ts. */
function statesAnOutcome(text) {
  return /^(approved|denied)\b/i.test(text) || /\balready resolved\b/i.test(text) || /\bexpired\b/i.test(text);
}

function wordsOf(text) {
  return new Set(String(text).toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean));
}

function phoneByNumber(number) {
  return PHONES.find((p) => p.number === number) ?? null;
}

// ── Twilio REST API ─────────────────────────────────────────────────────────

function twilioError(res, status, code, message, detail) {
  const body = { code, message, more_info: `https://www.twilio.com/docs/errors/${code}`, status };
  if (detail) body.detail = detail;
  res.json(status, body, status === 401 ? { 'www-authenticate': 'Basic realm="Twilio API"' } : {});
}

function basicAuth(header) {
  const match = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(String(header ?? '').trim());
  if (!match) return null;
  const decoded = Buffer.from(match[1], 'base64').toString('utf8');
  const cut = decoded.indexOf(':');
  return cut < 0 ? null : { user: decoded.slice(0, cut), pass: decoded.slice(cut + 1) };
}

function twilioDate(ms) {
  return new Date(ms).toUTCString().replace('GMT', '+0000');
}

function messageResource(accountSid, { sid, to, from, body, at }) {
  const uri = `/${API_VERSION}/Accounts/${accountSid}/Messages/${sid}.json`;
  return {
    account_sid: accountSid,
    api_version: API_VERSION,
    body,
    date_created: twilioDate(at),
    date_sent: null,
    date_updated: twilioDate(at),
    direction: 'outbound-api',
    error_code: null,
    error_message: null,
    from,
    messaging_service_sid: null,
    num_media: '0',
    num_segments: String(segments(body)),
    price: null,
    price_unit: 'USD',
    sid,
    status: 'queued',
    subresource_uris: { media: uri.replace(/\.json$/, '/Media.json') },
    to,
    uri,
  };
}

function handleSend(hub, req, res) {
  const { accountSid, authToken } = credentials(hub);
  const wrong = 'Your AccountSid or AuthToken was incorrect.';
  const auth = basicAuth(req.headers.authorization);
  if (!auth) return twilioError(res, 401, 20003, 'Authenticate', wrong);
  if (!safeEqual(auth.user, accountSid)) return twilioError(res, 401, 20003, 'Authentication Error - invalid username', wrong);
  if (!safeEqual(auth.pass, authToken)) return twilioError(res, 401, 20003, 'Authenticate', wrong);
  if (req.params.accountSid !== accountSid) {
    return twilioError(res, 404, 20404, `The requested resource ${req.path} was not found`);
  }

  // Twilio reads form fields only. A JSON body is seen as no fields at all.
  const isForm = /^application\/x-www-form-urlencoded\b/i.test(String(req.headers['content-type'] ?? ''));
  const form = isForm ? req.form() : new URLSearchParams();
  const rawTo = form.get('To');
  const rawFrom = form.get('From');
  const body = form.get('Body');
  if (!rawTo) return twilioError(res, 400, 21604, "A 'To' phone number is required.");
  if (!rawFrom) return twilioError(res, 400, 21603, "A 'From' phone number is required.");
  if (!body) return twilioError(res, 400, 21602, 'Message body is required.');
  if (body.length > MAX_BODY_CHARS) {
    return twilioError(res, 400, 21617, 'The concatenated message body exceeds the 1600 character limit.');
  }
  if (normalizePhone(rawFrom) !== TWILIO.number) {
    return twilioError(res, 400, 21606,
      `The From phone number ${rawFrom} is not a valid, SMS-capable inbound phone number or short code for your account.`);
  }
  const to = normalizePhone(rawTo);
  if (!to || !phoneByNumber(to)) {
    return twilioError(res, 400, 21211, `The 'To' number ${rawTo} is not a valid phone number.`);
  }

  const sid = newSid();
  const at = Date.now();
  deliver(hub, { sid, to, body, at });
  return res.json(201, messageResource(accountSid, { sid, to, from: TWILIO.number, body, at }));
}

// ── The handsets ────────────────────────────────────────────────────────────

function deliver(hub, { sid, to, body, at }) {
  const state = st(hub);
  const replyCode = readReplyCode(body);
  const link = readLink(body);
  const review = link ? reviewedAction(link) : null;
  const isRequest = Boolean(replyCode) || Boolean(link && linkToken(link)) || Boolean(review);

  if (isRequest) {
    const message = {
      id: sid, kind: 'request', state: 'pending', to, body, replyCode, link,
      actionId: review ?? ACTION_ID_RE.exec(body)?.[0] ?? null,
      receivedAt: at, clearedAt: null, resolvedText: null,
    };
    state.messages.push(message);
    const event = hub.record(ID, 'delivered', { actionId: message.actionId, messageId: sid, to });
    if (!message.actionId) learnActionId(hub, message, event);
    return;
  }

  // Not a request: DashClaw is telling this phone that something was answered.
  const cleared = clearRequest(hub, matchFollowUp(state, to, body), body);
  state.messages.push({
    id: sid, kind: 'followup', state: 'info', to, body, actionId: cleared?.actionId ?? null, receivedAt: at,
  });
  if (!cleared) hub.record(ID, 'info', { messageId: sid, to, note: 'a follow up text matched no single waiting request on this phone' });
}

function matchFollowUp(state, to, text) {
  const waiting = state.messages.filter((m) => m.kind === 'request' && m.state === 'pending' && m.to === to);
  const byAction = waiting.filter((m) => m.actionId && text.includes(m.actionId));
  if (byAction.length === 1) return byAction[0];
  const words = wordsOf(text);
  const byCode = waiting.filter((m) => m.replyCode && words.has(m.replyCode));
  if (byCode.length === 1) return byCode[0];
  // A request that had a code is named by it. A text that names nothing is about one that had none.
  const codeless = waiting.filter((m) => !m.replyCode);
  if (codeless.length === 1) return codeless[0];
  return waiting.length === 1 ? waiting[0] : null;
}

function clearRequest(hub, message, text) {
  if (!message || message.state !== 'pending') return null;
  message.state = 'cleared';
  message.clearedAt = Date.now();
  message.resolvedText = text;
  hub.record(ID, 'cleared', { actionId: message.actionId, messageId: message.id, to: message.to });
  return message;
}

/**
 * Ask DashClaw which action the link in the text is for, the way the page
 * behind the link does. Read only. Runs after the text was accepted, so the
 * Twilio API answer is never held up by it.
 */
function learnActionId(hub, message, event) {
  if (process.env.EMULATOR_SMS_ACTION_LOOKUP === 'off') return;
  const token = linkToken(message.link ?? '');
  const id = token?.split('.')[1];
  if (!token || !id) return;
  const body = JSON.stringify({ id, intent: 'preview', proof: linkProof(token, 'preview') });

  const attempt = async (n) => {
    const result = await hub.callDashclaw(ID, LINK_PATH, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
    });
    let actionId = null;
    try {
      actionId = JSON.parse(result.body)?.action?.action_id ?? null;
    } catch {
      // Not JSON: DashClaw is not up yet, or answered an error page.
    }
    if (typeof actionId === 'string' && ACTION_ID_RE.test(actionId)) {
      message.actionId = actionId;
      event.actionId = actionId;
      return;
    }
    // 404 means the link does not verify. Asking again would not change that.
    if (result.status === 404 || n >= LOOKUP_ATTEMPTS) return;
    const timer = setTimeout(() => { attempt(n + 1).catch(() => {}); }, 750 * n);
    timer.unref?.();
  };
  attempt(1).catch(() => {});
}

// ── The person's reply ──────────────────────────────────────────────────────

function inboundParams(hub, { sid, from, text }) {
  // Twilio's own field names, in the order it posts them for a US number.
  return new URLSearchParams([
    ['ToCountry', TWILIO.country],
    ['ToState', TWILIO.state],
    ['SmsMessageSid', sid],
    ['NumMedia', '0'],
    ['ToCity', TWILIO.city],
    ['FromZip', from.zip],
    ['SmsSid', sid],
    ['FromState', from.state],
    ['SmsStatus', 'received'],
    ['FromCity', from.city],
    ['Body', text],
    ['FromCountry', from.country],
    ['To', TWILIO.number],
    ['ToZip', TWILIO.zip],
    ['NumSegments', String(segments(text))],
    ['MessageSid', sid],
    ['AccountSid', credentials(hub).accountSid],
    ['From', from.number],
    ['ApiVersion', API_VERSION],
  ]);
}

function webhookHeaders(signature) {
  return {
    'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
    'X-Twilio-Signature': signature,
    'I-Twilio-Idempotency-Token': crypto.randomUUID(),
    'User-Agent': 'TwilioProxy/1.1',
    Accept: '*/*',
  };
}

function unescapeXml(text) {
  return text
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

/** What Twilio does with the webhook's answer: the text it sends back to the person, if any. */
function readAnswer(result) {
  if (result.status < 200 || result.status >= 300) {
    return { text: null, problem: `Twilio would log error 11200: the webhook answered HTTP ${result.status || 'nothing'}` };
  }
  const type = String(result.headers?.['content-type'] ?? '').toLowerCase();
  if (/^(text|application)\/xml\b/.test(type)) {
    const inner = /<Message(?:\s[^>]*)?>([\s\S]*?)<\/Message>/.exec(result.body)?.[1] ?? '';
    const text = unescapeXml(inner.replace(/<\/?Body(?:\s[^>]*)?>/g, '')).trim();
    return { text: text || null, problem: null };
  }
  if (/^text\/plain\b/.test(type)) return { text: result.body.trim() || null, problem: null };
  if (!result.body.trim()) return { text: null, problem: null };
  return { text: null, problem: 'Twilio would log error 12300: the webhook answer is not TwiML' };
}

function senderFor(input, target) {
  const as = String(input.as ?? '').trim();
  if (!as || as === 'approver') return (target && phoneByNumber(target.to)) || PHONES[0];
  const named = PHONES.find((p) => p.key === as || p.number === as);
  if (named) return named;
  const number = normalizePhone(as);
  if (number) return { key: 'custom', number, label: number, city: '', state: '', zip: '', country: 'US', approver: false };
  throw new Error(`Unknown sender "${as}". Use approver1, approver2, intruder or a phone number in E.164 form.`);
}

function findRequest(state, input) {
  const requests = state.messages.filter((m) => m.kind === 'request');
  if (input.messageId) {
    const byId = requests.find((m) => m.id === input.messageId);
    if (byId) return byId;
  }
  if (input.actionId) {
    const answering = PHONES.find((p) => p.approver && (p.key === input.as || p.number === input.as)) ?? PHONES[0];
    const forAction = requests.filter((m) => m.actionId === input.actionId);
    // The text on the phone that is answering comes first, then one still waiting, then the newest.
    const rank = (m) => (m.to === answering.number ? 4 : 0) + (m.state === 'pending' ? 2 : 0);
    return [...forAction].sort((a, b) => rank(b) - rank(a) || b.receivedAt - a.receivedAt)[0] ?? null;
  }
  return null;
}

/** For a typed reply with no target: the waiting request whose code the text names. */
function requestNamedBy(state, text) {
  const words = wordsOf(text);
  const named = state.messages.filter((m) => m.kind === 'request' && m.state === 'pending' && m.replyCode && words.has(m.replyCode));
  return named.length === 1 ? named[0] : null;
}

/**
 * The reply to send again. A reply a person really sent (no tamper mode, an
 * approver phone) is preferred over a tampered one, because that is the
 * request an attacker would want to reuse.
 */
function lastSent(state, target, from) {
  const newestFirst = [...state.sent].reverse();
  const pick = (test) => newestFirst.find((s) => s.genuine && test(s)) ?? newestFirst.find(test) ?? null;
  if (target) {
    const forTarget = pick((s) => s.messageId === target.id || Boolean(target.actionId && s.actionId === target.actionId));
    if (forTarget || !from) return forTarget;
  }
  if (from) {
    const fromPhone = pick((s) => s.from === from.number);
    if (fromPhone) return fromPhone;
  }
  return pick(() => true);
}

async function post(hub, { headers, body, from, text, sid, target, note, tamper }) {
  const state = st(hub);
  const result = await hub.callDashclaw(ID, CALLBACK_PATH, { method: 'POST', headers, body });
  state.sent.push({
    at: Date.now(), sid, from: from.number, text, headers, body,
    messageId: target?.id ?? null, actionId: target?.actionId ?? null, captureId: result.captureId,
    genuine: !tamper && Boolean(phoneByNumber(from.number)?.approver),
  });

  // The thread shows what the person typed, then whatever came back.
  state.messages.push({
    id: `${sid}-${state.sent.length}`, kind: 'reply', state: 'info', from: from.number, body: text,
    actionId: target?.actionId ?? null, receivedAt: Date.now(), tamper: tamper ?? null,
  });
  const answer = readAnswer(result);
  if (answer.problem) hub.record(ID, 'info', { note: answer.problem, captureId: result.captureId });
  if (answer.text) {
    // Twilio sends the TwiML message to the number that texted in.
    const own = state.messages.find((m) => m.kind === 'request' && m.state === 'pending' && m.to === from.number
      && m.replyCode && wordsOf(text).has(m.replyCode));
    const cleared = statesAnOutcome(answer.text) ? clearRequest(hub, own, answer.text) : null;
    state.messages.push({
      id: newSid(), kind: 'followup', state: 'info', to: from.number, body: answer.text,
      actionId: cleared?.actionId ?? target?.actionId ?? null, receivedAt: Date.now(),
    });
  }
  return {
    status: result.status,
    body: result.body,
    reply: answer.text,
    captureId: result.captureId,
    sent: { from: from.number, to: TWILIO.number, text, messageSid: sid },
    ...(note ? { note } : {}),
  };
}

async function act(hub, input = {}) {
  const state = st(hub);
  const tamper = input.tamper ? String(input.tamper) : null;
  const typed = typeof input.text === 'string' && input.text.trim() ? input.text.trim() : null;
  const target = findRequest(state, input) ?? (typed ? requestNamedBy(state, typed) : null);
  if (!target && (input.messageId || input.actionId)) {
    throw new Error(`No text for ${input.actionId || input.messageId} on any emulated phone.`);
  }

  if (tamper === 'replay') {
    const previous = lastSent(state, target, null);
    if (!previous) throw new Error('Nothing to replay: no reply has been sent for that approval yet.');
    const from = phoneByNumber(previous.from) ?? { number: previous.from };
    return post(hub, {
      headers: previous.headers, body: previous.body, from, text: previous.text, sid: previous.sid, target, tamper,
      note: `Resent capture ${previous.captureId} byte for byte.`,
    });
  }

  let from = senderFor(input, target);
  if (tamper === 'wrong_phone') {
    if (!target) throw new Error('wrong_phone needs a delivered request: give actionId or messageId.');
    from = PHONES.find((p) => p.approver && p.number !== target.to);
  }

  let text = typed;
  if (!text) {
    if (input.decision !== 'allow' && input.decision !== 'deny') throw new Error('Give a decision (allow or deny) or a text to send.');
    if (!target) throw new Error('No approval request is waiting on any emulated phone.');
    if (!target.replyCode) throw new Error('The delivered text names no reply code, so there is nothing a person could type.');
    text = `${input.decision === 'allow' ? 'YES' : 'NO'} ${target.replyCode}`;
  }

  let sid = newSid();
  let note = null;
  if (tamper === 'stale') {
    const previous = lastSent(state, target, from);
    if (!previous) {
      throw new Error('Nothing to reuse yet. Twilio signs no timestamp, so "stale" resends a MessageSid that was already used: send one reply first.');
    }
    sid = previous.sid;
    note = `Twilio signs no timestamp. Reused MessageSid ${sid}, first sent ${new Date(previous.at).toISOString()}, as if an hour had passed.`;
  } else if (tamper && tamper !== 'bad_signature' && tamper !== 'wrong_phone') {
    throw new Error(`Unknown tamper mode "${tamper}". Use bad_signature, stale, replay or wrong_phone.`);
  }

  const params = inboundParams(hub, { sid, from, text });
  const token = tamper === 'bad_signature' ? hub.secret('sms.someone_elses_auth_token', 16) : credentials(hub).authToken;
  const signature = twilioSignature(token, hub.publicCallbackUrl(CALLBACK_PATH), params);
  return post(hub, { headers: webhookHeaders(signature), body: params.toString(), from, text, sid, target, note, tamper });
}

// ── View ────────────────────────────────────────────────────────────────────

function labelFor(number) {
  const phone = phoneByNumber(number);
  return phone ? `${phone.label} ${number}` : number;
}

function toView(m) {
  if (m.kind === 'request') {
    return {
      id: m.id,
      actionId: m.actionId,
      state: m.state,
      from: `DashClaw ${TWILIO.number} to ${labelFor(m.to)}`,
      title: null,
      lines: [m.body],
      code: null,
      footer: m.replyCode ? `Reply code ${m.replyCode}` : 'No reply code in this text',
      buttons: [],
      links: m.link ? [{ label: linkToken(m.link) ? 'Open approval page' : 'Review in DashClaw', href: m.link }] : [],
      resolvedText: m.resolvedText,
      receivedAt: m.receivedAt,
      clearedAt: m.clearedAt,
      to: m.to,
      replyCode: m.replyCode,
    };
  }
  const outgoing = m.kind === 'reply';
  return {
    id: m.id,
    actionId: m.actionId ?? null,
    state: 'info',
    from: outgoing ? `${labelFor(m.from)} to DashClaw ${TWILIO.number}` : `DashClaw ${TWILIO.number} to ${labelFor(m.to)}`,
    title: null,
    lines: [m.body],
    code: null,
    footer: m.tamper ? `Sent by the harness, not typed by a person (${m.tamper})` : null,
    buttons: [],
    links: [],
    resolvedText: null,
    receivedAt: m.receivedAt,
    clearedAt: null,
    to: outgoing ? TWILIO.number : m.to,
  };
}

const smsEmulator = {
  id: ID,
  label: 'SMS',
  accent: '#f22f46',
  composer: { label: 'Text message', placeholder: 'YES and the code from the text' },

  env(hub) {
    const { accountSid, authToken } = credentials(hub);
    return {
      TWILIO_ACCOUNT_SID: accountSid,
      TWILIO_AUTH_TOKEN: authToken,
      TWILIO_PHONE_NUMBER: TWILIO.number,
      SMS_APPROVER_NUMBERS: PHONES.filter((p) => p.approver).map((p) => p.number).join(','),
    };
  },

  register(hub) {
    hub.route('POST', `/twilio/${API_VERSION}/Accounts/:accountSid/Messages.json`, (req, res) => handleSend(hub, req, res));
  },

  snapshot(hub) {
    return {
      messages: st(hub).messages.map(toView),
      twilioNumber: TWILIO.number,
      phones: PHONES.map(({ key, number, label, approver }) => ({ key, number, label, approver })),
    };
  },

  act,
};

export default smsEmulator;
