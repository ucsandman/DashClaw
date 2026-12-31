import crypto from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hmacSha256, linkIdOf, linkProof, linkRequestBody, sha256 } from '@/approve/linkProof';
import { linkIntentProof, mintLinkToken, verifyLinkRequest } from '@/lib/approval-channels/tokens';

const bytes = (text: string) => new TextEncoder().encode(text);
const hex = (data: Uint8Array) => Buffer.from(data).toString('hex');

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.NEXTAUTH_SECRET;
});

describe('link proof (the page side)', () => {
  it('script SHA-256 matches Node for every length around the block boundaries', () => {
    for (const length of [0, 1, 3, 54, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 1000]) {
      const data = crypto.randomBytes(length);
      expect(hex(sha256(new Uint8Array(data)))).toBe(crypto.createHash('sha256').update(data).digest('hex'));
    }
    expect(hex(sha256(bytes('abc')))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('script HMAC matches Node for short, block sized and long keys', () => {
    for (const keyLength of [1, 50, 63, 64, 65, 200]) {
      const key = crypto.randomBytes(keyLength);
      const message = crypto.randomBytes(77);
      expect(hex(hmacSha256(new Uint8Array(key), new Uint8Array(message))))
        .toBe(crypto.createHmac('sha256', key).update(message).digest('hex'));
    }
  });

  it('produces the proof the server expects, with and without crypto.subtle', async () => {
    process.env.NEXTAUTH_SECRET = 'a-test-secret-that-is-long-enough';
    const minted = mintLinkToken();
    expect(minted).not.toBeNull();
    const token = (minted as { token: string }).token;
    const id = linkIdOf(token) as string;

    for (const intent of ['preview', 'allow', 'deny'] as const) {
      const withPlatform = await linkProof(token, intent);
      vi.stubGlobal('crypto', {});
      const withScript = await linkProof(token, intent);
      vi.unstubAllGlobals();
      expect(withPlatform).toBe(linkIntentProof(token, intent));
      expect(withScript).toBe(withPlatform);
      expect(verifyLinkRequest(id, intent, withScript)).toEqual({ rowId: `apl_${id}`, token });
    }
  });

  it('a proof for one intent is refused for the others', async () => {
    process.env.NEXTAUTH_SECRET = 'a-test-secret-that-is-long-enough';
    const { token } = mintLinkToken() as { token: string };
    const id = linkIdOf(token) as string;
    const preview = await linkProof(token, 'preview');
    expect(verifyLinkRequest(id, 'allow', preview)).toBeNull();
    expect(verifyLinkRequest(id, 'deny', preview)).toBeNull();
    expect(verifyLinkRequest(id, 'deny', await linkProof(token, 'allow'))).toBeNull();
  });

  it('never puts the token in a request body', async () => {
    process.env.NEXTAUTH_SECRET = 'a-test-secret-that-is-long-enough';
    const { token } = mintLinkToken() as { token: string };
    const body = await linkRequestBody(token, 'allow', { reasoning: 'ok' });
    expect(Object.keys(body as object).sort()).toEqual(['id', 'intent', 'proof', 'reasoning']);
    expect(JSON.stringify(body)).not.toContain(token);
    expect(JSON.stringify(body)).not.toContain(token.split('.')[2]);
  });

  it('refuses anything that is not shaped like a link token', async () => {
    for (const bad of ['', 'opened', 'dcl1.short.mac', 'dcl2.AAAAAAAAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBBB', 'a.b']) {
      expect(linkIdOf(bad)).toBeNull();
      expect(await linkRequestBody(bad, 'preview')).toBeNull();
    }
  });
});
