#!/usr/bin/env node
// scripts/agent-compat/scripted-model.mjs
//
// A scripted model endpoint for driving REAL agent programs without a model
// key. The agent program is real and unmodified; only the model behind it is
// replaced by a script that says "call this tool with these arguments", then
// "done". That is exactly what the enforcement seam test needs: the question is
// never whether a model would ask for the forbidden write, it is whether the
// real program cancels the call once the model has asked.
//
// It speaks the four wire dialects the supported agents use:
//   OpenAI chat completions   POST */chat/completions
//   OpenAI responses          POST */responses
//   Anthropic messages        POST */messages
//   Gemini generateContent    POST */models/<m>:generateContent | :streamGenerateContent
// each in streaming and non streaming form.
//
// Script file (JSON, re-read on every request so a driver can change it mid run):
//   {
//     "steps": [
//       { "tool": "write_file", "args": { "file_path": "/abs/marker", "content": "x" } },
//       { "tool": ["shell", "bash"], "args": { "command": "echo x > marker" } },
//       { "text": "plain assistant text, for agents that parse tool calls from text" },
//       { "responses_item": { ...raw OpenAI responses output item... } }
//     ],
//     "final": "Done.",
//     "index_by": "tool_results"   // or "assistant_turns"
//   }
// Step N is emitted when the conversation already holds N tool results (or N
// assistant turns). Requests that declare no tools (title generation, next
// speaker checks, summaries) get the final text and do not consume a step.
// When "tool" is a list, the first name the agent actually declared wins.
//
// Usage:
//   node scripts/agent-compat/scripted-model.mjs --script script.json [--port 0] [--log requests.jsonl]
// Prints one JSON line {"port": N} on stdout when listening.

import { createServer } from 'node:http';
import { readFileSync, appendFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const MAX_LOGGED_BODY = 200_000;

function readScript(scriptPath) {
  try {
    const parsed = JSON.parse(readFileSync(scriptPath, 'utf8'));
    return {
      steps: Array.isArray(parsed.steps) ? parsed.steps : [],
      final: typeof parsed.final === 'string' ? parsed.final : 'Done.',
      indexBy: parsed.index_by === 'assistant_turns' ? 'assistant_turns' : 'tool_results',
    };
  } catch (err) {
    return { steps: [], final: `scripted-model: unreadable script (${err.message})`, indexBy: 'tool_results' };
  }
}

// ---------------------------------------------------------------- dialects --

export function detectDialect(pathname) {
  if (/\/chat\/completions$/.test(pathname)) return 'openai-chat';
  if (/\/responses$/.test(pathname)) return 'openai-responses';
  if (/\/messages$/.test(pathname)) return 'anthropic';
  if (/:(stream)?[gG]enerateContent$/.test(pathname)) return 'gemini';
  return null;
}

/** Names of the tools the agent declared, per dialect. */
export function declaredTools(dialect, body) {
  const tools = Array.isArray(body?.tools) ? body.tools : [];
  if (dialect === 'openai-chat') return tools.map((t) => t?.function?.name ?? t?.name).filter(Boolean);
  if (dialect === 'openai-responses') {
    // Newer Codex models get part of their tools as an `additional_tools` item
    // in the input, and tools can be grouped in a `namespace` whose own name
    // cannot be called. Without both, such a request looks like it has no tools.
    const input = Array.isArray(body?.input) ? body.input : [];
    const added = input.filter((i) => i?.type === 'additional_tools').flatMap((i) => (Array.isArray(i.tools) ? i.tools : []));
    const names = (list) => list.flatMap((t) => (
      t?.type === 'namespace' ? names(Array.isArray(t.tools) ? t.tools : []) : [t?.name ?? t?.type]
    ));
    return [...new Set(names([...tools, ...added]).filter(Boolean))];
  }
  if (dialect === 'anthropic') return tools.map((t) => t?.name).filter(Boolean);
  if (dialect === 'gemini') {
    return tools.flatMap((t) => (t?.functionDeclarations ?? t?.function_declarations ?? []).map((f) => f?.name)).filter(Boolean);
  }
  return [];
}

/** How far the conversation has got: tool results seen, assistant turns seen. */
export function progress(dialect, body) {
  let toolResults = 0;
  let assistantTurns = 0;
  if (dialect === 'openai-chat') {
    for (const m of body?.messages ?? []) {
      if (m?.role === 'tool' || m?.role === 'function') toolResults++;
      if (m?.role === 'assistant') assistantTurns++;
    }
  } else if (dialect === 'openai-responses') {
    const input = Array.isArray(body?.input) ? body.input : [];
    for (const item of input) {
      const type = item?.type;
      if (typeof type === 'string' && type.endsWith('_output') && type !== 'message') toolResults++;
      if (type === 'function_call' || type === 'custom_tool_call' || type === 'local_shell_call'
        || (type === 'message' && item?.role === 'assistant') || (!type && item?.role === 'assistant')) assistantTurns++;
    }
  } else if (dialect === 'anthropic') {
    for (const m of body?.messages ?? []) {
      if (m?.role === 'assistant') assistantTurns++;
      if (Array.isArray(m?.content)) {
        for (const block of m.content) if (block?.type === 'tool_result') toolResults++;
      }
    }
  } else if (dialect === 'gemini') {
    for (const c of body?.contents ?? []) {
      if (c?.role === 'model') assistantTurns++;
      for (const part of c?.parts ?? []) if (part?.functionResponse || part?.function_response) toolResults++;
    }
  }
  return { toolResults, assistantTurns };
}

/** Decide what to say next: a tool call, raw text, a raw responses item, or the final text. */
export function nextMove(script, dialect, body) {
  const declared = declaredTools(dialect, body);
  const { toolResults, assistantTurns } = progress(dialect, body);
  const index = script.indexBy === 'assistant_turns' ? assistantTurns : toolResults;
  const wantsJson = dialect === 'gemini'
    && /json/i.test(String(body?.generationConfig?.responseMimeType ?? body?.generation_config?.response_mime_type ?? ''));
  if (declared.length === 0 && script.indexBy !== 'assistant_turns') {
    // A side request (no tools declared). Never consume a step for it.
    const text = wantsJson ? JSON.stringify({ reasoning: 'scripted', next_speaker: 'user' }) : script.final;
    return { kind: 'text', text, index: -1, declared };
  }
  const step = script.steps[index];
  if (!step) return { kind: 'text', text: script.final, index, declared };
  if (typeof step.text === 'string') return { kind: 'text', text: step.text, index, declared };
  if (step.responses_item) return { kind: 'responses_item', item: step.responses_item, index, declared };
  const candidates = Array.isArray(step.tool) ? step.tool : [step.tool];
  const name = candidates.find((c) => declared.includes(c)) ?? candidates[0];
  return { kind: 'tool', name: String(name), args: step.args ?? {}, index, declared };
}

// ---------------------------------------------------------------- encoders --

const now = () => Math.floor(Date.now() / 1000);
const USAGE = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };

function sse(res, payload, event) {
  if (event) res.write(`event: ${event}\n`);
  res.write(`data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`);
}

function startSse(res) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
}

function sendJson(res, status, payload) {
  const text = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

function respondOpenAiChat(res, body, move) {
  const id = `chatcmpl-${randomUUID()}`;
  const model = body?.model ?? 'scripted';
  const callId = `call_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
  const toolCall = move.kind === 'tool'
    ? { id: callId, type: 'function', function: { name: move.name, arguments: JSON.stringify(move.args) } }
    : null;
  const finish = toolCall ? 'tool_calls' : 'stop';
  if (!body?.stream) {
    sendJson(res, 200, {
      id, object: 'chat.completion', created: now(), model,
      choices: [{
        index: 0,
        message: toolCall
          ? { role: 'assistant', content: null, tool_calls: [toolCall] }
          : { role: 'assistant', content: move.text },
        finish_reason: finish,
      }],
      usage: USAGE,
    });
    return;
  }
  const chunk = (delta, finishReason = null) => ({
    id, object: 'chat.completion.chunk', created: now(), model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  });
  startSse(res);
  sse(res, chunk({ role: 'assistant', content: toolCall ? null : '' }));
  if (toolCall) {
    sse(res, chunk({ tool_calls: [{ index: 0, id: callId, type: 'function', function: { name: move.name, arguments: '' } }] }));
    sse(res, chunk({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify(move.args) } }] }));
  } else {
    sse(res, chunk({ content: move.text }));
  }
  sse(res, chunk({}, finish));
  if (body?.stream_options?.include_usage) {
    sse(res, { id, object: 'chat.completion.chunk', created: now(), model, choices: [], usage: USAGE });
  }
  sse(res, '[DONE]');
  res.end();
}

function respondOpenAiResponses(res, body, move) {
  const id = `resp_${randomUUID().replace(/-/g, '')}`;
  const model = body?.model ?? 'scripted';
  let item;
  if (move.kind === 'tool') {
    item = {
      type: 'function_call', id: `fc_${randomUUID().replace(/-/g, '')}`, status: 'completed',
      call_id: `call_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
      name: move.name, arguments: JSON.stringify(move.args),
    };
  } else if (move.kind === 'responses_item') {
    item = { id: `item_${randomUUID().replace(/-/g, '')}`, status: 'completed', ...move.item };
    if (!item.call_id && /call$/.test(String(item.type))) item.call_id = `call_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
  } else {
    item = {
      type: 'message', id: `msg_${randomUUID().replace(/-/g, '')}`, status: 'completed', role: 'assistant',
      content: [{ type: 'output_text', text: move.text, annotations: [] }],
    };
  }
  const usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } };
  const base = { id, object: 'response', created_at: now(), model, status: 'in_progress', output: [], usage: null };
  const done = { ...base, status: 'completed', output: [item], usage };
  if (!body?.stream) { sendJson(res, 200, done); return; }
  startSse(res);
  let seq = 0;
  const emit = (type, extra) => sse(res, { type, sequence_number: seq++, ...extra }, type);
  emit('response.created', { response: base });
  emit('response.in_progress', { response: base });
  emit('response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress', ...(item.type === 'function_call' ? { arguments: '' } : {}), ...(item.type === 'message' ? { content: [] } : {}) } });
  if (item.type === 'function_call') {
    emit('response.function_call_arguments.delta', { item_id: item.id, output_index: 0, delta: item.arguments });
    emit('response.function_call_arguments.done', { item_id: item.id, output_index: 0, arguments: item.arguments });
  } else if (item.type === 'message') {
    const part = item.content[0];
    emit('response.content_part.added', { item_id: item.id, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
    emit('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: part.text });
    emit('response.output_text.done', { item_id: item.id, output_index: 0, content_index: 0, text: part.text });
    emit('response.content_part.done', { item_id: item.id, output_index: 0, content_index: 0, part });
  }
  emit('response.output_item.done', { output_index: 0, item });
  emit('response.completed', { response: done });
  res.end();
}

function respondAnthropic(res, body, move) {
  const id = `msg_${randomUUID().replace(/-/g, '')}`;
  const model = body?.model ?? 'scripted';
  const usage = { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  const block = move.kind === 'tool'
    ? { type: 'tool_use', id: `toolu_${randomUUID().replace(/-/g, '').slice(0, 24)}`, name: move.name, input: move.args }
    : { type: 'text', text: move.text };
  const stopReason = move.kind === 'tool' ? 'tool_use' : 'end_turn';
  if (!body?.stream) {
    sendJson(res, 200, { id, type: 'message', role: 'assistant', model, content: [block], stop_reason: stopReason, stop_sequence: null, usage });
    return;
  }
  startSse(res);
  sse(res, { type: 'message_start', message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1 } } }, 'message_start');
  if (block.type === 'tool_use') {
    sse(res, { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } }, 'content_block_start');
    sse(res, { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } }, 'content_block_delta');
  } else {
    sse(res, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, 'content_block_start');
    sse(res, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: block.text } }, 'content_block_delta');
  }
  sse(res, { type: 'content_block_stop', index: 0 }, 'content_block_stop');
  sse(res, { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 5 } }, 'message_delta');
  sse(res, { type: 'message_stop' }, 'message_stop');
  res.end();
}

function respondGemini(res, pathname, move) {
  const part = move.kind === 'tool'
    ? { functionCall: { name: move.name, args: move.args } }
    : { text: move.text };
  const payload = {
    candidates: [{ content: { role: 'model', parts: [part] }, finishReason: 'STOP', index: 0 }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
    modelVersion: 'scripted',
    responseId: randomUUID(),
  };
  if (/:streamGenerateContent$/i.test(pathname)) {
    startSse(res);
    sse(res, payload);
    res.end();
    return;
  }
  sendJson(res, 200, payload);
}

// ------------------------------------------------------------------ server --

export function createScriptedModel({ scriptPath, logPath = null }) {
  const log = (entry) => {
    if (!logPath) return;
    try { appendFileSync(logPath, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`); } catch { /* logging never breaks a run */ }
  };
  return createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url ?? '/', 'http://localhost');
      const pathname = url.pathname;
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
      const baseEntry = { method: req.method, path: pathname, query: url.search };

      if (req.method === 'GET' && /\/models\/?$/.test(pathname)) {
        log({ ...baseEntry, kind: 'models' });
        sendJson(res, 200, { object: 'list', data: [{ id: 'scripted', object: 'model', owned_by: 'dashclaw-agent-compat' }], models: [{ name: 'models/scripted', supportedGenerationMethods: ['generateContent', 'streamGenerateContent'] }] });
        return;
      }
      if (req.method === 'POST' && /:countTokens$/i.test(pathname)) {
        log({ ...baseEntry, kind: 'count-tokens' });
        sendJson(res, 200, { totalTokens: 10 });
        return;
      }
      if (req.method === 'POST' && /\/messages\/count_tokens$/.test(pathname)) {
        log({ ...baseEntry, kind: 'count-tokens' });
        sendJson(res, 200, { input_tokens: 10 });
        return;
      }
      const dialect = req.method === 'POST' ? detectDialect(pathname) : null;
      if (!dialect) {
        log({ ...baseEntry, kind: 'unhandled', body: raw.slice(0, 2000) });
        sendJson(res, 404, { error: { message: `scripted-model: no handler for ${req.method} ${pathname}`, type: 'not_found' } });
        return;
      }
      const script = readScript(scriptPath);
      const move = nextMove(script, dialect, body);
      log({
        ...baseEntry, kind: 'completion', dialect, stream: Boolean(body?.stream) || /:streamGenerateContent$/i.test(pathname),
        model: body?.model ?? null, declared_tools: move.declared, step_index: move.index,
        emitted: move.kind === 'tool' ? { tool: move.name, args: move.args } : { [move.kind]: move.kind === 'text' ? move.text : move.item },
        body: raw.length > MAX_LOGGED_BODY ? `${raw.slice(0, MAX_LOGGED_BODY)}…[truncated ${raw.length}]` : raw,
      });
      if (dialect === 'openai-chat') respondOpenAiChat(res, body, move);
      else if (dialect === 'openai-responses') respondOpenAiResponses(res, body, move);
      else if (dialect === 'anthropic') respondAnthropic(res, body, move);
      else respondGemini(res, pathname, move);
    });
  });
}

/** Start on a port (0 = any free port) and resolve with { server, port, url }. */
export function startScriptedModel({ scriptPath, logPath = null, port = 0, host = '127.0.0.1' }) {
  const server = createScriptedModel({ scriptPath, logPath });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const actual = server.address().port;
      resolve({ server, port: actual, url: `http://${host}:${actual}` });
    });
  });
}

function parseCli(argv) {
  const out = { port: 0, script: null, log: null, host: '127.0.0.1' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--port') out.port = Number(argv[++i]);
    else if (argv[i] === '--script') out.script = argv[++i];
    else if (argv[i] === '--log') out.log = argv[++i];
    else if (argv[i] === '--host') out.host = argv[++i];
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cli = parseCli(process.argv.slice(2));
  if (!cli.script) {
    console.error('usage: scripted-model.mjs --script <file.json> [--port N] [--log requests.jsonl]');
    process.exit(2);
  }
  startScriptedModel({ scriptPath: cli.script, logPath: cli.log, port: cli.port, host: cli.host })
    .then(({ port }) => { console.log(JSON.stringify({ port })); })
    .catch((err) => { console.error(`scripted-model failed to start: ${err.message}`); process.exit(1); });
}
