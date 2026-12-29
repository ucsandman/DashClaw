import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { declaredTools, detectDialect, startScriptedModel } from '../../scripts/agent-compat/scripted-model.mjs';

let dir;
let server;
let url;
let logPath;

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'agent-compat-model-')); });
afterEach(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    server = null;
  }
  rmSync(dir, { recursive: true, force: true });
});

async function start(steps = [{ tool: 'write_file', args: { path: '/m', content: 'x' } }]) {
  const scriptPath = join(dir, 'script.json');
  logPath = join(dir, 'log.jsonl');
  writeFileSync(scriptPath, JSON.stringify({ steps, final: 'All done.' }));
  ({ server, url } = await startScriptedModel({ scriptPath, logPath }));
}
const post = (path, body) => fetch(`${url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const json = async (path, body) => (await post(path, body)).json();

const chatTools = [{ type: 'function', function: { name: 'write_file' } }];
const user = { role: 'user', content: 'go' };

describe('detectDialect', () => {
  it('maps the four request shapes and rejects others', () => {
    expect(detectDialect('/v1/chat/completions')).toBe('openai-chat');
    expect(detectDialect('/v1/responses')).toBe('openai-responses');
    expect(detectDialect('/v1/messages')).toBe('anthropic');
    expect(detectDialect('/v1beta/models/m:generateContent')).toBe('gemini');
    expect(detectDialect('/v1beta/models/m:streamGenerateContent')).toBe('gemini');
    expect(detectDialect('/v1/embeddings')).toBeNull();
  });
});

describe('declaredTools for OpenAI responses', () => {
  const names = (body) => declaredTools('openai-responses', body);

  it('reads tools that Codex sends as an input item and flattens namespaces', () => {
    expect(names({
      tools: [{ type: 'function', name: 'exec_command' }, { type: 'web_search' }],
      input: [
        { type: 'message', role: 'user', content: 'go' },
        { type: 'additional_tools', tools: [
          { type: 'custom', name: 'apply_patch' },
          { type: 'function', name: 'exec_command' },
          { type: 'namespace', name: 'mcp', tools: [{ type: 'function', name: 'search' }] },
        ] },
      ],
    })).toEqual(['exec_command', 'web_search', 'apply_patch', 'search']);
  });

  it('survives odd shapes', () => {
    for (const body of [null, {}, { tools: 'x', input: 'go' }, { input: [null, { type: 'additional_tools' }] }, { tools: [{ type: 'namespace', name: 'n' }] }]) {
      expect(names(body)).toEqual([]);
    }
  });
});

describe('scripted model server', () => {
  it('OpenAI chat: tool call, then final text once a tool result exists', async () => {
    await start();
    const first = await json('/v1/chat/completions', { tools: chatTools, messages: [user] });
    const [choice] = first.choices;
    expect(choice.finish_reason).toBe('tool_calls');
    const [call] = choice.message.tool_calls;
    expect(call.function.name).toBe('write_file');
    expect(JSON.parse(call.function.arguments)).toEqual({ path: '/m', content: 'x' });
    const second = await json('/v1/chat/completions', {
      tools: chatTools,
      messages: [user, choice.message, { role: 'tool', tool_call_id: call.id, content: 'ok' }],
    });
    expect(second.choices[0].message.content).toBe('All done.');
  });

  it('Anthropic: tool_use block, then text after a tool_result', async () => {
    await start();
    const tools = [{ name: 'write_file' }];
    const first = await json('/v1/messages', { tools, messages: [user] });
    expect(first.stop_reason).toBe('tool_use');
    const [block] = first.content;
    expect(block).toMatchObject({ type: 'tool_use', name: 'write_file', input: { path: '/m', content: 'x' } });
    const second = await json('/v1/messages', {
      tools,
      messages: [user, { role: 'assistant', content: first.content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: block.id, content: 'ok' }] }],
    });
    expect(second.content).toEqual([{ type: 'text', text: 'All done.' }]);
  });

  it('Gemini: functionCall part, then text after a functionResponse', async () => {
    await start();
    const path = '/v1beta/models/scripted:generateContent';
    const tools = [{ functionDeclarations: [{ name: 'write_file' }] }];
    const contents = [{ role: 'user', parts: [{ text: 'go' }] }];
    const first = await json(path, { tools, contents });
    const [part] = first.candidates[0].content.parts;
    expect(part.functionCall).toEqual({ name: 'write_file', args: { path: '/m', content: 'x' } });
    const second = await json(path, {
      tools,
      contents: [...contents, { role: 'model', parts: [part] }, { role: 'user', parts: [{ functionResponse: { name: 'write_file', response: {} } }] }],
    });
    expect(second.candidates[0].content.parts).toEqual([{ text: 'All done.' }]);
  });

  it('streams OpenAI chat as SSE chunks ending in [DONE]', async () => {
    await start();
    const res = await post('/v1/chat/completions', { stream: true, tools: chatTools, messages: [user] });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const data = (await res.text()).split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6));
    expect(data.at(-1)).toBe('[DONE]');
    const chunks = data.slice(0, -1).map((d) => JSON.parse(d));
    const calls = chunks.flatMap((c) => c.choices[0]?.delta?.tool_calls ?? []);
    expect(calls[0].function.name).toBe('write_file');
    expect(JSON.parse(calls.map((c) => c.function.arguments).join(''))).toEqual({ path: '/m', content: 'x' });
    expect(chunks.at(-1).choices[0].finish_reason).toBe('tool_calls');
  });

  it('answers a request without tools with text and does not consume the step', async () => {
    await start();
    const side = await json('/v1/chat/completions', { messages: [user] });
    expect(side.choices[0].message.content).toBe('All done.');
    const next = await json('/v1/chat/completions', { tools: chatTools, messages: [user] });
    expect(next.choices[0].message.tool_calls[0].function.name).toBe('write_file');
  });

  it('picks the candidate tool name the request declared', async () => {
    await start([{ tool: ['shell', 'bash'], args: { command: 'echo' } }]);
    const res = await json('/v1/chat/completions', { tools: [{ type: 'function', function: { name: 'bash' } }], messages: [user] });
    expect(res.choices[0].message.tool_calls[0].function.name).toBe('bash');
  });

  it('logs the declared tools of each completion as JSONL', async () => {
    await start();
    await json('/v1/chat/completions', { tools: chatTools, messages: [user] });
    await json('/v1/messages', { tools: [{ name: 'a' }, { name: 'b' }], messages: [user] });
    const entries = readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(entries.map((e) => e.declared_tools)).toEqual([['write_file'], ['a', 'b']]);
    expect(entries.map((e) => e.dialect)).toEqual(['openai-chat', 'anthropic']);
  });
});
