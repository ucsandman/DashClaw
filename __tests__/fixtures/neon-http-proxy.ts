/**
 * A stand-in for Neon's SQL-over-HTTP proxy, so tests can run the REAL
 * `@neondatabase/serverless` driver against a plain Postgres.
 *
 * What matters here is how a bound value reaches the server. Neon's driver
 * turns every parameter into text on the client, the proxy binds that text
 * with the type the server inferred, and rows come back as raw text that the
 * driver parses. postgres.js instead re-serializes a parameter once it learns
 * the server's type, which is where JSON gets encoded twice. This proxy keeps
 * the Neon behaviour: every serializer below is the identity.
 *
 * It is not Neon. It covers one query per request, which is all that the
 * tagged template and `.query()` send.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import postgres from 'postgres';

const asIs = (oid: number, from: number[]) => ({
  to: oid,
  from,
  serialize: (x: unknown) => x,
  parse: (x: unknown) => x,
});

export async function startNeonHttpProxy(databaseUrl: string): Promise<{
  endpoint: string;
  close: () => Promise<void>;
}> {
  const db = postgres(databaseUrl, {
    max: 4,
    fetch_types: false,
    types: {
      json: asIs(114, [114, 3802]),
      boolean: asIs(16, [16]),
      date: asIs(1184, [1082, 1114, 1184]),
      bytea: asIs(17, [17]),
    } as never,
  });

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', async () => {
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      try {
        const { query, params } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const result = await db.unsafe(query, params ?? []).raw();
        const columns = ((result as unknown as { columns?: Array<{ name: string; type: number }> }).columns) ?? [];
        send(200, {
          command: result.command,
          rowCount: result.count,
          rowAsArray: true,
          fields: columns.map((c) => ({ name: c.name, dataTypeID: c.type })),
          rows: (result as unknown as Array<Array<Buffer | null>>).map((row) =>
            row.map((cell) => (cell === null ? null : cell.toString('utf8')))),
        });
      } catch (err) {
        const e = err as { message?: string; code?: string };
        send(400, { message: e.message, code: e.code });
      }
    });
  });

  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address() as AddressInfo;
  return {
    endpoint: `http://127.0.0.1:${port}/sql`,
    close: async () => {
      await new Promise((resolve) => { server.close(resolve); });
      await db.end({ timeout: 5 });
    },
  };
}
