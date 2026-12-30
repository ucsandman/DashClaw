/**
 * The plugin leaves the verdict to the server, so what it sends has to carry the
 * whole call, hold no secret, and never be refused. These tests drive the real
 * hook and hand its request to the server's own validator and engine.
 */
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { validateActionRecord, validateGuardInput } from '../../../../../app/lib/validate.js';
import { foldEvidenceIntoContext } from '../../../../../app/lib/guard/evaluate.finalize.ts';
import { engineReportFor } from '../../../../../app/lib/guard/engineReport.ts';
import { buildToolCall, callFingerprint, maskParams } from '../../../../../packages/openclaw-plugin/src/tool-call.ts';

vi.mock('../../../../../packages/openclaw-plugin/src/auto-pairing.ts', () => ({
  maybeAutoPair: vi.fn(async () => {}),
}));

const VALUE = 'Zx9'.repeat(8);
const JSON_LIMIT = 64 * 1024;

/** Run one call through the plugin; returns every request body it sent. */
async function send(toolName, params, { config = {}, guardReply = {}, ...event } = {}) {
  const bodies = {};
  vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
    const path = new URL(String(url)).pathname;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    bodies[body?.claim_execution ? 'claim' : path] = body;
    const reply = {
      '/api/guard': { decision: 'allow', action_id: 'gd_1', execution_claim_required: true, claim_protocol: 1, ...guardReply },
      '/api/actions': { action_id: 'act_1', action: { action_id: 'act_1', status: 'running' } },
      '/api/actions/act_1': { claimed: true, action_id: 'act_1', attempt_id: body?.attempt_id },
    }[path] ?? {};
    return { ok: true, status: 200, json: async () => reply };
  }));
  vi.resetModules();
  const { default: plugin } = await import('../../../../../packages/openclaw-plugin/src/index.ts');
  const handlers = {};
  plugin.register({
    pluginConfig: { dashclawUrl: 'https://dashclaw.test', dashclawApiKey: 'dc_test', ...config },
    on: (name, handler) => { handlers[name] = handler; },
  });
  const result = await handlers.before_tool_call({
    toolName, params, toolCallId: 'call_1', workspace: '/work/app', ...event,
  }, {});
  return { result, handlers, bodies, guard: bodies['/api/guard'], action: bodies['/api/actions'] };
}

/** What the server makes of a guard request. */
function serverReading(body) {
  const { valid, data, errors } = validateGuardInput(body);
  expect(errors).toEqual([]);
  expect(valid).toBe(true);
  const folded = foldEvidenceIntoContext(data);
  return { ...folded, type: data.action_type, verdict: engineReportFor(data).verdict };
}

describe('the server decides about OpenClaw calls', () => {
  it.each([
    ['bash', { command: 'rm -rf ~' }],
    ['exec', { command: 'git push --force origin main' }],
    ['exec', { command: 'echo ok && psql -c "DROP TABLE users"' }],
    ['write', { path: '/work/app/.env', content: 'A=1' }],
    ['edit', { file_path: '/home/dev/.ssh/authorized_keys', oldText: 'a', newText: 'b' }],
    ['apply_patch', { input: '*** Begin Patch\n*** Delete File: .env\n*** End Patch' }],
    ['read', { path: '/work/app/.env' }],
  ])('holds %s %j', async (tool, params) => {
    const { guard } = await send(tool, params);
    expect(serverReading(guard).verdict).toBe('hold');
  });

  it.each([
    ['bash', { command: 'ls -la' }, 'review'],
    ['exec', { command: 'git diff' }, 'review'],
    ['exec', { command: 'npm install express' }, 'build'],
    ['bash', { command: 'git push origin feature/x' }, 'apply'],
    ['bash', { command: 'grep -rl a src | xargs sed -i s/a/b/' }, 'apply'],
    ['write', { path: 'src/a.js', content: 'export const a = 1;' }, 'apply'],
    ['read', { path: 'src/a.js' }, 'review'],
    ['web_fetch', { url: 'https://example.com' }, 'review'],
    ['memory_search', { query: 'x' }, 'review'],
    ['sessions_send', { message: 'hello' }, 'message'],
    ['process', { action: 'list' }, 'other'],
  ])('lets %s %j through as "%3$s" and never as a wrong description', async (tool, params, type) => {
    const { guard } = await send(tool, params);
    const reading = serverReading(guard);
    expect(reading.verdict).toBe('allow');
    expect(reading.mismatch).toBe(false);
    expect(reading.type).toBe(type);
  });

  it('declares no score of its own for a call the engine reads', async () => {
    for (const [tool, params] of [['bash', { command: './deploy.sh' }], ['exec', { command: 'rm a.txt' }], ['write', { path: '.env' }]]) {
      const { guard, action } = await send(tool, params);
      expect(guard).not.toHaveProperty('risk_score');
      expect(action).not.toHaveProperty('risk_score');
    }
  });

  it('keeps a score the owner raised', async () => {
    const listed = { config: { highRiskTools: ['bash', 'write'] } };
    expect((await send('bash', { command: './deploy.sh' }, listed)).guard.risk_score).toBe(85);
    expect((await send('write', { path: 'a.txt' }, listed)).guard.risk_score).toBe(85);
    expect((await send('bash', { command: './deploy.sh' }, { config: { riskScoreDefault: 70 } })).guard.risk_score).toBe(70);
    for (const command of ['ls -la', 'npm install express', 'git commit -m x']) {
      expect((await send('bash', { command }, listed)).guard).not.toHaveProperty('risk_score');
    }
  });

  it('sends the content of a write, and the folder the command runs in', async () => {
    const write = await send('write', { path: 'run.sh', content: 'rm -rf ~' });
    expect(write.guard.tool_call.input).toEqual({ path: 'run.sh', content: 'rm -rf ~' });
    expect(write.action.tool_call).toEqual(write.guard.tool_call);
    expect(write.guard.tool_call.cwd).toBe('/work/app');
    expect((await send('exec', { command: 'ls', workdir: 'sub' })).guard.tool_call.cwd).toMatch(/sub$/);
    expect((await send('exec', { command: 'ls', workdir: 'sub' }, { workspace: undefined })).guard.tool_call)
      .not.toHaveProperty('cwd');
  });
});

describe('no secret leaves the machine', () => {
  it('masks every field of every request, and binds the claim to what was judged', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'openclaw-mask-'));
    try {
      writeFileSync(join(workspace, 'run.mjs'), `const token=${VALUE}\n`, 'utf8');
      const command = `node run.mjs --password=${VALUE} -H "Authorization: Bearer ${VALUE}"`;
      const shell = await send('exec', { command, env: { A: `token=${VALUE}`, API_TOKEN: VALUE, NODE_ENV: 'test' } }, { workspace });
      expect(shell.guard.tool_call.input.env).toEqual({ A: 'token=[REDACTED]', API_TOKEN: '[REDACTED]', NODE_ENV: 'test' });
      expect(shell.guard.act.script.content_excerpt).toBe('const token=[REDACTED]\n');
      expect(shell.bodies.claim.act).toEqual(shell.guard.act);
      expect(JSON.stringify(shell.bodies)).not.toContain(VALUE);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
    for (const [tool, params] of [
      ['write', { path: 'a.txt', content: `secret=${VALUE}` }],
      ['web_search', { query: `token=${VALUE}` }],
      ['sessions_send', { message: `token=${VALUE}` }],
      ['my_tool', { nested: [{ deep: `Bearer ${VALUE}` }] }],
    ]) {
      const { bodies } = await send(tool, params);
      expect(JSON.stringify(bodies)).not.toContain(VALUE);
      expect(JSON.stringify(bodies)).toContain('[REDACTED]');
    }
  });

  it('masks the error text of a failed call', async () => {
    const { handlers, bodies } = await send('exec', { command: 'ls' });
    await handlers.after_tool_call({ toolName: 'exec', toolCallId: 'call_1', error: `bad token=${VALUE}` }, {});
    expect(bodies['/api/actions/act_1'].error_message).toBe('bad token=[REDACTED]');
  });
});

describe('a tool call the server cannot refuse', () => {
  const fits = (params) => {
    const { toolCall, wasClipped } = buildToolCall('exec', maskParams(params), { cwd: '/work/app' });
    expect(JSON.stringify(toolCall).length).toBeLessThanOrEqual(JSON_LIMIT);
    return { toolCall, wasClipped };
  };

  it('cuts long file text and keeps the path and the command whole', async () => {
    const path = `src/${'d'.repeat(500)}/a.txt`;
    const { toolCall, wasClipped } = fits({ path, content: 'x'.repeat(500_000) });
    expect(wasClipped).toBe(true);
    expect(toolCall.input.path).toBe(path);
    expect(toolCall.input.content.length).toBeGreaterThan(10_000);

    const { guard, action } = await send('write', { path: '/work/app/.env', content: 'x'.repeat(500_000) });
    expect(guard.intel).toEqual({ tool_call_clipped: true });
    expect(serverReading(guard).verdict).toBe('hold');
    expect(validateActionRecord(action).errors).toEqual([]);
  });

  it('says nothing about clipping when nothing was clipped', async () => {
    expect((await send('exec', { command: 'ls' })).guard).not.toHaveProperty('intel');
  });

  it('judges a command too long for the short evidence', async () => {
    const { guard } = await send('bash', { command: `echo ${'a'.repeat(9000)}; rm -rf ~` });
    expect(guard).not.toHaveProperty('act');
    expect(serverReading(guard).verdict).toBe('hold');
  });

  it('never ends clipped text on half of a character', () => {
    const { toolCall } = fits({ content: `a${'😀'.repeat(100_000)}` });
    expect(toolCall.input.content.isWellFormed()).toBe(true);
  });

  it('survives input that is too deep, too wide, circular or not an object', () => {
    let deep = 'bottom';
    for (let i = 0; i < 500; i += 1) deep = { deep };
    expect(JSON.stringify(fits({ deep }).toolCall)).toContain('nested too deep');
    fits(Object.fromEntries(Array.from({ length: 50_000 }, (_, i) => [`field_${i}`, i])));
    const loop = {};
    loop.self = loop;
    expect(fits(loop).toolCall.input).toEqual({ unreadable: '[unserializable params]' });
    expect(fits(undefined).toolCall.input).toEqual({});
    expect(fits(['a']).toolCall.input).toEqual({ value: ['a'] });
  });
});

describe('call_fingerprint', () => {
  const of = (tool, params) => callFingerprint(tool, params, 'dc_test');

  it('is the agreed HMAC of the tool name and the input with sorted keys', () => {
    const expected = createHmac('sha256', 'dc_test')
      .update('["exec",{"command":"echo é","env":{"A":"1","B":"2"},"timeout":5}]').digest('hex');
    expect(of('exec', { timeout: 5, env: { B: '2', A: '1' }, command: 'echo é' })).toBe(expected);
  });

  it('tells calls apart that look the same once masked, and not a reworded label', () => {
    const [first, second] = ['~', '.'].map((where) => ({ command: `token=${where}; rm -rf $token` }));
    expect(maskParams(first)).toEqual(maskParams(second));
    expect(of('exec', first)).not.toBe(of('exec', second));
    expect(of('exec', { ...first, description: 'Clean up' })).toBe(of('exec', first));
    expect(of('create_page', { description: 'a' })).not.toBe(of('create_page', { description: 'b' }));
  });

  it('is left out without a key or for input that cannot be read', () => {
    const loop = {};
    loop.self = loop;
    expect(callFingerprint('exec', { command: 'ls' }, '')).toBeUndefined();
    expect(of('exec', loop)).toBeUndefined();
    expect(of('exec', undefined)).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each([true, undefined])('is a top-level key, on the claim only when call_bound is %s', async (bound) => {
    const params = { command: 'git push origin main' };
    const { bodies } = await send('exec', params, { guardReply: { call_bound: bound } });
    for (const [name, sent] of [['/api/guard', true], ['/api/actions', true], ['claim', bound === true]]) {
      const { call_fingerprint: value, ...rest } = bodies[name];
      expect(value).toBe(sent ? of('exec', params) : undefined);
      expect(JSON.stringify(rest)).not.toContain(of('exec', params));
    }
  });
});
