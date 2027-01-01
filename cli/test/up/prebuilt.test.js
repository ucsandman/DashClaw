// cli/test/up/prebuilt.test.js
//
// Tests for cli/lib/up/prebuilt.js: where a prebuilt server bundle is looked
// for, how an extracted one is recognised and validated, and the commands
// that run it. No network: fetch is a double and archives are built in a temp dir.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  PREBUILT_MANIFEST,
  PREBUILT_SCHEMA,
  prebuiltDisabled,
  prebuiltAssetName,
  prebuiltAssetUrl,
  prebuiltCandidates,
  satisfiesNodeRange,
  readPrebuiltManifest,
  validatePrebuiltManifest,
  detectPrebuilt,
  prebuiltSetupCommand,
  prebuiltServerCommand,
  commandLooksLikePrebuiltServer,
  findPrebuilt,
  fetchPrebuiltApp,
} from '../../lib/up/prebuilt.js';
import { pack } from '../helpers/archives.js';

const quiet = { error() {}, log() {} };
const tempDir = () => mkdtempSync(join(tmpdir(), 'dashclaw-prebuilt-test-'));

function manifestFor(overrides = {}) {
  return {
    schema: PREBUILT_SCHEMA,
    name: 'dashclaw-server',
    version: '9.8.7',
    target: 'any',
    platform: 'any',
    arch: 'any',
    node: '>=20.9.0',
    start: { command: 'node', args: ['dashclaw-server.js', '-p', '{port}'], env: { PORT: '{port}' }, envFile: '.env.local' },
    setup: {
      command: 'node',
      args: ['scripts/setup.mjs', '--yes', '--json', '--database-url', '{databaseUrl}', '--skip-install', '--skip-build'],
    },
    ...overrides,
  };
}

/** Writes a bundle folder and returns it. */
function writeBundleDir(dir, manifest = manifestFor()) {
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  writeFileSync(join(dir, 'dashclaw-server.js'), '// server entry\n');
  writeFileSync(join(dir, 'scripts', 'setup.mjs'), '// setup\n');
  writeFileSync(join(dir, PREBUILT_MANIFEST), JSON.stringify(manifest));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'dashclaw-platform', version: manifest.version }));
  return dir;
}

/** A bundle archive (one top-level folder, like the real one) and its sha256. */
async function makeArchive(manifest = manifestFor()) {
  const root = tempDir();
  writeBundleDir(join(root, `dashclaw-server-${manifest.version}`), manifest);
  const { bytes } = pack(root, `dashclaw-server-${manifest.version}`);
  return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
}

/** A fetch double serving `assets` (url -> Buffer|string); everything else is 404. */
function fetchFor(assets, calls = []) {
  return async (url, opts = {}) => {
    calls.push({ url, method: opts.method ?? 'GET' });
    if (!(url in assets)) return new Response(null, { status: 404 });
    if (opts.method === 'HEAD') return new Response(null, { status: 200 });
    return new Response(assets[url], { status: 200 });
  };
}

describe('asset names and candidates', () => {
  test('the portable bundle has no platform suffix; a platform bundle names it', () => {
    assert.equal(prebuiltAssetName({ version: '5.40.7' }), 'dashclaw-server-5.40.7.tgz');
    assert.equal(prebuiltAssetName({ version: '5.40.7', target: 'any' }), 'dashclaw-server-5.40.7.tgz');
    assert.equal(prebuiltAssetName({ version: '5.40.7', target: 'linux-x64' }), 'dashclaw-server-5.40.7-linux-x64.tgz');
  });

  test('the URL is a direct release download, v<version> tag unless told otherwise', () => {
    assert.equal(
      prebuiltAssetUrl({ version: '5.40.7' }),
      'https://github.com/ucsandman/DashClaw/releases/download/v5.40.7/dashclaw-server-5.40.7.tgz',
    );
    assert.equal(
      prebuiltAssetUrl({ version: '5.40.7', target: 'win32-x64', tag: 'platform-v5.40.7' }),
      'https://github.com/ucsandman/DashClaw/releases/download/platform-v5.40.7/dashclaw-server-5.40.7-win32-x64.tgz',
    );
  });

  test('candidates: this platform first, then the portable bundle, each under both tag forms', () => {
    const list = prebuiltCandidates({ version: '5.40.7', platform: 'darwin', arch: 'arm64' });
    assert.deepEqual(list.map((c) => `${c.target}@${c.tag}`), [
      'darwin-arm64@v5.40.7',
      'darwin-arm64@platform-v5.40.7',
      'any@v5.40.7',
      'any@platform-v5.40.7',
    ]);
    assert.equal(list[3].url, 'https://github.com/ucsandman/DashClaw/releases/download/platform-v5.40.7/dashclaw-server-5.40.7.tgz');
    for (const c of list) assert.equal(c.sha256Url, `${c.url}.sha256`);
    assert.ok(list.every((c) => new URL(c.url).hostname === 'github.com'), 'never the rate-limited API host');
  });

  test('tags can be passed in', () => {
    const list = prebuiltCandidates({ version: '1.2.3', platform: 'linux', arch: 'x64', tags: ['only-1.2.3'] });
    assert.deepEqual(list.map((c) => c.tag), ['only-1.2.3', 'only-1.2.3']);
  });

  test('DASHCLAW_NO_PREBUILT opts out', () => {
    assert.equal(prebuiltDisabled({}), false);
    assert.equal(prebuiltDisabled({ DASHCLAW_NO_PREBUILT: '0' }), false);
    assert.equal(prebuiltDisabled({ DASHCLAW_NO_PREBUILT: '1' }), true);
    assert.equal(prebuiltDisabled({ DASHCLAW_NO_PREBUILT: 'true' }), true);
  });
});

describe('satisfiesNodeRange', () => {
  const cases = [
    ['v20.9.0', '>=20.9.0', true],
    ['v20.8.1', '>=20.9.0', false],
    ['v22.24.0', '>=20.9.0', true],
    ['v18.20.4', '>=20.9.0', false],
    ['v20.11.0', '^20.9.0 || >=22.0.0', true],
    ['v21.1.0', '^20.9.0 || >=22.0.0', false],
    ['v22.0.0', '^20.9.0 || >=22.0.0', true],
    ['v20.10.0', '>=20.9.0 <21', true],
    ['v21.0.0', '>=20.9.0 <21', false],
    ['v20.3.0', '20.x', true],
    ['v20.3.0', '>= 20.0.0', true],
    ['v20.9.5', '~20.9.0', true],
    ['v20.10.0', '~20.9.0', false],
    ['v24.1.0', '*', true],
    ['v22.1.0', 'lts/*', false],
    ['v22.1.0', '', false],
    ['not-a-version', '>=20', false],
  ];
  for (const [version, range, expected] of cases) {
    test(`${version} ${expected ? 'satisfies' : 'does not satisfy'} "${range}"`, () => {
      assert.equal(satisfiesNodeRange(version, range), expected);
    });
  }
});

describe('validatePrebuiltManifest', () => {
  const here = { version: '9.8.7', platform: 'linux', arch: 'x64', nodeVersion: 'v22.1.0' };

  test('a portable bundle of the right version is accepted', () => {
    assert.deepEqual(validatePrebuiltManifest(manifestFor(), here), { ok: true });
  });

  test('a bundle for this platform is accepted, one for another is refused', () => {
    assert.equal(validatePrebuiltManifest(manifestFor({ platform: 'linux', arch: 'x64' }), here).ok, true);
    const other = validatePrebuiltManifest(manifestFor({ platform: 'darwin', arch: 'arm64' }), here);
    assert.equal(other.ok, false);
    assert.match(other.reason, /built for darwin-arm64 and this machine is linux-x64/);
  });

  test('refuses the wrong version, an old Node, an unknown layout', () => {
    assert.match(validatePrebuiltManifest(manifestFor(), { ...here, version: '9.9.0' }).reason, /version 9\.8\.7, not 9\.9\.0/);
    assert.match(validatePrebuiltManifest(manifestFor(), { ...here, nodeVersion: 'v18.20.0' }).reason, /needs Node >=20\.9\.0 and this is v18\.20\.0/);
    assert.match(validatePrebuiltManifest(manifestFor({ schema: 2 }), here).reason, /update the CLI/);
    assert.equal(validatePrebuiltManifest(null, here).ok, false);
  });

  test('no expected version means any version is fine (--source-dir, an override tarball)', () => {
    assert.equal(validatePrebuiltManifest(manifestFor(), { platform: 'linux', arch: 'x64', nodeVersion: 'v22.1.0' }).ok, true);
  });

  test('refuses commands that are not `node <script inside the bundle>`', () => {
    const bad = [
      { start: { command: 'sh', args: ['x.js'] } },
      { start: { command: 'node', args: ['-e', 'process.exit()'] } },
      { start: { command: 'node', args: ['../outside.js'] } },
      { start: { command: 'node', args: ['/etc/passwd.js'] } },
      { setup: { command: 'node', args: [] } },
      { setup: undefined },
    ];
    for (const override of bad) {
      assert.equal(validatePrebuiltManifest(manifestFor(override), here).ok, false, JSON.stringify(override));
    }
  });
});

describe('readPrebuiltManifest / detectPrebuilt', () => {
  test('a source tree or an empty folder is not a bundle', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'package.json'), '{"version":"9.8.7"}');
    assert.equal(readPrebuiltManifest(dir), null);
    assert.equal(detectPrebuilt(dir), null);
    assert.equal(detectPrebuilt(join(dir, 'missing')), null);
    assert.equal(readPrebuiltManifest(undefined), null);
  });

  test('a corrupt manifest is not a bundle', () => {
    const dir = tempDir();
    writeFileSync(join(dir, PREBUILT_MANIFEST), '{not json');
    assert.equal(readPrebuiltManifest(dir), null);
  });

  test('an extracted bundle is detected and validated', () => {
    const dir = writeBundleDir(tempDir());
    const found = detectPrebuilt(dir, { version: '9.8.7', nodeVersion: 'v22.1.0' });
    assert.equal(found.ok, true);
    assert.equal(found.manifest.version, '9.8.7');
  });

  test('a bundle missing its entry file is detected but not ok', () => {
    const dir = tempDir();
    writeFileSync(join(dir, PREBUILT_MANIFEST), JSON.stringify(manifestFor()));
    writeFileSync(join(dir, 'package.json'), '{}');
    const found = detectPrebuilt(dir, { nodeVersion: 'v22.1.0' });
    assert.equal(found.ok, false);
    assert.match(found.reason, /dashclaw-server\.js is missing/);
  });
});

describe('commands', () => {
  test('setup: bare node, same flags as a source install, no tsx', () => {
    const cmd = prebuiltSetupCommand({ manifest: manifestFor(), databaseUrl: 'postgresql://u:p@localhost:5432/db' });
    assert.equal(cmd.cmd, 'node');
    assert.deepEqual(cmd.args, [
      'scripts/setup.mjs', '--yes', '--json', '--database-url', 'postgresql://u:p@localhost:5432/db',
      '--skip-install', '--skip-build',
    ]);
    assert.ok(!cmd.args.includes('tsx'));
    assert.deepEqual(cmd.env, {});
  });

  test('setup: a non-default port is passed on, 3000 is not', () => {
    const at = (port) => prebuiltSetupCommand({ manifest: manifestFor(), databaseUrl: 'postgresql://x/y', port }).args;
    assert.deepEqual(at(3355).slice(-2), ['--port', '3355']);
    assert.ok(!at(3000).includes('--port'));
    assert.ok(!at(null).includes('--port'));
  });

  test('server: node runs the entry, PORT is set, the rest of the environment is kept', () => {
    const cmd = prebuiltServerCommand({
      appDir: '/apps/9.8.7', port: 3355, execPath: '/usr/bin/node', env: { PATH: '/bin', HOSTNAME: 'box' }, manifest: manifestFor(),
    });
    assert.equal(cmd.cmd, '/usr/bin/node');
    assert.deepEqual(cmd.args, ['dashclaw-server.js', '-p', '3355']);
    assert.deepEqual(cmd.opts.env, { PATH: '/bin', HOSTNAME: 'box', PORT: '3355' });
  });

  test('server: reads the manifest from the app folder; null for a source tree', () => {
    const bundle = writeBundleDir(tempDir());
    const cmd = prebuiltServerCommand({ appDir: bundle, port: 3000, execPath: 'node', env: {} });
    assert.deepEqual(cmd.args, ['dashclaw-server.js', '-p', '3000']);
    assert.equal(cmd.opts.env.PORT, '3000');

    const source = tempDir();
    writeFileSync(join(source, 'package.json'), '{}');
    assert.equal(prebuiltServerCommand({ appDir: source, port: 3000 }), null);
  });

  test('commandLooksLikePrebuiltServer needs the entry AND the exact port', () => {
    assert.equal(commandLooksLikePrebuiltServer('/usr/bin/node dashclaw-server.js -p 3000', 3000), true);
    assert.equal(commandLooksLikePrebuiltServer('"C:\\Program Files\\nodejs\\node.exe" dashclaw-server.js -p 3355', 3355), true);
    assert.equal(commandLooksLikePrebuiltServer('node /home/u/.dashclaw/app/1.0.0/dashclaw-server.js --port=3000', 3000), true);
    assert.equal(commandLooksLikePrebuiltServer('node dashclaw-server.js -p 30001', 3000), false);
    assert.equal(commandLooksLikePrebuiltServer('node dashclaw-server.js -p 3001', 3000), false);
    assert.equal(commandLooksLikePrebuiltServer('node other-dashclaw-server.jsx -p 3000', 3000), false);
    assert.equal(commandLooksLikePrebuiltServer('node server.js -p 3000', 3000), false);
    assert.equal(commandLooksLikePrebuiltServer('', 3000), false);
  });
});

describe('findPrebuilt', () => {
  test('prefers the platform bundle when both exist', async () => {
    const version = '9.8.7';
    const urls = prebuiltCandidates({ version, platform: 'linux', arch: 'x64' });
    const fetchImpl = fetchFor({ [urls[0].sha256Url]: 'x', [urls[2].sha256Url]: 'x' });
    const found = await findPrebuilt({ version, platform: 'linux', arch: 'x64', fetchImpl });
    assert.equal(found.target, 'linux-x64');
  });

  test('finds the portable bundle under the platform-v tag', async () => {
    const version = '9.8.7';
    const calls = [];
    const wanted = prebuiltAssetUrl({ version, target: 'any', tag: `platform-v${version}` });
    const found = await findPrebuilt({ version, platform: 'win32', arch: 'x64', fetchImpl: fetchFor({ [`${wanted}.sha256`]: `${'a'.repeat(64)}  x` }, calls) });
    assert.equal(found.url, wanted);
    assert.equal(found.tag, 'platform-v9.8.7');
    assert.equal(found.sha256, 'a'.repeat(64));
    assert.ok(calls.every((c) => c.url.endsWith('.sha256')), 'looking downloads no bundle');
    assert.equal(calls.length, 4);
  });

  test('null when nothing is published or the network is down', async () => {
    assert.equal(await findPrebuilt({ version: '9.8.7', fetchImpl: fetchFor({}) }), null);
    const down = async () => { throw new Error('getaddrinfo ENOTFOUND github.com'); };
    assert.equal(await findPrebuilt({ version: '9.8.7', fetchImpl: down }), null);
  });

  test('an answer that is not a plain 404 is reported, a plain 404 is not', async () => {
    const why = [];
    const onUnclear = (w) => why.push(w);
    await findPrebuilt({ version: '9.8.7', fetchImpl: fetchFor({}), onUnclear });
    assert.deepEqual(why, []);
    await findPrebuilt({ version: '9.8.7', fetchImpl: async () => new Response(null, { status: 403 }), onUnclear });
    assert.deepEqual(why, ['GitHub answered 403']);
  });
});

describe('fetchPrebuiltApp', () => {
  const version = '9.8.7';
  const here = { version, platform: 'linux', arch: 'x64', nodeVersion: 'v22.1.0', logger: quiet, env: {} };
  const anyUrl = prebuiltAssetUrl({ version, target: 'any', tag: `platform-v${version}` });

  test('downloads, verifies the checksum, extracts with the manifest at the app root', async () => {
    const { bytes, sha256 } = await makeArchive();
    const baseDir = tempDir();
    const fetchImpl = fetchFor({ [anyUrl]: bytes, [`${anyUrl}.sha256`]: `${sha256}  dashclaw-server-${version}.tgz\n` });
    const out = await fetchPrebuiltApp({ ...here, baseDir, fetchImpl });
    assert.equal(out.appDir, join(baseDir, 'app', version));
    assert.equal(out.reused, false);
    assert.equal(out.manifest.version, version);
    assert.equal(out.bytes, bytes.length);
    assert.ok(existsSync(join(out.appDir, PREBUILT_MANIFEST)));
    assert.ok(existsSync(join(out.appDir, 'dashclaw-server.js')));
    assert.equal(JSON.parse(readFileSync(join(out.appDir, 'package.json'), 'utf8')).version, version);
  });

  // Found on the first walk of a real release: the signed link behind a release
  // asset answered 401 to HEAD and 200 to GET, and every install built from source.
  test('a network that refuses HEAD still gets the bundle', async () => {
    const { bytes, sha256 } = await makeArchive();
    const serve = fetchFor({ [anyUrl]: bytes, [`${anyUrl}.sha256`]: sha256 });
    const fetchImpl = async (url, opts = {}) => (opts.method === 'HEAD' ? new Response(null, { status: 401 }) : serve(url, opts));
    const out = await fetchPrebuiltApp({ ...here, baseDir: tempDir(), fetchImpl });
    assert.equal(out?.manifest.version, version);
  });

  test('says why when GitHub cannot be asked, because the build that follows is slow', async () => {
    const notes = [];
    const fetchImpl = async () => new Response(null, { status: 401 });
    const out = await fetchPrebuiltApp({ ...here, baseDir: tempDir(), fetchImpl, logger: { error: (m) => notes.push(m) } });
    assert.equal(out, null);
    assert.match(notes.join('\n'), /GitHub answered 401.*Building from source instead/);
  });

  test('a second run reuses the extracted bundle without touching the network', async () => {
    const { bytes, sha256 } = await makeArchive();
    const baseDir = tempDir();
    await fetchPrebuiltApp({ ...here, baseDir, fetchImpl: fetchFor({ [anyUrl]: bytes, [`${anyUrl}.sha256`]: sha256 }) });
    const offline = async () => { throw new Error('network must not be used'); };
    const again = await fetchPrebuiltApp({ ...here, baseDir, fetchImpl: offline });
    assert.equal(again.reused, true);
    assert.equal(again.manifest.version, version);
  });

  test('a checksum mismatch falls back to source and leaves nothing behind', async () => {
    const { bytes } = await makeArchive();
    const baseDir = tempDir();
    const notes = [];
    const fetchImpl = fetchFor({ [anyUrl]: bytes, [`${anyUrl}.sha256`]: `${'0'.repeat(64)}  x\n` });
    const out = await fetchPrebuiltApp({ ...here, baseDir, fetchImpl, logger: { error: (m) => notes.push(m) } });
    assert.equal(out, null);
    assert.ok(!existsSync(join(baseDir, 'app', version)), 'a rejected bundle must not look like an installed app');
    assert.match(notes.join('\n'), /checksum mismatch/);
    assert.match(notes.join('\n'), /Building from source instead/);
  });

  test('a missing checksum file is not trusted', async () => {
    const { bytes } = await makeArchive();
    const baseDir = tempDir();
    const out = await fetchPrebuiltApp({ ...here, baseDir, fetchImpl: fetchFor({ [anyUrl]: bytes }) });
    assert.equal(out, null);
    assert.ok(!existsSync(join(baseDir, 'app', version)));
  });

  test('a truncated archive falls back to source', async () => {
    const { bytes } = await makeArchive();
    const cut = bytes.subarray(0, Math.floor(bytes.length / 2));
    const baseDir = tempDir();
    const sha = createHash('sha256').update(cut).digest('hex');
    const out = await fetchPrebuiltApp({ ...here, baseDir, fetchImpl: fetchFor({ [anyUrl]: cut, [`${anyUrl}.sha256`]: sha }) });
    assert.equal(out, null);
    assert.ok(!existsSync(join(baseDir, 'app', version)));
  });

  test('a bundle that does not fit this machine is not kept', async () => {
    const { bytes, sha256 } = await makeArchive(manifestFor({ node: '>=99.0.0' }));
    const baseDir = tempDir();
    const out = await fetchPrebuiltApp({ ...here, baseDir, fetchImpl: fetchFor({ [anyUrl]: bytes, [`${anyUrl}.sha256`]: sha256 }) });
    assert.equal(out, null);
    assert.ok(!existsSync(join(baseDir, 'app', version)));
  });

  test('only checksum files are asked for when no bundle is published, and nothing is said', async () => {
    const calls = [];
    const notes = [];
    const out = await fetchPrebuiltApp({
      ...here, baseDir: tempDir(), fetchImpl: fetchFor({}, calls), logger: { error: (m) => notes.push(m) },
    });
    assert.equal(out, null);
    assert.ok(calls.every((c) => c.url.endsWith('.sha256')));
    assert.deepEqual(notes, []);
  });

  test('opt-outs: DASHCLAW_NO_PREBUILT, an app tarball override, a source dir', async () => {
    const boom = async () => { throw new Error('network must not be used'); };
    const baseDir = tempDir();
    assert.equal(await fetchPrebuiltApp({ ...here, baseDir, fetchImpl: boom, env: { DASHCLAW_NO_PREBUILT: '1' } }), null);
    assert.equal(await fetchPrebuiltApp({ ...here, baseDir, fetchImpl: boom, env: { DASHCLAW_APP_TARBALL: '/tmp/app.tgz' } }), null);
    assert.equal(await fetchPrebuiltApp({ ...here, baseDir, fetchImpl: boom, version: 'source' }), null);
  });

  test('a source tree already extracted for this version is left alone', async () => {
    const baseDir = tempDir();
    const target = join(baseDir, 'app', version);
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'package.json'), JSON.stringify({ version }));
    const boom = async () => { throw new Error('network must not be used'); };
    assert.equal(await fetchPrebuiltApp({ ...here, baseDir, fetchImpl: boom }), null);
    assert.ok(existsSync(join(target, 'package.json')));
  });

  test('a folder that already holds .env.local is never extracted over', async () => {
    const { bytes, sha256 } = await makeArchive();
    const baseDir = tempDir();
    const target = join(baseDir, 'app', version);
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, '.env.local'), 'DASHCLAW_API_KEY=oc_live_keep\n');
    const out = await fetchPrebuiltApp({ ...here, baseDir, fetchImpl: fetchFor({ [anyUrl]: bytes, [`${anyUrl}.sha256`]: sha256 }) });
    assert.equal(out, null);
    assert.equal(readFileSync(join(target, '.env.local'), 'utf8'), 'DASHCLAW_API_KEY=oc_live_keep\n');
  });

  test('an installed bundle that no longer fits this machine is reported, not deleted', async () => {
    const baseDir = tempDir();
    const target = writeBundleDir(join(baseDir, 'app', version), manifestFor({ platform: 'darwin', arch: 'arm64' }));
    await assert.rejects(
      fetchPrebuiltApp({ ...here, baseDir, fetchImpl: fetchFor({}) }),
      /cannot run here: the bundle was built for darwin-arm64/,
    );
    assert.ok(existsSync(join(target, PREBUILT_MANIFEST)));
  });
});
