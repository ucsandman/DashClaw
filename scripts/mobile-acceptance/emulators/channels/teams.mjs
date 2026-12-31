/**
 * Microsoft Teams emulator (Bot Framework, personal chats only).
 *
 * The provider side of the wire that app/lib/approval-channels/teams.ts talks to:
 *
 *   Sign in       POST /teams/login/<tenant>/oauth2/v2.0/token, client credentials, Entra error shapes.
 *   Signing keys  GET /teams/botframework/.well-known/openidconfiguration and the key set it names.
 *   Connector     <hub>/teams/amer/ is the serviceUrl. POST, PUT and DELETE an activity, GET members.
 *                 Every call needs the bearer token the sign in endpoint issued.
 *   Inbound       POST <DashClaw>/api/approval-channels/teams with a Bot Framework activity and an
 *                 RS256 JWT (iss https://api.botframework.com, aud the app id, serviceurl claim).
 *
 * The tenant has two approvers (Ann and Bo) and one person who is not an
 * approver (Mallory). Each has their own 1:1 chat with the bot. prepare()
 * performs the install each of them would do by adding the bot in Teams.
 *
 * act() input beyond the shared contract:
 *   as      'intruder' (Mallory, from her own chat, sending the token of the targeted card),
 *           or a person key ('ann', 'bo', 'mallory'). Default is the owner of the targeted card.
 *   tamper  'bad_signature' (a key that is not in the key set, under the real key id)
 *           'stale' (a JWT that expired two hours ago)
 *           'replay'
 *           'unendorsed_key' (a real Bot Framework key that is not endorsed for Teams)
 */
import crypto from 'node:crypto';

const ID = 'teams';
const LOGIN = '/teams/login';
const OPENID_PATH = '/teams/botframework/.well-known/openidconfiguration';
const JWKS_PATH = '/teams/botframework/.well-known/keys';
const CONNECTOR = '/teams/amer';
const CALLBACK_PATH = '/api/approval-channels/teams';
const TOKEN_ISSUER = 'https://api.botframework.com';
const BOT_SCOPE = 'https://api.botframework.com/.default';
const ADAPTIVE_CARD = 'application/vnd.microsoft.card.adaptive';
/** Teams refuses a message whose payload is larger than about 28 KB. */
const MAX_ACTIVITY_BYTES = 28 * 1024;
const ACTION_ID_RE = /act_[A-Za-z0-9_-]{1,80}/;
const TAMPER_MODES = ['bad_signature', 'stale', 'replay', 'unendorsed_key'];
const SIGNING_KEYS = ['botframework', 'other-channel', 'rogue'];

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const b64u = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

// ── Tenant (stable for the life of the hub process) ─────────────────────────

function tenant(hub) {
  const guid = (name) => {
    const h = hub.secret(`teams:${name}`, 16);
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
  };
  const appId = guid('app-id');
  const person = (key, name, approver) => ({
    key,
    name,
    approver,
    aadObjectId: guid(`person:${key}`),
    id: `29:1${hub.secret(`teams:mri:${key}`, 24)}`,
    conversationId: `a:1${hub.secret(`teams:chat:${key}`, 24)}`,
    email: `${key}@contoso.example`,
  });
  return {
    appId,
    appPassword: hub.secret('teams:app-password', 20),
    tenantId: guid('tenant-id'),
    // Teams hands out the service URL with a trailing slash.
    serviceUrl: `${hub.url}${CONNECTOR}/`,
    bot: { id: `28:${appId}`, name: 'DashClaw' },
    people: [
      person('ann', 'Ann Approver', true),
      person('bo', 'Bo Approver', true),
      person('mallory', 'Mallory Member', false),
    ],
  };
}

function stateOf(hub) {
  const st = hub.state(ID);
  st.lastCallbacks ??= new Map();
  return st;
}

/**
 * What a reset must not forget: DashClaw keeps the signing keys it fetched and
 * the chats it stored, so the keys, the installs and the id clock live here.
 */
const durable = new WeakMap();
function durableOf(hub) {
  if (!durable.has(hub)) durable.set(hub, { keys: new Map(), installed: new Set(), memberQueries: new Map(), clock: 0 });
  return durable.get(hub);
}

function storeKey(d, name, publicKey, privateKey) {
  if (d.keys.has(name)) return;
  const { n, e } = publicKey.export({ format: 'jwk' });
  // RFC 7638 thumbprint, so the key id is a function of the key.
  const kid = crypto.createHash('sha256').update(JSON.stringify({ e, kty: 'RSA', n })).digest('base64url');
  d.keys.set(name, { privateKey, jwk: { kty: 'RSA', use: 'sig', kid, x5t: kid, n, e } });
}

function signingKey(hub, name) {
  const d = durableOf(hub);
  if (!d.keys.has(name)) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    storeKey(d, name, publicKey, privateKey);
  }
  return d.keys.get(name);
}

/** Teams activity ids are millisecond timestamps. This clock never repeats. */
function nextActivityId(hub) {
  const d = durableOf(hub);
  d.clock = Math.max(Date.now(), d.clock + 1);
  return String(d.clock);
}

// ── Sign in (Entra client credentials) ──────────────────────────────────────

function aadError(res, status, error, code, description) {
  const stamp = new Date().toISOString().replace('T', ' ').replace(/\.\d+Z$/, 'Z');
  const traceId = crypto.randomUUID();
  const correlationId = crypto.randomUUID();
  return res.json(status, {
    error,
    error_description: `AADSTS${code}: ${description} Trace ID: ${traceId} Correlation ID: ${correlationId} Timestamp: ${stamp}`,
    error_codes: [code],
    timestamp: stamp,
    trace_id: traceId,
    correlation_id: correlationId,
    error_uri: `https://login.microsoftonline.com/error?code=${code}`,
  });
}

function sameSecret(given, expected) {
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * The bot's access token. Entra signs these with its own RSA key and the bot
 * never reads them, so an HMAC is enough here. It verifies without stored
 * state, which keeps a token DashClaw has cached valid across a hub reset.
 */
function issueAccessToken(hub, t) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64u({ typ: 'JWT', alg: 'HS256' });
  const body = b64u({
    aud: TOKEN_ISSUER, iss: `https://sts.windows.net/${t.tenantId}/`, iat: now, nbf: now, exp: now + 3599,
    appid: t.appId, tid: t.tenantId, ver: '1.0',
  });
  const mac = crypto.createHmac('sha256', hub.secret('teams:access-token-key')).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${mac}`;
}

function accessTokenValid(hub, t, token) {
  const [head, body, mac, extra] = String(token).split('.');
  if (!head || !body || !mac || extra !== undefined) return false;
  const expected = crypto.createHmac('sha256', hub.secret('teams:access-token-key')).update(`${head}.${body}`).digest('base64url');
  if (!sameSecret(mac, expected)) return false;
  try {
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return claims.appid === t.appId && claims.aud === TOKEN_ISSUER && claims.exp > Date.now() / 1000;
  } catch {
    return false;
  }
}

function handleToken(hub, req, res) {
  const t = tenant(hub);
  const type = String(req.headers['content-type'] ?? '').toLowerCase();
  const form = type.startsWith('application/x-www-form-urlencoded') ? req.form() : new URLSearchParams();
  const missing = (name) => aadError(res, 400, 'invalid_request', 900144, `The request body must contain the following parameter: '${name}'.`);

  if (req.params.tenant.toLowerCase() !== t.tenantId) {
    return aadError(res, 400, 'invalid_request', 90002,
      `Tenant '${req.params.tenant}' not found. Check to make sure you have the correct tenant ID and are signing into the correct cloud.`);
  }
  const grant = form.get('grant_type');
  if (!grant) return missing('grant_type');
  if (grant !== 'client_credentials') {
    return aadError(res, 400, 'unsupported_grant_type', 70003, `The app requested an unsupported grant type '${grant}'.`);
  }
  const clientId = form.get('client_id');
  if (!clientId) return missing('client_id');
  if (clientId.toLowerCase() !== t.appId) {
    // Entra answers 400 for an app it does not know and 401 for a wrong secret.
    return aadError(res, 400, 'unauthorized_client', 700016,
      `Application with identifier '${clientId}' was not found in the directory '${t.tenantId}'.`);
  }
  const secret = form.get('client_secret');
  if (!secret) {
    return aadError(res, 401, 'invalid_client', 7000216,
      "'client_assertion', 'client_secret' or 'request' is required for the 'client_credentials' grant type.");
  }
  if (!sameSecret(secret, t.appPassword)) {
    return aadError(res, 401, 'invalid_client', 7000215,
      `Invalid client secret provided. Ensure the secret being sent in the request is the client secret value, not the client secret ID, for a secret added to app '${t.appId}'.`);
  }
  const scope = form.get('scope');
  if (!scope) return aadError(res, 400, 'invalid_request', 90014, "The required field 'scope' is missing from the credential.");
  if (scope !== BOT_SCOPE) {
    return aadError(res, 400, 'invalid_scope', 1002012,
      `The provided value for scope ${scope} is not valid. Client credential flows must have a scope value with /.default suffixed to the resource identifier (application ID URI).`);
  }
  return res.json(200, { token_type: 'Bearer', expires_in: 3599, ext_expires_in: 3599, access_token: issueAccessToken(hub, t) });
}

// ── Adaptive cards ──────────────────────────────────────────────────────────

function cardOf(activity) {
  const attachment = (Array.isArray(activity?.attachments) ? activity.attachments : [])
    .find((a) => a?.contentType === ADAPTIVE_CARD && isObject(a.content));
  return attachment ? attachment.content : null;
}

const submitActions = (card) => (Array.isArray(card?.actions) ? card.actions : []).filter((a) => a?.type === 'Action.Submit');

/** The decision a person would read off a button. The label decides, the style is the fallback. */
function decisionOf(action) {
  const label = String(action.title ?? '').toLowerCase();
  if (/\b(approve|allow|accept)\b/.test(label)) return 'allow';
  if (/\b(deny|reject|decline)\b/.test(label)) return 'deny';
  if (action.style === 'positive') return 'allow';
  if (action.style === 'destructive') return 'deny';
  return null;
}

/** Every TextBlock and FactSet in reading order, containers included. */
function cardElements(node, out = []) {
  if (Array.isArray(node)) node.forEach((child) => cardElements(child, out));
  else if (isObject(node)) {
    if (node.type === 'TextBlock' || node.type === 'FactSet') out.push(node);
    cardElements(node.body, out);
    cardElements(node.items, out);
    cardElements(node.columns, out);
  }
  return out;
}

function findActionId(activity) {
  const texts = cardElements(cardOf(activity)).filter((el) => el.type === 'TextBlock').map((el) => String(el.text ?? '').trim());
  const exact = texts.findLast((text) => new RegExp(`^${ACTION_ID_RE.source}$`).test(text));
  return exact ?? (ACTION_ID_RE.exec(JSON.stringify(activity)) ?? [null])[0];
}

// ── Bot Connector ───────────────────────────────────────────────────────────

const connectorError = (res, status, code, message) => res.json(status, { error: { code, message } });

/** Authenticate a connector call and find the chat it names. Answers and returns null when refused. */
function connectorGate(hub, req, res) {
  const t = tenant(hub);
  const bearer = /^Bearer\s+(\S+)\s*$/i.exec(String(req.headers.authorization ?? ''))?.[1];
  if (!bearer || !accessTokenValid(hub, t, bearer)) {
    res.json(401, { message: 'Authorization has been denied for this request.' });
    return null;
  }
  const person = t.people.find((p) => p.conversationId === req.params.conversationId);
  if (!person) {
    connectorError(res, 404, 'ConversationNotFound', 'Conversation not found.');
    return null;
  }
  if (!durableOf(hub).installed.has(person.conversationId)) {
    connectorError(res, 403, 'BotNotInConversationRoster', 'The bot is not part of the conversation roster.');
    return null;
  }
  return { t, person };
}

/** Parse and check an outgoing activity. Answers and returns null when Teams would refuse it. */
function readActivity(req, res) {
  const type = String(req.headers['content-type'] ?? '').toLowerCase();
  if (!type.startsWith('application/json')) {
    res.json(415, { message: `The request entity's media type '${type.split(';')[0] || 'none'}' is not supported for this resource.` });
    return null;
  }
  if (Buffer.byteLength(req.rawBody, 'utf8') > MAX_ACTIVITY_BYTES) {
    connectorError(res, 413, 'MessageSizeTooBig', 'Message size too large.');
    return null;
  }
  let activity;
  try { activity = JSON.parse(req.rawBody); } catch { activity = null; }
  if (!isObject(activity) || typeof activity.type !== 'string') {
    connectorError(res, 400, 'BadSyntax', 'Invalid or missing activity in request');
    return null;
  }
  if (activity.type !== 'message') {
    connectorError(res, 400, 'BadArgument', `Activity type '${activity.type}' cannot be sent to a Teams chat by this emulator`);
    return null;
  }
  const attachments = activity.attachments ?? [];
  if (!Array.isArray(attachments)) {
    connectorError(res, 400, 'BadSyntax', 'Invalid or missing activity in request');
    return null;
  }
  if (attachments.length === 0 && !(typeof activity.text === 'string' && activity.text.trim())) {
    connectorError(res, 400, 'BadArgument', 'Activity must include non empty text and/or attachments');
    return null;
  }
  for (const attachment of attachments) {
    if (!isObject(attachment) || typeof attachment.contentType !== 'string') {
      connectorError(res, 400, 'BadArgument', 'Unknown attachment type');
      return null;
    }
    if (attachment.contentType === ADAPTIVE_CARD && !(isObject(attachment.content) && attachment.content.type === 'AdaptiveCard')) {
      connectorError(res, 400, 'BadArgument', 'The adaptive card attachment has no AdaptiveCard content');
      return null;
    }
  }
  return activity;
}

function asksForDecision(activity) {
  return submitActions(cardOf(activity)).some((action) => decisionOf(action));
}

function handleSend(hub, req, res) {
  const gate = connectorGate(hub, req, res);
  if (!gate) return undefined;
  const activity = readActivity(req, res);
  if (!activity) return undefined;

  const message = {
    id: nextActivityId(hub),
    conversationId: gate.person.conversationId,
    owner: gate.person.key,
    activity,
    actionId: findActionId(activity),
    state: asksForDecision(activity) ? 'pending' : 'info',
    receivedAt: Date.now(),
    clearedAt: null,
    resolvedText: null,
  };
  stateOf(hub).messages.push(message);
  const detail = { actionId: message.actionId, messageId: message.id, conversationId: message.conversationId, owner: message.owner };
  if (message.state === 'pending') {
    hub.record(ID, 'delivered', detail);
    if (!message.actionId) hub.record(ID, 'info', { ...detail, warning: 'approval card carries no action id (act_...)' });
  } else {
    hub.record(ID, 'info', { ...detail, note: 'message without decision buttons' });
  }
  return res.json(201, { id: message.id });
}

function findStored(hub, gate, req, res) {
  const message = stateOf(hub).messages
    .find((m) => m.id === req.params.activityId && m.conversationId === gate.person.conversationId && !m.deleted);
  if (!message) connectorError(res, 404, 'NotFound', 'Message not found');
  return message ?? null;
}

function markCleared(hub, message) {
  if (message.state === 'cleared') return;
  message.state = 'cleared';
  message.clearedAt = Date.now();
  hub.record(ID, 'cleared', {
    actionId: message.actionId, messageId: message.id, conversationId: message.conversationId, owner: message.owner,
  });
}

function handleUpdate(hub, req, res) {
  const gate = connectorGate(hub, req, res);
  if (!gate) return undefined;
  const activity = readActivity(req, res);
  if (!activity) return undefined;
  const message = findStored(hub, gate, req, res);
  if (!message) return undefined;

  message.activity = activity;
  if (asksForDecision(activity)) {
    hub.record(ID, 'info', { actionId: message.actionId, messageId: message.id, owner: message.owner, note: 'card updated, buttons kept' });
  } else {
    markCleared(hub, message);
  }
  return res.json(200, { id: message.id });
}

function handleDelete(hub, req, res) {
  const gate = connectorGate(hub, req, res);
  if (!gate) return undefined;
  const message = findStored(hub, gate, req, res);
  if (!message) return undefined;
  message.deleted = true;
  message.resolvedText = 'This message was deleted.';
  markCleared(hub, message);
  return res.json(200, {});
}

function memberOf(t, person) {
  const [givenName, ...rest] = person.name.split(' ');
  return {
    id: person.id,
    name: person.name,
    objectId: person.aadObjectId,
    aadObjectId: person.aadObjectId,
    givenName,
    surname: rest.join(' '),
    email: person.email,
    userPrincipalName: person.email,
    tenantId: t.tenantId,
    userRole: 'user',
  };
}

/** The roster of a 1:1 chat is the one person in it. The bot itself is never listed. */
function handleMembers(hub, req, res, paged) {
  const gate = connectorGate(hub, req, res);
  if (!gate) return undefined;
  const d = durableOf(hub);
  d.memberQueries.set(gate.person.conversationId, (d.memberQueries.get(gate.person.conversationId) ?? 0) + 1);
  const members = [memberOf(gate.t, gate.person)];
  return res.json(200, paged ? { members } : members);
}

// ── Phone view ──────────────────────────────────────────────────────────────

function viewOf(t, message) {
  const owner = t.people.find((p) => p.key === message.owner);
  const card = message.deleted ? null : cardOf(message.activity);
  const elements = cardElements(card);
  const textBlocks = elements.filter((el) => el.type === 'TextBlock' && typeof el.text === 'string');
  const heading = textBlocks.find((el) => el.weight === 'bolder') ?? textBlocks[0] ?? null;
  const lines = [];
  let code = null;
  let footer = null;
  for (const el of elements) {
    if (el === heading) continue;
    if (el.type === 'FactSet') {
      for (const fact of Array.isArray(el.facts) ? el.facts : []) lines.push(`${fact?.title ?? ''}: ${fact?.value ?? ''}`);
    } else if (typeof el.text !== 'string') {
      continue;
    } else if (el.fontType === 'monospace' && code === null) {
      code = el.text;
    } else if (el.isSubtle && new RegExp(`^${ACTION_ID_RE.source}$`).test(el.text.trim())) {
      footer = el.text.trim();
    } else {
      lines.push(el.text);
    }
  }
  if (!card && typeof message.activity.text === 'string' && !message.deleted) lines.push(message.activity.text);

  const actions = Array.isArray(card?.actions) ? card.actions : [];
  const cleared = message.state === 'cleared';
  return {
    id: message.id,
    actionId: message.actionId,
    state: message.state,
    from: `${owner?.name ?? 'Unknown'}'s chat with ${t.bot.name}`,
    title: cleared ? null : (heading?.text ?? null),
    lines,
    code,
    footer,
    buttons: submitActions(card)
      .map((action) => ({ action, decision: decisionOf(action) }))
      .filter((b) => b.decision)
      .map(({ action, decision }) => ({
        label: String(action.title ?? decision),
        decision,
        style: decision === 'allow' ? 'primary' : action.style === 'destructive' ? 'danger' : 'default',
      })),
    links: actions
      .filter((a) => a?.type === 'Action.OpenUrl' && typeof a.url === 'string')
      .map((a) => ({ label: String(a.title ?? 'Open'), href: a.url })),
    resolvedText: cleared ? (message.resolvedText ?? heading?.text ?? 'Updated') : null,
    receivedAt: message.receivedAt,
    clearedAt: message.clearedAt,
    // Whose chat this card sits in, for a harness that wants to tell Ann's card from Bo's.
    owner: message.owner,
    conversationId: message.conversationId,
  };
}

// ── Inbound activities (what Teams sends DashClaw) ──────────────────────────

/** A Bot Framework token as the channel service signs it. */
function botFrameworkJwt(hub, t, tamper) {
  const now = Math.floor(Date.now() / 1000);
  const trusted = signingKey(hub, tamper === 'unendorsed_key' ? 'other-channel' : 'botframework');
  // A forger does not hold the private key but can copy the real key id.
  const signer = tamper === 'bad_signature' ? signingKey(hub, 'rogue') : trusted;
  const stale = tamper === 'stale';
  const header = { alg: 'RS256', kid: trusted.jwk.kid, typ: 'JWT', x5t: trusted.jwk.kid };
  const claims = {
    serviceurl: t.serviceUrl,
    nbf: stale ? now - 3 * 60 * 60 : now,
    exp: stale ? now - 2 * 60 * 60 : now + 60 * 60,
    iss: TOKEN_ISSUER,
    aud: t.appId,
  };
  const signingInput = `${b64u(header)}.${b64u(claims)}`;
  const signature = crypto.sign('RSA-SHA256', Buffer.from(signingInput), signer.privateKey).toString('base64url');
  return `${signingInput}.${signature}`;
}

function inboundActivity(hub, t, person, fields) {
  const now = new Date();
  return {
    ...fields,
    id: fields.id ?? nextActivityId(hub),
    timestamp: now.toISOString(),
    localTimestamp: now.toISOString(),
    channelId: 'msteams',
    serviceUrl: t.serviceUrl,
    from: { id: person.id, name: person.name, aadObjectId: person.aadObjectId },
    conversation: { conversationType: 'personal', tenantId: t.tenantId, id: person.conversationId },
    recipient: { id: t.bot.id, name: t.bot.name },
    entities: [{ locale: 'en-US', country: 'US', platform: 'Android', timezone: 'America/Los_Angeles', type: 'clientInfo' }],
    channelData: { tenant: { id: t.tenantId }, ...(fields.channelData ?? {}) },
    locale: 'en-US',
  };
}

function inboundRequest(hub, t, activity, tamper) {
  return {
    method: 'POST',
    path: CALLBACK_PATH,
    headers: {
      Authorization: `Bearer ${botFrameworkJwt(hub, t, tamper)}`,
      'Content-Type': 'application/json; charset=utf-8',
      'User-Agent': 'Microsoft-SkypeBotApi (Microsoft-BotFramework/3.0)',
    },
    body: JSON.stringify(activity),
  };
}

const send = (hub, request) => hub.callDashclaw(ID, request.path, { method: request.method, headers: request.headers, body: request.body });

/**
 * The install a person performs by adding the bot to their personal chat.
 * Teams sends a conversationUpdate naming the bot, then an installationUpdate.
 * Mallory installs it too: anyone in the tenant can, and DashClaw must not
 * start sending her cards because of it.
 */
async function prepare(hub) {
  const t = tenant(hub);
  const d = durableOf(hub);
  const installed = [];
  const refused = [];
  for (const person of t.people) {
    d.installed.add(person.conversationId);
    const queriesBefore = d.memberQueries.get(person.conversationId) ?? 0;
    const activities = [
      inboundActivity(hub, t, person, { type: 'conversationUpdate', id: `f:${crypto.randomUUID()}`, membersAdded: [{ id: t.bot.id }] }),
      inboundActivity(hub, t, person, {
        type: 'installationUpdate', id: `f:${crypto.randomUUID()}`, action: 'add',
        channelData: { settings: { selectedChannel: { id: person.conversationId } }, source: { name: 'message' } },
      }),
    ];
    const statuses = [];
    // One at a time: Teams sends them in this order, and DashClaw stores a chat with a read then a write.
    for (const activity of activities) statuses.push((await send(hub, inboundRequest(hub, t, activity, null))).status);
    const accepted = statuses.every((status) => status >= 200 && status < 300);
    if (person.approver && !accepted) refused.push(`${person.name} (HTTP ${statuses.join(', ')})`);
    installed.push({
      person: person.key,
      approver: person.approver,
      aadObjectId: person.aadObjectId,
      conversationId: person.conversationId,
      statuses,
      // DashClaw is expected to confirm an approver's chat by asking for its members.
      membersQueried: (d.memberQueries.get(person.conversationId) ?? 0) > queriesBefore,
    });
    hub.record(ID, 'info', { note: `bot installed in ${person.name}'s chat`, statuses });
  }
  if (refused.length > 0) throw new Error(`DashClaw refused the Teams install for ${refused.join(' and ')}`);
  return { serviceUrl: t.serviceUrl, installed };
}

function personFor(t, as) {
  if (as === undefined || as === null || as === '') return null;
  if (as === 'intruder') return t.people.find((p) => !p.approver);
  const person = t.people.find((p) => p.key === as || p.aadObjectId === as);
  if (!person) throw new Error(`Teams has no person "${as}". Use 'intruder', ${t.people.map((p) => `'${p.key}'`).join(' or ')}`);
  return person;
}

function findPending(st, t, input, sender) {
  const pending = st.messages.filter((m) => m.state === 'pending');
  let card;
  if (input.messageId) {
    card = pending.find((m) => m.id === String(input.messageId));
  } else {
    const candidates = input.actionId ? pending.filter((m) => m.actionId === input.actionId) : pending.slice(-1);
    // An approver clicks their own card. Anyone else is using a card that belongs to the first approver who has one.
    card = candidates.find((m) => sender?.approver && m.owner === sender.key)
      ?? t.people.map((p) => candidates.find((m) => m.owner === p.key)).find(Boolean);
  }
  if (!card) {
    const target = input.messageId ? `message ${input.messageId}` : input.actionId ? `action ${input.actionId}` : 'any action';
    throw new Error(`Teams has no pending approval card for ${target}`);
  }
  return card;
}

async function deliver(hub, st, actionId, request, { remember = true } = {}) {
  if (remember) {
    st.lastCallback = request;
    if (actionId) st.lastCallbacks.set(actionId, request);
  }
  const res = await send(hub, request);
  const accepted = res.status >= 200 && res.status < 300;
  return {
    status: res.status,
    body: res.body,
    captureId: res.captureId,
    ...(accepted ? {} : { reply: 'Unable to reach app. Please try again.' }),
  };
}

async function act(hub, input = {}) {
  const st = stateOf(hub);
  const t = tenant(hub);
  const tamper = input.tamper || null;
  if (tamper && !TAMPER_MODES.includes(tamper)) throw new Error(`Teams does not know tamper mode "${tamper}". Use ${TAMPER_MODES.join(', ')}`);

  if (tamper === 'replay') {
    const actionId = input.actionId ?? st.messages.find((m) => m.id === String(input.messageId ?? ''))?.actionId;
    const last = actionId ? st.lastCallbacks.get(actionId) : st.lastCallback;
    if (!last) throw new Error(`Teams has not sent a callback for ${actionId ?? 'any action'} yet, so there is nothing to replay`);
    return deliver(hub, st, actionId, last, { remember: false });
  }

  if (input.decision !== 'allow' && input.decision !== 'deny') throw new Error("decision must be 'allow' or 'deny'");
  const sender = personFor(t, input.as);
  const card = findPending(st, t, input, sender);
  const button = submitActions(cardOf(card.activity)).find((action) => decisionOf(action) === input.decision);
  if (!button) throw new Error(`The Teams card for ${card.actionId ?? card.id} has no ${input.decision} button`);
  const from = sender ?? t.people.find((p) => p.key === card.owner);

  // Action.Submit arrives as a message activity with no text: the button's data is the value.
  const activity = inboundActivity(hub, t, from, {
    type: 'message',
    replyToId: card.id,
    value: structuredClone(button.data),
    channelData: { source: { name: 'message' } },
  });
  const result = await deliver(hub, st, card.actionId, inboundRequest(hub, t, activity, tamper));
  return { ...result, from: from.key, cardOwner: card.owner, messageId: card.id };
}

const teamsEmulator = {
  id: ID,
  label: 'Microsoft Teams',
  accent: '#6264a7',

  env(hub) {
    const t = tenant(hub);
    return {
      TEAMS_APP_ID: t.appId,
      TEAMS_APP_PASSWORD: t.appPassword,
      TEAMS_TENANT_ID: t.tenantId,
      TEAMS_APPROVER_AAD_IDS: t.people.filter((p) => p.approver).map((p) => p.aadObjectId).join(','),
      // Env level channel settings only apply to this org (app/lib/approval-channels/config.ts).
      DASHCLAW_APPROVAL_CHANNEL_ORG_ID: hub.orgId,
    };
  },

  register(hub) {
    // RSA keys take a moment to make. Start now so the first key request does not wait for them.
    const d = durableOf(hub);
    for (const name of SIGNING_KEYS) {
      crypto.generateKeyPair('rsa', { modulusLength: 2048 }, (err, publicKey, privateKey) => {
        if (!err) storeKey(d, name, publicKey, privateKey);
      });
    }

    hub.route('POST', `${LOGIN}/:tenant/oauth2/v2.0/token`, (req, res) => handleToken(hub, req, res));

    hub.route('GET', OPENID_PATH, (req, res) => res.json(200, {
      issuer: TOKEN_ISSUER,
      authorization_endpoint: 'https://invalid.botframework.com',
      jwks_uri: `${hub.url}${JWKS_PATH}`,
      id_token_signing_alg_values_supported: ['RS256'],
      token_endpoint_auth_methods_supported: ['private_key_jwt'],
    }));
    hub.route('GET', JWKS_PATH, (req, res) => res.json(200, {
      keys: [
        { ...signingKey(hub, 'botframework').jwk, endorsements: ['msteams'] },
        // The Bot Framework signs for every channel. This key is real but must not be accepted for Teams.
        { ...signingKey(hub, 'other-channel').jwk, endorsements: ['webchat', 'directline'] },
      ],
    }));

    const conversation = `${CONNECTOR}/v3/conversations/:conversationId`;
    hub.route('POST', `${conversation}/activities`, (req, res) => handleSend(hub, req, res));
    hub.route('PUT', `${conversation}/activities/:activityId`, (req, res) => handleUpdate(hub, req, res));
    hub.route('DELETE', `${conversation}/activities/:activityId`, (req, res) => handleDelete(hub, req, res));
    hub.route('GET', `${conversation}/members`, (req, res) => handleMembers(hub, req, res, false));
    hub.route('GET', `${conversation}/pagedmembers`, (req, res) => handleMembers(hub, req, res, true));
  },

  prepare,

  snapshot(hub) {
    const t = tenant(hub);
    return { messages: stateOf(hub).messages.map((m) => viewOf(t, m)) };
  },

  act,
};

export default teamsEmulator;
