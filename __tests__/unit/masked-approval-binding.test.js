/**
 * An approval covers the exact command a person reviewed. Clients mask secrets
 * before a command leaves the machine, so two different commands can look the
 * same to the server. These tests send commands through the real clients and
 * match them with the server's real approval lookup and reviewer preview.
 */
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computeActContentHash, isApprovalForAnotherAct } from '@/lib/act-content-hash.js';
import { evaluateGuard, __resetGuardCaches } from '@/lib/guard.js';
import { buildApprovalPreview } from '@/lib/plain-language/approval-preview';
import { commandShapeKey } from '@/lib/policy-shapes';
import { scanSensitiveData } from '@/lib/security.js';
import { validateGuardInput } from '@/lib/validate.js';
import { DashClaw, scrubAct } from '../../sdk/dashclaw.js';
import openclawPlugin from '../../packages/openclaw-plugin/src/index';
import { hasRedactionMarker } from '../../cli/lib/contained.js';
import vectors from '../fixtures/act-masking-vectors.json';

vi.mock('@/lib/repositories/settings.repository.js', () => ({ getSettings: vi.fn(async () => []) }));

const APPROVED = 'deploy --token=abc';
const REBOOT = 'deploy --token=abc;reboot';
const OTHER_VALUE = 'deploy --token=xyz';
const GOAL = 'Deploy the site';

function captureFetch() {
  const sent = [];
  vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
    const path = new URL(String(url)).pathname;
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(String(init.body)) : {};
    if (method !== 'GET') sent.push({ path, method, body });
    const reply = body.claim_execution
      ? { claimed: true, action_id: 'act_1', attempt_id: body.attempt_id }
      : { decision: 'allow', recorded: true, action_id: 'act_1', action: { action_id: 'act_1', status: 'running' },
          execution_claim_required: true, claim_protocol: 1 };
    return { ok: true, status: 200, headers: new Headers(), json: async () => reply, text: async () => JSON.stringify(reply) };
  }));
  return sent;
}

const node = () => new DashClaw({ baseUrl: 'https://dashclaw.test', apiKey: 'test-key', agentId: 'a1' });
const shell = (command) => ({ kind: 'shell', command });

let calls = 0;
async function callOpenClaw(toolName, params, error) {
  const sent = captureFetch();
  const handlers = new Map();
  openclawPlugin.register({
    pluginConfig: { dashclawUrl: 'https://dashclaw.test', dashclawApiKey: 'test-key', agentId: 'a1', autoPairing: false },
    on: (name, handler) => handlers.set(name, handler),
  });
  const call = { toolName, params, runId: 'run_1', toolCallId: `call_${++calls}` };
  await handlers.get('before_tool_call')(call, {});
  if (error) await handlers.get('after_tool_call')({ ...call, error }, {});
  return sent;
}
const throughOpenClaw = async (command) =>
  (await callOpenClaw('bash', { command })).filter((request) => request.body.act);

/** Every request in which a client can put an act on the wire. */
const CLIENTS = [
  ['Node SDK guard()', async (command) => {
    const sent = captureFetch();
    await node().guard({ action_type: 'deploy', declared_goal: GOAL, act: shell(command) }, { record: true });
    return sent;
  }],
  ['Node SDK createAction()', async (command) => {
    const sent = captureFetch();
    await node().createAction({ action_type: 'deploy', declared_goal: GOAL, act: shell(command) });
    return sent;
  }],
  ['Node SDK runGoverned()', async (command) => {
    const sent = captureFetch();
    await node().runGoverned(shell(command), { action_type: 'deploy', declared_goal: GOAL }, async () => 'ran');
    return sent.filter((request) => request.body.act);
  }],
  ['OpenClaw plugin', throughOpenClaw],
];

/** The act a client puts on the wire. All requests for one command must agree. */
async function actSent(send, command) {
  const acts = (await send(command)).map((request) => request.body.act);
  expect(acts.length).toBeGreaterThan(0);
  for (const act of acts) expect(act).toEqual(acts[0]);
  return acts[0];
}

let orgs = 0;
/** Ask the guard about `retry` while an approval for `approved` is on file. */
async function decide(approved, retry) {
  __resetGuardCaches();
  const hash = computeActContentHash(approved);
  const sql = (strings, ...values) => {
    const text = strings.join('?');
    if (text.includes('FROM guard_policies')) {
      return Promise.resolve([{ id: 'gp_1', name: 'Review deploys', policy_type: 'require_approval',
        rules: JSON.stringify({ action_types: ['deploy'] }), agent_ids: null }]);
    }
    if (text.includes('FROM action_records AS approval') && values.includes(hash)) {
      return Promise.resolve([{ action_id: 'act_approved', approved_by: 'user_admin', act_content_hash: hash }]);
    }
    return Promise.resolve([]);
  };
  sql.query = async () => [];
  return evaluateGuard(`org_masked_${++orgs}`, {
    agent_id: 'a1', action_type: 'deploy', declared_goal: GOAL, risk_score: 40,
    client_capabilities: ['execution_claims'], act: retry,
  }, sql);
}

function reviewerSees(act) {
  const stored = JSON.parse(JSON.stringify({ act }), (_key, value) =>
    (typeof value === 'string' ? scanSensitiveData(value).redacted : value));
  return buildApprovalPreview({ action_id: 'act_1', status: 'pending_approval', action_type: 'deploy',
    declared_goal: GOAL, context: stored }).evidence.map((item) => item.text).join('\n');
}

beforeEach(() => vi.spyOn(console, 'warn').mockImplementation(() => {}));
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe.each(CLIENTS)('an approval through %s', (_name, send) => {
  it('covers a retry of the same command', async () => {
    const result = await decide(await actSent(send, APPROVED), await actSent(send, APPROVED));
    expect(result.decision).toBe('allow');
    expect(result.matched_policies).toContain('builtin:operator_approval');
  });

  it('of "deploy --token=abc" does not cover "deploy --token=abc;reboot"', async () => {
    const result = await decide(await actSent(send, APPROVED), await actSent(send, REBOOT));
    expect(result.decision).toBe('require_approval');
  });

  it('does not cover a command that differs only inside the masked value', async () => {
    const [approved, retry] = [await actSent(send, APPROVED), await actSent(send, OTHER_VALUE)];
    expect(retry.command).toBe(approved.command);
    expect((await decide(approved, retry)).decision).toBe('require_approval');
  });

  it('shows the reviewer the reboot and hides the secret', async () => {
    const text = reviewerSees(await actSent(send, REBOOT));
    expect(text).toContain(';reboot');
    expect(text).not.toContain('abc');
    expect(text).not.toContain('fingerprint');
  });

  it('never sends the secret, in any field', async () => {
    for (const request of await send('deploy --token=Zx9Zx9Zx9')) {
      expect(JSON.stringify(request.body)).not.toContain('Zx9Zx9Zx9');
    }
  });

  it('gives the two commands different retry keys', async () => {
    const keys = async (command) => (await send(command))
      .map((request) => request.body.idempotency_key).filter(Boolean);
    const [first, second] = [await keys(APPROVED), await keys(OTHER_VALUE)];
    expect(first.some((key) => second.includes(key))).toBe(false);
  });

  it('sends an ordinary command as it is, without a fingerprint', async () => {
    expect(await actSent(send, 'deploy --verbose')).toEqual(shell('deploy --verbose'));
  });
});

describe('the server', () => {
  it('lets no approval cover a masked command from a client that sends no fingerprint', async () => {
    const act = { kind: 'shell', command: 'deploy --token=[REDACTED]' };
    const result = await decide(act, act);
    expect(result.decision).toBe('require_approval');
    expect(result.reasons.join(' ')).toMatch(/update the DashClaw hook, SDK or plugin/i);
  });

  // Tool calls, patches and file reads reach the server too. Each says how much it left out.
  it.each([
    ['a tool call that counts a secret', { kind: 'tool', tool: { name: 'mcp__mail__send', input_excerpt: '{"to":"a"}', secrets_found: 1 } }],
    ['a tool call cut short', { kind: 'tool', tool: { name: 'mcp__mail__send', input_excerpt: '{"to":"a"}', input_bytes: 9000 } }],
    ['a file write that counts a secret', { kind: 'file', secrets_found: 2, file: { path: 'a.txt', op: 'write', content_excerpt: 'x' } }],
  ])('lets no approval cover %s without a fingerprint, and one with it', async (_name, act) => {
    const unbound = await decide(act, act);
    expect(unbound.decision).toBe('require_approval');
    expect(unbound.reasons.join(' ')).toMatch(/update the DashClaw hook, SDK or plugin/i);
    const bound = { ...act, fingerprint: vectors.fingerprint.value };
    expect(validateGuardInput({ action_type: 'api', act: bound })).toMatchObject({ valid: true, data: { act: bound } });
    expect((await decide(bound, bound)).decision).toBe('allow');
    expect((await decide(bound, { ...bound, fingerprint: `hmac-sha256:${'0'.repeat(64)}` })).decision).toBe('require_approval');
  });

  it('lets an approval cover a tool call that shows everything', async () => {
    const input = '{"to":"zoë"}';
    const act = { kind: 'tool', tool: { name: 'mcp__mail__send', input_excerpt: input, input_bytes: Buffer.byteLength(input), secrets_found: 0 } };
    expect((await decide(act, act)).decision).toBe('allow');
  });

  it('accepts a well formed fingerprint and rejects anything else in its place', () => {
    const input = (fingerprint) => ({ action_type: 'deploy', act: { ...shell(APPROVED), fingerprint } });
    expect(validateGuardInput(input(vectors.fingerprint.value)).valid).toBe(true);
    expect(validateGuardInput(input('abc')).valid).toBe(false);
  });

  it.each([
    ['curl https://x.example.com/?token=abc;reboot', ';reboot'],
    ['deploy --token=abc;reboot', ';reboot'],
    ['token= reboot', 'reboot'],
    ['$token = Restart-Computer', 'Restart-Computer'],
    ['x=Bearer reboot', 'reboot'],
    ['x=1>Bearer reboot', 'reboot'],
    ['env -u Bearer reboot', 'reboot'],
    ['x=Bearer "reboot"', 'reboot'],
    ['echo -----BEGIN ENCRYPTED PRIVATE KEY-----; reboot', 'reboot'],
    ['echo -----BEGIN ENCRYPTED PRIVATE KEY-----\nreboot', 'reboot'],
    ['deploy --token\nreboot', 'reboot'],
    [`x='-----BEGIN A PRIVATE KEY-----' ./wipe.sh '-----END A PRIVATE KEY-----'`, './wipe.sh'],
  ])('shows the reviewer what follows a secret in %s', (command, visible) => {
    const text = reviewerSees({ kind: 'shell', command });
    expect(text).toContain(visible);
    expect(text).not.toContain('abc');
  });

  it.each([
    'psql postgres://app:pw;reboot;x@db.example.com/main',
    `echo 'password='; reboot; echo 'done'`,
    'deploy --token="abc; $(reboot)"',
    'API_KEY= wipe-production-database',
    'A=Bearer wipe-production-database.sh',
    'x=""Bearer wipe-production-database.sh',
    'env DB_PASSWORD=Hunter22x${IFS}reboot${IFS}a@h.example',
    'env user:Hunter22x$IFS$9reboot@h.example',
    'case a in a:Hunter22x)reboot@h.example;; esac',
    'x="Authorization: "Bearer reboot',
    'x=Authorization:Bearer reboot',
  ])('says so when a secret it hides may hold a command: %s', (command) => {
    const seen = reviewerSees({ kind: 'shell', command });
    expect(seen).toMatch(/_may_hide_a_command\]/);
    expect(hasRedactionMarker(seen)).toBe(true); // so `dashclaw promote` never replays it
  });

  it('warns the reviewer when an older client does not say what it hid', () => {
    const consequences = (act) => buildApprovalPreview({ action_id: 'act_1', status: 'pending_approval', context: { act } }).consequences.join(' ');
    const act = { kind: 'shell', command: 'deploy --token=[REDACTED]' };
    expect(consequences(act)).toMatch(/a second command may be hidden/i);
    expect(consequences({ ...act, fingerprint: vectors.fingerprint.value })).not.toMatch(/hidden/i);
  });

  it('adds no note to an ordinary masked header or private key', () => {
    const key = `-----BEGIN PRIVATE KEY-----\n${'Ab1+'.repeat(16)}\n${'Ab1/'.repeat(8)}\n-----END PRIVATE KEY-----`;
    const act = { kind: 'shell', command: `curl -H "Authorization: Bearer ${'Zx9'.repeat(8)}" -d '${key}'` };
    const seen = buildApprovalPreview({ action_id: 'act_1', context: { act } }).evidence[0].text;
    expect(seen).not.toMatch(/may_hide|Zx9|Ab1/);
  });
});

describe('an approval on file for a masked command', () => {
  const masked = { kind: 'shell', command: 'deploy --token=[REDACTED]' };
  const bound = { ...masked, fingerprint: vectors.fingerprint.value };
  const row = (act) => ({ status: 'running', approved_by: 'user_admin', act_content_hash: computeActContentHash(act) });

  it('is not handed to another command through a shared retry key', () => {
    expect(isApprovalForAnotherAct(row(masked), masked)).toBe(true);
    expect(isApprovalForAnotherAct(row(bound), { ...bound, fingerprint: `hmac-sha256:${'0'.repeat(64)}` })).toBe(true);
    expect(isApprovalForAnotherAct({ ...row(masked), approved_by: null, status: 'pending_approval' }, masked)).toBe(true);
    expect(isApprovalForAnotherAct(row(bound), undefined)).toBe(true);
  });

  it('still answers a real retry, and an action nobody had to approve', () => {
    expect(isApprovalForAnotherAct(row(bound), bound)).toBe(false);
    expect(isApprovalForAnotherAct(row(shell('ls')), shell('ls'))).toBe(false);
    expect(isApprovalForAnotherAct({ status: 'running', approved_by: null, act_content_hash: 'x' }, masked)).toBe(false);
    expect(isApprovalForAnotherAct({ ...row(bound), act_content_hash: null }, undefined)).toBe(false);
  });
});

describe('what a client sends besides the act', () => {
  const failure = 'Command failed: deploy --token=Zx9Zx9Zx9';

  it('masks the secret in failure text from the Node SDK', async () => {
    const sent = captureFetch();
    await node().runGoverned(shell('deploy --token=Zx9Zx9Zx9'), { action_type: 'deploy', declared_goal: GOAL },
      async () => { throw new Error(failure); }).catch(() => {});
    await node().updateOutcome('act_1', { status: 'failed', error_message: failure, output_summary: failure });
    expect(JSON.stringify(sent)).toContain('Command failed: deploy --token=[REDACTED]');
    expect(JSON.stringify(sent)).not.toContain('Zx9Zx9Zx9');
  });

  it('masks the secret in failure text from the OpenClaw plugin', async () => {
    const sent = await callOpenClaw('bash', { command: 'deploy --token=Zx9Zx9Zx9' }, failure);
    expect(JSON.stringify(sent)).toContain('Command failed: deploy --token=[REDACTED]');
    expect(JSON.stringify(sent)).not.toContain('Zx9Zx9Zx9');
  });

  it.each([
    ['a command too long to send', 'bash', (secret) => ({ command: `deploy --token=${secret} ${'x'.repeat(8300)}` })],
    ['a tool without an act', 'cron', (secret) => ({ run: `deploy --token=${secret}` })],
    ['a tool whose goal shows no input', 'apply_patch', (secret) => ({ input: `+token=${secret}` })],
    ['a secret field', 'cron', (secret) => ({ apiToken: secret, secret: { value: [secret] } })],
  ])('keeps two OpenClaw calls apart when no act can: %s', async (_name, tool, params) => {
    const goal = async (secret) => {
      const sent = await callOpenClaw(tool, params(secret));
      expect(JSON.stringify(sent)).not.toContain(secret);
      const goals = sent.map((request) => request.body.declared_goal).filter(Boolean);
      expect(new Set(goals).size).toBe(1);
      return goals[0];
    };
    expect(await goal('Zx9Zx9Zx9')).toBe(await goal('Zx9Zx9Zx9'));
    expect(await goal('Zx9Zx9Zx9')).not.toBe(await goal('Qw7Qw7Qw7'));
  });

  it('shows the next line of a command inside a tool input', async () => {
    const [request] = await callOpenClaw('cron', { run: 'deploy --token=abc\nreboot' });
    expect(request.body.declared_goal).toContain('reboot');
    // The server counts repeated asks by command word. The note must not be one.
    expect(commandShapeKey(request.body.declared_goal)).toBe(commandShapeKey('cron: {"run":"deploy --token=[REDACTED]\\nreboot"}'));
  });

  it('keeps durable approvals working for a script or URL with a masked value', async () => {
    const run = (act) => node().runGoverned(act, { action_type: 'deploy', declared_goal: GOAL, approval_window_seconds: 3600 }, async () => 'ran');
    const sent = captureFetch();
    const act = { ...shell('node a.mjs'), script: { path: 'a.mjs', content_excerpt: 'const token = process.env.TOKEN;' } };
    await run(act).catch((error) => expect(error.message).not.toMatch(/without credentials/));
    expect(sent[0].body.act.fingerprint).toMatch(/^hmac-sha256:/);
    await expect(run(shell('deploy --token=abc'))).rejects.toThrow(/without credentials/);
  });
});

describe('client masks', () => {
  const cjs = createRequire(import.meta.url)('../../sdk/index.cjs');
  const MASKS = [
    ['sdk/dashclaw.js', (command) => scrubAct(shell(command)).command],
    ['sdk/index.cjs', (command) => cjs.scrubAct(shell(command)).command],
  ];

  it.each(MASKS)('%s hides secrets and no command', (_name, mask) => {
    for (const { command, masked } of vectors.commands) expect(mask(command)).toBe(masked);
    for (const { text, masked } of vectors.secrets) expect(mask(text.replace('{V}', 'Zx9'.repeat(8)))).toBe(masked);
  });

  it('the Node SDK masks and binds the input of a tool call', async () => {
    const act = (run) => ({ kind: 'tool', tool: { name: 'cron', input_excerpt: JSON.stringify({ run }) } });
    const sent = captureFetch();
    for (const run of [APPROVED, OTHER_VALUE, REBOOT]) await node().guard({ action_type: 'other', declared_goal: GOAL, act: act(run) });
    const [approved, other, reboot] = sent.map((request) => request.body.act);
    expect(approved.tool.input_excerpt).toBe('{"run":"deploy --token=[REDACTED]"}');
    expect(other.tool).toEqual(approved.tool);
    expect(other.fingerprint).not.toBe(approved.fingerprint);
    expect(reboot.tool.input_excerpt).toContain(';reboot');
  });

  // Every field that can carry text.
  const FIELDS = [['sdk/dashclaw.js', scrubAct], ['sdk/index.cjs', cjs.scrubAct]].flatMap(([file, scrub]) => [
    [`${file} command`, (text) => scrub({ command: text }).command],
    [`${file} statement`, (text) => scrub({ statement: text }).statement],
    [`${file} script`, (text) => scrub({ script: { content_excerpt: text } }).script.content_excerpt],
    [`${file} url`, (text) => scrub({ request: { url: text } }).request.url],
    [`${file} body`, (text) => scrub({ request: { body_excerpt: text } }).request.body_excerpt],
    [`${file} file`, (text) => scrub({ file: { content_excerpt: text } }).file.content_excerpt],
  ]);

  it.each(FIELDS)('%s ends a masked value at a separator', (_name, mask) => {
    for (const { text, masked } of vectors.text) expect(mask(text)).toBe(masked);
  });

  it.each(FIELDS)('%s masks a quoted value whole', (_name, mask) => {
    for (const { text, masked } of vectors.quoted) expect(mask(text)).toBe(masked);
  });

  it.each(FIELDS)('%s never takes code for a quoted value', (_name, mask) => {
    for (const text of vectors.visible) expect(mask(text)).toBe(text);
  });

  it.each(FIELDS)('%s shows a quoted value the text runs, and only that', (_name, mask) => {
    for (const text of vectors.runs.visible) expect(mask(text)).toBe(text);
    for (const { text, masked } of vectors.runs.masked) expect(mask(text)).toBe(masked);
  });

  it('both Node masks read the input of a tool call', () => {
    for (const scrub of [scrubAct, cjs.scrubAct]) {
      expect(scrub({ kind: 'tool', tool: { name: 'cron', input_excerpt: '{"run":"deploy --token=abc;reboot"}' } }).tool.input_excerpt)
        .toBe('{"run":"deploy --token=[REDACTED];reboot"}');
    }
  });

  it('both Node masks read the names in the input of a tool call', () => {
    for (const scrub of [scrubAct, cjs.scrubAct]) {
      const mask = (text) => scrub({ tool: { input_excerpt: text } }).tool.input_excerpt;
      for (const { text, masked } of vectors.named.masked) expect(mask(text)).toBe(masked);
      for (const text of vectors.named.visible) expect(mask(text)).toBe(text);
      const started = performance.now();
      for (const unit of ['{', '{"token":', '{"token":"', '"', '\\', '{"a_key":[', '\\"', '["a",']) mask(`{${unit.repeat(65536 / unit.length)}`);
      expect(performance.now() - started).toBeLessThan(5000);
    }
  });

  it.each([['sdk/dashclaw.js', scrubAct], ['sdk/index.cjs', cjs.scrubAct]])(
    '%s leaves a value in backticks visible in every file', (_name, scrub) => {
      for (const path of [...vectors.backticks.files, undefined, 7]) {
        for (const text of vectors.backticks.visible) {
          expect(scrub({ kind: 'file', file: { path, content_excerpt: text } }).file.content_excerpt).toBe(text);
        }
      }
    });

  it.each([['sdk/dashclaw.js', scrubAct], ['sdk/index.cjs', cjs.scrubAct]])(
    '%s masks a value apart from its key in a settings file and no command', (_name, scrub) => {
      const mask = (path, text) => scrub({ kind: 'file', file: { path, content_excerpt: text } }).file.content_excerpt;
      const { files, others, masked, bare, only, visible } = vectors.settings;
      for (const path of files) {
        for (const row of masked) expect(mask(path, row.text)).toBe(row.masked);
        for (const { text, masked: hidden, other = text } of bare) expect(mask(path, text)).toBe(path.endsWith('.toml') ? other : hidden);
        for (const text of visible) expect(mask(path, text)).toBe(text);
        for (const row of only) expect(mask(path, row.text)).toBe(row.files.includes(path) ? row.masked : row.text);
        const started = performance.now();
        for (const unit of ['token', 'token= ', 'token=\n ', 'token=\\\n', ' ', '\n', 'token= "a']) mask(path, unit.repeat(65536 / unit.length));
        expect(performance.now() - started).toBeLessThan(5000);
      }
      for (const path of [...others, undefined, 7]) {
        for (const { text, other = text } of [...masked, ...bare, ...only]) expect(mask(path, text)).toBe(other);
      }
    });

  it.each(FIELDS)('%s stays fast on long repeated input', (_name, mask) => {
    const started = performance.now();
    for (const unit of ['token="', "token='", 'token="a" ', 'token ', '|', '$a', "'", '\\', '\n ', ';a=', ';a=b ', ';env -a ', '$token;', 'a=(', 'a=( ', '\\\n', '"a://', ';rm ', 'token="a1b2c3d4e5f6g7h8" ']) mask(unit.repeat(65536 / unit.length));
    mask(`a=("${'$aaaa'.repeat(5000)}\n) token="a b"`); // a list element without its last quote
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it('the OpenClaw plugin hides secrets and no command', async () => {
    for (const { command, masked } of vectors.commands) {
      expect((await actSent(throughOpenClaw, command)).command).toBe(masked);
    }
    for (const { text, masked } of vectors.secrets) {
      expect((await actSent(throughOpenClaw, text.replace('{V}', 'Zx9'.repeat(8)))).command).toBe(masked);
    }
  });

  it('the OpenClaw plugin masks a quoted value whole and never takes code for one', async () => {
    for (const { text, masked } of vectors.quoted) expect((await actSent(throughOpenClaw, text)).command).toBe(masked);
    for (const text of vectors.visible) expect((await actSent(throughOpenClaw, text)).command).toBe(text);
  });

  it('the Node SDK and the OpenClaw plugin compute the shared fingerprint', async () => {
    for (const [, send] of CLIENTS) {
      expect((await actSent(send, vectors.fingerprint.act.command)).fingerprint).toBe(vectors.fingerprint.value);
    }
  });
});
