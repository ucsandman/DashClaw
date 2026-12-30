import { describe, expect, it } from 'vitest';
import { targetPrefixCovers, targetPrefixMatches } from '@/lib/policy-shapes';
import { readScope, ruleScopeProblem, scopeProblem } from '@/lib/rule-scope';
import { validatePolicy } from '@/lib/validate.js';

const request = (url: string) => ({ act: { kind: 'http', request: { method: 'POST', url } } });

describe('a rule fires however its host or folder is written', () => {
  const pay = 'https://pay.example.com/v1';

  it.each([
    ['a full address', 'https://pay.example.com', pay],
    ['a full address with a slash', 'https://pay.example.com/', pay],
    ['a full address with a folder', 'https://pay.example.com/v1', 'https://pay.example.com/v1/charges'],
    ['another scheme', 'http://pay.example.com', pay],
    ['no scheme but two slashes', '//pay.example.com', pay],
    ['a user name in the address', 'https://bot@pay.example.com', pay],
    ['a query in the address', 'https://pay.example.com/v1?mode=live', pay],
    ['a slash after the host', 'pay.example.com/', pay],
    ['a star for subdomains', '*.example.com', pay],
    ['a star for subdomains, the host itself', '*.pay.example.com', pay],
    ['a star in a full address', 'https://*.example.com/*', pay],
    ['a dot in front', '.example.com', pay],
    ['a dot in front of one label', '.internal', 'https://db.internal/x'],
    ['a dot after the host', 'pay.example.com.', pay],
    ['spaces around it', '  pay.example.com ', pay],
    ['other letter case', 'https://PAY.Example.com', pay],
    ['the usual https port', 'pay.example.com:443', pay],
    ['the usual http port', 'pay.example.com:80', 'http://pay.example.com/v1'],
    ['a port and a full address', 'https://pay.example.com:8443', 'https://pay.example.com:8443/v1'],
    ['a port and a dot after the host', 'pay.example.com:8443', 'https://pay.example.com.:8443/v1'],
    ['a star after the host', 'pay.example.com/*', pay],
    ['stars after a folder', 'example.com/team/**', 'https://example.com/team/a'],
    ['letters outside ASCII', 'bücher.example', 'https://bücher.example/x'],
    ['an IPv6 address without brackets', '::1', 'http://[::1]:3000/x'],
    ['a long IPv6 address', '[0:0:0:0:0:0:0:1]', 'http://[::1]/x'],
    ['an IPv4 address as a number', '2130706433', 'http://127.0.0.1/x'],
  ])('%s', (_name, prefix, url) => {
    expect(targetPrefixMatches(prefix, { target: 'https://docs.test', ...request(url) })).toBe(true);
    expect(targetPrefixMatches(prefix, { target: url })).toBe(true);
    expect(targetPrefixMatches(prefix, { target: 'x', write_paths: ['notes.md', url] })).toBe(true);
    expect(scopeProblem(prefix)).toBeNull();
  });

  it.each([
    ['a full address and a bare host', 'https://pay.example.com', 'pay.example.com'],
    ['a star and a bare host', '*.example.com', 'api.example.com'],
    ['a dot in front and a bare host', '.example.com', 'api.example.com'],
    ['stars after a project folder', 'src/**', 'src/a/b.ts'],
    ['one star after a project folder', 'deploy/*', 'deploy/prod.yml'],
    ['spaces around a project folder', ' src/ ', 'src/a.ts'],
    ['a star and a file ending', '*.pem', 'server.pem'],
  ])('%s', (_name, prefix, target) => {
    expect(targetPrefixMatches(prefix, { target })).toBe(true);
    expect(scopeProblem(prefix)).toBeNull();
  });

  it.each([
    ['a folder without a slash', 'src', 'src/a.ts'],
    ['a dot and a slash in front', './src/', 'src/a.ts'],
    ['a Windows folder', 'C:\\Projects\\', 'C:\\Projects\\app\\a.ts'],
    ['a Windows folder with a star', 'C:\\Projects\\*', 'C:\\Projects\\app\\a.ts'],
    ['a Windows folder without a slash at the end', 'C:\\Projects', 'C:\\Projects\\app\\a.ts'],
    ['a Windows folder, the other slash and case', 'c:/projects/', 'C:\\Projects\\app\\a.ts'],
    ['a project folder with a backslash', 'secrets\\', 'secrets/key.txt'],
    ['a project folder and a full path', 'src/', '/home/me/app/src/a.ts'],
    ['a project folder and a full Windows path', 'src/**', 'C:\\Projects\\app\\src\\a.ts'],
    ['a folder at any depth', '**/secrets/**', '/home/me/app/secrets/key.txt'],
    ['a file and a full path', '.env', '/home/me/app/.env'],
    ['a folder in the home folder', '~/.ssh/', '/home/me/.ssh/id_rsa'],
    ['a folder in the home folder on Windows', '~\\.ssh\\', 'C:\\Users\\me\\.ssh\\id_rsa'],
    ['the whole home folder', '~/', '/Users/me/notes.txt'],
    ['a folder with a dot in its name', 'conf.d/', '/etc/nginx/conf.d/x'],
    ['a file with a dot in its name', 'package.json', '/home/me/app/package.json'],
    ['a detour in the path', '/repo/src/', '/repo/x/../src/a.ts'],
    ['a step above the root', '/etc/', '/repo/../../etc/passwd'],
    ['a step above the drive', 'C:\\Windows\\', 'C:\\a\\..\\..\\Windows\\x'],
    ['a dot and two slashes in the path', '/repo/src/', '/repo//./src/a.ts'],
    ['a file address', 'file:///repo/src/', '/repo/src/a.ts'],
    ['this computer with a port', 'localhost', 'localhost:3000'],
    ['a port and a folder without a scheme', 'localhost:3000', 'localhost:3000/v1'],
    ['a file at any depth', '**/.env', 'C:\\Projects\\app\\.env'],
    ['everything on a drive', 'C:\\', 'C:\\Windows\\x'],
    ['everything', '/**', '/etc/hosts'],
  ])('reads a folder or file: %s', (_name, prefix, target) => {
    expect(targetPrefixMatches(prefix, { target })).toBe(true);
    expect(targetPrefixMatches(prefix, { target: 'x', write_paths: [target] })).toBe(true);
    expect(scopeProblem(prefix)).toBeNull();
  });

  it.each([
    ['a folder', 'pay.example.com', 'pay.example.com/v1/charges'],
    ['a port', 'pay.example.com', 'pay.example.com:8443'],
    ['a database port', '10.0.0.5', '10.0.0.5:5432/prod'],
    ['other letter case and a folder', 'pay.example.com/v1', 'PAY.example.com/v1/charges'],
  ])('reads a target without a scheme: %s', (_name, prefix, target) => {
    expect(targetPrefixMatches(prefix, { target })).toBe(true);
    expect(targetPrefixMatches(prefix, { target: 'x', write_paths: [target] })).toBe(true);
  });

  it('reads a port or folder in a target that is a full address', () => {
    expect(targetPrefixMatches('localhost:3000', { target: 'http://localhost:3000/v1' })).toBe(true);
    expect(targetPrefixMatches('example.com/team/', { target: 'https://example.com/team/a' })).toBe(true);
    expect(targetPrefixMatches('db.example.com', { target: 'postgres://app@DB.example.com:5432/prod' })).toBe(true);
  });
});

describe('a rule stays quiet when the call goes elsewhere', () => {
  it.each([
    ['a full address, another host', 'https://pay.example.com', 'https://docs.example.com/pay.example.com'],
    ['a full address, a host that ends the same', 'https://pay.example.com', 'https://notpay.example.com/x'],
    ['a full address, the parent host', 'https://pay.example.com', 'https://example.com/x'],
    ['a folder, another folder', 'https://example.com/team', 'https://example.com/teams/a'],
    ['a star, another domain', '*.example.com', 'https://example.com.other.test/x'],
    ['another port', 'pay.example.com:8443', 'https://pay.example.com/v1'],
    ['the https port and plain http', 'pay.example.com:443', 'http://pay.example.com/v1'],
    ['a mail address', 'boss@example.com', 'https://example.com/x'],
    ['a hidden file', '.env', 'https://example.com/env'],
    ['a Windows folder', 'C:\\Users\\', 'https://c/Users/x'],
    ['a Windows folder with slashes', 'C:/Users/', 'https://docs.test/Users/x'],
    ['a project folder', 'src/**', 'https://docs.test/src/a.ts'],
  ])('%s', (_name, prefix, url) => {
    expect(targetPrefixMatches(prefix, { target: 'notes', ...request(url) })).toBe(false);
    expect(targetPrefixMatches(prefix, { target: url })).toBe(false);
  });

  it.each([
    ['a hidden file and a longer name', '.env', 'prod.env'],
    ['a hidden file and its plain name', '.env', 'env'],
    ['a mail address and a host', 'boss@example.com', 'example.com'],
    ['a folder and a file beside it', 'src/**', 'src.ts'],
    ['a folder and one that ends the same', 'src/', '/home/me/app/mysrc/a.ts'],
    ['a folder of the project and one further down', 'src/', 'packages/a/src/x.ts'],
    ['a folder in a folder, in another order', 'app/src/', '/home/me/app/lib/src/x.ts'],
    ['a full path and the same path further down', '/etc/', '/home/me/etc/x'],
    ['another drive', 'C:\\Projects\\', 'D:\\Projects\\a.ts'],
    ['a host and a local folder of that name', 'github.com', '/home/me/go/src/github.com/org/main.go'],
    ['a host and a web root of that name', 'pay.example.com', '/var/www/pay.example.com/index.html'],
    ['the home folder and another place', '~/src/', '/srv/other/src/a.ts'],
    ['everything and an empty target', '/**', ' '],
    ['a step up from a project folder', 'src/', '../src/a.ts'],
    ['a detour that leaves the folder', '/Repo/src/', '/repo/src/../lib/a.ts'],
    ['a file and its example', '.env', '/home/me/app/.env.example'],
    ['a host and a longer host', 'pay.example.com', 'pay.example.com.other.test/v1'],
    ['a host and a mail address', 'example.com', 'boss@example.com'],
    ['a host inside a sentence', 'example.com', 'ask example.com/x about it'],
    ['a folder of a language', 'C#/src/', 'c/main.c'],
  ])('%s', (_name, prefix, target) => {
    expect(targetPrefixMatches(prefix, { target })).toBe(false);
  });
});

describe('a scope that cannot be read is refused with a reason', () => {
  const unreadable: Array<[string, unknown, RegExp]> = [
    ['two hosts with a comma', 'a.example.com, b.example.com', /more than one/],
    ['two hosts without a space', 'a.example.com,b.example.com', /more than one/],
    ['two full addresses', 'https://a.example.com https://b.example.com', /more than one/],
    ['two folders', 'src/**, docs/**', /more than one/],
    ['a host and a folder', 'pay.example.com, src/', /more than one/],
    ['a star in the middle', 'pay.*.com', /\*/],
    ['a star in a file name', 'src/*.ts', /\*/],
    ['only a star', '*', /\*/],
    ['a full address without a host', 'https://', /cannot read/],
    ['a full address with a space', 'https://pay example.com', /cannot read/],
    ['a full address with one slash', 'https:/pay.example.com', /cannot read/],
    ['a full address with backslashes', 'https:\\\\pay.example.com', /cannot read/],
    ['a full address without the colon', 'https//pay.example.com', /cannot read/],
    ['a port with a name', 'pay.example.com:https', /cannot read/],
    ['quotes around a host', '"pay.example.com"', /cannot read/],
    ['a comma left behind', 'pay.example.com,', /cannot read/],
    ['a range of addresses', '10.0.0.0/8', /cannot read/],
    ['a range of IPv6 addresses', '::1/128', /cannot read/],
    ['brackets around an address', '<https://pay.example.com>', /cannot read/],
    ['a folder with a comma left behind', 'src/,', /cannot read/],
    ['a choice in braces', '{pay,shop}.example.com', /\{ \}/],
    ['a port that does not exist', 'pay.example.com:99999', /cannot read/],
    ['the same on this computer', 'localhost:99999', /cannot read/],
    ['only spaces', '   ', /empty/],
    ['only the current folder', './**', /empty/],
  ];

  it.each(unreadable)('%s', (_name, prefix, reason) => {
    expect(scopeProblem(prefix)).toMatch(reason);
    for (const policy_type of ['require_approval', 'block_action_type', 'warn_action_type']) {
      const result = validatePolicy({ name: 'x', policy_type, rules: { action_types: ['api'], target_prefix: prefix } });
      expect(result.valid).toBe(false);
      expect(result.errors.join(' ')).toMatch(reason);
    }
  });

  it.each([
    ['no scope', undefined], ['null', null], ['an empty scope', ''],
    ['a file with a space', 'my notes.txt'], ['a hidden file', '.env'], ['a folder with brackets', 'C:\\Program Files (x86)\\'],
    ['a folder from the root', '/etc/'], ['a file with a comma', 'a,b'],
    ['a folder with a space', 'v1.2 final/'], ['a drive', 'C:/Users/'], ['a label with a number', 'ticket:123'],
    ['a label with a long number', 'order:123456'], ['a file with spaces and dots', 'my.report v2.pdf'], ['a folder with a date', 'backup:202412/'],
    ['a name with quotes in it', '"draft".txt'], ['a name with colons', 'urn:isbn:123'], ['a file address', 'file:///repo/src/'], ['a route', 'app/[...slug]/'], ['a version', '10.0.0'],
    ['a folder in brackets', '(auth)/'], ['a folder in angle brackets', '<T>/'], ['a drive and a number', 'D:/100'], ['a label and a number below it', 'feed:12/3'],
  ])('accepts %s', (_name, target_prefix) => {
    expect(scopeProblem(target_prefix)).toBeNull();
    expect(validatePolicy({ name: 'x', policy_type: 'require_approval', rules: { action_types: ['api'], target_prefix } }).valid).toBe(true);
  });

  it.each([['too long', `${'a'.repeat(260)}/`], ['a list', ['pay.example.com']], ['a number', 5]])('refuses a scope that is %s', (_name, target_prefix) => {
    const rules = { action_types: ['api'], target_prefix };
    expect(validatePolicy({ name: 'x', policy_type: 'require_approval', rules }).valid).toBe(false);
  });

  it('also looks at a rule that is about a git push', () => {
    const rules = { git_push: { force: true }, target_prefix: 'pay.*.com' };
    expect(validatePolicy({ name: 'x', policy_type: 'require_approval', rules }).errors.join(' ')).toMatch(/\*/);
  });

  it('only speaks about rule types that use a scope this way', () => {
    expect(ruleScopeProblem('require_approval', { target_prefix: '*' })).toMatch(/\*/);
    expect(ruleScopeProblem('risk_threshold', { target_prefix: '*' })).toBeNull();
    expect(ruleScopeProblem('allow_grant', { target_prefix: '*' })).toBeNull();
  });
});

describe('a call cannot keep the matcher busy', () => {
  const many = Array.from({ length: 150 }, (_, i) => `^${i.toString(36)}`).join('@');

  it.each([['braces', '{,'], ['stars', '/*'], ['slashes', '\\'], ['commas', 'a.b,'], ['colons', ':'], ['quotes', '"']])(
    'is quick with a very long imported scope of %s',
    (_name, piece) => {
      const scope = `${piece.repeat(100_000)}x`;
      const start = performance.now();
      expect(ruleScopeProblem('block_action_type', { target_prefix: scope })).toMatch(/256 characters/);
      expect(targetPrefixMatches(scope, { target: 'https://pay.example.com', write_paths: Array.from({ length: 100 }, (_, i) => `src/${i}`) })).toBe(false);
      expect(targetPrefixMatches(scope, { target: scope })).toBe(true);
      // Two seconds and more for a scope of 4,000 characters before the limit.
      expect(performance.now() - start).toBeLessThan(1000);
    },
  );

  it('fires without reading further when an address has too many possible hosts', () => {
    expect(targetPrefixMatches('pay.example.com', { target: `https://${many}` })).toBe(true);
  });

  it.each([
    ['many possible hosts', `https://${Array.from({ length: 32 }, (_, i) => `^${i.toString(36)}`).join('@')}`],
    ['many dots', `https://a${'.'.repeat(480)}b`],
    ['many slashes', `/${'/'.repeat(480)}b`],
    ['many colons', `https://a${':'.repeat(480)}b`],
  ])('is quick with a hundred write paths with %s', (_name, path) => {
    const write_paths = Array.from({ length: 100 }, (_, i) => `${path}${i}`);
    const start = performance.now();
    for (let i = 0; i < 10; i++) targetPrefixMatches('https://pay.example.com/v1/', { target: 'x', write_paths });
    // Ten rules. It took more than four seconds before the limit.
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe('permissions keep reading a scope as it is written', () => {
  it.each(['https://pay.example.com', '*.example.com', '.example.com', 'pay.example.com:443', ' pay.example.com'])('%s', (prefix) => {
    expect(readScope(prefix)).not.toBeNull();
    expect(targetPrefixCovers(prefix, { target: 'https://pay.example.com/v1' })).toBe(false);
  });
});
