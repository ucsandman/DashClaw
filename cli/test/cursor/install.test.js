import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { hookCommand } from '../../lib/seams/common.js';
import { cursorHooksPath, grokHooksPath, install, readVersionLine, uninstall, versionNotes } from '../../lib/cursor/install.js';

const quiet = { log() {} };

function makeCtx(overrides = {}) {
  const homeDir = mkdtempSync(join(tmpdir(), 'dashclaw-cursor-'));
  const adaptersDir = join(homeDir, '.dashclaw', 'cursor-hooks', 'adapters');
  return {
    homeDir, env: {}, logger: quiet, hookTimeoutSeconds: 180, adaptersDir, pythonName: 'python3',
    adapterCommand: (script, extra = [], python = '/usr/bin/python3') => hookCommand(python, join(adaptersDir, script), ['--agent-id', 'cursor', ...extra]),
    ...overrides,
  };
}
const noVersions = { versionLine: () => null };
const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
function seed(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
}

test('writes both hook files in the shape each program reads', async () => {
  const ctx = makeCtx();
  const result = await install(ctx, noVersions);
  const cursorPath = cursorHooksPath(ctx.homeDir);
  const grokPath = grokHooksPath(ctx.homeDir);
  assert.deepEqual(result.configPaths, [cursorPath, grokPath]);

  const cursor = read(cursorPath);
  assert.equal(cursor.version, 1);
  assert.deepEqual(Object.keys(cursor.hooks).sort(), ['postToolUse', 'postToolUseFailure', 'preToolUse']);
  const [pre] = cursor.hooks.preToolUse;
  assert.equal(pre.failClosed, true);
  assert.equal(pre.timeout, 210); // seconds, longer than the adapter's own watchdog
  assert.match(pre.command, /^\/usr\/bin\/python3 -E -s ".*dashclaw_pretool_cursor\.py" --agent-id cursor --registration cursor-user$/);
  assert.equal('matcher' in pre, false);
  assert.match(cursor.hooks.postToolUse[0].command, /dashclaw_posttool_cursor/);

  const grok = read(grokPath);
  assert.equal(grok.hooks.PreToolUse.length, 1);
  assert.equal('matcher' in grok.hooks.PreToolUse[0], false);
  const [hook] = grok.hooks.PreToolUse[0].hooks;
  assert.equal(hook.type, 'command');
  assert.equal(hook.failClosed, true);
  assert.equal(hook.timeout, 210);
  assert.match(hook.command, /--registration grok-user$/);
  assert.equal(grok.hooks.PostToolUse.length, 1);
  assert.equal(grok.hooks.PostToolUseFailure.length, 1);
});

test('the Cursor file never holds a comment sequence', async () => {
  const ctx = makeCtx();
  await install(ctx, noVersions);
  assert.equal(readFileSync(cursorHooksPath(ctx.homeDir), 'utf8').includes('//'), false);
});

test('merges with foreign hooks, twice leaves one set, one backup of the original', async () => {
  const ctx = makeCtx();
  const cursorPath = cursorHooksPath(ctx.homeDir);
  const grokPath = grokHooksPath(ctx.homeDir);
  const cursorBefore = { version: 1, extra: true, hooks: { preToolUse: [{ command: './mine.sh', matcher: 'Shell' }], stop: [{ command: './stop.sh' }] } };
  const grokBefore = { hooks: { PreToolUse: [{ matcher: 'write', hooks: [{ type: 'command', command: './theirs.sh' }] }] } };
  seed(cursorPath, cursorBefore);
  seed(grokPath, grokBefore);
  await install(ctx, noVersions);
  await install(ctx, noVersions);
  const cursor = read(cursorPath);
  assert.equal(cursor.extra, true);
  assert.equal(cursor.hooks.preToolUse.length, 2);
  assert.deepEqual(cursor.hooks.preToolUse[0], cursorBefore.hooks.preToolUse[0]);
  assert.deepEqual(cursor.hooks.stop, cursorBefore.hooks.stop);
  assert.equal(cursor.hooks.postToolUse.length, 1);
  const grok = read(grokPath);
  assert.equal(grok.hooks.PreToolUse.length, 2);
  assert.deepEqual(grok.hooks.PreToolUse[0], grokBefore.hooks.PreToolUse[0]);
  assert.deepEqual(read(`${cursorPath}.dashclaw-bak`), cursorBefore);

  await uninstall({ homeDir: ctx.homeDir, env: {}, logger: quiet });
  assert.deepEqual(read(cursorPath), cursorBefore);
  assert.deepEqual(read(grokPath), grokBefore);
});

test('a foreign hook in the same matcher group as ours survives', async () => {
  const ctx = makeCtx();
  const grokPath = grokHooksPath(ctx.homeDir);
  seed(grokPath, { hooks: { PreToolUse: [{ hooks: [
    { type: 'command', command: './theirs.sh' }, { type: 'command', command: 'python3 dashclaw_pretool_cursor.py' }] }] } });
  await uninstall({ homeDir: ctx.homeDir, env: {} });
  assert.deepEqual(read(grokPath), { hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: './theirs.sh' }] }] } });
});

test('an unreadable file aborts, names the file, and leaves both files alone', async () => {
  for (const pick of [cursorHooksPath, grokHooksPath]) {
    const ctx = makeCtx();
    const bad = pick(ctx.homeDir);
    seed(bad, '{ "version": 1, // note\n');
    await assert.rejects(install(ctx, noVersions), (err) => err.message.includes(bad));
    assert.equal(readFileSync(bad, 'utf8'), '{ "version": 1, // note\n');
    const other = pick === cursorHooksPath ? grokHooksPath(ctx.homeDir) : cursorHooksPath(ctx.homeDir);
    assert.equal(existsSync(other), false);
  }
});

test('a value Cursor would strip as a comment aborts instead of installing a dead hook', async () => {
  const ctx = makeCtx();
  seed(cursorHooksPath(ctx.homeDir), { version: 1, hooks: { stop: [{ command: 'curl https://example.com' }] } });
  await assert.rejects(install(ctx, noVersions), /strips it as a comment/);
  assert.equal(existsSync(grokHooksPath(ctx.homeDir)), false);
});

test('hooks that are not lists, or a bad version, abort', async () => {
  for (const value of [{ version: 1, hooks: { stop: {} } }, { version: 1, hooks: [] }, { version: '1', hooks: {} }]) {
    const ctx = makeCtx();
    seed(cursorHooksPath(ctx.homeDir), value);
    await assert.rejects(install(ctx, noVersions), /hooks\.json/);
  }
});

test('unknown event names and a missing version are reported', async () => {
  const ctx = makeCtx();
  seed(cursorHooksPath(ctx.homeDir), { hooks: { madeUpEvent: [{ command: './x.sh' }] } });
  const { notes } = await install(ctx, noVersions);
  assert.ok(notes.some((n) => n.includes('madeUpEvent') && n.startsWith('WARNING')));
  assert.ok(notes.some((n) => n.includes('no "version"')));
  assert.equal(read(cursorHooksPath(ctx.homeDir)).version, 1);
});

test('GROK_HOME moves the grok file', async () => {
  const ctx = makeCtx();
  const grokHome = join(ctx.homeDir, 'elsewhere');
  ctx.env = { GROK_HOME: grokHome };
  const { configPaths } = await install(ctx, noVersions);
  assert.equal(configPaths[1], join(grokHome, 'hooks', 'dashclaw.json'));
  await uninstall({ homeDir: ctx.homeDir, env: ctx.env });
  assert.equal(existsSync(configPaths[1]), false);
});

test('--project also writes the project file without naming this home, and uninstall finds it again', async () => {
  const ctx = makeCtx();
  const project = mkdtempSync(join(tmpdir(), 'dashclaw-cursor-project-'));
  const { configPaths, notes } = await install(ctx, { ...noVersions, project });
  const path = cursorHooksPath(project);
  assert.equal(configPaths[2], path);
  const [pre] = read(path).hooks.preToolUse;
  assert.match(pre.command, /--registration cursor-project$/);
  if (process.platform !== 'win32') {
    assert.ok(pre.command.startsWith('python3 -E -s "$HOME/.dashclaw/cursor-hooks/adapters/'));
    assert.equal(readFileSync(path, 'utf8').includes(ctx.homeDir), false);
  }
  assert.ok(notes.some((n) => n.includes('cloud')));
  // No --project here: a file left behind would refuse every call in that project.
  const removed = await uninstall({ homeDir: ctx.homeDir, env: {} });
  assert.ok(removed.configPaths.includes(path));
  assert.equal(existsSync(path), false);
});

test('uninstall leaves files that hold nothing of ours', async () => {
  const ctx = makeCtx();
  const path = cursorHooksPath(ctx.homeDir);
  seed(path, { version: 1, hooks: {} });
  assert.deepEqual((await uninstall({ homeDir: ctx.homeDir, env: {} })).configPaths, []);
  assert.deepEqual(read(path), { version: 1, hooks: {} });
});

test('an installed Claude Code hook is named, and its file is not touched', async () => {
  const ctx = makeCtx();
  const claude = join(ctx.homeDir, '.claude', 'settings.json');
  const text = '{"hooks":{"PreToolUse":[{"hooks":[{"type":"command","command":"python dashclaw_pretool.py"}]}]}}';
  seed(claude, text);
  const { notes } = await install(ctx, noVersions);
  assert.ok(notes.some((n) => n.includes('twice in the ledger')));
  assert.equal(readFileSync(claude, 'utf8'), text);
});

test('version notes read the text, not the binary name', () => {
  const notes = (lines) => versionNotes((bin) => lines[bin] ?? null);
  assert.deepEqual(notes({}), []);
  assert.deepEqual(notes({ grok: 'grok 1.0.122 (6601fc1d2a9d)', cursor: '3.23.23' }), []);
  assert.match(notes({ grok: 'grok 1.0.70 (abc)' })[0], /ignore failClosed/);
  assert.match(notes({ 'cursor-agent': 'grok 1.0.70 (abc)' })[0], /`cursor-agent` is grok/);
  assert.match(notes({ grok: 'grok 2.0.30 (abc)' })[0], /never run/);
  assert.match(notes({ 'cursor-agent': '2026.11.19-3e2a980' })[0], /legacy Cursor CLI/);
  assert.match(notes({ cursor: '2.3.41' })[0], /CANNOT be blocked/);
  assert.match(notes({ grok: '0.0.23' })[0], /not a version/);
});

test('a program that is absent or fails gives no version line', () => {
  assert.equal(readVersionLine('x', {}, () => ({ error: new Error('ENOENT') })), null);
  assert.equal(readVersionLine('x', {}, () => ({ status: 1, stdout: 'boom' })), null);
  assert.equal(readVersionLine('x', {}, () => ({ status: 0, stdout: '3.1.0\nabc\nx64\n' })), '3.1.0');
});
