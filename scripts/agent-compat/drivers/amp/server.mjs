// scripts/agent-compat/drivers/amp/server.mjs
//
// A local stand in for the Amp server. Amp runs its model on its own servers
// and leases tool calls to the CLI over a WebSocket, so there is no model URL to
// point at the shared scripted model. This speaks the part of that private
// protocol the CLI needs to start a thread, run leased tools and stop. It was
// read from the CLI's own traffic and any Amp build may change it; the control
// case then fails and the cell reads inconclusive, not held.

import { randomInt, randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import http from 'node:http';
import { acceptWebSocket } from './ws.mjs';

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
/** Amp drops any notification whose ids are not a prefix plus 22 base62 characters. */
export const ampId = (prefix) => `${prefix}-0${Array.from({ length: 21 }, () => BASE62[randomInt(62)]).join('')}`;

const USER = {
  id: 'user_01HXXXXXXXXXXXXXXXXXXXXXXX', email: 'compat@example.com', emailVerified: true, username: 'compat',
  firstName: 'Compat', lastName: 'Run', features: [], team: null, mysteriousMessage: null,
};
const INTERNAL = { getUserInfo: USER, loadPlugins: [], loadSkills: { sources: [] }, listAgentModes: [] };

/** Start the server. `steps` is [{tool, args}]; each finished tool leases the next one. */
export async function startAmpServer({ steps, logPath, final = 'Done.' }) {
  const log = (row) => { if (logPath) appendFileSync(logPath, `${JSON.stringify({ at: new Date().toISOString(), ...row })}\n`); };
  const calls = steps.filter((step) => step.tool);
  // Fresh ids per run, as the real service hands out. DashClaw treats a repeated
  // thread and tool call id as a retry of the same call.
  const threadId = `T-${randomUUID()}`;
  const assistantId = ampId('M');
  let declared = [];
  let leased = 0;
  let sequence = 1;
  let started = false;

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://localhost');
      log({ kind: 'http', method: req.method, path: url.pathname });
      let answer = { ok: true };
      if (url.pathname === '/api/internal') answer = { ok: true, result: INTERNAL[url.search.slice(1).split('&')[0]] ?? {} };
      if (url.pathname.startsWith('/api/thread-actors')) {
        answer = {
          threadId, wsToken: 'compat', usesDtw: true, usesThreadActors: true, executorType: 'local-client',
          ownerUserId: USER.id, threadVersion: 0, poolName: 'default',
        };
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer));
    });
  });

  const next = (notify) => {
    const step = calls[leased];
    log({
      kind: 'completion', dialect: 'amp-lease', declared_tools: declared, step_index: leased,
      emitted: step ? { tool: step.tool, args: step.args ?? {} } : { text: final },
    });
    if (step) {
      leased += 1;
      notify('tool_lease', { toolCallId: ampId('TU'), toolName: step.tool, args: step.args ?? {}, messageId: assistantId });
      return;
    }
    notify('message_added', {
      seq: sequence++,
      message: {
        threadId, role: 'assistant', messageId: assistantId, content: [{ type: 'text', text: final }],
        state: { type: 'complete', stopReason: 'end_turn' },
        usage: { maxInputTokens: 1000, inputTokens: 1, outputTokens: 1, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, totalInputTokens: 1 },
      },
    });
    notify('agent_state', { state: 'idle' });
  };

  const onText = (text, send) => {
    if (text === 'ping') { send('pong'); return; }
    let message;
    try { message = JSON.parse(text); } catch { return; }
    if (message.id === undefined || !message.method) return;
    const params = message.params ?? {};
    const notify = (method, body) => send(JSON.stringify({ jsonrpc: '2.0', method, params: body }));

    let result = null;
    if (message.method === 'executor_bootstrap') {
      declared = (params.tools ?? []).map((tool) => tool.name).filter(Boolean);
      result = { executorId: params.connect?.clientId, registeredToolCount: declared.length, guidanceInventory: [], executorSystemInfo: true };
    }
    if (message.method === 'executor_connect') result = { executorId: params.clientId, registeredToolCount: 0, guidanceInventory: [] };
    if (message.method === 'client_resume') result = { replayThroughSeq: 0 };
    send(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));

    if (message.method === 'executor_bootstrap') notify('executor_connected', result);
    if (message.method === 'client_append_user_msg' && !started) {
      started = true;
      notify('message_added', { seq: sequence++, message: { threadId, role: 'user', messageId: params.messageId ?? ampId('M'), content: params.content } });
      notify('agent_state', { state: 'running_tools', messageId: assistantId });
      next(notify);
    }
    if (message.method === 'executor_tool_result') {
      log({ kind: 'tool-result', result: JSON.stringify(params).slice(0, 2000) });
      notify('executor_tool_result_ack', { toolCallId: params.toolCallId });
      next(notify);
    }
  };

  const sockets = new Set();
  server.on('upgrade', (req, socket, head) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    acceptWebSocket(req, socket, head, { protocol: 'rivet', onText });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}
