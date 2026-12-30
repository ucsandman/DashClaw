/**
 * Web Push emulator: a push service, plus the push manager and service worker
 * of one phone.
 *
 * DashClaw side: app/lib/approval-channels/push.ts, public/sw.js.
 *   Subscribe  GET /push/subscription returns this phone's subscription
 *              ({ endpoint, expirationTime, keys: { p256dh, auth } }). The
 *              harness, which holds a signed in DashClaw session, posts it to
 *              /api/push/subscriptions as { subscription }. The hub has no
 *              session, so it cannot do that itself.
 *   Out        POST /push/send/{id}   RFC 8030 push, RFC 8292 VAPID,
 *              RFC 8291 payload encrypted as aes128gcm (RFC 8188)
 *   Back       nothing. A tap on a notification is answered by the service
 *              worker with the person's signed in session
 *              (POST /api/approvals/{actionId}). So act() cannot decide
 *              anything and says so.
 *
 * The endpoint checks what a push service checks: the VAPID token is ES256,
 * verifies under the key in the header, that key is the one the subscription
 * was made with (the pair env() hands out), aud is this endpoint's origin, exp
 * is ahead of now by no more than 24 hours, sub is a mailto: or https: contact
 * (Apple refuses a token without one). TTL must be present.
 *
 * It then goes one step further than a real push service can: it decrypts the
 * body with the phone's private key, as the browser would, and runs what
 * public/sw.js does with the message. A body that does not decrypt is answered
 * 400 so a broken encryption shows up (a real service would answer 201 and the
 * browser would drop the message without a word).
 *
 * The notification tray is the message list. A pending approval push is a
 * pending message. A resolved push for the same action closes it: cleared.
 *
 * act() accepts only two control texts:
 *   'expire-subscription'  every later push to the current endpoint is answered 410 Gone
 *   'renew-subscription'   the phone subscribes again: new endpoint, new keys
 * /_control/reset forgets both and brings the first subscription back.
 */
import crypto from 'node:crypto';
import diagnostics from 'node:diagnostics_channel';

const ID = 'push';
const SEND_PREFIX = '/push/send';
const VAPID_SUBJECT = 'mailto:push-emulator@example.com';
const MAX_VAPID_LIFETIME_SECONDS = 24 * 60 * 60;
/** RFC 8030: a push service may refuse a larger message. The real ones do. */
const MAX_PUSH_BYTES = 4096;
const TAG_BYTES = 16;
const URGENCIES = ['very-low', 'low', 'normal', 'high'];

// The same rules public/sw.js applies to a push message.
const SW_ACTION_ID_RE = /^act_[A-Za-z0-9_-]{1,80}$/;
const SW_APPROVE_URL_RE = /^\/approve(\?focus=act_[A-Za-z0-9_-]{1,80})?$/;

const DRIVE_THROUGH_PAGE = 'A push notification cannot be answered from the emulator. The tap is answered by the '
  + 'service worker with the signed in DashClaw session (POST /api/approvals/<actionId>), so a push decision must be '
  + 'driven through the signed in /approve page. Only the texts "expire-subscription" and "renew-subscription" are accepted here.';

// ── Request bytes ───────────────────────────────────────────────────────────
// The hub hands a handler the body as a UTF-8 string, which destroys an
// encrypted body. Until the hub offers the bytes (req.rawBuffer), they are
// collected here as the request arrives, keyed by the request's header object
// (the one thing the hub passes through untouched).

const rawBodies = new WeakMap();
let tapped = false;

function tapRequestBytes() {
  if (tapped) return;
  tapped = true;
  diagnostics.subscribe('http.server.request.start', ({ request }) => {
    if (request.method !== 'POST' || !String(request.url).startsWith(`${SEND_PREFIX}/`)) return;
    const chunks = [];
    rawBodies.set(request.headers, chunks);
    request.on('data', (chunk) => chunks.push(chunk));
  });
}

function bodyBytes(req) {
  if (Buffer.isBuffer(req.rawBuffer)) return req.rawBuffer;
  const chunks = rawBodies.get(req.headers);
  return chunks ? Buffer.concat(chunks) : null;
}

// ── Keys ────────────────────────────────────────────────────────────────────

const keyCache = new WeakMap();

/** A P-256 key whose private half comes from hub.secret(), so it is stable for the life of the hub. */
function p256(hub, name) {
  const cache = keyCache.get(hub) ?? new Map();
  keyCache.set(hub, cache);
  if (cache.has(name)) return cache.get(name);
  for (let i = 0; ; i += 1) {
    const scalar = Buffer.from(hub.secret(`${name}.${i}`, 32), 'hex');
    const ecdh = crypto.createECDH('prime256v1');
    try {
      ecdh.setPrivateKey(scalar);
    } catch {
      continue; // Not a valid scalar for the curve (about one chance in four billion). Draw again.
    }
    const key = { ecdh, privateKey: scalar, publicKey: ecdh.getPublicKey() };
    cache.set(name, key);
    return key;
  }
}

/** DashClaw's VAPID pair, in the base64url form web-push uses. */
function vapidKeys(hub) {
  const key = p256(hub, 'push.vapid');
  return { publicKey: key.publicKey.toString('base64url'), privateKey: key.privateKey.toString('base64url') };
}

function st(hub) {
  const state = hub.state(ID);
  state.generation ??= 0;
  state.expired ??= [];
  state.inbox ??= [];
  state.counter ??= 0;
  return state;
}

/** The phone's subscription for one generation: its own key pair, auth secret and endpoint. */
function device(hub, generation) {
  const key = p256(hub, `push.device.${generation}`);
  const id = hub.secret(`push.device.${generation}.endpoint`, 16);
  return {
    id,
    key,
    auth: Buffer.from(hub.secret(`push.device.${generation}.auth`, 16), 'hex'),
    endpoint: `${hub.url}${SEND_PREFIX}/${id}`,
  };
}

function subscriptionJson(hub) {
  const current = device(hub, st(hub).generation);
  return {
    endpoint: current.endpoint,
    expirationTime: null,
    keys: { p256dh: current.key.publicKey.toString('base64url'), auth: current.auth.toString('base64url') },
  };
}

// ── VAPID (RFC 8292) ────────────────────────────────────────────────────────

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function decodeJsonPart(part) {
  try {
    const value = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

/** Null when the token is good, otherwise why it is refused. */
function vapidProblem(hub, header, audience) {
  const match = /^vapid\s+(.+)$/i.exec(header.trim());
  if (!match) return 'the Authorization scheme is not vapid';
  const params = {};
  for (const piece of match[1].split(',')) {
    const pair = /^\s*([a-z]+)\s*=\s*"?([A-Za-z0-9._-]+)"?\s*$/i.exec(piece);
    if (pair) params[pair[1].toLowerCase()] = pair[2];
  }
  if (!params.t || !params.k) return 'the vapid credential needs both t and k';

  const presentedKey = Buffer.from(params.k, 'base64url');
  if (presentedKey.length !== 65 || presentedKey[0] !== 0x04) return 'k is not an uncompressed P-256 public key';
  const issued = p256(hub, 'push.vapid').publicKey;
  if (!crypto.timingSafeEqual(presentedKey, issued)) return 'k is not the application server key this subscription was created with';

  const parts = params.t.split('.');
  if (parts.length !== 3) return 't is not a signed JWT';
  const header64 = parts[0];
  const claims64 = parts[1];
  const jwtHeader = decodeJsonPart(header64);
  if (!jwtHeader || jwtHeader.alg !== 'ES256') return 'the JWT is not signed with ES256';
  const signature = Buffer.from(parts[2], 'base64url');
  if (signature.length !== 64) return 'the JWT signature is not a 64 byte ES256 signature';
  const publicKey = crypto.createPublicKey({
    format: 'jwk',
    key: {
      kty: 'EC', crv: 'P-256',
      x: presentedKey.subarray(1, 33).toString('base64url'),
      y: presentedKey.subarray(33).toString('base64url'),
    },
  });
  const signed = Buffer.from(`${header64}.${claims64}`, 'ascii');
  if (!crypto.verify('sha256', signed, { key: publicKey, dsaEncoding: 'ieee-p1363' }, signature)) {
    return 'the JWT signature does not verify under k';
  }

  const claims = decodeJsonPart(claims64);
  if (!claims) return 'the JWT claims are not a JSON object';
  if (claims.aud !== audience) return `aud must be ${audience}`;
  const now = Math.floor(Date.now() / 1000);
  if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp)) return 'exp is missing';
  if (claims.exp <= now) return 'the token has expired';
  if (claims.exp > now + MAX_VAPID_LIFETIME_SECONDS) return 'exp is more than 24 hours ahead';
  if (typeof claims.sub !== 'string' || !/^(mailto:\S+@\S+|https:\/\/\S+)$/i.test(claims.sub)) {
    return 'sub must be a mailto: or https: contact';
  }
  return null;
}

// ── Payload (RFC 8291 over RFC 8188 aes128gcm) ──────────────────────────────

function hkdf(ikm, salt, info, length) {
  return Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, length));
}

function decryptPayload(current, body) {
  // Header: salt (16) | record size (4) | key id length (1) | key id: the sender's public key.
  if (body.length < 21) throw new Error('shorter than an aes128gcm header');
  const salt = body.subarray(0, 16);
  const recordSize = body.readUInt32BE(16);
  const keyIdLength = body.readUInt8(20);
  const senderPublic = body.subarray(21, 21 + keyIdLength);
  if (keyIdLength !== 65 || senderPublic.length !== 65 || senderPublic[0] !== 0x04) {
    throw new Error('the key id is not an uncompressed P-256 public key');
  }
  if (recordSize < TAG_BYTES + 2) throw new Error('record size too small');
  const ciphertext = body.subarray(21 + keyIdLength);
  if (ciphertext.length < TAG_BYTES + 1) throw new Error('no encrypted record');

  const shared = current.key.ecdh.computeSecret(senderPublic);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'ascii'), current.key.publicKey, senderPublic]);
  const ikm = hkdf(shared, current.auth, keyInfo, 32);
  const contentKey = hkdf(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'ascii'), 16);
  const baseNonce = hkdf(ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'ascii'), 12);

  const out = [];
  for (let offset = 0, sequence = 0; offset < ciphertext.length; offset += recordSize, sequence += 1) {
    const record = ciphertext.subarray(offset, Math.min(offset + recordSize, ciphertext.length));
    if (record.length <= TAG_BYTES) throw new Error('truncated record');
    const nonce = Buffer.from(baseNonce);
    nonce.writeUInt32BE((nonce.readUInt32BE(8) ^ sequence) >>> 0, 8);
    const decipher = crypto.createDecipheriv('aes-128-gcm', contentKey, nonce);
    decipher.setAuthTag(record.subarray(record.length - TAG_BYTES));
    const plain = Buffer.concat([decipher.update(record.subarray(0, record.length - TAG_BYTES)), decipher.final()]);
    // Padding: one delimiter byte (2 on the last record, 1 on the others), then zeros.
    let end = plain.length;
    while (end > 0 && plain[end - 1] === 0) end -= 1;
    const isLast = offset + recordSize >= ciphertext.length;
    if (end === 0 || plain[end - 1] !== (isLast ? 2 : 1)) throw new Error('bad padding delimiter');
    out.push(plain.subarray(0, end - 1));
  }
  return Buffer.concat(out);
}

// ── The service worker (public/sw.js) ───────────────────────────────────────

function notificationTag(actionId) {
  return `dashclaw-approval-${actionId}`;
}

function showApproval(hub, state, message) {
  const answerable = message.answerable === true && SW_ACTION_ID_RE.test(message.actionId);
  let actions = [{ action: 'review', title: 'Review' }];
  if (answerable) {
    actions = [
      message.irreversible === false ? { action: 'approve', title: 'Approve' } : { action: 'review', title: 'Review' },
      { action: 'deny', title: 'Deny' },
    ];
  }
  const tag = notificationTag(message.actionId);
  // Same tag: the new notification takes the place of the one that is showing.
  state.messages = state.messages.filter((n) => !(n.tag === tag && n.state === 'pending'));
  state.counter += 1;
  const notification = {
    id: `ntf_${state.counter}`,
    tag,
    actionId: message.actionId,
    state: 'pending',
    title: typeof message.title === 'string' && message.title ? message.title : 'DashClaw approval needed',
    body: typeof message.body === 'string' ? message.body : '',
    actions,
    data: {
      actionId: answerable ? message.actionId : null,
      url: typeof message.url === 'string' && SW_APPROVE_URL_RE.test(message.url) ? message.url : '/approve',
    },
    receivedAt: Date.now(),
    clearedAt: null,
    resolvedText: null,
  };
  state.messages.push(notification);
  hub.record(ID, 'delivered', { actionId: notification.actionId, messageId: notification.id });
}

function clearApproval(hub, state, message) {
  const tag = notificationTag(message.actionId);
  const open = state.messages.filter((n) => n.tag === tag && n.state === 'pending');
  if (open.length === 0) {
    hub.record(ID, 'info', { actionId: message.actionId, note: 'resolved push arrived with no open notification to close' });
    return;
  }
  for (const notification of open) {
    notification.state = 'cleared';
    notification.clearedAt = Date.now();
    notification.resolvedText = typeof message.text === 'string' && message.text ? message.text : 'This approval was answered.';
    hub.record(ID, 'cleared', { actionId: notification.actionId, messageId: notification.id });
  }
}

function onPush(hub, state, plaintext) {
  let message = null;
  try {
    message = JSON.parse(plaintext.toString('utf8'));
  } catch {
    hub.record(ID, 'info', { note: 'push decrypted but is not JSON: the service worker shows nothing' });
    return;
  }
  if (!isRecord(message) || typeof message.actionId !== 'string' || !message.actionId) {
    hub.record(ID, 'info', { note: 'push has no actionId: the service worker shows nothing' });
    return;
  }
  if (message.type === 'approval') showApproval(hub, state, message);
  else if (message.type === 'resolved') clearApproval(hub, state, message);
  else hub.record(ID, 'info', { actionId: message.actionId, note: `push type ${String(message.type)} is ignored by the service worker` });
}

// ── The push endpoint (RFC 8030) ────────────────────────────────────────────

function refuse(res, code, error, message) {
  return res.json(code, { code, error, message });
}

function handlePush(hub, req, res) {
  const state = st(hub);
  const current = device(hub, state.generation);
  const id = req.params.id;
  const replaced = Array.from({ length: state.generation }, (_, g) => device(hub, g).id);
  if (state.expired.includes(id) || replaced.includes(id)) {
    return refuse(res, 410, 'Gone', 'This subscription has expired or was unsubscribed.');
  }
  if (id !== current.id) return refuse(res, 404, 'Not Found', 'No such subscription.');

  const authorization = req.headers.authorization;
  if (!authorization) return refuse(res, 401, 'Unauthorized', 'This subscription requires a VAPID Authorization header.');
  const problem = vapidProblem(hub, String(authorization), hub.url);
  if (problem) return refuse(res, 403, 'Forbidden', `VAPID token refused: ${problem}.`);

  const ttl = req.headers.ttl;
  if (typeof ttl !== 'string' || !/^\d+$/.test(ttl.trim())) {
    return refuse(res, 400, 'Bad Request', 'A TTL header with a whole number of seconds is required.');
  }
  const urgency = req.headers.urgency;
  if (urgency !== undefined && !URGENCIES.includes(String(urgency).toLowerCase())) {
    return refuse(res, 400, 'Bad Request', 'Urgency must be very-low, low, normal or high.');
  }
  const topic = req.headers.topic;
  if (topic !== undefined && !/^[A-Za-z0-9_-]{1,32}$/.test(String(topic))) {
    return refuse(res, 400, 'Bad Request', 'Topic must be at most 32 characters from the URL safe base64 alphabet.');
  }

  const body = bodyBytes(req);
  if (!body) return res.json(500, { error: 'emulator error', message: 'the request bytes were not captured' });
  if (body.length > MAX_PUSH_BYTES) return refuse(res, 413, 'Payload Too Large', `A push message may be at most ${MAX_PUSH_BYTES} bytes.`);

  const accepted = () => res.send(201, '', { location: `${hub.url}/push/message/${crypto.randomBytes(12).toString('base64url')}`, ttl: ttl.trim() });
  if (body.length === 0) {
    hub.record(ID, 'info', { note: 'push with no payload: the service worker shows nothing' });
    return accepted();
  }
  if (String(req.headers['content-encoding'] ?? '').toLowerCase() !== 'aes128gcm') {
    return refuse(res, 400, 'Bad Request', 'Content-Encoding must be aes128gcm.');
  }
  let plaintext;
  try {
    plaintext = decryptPayload(current, body);
  } catch (err) {
    return refuse(res, 400, 'Bad Request', `The body does not decrypt with this subscription's keys (${err?.message || 'error'}).`);
  }
  state.inbox.push({ seq: state.inbox.length + 1, at: Date.now(), data: plaintext.toString('utf8') });
  hub.keepReceived?.(ID, plaintext.toString('utf8'));
  onPush(hub, state, plaintext);
  return accepted();
}

// ── View ────────────────────────────────────────────────────────────────────

const DECISIONS = { approve: 'allow', deny: 'deny' };
const STYLES = { approve: 'primary', deny: 'danger', review: 'default' };

function toView(hub, n) {
  const page = `${hub.dashclawUrl}${n.data.url}`;
  return {
    id: n.id,
    actionId: n.actionId,
    state: n.state,
    from: 'DashClaw notification',
    title: n.title,
    lines: n.body.split('\n').filter(Boolean),
    code: null,
    footer: 'Answered only through the signed in DashClaw page or its service worker',
    // What the notification offers. Tapping one here explains why the emulator cannot answer.
    buttons: n.actions.map((a) => {
      const decision = DECISIONS[a.action] ?? null;
      return {
        label: a.title,
        decision,
        style: STYLES[a.action] ?? 'default',
        action: a.action,
        ...(decision && n.data.actionId
          ? {
            request: {
              method: 'POST', path: `/api/approvals/${n.data.actionId}`, auth: 'signed in session',
              body: { decision, via: 'push', reasoning: 'Answered from the phone notification' },
            },
          }
          : { opens: page }),
      };
    }),
    links: [{ label: 'Open approval page', href: page }],
    resolvedText: n.resolvedText,
    receivedAt: n.receivedAt,
    clearedAt: n.clearedAt,
    tag: n.tag,
  };
}

async function act(hub, input = {}) {
  const state = st(hub);
  const text = typeof input.text === 'string' ? input.text.trim().toLowerCase() : '';
  if (text === 'expire-subscription') {
    const current = device(hub, state.generation);
    if (!state.expired.includes(current.id)) state.expired.push(current.id);
    hub.record(ID, 'info', { note: 'subscription expired on request' });
    return { status: 200, body: '', reply: 'Subscription expired. The next push to it is answered 410 Gone.' };
  }
  if (text === 'renew-subscription') {
    state.generation += 1;
    hub.record(ID, 'info', { note: 'the phone subscribed again' });
    return { status: 200, body: JSON.stringify(subscriptionJson(hub)), reply: 'New subscription. Fetch /push/subscription and register it with DashClaw.' };
  }
  throw new Error(DRIVE_THROUGH_PAGE);
}

const pushEmulator = {
  id: ID,
  label: 'Phone notification',
  accent: '#f97316',

  env(hub) {
    const keys = vapidKeys(hub);
    return { VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey, VAPID_SUBJECT };
  },

  register(hub) {
    tapRequestBytes();
    hub.route('GET', '/push/subscription', (req, res) => res.json(200, subscriptionJson(hub)));
    hub.route('POST', `${SEND_PREFIX}/:id`, (req, res) => handlePush(hub, req, res));
    // The decrypted messages as the phone's browser would hand them to the
    // service worker. push-service-worker.mjs feeds them to the real one.
    hub.route('GET', '/push/inbox', (req, res) => res.json(200, { messages: st(hub).inbox }));
  },

  /** Nothing to do without a session. Says where the subscription is. */
  prepare(hub) {
    return {
      subscription: `${hub.url}/push/subscription`,
      note: 'POST that JSON as { subscription } to /api/push/subscriptions with a signed in admin session.',
    };
  },

  snapshot(hub) {
    const state = st(hub);
    const current = device(hub, state.generation);
    return {
      messages: state.messages.map((n) => toView(hub, n)),
      subscription: { endpoint: current.endpoint, expired: state.expired.includes(current.id) },
    };
  },

  act,
};

export default pushEmulator;
