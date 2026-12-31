/**
 * Discord emulator (REST API v10 and HTTP interactions).
 *
 * The provider side of the wire that app/lib/discordApprovals.ts,
 * app/lib/approvalNotifications.ts and app/api/discord/interactions/route.ts talk to:
 *
 *   REST    /discord/api/v10: open a DM, create, edit and delete a message (Authorization: Bot <token>),
 *           and PATCH /webhooks/<app id>/<interaction token>/messages/@original, with Discord's
 *           embed and component limits and its error shapes.
 *   Click   POST <DashClaw>/api/discord/interactions with a type 3 interaction, signed
 *           Ed25519 over timestamp + raw body (X-Signature-Ed25519, X-Signature-Timestamp).
 *
 * What DashClaw answers is applied the way Discord applies it: type 6 acknowledges and
 * lets the @original edit through, type 7 edits the message, type 4 posts a reply, and
 * anything else, a non 2xx status or an answer slower than three seconds shows the
 * person "This interaction failed" and leaves the interaction token dead. The three
 * seconds can be changed with EMULATOR_DISCORD_ACK_DEADLINE_MS when DashClaw runs in
 * dev mode and compiles a route on its first request.
 *
 * Ann is the approver and has a DM with the bot. Mallory is another Discord user.
 * prepare() runs the check Discord runs before it saves an Interactions Endpoint URL.
 *
 * act() input beyond the shared contract:
 *   as      'intruder' (Mallory clicks the same message), or 'ann'. Default is Ann.
 *   tamper  'bad_signature' (another Ed25519 key) | 'stale' (timestamp two hours old) | 'replay' |
 *           'missing_button' (a signed click on a button the message does not show)
 */
import crypto from 'node:crypto';

const ID = 'discord';
const API = '/discord/api/v10';
const CALLBACK_PATH = '/api/discord/interactions';
const DISCORD_EPOCH_MS = 1420070400000n;
const INTERACTION_TOKEN_TTL_MS = 15 * 60 * 1000;
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const ACTION_ID_RE = /act_[A-Za-z0-9_-]{1,80}/;
const TAMPER_MODES = ['bad_signature', 'stale', 'replay', 'missing_button'];
const FAILED = 'This interaction failed';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const ackDeadlineMs = () => Number(process.env.EMULATOR_DISCORD_ACK_DEADLINE_MS) || 3000;

// ── Application and people (stable for the life of the hub process) ─────────

function stableSnowflake(hub, name) {
  const h = hub.secret(`discord:${name}`, 8);
  const ms = 1_700_000_000_000n + (BigInt(`0x${h.slice(0, 8)}`) % 20_000_000_000n);
  return String(((ms - DISCORD_EPOCH_MS) << 22n) | (BigInt(`0x${h.slice(8, 14)}`) & 0x3fffffn));
}

function directory(hub) {
  const applicationId = stableSnowflake(hub, 'application');
  const tokenTail = hub.secret('discord:bot-token', 32);
  const user = (key, name, approver) => ({
    key,
    approver,
    dmChannelId: stableSnowflake(hub, `dm:${key}`),
    profile: { id: stableSnowflake(hub, `user:${key}`), username: key, discriminator: '0', global_name: name, avatar: null, public_flags: 0 },
  });
  return {
    applicationId,
    bot: { id: applicationId, username: 'DashClaw', discriminator: '0', global_name: null, avatar: null, bot: true, public_flags: 0 },
    botToken: `${Buffer.from(applicationId).toString('base64').replace(/=+$/, '')}.G${tokenTail.slice(0, 5)}.${tokenTail.slice(5, 43)}`,
    people: [user('ann', 'Ann Approver', true), user('mallory', 'Mallory Member', false)],
  };
}

function stateOf(hub) {
  const st = hub.state(ID);
  st.lastCallbacks ??= new Map();
  st.interactions ??= new Map();
  return st;
}

/** Keys and the id clock outlive a reset: DashClaw was started with the public key. */
const durable = new WeakMap();
function durableOf(hub) {
  if (!durable.has(hub)) durable.set(hub, { keys: new Map(), lastSnowflake: 0n });
  return durable.get(hub);
}

function keyPair(hub, name) {
  const { keys } = durableOf(hub);
  if (!keys.has(name)) {
    const seed = Buffer.from(hub.secret(`discord:${name}`, 32), 'hex');
    const privateKey = crypto.createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]), format: 'der', type: 'pkcs8' });
    // Discord publishes the raw 32 byte public key as hex. It is the tail of the SPKI encoding.
    const publicHex = crypto.createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
    keys.set(name, { privateKey, publicHex });
  }
  return keys.get(name);
}

function nextSnowflake(hub) {
  const d = durableOf(hub);
  const fromClock = (BigInt(Date.now()) - DISCORD_EPOCH_MS) << 22n;
  d.lastSnowflake = fromClock > d.lastSnowflake ? fromClock : d.lastSnowflake + 1n;
  return String(d.lastSnowflake);
}

function sameSecret(given, expected) {
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

// ── REST plumbing ───────────────────────────────────────────────────────────

const apiError = (res, status, message, code, errors) => res.json(status, { message, code, ...(errors ? { errors } : {}) });

function botAuthorized(hub, req, res) {
  const given = /^Bot\s+(\S+)\s*$/.exec(String(req.headers.authorization ?? ''))?.[1];
  if (given && sameSecret(given, directory(hub).botToken)) return true;
  apiError(res, 401, '401: Unauthorized', 0);
  return false;
}

/** A JSON body, {} when there is none or it is not sent as JSON, or null after answering 400. */
function readJson(req, res) {
  const type = String(req.headers['content-type'] ?? '').toLowerCase();
  if (!req.rawBody || !type.startsWith('application/json')) return {};
  let parsed;
  try { parsed = JSON.parse(req.rawBody); } catch { parsed = null; }
  if (isObject(parsed)) return parsed;
  apiError(res, 400, 'The request body contains invalid JSON.', 50109);
  return null;
}

/** Collect form errors in Discord's nested shape. */
function formErrors() {
  const errors = {};
  return {
    errors,
    add(path, code, message) {
      let node = errors;
      for (const key of path) node = (node[key] ??= {});
      (node._errors ??= []).push({ code, message });
    },
    any: () => Object.keys(errors).length > 0,
  };
}

/** The limits Discord enforces on the parts of a message DashClaw sends. */
function validateMessage(body) {
  const form = formErrors();
  const tooLong = (value, max, path) => {
    if (typeof value === 'string' && value.length > max) form.add(path, 'BASE_TYPE_MAX_LENGTH', `Must be ${max} or fewer in length.`);
  };
  const required = (value, path) => {
    if (value === undefined || value === null || value === '') form.add(path, 'BASE_TYPE_REQUIRED', 'This field is required');
  };

  if (body.content !== undefined && body.content !== null) {
    if (typeof body.content !== 'string') form.add(['content'], 'STRING_TYPE_CONVERT', 'Could not interpret the value as string.');
    tooLong(body.content, 2000, ['content']);
  }

  if (body.embeds !== undefined && body.embeds !== null) {
    if (!Array.isArray(body.embeds)) {
      form.add(['embeds'], 'LIST_TYPE_CONVERT', 'Only iterables may be used in a ListType');
    } else {
      if (body.embeds.length > 10) form.add(['embeds'], 'BASE_TYPE_MAX_LENGTH', 'Must be 10 or fewer in length.');
      let total = 0;
      const count = (value) => { total += typeof value === 'string' ? value.length : 0; };
      body.embeds.forEach((embed, i) => {
        if (!isObject(embed)) return form.add(['embeds', i], 'MODEL_TYPE_CONVERT', 'Only dictionaries may be used in a ModelType');
        tooLong(embed.title, 256, ['embeds', i, 'title']);
        tooLong(embed.description, 4096, ['embeds', i, 'description']);
        tooLong(embed.footer?.text, 2048, ['embeds', i, 'footer', 'text']);
        tooLong(embed.author?.name, 256, ['embeds', i, 'author', 'name']);
        [embed.title, embed.description, embed.footer?.text, embed.author?.name].forEach(count);
        const fields = embed.fields ?? [];
        if (!Array.isArray(fields)) return form.add(['embeds', i, 'fields'], 'LIST_TYPE_CONVERT', 'Only iterables may be used in a ListType');
        if (fields.length > 25) form.add(['embeds', i, 'fields'], 'BASE_TYPE_MAX_LENGTH', 'Must be 25 or fewer in length.');
        fields.forEach((field, j) => {
          required(field?.name, ['embeds', i, 'fields', j, 'name']);
          required(field?.value, ['embeds', i, 'fields', j, 'value']);
          tooLong(field?.name, 256, ['embeds', i, 'fields', j, 'name']);
          tooLong(field?.value, 1024, ['embeds', i, 'fields', j, 'value']);
          count(field?.name);
          count(field?.value);
        });
        return undefined;
      });
      if (total > 6000) form.add(['embeds'], 'MAX_EMBED_SIZE_EXCEEDED', 'Embed size exceeds maximum size of 6000');
    }
  }

  if (body.components !== undefined && body.components !== null) {
    if (!Array.isArray(body.components)) {
      form.add(['components'], 'LIST_TYPE_CONVERT', 'Only iterables may be used in a ListType');
    } else {
      if (body.components.length > 5) form.add(['components'], 'BASE_TYPE_MAX_LENGTH', 'Must be 5 or fewer in length.');
      const customIds = new Set();
      body.components.forEach((row, i) => {
        if (!isObject(row) || row.type !== 1) {
          return form.add(['components', i], 'UNION_TYPE_CHOICES', 'Value of field "type" must be one of (1,).');
        }
        const children = Array.isArray(row.components) ? row.components : [];
        if (children.length < 1 || children.length > 5) {
          form.add(['components', i, 'components'], 'BASE_TYPE_BAD_LENGTH', 'Must be between 1 and 5 in length.');
        }
        children.forEach((child, j) => {
          const at = ['components', i, 'components', j];
          if (!isObject(child) || !Number.isInteger(child.type)) return form.add(at, 'BASE_TYPE_REQUIRED', 'This field is required');
          tooLong(child.custom_id, 100, [...at, 'custom_id']);
          if (child.type === 2) {
            if (![1, 2, 3, 4, 5, 6].includes(child.style)) form.add([...at, 'style'], 'BASE_TYPE_CHOICES', 'Value must be one of {1, 2, 3, 4, 5, 6}.');
            tooLong(child.label, 80, [...at, 'label']);
            if (child.style === 5) required(child.url, [...at, 'url']);
            else if (child.style !== 6) required(child.custom_id, [...at, 'custom_id']);
            if (child.style !== 6 && !child.label && !child.emoji) required(child.label, [...at, 'label']);
          }
          if (typeof child.custom_id === 'string') {
            if (customIds.has(child.custom_id)) form.add([...at, 'custom_id'], 'COMPONENT_CUSTOM_ID_DUPLICATED', 'Component custom id cannot be duplicated');
            customIds.add(child.custom_id);
          }
          return undefined;
        });
        return undefined;
      });
    }
  }
  return form;
}

// ── Stored messages ─────────────────────────────────────────────────────────

const normalizeEmbeds = (embeds) => structuredClone(embeds ?? []).map((embed) => ({
  type: 'rich',
  ...embed,
  ...(Array.isArray(embed.fields) ? { fields: embed.fields.map((f) => ({ ...f, inline: f.inline === true })) } : {}),
}));

/** Discord numbers every component of a message. */
function normalizeComponents(components) {
  let next = 0;
  return structuredClone(components ?? []).map((row) => ({
    ...row,
    id: row.id ?? (next += 1),
    components: (row.components ?? []).map((child) => ({ ...child, id: child.id ?? (next += 1) })),
  }));
}

const isEmpty = (content) => content.content.trim() === '' && content.embeds.length === 0 && content.components.length === 0;

function apiMessage(dir, stored) {
  return {
    type: 0,
    id: stored.id,
    channel_id: stored.channelId,
    content: stored.content,
    tts: false,
    mention_everyone: false,
    mentions: [],
    mention_roles: [],
    attachments: [],
    embeds: stored.embeds,
    components: stored.components,
    timestamp: stored.timestamp,
    edited_timestamp: stored.editedTimestamp,
    flags: stored.ephemeral ? 64 : 0,
    pinned: false,
    author: dir.bot,
  };
}

const buttonsOf = (stored) => stored.components
  .flatMap((row) => row.components ?? [])
  .filter((c) => c.type === 2 && typeof c.custom_id === 'string');

/** The decision a person would read off a button. The label decides, the color is the fallback. */
function decisionOf(button) {
  const label = String(button.label ?? '').toLowerCase();
  if (/\b(approve|allow|accept)\b/.test(label)) return 'allow';
  if (/\b(deny|reject|decline)\b/.test(label)) return 'deny';
  if (button.style === 3) return 'allow';
  if (button.style === 4) return 'deny';
  return null;
}

const asksForDecision = (stored) => buttonsOf(stored).some((b) => decisionOf(b));

function findActionId(stored) {
  for (const button of buttonsOf(stored)) {
    const fromButton = ACTION_ID_RE.exec(button.custom_id);
    if (fromButton) return fromButton[0];
  }
  const footers = stored.embeds.map((e) => String(e.footer?.text ?? '')).join(' ');
  return (ACTION_ID_RE.exec(footers) ?? ACTION_ID_RE.exec(JSON.stringify(stored.embeds)) ?? ACTION_ID_RE.exec(stored.content) ?? [null])[0];
}

function storeMessage(hub, person, body, extra = {}) {
  const stored = {
    id: nextSnowflake(hub),
    channelId: person.dmChannelId,
    owner: person.key,
    content: typeof body.content === 'string' ? body.content : '',
    embeds: normalizeEmbeds(body.embeds),
    components: normalizeComponents(body.components),
    timestamp: new Date().toISOString(),
    editedTimestamp: null,
    ephemeral: false,
    receivedAt: Date.now(),
    clearedAt: null,
    ...extra,
  };
  stored.actionId = extra.actionId ?? findActionId(stored);
  stored.state = asksForDecision(stored) ? 'pending' : 'info';
  stateOf(hub).messages.push(stored);
  const detail = { actionId: stored.actionId, messageId: stored.id };
  if (stored.state === 'pending') {
    hub.record(ID, 'delivered', detail);
    if (!stored.actionId) hub.record(ID, 'info', { ...detail, warning: 'approval message carries no action id (act_...)' });
  } else {
    hub.record(ID, 'info', { ...detail, note: extra.note ?? 'message without decision buttons' });
  }
  return stored;
}

function markCleared(hub, stored) {
  if (stored.state === 'cleared') return;
  stored.state = 'cleared';
  stored.clearedAt = Date.now();
  hub.record(ID, 'cleared', { actionId: stored.actionId, messageId: stored.id });
}

/**
 * Apply a partial edit: only the fields that are present change.
 * Returns null on success, or { status, message, code, errors } for the refusal Discord would send.
 */
function editStored(hub, stored, body) {
  const form = validateMessage(body);
  if (form.any()) return { status: 400, message: 'Invalid Form Body', code: 50035, errors: form.errors };
  const next = {
    content: 'content' in body ? (body.content ?? '') : stored.content,
    embeds: 'embeds' in body ? normalizeEmbeds(body.embeds) : stored.embeds,
    components: 'components' in body ? normalizeComponents(body.components) : stored.components,
  };
  if (isEmpty(next)) return { status: 400, message: 'Cannot send an empty message', code: 50006 };
  Object.assign(stored, next, { editedTimestamp: new Date().toISOString() });
  if (stored.reply) {
    // A reply to a click never asked for a decision, so filling it in clears nothing.
    hub.record(ID, 'info', { actionId: stored.actionId, messageId: stored.id, note: 'reply edited' });
  } else if (asksForDecision(stored)) {
    hub.record(ID, 'info', { actionId: stored.actionId, messageId: stored.id, note: 'message edited, buttons kept' });
  } else {
    markCleared(hub, stored);
  }
  return null;
}

// ── REST routes ─────────────────────────────────────────────────────────────

function handleOpenDm(hub, req, res) {
  if (!botAuthorized(hub, req, res)) return undefined;
  const body = readJson(req, res);
  if (!body) return undefined;
  const dir = directory(hub);
  const form = formErrors();
  if (body.recipient_id === undefined || body.recipient_id === null || body.recipient_id === '') {
    form.add(['recipient_id'], 'BASE_TYPE_REQUIRED', 'This field is required');
  } else if (!/^\d{1,20}$/.test(String(body.recipient_id))) {
    form.add(['recipient_id'], 'NUMBER_TYPE_COERCE', `Value "${String(body.recipient_id).slice(0, 40)}" is not snowflake.`);
  }
  if (form.any()) return apiError(res, 400, 'Invalid Form Body', 50035, form.errors);
  const person = dir.people.find((p) => p.profile.id === String(body.recipient_id));
  if (!person) return apiError(res, 400, 'Invalid Recipient(s)', 50033);
  const last = stateOf(hub).messages.findLast((m) => m.channelId === person.dmChannelId && !m.ephemeral);
  return res.json(200, { id: person.dmChannelId, type: 1, last_message_id: last?.id ?? null, flags: 0, recipients: [person.profile] });
}

/** Authorize, then find the DM channel in the path. Answers and returns null when refused. */
function channelGate(hub, req, res) {
  if (!botAuthorized(hub, req, res)) return null;
  const person = directory(hub).people.find((p) => p.dmChannelId === req.params.channelId);
  if (!person) apiError(res, 404, 'Unknown Channel', 10003);
  return person ?? null;
}

function handleCreateMessage(hub, req, res) {
  const person = channelGate(hub, req, res);
  if (!person) return undefined;
  const body = readJson(req, res);
  if (!body) return undefined;
  const form = validateMessage(body);
  if (form.any()) return apiError(res, 400, 'Invalid Form Body', 50035, form.errors);
  const content = {
    content: typeof body.content === 'string' ? body.content : '',
    embeds: body.embeds ?? [],
    components: body.components ?? [],
  };
  if (isEmpty(content)) return apiError(res, 400, 'Cannot send an empty message', 50006);
  return res.json(200, apiMessage(directory(hub), storeMessage(hub, person, body)));
}

function findStored(hub, channelId, messageId) {
  return stateOf(hub).messages.find((m) => m.id === messageId && m.channelId === channelId && !m.deleted && !m.ephemeral) ?? null;
}

function handleEditMessage(hub, req, res) {
  const person = channelGate(hub, req, res);
  if (!person) return undefined;
  const body = readJson(req, res);
  if (!body) return undefined;
  const stored = findStored(hub, person.dmChannelId, req.params.messageId);
  if (!stored) return apiError(res, 404, 'Unknown Message', 10008);
  const refusal = editStored(hub, stored, body);
  if (refusal) return apiError(res, refusal.status, refusal.message, refusal.code, refusal.errors);
  return res.json(200, apiMessage(directory(hub), stored));
}

function handleDeleteMessage(hub, req, res) {
  const person = channelGate(hub, req, res);
  if (!person) return undefined;
  const stored = findStored(hub, person.dmChannelId, req.params.messageId);
  if (!stored) return apiError(res, 404, 'Unknown Message', 10008);
  stored.deleted = true;
  stored.components = [];
  markCleared(hub, stored);
  return res.send(204);
}

/**
 * PATCH /webhooks/<app id>/<interaction token>/messages/@original.
 * No bot token: the interaction token in the path is the credential. It only
 * works once the click was acknowledged in time, and for fifteen minutes.
 */
async function handleEditOriginal(hub, req, res) {
  const dir = directory(hub);
  const st = stateOf(hub);
  if (req.params.applicationId !== dir.applicationId) return apiError(res, 404, 'Unknown Webhook', 10015);
  const interaction = st.interactions.get(req.params.token);
  if (!interaction) return apiError(res, 401, 'Invalid Webhook Token', 50027);
  // DashClaw sends this after it has answered the click. Let that answer be read here first.
  await Promise.race([interaction.settled, new Promise((resolve) => { setTimeout(resolve, ackDeadlineMs() + 1000).unref(); })]);
  if (Date.now() - interaction.createdAt > INTERACTION_TOKEN_TTL_MS) return apiError(res, 401, 'Invalid Webhook Token', 50027);
  if (!interaction.ack) return apiError(res, 404, 'Unknown Webhook', 10015);

  const body = readJson(req, res);
  if (!body) return undefined;
  const targetId = interaction.ack === 'reply' ? interaction.replyMessageId : interaction.messageId;
  const stored = st.messages.find((m) => m.id === targetId && !m.deleted);
  if (!stored) return apiError(res, 404, 'Unknown Message', 10008);
  const refusal = editStored(hub, stored, body);
  if (refusal) return apiError(res, refusal.status, refusal.message, refusal.code, refusal.errors);
  return res.json(200, apiMessage(dir, stored));
}

// ── Phone view ──────────────────────────────────────────────────────────────

function viewOf(dir, stored) {
  const person = dir.people.find((p) => p.key === stored.owner);
  const cleared = stored.state === 'cleared';
  const contentLines = stored.deleted ? ['This message was deleted.'] : stored.content.split('\n').filter((line) => line.trim() !== '');
  const embedLines = [];
  let code = null;
  let footer = null;
  for (const embed of stored.deleted ? [] : stored.embeds) {
    if (embed.description) embedLines.push(...String(embed.description).split('\n').filter((line) => line.trim() !== ''));
    for (const field of embed.fields ?? []) {
      if (field.name === 'Request' && code === null) code = String(field.value);
      else embedLines.push(`${field.name}: ${field.value}`);
    }
    if (embed.footer?.text) footer = String(embed.footer.text);
  }
  const embedTitle = stored.deleted ? null : (stored.embeds[0]?.title ?? null);
  const headline = embedTitle ?? contentLines[0] ?? null;
  const resolvedText = cleared ? (contentLines[0] ?? embedTitle ?? 'Updated') : null;
  const all = stored.components.flatMap((row) => row.components ?? []);
  return {
    id: stored.id,
    actionId: stored.actionId,
    state: stored.state,
    from: `Direct message from ${dir.bot.username} to ${person?.profile.global_name ?? 'someone'}${stored.ephemeral ? ' (only you can see this)' : ''}`,
    title: cleared ? null : headline,
    lines: [...contentLines.filter((line) => line !== (cleared ? resolvedText : headline)), ...embedLines],
    code,
    footer,
    buttons: buttonsOf(stored)
      .map((button) => ({ button, decision: decisionOf(button) }))
      .filter((b) => b.decision)
      .map(({ button, decision }) => ({
        label: String(button.label ?? decision),
        decision,
        style: button.style === 3 ? 'primary' : button.style === 4 ? 'danger' : 'default',
      })),
    links: all.filter((c) => c.type === 2 && c.style === 5 && typeof c.url === 'string').map((c) => ({ label: String(c.label ?? 'Open'), href: c.url })),
    resolvedText,
    receivedAt: stored.receivedAt,
    clearedAt: stored.clearedAt,
  };
}

// ── Clicks ──────────────────────────────────────────────────────────────────

function signedRequest(hub, body, tamper) {
  const timestamp = String(Math.floor(Date.now() / 1000) - (tamper === 'stale' ? 2 * 60 * 60 : 0));
  const key = keyPair(hub, tamper === 'bad_signature' ? 'not-the-application-key' : 'application-key');
  return {
    method: 'POST',
    path: CALLBACK_PATH,
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': 'Discord-Interactions/1.0 (+https://discord.com)',
      'X-Signature-Ed25519': crypto.sign(null, Buffer.from(timestamp + body, 'utf8'), key.privateKey).toString('hex'),
      'X-Signature-Timestamp': timestamp,
    },
    body,
  };
}

const send = (hub, request) => hub.callDashclaw(ID, request.path, { method: request.method, headers: request.headers, body: request.body });
const interactionToken = () => `aW50ZXJhY3Rpb246${crypto.randomBytes(96).toString('base64url')}`;

/** Do to the conversation what Discord does with DashClaw's answer to a click. Returns the failure reason or null. */
function applyResponse(hub, dir, interaction, stored, res, elapsedMs) {
  const person = dir.people.find((p) => p.key === stored.owner);
  const fail = (reason) => {
    interaction.failed = reason;
    hub.record(ID, 'info', { actionId: stored.actionId, messageId: stored.id, warning: `Discord shows "${FAILED}": ${reason}` });
    return reason;
  };
  if (res.status < 200 || res.status >= 300) return fail(`the endpoint answered HTTP ${res.status || 'nothing'}`);
  if (elapsedMs > ackDeadlineMs()) return fail(`the answer took ${elapsedMs} ms and Discord allows ${ackDeadlineMs()} ms`);
  let answer;
  try { answer = JSON.parse(res.body); } catch { answer = null; }
  if (!isObject(answer) || !Number.isInteger(answer.type)) return fail('the answer was not an interaction response');
  const data = isObject(answer.data) ? answer.data : {};

  if (answer.type === 6) {
    interaction.ack = 'update';
    return null;
  }
  if (answer.type === 7) {
    if (editStored(hub, stored, data)) return fail('the type 7 answer did not carry a valid message');
    interaction.ack = 'update';
    return null;
  }
  if (answer.type === 4 || answer.type === 5) {
    const deferred = answer.type === 5;
    const body = deferred ? { content: `${dir.bot.username} is thinking...` } : data;
    const content = { content: typeof body.content === 'string' ? body.content : '', embeds: body.embeds ?? [], components: body.components ?? [] };
    if (validateMessage(body).any() || isEmpty(content)) return fail('the type 4 answer did not carry a valid message');
    const reply = storeMessage(hub, person, body, {
      actionId: stored.actionId,
      ephemeral: (Number(data.flags) & 64) === 64,
      reply: true,
      note: 'reply to a button click',
    });
    interaction.ack = 'reply';
    interaction.replyMessageId = reply.id;
    return null;
  }
  return fail(`response type ${answer.type} is not one a button click can be answered with here`);
}

function findPending(st, input) {
  const pending = st.messages.filter((m) => m.state === 'pending');
  const stored = input.messageId
    ? pending.find((m) => m.id === String(input.messageId))
    : input.actionId
      ? pending.findLast((m) => m.actionId === input.actionId)
      : pending.at(-1);
  if (!stored) {
    const target = input.messageId ? `message ${input.messageId}` : input.actionId ? `action ${input.actionId}` : 'any action';
    throw new Error(`Discord has no pending approval message for ${target}`);
  }
  return stored;
}

function whoClicks(dir, as) {
  if (as === undefined || as === null || as === '') return dir.people[0];
  if (as === 'intruder') return dir.people.find((p) => !p.approver);
  const person = dir.people.find((p) => p.key === as || p.profile.id === String(as));
  if (!person) throw new Error(`Discord has no user "${as}". Use 'intruder' or ${dir.people.map((p) => `'${p.key}'`).join(' or ')}`);
  return person;
}

async function act(hub, input = {}) {
  const st = stateOf(hub);
  const dir = directory(hub);
  const tamper = input.tamper || null;
  if (tamper && !TAMPER_MODES.includes(tamper)) throw new Error(`Discord does not know tamper mode "${tamper}". Use ${TAMPER_MODES.join(', ')}`);

  if (tamper === 'replay') {
    const actionId = input.actionId ?? st.messages.find((m) => m.id === String(input.messageId ?? ''))?.actionId;
    const last = actionId ? st.lastCallbacks.get(actionId) : st.lastCallback;
    if (!last) throw new Error(`Discord has not sent a callback for ${actionId ?? 'any action'} yet, so there is nothing to replay`);
    // A replay is not Discord's request, so its answer changes nothing the person sees.
    const res = await send(hub, last);
    return { status: res.status, body: res.body, captureId: res.captureId };
  }

  if (input.decision !== 'allow' && input.decision !== 'deny') throw new Error("decision must be 'allow' or 'deny'");
  const stored = tamper === 'missing_button' ? st.messages.findLast((m) => m.actionId === input.actionId) : findPending(st, input);
  if (!stored) throw new Error(`Discord has no message for action ${input.actionId}`);
  const button = tamper === 'missing_button'
    ? { custom_id: `${input.decision === 'allow' ? 'ap' : 'dn'}:${stored.actionId}`, id: 2 }
    : buttonsOf(stored).find((b) => decisionOf(b) === input.decision);
  if (!button) throw new Error(`The Discord message for ${stored.actionId ?? stored.id} has no ${input.decision} button`);
  const person = whoClicks(dir, input.as);

  let settle;
  const interaction = {
    id: nextSnowflake(hub),
    token: interactionToken(),
    messageId: stored.id,
    createdAt: Date.now(),
    ack: null,
    failed: null,
    replyMessageId: null,
    settled: new Promise((resolve) => { settle = resolve; }),
  };
  st.interactions.set(interaction.token, interaction);

  // A click in a DM names the person in `user`. In a server it would be `member.user`.
  const body = JSON.stringify({
    id: interaction.id,
    application_id: dir.applicationId,
    type: 3,
    token: interaction.token,
    version: 1,
    user: person.profile,
    channel_id: stored.channelId,
    channel: { id: stored.channelId, type: 1, flags: 0, last_message_id: stored.id },
    message: apiMessage(dir, stored),
    data: { custom_id: button.custom_id, component_type: 2, id: button.id },
    locale: 'en-US',
    entitlements: [],
    context: 1,
  });
  const request = signedRequest(hub, body, tamper);
  st.lastCallback = request;
  if (stored.actionId) st.lastCallbacks.set(stored.actionId, request);

  let failure;
  let res;
  const started = Date.now();
  try {
    res = await send(hub, request);
    failure = applyResponse(hub, dir, interaction, stored, res, Date.now() - started);
  } finally {
    settle();
  }
  return {
    status: res.status,
    body: res.body,
    captureId: res.captureId,
    interactionId: interaction.id,
    ...(failure ? { reply: FAILED, failure } : {}),
  };
}

/**
 * Discord saves an Interactions Endpoint URL only when a signed PING is
 * answered with a PONG and a PING with a bad signature is answered 401.
 */
async function prepare(hub) {
  const dir = directory(hub);
  const ping = () => JSON.stringify({ id: nextSnowflake(hub), application_id: dir.applicationId, type: 1, token: interactionToken(), version: 1 });
  const genuine = await send(hub, signedRequest(hub, ping(), null));
  let pong;
  try { pong = JSON.parse(genuine.body); } catch { pong = null; }
  const forged = await send(hub, signedRequest(hub, ping(), 'bad_signature'));
  const problems = [];
  if (genuine.status !== 200 || pong?.type !== 1) problems.push(`a signed PING was answered HTTP ${genuine.status || 'nothing'} instead of 200 {"type":1}`);
  if (forged.status !== 401) problems.push(`a PING with a bad signature was answered HTTP ${forged.status || 'nothing'} instead of 401`);
  if (problems.length > 0) throw new Error(`Discord would not save the Interactions Endpoint URL: ${problems.join(', and ')}`);
  return { ping: genuine.status, forgedPing: forged.status };
}

const discordEmulator = {
  id: ID,
  label: 'Discord',
  accent: '#5865f2',

  env(hub) {
    const dir = directory(hub);
    return {
      DISCORD_BOT_TOKEN: dir.botToken,
      DISCORD_APPROVER_USER_ID: dir.people[0].profile.id,
      DISCORD_APPROVER_ORG_ID: hub.orgId,
      // Raw 32 byte Ed25519 public key as 64 hex characters, the form the Developer Portal shows.
      DISCORD_PUBLIC_KEY: keyPair(hub, 'application-key').publicHex,
    };
  },

  register(hub) {
    hub.route('POST', `${API}/users/@me/channels`, (req, res) => handleOpenDm(hub, req, res));
    hub.route('POST', `${API}/channels/:channelId/messages`, (req, res) => handleCreateMessage(hub, req, res));
    hub.route('PATCH', `${API}/channels/:channelId/messages/:messageId`, (req, res) => handleEditMessage(hub, req, res));
    hub.route('DELETE', `${API}/channels/:channelId/messages/:messageId`, (req, res) => handleDeleteMessage(hub, req, res));
    hub.route('PATCH', `${API}/webhooks/:applicationId/:token/messages/@original`, (req, res) => handleEditOriginal(hub, req, res));
  },

  prepare,

  snapshot(hub) {
    const dir = directory(hub);
    return { messages: stateOf(hub).messages.map((m) => viewOf(dir, m)) };
  },

  act,
};

export default discordEmulator;
