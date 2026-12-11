/**
 * Floo + DashClaw Governed Deploy Example
 *
 * Puts a real deploy through Floo's remote MCP server behind DashClaw's
 * canonical runGoverned() helper: policy is evaluated (and approval waited
 * for, if policy requires it) before the Floo tool call is made, so a block
 * or a denied approval means the deploy never happens.
 *
 * Floo is a platform agents plug into to build and run production web apps:
 * hosting, Postgres, auth, scheduled jobs, and storage, managed through its
 * remote MCP server at https://api.getfloo.com/mcp (Streamable HTTP).
 * Docs: https://getfloo.com/docs/guides/mcp
 *
 * Run once without FLOO_DEPLOY_TOOL set to list the tools your Floo key can
 * see, then set FLOO_DEPLOY_TOOL (and FLOO_DEPLOY_ARGS, a JSON object) to
 * the deploy tool and arguments for your app and run again.
 */

import { DashClaw } from 'dashclaw';
import dotenv from 'dotenv';
dotenv.config();

const FLOO_MCP_URL = process.env.FLOO_MCP_URL || 'https://api.getfloo.com/mcp';

const claw = new DashClaw({
  baseUrl: process.env.DASHCLAW_BASE_URL || 'http://localhost:3000',
  apiKey: process.env.DASHCLAW_API_KEY,
  agentId: 'floo-deploy-agent',
});

// Each demo run is a distinct logical action (see vercel-ai-governed).
const RUN_ID = `demo-${Date.now()}`;

// ── Minimal Streamable HTTP MCP client (JSON-RPC over fetch) ───────────────

let sessionId = null;
let nextId = 1;

async function mcpRequest(method, params) {
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    authorization: `Bearer ${process.env.FLOO_KEY}`,
  };
  if (sessionId) headers['mcp-session-id'] = sessionId;

  const isNotification = method.startsWith('notifications/');
  const body = { jsonrpc: '2.0', method, params };
  if (!isNotification) body.id = nextId++;

  const res = await fetch(FLOO_MCP_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  sessionId = res.headers.get('mcp-session-id') || sessionId;
  if (isNotification) return null;

  const text = await res.text();
  if (!res.ok) throw new Error(`Floo MCP ${method} failed: HTTP ${res.status} ${text}`);

  // Streamable HTTP servers may answer with JSON or an SSE stream.
  const payload = text.startsWith('event:') || text.includes('\ndata:')
    ? text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).pop()
    : text;
  const message = JSON.parse(payload);
  if (message.error) {
    throw new Error(`Floo MCP ${method} error: ${JSON.stringify(message.error)}`);
  }
  return message.result;
}

async function connectFloo() {
  if (!process.env.FLOO_KEY) {
    throw new Error('FLOO_KEY is required. Set it in .env or the environment.');
  }
  await mcpRequest('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'dashclaw-floo-governed-deploy', version: '1.0.0' },
  });
  await mcpRequest('notifications/initialized', {});
}

// ── Governed deploy ─────────────────────────────────────────────────────────

async function main() {
  console.log('=== Floo + DashClaw Governed Deploy Example ===\n');
  await connectFloo();

  const toolName = process.env.FLOO_DEPLOY_TOOL;
  if (!toolName) {
    const { tools } = await mcpRequest('tools/list', {});
    console.log('Tools available to your Floo key:');
    for (const tool of tools) console.log(`  ${tool.name}`);
    console.log(
      '\nSet FLOO_DEPLOY_TOOL to the deploy tool for your app and ' +
        'FLOO_DEPLOY_ARGS to its JSON arguments, then run again. ' +
        'Nothing was deployed.',
    );
    return;
  }

  const toolArgs = JSON.parse(process.env.FLOO_DEPLOY_ARGS || '{}');

  // The exact act DashClaw evaluates: one MCP tool call against Floo.
  // Keep secrets out of FLOO_DEPLOY_ARGS; pass references, not values.
  const act = {
    kind: 'http',
    request: {
      method: 'POST',
      url: FLOO_MCP_URL,
      body_excerpt: JSON.stringify({ tool: toolName, arguments: toolArgs }).slice(0, 500),
    },
  };

  const result = await claw.runGoverned(
    act,
    {
      action_type: 'deploy',
      declared_goal: `Deploy to Floo via MCP tool ${toolName}`,
      risk_score: 85,
      systems_touched: ['floo'],
      session_id: RUN_ID,
    },
    // Only runs if policy allows it (after approval, if required).
    () => mcpRequest('tools/call', { name: toolName, arguments: toolArgs }),
  );

  console.log('Floo deploy result:', JSON.stringify(result, null, 2));
  const base = process.env.DASHCLAW_BASE_URL || 'http://localhost:3000';
  console.log(`View governed decisions: ${base}/decisions`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
