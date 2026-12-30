/**
 * Slack emulator.
 *
 * The provider side of the wire that app/lib/approval-channels/slack.ts talks to:
 *
 *   Web API  POST /slack/api/chat.postMessage, chat.update and auth.test, with
 *            Slack's own rules: errors come back as HTTP 200 {"ok":false,"error":...},
 *            the bot token must match, and blocks are checked against the Block Kit limits.
 *   Click    POST <DashClaw>/api/approval-channels/slack with a block_actions payload,
 *            form encoded, signed "v0=" + HMAC-SHA256(signing secret, "v0:<ts>:<raw body>").
 *
 * The workspace has one channel, two approvers (Ann and Bo) and one member who
 * is not an approver (Mallory).
 *
 * act() input beyond the shared contract:
 *   as      'intruder' (Mallory), or an approver key ('ann', 'bo'). Default is Ann.
 *   tamper  'bad_signature' | 'stale' | 'replay'
 *
 * These are presses Slack really signs. What is wrong is the message that was
 * pressed: whoever holds a bot token of the same Slack app can post a message, or
 * rewrite one, whose button names any approval.
 *           'other_message'   a message with that button which DashClaw did not send
 *           'other_channel'   the right message id, in another channel
 *           'other_card'      the card DashClaw sent for the request input.card, with its button rewritten
 *           'no_container'    the payload says nothing about the message
 *           'missing_button'  the card for this request, which shows no such button
 */
import crypto from 'node:crypto';

const ID = 'slack';
const API = '/slack/api';
const CALLBACK_PATH = '/api/approval-channels/slack';
const ACTION_ID_RE = /act_[A-Za-z0-9_-]{1,80}/;
const MAX_TEXT_LENGTH = 40000;
const TAMPER_MODES = ['bad_signature', 'stale', 'replay', 'other_message', 'other_channel', 'other_card', 'no_container', 'missing_button'];

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// ── Workspace (stable for the life of the hub process) ──────────────────────

function workspace(hub) {
  const hex = (name, length) => hub.secret(`slack:${name}`, 16).slice(0, length);
  const slackId = (prefix, name) => `${prefix}0${hex(name, 9).toUpperCase()}`;
  const digits = (name) => String(parseInt(hex(name, 11), 16));
  const member = (key, name, approver) => ({ key, name, approver, username: key, id: slackId('U', `user:${key}`) });
  return {
    team: { id: slackId('T', 'team'), domain: 'dashclaw-emulator' },
    channel: { id: slackId('C', 'channel'), name: 'dashclaw-approvals' },
    app: { id: slackId('A', 'app'), botId: slackId('B', 'bot'), userId: slackId('U', 'bot-user'), name: 'DashClaw' },
    botToken: `xoxb-${digits('token-a')}-${digits('token-b')}-${hex('token-c', 24)}`,
    signingSecret: hub.secret('slack:signing-secret', 16),
    verificationToken: hex('verification-token', 24),
    members: [
      member('ann', 'Ann Approver', true),
      member('bo', 'Bo Approver', true),
      member('mallory', 'Mallory Member', false),
    ],
  };
}

function stateOf(hub) {
  const st = hub.state(ID);
  st.lastCallbacks ??= new Map();
  return st;
}

/** Slack message timestamps are unique per channel. This clock never repeats, even across a reset. */
const clocks = new WeakMap();
function nextTs(hub) {
  const micros = Math.max(Date.now() * 1000, (clocks.get(hub) ?? 0) + 1);
  clocks.set(hub, micros);
  return `${Math.floor(micros / 1e6)}.${String(micros % 1e6).padStart(6, '0')}`;
}

function sameSecret(given, expected) {
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

// ── Block Kit validation (the limits Slack enforces on a message) ───────────

function validateBlocks(blocks) {
  const errors = [];
  const fail = (message, pointer) => errors.push(`[ERROR] ${message} [json-pointer:${pointer}]`);

  const textObject = (value, pointer, { max, types = ['plain_text', 'mrkdwn'] }) => {
    if (!isObject(value)) return fail('must provide an object', pointer);
    if (!types.includes(value.type)) return fail(`must be one of [${types.join(', ')}]`, `${pointer}/type`);
    if (typeof value.text !== 'string' || value.text.length === 0) return fail('must be more than 0 characters', `${pointer}/text`);
    if (value.text.length > max) return fail(`must be less than ${max + 1} characters`, `${pointer}/text`);
    return undefined;
  };

  const button = (el, pointer) => {
    textObject(el.text, `${pointer}/text`, { max: 75, types: ['plain_text'] });
    if (el.action_id !== undefined && (typeof el.action_id !== 'string' || el.action_id.length > 255)) {
      fail('must be less than 256 characters', `${pointer}/action_id`);
    }
    if (el.value !== undefined && (typeof el.value !== 'string' || el.value.length > 2000)) {
      fail('must be less than 2001 characters', `${pointer}/value`);
    }
    if (el.url !== undefined && (typeof el.url !== 'string' || el.url.length > 3000)) {
      fail('must be less than 3001 characters', `${pointer}/url`);
    }
    if (el.style !== undefined && !['primary', 'danger'].includes(el.style)) {
      fail('must be one of [primary, danger]', `${pointer}/style`);
    }
    if (el.confirm !== undefined) {
      if (!isObject(el.confirm)) return fail('must provide an object', `${pointer}/confirm`);
      textObject(el.confirm.title, `${pointer}/confirm/title`, { max: 100, types: ['plain_text'] });
      textObject(el.confirm.text, `${pointer}/confirm/text`, { max: 300 });
      textObject(el.confirm.confirm, `${pointer}/confirm/confirm`, { max: 30, types: ['plain_text'] });
      textObject(el.confirm.deny, `${pointer}/confirm/deny`, { max: 30, types: ['plain_text'] });
    }
    return undefined;
  };

  if (blocks.length > 50) fail('no more than 50 items allowed', '/blocks');
  const blockIds = new Set();
  const actionIds = new Set();
  blocks.forEach((block, i) => {
    const at = `/blocks/${i}`;
    if (!isObject(block) || typeof block.type !== 'string') return fail('missing required field: type', at);
    if (block.block_id !== undefined) {
      if (typeof block.block_id !== 'string' || block.block_id.length > 255) fail('must be less than 256 characters', `${at}/block_id`);
      else if (blockIds.has(block.block_id)) fail('block_id must be unique', `${at}/block_id`);
      blockIds.add(block.block_id);
    }
    switch (block.type) {
      case 'header':
        textObject(block.text, `${at}/text`, { max: 150, types: ['plain_text'] });
        break;
      case 'section': {
        if (block.text === undefined && block.fields === undefined) fail('must provide text or fields', at);
        if (block.text !== undefined) textObject(block.text, `${at}/text`, { max: 3000 });
        if (block.fields !== undefined) {
          if (!Array.isArray(block.fields) || block.fields.length === 0) fail('must provide at least 1 field', `${at}/fields`);
          else if (block.fields.length > 10) fail('no more than 10 items allowed', `${at}/fields`);
          else block.fields.forEach((field, j) => textObject(field, `${at}/fields/${j}`, { max: 2000 }));
        }
        break;
      }
      case 'actions': {
        if (!Array.isArray(block.elements) || block.elements.length === 0) { fail('must provide at least 1 element', `${at}/elements`); break; }
        if (block.elements.length > 25) fail('no more than 25 items allowed', `${at}/elements`);
        block.elements.forEach((el, j) => {
          const elAt = `${at}/elements/${j}`;
          if (!isObject(el) || typeof el.type !== 'string') return fail('missing required field: type', elAt);
          if (el.type === 'button') button(el, elAt);
          if (typeof el.action_id === 'string') {
            if (actionIds.has(el.action_id)) fail('action_id must be unique within a message', `${elAt}/action_id`);
            actionIds.add(el.action_id);
          }
          return undefined;
        });
        break;
      }
      case 'context': {
        if (!Array.isArray(block.elements) || block.elements.length === 0) { fail('must provide at least 1 element', `${at}/elements`); break; }
        if (block.elements.length > 10) fail('no more than 10 items allowed', `${at}/elements`);
        block.elements.forEach((el, j) => {
          if (isObject(el) && el.type === 'image') return;
          textObject(el, `${at}/elements/${j}`, { max: 3000 });
        });
        break;
      }
      case 'divider': case 'image': case 'rich_text': case 'input': case 'video': case 'file': case 'markdown':
        break;
      default:
        fail(`unsupported type: ${block.type}`, `${at}/type`);
    }
    return undefined;
  });
  return errors;
}

/** What Slack stores: every block has a block_id, every button an action_id, text objects carry their defaults. */
function normalizeBlocks(blocks) {
  const shortId = () => crypto.randomBytes(4).toString('base64url').slice(0, 5);
  const walk = (node) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!isObject(node)) return undefined;
    if (node.type === 'plain_text' && typeof node.text === 'string' && node.emoji === undefined) node.emoji = true;
    if (node.type === 'mrkdwn' && typeof node.text === 'string' && node.verbatim === undefined) node.verbatim = false;
    if (node.type === 'button' && node.action_id === undefined) node.action_id = shortId();
    return Object.values(node).forEach(walk);
  };
  const copy = structuredClone(blocks);
  for (const block of copy) if (block.block_id === undefined) block.block_id = shortId();
  walk(copy);
  return copy;
}

// ── Stored messages ─────────────────────────────────────────────────────────

function buttonsOf(message) {
  const found = [];
  for (const block of message.blocks) {
    if (block.type !== 'actions') continue;
    for (const element of block.elements ?? []) {
      if (element?.type === 'button' && !element.url) found.push({ element, blockId: block.block_id });
    }
  }
  return found;
}

/** The decision a person would read off a button. The label decides, the color is the fallback. */
function decisionOf(element) {
  const label = String(element.text?.text ?? '').toLowerCase();
  if (/\b(approve|allow|accept)\b/.test(label)) return 'allow';
  if (/\b(deny|reject|decline)\b/.test(label)) return 'deny';
  if (element.style === 'primary') return 'allow';
  if (element.style === 'danger') return 'deny';
  return null;
}

function findActionId(message) {
  for (const { element } of buttonsOf(message)) {
    const fromValue = ACTION_ID_RE.exec(String(element.value ?? ''));
    if (fromValue) return fromValue[0];
  }
  const context = message.blocks.filter((b) => b.type === 'context').map((b) => JSON.stringify(b)).join(' ');
  return (ACTION_ID_RE.exec(context) ?? ACTION_ID_RE.exec(JSON.stringify(message.blocks)) ?? ACTION_ID_RE.exec(message.text) ?? [null])[0];
}

/** The message object as the Web API and an interactivity payload show it. */
function apiMessage(ws, message) {
  return {
    user: ws.app.userId,
    type: 'message',
    ts: message.ts,
    bot_id: ws.app.botId,
    app_id: ws.app.id,
    text: message.text,
    team: ws.team.id,
    bot_profile: { id: ws.app.botId, app_id: ws.app.id, name: ws.app.name, deleted: false, team_id: ws.team.id },
    ...(message.editedTs ? { edited: { user: ws.app.botId, ts: message.editedTs } } : {}),
    blocks: message.blocks,
  };
}

// ── Web API ─────────────────────────────────────────────────────────────────

function readArgs(req) {
  const type = String(req.headers['content-type'] ?? '').toLowerCase();
  if (!type) return req.rawBody ? { error: 'missing_post_type' } : { args: {}, json: false };
  if (type.startsWith('application/json')) {
    let parsed;
    try { parsed = JSON.parse(req.rawBody || '{}'); } catch { return { error: 'invalid_json' }; }
    if (!isObject(parsed)) return { error: 'json_not_object' };
    return { args: parsed, json: true, warnings: /charset=/.test(type) ? [] : ['missing_charset'] };
  }
  if (type.startsWith('application/x-www-form-urlencoded')) {
    return { args: Object.fromEntries(new URLSearchParams(req.rawBody)), json: false };
  }
  return { error: 'invalid_post_type' };
}

function tokenError(ws, req, parsed) {
  const bearer = /^Bearer\s+(\S+)\s*$/i.exec(String(req.headers.authorization ?? ''))?.[1];
  // A token inside a JSON body is ignored by Slack: JSON requests authenticate with the header only.
  const token = bearer ?? (!parsed.json && typeof parsed.args.token === 'string' ? parsed.args.token : null);
  if (!token) return 'not_authed';
  return sameSecret(token, ws.botToken) ? null : 'invalid_auth';
}

function readContent(args) {
  const out = { text: undefined, blocks: undefined };
  if (args.text !== undefined) {
    if (typeof args.text !== 'string') return { error: 'invalid_arguments', messages: ['[ERROR] text must be a string'] };
    if (args.text.length > MAX_TEXT_LENGTH) return { error: 'msg_too_long' };
    out.text = args.text;
  }
  if (args.blocks !== undefined) {
    let blocks = args.blocks;
    if (typeof blocks === 'string') {
      try { blocks = JSON.parse(blocks); } catch { return { error: 'invalid_blocks_format' }; }
    }
    if (!Array.isArray(blocks)) return { error: 'invalid_blocks_format' };
    const messages = validateBlocks(blocks);
    if (messages.length > 0) return { error: 'invalid_blocks', messages };
    out.blocks = normalizeBlocks(blocks);
  }
  return out;
}

const contentError = (content) => ({
  ok: false,
  error: content.error,
  ...(content.messages ? { response_metadata: { messages: content.messages } } : {}),
});

function postMessage(hub, args) {
  const ws = workspace(hub);
  if (typeof args.channel !== 'string' || args.channel === '') {
    return { ok: false, error: 'invalid_arguments', response_metadata: { messages: ['[ERROR] missing required field: channel'] } };
  }
  // chat.postMessage takes a channel id or a channel name.
  const wanted = args.channel.replace(/^#/, '');
  if (wanted !== ws.channel.id && wanted !== ws.channel.name) return { ok: false, error: 'channel_not_found' };

  const content = readContent(args);
  if (content.error) return contentError(content);
  if (!content.text && !(content.blocks?.length > 0) && args.attachments === undefined) return { ok: false, error: 'no_text' };

  const message = {
    channel: ws.channel.id,
    ts: nextTs(hub),
    editedTs: null,
    text: content.text ?? '',
    blocks: content.blocks ?? [],
    receivedAt: Date.now(),
    clearedAt: null,
  };
  message.actionId = findActionId(message);
  message.state = buttonsOf(message).some((b) => decisionOf(b.element)) ? 'pending' : 'info';
  stateOf(hub).messages.push(message);
  if (message.state === 'pending') {
    hub.record(ID, 'delivered', { actionId: message.actionId, messageId: message.ts });
    if (!message.actionId) hub.record(ID, 'info', { messageId: message.ts, warning: 'approval message carries no action id (act_...)' });
  } else {
    hub.record(ID, 'info', { actionId: message.actionId, messageId: message.ts, note: 'message without decision buttons' });
  }
  return { ok: true, channel: message.channel, ts: message.ts, message: apiMessage(ws, message) };
}

function updateMessage(hub, args) {
  const ws = workspace(hub);
  // chat.update takes a channel id only. A channel name does not resolve here.
  if (typeof args.channel !== 'string' || args.channel !== ws.channel.id) return { ok: false, error: 'channel_not_found' };
  if (typeof args.ts !== 'string' || args.ts === '') {
    return { ok: false, error: 'invalid_arguments', response_metadata: { messages: ['[ERROR] missing required field: ts'] } };
  }
  const message = stateOf(hub).messages.find((m) => m.ts === args.ts);
  if (!message) return { ok: false, error: 'message_not_found' };

  const content = readContent(args);
  if (content.error) return contentError(content);
  if (content.text === undefined && content.blocks === undefined && args.attachments === undefined) return { ok: false, error: 'no_text' };

  if (content.text !== undefined) message.text = content.text;
  if (content.blocks !== undefined) message.blocks = content.blocks;
  message.editedTs = nextTs(hub);

  const stillAsks = buttonsOf(message).some((b) => decisionOf(b.element));
  if (stillAsks) {
    hub.record(ID, 'info', { actionId: message.actionId, messageId: message.ts, note: 'message updated, buttons kept' });
  } else if (message.state !== 'cleared') {
    message.state = 'cleared';
    message.clearedAt = Date.now();
    hub.record(ID, 'cleared', { actionId: message.actionId, messageId: message.ts });
  }
  return { ok: true, channel: message.channel, ts: message.ts, text: message.text, message: apiMessage(ws, message) };
}

function authTest(hub) {
  const ws = workspace(hub);
  return {
    ok: true,
    url: `https://${ws.team.domain}.slack.com/`,
    team: ws.team.domain,
    user: 'dashclaw',
    team_id: ws.team.id,
    user_id: ws.app.userId,
    bot_id: ws.app.botId,
    is_enterprise_install: false,
  };
}

const METHODS = new Map([
  ['chat.postMessage', postMessage],
  ['chat.update', updateMessage],
  ['auth.test', authTest],
]);

function handleApi(hub, req, res) {
  const method = METHODS.get(req.params.method);
  if (!method) return res.json(200, { ok: false, error: 'unknown_method', req_method: req.params.method });
  const parsed = readArgs(req);
  if (parsed.error) return res.json(200, { ok: false, error: parsed.error });
  const authError = tokenError(workspace(hub), req, parsed);
  if (authError) return res.json(200, { ok: false, error: authError });
  const out = method(hub, parsed.args);
  if (out.ok && parsed.warnings?.length > 0) {
    out.warning = parsed.warnings.join(',');
    out.response_metadata = { ...(out.response_metadata ?? {}), warnings: parsed.warnings };
  }
  return res.json(200, out);
}

// ── Phone view ──────────────────────────────────────────────────────────────

const unescapeEntities = (text) => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/** mrkdwn as a person reads it: mentions become names, bold markers and escapes go away. */
function readable(ws, text) {
  return unescapeEntities(String(text ?? '')
    .replace(/<@([A-Z0-9]+)>/g, (_, id) => `@${ws.members.find((m) => m.id === id)?.name ?? id}`)
    .replace(/<([^|>\s]+)\|([^>]+)>/g, '$2')
    .replace(/\*([^*\n]+)\*/g, '$1'));
}

function viewOf(ws, message) {
  const lines = [];
  const links = [];
  let title = null;
  let code = null;
  let footer = null;
  for (const block of message.blocks) {
    if (block.type === 'header' && title === null) {
      title = readable(ws, block.text?.text);
    } else if (block.type === 'section') {
      const raw = String(block.text?.text ?? '');
      const fence = /^```\n?([\s\S]*?)\n?```$/.exec(raw.trim());
      // The fenced block is the agent's exact command: show it untouched apart from Slack's three escapes.
      if (fence && code === null) code = unescapeEntities(fence[1]);
      else if (raw) lines.push(...readable(ws, raw).split('\n').filter(Boolean));
      for (const field of block.fields ?? []) lines.push(readable(ws, field?.text).split('\n').filter(Boolean).join(': '));
    } else if (block.type === 'context') {
      footer = (block.elements ?? []).filter((el) => typeof el?.text === 'string').map((el) => readable(ws, el.text)).join(' ');
    } else if (block.type === 'actions') {
      for (const el of block.elements ?? []) {
        if (el?.type === 'button' && el.url) links.push({ label: String(el.text?.text ?? 'Open'), href: el.url });
      }
    }
  }
  const buttons = buttonsOf(message)
    .map(({ element }) => ({ element, decision: decisionOf(element) }))
    .filter((b) => b.decision)
    .map(({ element, decision }) => ({
      label: String(element.text?.text ?? decision),
      decision,
      style: element.style === 'primary' ? 'primary' : element.style === 'danger' ? 'danger' : 'default',
      ...(element.confirm ? { confirm: readable(ws, element.confirm.text?.text) } : {}),
    }));

  const cleared = message.state === 'cleared';
  const resolvedText = cleared ? (readable(ws, message.text) || lines[0] || 'Updated') : null;
  if (cleared && lines[0] === resolvedText) lines.shift();
  return {
    id: message.ts,
    actionId: message.actionId,
    state: message.state,
    from: `#${ws.channel.name} · ${ws.app.name} (app)`,
    title,
    lines,
    code,
    footer,
    buttons,
    links,
    resolvedText,
    receivedAt: message.receivedAt,
    clearedAt: message.clearedAt,
  };
}

// ── Clicks ──────────────────────────────────────────────────────────────────

function sign(secret, timestamp, rawBody) {
  return `v0=${crypto.createHmac('sha256', secret).update(`v0:${timestamp}:${rawBody}`, 'utf8').digest('hex')}`;
}

function findPending(st, input) {
  const pending = st.messages.filter((m) => m.state === 'pending');
  const message = input.messageId
    ? pending.find((m) => m.ts === String(input.messageId))
    : input.actionId
      ? pending.findLast((m) => m.actionId === input.actionId)
      : pending.at(-1);
  if (!message) {
    const target = input.messageId ? `message ${input.messageId}` : input.actionId ? `action ${input.actionId}` : 'any action';
    throw new Error(`Slack has no pending approval message for ${target}`);
  }
  return message;
}

function whoClicks(ws, as) {
  if (as === undefined || as === null || as === '') return ws.members[0];
  if (as === 'intruder') return ws.members.find((m) => !m.approver);
  const member = ws.members.find((m) => m.key === as || m.id === as);
  if (!member) throw new Error(`Slack has no member "${as}". Use 'intruder', ${ws.members.map((m) => `'${m.key}'`).join(' or ')}`);
  return member;
}

/** The buttons app/lib/approval-channels/slack.ts writes, naming any approval. Slack does not care who wrote them. */
function writtenButton(actionId, decision) {
  const allow = decision === 'allow';
  return {
    blockId: 'dashclaw_actions',
    element: {
      type: 'button', action_id: allow ? 'dashclaw_approve' : 'dashclaw_deny', value: `${allow ? 'ap' : 'dn'}:${actionId}`,
      text: { type: 'plain_text', text: allow ? 'Approve' : 'Deny' }, style: allow ? 'primary' : 'danger',
    },
  };
}

/** What was pressed, for a press on something else than the card DashClaw sent for this approval. */
function pressedInstead(hub, ws, st, { tamper, message, card }) {
  if (tamper === 'other_message') return { ...message, ts: nextTs(hub) };
  if (tamper === 'other_channel') return { ...message, channel: `C0${hub.secret('slack:some-other-channel', 16).slice(0, 9).toUpperCase()}` };
  if (tamper === 'other_card') {
    const other = st.messages.findLast((m) => m.actionId === card && m.ts !== message.ts);
    if (!card || !other) throw new Error('other_card needs the action id of another request with a Slack card, as "card"');
    return other;
  }
  return message;
}

async function deliver(hub, st, actionId, request, { remember = true } = {}) {
  if (remember) {
    st.lastCallback = request;
    if (actionId) st.lastCallbacks.set(actionId, request);
  }
  const res = await hub.callDashclaw(ID, request.path, { method: request.method, headers: request.headers, body: request.body });
  return {
    status: res.status,
    body: res.body,
    captureId: res.captureId,
    // Slack ignores the answer body for a button click. Anything but a 200 shows the person an error.
    ...(res.status === 200 ? {} : { reply: `Slack shows a warning next to the button: the app answered HTTP ${res.status || 'nothing'}.` }),
  };
}

async function act(hub, input = {}) {
  const st = stateOf(hub);
  const ws = workspace(hub);
  const tamper = input.tamper || null;
  if (tamper && !TAMPER_MODES.includes(tamper)) throw new Error(`Slack does not know tamper mode "${tamper}". Use ${TAMPER_MODES.join(', ')}`);

  if (tamper === 'replay') {
    const actionId = input.actionId ?? st.messages.find((m) => m.ts === String(input.messageId ?? ''))?.actionId;
    const last = actionId ? st.lastCallbacks.get(actionId) : st.lastCallback;
    if (!last) throw new Error(`Slack has not sent a callback for ${actionId ?? 'any action'} yet, so there is nothing to replay`);
    return deliver(hub, st, actionId, last, { remember: false });
  }

  if (input.decision !== 'allow' && input.decision !== 'deny') throw new Error("decision must be 'allow' or 'deny'");
  const asked = tamper === 'missing_button' ? st.messages.findLast((m) => m.actionId === input.actionId) : findPending(st, input);
  if (!asked) throw new Error(`Slack has no message for action ${input.actionId}`);
  const button = tamper === 'missing_button' ? writtenButton(asked.actionId, input.decision)
    : buttonsOf(asked).find((b) => decisionOf(b.element) === input.decision);
  const message = pressedInstead(hub, ws, st, { tamper, message: asked, card: input.card });
  if (!button) throw new Error(`The Slack message for ${message.actionId ?? message.ts} has no ${input.decision} button`);
  const named = tamper !== 'no_container';
  const member = whoClicks(ws, input.as);

  const { element } = button;
  const payload = {
    type: 'block_actions',
    user: { id: member.id, username: member.username, name: member.username, team_id: ws.team.id },
    api_app_id: ws.app.id,
    token: ws.verificationToken,
    ...(named ? { container: { type: 'message', message_ts: message.ts, channel_id: message.channel, is_ephemeral: false } } : {}),
    trigger_id: `${Date.now()}.${parseInt(ws.team.id.slice(2), 16)}.${crypto.randomBytes(16).toString('hex')}`,
    team: { id: ws.team.id, domain: ws.team.domain },
    enterprise: null,
    is_enterprise_install: false,
    ...(named ? {
      channel: { id: message.channel, name: message.channel === ws.channel.id ? ws.channel.name : 'random' },
      message: apiMessage(ws, message),
    } : {}),
    state: { values: {} },
    // DashClaw addresses messages by channel and ts and never calls this. Nothing is served there.
    response_url: `${hub.url}/slack/actions/${ws.team.id}/${Date.now()}/${crypto.randomBytes(12).toString('hex')}`,
    actions: [{
      action_id: element.action_id,
      block_id: button.blockId,
      text: element.text,
      ...(element.value !== undefined ? { value: element.value } : {}),
      ...(element.style !== undefined ? { style: element.style } : {}),
      type: 'button',
      action_ts: nextTs(hub),
    }],
  };

  const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
  const timestamp = String(Math.floor(Date.now() / 1000) - (tamper === 'stale' ? 2 * 60 * 60 : 0));
  const secret = tamper === 'bad_signature' ? hub.secret('slack:not-the-signing-secret', 16) : ws.signingSecret;
  return deliver(hub, st, asked.actionId, {
    method: 'POST',
    path: CALLBACK_PATH,
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json,*/*',
      'User-Agent': 'Slackbot 1.0 (+https://api.slack.com/robots)',
      'X-Slack-Request-Timestamp': timestamp,
      'X-Slack-Signature': sign(secret, timestamp, body),
    },
    body,
  });
}

const slackEmulator = {
  id: ID,
  label: 'Slack',
  accent: '#611f69',

  env(hub) {
    const ws = workspace(hub);
    return {
      SLACK_BOT_TOKEN: ws.botToken,
      SLACK_SIGNING_SECRET: ws.signingSecret,
      SLACK_APPROVAL_CHANNEL_ID: ws.channel.id,
      SLACK_APPROVER_USER_IDS: ws.members.filter((m) => m.approver).map((m) => m.id).join(','),
      SLACK_TEAM_ID: ws.team.id,
      // Env level channel settings only apply to this org (app/lib/approval-channels/config.ts).
      DASHCLAW_APPROVAL_CHANNEL_ORG_ID: hub.orgId,
    };
  },

  register(hub) {
    hub.route('POST', `${API}/:method`, (req, res) => handleApi(hub, req, res));
  },

  snapshot(hub) {
    const ws = workspace(hub);
    return { messages: stateOf(hub).messages.map((m) => viewOf(ws, m)) };
  },

  act,
};

export default slackEmulator;
