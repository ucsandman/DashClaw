// cli/test/up/fetch-app.test.js
//
// Tests for cli/lib/up/fetch-app.js — version resolve + tarball fetch/extract.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { readFileSync } from 'node:fs';

import { resolveAppVersion, tarballUrl, downloadAndExtract } from '../../lib/up/fetch-app.js';

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'dashclaw-fetch-test-'));
}

/** Pack work/<name> the way GitHub does, and return the archive's bytes. */
function pack(work, name) {
  // Relative names: GNU tar on Windows reads "C:" as a remote host.
  const { status, stderr } = spawnSync('tar', ['-czf', 'app.tgz', name], { cwd: work, encoding: 'utf8' });
  assert.strictEqual(status, 0, stderr);
  return readFileSync(join(work, 'app.tgz'));
}

describe('resolveAppVersion', () => {
  const quiet = { error() {} };

  test('reads the latest GitHub release first, never touching npm on the happy path', async () => {
    const urls = [];
    const fetchImpl = async (url, opts = {}) => {
      urls.push(url);
      if (url.endsWith('/releases/latest')) {
        return new Response(JSON.stringify({ tag_name: 'v4.66.0' }), { status: 200 });
      }
      // HEAD tarball-existence check
      assert.strictEqual(opts.method, 'HEAD');
      return new Response(null, { status: 200 });
    };
    const version = await resolveAppVersion(fetchImpl, quiet);
    assert.strictEqual(version, '4.66.0');
    assert.ok(urls[0].endsWith('/releases/latest'));
    assert.ok(urls[1].endsWith('/refs/tags/v4.66.0'));
    assert.ok(!urls.some((u) => new URL(u).hostname === 'registry.npmjs.org'), 'npm must not be consulted when GitHub answers');
  });

  test('falls back to npm latest when the GitHub releases lookup fails', async () => {
    const warnings = [];
    const fetchImpl = async (url) => {
      if (url.endsWith('/releases/latest')) return new Response(null, { status: 403 });
      if (url === 'https://registry.npmjs.org/dashclaw/latest') {
        return new Response(JSON.stringify({ version: '4.63.2' }), { status: 200 });
      }
      if (url.includes('/refs/tags/')) return new Response(null, { status: 200 });
      throw new Error(`unexpected url: ${url}`);
    };
    const version = await resolveAppVersion(fetchImpl, { error: (m) => warnings.push(m) });
    assert.strictEqual(version, '4.63.2');
    assert.match(warnings.join(' '), /using npm latest 4\.63\.2/);
  });

  test('ignores a release tag that names no platform version and uses npm', async () => {
    for (const tag of ['sdk-v4.67.0', 'cli-v4.67.0', '4.67.0', 'v4.67']) {
      const urls = [];
      const fetchImpl = async (url) => {
        urls.push(url);
        if (url.endsWith('/releases/latest')) {
          return new Response(JSON.stringify({ tag_name: tag }), { status: 200 });
        }
        if (url === 'https://registry.npmjs.org/dashclaw/latest') {
          return new Response(JSON.stringify({ version: '4.63.2' }), { status: 200 });
        }
        return new Response(null, { status: 200 });
      };
      assert.strictEqual(await resolveAppVersion(fetchImpl, quiet), '4.63.2', tag);
      assert.ok(!urls.some((u) => u.includes('4.67')), `no tarball URL built from ${tag}`);
    }
  });

  test('reads the stable branch stamp when the GitHub API fails, before npm', async () => {
    const urls = [];
    const fetchImpl = async (url, opts = {}) => {
      urls.push(url);
      if (url.endsWith('/releases/latest')) return new Response('rate limited', { status: 403 });
      if (url.endsWith('/stable/release/stamp.json')) {
        return new Response(JSON.stringify({ versions: { platform: '5.41.3', sdk: '5.41.0' } }), { status: 200 });
      }
      assert.strictEqual(opts.method, 'HEAD');
      return new Response(null, { status: 200 });
    };
    assert.strictEqual(await resolveAppVersion(fetchImpl, quiet), '5.41.3');
    assert.ok(urls.some((u) => u.endsWith('/refs/tags/v5.41.3')));
    assert.ok(!urls.some((u) => new URL(u).hostname === 'registry.npmjs.org'), 'npm must not be consulted when the stamp answers');
  });

  test('ignores a stable branch stamp without a plain platform version', async () => {
    for (const body of ['{"versions":{"platform":"5.41.0-dev"}}', '{"versions":{}}', 'not json']) {
      const fetchImpl = async (url, opts = {}) => {
        if (url.endsWith('/releases/latest')) return new Response('down', { status: 500 });
        if (url.endsWith('/stable/release/stamp.json')) return new Response(body, { status: 200 });
        if (new URL(url).hostname === 'registry.npmjs.org') return new Response(JSON.stringify({ version: '4.63.2' }), { status: 200 });
        assert.strictEqual(opts.method, 'HEAD');
        return new Response(null, { status: 200 });
      };
      assert.strictEqual(await resolveAppVersion(fetchImpl, quiet), '4.63.2', body);
    }
  });

  test('falls back to npm when the GitHub release tag has no tarball', async () => {
    const fetchImpl = async (url) => {
      if (url.endsWith('/releases/latest')) {
        return new Response(JSON.stringify({ tag_name: 'v4.67.0' }), { status: 200 });
      }
      if (url.includes('/refs/tags/v4.67.0')) return new Response(null, { status: 404 });
      if (url === 'https://registry.npmjs.org/dashclaw/latest') {
        return new Response(JSON.stringify({ version: '4.63.2' }), { status: 200 });
      }
      if (url.includes('/refs/tags/v4.63.2')) return new Response(null, { status: 200 });
      throw new Error(`unexpected url: ${url}`);
    };
    const version = await resolveAppVersion(fetchImpl, quiet);
    assert.strictEqual(version, '4.63.2');
  });

  test('falls back to npm when the GitHub fetch throws (network error)', async () => {
    const fetchImpl = async (url) => {
      if (url.endsWith('/releases/latest')) throw new Error('ECONNRESET');
      if (url === 'https://registry.npmjs.org/dashclaw/latest') {
        return new Response(JSON.stringify({ version: '4.63.2' }), { status: 200 });
      }
      return new Response(null, { status: 200 });
    };
    const version = await resolveAppVersion(fetchImpl, quiet);
    assert.strictEqual(version, '4.63.2');
  });

  // 2026-12-29: the newest release was platform-v5.41.1 and npm latest became
  // 5.41.1 with no v5.41.1 tag, so every `dashclaw up` failed.
  const onlyPlatformTag = (releases) => async (url) => {
    if (url.endsWith('/releases/latest')) return releases();
    if (url === 'https://registry.npmjs.org/dashclaw/latest') {
      return new Response(JSON.stringify({ version: '5.41.1' }), { status: 200 });
    }
    return new Response(null, { status: url.endsWith('/refs/tags/platform-v5.41.1') ? 200 : 404 });
  };

  test('reads a platform-only release tag', async () => {
    const warnings = [];
    const fetchImpl = onlyPlatformTag(() => new Response(JSON.stringify({ tag_name: 'platform-v5.41.1' }), { status: 200 }));
    assert.strictEqual(await resolveAppVersion(fetchImpl, { error: (m) => warnings.push(m) }), '5.41.1');
    assert.deepStrictEqual(warnings, [], 'the releases lookup answered, so npm is not consulted');
  });

  test('accepts the platform tag for npm latest when the releases lookup fails', async () => {
    const fetchImpl = onlyPlatformTag(() => new Response(null, { status: 403 }));
    assert.strictEqual(await resolveAppVersion(fetchImpl, quiet), '5.41.1');
  });

  test('ignores a release tag that is not a platform version', async () => {
    const fetchImpl = onlyPlatformTag(() => new Response(JSON.stringify({ tag_name: 'v../../x' }), { status: 200 }));
    assert.strictEqual(await resolveAppVersion(fetchImpl, quiet), '5.41.1');
  });

  test('throws a clear error when both GitHub and the npm tag are missing', async () => {
    const fetchImpl = async (url) => {
      if (url === 'https://registry.npmjs.org/dashclaw/latest') {
        return new Response(JSON.stringify({ version: '4.32.0' }), { status: 200 });
      }
      return new Response(null, { status: 404 });
    };
    await assert.rejects(
      () => resolveAppVersion(fetchImpl, quiet),
      /No installable version found/,
    );
  });

  test('throws a clear error when GitHub fails and the npm registry is down', async () => {
    const fetchImpl = async () => new Response('Service Unavailable', { status: 503 });
    await assert.rejects(
      () => resolveAppVersion(fetchImpl, quiet),
      /npm registry answered 503/,
    );
  });
});

describe('tarballUrl', () => {
  test('builds the codeload URL', () => {
    assert.strictEqual(
      tarballUrl('4.21.0'),
      'https://codeload.github.com/ucsandman/DashClaw/tar.gz/refs/tags/v4.21.0',
    );
  });
});

describe('downloadAndExtract', () => {
  test('downloads the platform tag when there is no v tag', async () => {
    const work = tempDir();
    const srcDir = join(work, 'DashClaw-platform-v9.9.6');
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(join(srcDir, 'package.json'), JSON.stringify({ name: 'x' }));
    const archive = pack(work, 'DashClaw-platform-v9.9.6');

    const urls = [];
    const out = await downloadAndExtract({
      version: '9.9.6',
      baseDir: work,
      fetchImpl: async (url) => {
        urls.push(url.split('/refs/tags/')[1]);
        return url.endsWith('/refs/tags/platform-v9.9.6')
          ? new Response(archive, { status: 200 })
          : new Response('404: Not Found', { status: 404 });
      },
      logger: { error() {} },
    });
    assert.deepStrictEqual(urls, ['v9.9.6', 'platform-v9.9.6']);
    assert.ok(out.endsWith(join('app', '9.9.6')));
    assert.ok(existsSync(join(out, 'package.json')));
  });

  test('strips the wrapper dir and verifies package.json', async () => {
    const work = tempDir();

    // Build a real fixture tarball: work/DashClaw-9.9.9/package.json
    const srcDir = join(work, 'DashClaw-9.9.9');
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(join(srcDir, 'package.json'), JSON.stringify({ name: 'x' }));
    mkdirSync(join(srcDir, 'app', 'lib'), { recursive: true });
    writeFileSync(join(srcDir, 'app', 'lib', 'a.js'), 'export {};');
    const archive = pack(work, 'DashClaw-9.9.9');

    const fetchImpl = async () => new Response(archive, { status: 200 });

    const out = await downloadAndExtract({
      version: '9.9.9',
      baseDir: work,
      fetchImpl,
      logger: { error() {} },
    });

    assert.ok(out.endsWith(join('app', '9.9.9')), `expected path ending in app/9.9.9, got: ${out}`);
    assert.ok(existsSync(join(out, 'package.json')), 'package.json must exist in extracted dir');
    assert.strictEqual(readFileSync(join(out, 'app', 'lib', 'a.js'), 'utf8'), 'export {};');
  });

  test('rejects on truncated/corrupt stream and removes partial target dir', async () => {
    const work = tempDir();
    const fetchImpl = async () =>
      new Response(Buffer.from('not a tarball'), { status: 200 });

    await assert.rejects(
      () => downloadAndExtract({
        version: '9.9.8',
        baseDir: work,
        fetchImpl,
        logger: { error() {} },
      }),
      /Could not unpack the download/,
    );
    const target = join(work, 'app', '9.9.8');
    assert.strictEqual(existsSync(target), false, 'partial target dir must be removed on pipeline failure');
  });

  describe('when a real archive does not arrive whole', () => {
    // Random content does not compress, so the cut lands inside the big file.
    const setup = () => {
      const work = tempDir();
      const srcDir = join(work, 'DashClaw-9.9.5');
      mkdirSync(srcDir);
      writeFileSync(join(srcDir, 'package.json'), JSON.stringify({ name: 'x' }));
      writeFileSync(join(srcDir, 'z-big.bin'), randomBytes(2_000_000));
      return { work, archive: pack(work, 'DashClaw-9.9.5'), target: join(work, 'app', '9.9.5') };
    };
    const run = (work, body) => downloadAndExtract({
      version: '9.9.5', baseDir: work, fetchImpl: async () => new Response(body, { status: 200 }), logger: { error() {} },
    });

    test('rejects a cut-off archive and removes what it unpacked', async () => {
      const { work, archive, target } = setup();
      await assert.rejects(() => run(work, archive.subarray(0, 1_000_000)), /Could not unpack the download/);
      assert.strictEqual(existsSync(target), false);
    });

    test('reports the network error when the download drops', async () => {
      const { work, archive, target } = setup();
      let sent = false;
      const body = new ReadableStream({
        pull(controller) {
          if (sent) return controller.error(new Error('connection lost'));
          sent = true;
          controller.enqueue(new Uint8Array(archive.subarray(0, 1_000_000)));
        },
      });
      await assert.rejects(() => run(work, body), /connection lost/);
      assert.strictEqual(existsSync(target), false);
    });

    test('says what to install when there is no tar', async () => {
      const { work, archive, target } = setup();
      const before = process.env.PATH;
      process.env.PATH = work;
      try {
        await assert.rejects(() => run(work, archive), /needs the `tar` program/);
      } finally {
        process.env.PATH = before;
      }
      assert.strictEqual(existsSync(target), false);
    });
  });

  test('skips fetch entirely when target already has package.json (resume)', async () => {
    const work = tempDir();
    const target = join(work, 'app', '9.9.7');
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'package.json'), JSON.stringify({ name: 'cached' }));

    const fetchImpl = () => { throw new Error('must not fetch'); };

    const out = await downloadAndExtract({
      version: '9.9.7',
      baseDir: work,
      fetchImpl,
      logger: { error() {} },
    });
    assert.strictEqual(out, target);
  });
});
