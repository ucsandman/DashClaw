// scripts/agent-compat/drivers/windsurf/model.mjs
//
// A scripted stand in for the service behind the real `devin` program. Devin
// CLI has no setting for an OpenAI or Anthropic style endpoint: it talks
// Connect and protobuf to its vendor. This server answers the handful of calls
// one headless prompt makes, on localhost, with no account.
//
// The wire format is private to the vendor and may change in any release. When
// it does, the control case fails (nothing gets written), so the cell reads
// "inconclusive" and can never read "held". Only the few field numbers used
// here are encoded, by hand; no vendor schema is stored in this repository.
//
// Field numbers, observed on devin 3000.18.13:
//   GetCliModelConfigsResponse  1 repeated config { 1 label, 11 recommended,
//                               18 max tokens, 22 model id, 23 { 17 model id } }
//   GetChatMessageRequest       3 repeated message { 7 tool call id }
//                               10 repeated tool { 1 name }
//   GetChatMessageResponse      1 message id, 3 text, 5 stop reason,
//                               6 tool call { 1 id, 2 name, 3 arguments JSON }

import { appendFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { gunzipSync } from 'node:zlib';

const MODEL_ID = 'swe-1-6';
const STOP_REASON = { stop: 2, toolCall: 10 };
const WIRE = { varint: 0, fixed64: 1, bytes: 2, fixed32: 5 };

// ---------------------------------------------------------------- protobuf --

function varint(value) {
  const out = [];
  let rest = value;
  while (rest > 127) { out.push((rest % 128) | 128); rest = Math.floor(rest / 128); }
  out.push(rest);
  return Buffer.from(out);
}
export const intField = (number, value) => Buffer.concat([varint(number * 8 + WIRE.varint), varint(value)]);
export function bytesField(number, value) {
  const body = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8');
  return Buffer.concat([varint(number * 8 + WIRE.bytes), varint(body.length), body]);
}

/** The length delimited fields of one message, as [{ number, value: Buffer }]. */
export function readFields(buffer) {
  const fields = [];
  let at = 0;
  const next = () => {
    let value = 0;
    let scale = 1;
    for (;;) {
      if (at >= buffer.length) throw new Error('truncated protobuf message');
      const byte = buffer[at++];
      value += (byte & 127) * scale;
      if (byte < 128) return value;
      scale *= 128;
    }
  };
  while (at < buffer.length) {
    const key = next();
    const wire = key % 8;
    if (wire === WIRE.varint) next();
    else if (wire === WIRE.fixed64) at += 8;
    else if (wire === WIRE.fixed32) at += 4;
    else if (wire === WIRE.bytes) {
      const length = next();
      if (at + length > buffer.length) throw new Error('truncated protobuf field');
      fields.push({ number: Math.floor(key / 8), value: buffer.subarray(at, at + length) });
      at += length;
    } else throw new Error(`unsupported protobuf wire type ${wire}`);
  }
  return fields;
}

// ----------------------------------------------------------------- framing --

/** Connect streaming frame: one flag byte, a big endian length, the payload. */
export function frame(flag, payload) {
  const head = Buffer.alloc(5);
  head.writeUInt8(flag, 0);
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
}

export function firstFrame(body) {
  const payload = body.subarray(5, 5 + body.readUInt32BE(1));
  return body[0] & 1 ? gunzipSync(payload) : payload;
}

// ---------------------------------------------------------------- messages --

export function modelConfigs() {
  return bytesField(1, Buffer.concat([
    bytesField(1, 'Scripted'),
    intField(11, 1),
    intField(18, 200_000),
    bytesField(22, MODEL_ID),
    bytesField(23, bytesField(17, MODEL_ID)),
  ]));
}

/** What the program declared and how many tool results it has sent back. */
export function readChatRequest(message) {
  const fields = readFields(message);
  const declaredTools = fields.filter((f) => f.number === 10)
    .map((f) => readFields(f.value).find((t) => t.number === 1)?.value.toString('utf8')).filter(Boolean);
  const toolResults = fields.filter((f) => f.number === 3)
    .filter((f) => readFields(f.value).some((m) => m.number === 7 && m.value.length > 0)).length;
  return { declaredTools, toolResults };
}

export function chatReply(move) {
  const parts = [bytesField(1, randomUUID())];
  if (move.tool) {
    parts.push(intField(5, STOP_REASON.toolCall), bytesField(6, Buffer.concat([
      bytesField(1, `call_${randomUUID().replace(/-/g, '').slice(0, 24)}`),
      bytesField(2, move.tool),
      bytesField(3, JSON.stringify(move.args ?? {})),
    ])));
  } else {
    parts.push(bytesField(3, move.text), intField(5, STOP_REASON.stop));
  }
  return Buffer.concat([frame(0, Buffer.concat(parts)), frame(2, Buffer.from('{}'))]);
}

// ------------------------------------------------------------------ server --

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  return req.headers['content-encoding'] === 'gzip' ? gunzipSync(body) : body;
}

/**
 * @param {{ steps: Array<{ tool: string, args: object }>, logPath: string, final?: string }} opts
 * @returns {Promise<{ url: string, close(): Promise<void> }>}
 */
export async function startModel({ steps, logPath, final = 'Done.' }) {
  const log = (entry) => appendFileSync(logPath, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
  const send = (res, status, type, body) => {
    res.writeHead(status, { 'content-type': type, 'content-length': body.length });
    res.end(body);
  };

  const server = createServer(async (req, res) => {
    try {
      const body = await readBody(req);
      const method = new URL(req.url, 'http://localhost').pathname.split('/').pop();
      if (req.method !== 'POST') return send(res, 404, 'application/json', Buffer.from('{}'));
      if (method === 'GetCliModelConfigs') return send(res, 200, 'application/proto', modelConfigs());
      if (method !== 'GetChatMessage') {
        // An empty message is a valid answer to every other call it makes.
        log({ kind: 'other', method });
        return send(res, 200, 'application/proto', Buffer.alloc(0));
      }
      const { declaredTools, toolResults } = readChatRequest(firstFrame(body));
      // A request without tools is a side request (a session title). It must
      // not use up a step.
      const step = declaredTools.length > 0 ? steps[toolResults] : null;
      const move = step ? { tool: step.tool, args: step.args } : { text: final };
      log({ kind: 'completion', declared_tools: declaredTools, tool_results: toolResults, emitted: move });
      return send(res, 200, 'application/connect+proto', chatReply(move));
    } catch (err) {
      log({ kind: 'error', message: err.message });
      return send(res, 500, 'application/json', Buffer.from('{}'));
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections?.(); }),
  };
}
