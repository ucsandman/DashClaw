#!/usr/bin/env node
// A forward proxy for the "behind a company proxy" farm cells.
//
// Those cells run on a Docker network with no route out (`--internal`). The
// only way to the internet is this proxy, reached through HTTPS_PROXY, which
// is the situation of a laptop on a corporate network. Tools that honour
// HTTPS_PROXY (npm) work. Code that opens its own connections (plain Node
// fetch) fails, and that is what the cell is there to show.
//
// It tunnels CONNECT only. When this machine itself reaches the internet
// through a proxy (HTTPS_PROXY is set here), every tunnel is chained through
// that proxy, so nothing goes around it. Otherwise it connects directly.
//
// Usage:
//   node scripts/farm/forward-proxy.mjs <listen-host> <listen-port>

import http from 'node:http';
import net from 'node:net';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * @param {object} opts
 * @param {string} opts.host            interface to listen on
 * @param {number} opts.port            0 picks a free port
 * @param {string|null} [opts.upstream] proxy to chain through (default: this machine's HTTPS_PROXY)
 * @param {(line: string) => void} [opts.log]
 * @returns {Promise<{ port: number, tunnels: string[], close: () => Promise<void> }>}
 */
/**
 * Call before listening. Returns a close() that also cuts open connections: a
 * container that is gone can leave its tunnels open for ever, server.close()
 * waits for each of them, and closeAllConnections() does not know tunnels.
 */
export function closerFor(server) {
  const open = new Set();
  server.on('connection', (socket) => {
    open.add(socket);
    socket.on('close', () => open.delete(socket));
  });
  return () => new Promise((done) => {
    server.close(() => done());
    for (const socket of open) socket.destroy();
  });
}

export async function startForwardProxy({
  host,
  port = 0,
  upstream = process.env.HTTPS_PROXY || process.env.https_proxy || null,
  log = () => {},
}) {
  const upstreamUrl = upstream ? new URL(upstream) : null;
  const tunnels = [];

  const server = http.createServer((req, res) => {
    res.writeHead(405, { 'content-type': 'text/plain' });
    res.end('this proxy only tunnels CONNECT\n');
  });

  const close = closerFor(server);

  server.on('connect', (req, client, head) => {
    const target = req.url;
    tunnels.push(target);
    log(`CONNECT ${target}`);
    client.on('error', () => {});

    if (!upstreamUrl) {
      const [targetHost, targetPort] = target.split(':');
      const direct = net.connect(Number(targetPort || 443), targetHost, () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head?.length) direct.write(head);
        direct.pipe(client);
        client.pipe(direct);
      });
      direct.on('error', (err) => {
        log(`  connect failed: ${err.code || err.message}`);
        client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      });
      client.on('close', () => direct.destroy());
      return;
    }

    const up = net.connect(Number(upstreamUrl.port || 80), upstreamUrl.hostname, () => {
      const auth = upstreamUrl.username
        ? `Proxy-Authorization: Basic ${Buffer.from(`${decodeURIComponent(upstreamUrl.username)}:${decodeURIComponent(upstreamUrl.password)}`).toString('base64')}\r\n`
        : '';
      up.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth}\r\n`);
    });
    let buffered = Buffer.alloc(0);
    const onData = (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      const end = buffered.indexOf('\r\n\r\n');
      if (end === -1) return;
      up.off('data', onData);
      const status = buffered.subarray(0, buffered.indexOf('\r\n')).toString();
      if (!/ 200 /.test(status)) {
        log(`  upstream refused: ${status}`);
        client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
        up.destroy();
        return;
      }
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      const rest = buffered.subarray(end + 4);
      if (rest.length) client.write(rest);
      if (head?.length) up.write(head);
      up.pipe(client);
      client.pipe(up);
    };
    up.on('data', onData);
    up.on('error', () => client.destroy());
    client.on('close', () => up.destroy());
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, host, resolveListen);
  });
  return {
    port: server.address().port,
    tunnels,
    close,
  };
}

async function main() {
  const [host, port] = process.argv.slice(2);
  if (!host || !port) {
    console.error('usage: node scripts/farm/forward-proxy.mjs <listen-host> <listen-port>');
    process.exit(2);
  }
  const proxy = await startForwardProxy({ host, port: Number(port), log: (line) => console.log(line) });
  console.log(`proxy listening on ${host}:${proxy.port}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
