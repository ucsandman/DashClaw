import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { packumentPath, startRegistry, upstreamUrl } from '../../scripts/farm/registry.mjs';

const NPM = 'https://registry.npmjs.org';
const REFUSED = /farm registry only fetches from https:\/\/registry\.npmjs\.org/;

describe('addresses on the upstream registry', () => {
  it('encodes every reserved character of a package name', () => {
    expect(packumentPath('dashclaw')).toBe('/dashclaw');
    expect(packumentPath('@dashclaw/cli')).toBe('/%40dashclaw%2Fcli');
    const path = packumentPath('@a/b/../c?d=1#e%2f&f');
    expect(path).toBe('/%40a%2Fb%2F..%2Fc%3Fd%3D1%23e%252f%26f');
    // Still one path segment once parsed: nothing became a folder, a query or a fragment.
    const url = new URL(upstreamUrl(NPM, path));
    expect([url.pathname, url.search, url.hash]).toEqual([path, '', '']);
  });

  it('keeps an ordinary address on npm', () => {
    expect(upstreamUrl(NPM, '/left-pad/-/left-pad-1.3.0.tgz')).toBe(`${NPM}/left-pad/-/left-pad-1.3.0.tgz`);
    expect(upstreamUrl(NPM, '/-/v1/search?text=a%2fb')).toBe(`${NPM}/-/v1/search?text=a%2fb`);
  });

  it.each([
    ['another host behind a user name', NPM, '@internal.invalid/x'],
    ['a longer host name', NPM, '.internal.invalid/x'],
    ['another scheme glued to the host', NPM, 'http://internal.invalid/x'],
    ['another port', NPM, ':8443/x'],
    ['something that is no address', NPM, ':x/'],
    ['plain http', 'http://registry.npmjs.org', '/x'],
    ['a cloud metadata address', 'https://169.254.169.254', '/x'],
    ['this machine', 'https://localhost:4873', '/x'],
    ['a look-alike host', 'https://registry.npmjs.org.internal.invalid', '/x'],
  ])('refuses %s', (_what, base, path) => {
    expect(() => upstreamUrl(base, path)).toThrow(REFUSED);
  });

  it('does not repeat a password of the refused address', () => {
    let message = '';
    try {
      upstreamUrl('https://ann:fixture-password@internal.invalid', '/x');
    } catch (err) {
      message = err.message;
    }
    expect(message).toContain('internal.invalid');
    expect(message).not.toContain('fixture-password');
  });
});

describe('the farm registry', () => {
  let dir;
  let registry;
  let fetchImpl;

  beforeEach(async () => {
    dir = mkdtempSync(join(os.tmpdir(), 'farm-registry-'));
    for (const name of ['cli', 'sdk', 'openclaw', 'app']) writeFileSync(join(dir, `${name}.tgz`), name);
    const pack = (name) => ({ packageJson: { name, version: '9.9.9' } });
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({
      cli: pack('@dashclaw/cli'), sdk: pack('dashclaw'), openclaw: pack('@dashclaw/openclaw-plugin'), app: { version: '9.9.9' },
    }));
    fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      name: 'x', 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': { dist: { tarball: `${NPM}/x/-/x-1.0.0.tgz` } } },
    }), { headers: { 'content-type': 'application/json' } }));
    registry = await startRegistry({ packDir: dir, fetchImpl });
  });

  afterEach(async () => {
    await registry.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Sends the request target as written. fetch() would tidy it up first. */
  const raw = (target) => new Promise((done) => {
    let text = '';
    const socket = net.connect(registry.port, '127.0.0.1', () => {
      socket.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
    });
    socket.on('data', (chunk) => { text += chunk; });
    socket.on('close', () => done(text));
  });

  it.each(['/@dashclaw%2fcli', '/@dashclaw/cli'])('merges the candidate into the npm answer for %s', async (path) => {
    const doc = await (await fetch(registry.url + path)).json();
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([`${NPM}/%40dashclaw%2Fcli`]);
    expect(doc['dist-tags'].latest).toBe('9.9.9');
    expect(Object.keys(doc.versions)).toEqual(['1.0.0', '9.9.9']);
  });

  it('passes every other request through to npm', async () => {
    const res = await fetch(`${registry.url}/left-pad?x=1`);
    expect(res.status).toBe(200);
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([`${NPM}/left-pad?x=1`]);
    expect((await res.json()).versions['1.0.0'].dist.tarball).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/x\//);
  });

  it.each(['http://internal.invalid/x', 'evil://internal.invalid/x'])('fetches nothing for the request target %s', async (target) => {
    const answer = await raw(target);
    expect(answer).toMatch(/^HTTP\/1\.1 502 /);
    expect(answer).toMatch(REFUSED);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('does not start on an upstream it may not fetch from', async () => {
    await expect(startRegistry({ packDir: dir, upstream: 'http://169.254.169.254', fetchImpl })).rejects.toThrow(REFUSED);
  });
});
