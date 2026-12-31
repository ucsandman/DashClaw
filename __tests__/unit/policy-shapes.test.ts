// __tests__/unit/policy-shapes.test.ts
import { describe, expect, it } from 'vitest';
import {
  grantCoversOnlyPart,
  normalizeTarget,
  shapeKey,
  grantMatches,
  targetPrefixMatches,
  extractDecisionShape,
  prefixMatches,
  precedentKey,
  precedentEligible,
  normalizeFlags,
  PRECEDENT_ELIGIBLE,
  NEVER_PRECEDENTED,
  grantMaxRisk,
  grantCoversRisk,
  shapeIsGrantable,
  GRANT_DEFAULT_MAX_RISK,
} from '@/lib/policy-shapes';
import { RISK_HIGH_MIN } from '@/lib/riskThresholds';

describe('normalizeTarget', () => {
  it('reduces a URL to its host', () => {
    expect(normalizeTarget('https://api.stripe.com/v1/charges')).toBe('api.stripe.com');
  });
  it('keeps a path as-is (trimmed)', () => {
    expect(normalizeTarget(' sdk/index.ts ')).toBe('sdk/index.ts');
  });
  it('returns null for empty input', () => {
    expect(normalizeTarget('')).toBeNull();
    expect(normalizeTarget(undefined)).toBeNull();
  });
  // Step 1: .hostname drops the port; a host grant should match any port on that host.
  it('drops port from URL — uses hostname not host', () => {
    expect(normalizeTarget('https://api.stripe.com:8443/path')).toBe('api.stripe.com');
  });
  // Malformed URL fallback — must not throw.
  it('falls back to the raw string for a malformed URL without throwing', () => {
    expect(() => normalizeTarget('http://')).not.toThrow();
    // The try/catch returns the raw trimmed string when URL() fails.
    expect(normalizeTarget('http://')).toBe('http://');
  });
});

describe('shapeKey', () => {
  it('combines action_type and target prefix', () => {
    expect(shapeKey('api', 'api.stripe.com')).toBe('api::api.stripe.com');
  });
  it('handles null target', () => {
    expect(shapeKey('sync', null)).toBe('sync::');
  });
});

describe('prefixMatches', () => {
  // Empty prefix/candidate — fail closed.
  it('returns false for empty prefix', () => {
    expect(prefixMatches('', 'api.stripe.com')).toBe(false);
  });
  it('returns false for empty candidate', () => {
    expect(prefixMatches('api.stripe.com', '')).toBe(false);
  });

  // Exact match.
  it('returns true on exact match', () => {
    expect(prefixMatches('api.stripe.com', 'api.stripe.com')).toBe(true);
  });

  // Host semantics — subdomain suffix.
  it('stripe.com matches api.stripe.com as a subdomain', () => {
    expect(prefixMatches('stripe.com', 'api.stripe.com')).toBe(true);
  });
  it('stripe.com does NOT match evilstripe.com', () => {
    expect(prefixMatches('stripe.com', 'evilstripe.com')).toBe(false);
  });

  // Path semantics — slash boundary.
  it('sdk/lib/ matches sdk/lib/deep/file.ts', () => {
    expect(prefixMatches('sdk/lib/', 'sdk/lib/deep/file.ts')).toBe(true);
  });
  it('sdk/lib (no trailing slash) matches sdk/lib/deep/file.ts at slash boundary', () => {
    expect(prefixMatches('sdk/lib', 'sdk/lib/deep/file.ts')).toBe(true);
  });
  it('sdk/lib does NOT match sdk/libsecret/x', () => {
    expect(prefixMatches('sdk/lib', 'sdk/libsecret/x')).toBe(false);
  });
});

describe('grantMatches', () => {
  const ctx = (over: Record<string, unknown> = {}) => ({
    action_type: 'api',
    target: 'https://api.stripe.com/v1/charges',
    ...over,
  });
  it('matches on action_type alone when no target_prefix', () => {
    expect(grantMatches({ action_type: 'api' }, ctx())).toBe(true);
  });
  it('does not match a different action_type', () => {
    expect(grantMatches({ action_type: 'sync' }, ctx())).toBe(false);
  });
  it('matches when normalized target equals target_prefix exactly', () => {
    expect(grantMatches({ action_type: 'api', target_prefix: 'api.stripe.com' }, ctx())).toBe(true);
  });
  it('does not match a different host', () => {
    expect(grantMatches({ action_type: 'api', target_prefix: 'github.com' }, ctx())).toBe(false);
  });
  it('matches write_paths candidates by prefix', () => {
    expect(grantMatches(
      { action_type: 'write', target_prefix: 'sdk/' },
      { action_type: 'write', write_paths: ['sdk/index.ts'] },
    )).toBe(true);
  });
  it('does not match when context has no target candidates but grant has a prefix', () => {
    expect(grantMatches({ action_type: 'api', target_prefix: 'api.stripe.com' }, { action_type: 'api' })).toBe(false);
  });

  // --- Regression tests: boundary-aware matching ---

  // Host suffix bypass (CVE-class: api.stripe.com.evil.io)
  it('host grant api.stripe.com does NOT match api.stripe.com.evil.io', () => {
    expect(grantMatches(
      { action_type: 'api', target_prefix: 'api.stripe.com' },
      { ...ctx(), target: 'https://api.stripe.com.evil.io/x' },
    )).toBe(false);
  });

  // Port normalization: hostname drops port so grant works across ports.
  it('host grant api.stripe.com DOES match https://api.stripe.com:8443/x (port dropped)', () => {
    expect(grantMatches(
      { action_type: 'api', target_prefix: 'api.stripe.com' },
      { ...ctx(), target: 'https://api.stripe.com:8443/x' },
    )).toBe(true);
  });

  // Userinfo trick: https://api.stripe.com@evil.io/x — hostname is evil.io.
  it('host grant api.stripe.com does NOT match userinfo trick https://api.stripe.com@evil.io/x', () => {
    expect(grantMatches(
      { action_type: 'api', target_prefix: 'api.stripe.com' },
      { ...ctx(), target: 'https://api.stripe.com@evil.io/x' },
    )).toBe(false);
  });

  // Subdomain suffix: grant stripe.com covers api.stripe.com.
  it('host grant stripe.com DOES match https://api.stripe.com/x', () => {
    expect(grantMatches(
      { action_type: 'api', target_prefix: 'stripe.com' },
      { ...ctx(), target: 'https://api.stripe.com/x' },
    )).toBe(true);
  });

  // Path: sdk/lib must NOT match sdk/libsecret/x.
  it('path grant sdk/lib does NOT match write_paths ["sdk/libsecret/x"]', () => {
    expect(grantMatches(
      { action_type: 'write', target_prefix: 'sdk/lib' },
      { action_type: 'write', write_paths: ['sdk/libsecret/x'] },
    )).toBe(false);
  });

  // Path with trailing slash: sdk/lib/ DOES match sdk/lib/deep/file.ts.
  it('path grant sdk/lib/ DOES match write_paths ["sdk/lib/deep/file.ts"]', () => {
    expect(grantMatches(
      { action_type: 'write', target_prefix: 'sdk/lib/' },
      { action_type: 'write', write_paths: ['sdk/lib/deep/file.ts'] },
    )).toBe(true);
  });
});

// A grant used to match when ANY file in the call matched, so a permission for
// one file also cleared the approval for every other file in the same call.
describe('grantMatches covers the whole call, not one file of it', () => {
  const onFile = { action_type: 'apply', target_prefix: 'docs/notes.md' };
  const onFolder = { action_type: 'apply', target_prefix: 'src/' };
  const call = (over: Record<string, unknown>) => ({ action_type: 'apply', ...over });

  it.each([
    ['a second file in write_paths', onFile, { target: 'docs/notes.md', write_paths: ['docs/notes.md', 'app/auth.ts'] }],
    ['the other file listed first', onFile, { target: 'docs/notes.md', write_paths: ['app/auth.ts', 'docs/notes.md'] }],
    ['no target, one file outside', onFolder, { write_paths: ['src/a.ts', 'deploy/prod.yml'] }],
    ['a target outside, files inside', onFolder, { target: 'deploy/prod.yml', write_paths: ['src/a.ts'] }],
    ['a granted host that also writes a file', { action_type: 'apply', target_prefix: 'api.stripe.com' },
      { target: 'https://api.stripe.com/v1', write_paths: ['.env'] }],
  ])('does not match: %s', (_name, rules, context) => {
    expect(grantMatches(rules, call(context))).toBe(false);
  });

  it.each([
    ['the same file as target and write path', onFile, { target: 'docs/notes.md', write_paths: ['docs/notes.md'] }],
    ['several files, all inside the folder', onFolder, { target: 'src/a.ts', write_paths: ['src/a.ts', 'src/deep/b.ts'] }],
    ['a target and an empty write path list', onFile, { target: 'docs/notes.md', write_paths: [] }],
    ['a target and no write path list', onFile, { target: 'docs/notes.md', write_paths: null }],
  ])('still matches: %s', (_name, rules, context) => {
    expect(grantMatches(rules, call(context))).toBe(true);
  });

  // Nothing says what these entries touch, so the grant cannot claim to cover them.
  it.each([
    ['an entry that is not text', ['docs/notes.md', { path: 'app/auth.ts' }]],
    ['a blank entry', ['docs/notes.md', '  ']],
    ['a value that is not a list', 'app/auth.ts'],
  ])('does not match: %s', (_name, writePaths) => {
    expect(grantMatches(onFile, call({ target: 'docs/notes.md', write_paths: writePaths }))).toBe(false);
  });
});

// A folder permission compares the start of a path, so the rest of the path has
// to stay inside the folder too.
describe('a folder permission covers only what is inside the folder', () => {
  const matches = (prefix: string, target: string) => grantMatches(
    { action_type: 'apply', target_prefix: prefix }, { action_type: 'apply', target, write_paths: [target] },
  );

  it.each([
    ['one step up', 'src/', 'src/../config/app.yml'],
    ['no slash at the end of the permission', '/repo/src', '/repo/src/../config/app.yml'],
    ['a step up further along', 'src/', 'src/a/b/../../../config/app.yml'],
    ['Windows separators', 'C:/repo/src/', 'C:/repo/src/..\\config\\app.yml'],
    ['a step up at the very end', 'src/', 'src/..'],
    ['spaces around the step, which Windows drops', 'src/', 'src/.. /config/app.yml'],
    ['an encoded step on a host path', 'example.com/team/', 'example.com/team/%2e%2E/other'],
    ['an encoded separator after the step', 'example.com/team/', 'example.com/team/..%2fother'],
    ['a step encoded twice', 'example.com/team/', 'example.com/team/%252e%252e/other'],
    ['a step with a parameter', 'example.com/team/', 'example.com/team/..;a=b/other'],
    ['a file path that reads like a web address', 'files.example.com', 'https://files.example.com/../../config/app.yml'],
    // Stays inside by the text alone, but "a" can be a link to anywhere.
    ['a step up that comes back', 'src/', 'src/a/../b.ts'],
  ])('does not match: %s', (_name, prefix, target) => {
    expect(matches(prefix, target)).toBe(false);
  });

  it.each([
    ['a file in the folder', 'src/', 'src/a/b.ts'],
    ['names that only contain dots', 'src/', 'src/..config/a..b/[...slug]/...rest.ts'],
    ['a hidden file and a single dot', 'src/', 'src/./.eslintrc'],
    ['a permission that itself starts further up', '../shared/', '../shared/a.ts'],
    ['the exact path the person agreed to', '../shared/a.ts', '../shared/a.ts'],
    ['a web address with dots in its query', 'api.example.com', 'https://api.example.com/v1?range=1..5&next=../b'],
  ])('still matches: %s', (_name, prefix, target) => {
    expect(matches(prefix, target)).toBe(true);
  });
});

// The act carries the request that is really sent. The target beside it is only
// what the caller calls it.
describe('a permission also has to cover the request in the act', () => {
  const covers = (prefix: string, url: unknown, over: Record<string, unknown> = {}) => grantMatches(
    { action_type: 'api', target_prefix: prefix },
    { action_type: 'api', target: 'https://api.example.com/v1', act: { kind: 'http', request: { method: 'POST', url } }, ...over },
  );

  it.each([
    ['another host', 'https://other.test/x'],
    ['the permitted host as a user name', 'https://api.example.com@other.test/x'],
    ['the permitted host in the path', 'https://other.test/api.example.com'],
    ['a single slash after the scheme', 'https:/other.test/x.api.example.com'],
    // Programs disagree about which host these two name.
    ['a backslash before the host ends', 'https://api.example.com\\@other.test/x'],
    ['two user names', 'https://a@api.example.com@api.example.com/x'],
    ['an address nobody can read', 'https://'],
    ['a value that is not text', { href: 'https://api.example.com/v1' }],
    ['no address at all', undefined],
  ])('does not match: %s', (_name, url) => {
    expect(covers('api.example.com', url)).toBe(false);
  });

  it('does not match when the target is blank and only a write path is covered', () => {
    expect(covers('src/', 'https://other.test/x', { target: '  ', write_paths: ['src/a.ts'] })).toBe(false);
  });

  it.each([
    ['the same host', 'api.example.com', 'https://api.example.com/v1/items?q=a', {}],
    ['a subdomain of the permitted host', 'example.com', 'https://api.example.com/v1', {}],
    ['a different port and letter case', 'api.example.com', 'HTTPS://API.example.com:8443/v1', {}],
    ['a permission for one folder of a host', 'example.com/team/', 'https://example.com/team/a', { target: 'example.com/team/a' }],
    ['a target that names the port', 'localhost:3000', 'http://localhost:3000/v1', { target: 'localhost:3000' }],
    ['a target in other letter case', 'API.Example.com', 'https://api.example.com/v1', { target: 'API.Example.com' }],
    ['a user name for the permitted host', 'api.example.com', 'https://team@api.example.com/v1', {}],
    // The guard copies the request into an empty target. It is a request there too.
    ['steps in the path of the request itself', 'api.example.com', 'https://api.example.com/a/../b', { target: 'https://api.example.com/a/../b' }],
    ['steps in its query', 'api.example.com', 'https://api.example.com/v1?p=/a/../b', { target: 'https://api.example.com/v1?p=/a/../b' }],
  ])('still matches: %s', (_name, prefix, url, over) => {
    expect(covers(prefix, url, over)).toBe(true);
  });

  it('does not match a request to another port than the permission names', () => {
    expect(covers('localhost:3000', 'http://localhost:4000/v1', { target: 'localhost:3000' })).toBe(false);
  });

  it('does not match a request outside the permitted folder of a host', () => {
    expect(covers('example.com/team/', 'https://example.com/other/a', { target: 'example.com/team/a' })).toBe(false);
    expect(covers('example.com/team/', 'https://example.com/team/../other', { target: 'example.com/team/a' })).toBe(false);
  });

  // Comparing its text instead would let a permission that starts with https://
  // cover a request to a host nobody can name.
  it.each([
    ['https://[hidden]/v1/items', 'https://[hidden]/v1/items'],
    ['https://api.example.com\\@other.test/', 'https://api.example.com\\@other.test/x'],
  ])('never covers an address it cannot read: %s', (prefix, url) => {
    expect(covers(prefix, url, { target: url })).toBe(false);
    expect(grantMatches({ action_type: 'api', target_prefix: prefix }, { action_type: 'api', target: url })).toBe(false);
  });
});

// A permission may only ever cover less than the wide match on the target and
// the write paths, and a rule may never miss the host a request goes to. Random
// calls look for a case that breaks either.
describe('a file act names its files without write_paths', () => {
  // A read is not copied into write_paths, so the act is the only place that says what it touches.
  const read = (path: string, paths?: string[]) => ({
    action_type: 'read', target: 'src/a.ts', act: { kind: 'file', file: { path, op: 'read', ...(paths ? { paths } : {}) } },
  });

  it('a permission has to cover every file of the act', () => {
    const grant = { action_type: 'read', target_prefix: 'src/' };
    expect(grantMatches(grant, read('src/a.ts'))).toBe(true);
    expect(grantMatches(grant, read('/etc/shadow'))).toBe(false);
    expect(grantMatches(grant, read('src/a.ts', ['src/a.ts', '/etc/shadow']))).toBe(false);
  });

  it('a rule that restricts a folder sees a file of the act', () => {
    expect(targetPrefixMatches('/etc/', read('/etc/shadow'))).toBe(true);
    expect(targetPrefixMatches('/etc/', read('src/a.ts', ['src/a.ts', '/etc/shadow']))).toBe(true);
    expect(targetPrefixMatches('/etc/', read('src/a.ts'))).toBe(false);
  });
});

describe('permissions stay narrow and rules stay wide', () => {
  const random = (seed: number) => (n: number) => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 2 ** 32) * n);
  };
  const names = ['src', 'a.ts', '..', 'config.json', 'example.com', 'API.Example.com', 'other.test', '%2e%2e', 'team', ' ', 'localhost:3000', 'u@example.com', '\\@other.test', '?p='];
  const starts = ['', '', './', '/', 'https://', 'https://', 'http://', 'https:/', ' HTTPS://', '//'];
  const prefixes = ['example.com', 'API.Example.com', 'localhost:3000', 'example.com/team/', 'src/', 'src', 'config.json', '/'];

  it('on 60,000 random calls', () => {
    const pick = random(2026);
    const one = <T,>(list: T[]) => list[pick(list.length)] as T;
    const name = () => one(starts) + Array.from({ length: 1 + pick(3) }, () => one(names)).join(one(['/', '/', '\\', '']));
    const seen = new Set<string>();
    let covered = 0;
    let sent = 0;
    const wider: string[] = [];
    const missed: string[] = [];
    for (let i = 0; i < 60_000; i++) {
      const url = name();
      const context = {
        action_type: 'api',
        target: one([url, name(), '  ']),
        write_paths: one([undefined, [], [name()], [url]]),
        act: one([undefined, { kind: 'http', request: { url } }, { kind: 'http', request: { url: name() } }]),
      };
      const prefix = one(prefixes);
      const call = JSON.stringify([prefix, context]);
      seen.add(call);
      if (context.act && URL.canParse(context.act.request.url)) {
        const { protocol, hostname } = new URL(context.act.request.url);
        const goesThere = /^https?:$/.test(protocol) && `.${hostname}`.endsWith(`.${prefix.toLowerCase()}`);
        if (goesThere) sent += 1;
        if (goesThere && !targetPrefixMatches(prefix, context)) missed.push(call);
      }
      if (!grantMatches({ action_type: 'api', target_prefix: prefix }, context)) continue;
      covered += 1;
      // Without the act, so that the request alone never makes up for the target.
      if (!targetPrefixMatches(prefix, { ...context, act: undefined })) wider.push(call);
    }
    expect(wider.slice(0, 3)).toEqual([]);
    expect(missed.slice(0, 3)).toEqual([]);
    // The check means nothing if the calls repeat or none is ever covered.
    expect(seen.size).toBeGreaterThan(50_000);
    expect(covered).toBeGreaterThan(500);
    expect(sent).toBeGreaterThan(500);
  });
});

// "example.com also covers api.example.com" is a rule about web addresses. A
// file name has dots too, and there the same rule covers other files.
describe('a permission for a name without a folder covers that name only', () => {
  const matches = (prefix: string, target: string) => grantMatches(
    { action_type: 'apply', target_prefix: prefix }, { action_type: 'apply', target, write_paths: [target] },
  );

  it.each([
    ['a file in a folder that ends the same', 'config.json', 'settings/prod.config.json'],
    ['a file beside it that ends the same', 'config.json', 'prod.config.json'],
    ['a path that ends like the permitted host', 'example.com', 'settings/x.example.com'],
    ['an address with one slash that ends like it', 'example.com', 'https:/other.test/x.example.com'],
    ['an address that cannot be read and ends like it', 'example.com', 'https://a b/x.example.com'],
  ])('does not match: %s', (_name, prefix, target) => {
    expect(matches(prefix, target)).toBe(false);
  });

  it.each([
    ['the file itself', 'config.json', 'config.json'],
    ['the host itself', 'api.example.com', 'api.example.com'],
    ['a subdomain written as a web address', 'example.com', 'https://api.example.com/v1'],
  ])('still matches: %s', (_name, prefix, target) => {
    expect(matches(prefix, target)).toBe(true);
  });
});

// A folder with a dot in its name reads like a host, and hosts are shortened to
// two segments. Shortened there, the permission would name the folder above.
describe('a permission created from a path with a step up', () => {
  it('keeps the exact path', () => {
    const target = 'my.dir/../config/app.yml';
    const shape = extractDecisionShape({ action_type: 'apply', context: JSON.stringify({ target }) });
    expect(shape.target_prefix).toBe(target);
    const rules = { action_type: 'apply', target_prefix: shape.target_prefix };
    expect(grantMatches(rules, { action_type: 'apply', target })).toBe(true);
    expect(grantMatches(rules, { action_type: 'apply', target: 'my.dir/../other/b.yml' })).toBe(false);
  });
});

// Refusing such a path is right for a permission and wrong for a rule that
// restricts: there it would be a way around the rule.
// A rule that restricts a host has to see where the request really goes. When
// the address can be read in more than one way, one reading is enough.
describe('targetPrefixMatches also sees the request in the act', () => {
  const fires = (prefix: string, url: unknown, target: unknown = 'https://docs.test') => targetPrefixMatches(
    prefix, { target, act: { kind: 'http', request: { method: 'POST', url } } },
  );

  it.each([
    ['the restricted host', 'pay.example.com', 'https://pay.example.com/v1'],
    ['a subdomain of it', 'example.com', 'https://pay.example.com/v1'],
    ['a port and other letter case', 'pay.example.com', 'HTTPS://PAY.example.com:8443/v1'],
    ['a rule in other letter case', 'Pay.Example.com', 'https://pay.example.com/v1'],
    ['a rule that names the port', 'localhost:3000', 'http://localhost:3000/v1'],
    ['a dot after the host', 'pay.example.com', 'https://pay.example.com./v1'],
    ['a dot after the host and a port', 'pay.example.com:8443', 'https://pay.example.com.:8443/v1'],
    ['a folder of the host', 'example.com/team/', 'https://example.com/team/a'],
    ['a folder of the host reached by a step up', 'example.com/team/', 'https://example.com/x/../team/a'],
    ['no scheme', 'pay.example.com', 'pay.example.com/v1'],
    ['a single slash after the scheme', 'pay.example.com', 'https:/pay.example.com/v1'],
    ['a line break inside the host', 'pay.example.com', 'https://pay.exa\nmple.com/v1'],
    ['a backslash, the first reading', 'pay.example.com', 'https://pay.example.com\\@other.test/x'],
    ['a backslash, the second reading', 'pay.example.com', 'https://other.test\\@pay.example.com/x'],
    ['two user names', 'pay.example.com', 'https://a@pay.example.com@other.test/x'],
    ['a port that cannot exist', 'pay.example.com', 'https://pay.example.com:99999/v1'],
  ])('fires: %s', (_name, prefix, url) => {
    expect(fires(prefix, url)).toBe(true);
  });

  it.each([
    ['another host', 'pay.example.com', 'https://other.test/v1'],
    ['the host only in the path', 'pay.example.com', 'https://other.test/pay.example.com'],
    ['a path that ends like the host', 'pay.example.com', 'https://other.test/x.pay.example.com'],
    ['the host only as a user name', 'pay.example.com', 'https://pay.example.com@other.test/x'],
    ['the host only in the query', 'pay.example.com', 'https://other.test/?next=https://pay.example.com'],
    ['a host that only ends the same', 'pay.example.com', 'https://notpay.example.com/v1'],
    ['another folder of the host', 'example.com/team/', 'https://example.com/other'],
    ['a rule for a project folder', 'src/', 'https://other.test/src/a.ts'],
    ['an address without a host, for a project folder', 'deploy/', '/deploy/status'],
    ['an address without a host, for a host', 'pay.example.com', '/pay.example.com/v1'],
    ['a value that is not text', 'pay.example.com', { href: 'https://pay.example.com' }],
    ['no address', 'pay.example.com', undefined],
    ['an empty rule', '', 'https://pay.example.com/v1'],
  ])('does not fire: %s', (_name, prefix, url) => {
    expect(fires(prefix, url)).toBe(false);
  });

  it('still fires on the target when the request goes elsewhere', () => {
    expect(fires('pay.example.com', 'https://other.test/x', 'https://pay.example.com/v1')).toBe(true);
  });

  it('does not read a request out of an act of another kind', () => {
    expect(targetPrefixMatches('pay.example.com', {
      target: 'src/a.ts', act: { kind: 'file', request: { url: 'https://pay.example.com' } },
    })).toBe(false);
  });
});

describe('grantCoversOnlyPart says so only when something else is touched', () => {
  const partly = (target_prefix: string, target: string, url: string) => grantCoversOnlyPart(
    { action_type: 'api', target_prefix },
    { action_type: 'api', target, act: { kind: 'http', request: { url } } },
  );

  it('stays quiet when the request is the only thing in the call', () => {
    expect(partly('localhost:3000', 'http://localhost:3000/v1', 'http://localhost:3000/v1')).toBe(false);
  });

  it('speaks up when the target is covered and the request goes elsewhere', () => {
    expect(partly('pay.example.com', 'https://pay.example.com/v1', 'https://other.test/v1')).toBe(true);
  });
});

describe('targetPrefixMatches keeps its wider match for rules that restrict', () => {
  it('matches a name that ends in the restricted host', () => {
    expect(targetPrefixMatches('example.com', { target: 'api.example.com' })).toBe(true);
  });

  it('matches a path that starts inside the restricted folder', () => {
    expect(targetPrefixMatches('deploy/', { target: 'deploy/a/../prod.yml' })).toBe(true);
  });
});

// The same prefix on a rule that RESTRICTS must keep firing on any one file:
// one protected file in a call of ten is reason enough to ask.
describe('targetPrefixMatches stays any-match for restricting rules', () => {
  it('matches when only one of several files is inside the prefix', () => {
    expect(targetPrefixMatches('deploy/', { target: 'src/a.ts', write_paths: ['src/a.ts', 'deploy/prod.yml'] })).toBe(true);
  });
});

// Precedent grants: scope is an exact SERVER-computed evidence flag set, not an
// operator-supplied target prefix. These tests exist because this is the one
// mechanism in the system that turns repeated human approvals into a standing
// relaxation — the failure mode is a hole that widens itself.
describe('precedent grants', () => {
  const ELIGIBLE = ['destructive', 'regenerable_artifact'];
  const precedent = (flags: string[] = ELIGIBLE) => ({
    action_type: 'cleanup',
    precedent_flags: flags,
  });
  const call = (over: Record<string, unknown> = {}) => ({
    action_type: 'cleanup',
    evidence_flags: ELIGIBLE,
    ...over,
  });

  it('normalizeFlags sorts, dedupes and rejects malformed input', () => {
    expect(normalizeFlags(['b', 'a', 'b'])).toEqual(['a', 'b']);
    expect(normalizeFlags([])).toBeNull();
    expect(normalizeFlags('destructive')).toBeNull();
    expect(normalizeFlags(null)).toBeNull();
    expect(normalizeFlags([1, 2])).toBeNull();
  });

  it('precedentKey is order-independent', () => {
    expect(precedentKey('cleanup', ['regenerable_artifact', 'destructive']))
      .toBe(precedentKey('cleanup', ['destructive', 'regenerable_artifact']));
  });

  it('the shipped allowlist is exactly one entry (widening it is a reviewed act)', () => {
    expect([...PRECEDENT_ELIGIBLE]).toEqual(['cleanup|destructive,regenerable_artifact']);
  });

  it('matches when the act carries exactly the learned flag set', () => {
    expect(grantMatches(precedent(), call())).toBe(true);
  });

  it('a SUPERSET never matches — an extra property is a different kind of act', () => {
    expect(grantMatches(precedent(), call({
      evidence_flags: ['destructive', 'regenerable_artifact', 'protected_target'],
    }))).toBe(false);
  });

  it('a SUBSET never matches', () => {
    expect(grantMatches(precedent(), call({ evidence_flags: ['destructive'] }))).toBe(false);
  });

  it('fails closed when the call carries no server evidence flags', () => {
    expect(grantMatches(precedent(), call({ evidence_flags: undefined }))).toBe(false);
    expect(grantMatches(precedent(), call({ evidence_flags: [] }))).toBe(false);
  });

  it('fails closed on malformed precedent_flags', () => {
    expect(grantMatches({ action_type: 'cleanup', precedent_flags: 'destructive' }, call())).toBe(false);
    expect(grantMatches({ action_type: 'cleanup', precedent_flags: [] }, call())).toBe(false);
  });

  it('an off-allowlist action_type can never be precedented, however many flags line up', () => {
    expect(precedentEligible('security', ELIGIBLE)).toBe(false);
    expect(grantMatches(
      { action_type: 'security', precedent_flags: ELIGIBLE },
      call({ action_type: 'security' }),
    )).toBe(false);
  });

  it('a NEVER_PRECEDENTED flag disqualifies even a stored precedent (match-time recheck)', () => {
    for (const flag of NEVER_PRECEDENTED) {
      expect(precedentEligible('cleanup', ['destructive', flag])).toBe(false);
    }
    // package installs must never become one-click-forever (npm postinstall = RCE)
    expect(precedentEligible('build', ['package'])).toBe(false);
  });

  it('absent precedent_flags is a structural no-op — legacy grants are untouched', () => {
    expect(grantMatches(
      { action_type: 'apply', target_prefix: 'sdk/lib/' },
      { action_type: 'apply', target: 'sdk/lib/deep/file.ts' },
    )).toBe(true);
    expect(grantMatches({ action_type: 'apply' }, { action_type: 'apply' })).toBe(true);
  });

  it('a precedent ignores target_prefix entirely — flags are the whole scope', () => {
    expect(grantMatches(
      { action_type: 'cleanup', precedent_flags: ELIGIBLE, target_prefix: 'C:/Users/' },
      call({ target: 'C:/Users/sandm/Documents' }),
    )).toBe(true);
    expect(grantMatches(
      { action_type: 'cleanup', precedent_flags: ELIGIBLE, target_prefix: 'C:/Users/' },
      call({ evidence_flags: ['destructive'], target: 'C:/Users/sandm/Documents' }),
    )).toBe(false);
  });
});

describe('extractDecisionShape', () => {
  it('extracts shape from a guard_decisions row with URL target in context', () => {
    const s = extractDecisionShape({
      action_type: 'api',
      context: JSON.stringify({ target: 'https://api.stripe.com/v1/charges' }),
    });
    expect(s).toEqual({
      action_type: 'api',
      target_prefix: 'api.stripe.com',
      key: 'api::api.stripe.com',
      label: 'api → api.stripe.com',
    });
  });
  // REVERSED 2026-08-11. This used to assert 'sdk/lib/' — deep filesystem
  // paths collapsed to their first two segments. That collapse was a live
  // security hole, not a grouping nicety: /api/policies/review/verdict takes
  // the GROUP's target_prefix straight into the allow_grant it creates, so a
  // coarse group label became the grant's authorization scope. On
  // my-dashclaw.vercel.app that produced `security -> C:/Users/`
  // (gp_02ad86b4b16645fb94e4667d) from one approval, downgrading the risk-100
  // require_approval rail to allow for anything under the whole user profile.
  // A path shape now keeps its exact target: the group you click covers only
  // what you actually saw. Host shapes still collapse (see the test below).
  it('keeps deep filesystem path targets exact (a group label is an authorization scope)', () => {
    const s = extractDecisionShape({
      action_type: 'write',
      context: JSON.stringify({ target: 'sdk/lib/deep/file.ts' }),
    });
    expect(s.target_prefix).toBe('sdk/lib/deep/file.ts');
    expect(s.key).toBe('write::sdk/lib/deep/file.ts');
  });

  it('never collapses a Windows drive path to the user tree (live repro)', () => {
    const s = extractDecisionShape({
      action_type: 'security',
      context: JSON.stringify({ target: 'C:/Users/sandm/Documents/notes.md' }),
    });
    expect(s.target_prefix).toBe('C:/Users/sandm/Documents/notes.md');
  });

  it('never collapses an absolute posix path', () => {
    const s = extractDecisionShape({
      action_type: 'security',
      context: JSON.stringify({ target: '/home/wes/.ssh/id_rsa' }),
    });
    expect(s.target_prefix).toBe('/home/wes/.ssh/id_rsa');
  });

  it('still groups deep HOST paths by host/first-segment (unchanged)', () => {
    const s = extractDecisionShape({
      action_type: 'api',
      context: JSON.stringify({ target: 'github.com/ucsandman/DashClaw/pulls/1' }),
    });
    expect(s.target_prefix).toBe('github.com/ucsandman/');
  });

  it('does not treat a dot-prefixed build dir as a host', () => {
    const s = extractDecisionShape({
      action_type: 'cleanup',
      context: JSON.stringify({ target: '.next/cache/webpack/client' }),
    });
    expect(s.target_prefix).toBe('.next/cache/webpack/client');
  });
  it('handles missing/invalid context', () => {
    const s = extractDecisionShape({ action_type: 'sync', context: 'not json' });
    expect(s).toEqual({ action_type: 'sync', target_prefix: null, key: 'sync::', label: 'sync' });
  });
  // Context with valid JSON but no target key → target_prefix null.
  it('valid-JSON context lacking a target key → target_prefix null', () => {
    const s = extractDecisionShape({
      action_type: 'write',
      context: JSON.stringify({ write_paths: ['sdk/lib/index.ts'] }),
    });
    expect(s.target_prefix).toBeNull();
  });
});

describe('grant risk ceiling', () => {
  it('defaults a grant with no max_risk to RISK_HIGH_MIN', () => {
    expect(GRANT_DEFAULT_MAX_RISK).toBe(RISK_HIGH_MIN);
    expect(grantMaxRisk({})).toBe(RISK_HIGH_MIN);
  });

  it('honors an explicit max_risk', () => {
    expect(grantMaxRisk({ max_risk: 40 })).toBe(40);
    expect(grantMaxRisk({ max_risk: 0 })).toBe(0);
  });

  // A garbage ceiling must not read as "no ceiling" — it falls back to the
  // default, never to unlimited.
  it('ignores a non-numeric or out-of-range max_risk', () => {
    expect(grantMaxRisk({ max_risk: 'high' })).toBe(RISK_HIGH_MIN);
    expect(grantMaxRisk({ max_risk: -5 })).toBe(RISK_HIGH_MIN);
    expect(grantMaxRisk({ max_risk: 500 })).toBe(RISK_HIGH_MIN);
    expect(grantMaxRisk({ max_risk: null })).toBe(RISK_HIGH_MIN);
  });

  it('covers below the ceiling and stops at it', () => {
    expect(grantCoversRisk({}, 69)).toBe(true);
    expect(grantCoversRisk({}, 70)).toBe(false);
    expect(grantCoversRisk({}, 90)).toBe(false);
  });

  it('honors an explicit lower ceiling', () => {
    expect(grantCoversRisk({ max_risk: 30 }, 29)).toBe(true);
    expect(grantCoversRisk({ max_risk: 30 }, 30)).toBe(false);
  });

  // A zero ceiling is a legitimate "covers nothing" and must not fall back.
  it('treats max_risk 0 as covering nothing', () => {
    expect(grantCoversRisk({ max_risk: 0 }, 0)).toBe(false);
  });

  it('treats a missing risk score as 0', () => {
    expect(grantCoversRisk({}, null as unknown as number)).toBe(true);
  });
});

// A grant is a standing authorization, so a junk scope is worse than no scope:
// it reads as a resolved, deliberate decision while matching nothing. Wes's live
// org held grants scoped to `=` and to a backticked `Date.now()` (2026-08-16).
describe('shapeIsGrantable', () => {
  it('accepts real targets', () => {
    for (const t of [
      'C:/Projects/DashClaw/',
      'C:\\Program Files (x86)\\app\\',   // parens are legal in Windows paths
      'github.com',
      'https://api.stripe.com/v1/',
      'src/index.ts',
      'a',
    ]) {
      expect(shapeIsGrantable(t), t).toBe(true);
    }
  });

  it('rejects absent or whitespace-only scope', () => {
    expect(shapeIsGrantable(null)).toBe(false);
    expect(shapeIsGrantable(undefined)).toBe(false);
    expect(shapeIsGrantable('')).toBe(false);
    expect(shapeIsGrantable('   ')).toBe(false);
    expect(shapeIsGrantable(42 as unknown as string)).toBe(false);
  });

  it('rejects the malformed scopes that reached the live ledger', () => {
    expect(shapeIsGrantable('=')).toBe(false);
    expect(shapeIsGrantable('`Date.now()`')).toBe(false);
  });

  it('rejects pure punctuation and command substitution generally', () => {
    for (const t of ['--', '|', '&&', '...', '$(whoami)', 'x$(id)', '`hostname`']) {
      expect(shapeIsGrantable(t), t).toBe(false);
    }
  });
});
