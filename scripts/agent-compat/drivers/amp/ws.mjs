// scripts/agent-compat/drivers/amp/ws.mjs
//
// The server half of RFC 6455, just enough for one local client. Hand written
// because this repo adds no dependency for a test stand in.

import { createHash } from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OP = { CONTINUE: 0, TEXT: 1, CLOSE: 8, PING: 9, PONG: 10 };

export function encodeFrame(opcode, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload));
  let head;
  if (body.length < 126) head = Buffer.from([0x80 | opcode, body.length]);
  else if (body.length < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x80 | opcode;
    head[1] = 126;
    head.writeUInt16BE(body.length, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | opcode;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(body.length), 2);
  }
  return Buffer.concat([head, body]);
}

/** Take one frame off the front of `buffer`, or return null when it is incomplete. */
export function decodeFrame(buffer) {
  if (buffer.length < 2) return null;
  let length = buffer[1] & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (buffer.length < 4) return null;
    length = buffer.readUInt16BE(2);
    offset = 4;
  } else if (length === 127) {
    if (buffer.length < 10) return null;
    length = Number(buffer.readBigUInt64BE(2));
    offset = 10;
  }
  const masked = (buffer[1] & 0x80) !== 0;
  const start = offset + (masked ? 4 : 0);
  if (buffer.length < start + length) return null;
  const payload = Buffer.from(buffer.subarray(start, start + length));
  if (masked) {
    const mask = buffer.subarray(offset, offset + 4);
    for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
  }
  return { fin: (buffer[0] & 0x80) !== 0, opcode: buffer[0] & 0x0f, payload, rest: buffer.subarray(start + length) };
}

/** Finish an HTTP upgrade. Calls `onText(text, send)` per message. */
export function acceptWebSocket(req, socket, head, { protocol, onText }) {
  const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + GUID).digest('base64');
  const offered = String(req.headers['sec-websocket-protocol'] ?? '').split(',').map((p) => p.trim()).filter(Boolean);
  const chosen = offered.includes(protocol) ? protocol : offered[0];
  socket.write([
    'HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`, ...(chosen ? [`Sec-WebSocket-Protocol: ${chosen}`] : []), '', '',
  ].join('\r\n'));

  const send = (text) => { if (!socket.destroyed) socket.write(encodeFrame(OP.TEXT, text)); };
  let pending = head?.length ? Buffer.from(head) : Buffer.alloc(0);
  let parts = [];
  const drain = () => {
    for (let frame = decodeFrame(pending); frame; frame = decodeFrame(pending)) {
      pending = frame.rest;
      if (frame.opcode === OP.CLOSE) { socket.end(encodeFrame(OP.CLOSE, frame.payload)); return; }
      if (frame.opcode === OP.PING) { socket.write(encodeFrame(OP.PONG, frame.payload)); continue; }
      if (frame.opcode === OP.PONG) continue;
      parts.push(frame.payload);
      if (frame.fin) {
        const text = Buffer.concat(parts).toString('utf8');
        parts = [];
        onText(text, send);
      }
    }
  };
  socket.on('data', (chunk) => { pending = Buffer.concat([pending, chunk]); drain(); });
  socket.on('error', () => socket.destroy());
  drain();
}
