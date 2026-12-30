/**
 * Email emulator: the Resend and SendGrid send APIs, and one inbox per
 * recipient.
 *
 * DashClaw side: app/lib/approval-channels/email.ts.
 *   Out   POST /resend/emails             Authorization: Bearer key, 200 { id }
 *         POST /sendgrid/v3/mail/send     Authorization: Bearer key, 202 and X-Message-Id
 *   Back  nothing from the provider. The person opens the link in the mail.
 *
 * Both APIs are always served. env() hands DashClaw the Resend key unless
 * EMULATOR_EMAIL_PROVIDER (or a hub option emailProvider) is 'sendgrid'.
 *
 * A mail has no callback, so act() does what a person does with nothing but
 * HTTP: it takes the token from behind the # of the mailed link and posts to
 * /api/approval-channels/link the request the /approve page would post:
 *   { id, intent, proof }
 *   id     the middle part of the link token dcl1.<id>.<mac>
 *   proof  base64url(HMAC-SHA256(key = the whole token, 'dashclaw-link.v1:' + intent))
 * intent is the decision, or 'preview' when input.text is 'preview'.
 *
 * What "cleared" means here: nothing. A sent mail cannot be unsent and
 * DashClaw calls no provider API when an approval is answered, so a mail stays
 * pending in the inbox for good. The proof that it is dead is that its link no
 * longer works.
 *
 * act() input beyond the shared contract:
 *   as      'approver1' (default) or 'approver2' or an address: whose inbox.
 *           'intruder': a link has no sender, so the intruder is someone who
 *           guessed a link. The id part of the token is changed by one
 *           character and the proof is computed from that guessed token.
 *   tamper  'bad_signature'  the real id, with a proof computed from a token
 *                            whose mac part has one character changed
 *           'replay', 'stale' resend the last capture for that action byte for
 *                            byte (a link request carries no timestamp)
 *           'flip'           the last captured preview request for that action,
 *                            resent with intent changed to a decision and the
 *                            proof left alone. If no preview was captured yet,
 *                            one is sent first, the way opening the link does.
 */
import crypto from 'node:crypto';

const ID = 'email';
const LINK_PATH = '/api/approval-channels/link';
const ACTION_ID_RE = /\bact_[A-Za-z0-9_-]{1,80}/;
const ADDRESS_RE = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
const RESEND_MAX_RECIPIENTS = 50;

const SENDER = 'DashClaw Approvals <approvals@example.com>';
const INBOXES = [
  { key: 'approver1', address: 'ada.approver@example.com' },
  { key: 'approver2', address: 'grace.approver@example.com' },
];

function resendKey(hub) {
  return `re_${hub.secret('email.resend_key_a', 4)}_${hub.secret('email.resend_key_b', 12)}`;
}

function sendgridKey(hub) {
  const part = (name, bytes) => Buffer.from(hub.secret(name, bytes), 'hex').toString('base64url');
  return `SG.${part('email.sendgrid_key_a', 16)}.${part('email.sendgrid_key_b', 32)}`;
}

function chosenProvider(hub) {
  const raw = hub.options?.emailProvider ?? hub.emailProvider ?? process.env.EMULATOR_EMAIL_PROVIDER ?? '';
  return String(raw).toLowerCase() === 'sendgrid' ? 'sendgrid' : 'resend';
}

function st(hub) {
  const state = hub.state(ID);
  // Every link request this emulator posted to DashClaw, newest last.
  state.sent ??= [];
  return state;
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function bearer(header) {
  return /^Bearer\s+(\S+)$/i.exec(String(header ?? '').trim())?.[1] ?? null;
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** "a@b.co" or "Name <a@b.co>" to its address, or null. */
function addressOf(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  const named = /^[^<>]*<([^<>\s]+)>$/.exec(raw);
  const address = named ? named[1] : raw;
  return ADDRESS_RE.test(address) ? address : null;
}

function domainOf(address) {
  return address.slice(address.lastIndexOf('@') + 1).toLowerCase();
}

const VERIFIED_DOMAIN = domainOf(addressOf(SENDER));

// ── Reading a mail the way its reader does ──────────────────────────────────

function unescapeHtml(text) {
  return text
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&#x27;/gi, "'").replace(/&amp;/g, '&');
}

/**
 * The raw Approve and Deny URLs, and the Review URL of a mail that cannot be
 * answered. The text part is preferred because nothing in it is escaped.
 */
function readLinks(text, html) {
  const fromText = (label) => new RegExp(`^\\s*${label}:\\s*(https?://\\S+)\\s*$`, 'im').exec(text ?? '')?.[1] ?? null;
  let approve = fromText('Approve');
  let deny = fromText('Deny');
  let review = fromText('Review');
  if (!review && (!approve || !deny)) {
    for (const match of String(html ?? '').matchAll(/<a\b[^>]*\bhref="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
      const href = unescapeHtml(match[1]);
      const label = match[2].replace(/<[^>]+>/g, '').trim().toLowerCase();
      if (!approve && (label === 'approve' || /[?&]d=allow\b/.test(href))) approve = href;
      if (!deny && (label === 'deny' || /[?&]d=deny\b/.test(href))) deny = href;
      if (!review && label === 'review in dashclaw') review = href;
    }
  }
  return { approve, deny, review };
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

/**
 * Which action a mail is about. The places DashClaw itself writes the id come
 * first (the reference header, then the "Action act_..." line), because the
 * quoted goal above that line is agent written and could name some other id.
 */
function readActionId({ text, html, headers, subject }) {
  const header = Object.entries(headers ?? {}).find(([name]) => name.toLowerCase() === 'x-entity-ref-id')?.[1];
  const fromHeader = typeof header === 'string' ? ACTION_ID_RE.exec(header)?.[0] : null;
  const ownLines = [...String(text ?? '').matchAll(/^Action (act_[A-Za-z0-9_-]{1,80})\s*$/gm)];
  const fromText = ownLines.length > 0 ? ownLines[ownLines.length - 1][1] : null;
  return fromHeader ?? fromText ?? ACTION_ID_RE.exec(`${text ?? ''}\n${subject}\n${html ?? ''}`)?.[0] ?? null;
}

function deliver(hub, { provider, id, from, to, subject, text, html, headers }) {
  const state = st(hub);
  const message = {
    id: `${id}:${to.toLowerCase()}`,
    providerMessageId: id,
    provider,
    from,
    to,
    subject,
    text: text ?? null,
    html: html ?? null,
    headers: headers ?? {},
    actionId: readActionId({ text, html, headers, subject }),
    links: readLinks(text, html),
    receivedAt: Date.now(),
  };
  state.messages.push(message);
  hub.record(ID, 'delivered', { actionId: message.actionId, messageId: message.id, to });
}

// ── Resend ──────────────────────────────────────────────────────────────────

function resendError(res, statusCode, name, message) {
  return res.json(statusCode, { statusCode, message, name });
}

function handleResend(hub, req, res) {
  const key = bearer(req.headers.authorization);
  if (!key) return resendError(res, 401, 'missing_api_key', 'Missing API Key');
  if (!safeEqual(key, resendKey(hub))) return resendError(res, 403, 'invalid_api_key', 'API key is invalid');

  let body;
  try {
    body = JSON.parse(req.rawBody);
  } catch {
    body = null;
  }
  if (!isRecord(body)) return resendError(res, 422, 'validation_error', 'The request body must be a JSON object.');

  for (const field of ['from', 'to', 'subject']) {
    const value = body[field];
    if (value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0)) {
      return resendError(res, 422, 'missing_required_field', `Missing \`${field}\` field.`);
    }
  }
  if (typeof body.html !== 'string' && typeof body.text !== 'string') {
    return resendError(res, 422, 'validation_error', 'Missing `html` or `text` field.');
  }
  const format = 'The email address needs to follow the `email@example.com` or `Name <email@example.com>` format.';
  const sender = addressOf(body.from);
  if (!sender) return resendError(res, 422, 'validation_error', `Invalid \`from\` field. ${format}`);
  if (typeof body.subject !== 'string') return resendError(res, 422, 'validation_error', 'Invalid `subject` field.');

  const recipients = [];
  for (const field of ['to', 'cc', 'bcc']) {
    if (body[field] === undefined || body[field] === null) continue;
    const list = Array.isArray(body[field]) ? body[field] : [body[field]];
    if (list.length > RESEND_MAX_RECIPIENTS) {
      return resendError(res, 422, 'validation_error', `The \`${field}\` field must have at most ${RESEND_MAX_RECIPIENTS} recipients.`);
    }
    for (const entry of list) {
      const address = addressOf(entry);
      if (!address) return resendError(res, 422, 'validation_error', `Invalid \`${field}\` field. ${format}`);
      recipients.push(address);
    }
  }
  if (body.headers !== undefined && !isRecord(body.headers)) {
    return resendError(res, 422, 'validation_error', 'Invalid `headers` field.');
  }
  if (domainOf(sender) !== VERIFIED_DOMAIN) {
    return resendError(res, 403, 'validation_error',
      `The ${domainOf(sender)} domain is not verified. Please, add and verify your domain on https://resend.com/domains`);
  }

  const id = crypto.randomUUID();
  for (const to of recipients) {
    deliver(hub, {
      provider: 'resend', id, from: body.from, to, subject: body.subject, text: body.text, html: body.html, headers: body.headers,
    });
  }
  return res.json(200, { id });
}

// ── SendGrid ────────────────────────────────────────────────────────────────

function sendgridErrors(res, status, errors) {
  return res.json(status, { errors: errors.map((e) => ({ message: e.message, field: e.field ?? null, help: e.help ?? null })) });
}

function handleSendgrid(hub, req, res) {
  const key = bearer(req.headers.authorization);
  if (!key) return sendgridErrors(res, 401, [{ message: 'Permission denied, wrong credentials' }]);
  if (!safeEqual(key, sendgridKey(hub))) {
    return sendgridErrors(res, 401, [{ message: 'The provided authorization grant is invalid, expired, or revoked' }]);
  }
  if (!/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) {
    return sendgridErrors(res, 415, [{ message: 'Content-Type should be application/json.' }]);
  }
  let body;
  try {
    body = JSON.parse(req.rawBody);
  } catch {
    body = null;
  }
  if (!isRecord(body)) return sendgridErrors(res, 400, [{ message: 'Bad Request' }]);

  const docs = 'http://sendgrid.com/docs/API_Reference/Web_API_v3/Mail/errors.html';
  const errors = [];
  const personalizations = Array.isArray(body.personalizations) ? body.personalizations : [];
  if (personalizations.length === 0) {
    errors.push({
      message: 'The personalizations field is required and must have at least one personalization.',
      field: 'personalizations', help: `${docs}#-Personalizations-Errors`,
    });
  }
  personalizations.forEach((p, i) => {
    const to = isRecord(p) && Array.isArray(p.to) ? p.to : [];
    if (to.length === 0 || !to.every((r) => isRecord(r) && addressOf(r.email))) {
      errors.push({
        message: 'The to array is required for all personalization objects, and must have at least one email object with a valid email address.',
        field: `personalizations.${i}.to`, help: `${docs}#message.personalizations.to`,
      });
    }
  });
  const sender = isRecord(body.from) ? addressOf(body.from.email) : null;
  if (!sender) {
    errors.push({
      message: 'The from object must be provided for every email send. It is an object that requires the email parameter, but may also contain a name parameter.  e.g. {"email" : "example@example.com"}  or {"email" : "example@example.com", "name" : "Example Recipient"}.',
      field: 'from.email', help: `${docs}#message.from`,
    });
  }
  const everySubject = personalizations.length > 0 && personalizations.every((p) => isRecord(p) && typeof p.subject === 'string' && p.subject);
  if ((typeof body.subject !== 'string' || !body.subject) && !everySubject && !body.template_id) {
    errors.push({
      message: 'The subject is required. You can get around this requirement if you use a template with a subject defined or if every personalization has a subject defined.',
      field: 'subject', help: `${docs}#message.subject`,
    });
  }
  const content = Array.isArray(body.content) ? body.content : [];
  const contentOk = content.length > 0
    && content.every((c) => isRecord(c) && typeof c.type === 'string' && c.type && typeof c.value === 'string' && c.value);
  if (!contentOk && !body.template_id) {
    errors.push({
      message: 'Unless a valid template_id is provided, the content parameter is required. There must be at least one defined content block. We typically suggest both text/plain and text/html blocks are included, but only one block is required.',
      field: 'content', help: `${docs}#message.content`,
    });
  } else {
    const types = content.map((c) => c.type);
    const plain = types.indexOf('text/plain');
    const rich = types.indexOf('text/html');
    const repeated = new Set(types).size !== types.length;
    if (repeated || (plain > 0) || (rich >= 0 && plain >= 0 && rich !== plain + 1) || (rich > 0 && plain < 0)) {
      errors.push({
        message: 'If present, text/plain and text/html may only be provided once. The content type text/plain must be first, followed by text/html, followed by any other content.',
        field: 'content', help: `${docs}#message.content`,
      });
    }
  }
  if (errors.length > 0) return sendgridErrors(res, 400, errors);
  if (domainOf(sender) !== VERIFIED_DOMAIN) {
    return sendgridErrors(res, 403, [{
      message: 'The from address does not match a verified Sender Identity. Mail cannot be sent until this error is resolved. Visit https://sendgrid.com/docs/for-developers/sending-email/sender-identity/ to see the Sender Identity requirements',
      field: 'from',
    }]);
  }

  const id = crypto.randomBytes(16).toString('base64url');
  const part = (type) => content.find((c) => c.type === type)?.value;
  const from = typeof body.from.name === 'string' && body.from.name ? `${body.from.name} <${sender}>` : sender;
  for (const p of personalizations) {
    for (const field of ['to', 'cc', 'bcc']) {
      for (const recipient of Array.isArray(p[field]) ? p[field] : []) {
        const to = isRecord(recipient) ? addressOf(recipient.email) : null;
        if (!to) continue;
        deliver(hub, {
          provider: 'sendgrid', id, from, to, subject: p.subject || body.subject,
          text: part('text/plain'), html: part('text/html'), headers: { ...(body.headers ?? {}), ...(p.headers ?? {}) },
        });
      }
    }
  }
  return res.send(202, '', { 'x-message-id': id });
}

// ── The person and the link ─────────────────────────────────────────────────

function linkProof(token, intent) {
  return crypto.createHmac('sha256', Buffer.from(token, 'utf8')).update(`dashclaw-link.v1:${intent}`).digest('base64url');
}

/** The same string with its first character replaced by another one from the token alphabet. */
function changeOneCharacter(part) {
  return `${part[0] === 'A' ? 'B' : 'A'}${part.slice(1)}`;
}

function findMail(state, input) {
  const mails = state.messages;
  if (input.messageId) {
    const byId = mails.find((m) => m.id === input.messageId);
    if (byId) return byId;
  }
  if (!input.actionId) return input.messageId ? null : mails[mails.length - 1] ?? null;
  const as = String(input.as ?? '').toLowerCase();
  const wanted = (INBOXES.find((i) => i.key === as)?.address ?? (ADDRESS_RE.test(as) ? as : INBOXES[0].address)).toLowerCase();
  const forAction = mails.filter((m) => m.actionId === input.actionId);
  return forAction.find((m) => m.to.toLowerCase() === wanted) ?? forAction[0] ?? null;
}

function readReply(result, intent) {
  try {
    const data = JSON.parse(result.body);
    if (intent === 'preview' && typeof data?.state === 'string') return `The link shows this approval as ${data.state}.`;
    const outcome = data?.outcome;
    if (typeof outcome?.status === 'string') {
      const what = outcome.status === 'resolved' ? ` (${outcome.decision === 'allow' ? 'approved' : 'denied'})` : '';
      return `The link answered: ${outcome.status.replace(/_/g, ' ')}${what}.`;
    }
    if (typeof data?.error === 'string') return `The link was refused: ${data.error}.`;
  } catch {
    // Not JSON. Nothing a person could read.
  }
  return null;
}

async function post(hub, mail, { body, intent, note, genuine = false }) {
  const state = st(hub);
  // What the /approve page sends: a JSON body, no cookie and no referrer.
  const headers = { 'Content-Type': 'application/json' };
  const result = await hub.callDashclaw(ID, LINK_PATH, { method: 'POST', headers, body });
  state.sent.push({
    at: Date.now(), headers, body, intent, genuine, messageId: mail.id, actionId: mail.actionId, captureId: result.captureId,
  });
  return {
    status: result.status,
    body: result.body,
    reply: readReply(result, intent),
    captureId: result.captureId,
    ...(note ? { note } : {}),
  };
}

async function act(hub, input = {}) {
  const state = st(hub);
  const mail = findMail(state, input);
  if (!mail) {
    throw new Error(input.actionId || input.messageId
      ? `No mail for ${input.actionId || input.messageId} in any inbox.`
      : 'No mail in any inbox.');
  }
  const as = String(input.as ?? '').toLowerCase();
  const tamper = input.tamper ? String(input.tamper) : (as === 'intruder' ? 'intruder' : null);
  const sentFor = (test) => [...state.sent].reverse()
    .find((s) => (s.messageId === mail.id || (mail.actionId && s.actionId === mail.actionId)) && test(s)) ?? null;

  if (tamper === 'replay' || tamper === 'stale') {
    // A request the person really made is preferred over a tampered one: that is the one worth reusing.
    const previous = sentFor((s) => s.genuine) ?? sentFor(() => true);
    if (!previous) throw new Error('Nothing to resend: no link request has been sent for that approval yet.');
    return post(hub, mail, {
      body: previous.body, intent: previous.intent,
      note: `Resent capture ${previous.captureId} byte for byte. A link request carries no timestamp.`,
    });
  }

  const typed = typeof input.text === 'string' ? input.text.trim().toLowerCase() : '';
  if (typed && typed !== 'preview') throw new Error('A mail cannot be answered by typing. Give a decision, or text "preview" to open the link.');
  const decision = input.decision === 'allow' || input.decision === 'deny' ? input.decision : null;
  const link = decision === 'deny' ? mail.links.deny ?? mail.links.approve : mail.links.approve ?? mail.links.deny;
  const token = link ? linkToken(link) : null;
  const parts = token ? token.split('.') : [];
  if (parts.length !== 3 || !parts[1] || !parts[2]) throw new Error('The mail has no approval link with a token in it.');
  const [version, id, mac] = parts;

  if (tamper === 'flip') {
    let preview = sentFor((s) => s.intent === 'preview' && s.genuine);
    if (!preview) {
      await post(hub, mail, {
        body: JSON.stringify({ id, intent: 'preview', proof: linkProof(token, 'preview') }), intent: 'preview', genuine: true,
      });
      preview = sentFor((s) => s.intent === 'preview' && s.genuine);
    }
    const flipped = { ...JSON.parse(preview.body), intent: decision ?? 'allow' };
    return post(hub, mail, {
      body: JSON.stringify(flipped), intent: flipped.intent,
      note: `Capture ${preview.captureId} (a preview) resent with intent ${flipped.intent} and its preview proof.`,
    });
  }

  const intent = typed === 'preview' ? 'preview' : decision;
  if (!intent) throw new Error('Give a decision (allow or deny), or text "preview" to open the link.');

  let request = { id, intent, proof: linkProof(token, intent) };
  let note = null;
  if (tamper === 'bad_signature') {
    request = { id, intent, proof: linkProof(`${version}.${id}.${changeOneCharacter(mac)}`, intent) };
    note = 'The real id, with a proof from a token whose mac part was changed by one character.';
  } else if (tamper === 'intruder') {
    const guessed = changeOneCharacter(id);
    request = { id: guessed, intent, proof: linkProof(`${version}.${guessed}.${mac}`, intent) };
    note = 'A link has no sender. This is a guessed link: the id part of the token was changed by one character.';
  } else if (tamper) {
    throw new Error(`Unknown tamper mode "${tamper}". Use bad_signature, intruder, replay, stale or flip.`);
  }
  return post(hub, mail, { body: JSON.stringify(request), intent, note, genuine: !tamper });
}

// ── View ────────────────────────────────────────────────────────────────────

function toView(m) {
  const links = [];
  if (m.links.approve) links.push({ label: 'Approve', href: m.links.approve });
  if (m.links.deny) links.push({ label: 'Deny', href: m.links.deny });
  if (m.links.review) links.push({ label: 'Review in DashClaw', href: m.links.review });
  return {
    id: m.id,
    actionId: m.actionId,
    // Never cleared: DashClaw has no way to change a mail that was sent.
    state: 'pending',
    from: `${m.from} to ${m.to}`,
    title: m.subject,
    lines: String(m.text ?? '').split('\n').map((line) => line.trimEnd()).filter(Boolean),
    code: null,
    footer: `${m.provider === 'sendgrid' ? 'SendGrid' : 'Resend'} message ${m.providerMessageId}`,
    buttons: [],
    links,
    resolvedText: null,
    receivedAt: m.receivedAt,
    clearedAt: null,
    to: m.to,
    provider: m.provider,
  };
}

const emailEmulator = {
  id: ID,
  label: 'Email',
  accent: '#2563eb',

  env(hub) {
    const key = chosenProvider(hub) === 'sendgrid'
      ? { SENDGRID_API_KEY: sendgridKey(hub) }
      : { RESEND_API_KEY: resendKey(hub) };
    return {
      ...key,
      APPROVAL_EMAIL_TO: INBOXES.map((i) => i.address).join(','),
      APPROVAL_EMAIL_FROM: SENDER,
    };
  },

  register(hub) {
    hub.route('POST', '/resend/emails', (req, res) => handleResend(hub, req, res));
    hub.route('POST', '/sendgrid/v3/mail/send', (req, res) => handleSendgrid(hub, req, res));
  },

  snapshot(hub) {
    return {
      messages: st(hub).messages.map(toView),
      inboxes: INBOXES.map(({ key, address }) => ({ key, address })),
      provider: chosenProvider(hub),
    };
  },

  act,
};

export default emailEmulator;
