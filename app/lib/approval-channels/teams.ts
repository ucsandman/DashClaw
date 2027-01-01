/**
 * Microsoft Teams approvals, over the Bot Framework.
 *
 * Trust model. The Bot Framework signs a JWT that proves who is calling and
 * from which service URL. It is a bearer token and does NOT cover the request
 * body, so anyone who captures one can write any body, sender id included.
 * Nothing in the body is believed on its own:
 *
 *   who decided    Each approver has a 1:1 chat with the bot and gets their own
 *                  card. Its buttons carry a single use token bound to that
 *                  approver and to that button's decision. The token never
 *                  appears in anyone else's chat, and it is burned when it
 *                  arrives on a request that is refused.
 *   where cards go An install event is only a hint. Before a chat is stored,
 *                  Microsoft is asked who its members are.
 */
import crypto from 'node:crypto';
import { decodeProtectedHeader, importJWK, jwtVerify, type CryptoKey, type JWK } from 'jose';
import { mergeJsonObjectSetting } from '../repositories/settings.repository';
import { listSetting } from './config';
import { channelEmulatorUrl, isAllowedTeamsServiceUrl, providerApiBase } from './endpoints';
import { describeError, fitText, outcomeText, printableActionId, REVIEW_REQUIRED_TEXT } from './message';
import type {
  ApprovalMessageContent,
  CallbackContext,
  CallbackRequest,
  ChannelAdapter,
  ChannelConfig,
  ChannelHttpResponse,
  ClearContext,
  ResolveOutcome,
  SendContext,
  SentMessage,
  VerifiedCallback,
} from './types';

const CHANNEL_ID = 'msteams';
const TOKEN_ISSUER = 'https://api.botframework.com';
const BOT_SCOPE = 'https://api.botframework.com/.default';
const REAL_JWKS_ORIGIN = 'https://login.botframework.com';
const CARD_CONTENT_TYPE = 'application/vnd.microsoft.card.adaptive';

/** Bumped when the button payload changes. Cards of any other version are refused. */
const CARD_VERSION = 2;
const MAX_BUTTON_TOKEN_LENGTH = 64;

const REQUEST_TIMEOUT_MS = 2500;
const RESPOND_TIMEOUT_MS = 2500;
const CLEAR_TIMEOUT_MS = 4000;
const INSTALL_TIMEOUT_MS = 4000;
const CLOCK_TOLERANCE_S = 300;
const KEYS_TTL_MS = 60 * 60 * 1000;
const KEYS_REFETCH_MS = 5 * 60 * 1000;
const TOKEN_EARLY_EXPIRY_MS = 60 * 1000;
const MAX_CACHED_TOKENS = 200;
const REPLAY_TTL_S = 3600;
const GOAL_LIMIT = 3000;
const FIELD_LIMIT = 200;
const MAX_ID_LENGTH = 1024;
const MAX_JWT_LENGTH = 8192;

type Json = Record<string, unknown>;

function asObject(value: unknown): Json | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : null;
}

function asText(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** An id that is safe to place in a request path. encodeURIComponent leaves dots alone, so refuse those. */
function asId(value: unknown): string | null {
  const text = asText(value);
  return text && text.length <= MAX_ID_LENGTH && text !== '.' && text !== '..' ? text : null;
}

/** An allowlisted service URL without trailing slashes, or null. */
function asServiceUrl(value: unknown): string | null {
  const text = asText(value);
  if (!text || text.length > MAX_ID_LENGTH || /[?#]/.test(text)) return null;
  let end = text.length;
  while (end > 0 && text[end - 1] === '/') end -= 1;
  const trimmed = text.slice(0, end);
  return isAllowedTeamsServiceUrl(trimmed) ? trimmed : null;
}

// ---------------------------------------------------------------- settings

export interface TeamsConversationRef {
  serviceUrl: string;
  conversationId: string;
  tenantId: string;
}

/** Approver Entra id (lower case) to that person's own chat with the bot. */
export type TeamsConversationRefs = Map<string, TeamsConversationRef>;

/** Entra object ids are GUIDs, and a portal copy may differ in letter case. */
function asAadId(value: unknown): string | null {
  const id = asId(value)?.toLowerCase();
  return id && !/[\s,]/.test(id) ? id : null;
}

/** Read TEAMS_CONVERSATION_REF. Malformed entries, and entries on a host we refuse to call, are dropped. */
export function parseConversationRefs(raw: string | undefined): TeamsConversationRefs {
  const refs: TeamsConversationRefs = new Map();
  if (!raw) return refs;
  let parsed: Json | null;
  try {
    parsed = asObject(JSON.parse(raw));
  } catch {
    return refs;
  }
  for (const [key, entry] of Object.entries(parsed ?? {})) {
    const aadId = asAadId(key);
    const ref = asObject(entry);
    const serviceUrl = asServiceUrl(ref?.serviceUrl);
    const conversationId = asId(ref?.conversationId);
    const tenantId = asId(ref?.tenantId);
    if (aadId && serviceUrl && conversationId && tenantId) refs.set(aadId, { serviceUrl, conversationId, tenantId });
  }
  return refs;
}

function approverIds(config: ChannelConfig): Set<string> {
  return new Set(listSetting(config.TEAMS_APPROVER_AAD_IDS).map((id) => id.toLowerCase()));
}

/** The chats we may post to: current approvers only, in the configured tenant only. */
function approverRefs(config: ChannelConfig): TeamsConversationRefs {
  const approvers = approverIds(config);
  const tenant = config.TEAMS_TENANT_ID?.toLowerCase();
  return new Map([...parseConversationRefs(config.TEAMS_CONVERSATION_REF)]
    .filter(([id, ref]) => approvers.has(id) && ref.tenantId.toLowerCase() === tenant));
}

// ------------------------------------------------------------------- cards

/**
 * Teams renders markdown inside a TextBlock. An agent writes its own goal, so
 * a zero width space breaks the link syntax: "[Approve](https://...)" is then
 * shown as typed instead of becoming a link that hides where it goes.
 */
function plainText(text: string): string {
  return text.replaceAll('](', ']\u200b(');
}

function textBlock(text: string, extra: Json = {}): Json {
  return { type: 'TextBlock', text: plainText(text), wrap: true, ...extra };
}

function card(body: Json[], actions?: Json[]): Json {
  return {
    type: 'AdaptiveCard',
    $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
    version: '1.4', // typed-number-ok: the Adaptive Cards schema
    body,
    ...(actions ? { actions } : {}),
  };
}

/**
 * The pending approval card for one approver. It takes only the button tokens
 * and the plain approvals page: a signed link in a card would travel in
 * places we do not control, so there is no way to pass one in. Without buttons
 * the card says the request is answered in DashClaw.
 */
export function buildTeamsCard(
  content: ApprovalMessageContent,
  input: { buttons: { allow: string; deny: string } | null; approveUrl: string },
): Json {
  const fact = (title: string, value: string) => ({ title, value: plainText(fitText(value, FIELD_LIMIT)) });
  const { buttons } = input;
  return card(
    [
      textBlock(content.title, { weight: 'bolder', size: 'medium' }),
      ...content.plainLines.map((line) => textBlock(line)),
      {
        type: 'FactSet',
        facts: [
          fact('Agent', content.agent),
          fact('Action', content.actionType),
          fact('Risk', `${content.risk} (${content.reversibleLabel})`),
        ],
      },
      ...(content.goal ? [textBlock(fitText(content.goal, GOAL_LIMIT), { fontType: 'monospace' })] : []),
      ...(buttons ? [] : [textBlock(REVIEW_REQUIRED_TEXT)]),
      ...(content.actionId ? [textBlock(content.actionId, { isSubtle: true, size: 'small' })] : []),
    ],
    [
      ...(buttons ? [
        { type: 'Action.Submit', title: 'Approve', data: { dashclaw: { v: CARD_VERSION, d: 'allow', b: buttons.allow } } },
        {
          type: 'Action.Submit', title: 'Deny', style: 'destructive',
          data: { dashclaw: { v: CARD_VERSION, d: 'deny', b: buttons.deny } },
        },
      ] : []),
      { type: 'Action.OpenUrl', title: 'Open in DashClaw', url: input.approveUrl },
    ],
  );
}

/** The same card once answered: no buttons left to press. */
export function buildResolvedTeamsCard(input: { text: string; summary?: string | null; actionId?: string | null }): Json {
  return card([
    textBlock(input.text, { weight: 'bolder' }),
    ...(input.summary ? [textBlock(input.summary)] : []),
    ...(input.actionId ? [textBlock(input.actionId, { isSubtle: true, size: 'small' })] : []),
  ]);
}

function cardActivity(content: Json): Json {
  return { type: 'message', attachments: [{ contentType: CARD_CONTENT_TYPE, content }] };
}

// ---------------------------------------------------------------- outbound

const botTokens = new Map<string, { token: string; expiresAtMs: number }>();

/**
 * The cache key covers the secret as well as the app id. On an instance with
 * several orgs, naming another org's app id must not hand over its token.
 *
 * This is not a stored or checked password, so it is not a case for scrypt.
 * Microsoft checks the secret. The digest only names an entry in the map above,
 * next to the token itself, and never leaves this process. Code scanning
 * reports it as js/insufficient-password-hash.
 */
function botTokenKey(config: ChannelConfig): string {
  return crypto.createHash('sha256')
    .update(JSON.stringify([providerApiBase('teamsLogin'), config.TEAMS_TENANT_ID, config.TEAMS_APP_ID, config.TEAMS_APP_PASSWORD]))
    .digest('hex');
}

async function botToken(config: ChannelConfig, signal: AbortSignal): Promise<string> {
  const tenant = config.TEAMS_TENANT_ID;
  if (!tenant || !config.TEAMS_APP_ID || !config.TEAMS_APP_PASSWORD) throw new Error('Teams bot is not configured');
  const key = botTokenKey(config);
  const cached = botTokens.get(key);
  if (cached && cached.expiresAtMs > Date.now()) return cached.token;

  const res = await fetch(`${providerApiBase('teamsLogin')}/${encodeURIComponent(tenant)}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: config.TEAMS_APP_ID,
      client_secret: config.TEAMS_APP_PASSWORD,
      scope: BOT_SCOPE,
    }).toString(),
    redirect: 'error',
    signal,
  });
  if (!res.ok) throw new Error(`Teams token request failed with HTTP ${res.status}`);
  const data = asObject(await res.json());
  const token = asText(data?.access_token);
  if (!token) throw new Error('Teams token response had no access_token');
  const lifetimeMs = (Number(data?.expires_in) || 0) * 1000;
  if (botTokens.size >= MAX_CACHED_TOKENS) botTokens.clear();
  botTokens.set(key, { token, expiresAtMs: Date.now() + lifetimeMs - TOKEN_EARLY_EXPIRY_MS });
  return token;
}

/** Call one conversation on the Bot Connector API. Throws on any non success answer. */
async function callConnector(
  config: ChannelConfig,
  target: { serviceUrl: string; conversationId: string },
  request: { method: 'GET' | 'POST' | 'PUT'; path: string; body?: Json },
  signal: AbortSignal,
): Promise<Response> {
  const token = await botToken(config, signal);
  const res = await fetch(
    `${target.serviceUrl}/v3/conversations/${encodeURIComponent(target.conversationId)}/${request.path}`,
    {
      method: request.method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(request.body ? { body: JSON.stringify(request.body) } : {}),
      redirect: 'error',
      signal,
    },
  );
  if (!res.ok) {
    if (res.status === 401) botTokens.delete(botTokenKey(config));
    throw new Error(`Teams request failed with HTTP ${res.status}`);
  }
  return res;
}

async function updateCard(
  config: ChannelConfig,
  target: { serviceUrl: string; conversationId: string; activityId: string },
  content: Json,
  timeoutMs: number,
): Promise<void> {
  await callConnector(config, target, {
    method: 'PUT',
    path: `activities/${encodeURIComponent(target.activityId)}`,
    body: { ...cardActivity(content), id: target.activityId },
  }, AbortSignal.timeout(timeoutMs));
}

// ------------------------------------------------------- inbound: JWT keys

type SigningJwk = JWK & { endorsements?: unknown };

let signingKeys: { source: string; loadedAtMs: number; attemptedAtMs: number; keys: SigningJwk[] } | null = null;
let signingKeysInFlight: { source: string; work: Promise<SigningJwk[]> } | null = null;

/** Forget cached bot tokens and signing keys. For tests. */
export function __resetTeamsCachesForTests(): void {
  botTokens.clear();
  signingKeys = null;
  signingKeysInFlight = null;
}

/** The metadata document names the key set. Only Microsoft's own host (or the emulator itself) may serve it. */
function isTrustedJwksUri(raw: string): boolean {
  try {
    return new URL(raw).origin === (channelEmulatorUrl() ?? REAL_JWKS_ORIGIN);
  } catch {
    return false;
  }
}

async function getJson(url: string): Promise<Json | null> {
  const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`Bot Framework key request failed with HTTP ${res.status}`);
  return asObject(await res.json());
}

async function fetchSigningKeys(metadataUrl: string): Promise<SigningJwk[]> {
  const jwksUri = asText((await getJson(metadataUrl))?.jwks_uri);
  if (!jwksUri || !isTrustedJwksUri(jwksUri)) throw new Error('Bot Framework jwks_uri is not on a trusted origin');
  const keys = (await getJson(jwksUri))?.keys;
  if (!Array.isArray(keys)) throw new Error('Bot Framework key set is malformed');
  return keys.filter((k) => asObject(k) !== null) as SigningJwk[];
}

async function loadSigningKeys(source: string): Promise<SigningJwk[]> {
  if (signingKeysInFlight?.source !== source) {
    const work = fetchSigningKeys(source).finally(() => {
      if (signingKeysInFlight?.work === work) signingKeysInFlight = null;
    });
    signingKeysInFlight = { source, work };
  }
  const keys = await signingKeysInFlight.work;
  const now = Date.now();
  signingKeys = { source, loadedAtMs: now, attemptedAtMs: now, keys };
  return keys;
}

async function findSigningKey(kid: string): Promise<SigningJwk | null> {
  const source = providerApiBase('botFrameworkOpenId');
  const pick = (keys: SigningJwk[]) => keys.find((k) => k.kid === kid && k.kty === 'RSA') ?? null;
  const cached = signingKeys;
  if (!cached || cached.source !== source || Date.now() - cached.loadedAtMs >= KEYS_TTL_MS) {
    return pick(await loadSigningKeys(source));
  }
  const known = pick(cached.keys);
  if (known || Date.now() - cached.attemptedAtMs < KEYS_REFETCH_MS) return known;
  // Microsoft may have rotated its keys. The attempt is stamped first, so
  // made-up key ids cannot turn this endpoint into a request generator.
  cached.attemptedAtMs = Date.now();
  return pick(await loadSigningKeys(source));
}

/**
 * Verify the Bot Framework JWT. Returns its `serviceurl` claim, already
 * checked against the host allowlist. Throws on anything not proven.
 */
async function verifyBotFrameworkJwt(authorization: string | null, appId: string): Promise<string> {
  const token = authorization && authorization.length <= MAX_JWT_LENGTH
    ? /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.exec(authorization)?.[1]
    : undefined;
  if (!token) throw new Error('missing or malformed bearer token');

  const header = decodeProtectedHeader(token);
  if (header.alg !== 'RS256' || !header.kid) throw new Error('unexpected token algorithm or key id');
  const jwk = await findSigningKey(header.kid);
  if (!jwk) throw new Error('unknown signing key');
  if (!Array.isArray(jwk.endorsements) || !jwk.endorsements.includes(CHANNEL_ID)) {
    throw new Error('signing key is not endorsed for Teams');
  }

  const key = await importJWK({ kty: 'RSA', n: jwk.n, e: jwk.e }, 'RS256') as CryptoKey;
  const { payload } = await jwtVerify(token, key, {
    algorithms: ['RS256'],
    issuer: TOKEN_ISSUER,
    audience: appId,
    clockTolerance: CLOCK_TOLERANCE_S,
    requiredClaims: ['exp', 'aud', 'iss'],
  });
  if (payload.aud !== appId) throw new Error('token audience is not exactly this bot');
  const serviceUrl = asServiceUrl(payload.serviceurl);
  if (!serviceUrl) throw new Error('token service URL is missing or not allowed');
  return serviceUrl;
}

// ----------------------------------------------------- inbound: activities

const OK_RESPONSE: ChannelHttpResponse = {
  status: 200,
  headers: { 'content-type': 'application/json' },
  body: '{}',
};

/** True when this activity says the bot itself was just added to a chat. */
function isBotInstall(activity: Json): boolean {
  if (activity.type === 'installationUpdate') return activity.action === 'add';
  if (activity.type !== 'conversationUpdate' || !Array.isArray(activity.membersAdded)) return false;
  const botId = asText(asObject(activity.recipient)?.id);
  return botId !== null && activity.membersAdded.some((member) => asObject(member)?.id === botId);
}

/**
 * Remember an approver's chat, but only once Microsoft confirms that the chat
 * holds that one approver and nobody else. The event that got us here has an
 * unsigned body, so a forged or replayed install must not be able to choose
 * where approval cards are posted.
 */
async function confirmInstall(
  ctx: CallbackContext,
  claimed: { serviceUrl: string; conversationId: string; tenantId: string; aadId: string },
): Promise<void> {
  const { aadId, ...ref } = claimed;
  let members: unknown;
  try {
    const res = await callConnector(
      ctx.config, ref, { method: 'GET', path: 'members' }, AbortSignal.timeout(INSTALL_TIMEOUT_MS),
    );
    members = await res.json();
  } catch (err) {
    console.warn('[approval-channels] teams install not confirmed:', describeError(err));
    return;
  }
  const only = Array.isArray(members) && members.length === 1 ? asObject(members[0]) : null;
  const memberId = asAadId(only?.aadObjectId ?? only?.objectId);
  if (memberId !== aadId || !approverIds(ctx.config).has(aadId)) {
    console.warn(`[approval-channels] teams install ignored: chat members do not match approver ${aadId.slice(0, 8)}`);
    return;
  }
  // One statement that adds this approver's entry and keeps everyone else's.
  // Installs often arrive together (an admin rolls the app out to every
  // approver at once), and a read, change and write here would lose some.
  await mergeJsonObjectSetting(ctx.sql, ctx.orgId, {
    key: 'TEAMS_CONVERSATION_REF',
    entryKey: aadId,
    entry: ref,
    category: 'integration',
  });
}

/** What the clicked card turns into, or null when it should stay as it is. */
function outcomeCard(outcome: ResolveOutcome, personName: string): Json | null {
  if (outcome.status === 'expired' || outcome.status === 'already_resolved' || outcome.status === 'review_required') {
    return buildResolvedTeamsCard({ text: outcomeText(outcome) });
  }
  // A duplicate or a spent token must not overwrite "Approved by Ann", and
  // after an error the buttons stay so the person can try again.
  if (outcome.status !== 'resolved') return null;
  const { content } = outcome;
  return buildResolvedTeamsCard({
    text: `${outcome.decision === 'allow' ? 'Approved' : 'Denied'} by ${personName}`,
    summary: content.summary,
    actionId: content.actionId,
  });
}

async function verifyCallback(req: CallbackRequest, ctx: CallbackContext): Promise<VerifiedCallback> {
  let activity: Json | null;
  try {
    activity = asObject(JSON.parse(req.rawBody));
  } catch {
    activity = null;
  }
  // Nothing is authenticated yet. The one thing taken from the body here is a
  // button token to burn: if this request is refused, its token has leaked.
  const value = asObject(activity?.value);
  const submit = asObject(value?.dashclaw);
  const candidate = asText(submit?.b);
  const buttonToken = candidate && candidate.length <= MAX_BUTTON_TOKEN_LENGTH ? candidate : null;
  const reject = (reason: string): VerifiedCallback => (
    { kind: 'reject', reason, ...(buttonToken ? { burn: [buttonToken] } : {}) }
  );

  const { config } = ctx;
  const appId = config.TEAMS_APP_ID;
  const tenantId = config.TEAMS_TENANT_ID;
  if (!appId || !tenantId || approverIds(config).size === 0) {
    return reject('Teams is not configured to receive decisions');
  }

  let serviceUrl: string;
  try {
    serviceUrl = await verifyBotFrameworkJwt(req.headers.get('authorization'), appId);
  } catch (err) {
    return reject(`token not accepted: ${(err as Error)?.message ?? 'unknown error'}`);
  }

  if (!activity) return reject('malformed body');
  if (activity.channelId !== CHANNEL_ID) return reject('activity is not from Teams');
  if (asServiceUrl(activity.serviceUrl) !== serviceUrl) return reject('service URL does not match the token');
  const activityTenant = asText(asObject(asObject(activity.channelData)?.tenant)?.id);
  if (activityTenant?.toLowerCase() !== tenantId.toLowerCase()) return reject('wrong tenant');

  const from = asObject(activity.from);
  const aadId = asAadId(from?.aadObjectId);
  const approverId = aadId && approverIds(config).has(aadId) ? aadId : null;
  const conversation = asObject(activity.conversation);
  // Teams may add ";messageid=..." to name one thread of the same chat.
  const conversationId = asId(asText(conversation?.id)?.split(';messageid=')[0]);

  if (!value || !('dashclaw' in value)) {
    if (!isBotInstall(activity) || conversation?.conversationType !== 'personal' || !conversationId || !approverId) {
      return { kind: 'ack', response: OK_RESPONSE };
    }
    return {
      kind: 'ack',
      response: OK_RESPONSE,
      effect: (effectCtx) => confirmInstall(effectCtx, { serviceUrl, conversationId, tenantId, aadId: approverId }),
    };
  }

  // From here on the activity claims to be a click on one of our cards.
  if (activity.type !== 'message') return reject('card submit on an unexpected activity type');
  if (!approverId) return reject('sender is not an approver');
  const ref = approverRefs(config).get(approverId);
  if (!ref || !conversationId || ref.conversationId !== conversationId) {
    return reject('click did not come from this approver\'s own chat');
  }
  if (submit?.v !== CARD_VERSION || (submit.d !== 'allow' && submit.d !== 'deny') || !buttonToken) {
    return reject('card submit is not understood');
  }
  const activityId = asId(activity.id);
  if (!activityId) return reject('activity id is missing');

  const clickedCardId = asId(activity.replyToId);
  const personName = (asText(from?.name) ?? 'an approver').replace(/\s+/g, ' ').trim().slice(0, 80);
  return {
    kind: 'decision',
    decision: submit.d,
    // The pipeline refuses this token unless it was minted for this approver AND this decision.
    target: { buttonToken, recipient: approverId },
    actor: `teams:${approverId}`,
    ...(clickedCardId ? { messageId: clickedCardId } : {}),
    replay: { nonce: `${conversationId}:${activityId}`, ttlSeconds: REPLAY_TTL_S },
    async respond(outcome, respondCtx) {
      try {
        const updated = outcomeCard(outcome, personName);
        if (updated && clickedCardId) {
          await updateCard(respondCtx.config, { ...ref, serviceUrl, activityId: clickedCardId }, updated, RESPOND_TIMEOUT_MS);
        }
        // Microsoft moves chats between service URLs. The new one is taken from
        // the signed token, only after a click that carried a valid one time
        // button, and only once Microsoft confirms the chat under it.
        if (outcome.status === 'resolved' && serviceUrl !== ref.serviceUrl) {
          await confirmInstall(ctx, { serviceUrl, conversationId, tenantId, aadId: approverId });
        }
      } catch (err) {
        console.warn('[approval-channels] teams card update failed:', describeError(err));
      }
      return OK_RESPONSE;
    },
  };
}

// ----------------------------------------------------------------- adapter

export const teamsAdapter: ChannelAdapter = {
  id: 'teams',
  label: 'Microsoft Teams',
  buttonTokens: true,
  approvers: (config) => [...approverIds(config)],

  readiness(config) {
    const has = {
      TEAMS_APP_ID: Boolean(config.TEAMS_APP_ID),
      TEAMS_APP_PASSWORD: Boolean(config.TEAMS_APP_PASSWORD),
      TEAMS_TENANT_ID: Boolean(config.TEAMS_TENANT_ID),
      TEAMS_APPROVER_AAD_IDS: approverIds(config).size > 0,
      // Filled in by the adapter itself when an approver installs the DashClaw bot in their own chat.
      TEAMS_CONVERSATION_REF: approverRefs(config).size > 0,
    };
    return {
      canSend: has.TEAMS_APP_ID && has.TEAMS_APP_PASSWORD && has.TEAMS_TENANT_ID && has.TEAMS_CONVERSATION_REF,
      canReceive: has.TEAMS_APP_ID && has.TEAMS_TENANT_ID && has.TEAMS_APPROVER_AAD_IDS,
      missing: Object.entries(has).filter(([, present]) => !present).map(([name]) => name),
    };
  },

  async send(ctx: SendContext): Promise<SentMessage[]> {
    const refs = [...approverRefs(ctx.config)];
    if (refs.length === 0) throw new Error('no approver has installed the DashClaw bot in Teams');
    // Fail before minting anything if the bot cannot sign in.
    await botToken(ctx.config, AbortSignal.timeout(REQUEST_TIMEOUT_MS));

    const results = await Promise.allSettled(refs.map(async ([aadId, ref]): Promise<SentMessage> => {
      const buttons = ctx.mayAnswer(aadId) ? (await ctx.mintLink({ recipient: aadId })).buttons : null;
      const pending = buildTeamsCard(ctx.content, {
        buttons, approveUrl: buttons ? `${ctx.publicBaseUrl}/approve` : ctx.reviewUrl,
      });
      const res = await callConnector(
        ctx.config, ref, { method: 'POST', path: 'activities', body: cardActivity(pending) }, AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      );
      const messageId = asId(asObject(await res.json())?.id);
      if (!messageId) throw new Error('Teams did not return an activity id');
      return { messageId, channelRef: ref.conversationId };
    }));

    const sent = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
    const failed = results.filter((r) => r.status === 'rejected');
    if (sent.length === 0) throw failed[0]?.reason;
    if (failed.length > 0) {
      console.warn(`[approval-channels] teams: ${failed.length} of ${results.length} cards failed:`, describeError(failed[0]?.reason));
    }
    return sent;
  },

  async clear(ctx: ClearContext): Promise<boolean> {
    try {
      const conversationId = asId(ctx.notification.channel_ref);
      const activityId = asId(ctx.notification.message_id);
      if (!conversationId || !activityId) return true;
      // Every stored chat counts here: someone taken off the approver list still has an old card to clear.
      const owner = [...parseConversationRefs(ctx.config.TEAMS_CONVERSATION_REF)]
        .find(([, ref]) => ref.conversationId === conversationId);
      if (!owner) return true;
      const [, ref] = owner;
      // The card that was pressed was rewritten by respond(). A reminder is a second card.
      if (ctx.resolvedVia === 'teams' && ctx.answeredMessageId === activityId) return true;
      await updateCard(
        ctx.config,
        { ...ref, activityId },
        buildResolvedTeamsCard({ text: ctx.text, actionId: printableActionId(ctx.actionId) }),
        CLEAR_TIMEOUT_MS,
      );
      return true;
    } catch (err) {
      console.warn('[approval-channels] teams clear failed:', describeError(err));
      return false;
    }
  },

  verifyCallback,
};
