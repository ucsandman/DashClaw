#!/usr/bin/env node
// A small local npm registry for the install farm.
//
// A fresh machine has to run the LITERAL README command (`npx dashclaw up`)
// against code that is not published yet. Pointing npm at this registry
// (npm_config_registry) does that without touching the command:
//
//   * `dashclaw`, `@dashclaw/cli` and `@dashclaw/openclaw-plugin` answer with
//     the upstream packument MERGED with the candidate tarball packed from the working tree, and `latest`
//     moved to the candidate. Old versions stay resolvable, because the CLI
//     depends on an older `dashclaw` release line.
//   * Every other request is passed through to the upstream registry. Only the
//     tarball addresses change, to this registry's own: npm 12 refuses a
//     package whose tarball is on another host than its registry.
//   * /-/farm/app.tgz serves the candidate app source for DASHCLAW_APP_TARBALL,
//     and /-/farm/app-prebuilt.tgz the prebuilt server bundle when it was packed.
//
// Usage:
//   node scripts/farm/registry.mjs --pack <dir> [--port 3210] [--host 127.0.0.1]
//                                  [--upstream https://registry.npmjs.org] [--log <file>]
//
// <dir> is the output of `node scripts/farm/pack.mjs --out <dir>`.
// Prints `FARM_REGISTRY_READY <url>` once it is listening.

import { createHash } from 'node:crypto';
import { appendFileSync, createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';

const DEFAULT_UPSTREAM = 'https://registry.npmjs.org';
// The only places this registry fetches from: scheme, host and port together.
const ALLOWED_UPSTREAMS = new Set([DEFAULT_UPSTREAM]);
// What npm asks for during install: the abbreviated packument.
const ABBREVIATED = 'application/vnd.npm.install-v1+json';
// Headers that describe the upstream connection, not the payload.
const HOP_HEADERS = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive']);

function digest(path, algorithm, encoding) {
  return createHash(algorithm).update(readFileSync(path)).digest(encoding);
}

/** Loads the candidate artifacts and what the registry needs to describe them. */
export function loadCandidate(packDir) {
  const dir = resolve(packDir);
  const manifestPath = join(dir, 'manifest.json');
  if (!existsSync(manifestPath)) {
    throw new Error(`${manifestPath} not found. Run: node scripts/farm/pack.mjs --out ${dir}`);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const packages = new Map();
  for (const [key, file] of [['cli', 'cli.tgz'], ['sdk', 'sdk.tgz'], ['openclaw', 'openclaw.tgz']]) {
    const path = join(dir, file);
    if (!existsSync(path)) throw new Error(`${path} not found.`);
    const pkg = manifest[key].packageJson;
    packages.set(pkg.name, {
      file,
      path,
      pkg,
      integrity: `sha512-${digest(path, 'sha512', 'base64')}`,
      shasum: digest(path, 'sha1', 'hex'),
    });
  }
  const appPath = join(dir, 'app.tgz');
  if (!existsSync(appPath)) throw new Error(`${appPath} not found.`);
  const prebuiltPath = join(dir, 'app-prebuilt.tgz');
  if (manifest.prebuilt && !existsSync(prebuiltPath)) throw new Error(`${prebuiltPath} not found.`);
  return { dir, manifest, packages, appPath, prebuiltPath: manifest.prebuilt ? prebuiltPath : null };
}

/** The packument entry npm needs to install one candidate version. */
function candidateVersionDoc(candidate, origin) {
  const { pkg } = candidate;
  const doc = { name: pkg.name, version: pkg.version };
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta', 'bin', 'engines', 'os', 'cpu']) {
    if (pkg[field] && Object.keys(pkg[field]).length) doc[field] = pkg[field];
  }
  doc.dist = {
    tarball: `${origin}/-/farm/tarballs/${candidate.file}`,
    integrity: candidate.integrity,
    shasum: candidate.shasum,
  };
  return doc;
}

/**
 * Upstream packument plus the candidate version, with `latest` on the candidate.
 * A package that is not published at all yet gets a packument holding only the
 * candidate.
 */
export function mergePackument(upstream, candidate, origin) {
  const doc = upstream && typeof upstream === 'object'
    ? { ...upstream, versions: { ...(upstream.versions || {}) }, 'dist-tags': { ...(upstream['dist-tags'] || {}) } }
    : { name: candidate.pkg.name, versions: {}, 'dist-tags': {} };
  const replaced = Boolean(doc.versions[candidate.pkg.version]);
  doc.versions[candidate.pkg.version] = candidateVersionDoc(candidate, origin);
  doc['dist-tags'].latest = candidate.pkg.version;
  doc.modified = new Date().toISOString();
  return { doc, replaced };
}

/** The path of a package on a registry. A scoped name stays one segment: @a/b is /%40a%2Fb. */
export function packumentPath(name) {
  return `/${encodeURIComponent(name)}`;
}

/** The address of a path on the upstream registry. Throws when it is anywhere else. */
export function upstreamUrl(upstreamBase, path) {
  const url = URL.canParse(upstreamBase + path) ? new URL(upstreamBase + path) : null;
  if (!url || !ALLOWED_UPSTREAMS.has(url.origin)) {
    // Host only: the address may hold a password.
    throw new Error(`the farm registry only fetches from ${[...ALLOWED_UPSTREAMS].join(', ')}, not from ${url ? `${url.protocol}//${url.host}` : 'an address that cannot be read'}`);
  }
  return url.href;
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

function sendFile(res, path, contentType, method) {
  const { size } = statSync(path);
  res.writeHead(200, { 'content-type': contentType, 'content-length': size });
  if (method === 'HEAD') {
    res.end();
    return;
  }
  createReadStream(path).pipe(res);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

/**
 * Starts the registry.
 *
 * @param {object} opts
 * @param {string} opts.packDir       output of pack.mjs
 * @param {number} [opts.port]        0 picks a free port
 * @param {string} [opts.host]        interface to bind
 * @param {string} [opts.upstream]    registry to merge with and pass through to, one of ALLOWED_UPSTREAMS
 * @param {string} [opts.logFile]     append one line per request here
 * @param {typeof fetch} [opts.fetchImpl]
 * @returns {Promise<{ url: string, port: number, host: string, stats: object, close: () => Promise<void> }>}
 */
export async function startRegistry({
  packDir,
  port = 0,
  host = '127.0.0.1',
  upstream = DEFAULT_UPSTREAM,
  logFile = null,
  fetchImpl = fetch,
}) {
  const candidate = loadCandidate(packDir);
  const upstreamBase = upstream.replace(/\/+$/, '');
  upstreamUrl(upstreamBase, '/');
  const stats = { candidate: 0, passthrough: 0, app: 0, errors: 0 };
  // Upstream packuments for the two candidate packages barely change during a
  // run and are asked for by every cell, so they are kept for a minute.
  const packumentCache = new Map();

  const log = (line) => {
    if (!logFile) return;
    try {
      appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);
    } catch {
      // Logging must never take a request down.
    }
  };

  async function upstreamPackument(name) {
    const hit = packumentCache.get(name);
    if (hit && Date.now() - hit.at < 60_000) return hit.doc;
    const res = await fetchImpl(upstreamUrl(upstreamBase, packumentPath(name)), {
      headers: { accept: ABBREVIATED, 'user-agent': 'dashclaw-farm-registry' },
    });
    let doc = null;
    if (res.ok) doc = await res.json();
    else if (res.status !== 404) throw new Error(`upstream answered ${res.status} for ${name}`);
    packumentCache.set(name, { at: Date.now(), doc });
    return doc;
  }

  /** Tarball addresses of the upstream registry, moved to this one. */
  const ownTarballs = (json, origin) => json.replaceAll(`"tarball":"${upstreamBase}/`, `"tarball":"${origin}/`);

  async function passthrough(req, res, origin) {
    const headers = { 'user-agent': 'dashclaw-farm-registry' };
    for (const name of ['accept', 'if-none-match', 'if-modified-since', 'content-type', 'content-encoding']) {
      if (req.headers[name]) headers[name] = req.headers[name];
    }
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
    const upstreamRes = await fetchImpl(upstreamUrl(upstreamBase, req.url), {
      method: req.method,
      headers,
      body: hasBody ? await readBody(req) : undefined,
      redirect: 'follow',
    });
    const out = {};
    upstreamRes.headers.forEach((value, key) => {
      if (!HOP_HEADERS.has(key)) out[key] = value;
    });
    if (upstreamRes.ok && req.method === 'GET' && /json/.test(out['content-type'] ?? '')) {
      delete out['content-length'];
      res.writeHead(upstreamRes.status, out);
      res.end(ownTarballs(await upstreamRes.text(), origin));
      return;
    }
    res.writeHead(upstreamRes.status, out);
    if (!upstreamRes.body || req.method === 'HEAD') {
      res.end();
      return;
    }
    Readable.fromWeb(upstreamRes.body).on('error', () => res.destroy()).pipe(res);
  }

  const server = http.createServer(async (req, res) => {
    const origin = `http://${req.headers.host || `${host}:${server.address().port}`}`;
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url, origin).pathname);
    } catch {
      sendJson(res, 400, { error: 'bad request path' });
      return;
    }
    try {
      if (pathname === '/-/farm/health') {
        sendJson(res, 200, {
          ok: true,
          upstream: upstreamBase,
          candidate: [...candidate.packages.values()].map((c) => `${c.pkg.name}@${c.pkg.version}`),
          appVersion: candidate.manifest.app.version,
          stats,
        });
        return;
      }
      if (pathname === '/-/farm/manifest.json') {
        sendFile(res, join(candidate.dir, 'manifest.json'), 'application/json', req.method);
        return;
      }
      if (pathname === '/-/farm/app.tgz' || pathname === '/-/farm/app-prebuilt.tgz') {
        const path = pathname === '/-/farm/app.tgz' ? candidate.appPath : candidate.prebuiltPath;
        if (!path) {
          sendJson(res, 404, { error: 'no prebuilt bundle was packed (pack.mjs --app prebuilt)' });
          return;
        }
        stats.app += 1;
        log(`app ${req.method} ${pathname}`);
        sendFile(res, path, 'application/gzip', req.method);
        return;
      }
      const tarball = pathname.match(/^\/-\/farm\/tarballs\/([a-z]+\.tgz)$/);
      if (tarball) {
        const found = [...candidate.packages.values()].find((c) => c.file === tarball[1]);
        if (!found) {
          sendJson(res, 404, { error: 'no such candidate tarball' });
          return;
        }
        stats.candidate += 1;
        log(`tarball ${found.pkg.name}@${found.pkg.version}`);
        sendFile(res, found.path, 'application/octet-stream', req.method);
        return;
      }

      // /<name> is the packument, /<name>/<version-or-tag> one version of it.
      const parts = pathname.slice(1).split('/');
      const name = parts[0].startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
      const rest = parts.slice(parts[0].startsWith('@') ? 2 : 1);
      const found = candidate.packages.get(name);
      if (found && (req.method === 'GET' || req.method === 'HEAD') && rest.length <= 1 && rest[0] !== '-') {
        const { doc, replaced } = mergePackument(await upstreamPackument(found.pkg.name), found, origin);
        for (const v of Object.values(doc.versions)) {
          if (v.dist?.tarball) v.dist = { ...v.dist, tarball: v.dist.tarball.replace(`${upstreamBase}/`, `${origin}/`) };
        }
        stats.candidate += 1;
        log(`packument ${name}${rest[0] ? `/${rest[0]}` : ''} latest=${found.pkg.version}${replaced ? ' (replaces the published build of that version)' : ''}`);
        if (rest.length === 0) {
          sendJson(res, 200, doc);
          return;
        }
        const version = doc['dist-tags'][rest[0]] || rest[0];
        if (!doc.versions[version]) {
          sendJson(res, 404, { error: `version not found: ${rest[0]}` });
          return;
        }
        sendJson(res, 200, doc.versions[version]);
        return;
      }

      stats.passthrough += 1;
      await passthrough(req, res, origin);
    } catch (err) {
      stats.errors += 1;
      log(`error ${req.method} ${req.url} ${err.message}`);
      if (!res.headersSent) sendJson(res, 502, { error: `farm registry: ${err.message}` });
      else res.destroy();
    }
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, host, resolveListen);
  });
  const bound = server.address();
  const shownHost = host === '0.0.0.0' ? '127.0.0.1' : host;
  return {
    url: `http://${shownHost}:${bound.port}`,
    port: bound.port,
    host,
    stats,
    candidate,
    close: () => new Promise((done) => {
      server.closeAllConnections?.();
      server.close(() => done());
    }),
  };
}

function flag(argv, name, fallback = null) {
  const i = argv.indexOf(name);
  return i !== -1 && i + 1 < argv.length ? argv[i + 1] : fallback;
}

async function main() {
  const argv = process.argv.slice(2);
  const packDir = flag(argv, '--pack');
  if (!packDir) {
    console.error('usage: node scripts/farm/registry.mjs --pack <dir> [--port 3210] [--host 127.0.0.1] [--upstream <url>] [--log <file>]');
    process.exit(2);
  }
  const registry = await startRegistry({
    packDir,
    port: Number(flag(argv, '--port', '3210')),
    host: flag(argv, '--host', '127.0.0.1'),
    upstream: flag(argv, '--upstream', DEFAULT_UPSTREAM),
    logFile: flag(argv, '--log'),
  });
  const names = [...registry.candidate.packages.values()].map((c) => `${c.pkg.name}@${c.pkg.version}`).join(', ');
  console.log(`[farm registry] candidate: ${names}; app ${registry.candidate.manifest.app.version}`);
  console.log(`FARM_REGISTRY_READY ${registry.url}`);
  const stop = () => registry.close().then(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(`[farm registry] ${err.message}`);
    process.exit(1);
  });
}
