/**
 * Loopback stand in for Neon's HTTP query endpoint (POST /sql), answered from a
 * plain local Postgres. The hosted middleware can only reach its database over
 * that endpoint, so this is what lets the hosted path run on one machine.
 *
 * Only ever bound to 127.0.0.1. The server under test is pointed here by
 * hosted-local-preload.cjs.
 */
import http from 'node:http';
import postgres from 'postgres';

// The whole address, not just its start: a second "@" or a second host would
// send the drill's writes to another machine.
export const LOOPBACK_POSTGRES = /^postgres(ql)?:\/\/[^@/?#]*@(127\.0\.0\.1|localhost)(:\d+)?\/[^@?#]*$/;

const identity = (x) => x;
// Neon's driver has already turned every parameter into wire text. The local
// client must pass that text on as it is, or booleans and JSON arrive mangled.
const WIRE_TEXT = {
  wire: {
    to: 25,
    from: [16, 17, 20, 21, 23, 25, 114, 700, 701, 1082, 1114, 1184, 1700, 3802],
    serialize: identity,
    parse: identity,
  },
};

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function neonResult(rows) {
  return {
    command: rows.command,
    rowCount: rows.count ?? rows.length,
    rowAsArray: true,
    fields: (rows.columns || []).map((c) => ({ name: c.name, dataTypeID: c.type })),
    rows: Array.from(rows, (row) => Array.from(row, (v) => (v === null ? null : Buffer.from(v).toString('utf8')))),
  };
}

export async function startStandin({ port, databaseUrl }) {
  if (!LOOPBACK_POSTGRES.test(databaseUrl)) {
    throw new Error('the stand in only serves a loopback Postgres');
  }
  const db = postgres(databaseUrl, { max: 10, types: WIRE_TEXT, onnotice: () => {} });

  const server = http.createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const text = await readBody(req);
    if (req.url !== '/sql') return send(404, { message: 'not found' });
    try {
      const body = JSON.parse(text);
      if (Array.isArray(body.queries)) {
        const results = await db.begin(async (tx) => {
          const out = [];
          for (const q of body.queries) out.push(neonResult(await tx.unsafe(q.query, q.params || []).raw()));
          return out;
        });
        return send(200, { results });
      }
      return send(200, neonResult(await db.unsafe(body.query, body.params || []).raw()));
    } catch (err) {
      return send(400, {
        message: err.message, code: err.code, severity: err.severity, detail: err.detail,
        hint: err.hint, position: err.position, constraint: err.constraint_name, table: err.table_name, column: err.column_name,
      });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    async stop() {
      await new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); });
      await db.end({ timeout: 5 });
    },
  };
}
