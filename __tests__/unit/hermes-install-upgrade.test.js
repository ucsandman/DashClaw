import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as jsYaml from 'js-yaml';
import { afterEach, describe, expect, it } from 'vitest';

const repoRoot = process.cwd();
const OLD_MATCHER = '^(Bash|Edit|Write|MultiEdit|terminal|str_replace_editor|create_file)$';

describe('install-hermes-plugin upgrade', () => {
  let home;
  afterEach(() => home && rmSync(home, { recursive: true, force: true }));

  // The script is bash; Windows owners run the .ps1 twin, checked below as text.
  it.skipIf(process.platform === 'win32')('widens the matcher of an earlier install and keeps the owner\'s edits', () => {
    home = mkdtempSync(path.join(tmpdir(), 'dashclaw-hermes-'));
    const configPath = path.join(home, 'config.yaml');
    const run = () => execFileSync('bash', [path.join(repoRoot, 'scripts/install-hermes-plugin.sh')], {
      env: { ...process.env, HERMES_HOME: home }, stdio: 'pipe',
    });

    mkdirSync(home, { recursive: true });
    writeFileSync(configPath, 'model: some-model\n');
    run();
    const fresh = readFileSync(configPath, 'utf8');
    expect(jsYaml.load(fresh).hooks.pre_tool_call[0].matcher).toBe('.*');

    const edited = fresh
      .replaceAll('matcher: ".*"', `matcher: "${OLD_MATCHER}"`)
      .replace('hooks_auto_accept: false', 'hooks_auto_accept: true');
    expect(edited).not.toBe(fresh);
    writeFileSync(configPath, edited);
    chmodSync(configPath, 0o600);

    for (let i = 0; i < 2; i += 1) {
      run();
      const text = readFileSync(configPath, 'utf8');
      const config = jsYaml.load(text);
      expect(config.model).toBe('some-model');
      expect(config.hooks.pre_tool_call).toHaveLength(1);
      expect(config.hooks.pre_tool_call[0].matcher).toBe('.*');
      expect(config.hooks.post_tool_call[0].matcher).toBe('.*');
      expect(config.hooks_auto_accept).toBe(true);
      expect(statSync(configPath).mode & 0o777).toBe(0o600);
    }
  }, 30_000);

  it('the PowerShell installer replaces the same text', () => {
    const [sh, ps1] = ['sh', 'ps1'].map((ext) => readFileSync(path.join(repoRoot, `scripts/install-hermes-plugin.${ext}`), 'utf8'));
    for (const script of [sh, ps1]) {
      expect(script).toContain(`'matcher: "${OLD_MATCHER}"'`);
      expect(script).toContain(`'matcher: ".*"'`);
    }
  });
});
