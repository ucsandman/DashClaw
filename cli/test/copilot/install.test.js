import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DEADLINE_MARGIN_SECONDS, hookFilePath, install, runtime, uninstall } from '../../lib/copilot/install.js';

const logger = { log() {} };

function makeCtx(overrides = {}) {
  const homeDir = mkdtempSync(join(tmpdir(), 'dashclaw-copilot-'));
  return {
    homeDir, env: {}, logger, runtime, hookTimeoutSeconds: 180,
    adapterCommand: (script, extra = []) => ['python3', `"/hooks/adapters/${script}"`, '--agent-id', 'copilot', ...extra].join(' '),
    ...overrides,
  };
}
const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
const seed = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
const foreign = { type: 'command', bash: './mine.sh' };

test('writes one entry per event, with a deadline shorter than the hook timeout', async () => {
  const ctx = makeCtx();
  const result = await install(ctx, { project: ctx.homeDir });
  const path = join(ctx.homeDir, '.copilot', 'hooks', 'dashclaw.json');
  assert.deepEqual(result.configPaths, [path]);
  const config = read(path);
  assert.equal(config.version, 1);
  assert.deepEqual(Object.keys(config.hooks).sort(), ['postToolUse', 'postToolUseFailure', 'preToolUse']);
  const [pre] = config.hooks.preToolUse;
  assert.match(pre.command, /dashclaw_pretool_copilot\.py" --agent-id copilot --deadline 180$/);
  assert.equal(pre.type, 'command');
  // Seconds. Copilot lets the call run when timeoutSec passes.
  assert.equal(pre.timeoutSec, 180 + DEADLINE_MARGIN_SECONDS);
  assert.equal('matcher' in pre, false);
  assert.match(config.hooks.postToolUse[0].command, /dashclaw_posttool_copilot/);
  assert.ok(result.restart);
});

test('re-install leaves one set of entries and keeps foreign ones', async () => {
  const ctx = makeCtx();
  const path = hookFilePath(ctx.homeDir);
  const original = JSON.stringify({ version: 1, disableAllHooks: true, hooks: { preToolUse: [foreign], sessionStart: [foreign] } });
  seed(path, original);
  await install(ctx, { project: ctx.homeDir });
  await install(ctx, { project: ctx.homeDir });
  const config = read(path);
  assert.equal(config.hooks.preToolUse.length, 2);
  assert.deepEqual(config.hooks.preToolUse[0], foreign);
  assert.equal(config.hooks.postToolUse.length, 1);
  assert.equal(config.disableAllHooks, undefined);
  assert.equal(readFileSync(`${path}.dashclaw-bak`, 'utf8'), original);

  await uninstall({ homeDir: ctx.homeDir, env: {}, logger });
  assert.deepEqual(read(path).hooks, { preToolUse: [foreign], sessionStart: [foreign] });
  assert.ok(existsSync(`${path}.dashclaw-bak`));
});

test('invalid config aborts, names the file and is left alone', async () => {
  for (const text of ['{ nope', '{"version":1,"hooks":{"preToolUse":{}}}']) {
    const ctx = makeCtx();
    const path = hookFilePath(ctx.homeDir);
    seed(path, text);
    await assert.rejects(install(ctx, { project: ctx.homeDir }), (err) => err.message.includes(path));
    assert.equal(readFileSync(path, 'utf8'), text);
  }
});

test('uninstall removes a file that held only our hooks, and is safe to repeat', async () => {
  const ctx = makeCtx();
  const path = hookFilePath(ctx.homeDir);
  await install(ctx, { project: ctx.homeDir });
  await install(ctx, { project: ctx.homeDir });
  await uninstall({ homeDir: ctx.homeDir, env: {}, logger });
  assert.equal(existsSync(path), false);
  assert.equal(existsSync(`${path}.dashclaw-bak`), false);
  assert.deepEqual((await uninstall({ homeDir: ctx.homeDir, env: {}, logger })).configPaths, []);
});

test('honours COPILOT_HOME', async () => {
  const ctx = makeCtx();
  ctx.env = { COPILOT_HOME: join(ctx.homeDir, 'elsewhere') };
  const { configPaths } = await install(ctx, { project: ctx.homeDir });
  assert.deepEqual(configPaths, [join(ctx.homeDir, 'elsewhere', 'hooks', 'dashclaw.json')]);
  assert.equal(existsSync(join(ctx.homeDir, '.copilot')), false);
});

test('warns when the project switches hooks off', async () => {
  const ctx = makeCtx();
  const path = join(ctx.homeDir, 'repo', '.github', 'copilot', 'settings.json');
  seed(path, '{"disableAllHooks":true}');
  const { notes } = await install(ctx, { project: join(ctx.homeDir, 'repo') });
  assert.ok(notes.some((n) => n.includes(path)));
});
