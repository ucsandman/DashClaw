/**
 * Signed, single-use approval links and the short codes a person types back.
 *
 * A link token is `dcl1.<id>.<mac>`:
 *   id   22 characters, base64url of 16 random bytes. It names the stored row.
 *   mac  22 characters, base64url of the first 16 bytes of
 *        HMAC-SHA256 over `dcl1.<id>`
 *
 * The token is deliberately short (50 characters) so the whole link fits in a
 * text message. Everything the link is bound to (org, action, channel,
 * recipient, expiry) lives in the stored row, never in the token, so nothing
 * a holder can edit changes what the link may do.
 *
 * The MAC key is derived (HKDF) from NEXTAUTH_SECRET with a purpose label, so
 * a link token can never be confused with a session token signed by the same
 * secret. The MAC lets a forged or guessed link be refused without a database
 * read, and means a leaked row id alone is not a usable link. It is NOT what
 * makes a link single-use: that is the stored row (id + token hash), consumed
 * atomically when the decision lands.
 *
 * Reply codes say WHICH pending approval a typed answer means, and for text
 * messages they are also the proof that the sender really received the
 * request: a sender number can be spoofed, the code was only ever sent to the
 * approver's phone. So a code is always required (a bare "YES" answers
 * nothing), it is bound to the phone it was sent to, and it is long enough
 * (22^6, about 113 million) that guessing it by text message is hopeless.
 */
import crypto from 'node:crypto';
import type { Decision } from './types';

const VERSION = 'dcl1';
const HKDF_INFO = 'dashclaw/approval-link/v1';
const ID_BYTES = 16;
const MAC_BYTES = 16;
/** base64url length of 16 bytes without padding. */
const PART_LENGTH = 22;
const TOKEN_LENGTH = VERSION.length + 1 + PART_LENGTH + 1 + PART_LENGTH;
const PART_RE = /^[A-Za-z0-9_-]{22}$/;
const ROW_ID_PREFIX = 'apl_';

function b64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Derived once per secret: a refused request may check thousands of look alikes. */
let derived: { secret: string; key: Buffer } | null = null;

/** The link MAC key, or null when the instance has no usable secret (links are then disabled). */
function linkKey(): Buffer | null {
  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret || secret.length < 16) return null;
  if (derived?.secret !== secret) {
    derived = { secret, key: Buffer.from(crypto.hkdfSync('sha256', secret, Buffer.alloc(0), HKDF_INFO, 32)) };
  }
  return derived.key;
}

function macFor(key: Buffer, id: string): Buffer {
  return crypto.createHmac('sha256', key).update(`${VERSION}.${id}`).digest().subarray(0, MAC_BYTES);
}

/** True when this instance can mint and verify approval links. */
export function linkTokensAvailable(): boolean {
  return linkKey() !== null;
}

export interface MintedLinkToken {
  /** Stored row id. */
  rowId: string;
  /** The token that goes in the link. Never stored: only its hash is. */
  token: string;
}

/** Mint a fresh link token. Returns null when no signing secret is configured. */
export function mintLinkToken(): MintedLinkToken | null {
  const key = linkKey();
  if (!key) return null;
  const id = b64url(crypto.randomBytes(ID_BYTES));
  return { rowId: `${ROW_ID_PREFIX}${id}`, token: `${VERSION}.${id}.${b64url(macFor(key, id))}` };
}

/**
 * Verify a link token's shape and MAC. Returns the stored row id it names, or
 * null for anything malformed, forged or tampered. Constant-time MAC compare.
 * Expiry and single use are checked against the stored row by the caller.
 */
export function verifyLinkToken(token: unknown): { rowId: string } | null {
  if (typeof token !== 'string' || token.length !== TOKEN_LENGTH) return null;
  const key = linkKey();
  if (!key) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== VERSION) return null;
  const id = parts[1] as string;
  const mac = parts[2] as string;
  if (!PART_RE.test(id) || !PART_RE.test(mac)) return null;
  const presented = Buffer.from(mac.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  const expected = macFor(key, id);
  if (presented.length !== expected.length || !crypto.timingSafeEqual(presented, expected)) return null;
  // base64 decoding ignores the unused low bits of the last character, so two
  // different strings can decode to the same bytes. Require the canonical one.
  if (b64url(presented) !== mac) return null;
  return { rowId: `${ROW_ID_PREFIX}${id}` };
}

/**
 * Button tokens, for channels whose provider does not sign the request body
 * (a Teams card submit rides a bearer JWT, a Telegram tap rides a static
 * secret header). Anyone who can present that bearer can write any body, so
 * the body itself has to carry proof.
 *
 * A button token is `<id>.<proof>`: the same row id as the link token plus the
 * first 16 bytes of HMAC-SHA256 over `dcb1.<id>.<decision>`. It is:
 *   single use      the stored row is spent atomically
 *   decision bound  the Approve button's token cannot be replayed as a Deny,
 *                   or the other way round, because the proof covers the decision
 *   private         it only ever travels inside the approver's own chat
 * and it is burned if it is ever presented on a request that fails
 * authentication, because a token seen over an unauthenticated path must be
 * treated as stolen.
 */
const BUTTON_VERSION = 'dcb1';
const BUTTON_TOKEN_LENGTH = PART_LENGTH + 1 + PART_LENGTH;

function buttonProof(key: Buffer, id: string, decision: Decision): Buffer {
  return crypto.createHmac('sha256', key).update(`${BUTTON_VERSION}.${id}.${decision}`).digest().subarray(0, MAC_BYTES);
}

/** The Approve and Deny button tokens for a minted link's row. Null without a signing secret. */
export function buttonTokensFor(rowId: string): { allow: string; deny: string } | null {
  const key = linkKey();
  if (!key || !rowId.startsWith(ROW_ID_PREFIX)) return null;
  const id = rowId.slice(ROW_ID_PREFIX.length);
  if (!PART_RE.test(id)) return null;
  return {
    allow: `${id}.${b64url(buttonProof(key, id, 'allow'))}`,
    deny: `${id}.${b64url(buttonProof(key, id, 'deny'))}`,
  };
}

/**
 * Verify a button token for the decision the request claims. Returns the row
 * id, or null when the token is malformed, forged, or was minted for the
 * other decision. Constant-time compare.
 */
export function verifyButtonToken(presented: unknown, decision: Decision): { rowId: string } | null {
  if (typeof presented !== 'string' || presented.length !== BUTTON_TOKEN_LENGTH) return null;
  if (decision !== 'allow' && decision !== 'deny') return null;
  const key = linkKey();
  if (!key) return null;
  const parts = presented.split('.');
  if (parts.length !== 2) return null;
  const id = parts[0] as string;
  const proof = parts[1] as string;
  if (!PART_RE.test(id) || !PART_RE.test(proof)) return null;
  const given = Buffer.from(proof.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  const expected = buttonProof(key, id, decision);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  if (b64url(given) !== proof) return null;
  return { rowId: `${ROW_ID_PREFIX}${id}` };
}

/** The row a genuine button token (for either decision) points at. Used only to burn it. */
export function rowIdOfButtonToken(presented: unknown): string | null {
  return (verifyButtonToken(presented, 'allow') ?? verifyButtonToken(presented, 'deny'))?.rowId ?? null;
}

/**
 * Link requests. The page that a link opens never sends the token itself: a
 * request that only LOOKS at an approval ("preview") would otherwise carry
 * everything needed to answer it, and anyone who saw that one request could
 * resend it as an approval. Each request instead names the row id and proves
 * knowledge of the token for that one intent:
 *
 *   proof = base64url(HMAC-SHA256(key = the link token, message = "dashclaw-link.v1:" + intent))
 *
 * A preview proof is useless for allow or deny, and an allow proof is useless
 * for deny.
 */
export type LinkIntent = 'preview' | 'allow' | 'deny';
const LINK_PROOF_LABEL = 'dashclaw-link.v1:';
const LINK_PROOF_LENGTH = 43; // base64url of 32 bytes

/** The proof a link holder sends for one intent. Exported for tests and tooling. */
export function linkIntentProof(token: string, intent: LinkIntent): string {
  return b64url(crypto.createHmac('sha256', Buffer.from(token, 'utf8')).update(`${LINK_PROOF_LABEL}${intent}`).digest());
}

/**
 * Check a link request's id and proof for the intent it claims. Returns the
 * row id and the token it stands for (the token is recomputed from the id, so
 * a made-up id proves nothing), or null. No database read.
 */
export function verifyLinkRequest(id: unknown, intent: LinkIntent, proof: unknown): { rowId: string; token: string } | null {
  if (typeof id !== 'string' || !PART_RE.test(id)) return null;
  if (typeof proof !== 'string' || proof.length !== LINK_PROOF_LENGTH || !/^[A-Za-z0-9_-]+$/.test(proof)) return null;
  if (intent !== 'preview' && intent !== 'allow' && intent !== 'deny') return null;
  const key = linkKey();
  if (!key) return null;
  const token = `${VERSION}.${id}.${b64url(macFor(key, id))}`;
  const expected = Buffer.from(linkIntentProof(token, intent));
  const given = Buffer.from(proof);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  return { rowId: `${ROW_ID_PREFIX}${id}`, token };
}

export function hashLinkToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/** Constant-time compare of two hex digests. */
export function hashesMatch(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// No vowels (no accidental words), no look-alikes (0/O, 1/I/L, 5/S, 8/B, 2/Z).
const REPLY_CODE_ALPHABET = 'CDFGHJKMNPQRTVWXY34679';
export const REPLY_CODE_LENGTH = 6;

/** A fresh 6-character reply code, e.g. "K7FMQ3". */
export function newReplyCode(): string {
  let out = '';
  for (let i = 0; i < REPLY_CODE_LENGTH; i += 1) {
    out += REPLY_CODE_ALPHABET[crypto.randomInt(REPLY_CODE_ALPHABET.length)];
  }
  return out;
}

const ALLOW_WORDS = new Set(['yes', 'y', 'approve', 'approved', 'allow', 'ok']);
const DENY_WORDS = new Set(['no', 'n', 'deny', 'denied', 'reject', 'block']);
const REPLY_CODE_RE = new RegExp(`^[${REPLY_CODE_ALPHABET}]{${REPLY_CODE_LENGTH}}$`);

export interface ReplyCommand {
  decision: Decision;
  /** Upper-cased code, or null when the person sent only the word. */
  code: string | null;
}

/**
 * Read a typed reply such as "YES K7FMQ3", "k7fm no" or "deny K7FMQ3".
 *
 * Deliberately strict: exactly one decision word and at most one code, nothing
 * else. "yes but not K7FMQ3" or "no, approve it" is not a command, because a
 * sentence that contains the word "yes" is not consent.
 */
export function parseReplyCommand(text: unknown): ReplyCommand | null {
  if (typeof text !== 'string') return null;
  // Plain ASCII only. Unicode case mapping folds look alikes onto ASCII letters
  // (the Kelvin sign becomes "k"), and a look alike is not the typed word.
  // eslint-disable-next-line no-control-regex
  if (/[^\x00-\x7f]/.test(text)) return null;
  const words = text.trim().replace(/[.!,;:]+/g, ' ').split(/\s+/).filter(Boolean);
  if (words.length === 0 || words.length > 2) return null;
  let decision: Decision | null = null;
  let code: string | null = null;
  for (const word of words) {
    const lower = word.toLowerCase();
    const upper = word.toUpperCase();
    if (ALLOW_WORDS.has(lower)) {
      if (decision) return null;
      decision = 'allow';
    } else if (DENY_WORDS.has(lower)) {
      if (decision) return null;
      decision = 'deny';
    } else if (REPLY_CODE_RE.test(upper)) {
      if (code) return null;
      code = upper;
    } else {
      return null;
    }
  }
  return decision ? { decision, code } : null;
}
