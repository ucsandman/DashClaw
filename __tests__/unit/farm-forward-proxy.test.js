import net from 'node:net';
import { describe, expect, it } from 'vitest';
import { startForwardProxy } from '../../scripts/farm/forward-proxy.mjs';

const listen = (server) => new Promise((done) => server.listen(0, '127.0.0.1', () => done(server.address().port)));

describe('the farm forward proxy', () => {
  // A finished farm run once hung for minutes here: a container that is gone
  // leaves its tunnel open, and close() waited for it.
  it('closes while a tunnel is still open', async () => {
    const held = [];
    const target = net.createServer((socket) => { held.push(socket); socket.on('error', () => {}); });
    const targetPort = await listen(target);
    const proxy = await startForwardProxy({ host: '127.0.0.1', upstream: null });
    const client = net.connect(proxy.port, '127.0.0.1');
    client.on('error', () => {});
    client.write(`CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\nHost: x\r\n\r\n`);
    const answer = await new Promise((done) => client.once('data', (chunk) => done(String(chunk))));
    expect(answer).toContain('200 Connection Established');

    const late = new Promise((done) => setTimeout(() => done('still waiting'), 2000));
    expect(await Promise.race([proxy.close().then(() => 'closed'), late])).toBe('closed');

    client.destroy();
    for (const socket of held) socket.destroy();
    target.close();
  });
});
