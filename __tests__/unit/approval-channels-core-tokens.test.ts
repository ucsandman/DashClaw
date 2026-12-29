/**
 * Approval channel core: link tokens, button tokens, reply codes and the typed
 * reply parser. Pure functions, the real crypto, no mocks.
 *
 * Written from the attacker's side: every case here is something a forged or
 * replayed callback would try.
 */
import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  REPLY_CODE_LENGTH,
  buttonTokensFor,
  hashLinkToken,
  hashesMatch,
  linkIntentProof,
  linkTokensAvailable,
  mintLinkToken,
  newReplyCode,
  parseReplyCommand,
  rowIdOfButtonToken,
  verifyButtonToken,
  verifyLinkRequest,
  verifyLinkToken,
  type LinkIntent,
} from '@/lib/approval-channels/tokens';

const SECRET = 'core-tokens-test-secret-0123456789';
const OTHER_SECRET = 'another-instance-secret-9876543210';
const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const savedSecret = process.env.NEXTAUTH_SECRET;

function mint() {
  const minted = mintLinkToken();
  if (!minted) throw new Error('minting is disabled in this test');
  return minted;
}

function buttons(rowId: string) {
  const pair = buttonTokensFor(rowId);
  if (!pair) throw new Error('button tokens are disabled in this test');
  return pair;
}

/** `text` with the character at `index` replaced. */
function withChar(text: string, index: number, char: string): string {
  return `${text.slice(0, index)}${char}${text.slice(index + 1)}`;
}

/**
 * The other characters that decode to the same bytes as the last character of
 * a 22 character base64url part. 22 characters carry 132 bits for 128 bits of
 * data, so the last character only contributes its top two bits.
 */
function sameBytesLastChars(last: string): string[] {
  const index = B64URL.indexOf(last);
  const base = index - (index % 16);
  const out: string[] = [];
  for (let i = base; i < base + 16; i += 1) {
    if (i !== index) out.push(B64URL[i] as string);
  }
  return out;
}

beforeEach(() => {
  process.env.NEXTAUTH_SECRET = SECRET;
});

afterEach(() => {
  if (savedSecret === undefined) delete process.env.NEXTAUTH_SECRET;
  else process.env.NEXTAUTH_SECRET = savedSecret;
});

describe('link tokens', () => {
  it('mints dcl1.<id>.<mac>, 50 characters, and verifies to the stored row id', () => {
    const { rowId, token } = mint();
    expect(token).toMatch(/^dcl1\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{22}$/);
    expect(token).toHaveLength(50);
    expect(rowId).toBe(`apl_${token.split('.')[1]}`);
    expect(verifyLinkToken(token)).toEqual({ rowId });
    expect(linkTokensAvailable()).toBe(true);
  });

  it('never mints the same token twice', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 500; i += 1) seen.add(mint().token);
    expect(seen.size).toBe(500);
  });

  it('carries nothing but the row id: the stored row holds the bindings', () => {
    const { token } = mint();
    const [, id, mac] = token.split('.') as [string, string, string];
    expect(Buffer.from(id, 'base64url')).toHaveLength(16);
    expect(Buffer.from(mac, 'base64url')).toHaveLength(16);
  });

  it('refuses every single character change in the id', () => {
    const { token } = mint();
    let accepted = 0;
    for (let index = 5; index < 27; index += 1) {
      for (const char of B64URL) {
        if (char === token[index]) continue;
        if (verifyLinkToken(withChar(token, index, char)) !== null) accepted += 1;
      }
    }
    expect(accepted).toBe(0);
  });

  it('refuses every single character change in the mac', () => {
    const { token } = mint();
    let accepted = 0;
    for (let index = 28; index < 50; index += 1) {
      for (const char of B64URL) {
        if (char === token[index]) continue;
        if (verifyLinkToken(withChar(token, index, char)) !== null) accepted += 1;
      }
    }
    expect(accepted).toBe(0);
  });

  it('refuses a non canonical last mac character that decodes to the same bytes', () => {
    // Without the canonical check there would be 16 spellings of every token,
    // and 15 of them would miss the stored token hash check in confusing ways.
    for (let round = 0; round < 8; round += 1) {
      const { token } = mint();
      const last = token[49] as string;
      const twins = sameBytesLastChars(last);
      expect(twins).toHaveLength(15);
      for (const twin of twins) {
        const forged = withChar(token, 49, twin);
        // Same bytes, different string: prove the premise, then the refusal.
        expect(Buffer.from(forged.slice(28), 'base64url').equals(Buffer.from(token.slice(28), 'base64url'))).toBe(true);
        expect(verifyLinkToken(forged)).toBeNull();
      }
    }
  });

  it('refuses standard base64 characters, padding and whitespace', () => {
    const { token } = mint();
    for (const char of ['+', '/', '=', ' ', '\n', '.', '%', '\u0000']) {
      expect(verifyLinkToken(withChar(token, 30, char))).toBeNull();
      expect(verifyLinkToken(withChar(token, 10, char))).toBeNull();
    }
  });

  it('refuses a wrong length', () => {
    const { token } = mint();
    expect(verifyLinkToken('')).toBeNull();
    expect(verifyLinkToken(token.slice(0, 49))).toBeNull();
    expect(verifyLinkToken(`${token}A`)).toBeNull();
    expect(verifyLinkToken(`${token}\n`)).toBeNull();
    expect(verifyLinkToken(` ${token}`)).toBeNull();
    expect(verifyLinkToken(`${token}${token}`)).toBeNull();
    expect(verifyLinkToken('x'.repeat(100_000))).toBeNull();
  });

  it('refuses a wrong version or a reshaped token of the right length', () => {
    const { token } = mint();
    const [, id, mac] = token.split('.') as [string, string, string];
    expect(verifyLinkToken(`dcl2.${id}.${mac}`)).toBeNull();
    expect(verifyLinkToken(`dcb1.${id}.${mac}`)).toBeNull();
    expect(verifyLinkToken(`DCL1.${id}.${mac}`)).toBeNull();
    expect(verifyLinkToken(`dcl1.${mac}.${id}`)).toBeNull();
    expect(verifyLinkToken(`dcl1.${id}.${id}`)).toBeNull();
    // Four parts and two parts, still 50 characters.
    expect(verifyLinkToken(`dcl1.${id}.${mac.slice(0, 10)}.${mac.slice(11)}`)).toBeNull();
    expect(verifyLinkToken(`dcl1.${id}A${mac}`)).toBeNull();
    expect(verifyLinkToken(`dcl1${id}..${mac}`)).toBeNull();
  });

  it('refuses anything that is not a string', () => {
    const { token } = mint();
    const notStrings: unknown[] = [
      null, undefined, 0, 50, true, {}, [], [token], { token }, Buffer.from(token), new String(token),
      { length: 50, split: () => token.split('.') },
    ];
    for (const value of notStrings) expect(verifyLinkToken(value)).toBeNull();
  });

  it('refuses a token minted under another NEXTAUTH_SECRET', () => {
    process.env.NEXTAUTH_SECRET = OTHER_SECRET;
    const foreign = mint();
    expect(verifyLinkToken(foreign.token)).toEqual({ rowId: foreign.rowId });
    process.env.NEXTAUTH_SECRET = SECRET;
    expect(verifyLinkToken(foreign.token)).toBeNull();
  });

  it('refuses a mac computed with the raw secret instead of the derived link key', () => {
    // A session token signer shares NEXTAUTH_SECRET. Its key must not sign links.
    const id = crypto.randomBytes(16).toString('base64url');
    const mac = crypto.createHmac('sha256', SECRET).update(`dcl1.${id}`).digest().subarray(0, 16).toString('base64url');
    expect(verifyLinkToken(`dcl1.${id}.${mac}`)).toBeNull();
  });

  it('refuses a mac computed over the bare id', () => {
    const { token } = mint();
    const id = token.split('.')[1] as string;
    const key = Buffer.from(crypto.hkdfSync('sha256', SECRET, Buffer.alloc(0), 'dashclaw/approval-link/v1', 32));
    const bare = crypto.createHmac('sha256', key).update(id).digest().subarray(0, 16).toString('base64url');
    expect(verifyLinkToken(`dcl1.${id}.${bare}`)).toBeNull();
    // Sanity: the same key over the versioned string is the genuine mac.
    const real = crypto.createHmac('sha256', key).update(`dcl1.${id}`).digest().subarray(0, 16).toString('base64url');
    expect(`dcl1.${id}.${real}`).toBe(token);
  });

  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['15 characters', 'x'.repeat(15)],
  ])('a secret that is %s disables minting and verifying', (_name, secret) => {
    const { token, rowId } = mint();
    if (secret === undefined) delete process.env.NEXTAUTH_SECRET;
    else process.env.NEXTAUTH_SECRET = secret;
    expect(linkTokensAvailable()).toBe(false);
    expect(mintLinkToken()).toBeNull();
    expect(verifyLinkToken(token)).toBeNull();
    expect(buttonTokensFor(rowId)).toBeNull();
  });

  it('a 16 character secret is the shortest that enables links', () => {
    process.env.NEXTAUTH_SECRET = 'x'.repeat(16);
    expect(linkTokensAvailable()).toBe(true);
    const { token, rowId } = mint();
    expect(verifyLinkToken(token)).toEqual({ rowId });
  });

  it('a token is not verifiable once the secret is removed, even one minted a moment ago', () => {
    const { token } = mint();
    delete process.env.NEXTAUTH_SECRET;
    expect(verifyLinkToken(token)).toBeNull();
    process.env.NEXTAUTH_SECRET = SECRET;
    expect(verifyLinkToken(token)).not.toBeNull();
  });
});

describe('button tokens', () => {
  it('mints <id>.<proof> for each decision, 45 characters, different from each other', () => {
    const { rowId, token } = mint();
    const id = token.split('.')[1] as string;
    const pair = buttons(rowId);
    expect(pair.allow).toMatch(/^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{22}$/);
    expect(pair.deny).toMatch(/^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{22}$/);
    expect(pair.allow).toHaveLength(45);
    expect(pair.allow.startsWith(`${id}.`)).toBe(true);
    expect(pair.deny.startsWith(`${id}.`)).toBe(true);
    expect(pair.allow).not.toBe(pair.deny);
    // Deterministic for a row: minting twice gives the same pair.
    expect(buttons(rowId)).toEqual(pair);
  });

  it('the allow token verifies only for allow and the deny token only for deny', () => {
    const { rowId } = mint();
    const pair = buttons(rowId);
    expect(verifyButtonToken(pair.allow, 'allow')).toEqual({ rowId });
    expect(verifyButtonToken(pair.deny, 'deny')).toEqual({ rowId });
    expect(verifyButtonToken(pair.allow, 'deny')).toBeNull();
    expect(verifyButtonToken(pair.deny, 'allow')).toBeNull();
  });

  it('refuses a proof moved onto another row', () => {
    const a = mint();
    const b = mint();
    const idB = b.rowId.slice(4);
    const proofA = buttons(a.rowId).allow.split('.')[1] as string;
    const denyProofA = buttons(a.rowId).deny.split('.')[1] as string;
    expect(verifyButtonToken(`${idB}.${proofA}`, 'allow')).toBeNull();
    expect(verifyButtonToken(`${idB}.${denyProofA}`, 'deny')).toBeNull();
    expect(rowIdOfButtonToken(`${idB}.${proofA}`)).toBeNull();
  });

  it('domain separation: a link mac is not a button proof and a button proof is not a link mac', () => {
    const { rowId, token } = mint();
    const [, id, mac] = token.split('.') as [string, string, string];
    const pair = buttons(rowId);
    const allowProof = pair.allow.split('.')[1] as string;
    const denyProof = pair.deny.split('.')[1] as string;

    expect(mac).not.toBe(allowProof);
    expect(mac).not.toBe(denyProof);
    expect(verifyButtonToken(`${id}.${mac}`, 'allow')).toBeNull();
    expect(verifyButtonToken(`${id}.${mac}`, 'deny')).toBeNull();
    expect(rowIdOfButtonToken(`${id}.${mac}`)).toBeNull();
    expect(verifyLinkToken(`dcl1.${id}.${allowProof}`)).toBeNull();
    expect(verifyLinkToken(`dcl1.${id}.${denyProof}`)).toBeNull();
    // A whole link token or a whole button token in the other slot.
    expect(verifyButtonToken(token, 'allow')).toBeNull();
    expect(verifyLinkToken(pair.allow)).toBeNull();
    expect(rowIdOfButtonToken(token)).toBeNull();
  });

  it('refuses a proof over a different decision word', () => {
    const { rowId } = mint();
    const id = rowId.slice(4);
    const key = Buffer.from(crypto.hkdfSync('sha256', SECRET, Buffer.alloc(0), 'dashclaw/approval-link/v1', 32));
    const proofOver = (text: string) => crypto.createHmac('sha256', key).update(text).digest().subarray(0, 16).toString('base64url');
    // Sanity: this is how the genuine one is built.
    expect(`${id}.${proofOver(`dcb1.${id}.allow`)}`).toBe(buttons(rowId).allow);
    for (const word of ['approve', 'ALLOW', 'Allow', 'yes', '', 'allow ', 'allow.deny']) {
      const forged = `${id}.${proofOver(`dcb1.${id}.${word}`)}`;
      expect(verifyButtonToken(forged, 'allow')).toBeNull();
      expect(verifyButtonToken(forged, 'deny')).toBeNull();
    }
  });

  it('refuses a decision that is not allow or deny, whatever the token', () => {
    const { rowId } = mint();
    const pair = buttons(rowId);
    const badDecisions: unknown[] = ['approve', 'ALLOW', '', undefined, null, 1, true, {}, ['allow']];
    for (const decision of badDecisions) {
      expect(verifyButtonToken(pair.allow, decision as 'allow')).toBeNull();
      expect(verifyButtonToken(pair.deny, decision as 'deny')).toBeNull();
    }
  });

  it('refuses every single character change, for both decisions', () => {
    const { rowId } = mint();
    const pair = buttons(rowId);
    let accepted = 0;
    for (const token of [pair.allow, pair.deny]) {
      for (let index = 0; index < token.length; index += 1) {
        for (const char of `${B64URL}.`) {
          if (char === token[index]) continue;
          const forged = withChar(token, index, char);
          if (verifyButtonToken(forged, 'allow') || verifyButtonToken(forged, 'deny') || rowIdOfButtonToken(forged)) accepted += 1;
        }
      }
    }
    expect(accepted).toBe(0);
  });

  it('refuses a non canonical last proof character that decodes to the same bytes', () => {
    const { rowId } = mint();
    const pair = buttons(rowId);
    for (const [token, decision] of [[pair.allow, 'allow'], [pair.deny, 'deny']] as const) {
      for (const twin of sameBytesLastChars(token[44] as string)) {
        const forged = withChar(token, 44, twin);
        expect(Buffer.from(forged.slice(23), 'base64url').equals(Buffer.from(token.slice(23), 'base64url'))).toBe(true);
        expect(verifyButtonToken(forged, decision)).toBeNull();
        expect(rowIdOfButtonToken(forged)).toBeNull();
      }
    }
  });

  it('refuses wrong lengths, wrong shapes and non strings', () => {
    const { rowId } = mint();
    const { allow } = buttons(rowId);
    const [id, proof] = allow.split('.') as [string, string];
    const bad: unknown[] = [
      '', allow.slice(0, 44), `${allow}A`, `${allow}\n`, ` ${allow}`, `${id}${proof}`, `${id}..${proof.slice(1)}`,
      `${id}.${proof.slice(0, 10)}.${proof.slice(11)}`, `${proof}.${id}`, `${id}.${id}`,
      null, undefined, 45, {}, [allow], Buffer.from(allow), new String(allow),
    ];
    for (const value of bad) {
      expect(verifyButtonToken(value, 'allow')).toBeNull();
      expect(rowIdOfButtonToken(value)).toBeNull();
    }
  });

  it('refuses a button token minted under another NEXTAUTH_SECRET', () => {
    process.env.NEXTAUTH_SECRET = OTHER_SECRET;
    const { rowId } = mint();
    const foreign = buttons(rowId);
    process.env.NEXTAUTH_SECRET = SECRET;
    expect(verifyButtonToken(foreign.allow, 'allow')).toBeNull();
    expect(verifyButtonToken(foreign.deny, 'deny')).toBeNull();
    expect(rowIdOfButtonToken(foreign.allow)).toBeNull();
  });

  it('rowIdOfButtonToken finds the row for either decision and nothing for a forgery', () => {
    const { rowId } = mint();
    const pair = buttons(rowId);
    expect(rowIdOfButtonToken(pair.allow)).toBe(rowId);
    expect(rowIdOfButtonToken(pair.deny)).toBe(rowId);
    expect(rowIdOfButtonToken(`${rowId.slice(4)}.${'A'.repeat(22)}`)).toBeNull();
    expect(rowIdOfButtonToken('not a token')).toBeNull();
  });

  it('buttonTokensFor refuses a row id it did not mint the shape of', () => {
    const { rowId } = mint();
    const id = rowId.slice(4);
    expect(buttonTokensFor(id)).toBeNull();
    expect(buttonTokensFor(`apn_${id}`)).toBeNull();
    expect(buttonTokensFor(`apl_${id}x`)).toBeNull();
    expect(buttonTokensFor(`apl_${id.slice(1)}`)).toBeNull();
    expect(buttonTokensFor('apl_')).toBeNull();
    expect(buttonTokensFor(`apl_${id.slice(0, 21)}.`)).toBeNull();
  });
});

describe('link requests (id + intent proof, the token itself never travels)', () => {
  const INTENTS: LinkIntent[] = ['preview', 'allow', 'deny'];
  const idOf = (token: string) => token.split('.')[1] as string;
  const hmac = (key: string, message: string) => crypto.createHmac('sha256', Buffer.from(key, 'utf8')).update(message).digest('base64url');

  it('the proof is base64url(HMAC-SHA256(key = the link token, "dashclaw-link.v1:" + intent))', () => {
    const { token } = mint();
    for (const intent of INTENTS) {
      const proof = linkIntentProof(token, intent);
      expect(proof).toBe(hmac(token, `dashclaw-link.v1:${intent}`));
      expect(proof).toMatch(/^[A-Za-z0-9_-]{43}$/);
    }
    expect(new Set(INTENTS.map((intent) => linkIntentProof(token, intent))).size).toBe(3);
  });

  it.each(INTENTS)('a genuine id and %s proof verify to the row and the token', (intent) => {
    const { rowId, token } = mint();
    expect(verifyLinkRequest(idOf(token), intent, linkIntentProof(token, intent))).toEqual({ rowId, token });
  });

  it('a proof for one intent does not work for any other', () => {
    const { token } = mint();
    const id = idOf(token);
    for (const made of INTENTS) {
      for (const used of INTENTS) {
        const result = verifyLinkRequest(id, used, linkIntentProof(token, made));
        if (made === used) expect(result).not.toBeNull();
        else expect(result).toBeNull();
      }
    }
  });

  it('a preview proof, the one a link scanner can see, never answers an approval', () => {
    const { token } = mint();
    const preview = linkIntentProof(token, 'preview');
    expect(verifyLinkRequest(idOf(token), 'allow', preview)).toBeNull();
    expect(verifyLinkRequest(idOf(token), 'deny', preview)).toBeNull();
  });

  it('a proof computed from a token with a wrong mac fails', () => {
    const { token } = mint();
    const id = idOf(token);
    const wrongMacs = [
      `dcl1.${id}.${'A'.repeat(22)}`,
      `${token.slice(0, 49)}${token[49] === 'A' ? 'Q' : 'A'}`,
      `dcl1.${id}.${id}`,
      `dcl1.${id}.`,
      `dcl1.${id}`,
      id,
      `apl_${id}`,
      '',
    ];
    for (const forged of wrongMacs) {
      for (const intent of INTENTS) {
        expect(verifyLinkRequest(id, intent, linkIntentProof(forged, intent))).toBeNull();
      }
    }
  });

  it('an id that was never minted cannot be proven by someone without the signing key', () => {
    const real = mint();
    const unknownId = crypto.randomBytes(16).toString('base64url');
    for (const intent of INTENTS) {
      // The attacker's best guesses at a key: a real token of another row, the id, a made up token.
      expect(verifyLinkRequest(unknownId, intent, linkIntentProof(real.token, intent))).toBeNull();
      expect(verifyLinkRequest(unknownId, intent, linkIntentProof(unknownId, intent))).toBeNull();
      expect(verifyLinkRequest(unknownId, intent, linkIntentProof(`dcl1.${unknownId}.${'A'.repeat(22)}`, intent))).toBeNull();
    }
  });

  it('a proof for one row does not work with another row\'s id', () => {
    const a = mint();
    const b = mint();
    expect(verifyLinkRequest(idOf(b.token), 'allow', linkIntentProof(a.token, 'allow'))).toBeNull();
    expect(verifyLinkRequest(idOf(a.token), 'allow', linkIntentProof(b.token, 'allow'))).toBeNull();
  });

  it('a token minted under another NEXTAUTH_SECRET proves nothing here', () => {
    process.env.NEXTAUTH_SECRET = OTHER_SECRET;
    const foreign = mint();
    const proofs = INTENTS.map((intent) => [intent, linkIntentProof(foreign.token, intent)] as const);
    for (const [intent, proof] of proofs) expect(verifyLinkRequest(idOf(foreign.token), intent, proof)).not.toBeNull();
    process.env.NEXTAUTH_SECRET = SECRET;
    for (const [intent, proof] of proofs) expect(verifyLinkRequest(idOf(foreign.token), intent, proof)).toBeNull();
  });

  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['15 characters', 'x'.repeat(15)],
  ])('a secret that is %s refuses every link request', (_name, secret) => {
    const { token } = mint();
    const proof = linkIntentProof(token, 'allow');
    if (secret === undefined) delete process.env.NEXTAUTH_SECRET;
    else process.env.NEXTAUTH_SECRET = secret;
    expect(verifyLinkRequest(idOf(token), 'allow', proof)).toBeNull();
  });

  it('domain separation: the link mac, a button proof or a button token is not a link request proof', () => {
    const { rowId, token } = mint();
    const id = idOf(token);
    const pair = buttons(rowId);
    const candidates = [
      // Keyed by something that is not the link token.
      hmac(pair.allow, 'dashclaw-link.v1:allow'),
      hmac(pair.deny, 'dashclaw-link.v1:deny'),
      hmac(id, 'dashclaw-link.v1:allow'),
      hmac(rowId, 'dashclaw-link.v1:allow'),
      hmac(SECRET, 'dashclaw-link.v1:allow'),
      // Keyed by the token, over the wrong message.
      hmac(token, 'allow'),
      hmac(token, 'dashclaw-link.v1:'),
      hmac(token, 'dashclaw-link.v1:ALLOW'),
      hmac(token, 'dashclaw-link.v2:allow'),
      hmac(token, 'dashclaw-link.v1:allow '),
      hmac(token, `dcb1.${id}.allow`),
    ];
    for (const proof of candidates) {
      expect(proof).toHaveLength(43);
      expect(verifyLinkRequest(id, 'allow', proof)).toBeNull();
      expect(verifyLinkRequest(id, 'deny', proof)).toBeNull();
    }
    // The raw pieces a holder has are not proofs either.
    for (const piece of [token, token.split('.')[2], pair.allow, pair.allow.split('.')[1], id]) {
      expect(verifyLinkRequest(id, 'allow', piece)).toBeNull();
    }
  });

  it('refuses every single character change in the proof', () => {
    const { token } = mint();
    const id = idOf(token);
    const proof = linkIntentProof(token, 'allow');
    let accepted = 0;
    for (let index = 0; index < proof.length; index += 1) {
      for (const char of B64URL) {
        if (char === proof[index]) continue;
        if (verifyLinkRequest(id, 'allow', withChar(proof, index, char)) !== null) accepted += 1;
      }
    }
    expect(accepted).toBe(0);
  });

  it('refuses a non canonical last proof character that decodes to the same bytes', () => {
    const { token } = mint();
    const proof = linkIntentProof(token, 'deny');
    // 43 characters carry 258 bits for 256 bits of data: the last one has 3 twins.
    const index = B64URL.indexOf(proof[42] as string);
    const base = index - (index % 4);
    for (let i = base; i < base + 4; i += 1) {
      if (i === index) continue;
      const twin = withChar(proof, 42, B64URL[i] as string);
      expect(Buffer.from(twin, 'base64url').equals(Buffer.from(proof, 'base64url'))).toBe(true);
      expect(verifyLinkRequest(idOf(token), 'deny', twin)).toBeNull();
    }
  });

  it('refuses every single character change in the id', () => {
    const { token } = mint();
    const id = idOf(token);
    const proof = linkIntentProof(token, 'allow');
    let accepted = 0;
    for (let index = 0; index < id.length; index += 1) {
      for (const char of B64URL) {
        if (char === id[index]) continue;
        if (verifyLinkRequest(withChar(id, index, char), 'allow', proof) !== null) accepted += 1;
      }
    }
    expect(accepted).toBe(0);
  });

  it('refuses wrong shapes: lengths, alphabets, types and unknown intents', () => {
    const { token, rowId } = mint();
    const id = idOf(token);
    const proof = linkIntentProof(token, 'allow');
    const badIds: unknown[] = ['', id.slice(1), `${id}A`, `${id}\n`, ` ${id}`, rowId, token, `${id.slice(0, 21)}+`, `${id.slice(0, 21)}=`, null, undefined, 22, {}, [id], new String(id)];
    for (const bad of badIds) expect(verifyLinkRequest(bad, 'allow', proof)).toBeNull();
    const badProofs: unknown[] = [
      '', proof.slice(1), `${proof}A`, `${proof}=`, `${proof}\n`, ` ${proof.slice(1)}`, `${proof.slice(0, 42)}+`, `${proof.slice(0, 42)}/`,
      Buffer.from(proof, 'base64url').toString('hex'), Buffer.from(proof, 'base64url').toString('base64'),
      null, undefined, 43, {}, [proof], new String(proof), Buffer.from(proof),
    ];
    for (const bad of badProofs) expect(verifyLinkRequest(id, 'allow', bad)).toBeNull();
    const badIntents: unknown[] = ['', 'approve', 'ALLOW', 'Allow', 'allow ', 'resolve', undefined, null, 1, {}, ['allow']];
    for (const bad of badIntents) {
      expect(verifyLinkRequest(id, bad as LinkIntent, proof)).toBeNull();
      expect(verifyLinkRequest(id, bad as LinkIntent, hmac(token, `dashclaw-link.v1:${String(bad)}`))).toBeNull();
    }
  });

  it('a proof never contains the token or its mac, so seeing a request does not reveal the link', () => {
    const { token } = mint();
    const mac = token.split('.')[2] as string;
    for (const intent of INTENTS) {
      const proof = linkIntentProof(token, intent);
      expect(proof).not.toContain(mac);
      expect(proof).not.toContain(mac.slice(0, 8));
      expect(token).not.toContain(proof.slice(0, 8));
    }
  });
});

describe('token hashes', () => {
  it('hashLinkToken is the sha256 hex of the token', () => {
    const { token } = mint();
    const hash = hashLinkToken(token);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).toBe(crypto.createHash('sha256').update(token).digest('hex'));
    expect(hashLinkToken(mint().token)).not.toBe(hash);
  });

  it('hashesMatch is true only for the same digest and never throws on a length mismatch', () => {
    const a = hashLinkToken('a');
    const b = hashLinkToken('b');
    expect(hashesMatch(a, a)).toBe(true);
    expect(hashesMatch(a, b)).toBe(false);
    expect(hashesMatch(a, a.slice(0, 63))).toBe(false);
    expect(hashesMatch(a, '')).toBe(false);
    expect(hashesMatch('', '')).toBe(true);
    expect(hashesMatch(a, a.toUpperCase())).toBe(false);
  });
});

describe('reply codes', () => {
  it('are 6 characters with no vowels and no look alike characters', () => {
    expect(REPLY_CODE_LENGTH).toBe(6);
    const seen = new Set<string>();
    for (let i = 0; i < 3000; i += 1) {
      const code = newReplyCode();
      expect(code).toMatch(/^[CDFGHJKMNPQRTVWXY34679]{6}$/);
      expect(code).not.toMatch(/[AEIOU0O1IL5S8B2Z]/);
      seen.add(code);
    }
    // 22^6 codes (about 113 million): a repeat in 3000 draws would be a broken generator.
    expect(seen.size).toBeGreaterThan(2990);
  });

  it('every minted code is read back by the parser, in either case and either order', () => {
    for (let i = 0; i < 200; i += 1) {
      const code = newReplyCode();
      expect(parseReplyCommand(`YES ${code}`)).toEqual({ decision: 'allow', code });
      expect(parseReplyCommand(`${code.toLowerCase()} no`)).toEqual({ decision: 'deny', code });
    }
  });

  it('a code is never mistaken for a decision word', () => {
    for (const word of ['yes', 'y', 'approve', 'approved', 'allow', 'ok', 'no', 'n', 'deny', 'denied', 'reject', 'block']) {
      expect(word.toUpperCase()).not.toMatch(/^[CDFGHJKMNPQRTVWXY34679]{6}$/);
    }
  });
});

describe('parseReplyCommand', () => {
  it.each([
    ['YES K7FMQ3', 'allow', 'K7FMQ3'],
    ['yes k7fmq3', 'allow', 'K7FMQ3'],
    ['k7fmq3 no', 'deny', 'K7FMQ3'],
    ['deny K7FMQ3', 'deny', 'K7FMQ3'],
    ['K7FMQ3 approve', 'allow', 'K7FMQ3'],
    ['Approved K7FMQ3', 'allow', 'K7FMQ3'],
    ['allow K7FMQ3', 'allow', 'K7FMQ3'],
    ['ok K7FMQ3', 'allow', 'K7FMQ3'],
    ['y K7FMQ3', 'allow', 'K7FMQ3'],
    ['n K7FMQ3', 'deny', 'K7FMQ3'],
    ['Denied K7FMQ3', 'deny', 'K7FMQ3'],
    ['reject K7FMQ3', 'deny', 'K7FMQ3'],
    ['BLOCK K7FMQ3', 'deny', 'K7FMQ3'],
    ['  yes   K7FMQ3  ', 'allow', 'K7FMQ3'],
    ['YES, K7FMQ3.', 'allow', 'K7FMQ3'],
    ['Yes: K7FMQ3!', 'allow', 'K7FMQ3'],
    ['yes\nK7FMQ3', 'allow', 'K7FMQ3'],
    ['yes\tK7FMQ3\r\n', 'allow', 'K7FMQ3'],
    ['yes', 'allow', null],
    ['Y', 'allow', null],
    ['OK.', 'allow', null],
    ['No!', 'deny', null],
    ['N', 'deny', null],
    ['yes 346793', 'allow', '346793'],
  ])('reads %j as %s %s', (text, decision, code) => {
    expect(parseReplyCommand(text)).toEqual({ decision, code });
  });

  it.each([
    ['empty', ''],
    ['whitespace only', '   \n\t '],
    ['punctuation only', '.,;:!'],
    ['a code with no decision word', 'K7FMQ3'],
    ['two codes with no decision word', 'K7FMQ3 C3D4GH'],
    ['two decision words', 'yes yes'],
    ['two opposite decision words', 'yes no'],
    ['two opposite decision words, deny first', 'no yes'],
    ['two decision words split by punctuation', 'yes.no'],
    ['a decision and two codes', 'yes K7FMQ3 C3D4GH'],
    ['a decision and the same code twice', 'yes K7FMQ3 K7FMQ3'],
    ['two decisions and a code', 'yes K7FMQ3 no'],
    ['the sentence from the docstring', 'yes but not K7FMQ3'],
    ['the other sentence from the docstring', 'no, approve it'],
    ['a polite sentence', 'yes please'],
    ['a sentence that contains approve', 'I approve'],
    ['a negated sentence', 'do not approve'],
    ['a negated command', 'not yes'],
    ['a question', 'yes?'],
    ['a question with a code', 'approve K7FMQ3?'],
    ['a quoted word', '"yes" K7FMQ3'],
    ['near words', 'yeah K7FMQ3'],
    ['near words (yep)', 'yep'],
    ['near words (nope)', 'nope'],
    ['near words (okay)', 'okay K7FMQ3'],
    ['a word glued to the code', 'yesK7FMQ3'],
    ['a hyphen joined command', 'yes-K7FMQ3'],
    ['a slash joined command', 'yes/no'],
    ['a 3 character code', 'yes K7F'],
    ['a 4 character code (the old length)', 'yes K7FM'],
    ['a 5 character code', 'yes K7FMQ'],
    ['a 7 character code', 'yes K7FMQ3M'],
    ['a code with a zero', 'yes K7FMQ0'],
    ['a code with the letter O', 'yes K7FMQO'],
    ['a code with a one', 'yes 17FMQ3'],
    ['a code with the letter I', 'yes I7FMQ3'],
    ['a code with the letter L', 'yes L7FMQ3'],
    ['a code with a five', 'yes 57FMQ3'],
    ['a code with the letter S', 'yes S7FMQ3'],
    ['a code with an eight', 'yes 87FMQ3'],
    ['a code with the letter B', 'yes B7FMQ3'],
    ['a code with a two', 'yes 27FMQ3'],
    ['a code with the letter Z', 'yes Z7FMQ3'],
    ['a code with a vowel', 'yes K7FMQA'],
    ['an action id instead of a code', 'yes act_K7FMQ3'],
    ['a signed link token instead of a code', 'yes dcl1.AAAAAAAAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAA'],
  ])('refuses %s', (_name, text) => {
    expect(parseReplyCommand(text)).toBeNull();
  });

  it.each([
    ['Greek and Cyrillic YES', '\u03a5\u0395\u0405 K7FMQ3'],
    ['Cyrillic y in yes', '\u0443es K7FMQ3'],
    ['Cyrillic o in no', 'n\u043e K7FMQ3'],
    ['Greek Kappa in the code', 'yes \u039a7FMQ3'],
    ['Cyrillic Em in the code', 'yes K7F\u041cQ3'],
    ['fullwidth yes', '\uff59\uff45\uff53 K7FMQ3'],
    ['fullwidth code', 'yes \uff2b\uff17\uff26\uff2d\uff31\uff13'],
    ['a zero width space inside yes', 'y\u200bes K7FMQ3'],
    ['a zero width space inside the code', 'yes K7F\u200bMQ3'],
    ['a zero width joiner after the word', 'yes\u200d K7FMQ3'],
    ['a right to left override before the code', 'yes \u202eK7FMQ3'],
    ['a combining accent on the word', 'ye\u0301s K7FMQ3'],
    ['a soft hyphen in the code', 'yes K7F\u00adMQ3'],
    ['Arabic digits in the code', 'yes K\u0667FMQ3'],
  ])('refuses look alike characters: %s', (_name, text) => {
    expect(parseReplyCommand(text)).toBeNull();
  });

  it('refuses anything that is not a string', () => {
    const notStrings: unknown[] = [null, undefined, 0, 42, true, {}, [], ['yes'], ['yes', 'K7FMQ3'], { toString: () => 'yes' }, new String('yes')];
    for (const value of notStrings) expect(parseReplyCommand(value)).toBeNull();
  });

  it('does not hang on a very long message', () => {
    const started = Date.now();
    expect(parseReplyCommand(`${'yes '.repeat(50_000)}K7FMQ3`)).toBeNull();
    expect(parseReplyCommand(`yes ${'.'.repeat(200_000)} K7FMQ3`)).toEqual({ decision: 'allow', code: 'K7FMQ3' });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  // WEAKNESS (tokens.ts:206-216): words are matched after toLowerCase() and
  // toUpperCase(), and Unicode case mapping folds some non ASCII characters
  // onto ASCII letters. The Kelvin sign (U+212A) lowercases to "k", so
  // "O<KELVIN>" is read as "ok" and "BLOC<KELVIN>" as "block".
  it('refuses a decision word spelled with the Kelvin sign look alike', () => {
    expect(parseReplyCommand('O\u212a K7FMQ3')).toBeNull();
    expect(parseReplyCommand('BLOC\u212a K7FMQ3')).toBeNull();
  });

  // WEAKNESS (tokens.ts:207,214): the "ff" ligature (U+FB00) uppercases to
  // "FF", so five typed characters are read as a six character code.
  it('refuses a code spelled with the ff ligature look alike', () => {
    expect(parseReplyCommand('yes \ufb00CDGH')).toBeNull();
  });
});
