/**
 * Telegram emulator (Bot API).
 *
 * The provider side of the wire that app/lib/telegramApprovals.ts and
 * app/api/telegram/webhook/route.ts talk to:
 *
 *   Bot API  /telegram/bot<token>/<method> for sendMessage, editMessageText,
 *            editMessageReplyMarkup, answerCallbackQuery, deleteMessage and getMe,
 *            with Telegram's limits (4096 characters of text, 64 bytes of
 *            callback_data, 200 characters of answer text) and error shapes.
 *   Tap      POST <DashClaw>/api/telegram/webhook with an Update carrying a
 *            callback_query, and the webhook secret in X-Telegram-Bot-Api-Secret-Token.
 *
 * The bot has a private chat with Ann, the admin. Mallory is another Telegram
 * user. The callback_data of the tapped button is echoed byte for byte: this
 * module never looks inside it. The action id is read from the message text.
 *
 * act() input beyond the shared contract:
 *   as      'intruder' (Mallory taps the same message), or 'ann'. Default is Ann.
 *   tamper  'bad_signature' (wrong secret header)
 *           'stale'  Telegram's scheme has no timestamp: the secret header is static. The update
 *                    is sent with an update_id older than any this hub issued, a message.date two
 *                    hours old, and a callback query Telegram would no longer let the bot answer.
 *           'replay'
 */
import crypto from 'node:crypto';

const ID = 'telegram';
const CALLBACK_PATH = '/api/telegram/webhook';
const TEXT_LIMIT = 4096;
const CALLBACK_DATA_LIMIT = 64;
const ANSWER_TEXT_LIMIT = 200;
const ACTION_ID_RE = /act_[A-Za-z0-9_-]{1,80}/;
const ACTION_ID_LINE_RE = new RegExp(`^${ACTION_ID_RE.source}$`);
const TAMPER_MODES = ['bad_signature', 'stale', 'replay'];
/** A button does exactly one thing. These are the fields that say which. */
const BUTTON_ACTIONS = [
  'callback_data', 'url', 'web_app', 'login_url', 'switch_inline_query',
  'switch_inline_query_current_chat', 'switch_inline_query_chosen_chat', 'copy_text', 'callback_game', 'pay',
];

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nowSeconds = () => Math.floor(Date.now() / 1000);

// ── Bot and people (stable for the life of the hub process) ─────────────────

function directory(hub) {
  const number = (name, base, span) => base + (parseInt(hub.secret(`telegram:${name}`, 8).slice(0, 12), 16) % span);
  const botId = number('bot-id', 7_000_000_000, 900_000_000);
  const user = (key, firstName, approver) => ({
    key,
    approver,
    profile: { id: number(`user:${key}`, 100_000_000, 900_000_000), is_bot: false, first_name: firstName, username: `${key}_emulated`, language_code: 'en' },
  });
  const ann = user('ann', 'Ann', true);
  return {
    bot: { id: botId, is_bot: true, first_name: 'DashClaw', username: 'dashclaw_emulated_bot' },
    botToken: `${botId}:AA${hub.secret('telegram:bot-token', 24).slice(0, 33)}`,
    // Telegram only allows A-Z, a-z, 0-9, _ and - in a webhook secret.
    webhookSecret: hub.secret('telegram:webhook-secret', 24),
    chat: { id: ann.profile.id, first_name: ann.profile.first_name, username: ann.profile.username, type: 'private' },
    chatInstance: String(BigInt(`0x${hub.secret('telegram:chat-instance', 8).slice(0, 15)}`)),
    people: [ann, user('mallory', 'Mallory', false)],
  };
}

function stateOf(hub) {
  const st = hub.state(ID);
  st.lastCallbacks ??= new Map();
  st.queries ??= new Map();
  return st;
}

/**
 * Ids keep counting across a reset and start higher on every hub run, so an
 * edit DashClaw sends for an old message can never land on a newer one.
 */
const counters = new WeakMap();
function countersOf(hub) {
  if (!counters.has(hub)) {
    const base = nowSeconds() - 1_700_000_000;
    counters.set(hub, { messageId: base, updateId: base, firstUpdateId: base, staleUpdates: 0 });
  }
  return counters.get(hub);
}

function sameSecret(given, expected) {
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

// ── Bot API plumbing ────────────────────────────────────────────────────────

const ok = (res, result) => res.json(200, { ok: true, result });
const bad = (res, description, code = 400) => res.json(code, { ok: false, error_code: code, description });

/** Telegram takes parameters from the query string, a form body or a JSON body. */
function readParams(req) {
  const params = Object.fromEntries(req.query);
  const type = String(req.headers['content-type'] ?? '').toLowerCase();
  if (!req.rawBody) return { params };
  if (type.startsWith('application/json')) {
    let parsed;
    try { parsed = JSON.parse(req.rawBody); } catch { parsed = null; }
    if (!isObject(parsed)) return { error: "Bad Request: can't parse JSON object" };
    Object.assign(params, parsed);
  } else if (type.startsWith('application/x-www-form-urlencoded')) {
    Object.assign(params, Object.fromEntries(new URLSearchParams(req.rawBody)));
  }
  return { params };
}

/** Check an inline keyboard the way Telegram does. Returns { keyboard } (null when there is none) or { error }. */
function readKeyboard(raw) {
  if (raw === undefined || raw === null || raw === '') return { keyboard: null };
  let markup = raw;
  if (typeof markup === 'string') {
    try { markup = JSON.parse(markup); } catch { markup = null; }
  }
  if (!isObject(markup)) return { error: "Bad Request: can't parse reply keyboard markup JSON object" };
  if (markup.inline_keyboard === undefined) return { keyboard: null };
  if (!Array.isArray(markup.inline_keyboard)) {
    return { error: 'Bad Request: can\'t parse inline keyboard: Field "inline_keyboard" of the InlineKeyboardMarkup must be an Array' };
  }
  for (const row of markup.inline_keyboard) {
    if (!Array.isArray(row)) return { error: "Bad Request: can't parse inline keyboard: InlineKeyboardMarkup row must be an Array" };
    for (const button of row) {
      if (!isObject(button)) return { error: "Bad Request: can't parse inline keyboard button: InlineKeyboardButton must be an Object" };
      if (typeof button.text !== 'string' || button.text === '') {
        return { error: 'Bad Request: can\'t parse inline keyboard button: Field "text" must be of type String' };
      }
      if (BUTTON_ACTIONS.filter((field) => button[field] !== undefined).length !== 1) {
        return { error: "Bad Request: can't parse inline keyboard button: Text buttons are unallowed in the inline keyboard" };
      }
      if (button.callback_data !== undefined) {
        const bytes = typeof button.callback_data === 'string' ? Buffer.byteLength(button.callback_data, 'utf8') : 0;
        if (bytes < 1 || bytes > CALLBACK_DATA_LIMIT) return { error: 'Bad Request: BUTTON_DATA_INVALID' };
      }
    }
  }
  const rows = structuredClone(markup.inline_keyboard).filter((row) => row.length > 0);
  return { keyboard: rows.length > 0 ? rows : null };
}

function readText(params) {
  const text = params.text === undefined || params.text === null ? '' : String(params.text);
  if (text.trim() === '') return { error: 'Bad Request: message text is empty' };
  if (text.length > TEXT_LIMIT) return { error: 'Bad Request: message is too long' };
  return { text };
}

// ── Stored messages ─────────────────────────────────────────────────────────

/** The decision a person would read off a button. Only the label is looked at. */
function decisionOf(button) {
  const label = String(button.text ?? '').toLowerCase();
  if (/\b(approve|allow|accept)\b/.test(label)) return 'allow';
  if (/\b(deny|reject|decline)\b/.test(label)) return 'deny';
  return null;
}

const tapButtons = (message) => (message.keyboard ?? []).flat().filter((b) => typeof b.callback_data === 'string');
const asksForDecision = (message) => tapButtons(message).some((b) => decisionOf(b));

/** The approval message carries the action id on a line of its own. A mention inside a sentence is the fallback. */
function findActionId(text) {
  const own = text.split('\n').map((line) => line.trim()).findLast((line) => ACTION_ID_LINE_RE.test(line));
  return own ?? (ACTION_ID_RE.exec(text) ?? [null])[0];
}

function apiMessage(dir, message) {
  return {
    message_id: message.message_id,
    from: dir.bot,
    chat: dir.chat,
    date: message.date,
    ...(message.edit_date ? { edit_date: message.edit_date } : {}),
    text: message.text,
    ...(message.keyboard ? { reply_markup: { inline_keyboard: message.keyboard } } : {}),
  };
}

function markCleared(hub, message) {
  if (message.state === 'cleared') return;
  message.state = 'cleared';
  message.clearedAt = Date.now();
  hub.record(ID, 'cleared', { actionId: message.actionId, messageId: String(message.message_id) });
}

/** Find the message an edit names. Answers and returns null when Telegram would refuse. */
function messageToEdit(hub, dir, params, res, verb = 'edit') {
  if (params.chat_id === undefined || params.chat_id === '') { bad(res, 'Bad Request: chat_id is empty'); return null; }
  if (String(params.chat_id) !== String(dir.chat.id)) { bad(res, 'Bad Request: chat not found'); return null; }
  if (params.message_id === undefined || params.message_id === '') { bad(res, 'Bad Request: message identifier is not specified'); return null; }
  const message = stateOf(hub).messages.find((m) => String(m.message_id) === String(params.message_id) && !m.deleted);
  if (!message) { bad(res, `Bad Request: message to ${verb} not found`); return null; }
  return message;
}

function applyEdit(hub, dir, message, next, res) {
  if (next.text === message.text && JSON.stringify(next.keyboard) === JSON.stringify(message.keyboard)) {
    return bad(res, 'Bad Request: message is not modified: specified new message content and reply markup are exactly the same as a current content and reply markup of the message');
  }
  message.text = next.text;
  message.keyboard = next.keyboard;
  message.edit_date = nowSeconds();
  if (asksForDecision(message)) {
    hub.record(ID, 'info', { actionId: message.actionId, messageId: String(message.message_id), note: 'message edited, buttons kept' });
  } else {
    markCleared(hub, message);
  }
  return ok(res, apiMessage(dir, message));
}

// ── Bot API methods ─────────────────────────────────────────────────────────

function sendMessage(hub, dir, params, res) {
  if (params.chat_id === undefined || params.chat_id === '') return bad(res, 'Bad Request: chat_id is empty');
  if (String(params.chat_id) !== String(dir.chat.id)) return bad(res, 'Bad Request: chat not found');
  const content = readText(params);
  if (content.error) return bad(res, content.error);
  const markup = readKeyboard(params.reply_markup);
  if (markup.error) return bad(res, markup.error);

  const message = {
    message_id: countersOf(hub).messageId += 1,
    date: nowSeconds(),
    edit_date: null,
    text: content.text,
    keyboard: markup.keyboard,
    actionId: findActionId(content.text),
    receivedAt: Date.now(),
    clearedAt: null,
  };
  message.state = asksForDecision(message) ? 'pending' : 'info';
  stateOf(hub).messages.push(message);
  const detail = { actionId: message.actionId, messageId: String(message.message_id) };
  if (message.state === 'pending') {
    hub.record(ID, 'delivered', detail);
    if (!message.actionId) hub.record(ID, 'info', { ...detail, warning: 'approval message carries no action id (act_...) in its text' });
  } else {
    hub.record(ID, 'info', { ...detail, note: 'message without decision buttons' });
  }
  return ok(res, apiMessage(dir, message));
}

function editMessageText(hub, dir, params, res) {
  const message = messageToEdit(hub, dir, params, res);
  if (!message) return undefined;
  const content = readText(params);
  if (content.error) return bad(res, content.error);
  // Leaving reply_markup out of an edit removes the keyboard, the same as sending an empty one.
  const markup = readKeyboard(params.reply_markup);
  if (markup.error) return bad(res, markup.error);
  return applyEdit(hub, dir, message, { text: content.text, keyboard: markup.keyboard }, res);
}

function editMessageReplyMarkup(hub, dir, params, res) {
  const message = messageToEdit(hub, dir, params, res);
  if (!message) return undefined;
  const markup = readKeyboard(params.reply_markup);
  if (markup.error) return bad(res, markup.error);
  return applyEdit(hub, dir, message, { text: message.text, keyboard: markup.keyboard }, res);
}

function deleteMessage(hub, dir, params, res) {
  const message = messageToEdit(hub, dir, params, res, 'delete');
  if (!message) return undefined;
  message.deleted = true;
  message.keyboard = null;
  markCleared(hub, message);
  return ok(res, true);
}

function answerCallbackQuery(hub, dir, params, res) {
  const query = stateOf(hub).queries.get(String(params.callback_query_id ?? ''));
  if (!query || query.answered || query.expired) {
    return bad(res, 'Bad Request: query is too old and response timeout expired or query ID is invalid');
  }
  const text = params.text === undefined || params.text === null ? '' : String(params.text);
  if (text.length > ANSWER_TEXT_LIMIT) return bad(res, 'Bad Request: MESSAGE_TOO_LONG');
  query.answered = true;
  query.answer = { text, showAlert: params.show_alert === true || params.show_alert === 'true' };
  return ok(res, true);
}

function getMe(hub, dir, params, res) {
  return ok(res, { ...dir.bot, can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false });
}

// Method names are not case sensitive on the real API.
const METHODS = new Map([
  ['sendmessage', sendMessage],
  ['editmessagetext', editMessageText],
  ['editmessagereplymarkup', editMessageReplyMarkup],
  ['deletemessage', deleteMessage],
  ['answercallbackquery', answerCallbackQuery],
  ['getme', getMe],
]);

function handleApi(hub, req, res) {
  const dir = directory(hub);
  if (!req.params.bot.startsWith('bot')) return bad(res, 'Not Found', 404);
  if (!sameSecret(req.params.bot.slice(3), dir.botToken)) return bad(res, 'Unauthorized', 401);
  const method = METHODS.get(req.params.method.toLowerCase());
  if (!method) return bad(res, 'Not Found: method not found', 404);
  const read = readParams(req);
  if (read.error) return bad(res, read.error);
  return method(hub, dir, read.params, res);
}

// ── Phone view ──────────────────────────────────────────────────────────────

function viewOf(dir, message) {
  const all = message.deleted ? ['This message was deleted.'] : message.text.split('\n');
  const idAt = message.actionId ? all.findLastIndex((line) => line.trim() === message.actionId) : -1;
  const requestAt = all.findIndex((line, i) => i > 0 && line.startsWith('Request: '));
  // What is asked for, over as many lines as it has. It runs from "Request: " to the action id line.
  const requestEnd = idAt > requestAt ? idAt : all.length;
  const code = requestAt > 0 ? all.slice(requestAt, requestEnd).join('\n').slice('Request: '.length).trimEnd() : null;
  const body = all.filter((line, i) => i > 0 && i !== idAt && !(requestAt > 0 && i >= requestAt && i < requestEnd));
  const cleared = message.state === 'cleared';
  const flat = (message.keyboard ?? []).flat();
  return {
    id: String(message.message_id),
    actionId: message.actionId,
    state: message.state,
    from: `${dir.bot.first_name} bot · private chat with ${dir.chat.first_name}`,
    title: cleared ? null : all[0],
    lines: body.filter((line) => line.trim() !== ''),
    code,
    footer: idAt >= 0 ? message.actionId : null,
    buttons: tapButtons(message)
      .map((button) => ({ button, decision: decisionOf(button) }))
      .filter((b) => b.decision)
      .map(({ button, decision }) => ({ label: button.text, decision, style: decision === 'allow' ? 'primary' : 'danger' })),
    links: flat.filter((b) => typeof b.url === 'string').map((b) => ({ label: b.text, href: b.url })),
    resolvedText: cleared ? all[0] : null,
    receivedAt: message.receivedAt,
    clearedAt: message.clearedAt,
  };
}

// ── Taps ────────────────────────────────────────────────────────────────────

function findPending(st, input) {
  const pending = st.messages.filter((m) => m.state === 'pending');
  const message = input.messageId
    ? pending.find((m) => String(m.message_id) === String(input.messageId))
    : input.actionId
      ? pending.findLast((m) => m.actionId === input.actionId)
      : pending.at(-1);
  if (!message) {
    const target = input.messageId ? `message ${input.messageId}` : input.actionId ? `action ${input.actionId}` : 'any action';
    throw new Error(`Telegram has no pending approval message for ${target}`);
  }
  return message;
}

function whoTaps(dir, as) {
  if (as === undefined || as === null || as === '') return dir.people[0];
  if (as === 'intruder') return dir.people.find((p) => !p.approver);
  const person = dir.people.find((p) => p.key === as || String(p.profile.id) === String(as));
  if (!person) throw new Error(`Telegram has no user "${as}". Use 'intruder' or ${dir.people.map((p) => `'${p.key}'`).join(' or ')}`);
  return person;
}

async function deliver(hub, st, actionId, request, { remember = true, queryId = null } = {}) {
  if (remember) {
    st.lastCallback = request;
    if (actionId) st.lastCallbacks.set(actionId, request);
  }
  const res = await hub.callDashclaw(ID, request.path, { method: request.method, headers: request.headers, body: request.body });
  // The text of answerCallbackQuery is what the person sees as a toast over the chat.
  const answer = queryId ? st.queries.get(queryId)?.answer : null;
  return {
    status: res.status,
    body: res.body,
    captureId: res.captureId,
    ...(answer?.text ? { reply: answer.text } : {}),
  };
}

async function act(hub, input = {}) {
  const st = stateOf(hub);
  const dir = directory(hub);
  const tamper = input.tamper || null;
  if (tamper && !TAMPER_MODES.includes(tamper)) throw new Error(`Telegram does not know tamper mode "${tamper}". Use ${TAMPER_MODES.join(', ')}`);

  if (tamper === 'replay') {
    const actionId = input.actionId ?? st.messages.find((m) => String(m.message_id) === String(input.messageId ?? ''))?.actionId;
    const last = actionId ? st.lastCallbacks.get(actionId) : st.lastCallback;
    if (!last) throw new Error(`Telegram has not sent a callback for ${actionId ?? 'any action'} yet, so there is nothing to replay`);
    return deliver(hub, st, actionId, last, { remember: false });
  }

  if (input.decision !== 'allow' && input.decision !== 'deny') throw new Error("decision must be 'allow' or 'deny'");
  const message = findPending(st, input);
  const button = tapButtons(message).find((b) => decisionOf(b) === input.decision);
  if (!button) throw new Error(`The Telegram message for ${message.actionId ?? message.message_id} has no ${input.decision} button`);
  const person = whoTaps(dir, input.as);
  const stale = tamper === 'stale';
  const count = countersOf(hub);

  const queryId = String(crypto.randomBytes(8).readBigUInt64BE() >> 1n);
  st.queries.set(queryId, { messageId: message.message_id, answered: false, expired: stale, answer: null });
  const shown = apiMessage(dir, message);
  if (stale) {
    shown.date = nowSeconds() - 2 * 60 * 60;
    delete shown.edit_date;
  }
  const update = {
    update_id: stale ? count.firstUpdateId - (count.staleUpdates += 1) : (count.updateId += 1),
    callback_query: {
      id: queryId,
      from: person.profile,
      message: shown,
      chat_instance: dir.chatInstance,
      data: button.callback_data,
    },
  };
  return deliver(hub, st, message.actionId, {
    method: 'POST',
    path: CALLBACK_PATH,
    headers: {
      'Content-Type': 'application/json',
      'X-Telegram-Bot-Api-Secret-Token': tamper === 'bad_signature' ? hub.secret('telegram:not-the-webhook-secret', 24) : dir.webhookSecret,
    },
    body: JSON.stringify(update),
  }, { queryId });
}

const telegramEmulator = {
  id: ID,
  label: 'Telegram',
  accent: '#229ed9',

  env(hub) {
    const dir = directory(hub);
    return {
      TELEGRAM_BOT_TOKEN: dir.botToken,
      TELEGRAM_ADMIN_CHAT_ID: String(dir.chat.id),
      TELEGRAM_WEBHOOK_SECRET: dir.webhookSecret,
      TELEGRAM_APPROVER_ORG_ID: hub.orgId,
    };
  },

  register(hub) {
    for (const verb of ['GET', 'POST']) hub.route(verb, '/telegram/:bot/:method', (req, res) => handleApi(hub, req, res));
  },

  snapshot(hub) {
    const dir = directory(hub);
    return { messages: stateOf(hub).messages.map((m) => viewOf(dir, m)) };
  },

  act,
};

export default telegramEmulator;
