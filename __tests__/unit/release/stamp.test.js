import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stampText } from '../../../scripts/release/lib/context.mjs';

const json = (value, eol = '\n') => `${JSON.stringify(value, null, 2)}\n`.replace(/\n/g, eol);

describe('stampText', () => {
  it('stamps a json version and leaves every other byte alone', () => {
    const text = json({ name: 'x', version: '0.0.0-dev', dependencies: { y: '0.0.0-dev' } });
    const out = stampText(text, { file: 'package.json', kind: 'json', keys: ['version'] }, '1.2.3', '1.2.3');
    expect(out).toBe(text.replace('"version": "0.0.0-dev"', '"version": "1.2.3"'));
  });

  it('stamps the root package of a lockfile (packages..version), not the others', () => {
    const lock = {
      version: '0.0.0-dev',
      packages: { '': { version: '0.0.0-dev' }, 'node_modules/y': { version: '4.0.0' } },
    };
    const out = stampText(json(lock), { file: 'l', kind: 'json', keys: ['version', 'packages..version'] }, '1.2.3');
    expect(JSON.parse(out)).toEqual({
      version: '1.2.3',
      packages: { '': { version: '1.2.3' }, 'node_modules/y': { version: '4.0.0' } },
    });
  });

  it('stamps every package entry of server.json (packages.*.version)', () => {
    const server = { version: '0.0.0-dev', packages: [{ version: '0.0.0-dev' }, { identifier: 'no-version' }] };
    const out = stampText(json(server), { file: 's', kind: 'json', keys: ['version', 'packages.*.version'] }, '2.0.0');
    expect(JSON.parse(out)).toEqual({ version: '2.0.0', packages: [{ version: '2.0.0' }, { identifier: 'no-version' }] });
  });

  it('preserves CRLF line endings, tab indents and a missing final newline', () => {
    const rule = { file: 'p', kind: 'json', keys: ['version'] };
    const crlf = json({ version: '0.0.0-dev', a: [1] }, '\r\n');
    expect(stampText(crlf, rule, '1.0.0')).toBe(crlf.replace('0.0.0-dev', '1.0.0'));
    const tabs = JSON.stringify({ version: '0.0.0-dev' }, null, '\t');
    expect(stampText(tabs, rule, '1.0.0')).toBe(tabs.replace('0.0.0-dev', '1.0.0'));
  });

  it('refuses a json file that stamping would reformat', () => {
    const rule = { file: 'p.json', kind: 'json', keys: ['version'] };
    expect(() => stampText('{\n  "version": "0.0.0-dev", "files": ["a"]\n}\n', rule, '1.0.0'))
      .toThrow(/p\.json does not round-trip/);
  });

  it('writes the PEP 440 spelling into pyproject.toml', () => {
    const text = '[project]\nname = "x"\nversion = "0.0.0.dev0"\nrequires-python = ">=3.9"\n';
    const out = stampText(text, { file: 't', kind: 'toml-version', pep440: true }, '1.2.3-dev', '1.2.3.dev0');
    expect(out).toBe(text.replace('version = "0.0.0.dev0"', 'version = "1.2.3.dev0"'));
  });

  it('stamps the yaml version line only, keeping CRLF', () => {
    const text = 'name: x\r\nversion: 0.0.0-dev\r\nmin_version: 1\r\n';
    const out = stampText(text, { file: 'y', kind: 'yaml-version' }, '3.5.1');
    expect(out).toBe(text.replace('version: 0.0.0-dev\r\n', 'version: 3.5.1\r\n'));
  });

  it('throws on a missing version line, an unknown kind or an unknown key', () => {
    expect(() => stampText('name = "x"\n', { file: 't', kind: 'toml-version' }, '1.0.0')).toThrow(/no version line/);
    expect(() => stampText('name: x\n', { file: 'y', kind: 'yaml-version' }, '1.0.0')).toThrow(/no version line/);
    expect(() => stampText('x', { file: 'z', kind: 'ini' }, '1.0.0')).toThrow(/unknown kind/);
    expect(() => stampText(json({}), { file: 'j', kind: 'json', keys: ['nope'] }, '1.0.0')).toThrow(/unknown key path/);
  });
});

// A release commit (release branch or tag) carries real versions on purpose.
function onReleaseCommit() {
  try {
    execFileSync('git', ['cat-file', '-e', 'HEAD:release/stamp.json'], { stdio: 'ignore' });
    return true;
  } catch {
    return !existsSync(join(process.cwd(), '.git')) && existsSync(join(process.cwd(), 'release/stamp.json'));
  }
}

describe.skipIf(onReleaseCommit())('this repo commits no real version', () => {
  const manifest = JSON.parse(readFileSync('release.json', 'utf8'));
  const rules = Object.values(manifest.units).flatMap((unit) => unit.stamp || []);

  it('has stamp rules to check', () => {
    expect(rules.length).toBeGreaterThanOrEqual(10);
    expect(manifest.placeholder).toBe('0.0.0-dev');
  });

  it.each(rules.map((rule) => [rule.file, rule]))('%s holds the placeholder', (file, rule) => {
    expect(existsSync(file)).toBe(true);
    const text = readFileSync(file, 'utf8');
    // Stamping the placeholder over itself is a no-op only if every stamped field already holds it.
    expect(stampText(text, rule, manifest.placeholder, '0.0.0.dev0')).toBe(text);
  });
});
