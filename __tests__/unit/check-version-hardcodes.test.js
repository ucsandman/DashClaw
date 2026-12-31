import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EXAMPLES, findVersionLiterals } from '../../scripts/check-version-hardcodes.mjs';

let root;
beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), 'version-check-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function scan(file, text) {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), text);
  return findVersionLiterals(root).map((f) => f.rule);
}

describe('typed versions in markdown', () => {
  it.each([
    ['a heading', '# dashclaw v5.40.4'],
    ['a shields badge', '![version](https://img.shields.io/badge/version-5.40.4-blue.svg)'],
    ['a two part badge', '![v](https://img.shields.io/badge/version-5.40-blue)'],
    ['a current label', '**Current version:** 5.40.4'],
    ['the latest release', 'The latest release is v5.40.4.'],
    ['as of', 'As of v5.40.4 both SDKs share one core.'],
    ['now at', 'The Python SDK is now at 5.40.4.'],
    ['a table cell', '| SDK (Node) | 5.40.4 |'],
    ['a bare parenthesis', 'Role constraints (v5.17.0) tighten a policy.'],
    ['what is new', "## What's new in v5.40.4"],
    ['the present tense', 'In v5.40.4 the client retries twice.'],
    ['a name and x.y', 'This README describes DashClaw v5.40.'],
    ['frontmatter', '---\nname: hook\nversion: 1.6.5\n---'],
    ['a download link', '[tarball](https://example.com/dashclaw-5.40.4.tgz)'],
    ['history that is also current', 'Since v5.40.4 (current) the hook is on.'],
    ['a quoted line', '> 5.40.4 is out'],
    ['an HTML tag in front', '<strong>5.40.4</strong>'],
    ['x.y in brackets', 'the CLI (5.40) reads it'],
    ['x.y in a table cell', '| Server | 5.40 |'],
    ['the platform in a table', '| Component | Version |\n|---|---|\n| Platform | 5.40 |'],
    ['our package beside a tool name', 'the npm 5.40.4 package'],
    ['a dated line about today', 'As of 2026-12-29 the latest release is 5.40.4.'],
    ['one of our units in code marks', 'The `sdk` 5.40.4 has it.'],
    ['support that ends at a release', 'Supports releases up to 5.40.4 on Windows.'],
    ['releases up to today', 'Releases up to 5.40.4 are supported.'],
    ['a marker without a reason', 'Protocol 1.4.2 <!-- typed-number-ok: -->'],
    ['the allow comment, which only code may use', 'Release 5.40.4 <!-- version-hardcode-allowed -->'],
    ['our number after a foreign one', 'Works with Foo 3.23.8 and the CLI 0.14.0.'],
    ['a unit that is moved', 'Upgrade the CLI to 0.15.2.'],
    ['our plugin for another product', 'The Claude Code plugin 3.7.0 wires the hooks.'],
    ['an adjective in front', 'Verified with the published version 3.2.0.'],
    ['a number like ours behind a word nobody knows', 'Harnesses carry 5.45.0.'],
    ['a short number like ours', "What's new in v5.46"],
    ['a kind of our SDK', 'Python SDK 5.45.0'],
    ['our API', 'The server speaks API version 5.45.0.'],
    ['our own release page', 'https://github.com/ucsandman/DashClaw/releases/tag/v4.72.1'],
    ['what a command prints', '`dashclaw --version` prints 0.14.0'],
  ])('flags %s', (_, text) => {
    expect(scan('sdk/README.md', text)).toEqual(['literal']);
  });

  it.each([
    ['a since marker', 'Token usage (v1.2.1+)'],
    ['since', 'Since v5.0.0 both SDKs share one core.'],
    ['removed in, bold', 'The legacy subpath was **removed in v5.0.0**.'],
    ['changed in', '> **Changed in 0.4.0:** doctor reports only.'],
    ['wording that wraps', '> The legacy subpath was removed in\n> v5.0.0 as promised.'],
    ['a past event', 'In v4.72.1 a hook timeout was set in the wrong unit.'],
    ['older than', 'Instances older than v4.61.0 answer 401.'],
    ['what older releases did', '// Releases up to 5.42.0 encoded it twice.'],
    ['what older releases may have done', '* a value that releases up to 5.42.0 may have encoded twice'],
    ['pre', 'This restores the pre-5.10.1 answer.'],
    ['a named incident', 'The v4.72.1 incident is why the probe exists.'],
    ['a range', 'Needs `next` `^16.1.6` or `>=16.1.6`.'],
    ['a minimum', 'You need `codex-cli 0.142.0` or newer, and 0.144.0 or newer on Windows.'],
    ['a third party pin', 'pip install dashclaw crewai==1.11.0'],
    ['another product', 'Runs on Node 20.11.1 and Python 3.12.2, measured with ASVS 5.0.0.'],
    ['IP addresses', 'Open http://127.0.0.1:3000 or bind 0.0.0.0, or map ::ffff:127.0.0.1.'],
    ['the placeholder', 'Manifests on main hold `0.0.0-dev`.'],
    ['a listed example value', 'declared_goal: "Ship v2.4.0 to production"'],
    ['shipped in', 'The stops pages shipped in v5.41.0.'],
    ['the version first, then what happened', 'Version 5.0.0 removed the legacy client.'],
    ['an event with the version in brackets', 'The skill was retired (v5.3.0).'],
    ['a dated observation', '| npm | `@dashclaw/mcp-server` 3.1.11 (checked 2026-12-29) |'],
    ['a dated section', '## Tested on 2026-12-29\n\nPublished package 3.1.11, dummy credentials.'],
    ['a database', 'Tested against Postgres 16.4.1 and `redis` 7.4.2.'],
    ['a container tool', 'You need Docker 27.3.1 and Docker Compose v2.29.7.'],
    ['an image tag', 'Built on `node:20.11.1`.'],
    ['a third party package by name', 'The server uses zod 3.23.8 and `some-package` 1.4.2.'],
    ['a library nobody listed', 'Foo 3.23.8 has the same bug, foo 3.24.0 and 3.24.1 do not.'],
    ['an upgrade of a library', 'We upgraded foo to 1.2.3 and bumped drizzle-orm from 0.44.1 to 0.45.2.'],
    ['an SDK and a CLI of others', 'The OpenAI SDK 4.56.0 and the Stripe CLI 1.21.0 do the same.'],
    ['a flag of another tool', 'helm install vault hashicorp/vault --version 0.28.1'],
    ['a page of another project', 'See https://github.com/foo/bar/releases/tag/v1.4.2.'],
    ['a major we have not reached', 'Runs on Kafka (7.6.1).'],
    ['the version of an API specification', 'An OpenAPI 3.1.0 document, checked with JSON Schema. The MCP spec 1.2.0 names it.'],
    ['a reason on the line', 'Protocol 1.4.2 <!-- typed-number-ok: the protocol, not our release -->'],
    ['a reason on the line above', '<!-- typed-number-ok: the protocol, not our release -->\nProtocol 1.4.2 is spoken.'],
    ['a dynamic badge', '![npm](https://img.shields.io/npm/v/dashclaw)'],
  ])('accepts %s', (_, text) => {
    expect(scan('sdk/README.md', text)).toEqual([]);
  });

  it('allows an example value only in the file that lists it', () => {
    expect(scan('cli/README.md', 'declared_goal: "Ship v2.4.0 to production"')).toEqual(['literal']);
  });

  it.each([
    'README.md', 'QUICK-START.md', 'cli/README.md', 'mcp-server/README.md', 'sdk-python/README.md',
    'packages/openclaw-plugin/src/HOOK.md', 'plugins/dashclaw/.hermes-plugin/README.md',
    'plugins/dashclaw/skills/dashclaw-governance/SKILL.md', 'docs/sdk-reference.md',
    'docs/integrations/mcp.md', 'docs/architecture/runtime-api.md', 'docs/a-new-guide.md',
  ])('reads %s', (file) => {
    expect(scan(file, 'dashclaw v5.40.4')).toEqual(['literal']);
  });

  it.each(['CHANGELOG.md', 'docs/releases/v5-migration.md', 'docs/decisions/0002-nextjs.md', 'docs/plans/2026.md'])(
    'leaves the history in %s alone',
    (file) => { expect(scan(file, 'dashclaw v5.40.4')).toEqual([]); },
  );

  it('leaves a project alone that is versioned on its own', () => {
    expect(scan('guardrank/results/a.json', '{\n  "version": "0.1.0"\n}')).toEqual([]);
    expect(scan('tools/results/a.json', '{\n  "version": "0.1.0"\n}')).toEqual(['field']);
  });
});

describe('typed versions in code', () => {
  it.each([
    ['a version inside a longer string', 'const s = "Release 5.40.4 is live";'],
    ['a prerelease', "const v = '5.41.0-rc.1';"],
    ['JSX text', '<p>DashClaw 5.40.4</p>'],
    ['an arrow function', "const version = () => '5.40.4';"],
    ['a string that is joined', "const label = 'v5.40.4' + suffix;"],
    ['a template', 'const t = `platform 5.40.4 on ${host}`;'],
    ['a comparison', "if (version === '5.40.4') return;"],
    ['a comment', '// The SDK is at 5.40.4'],
    ['a returned value', "return '3.7.0';"],
    ['x.y in a field', "const card = { name, version: '5.40' };"],
    ['x.y in a constant', "export const SDK_VERSION: string = '5.4';"],
    ['x.y as a fallback', "const version = process.env.X_VERSION || '3.2';"],
    ['x.y in a comparison', "if (health.version === '5.40') return;"],
    ['x.y in a prop', "<Footer version={'5.40'} />"],
    ['x.y from a function', "const cliVersion = () => '0.14';"],
    ['x.y in a header', "res.setHeader('X-DashClaw-Version', '5.40');"],
    ['x.y that a method returns', "version() {\n  return '5.40';\n}"],
    ['x.y in Python', '__version__ = "5.40"'],
    ['x.y as a Python fallback', 'version = os.environ.get("V") or "5.40"'],
    ['x.y in a typed Python field', 'VERSION: str = "5.40"'],
  ])('flags %s', (_, text) => {
    expect(scan('app/page.tsx', text)).toEqual(['literal']);
  });

  it.each([
    ['SVG path data', '<path d="M12 .297C5.373.297 0 5.67 0 12.297s.13-1.43.35-2.09" />'],
    ['an IP address', "const hosts = ['127.0.0.1', '10.0.0.8'];"],
    ['a marked line', "const ENGINE = '0.1.0'; // version-hardcode-allowed"],
    ['a spec section', '// OAuth 2.1 §4.1.3: the code is bound to the client.'],
    ['a section by name', '// RFC 9110 section 5.6.2 and HTML spec 4.10.5: a token may not be empty.'],
    ['sections of a standard', '// See RFC 7519 sections 4.1.1 and 4.1.4, and WCAG 2.1.1.'],
    ['a library in a comment', '// Works around a bug in undici 5.28.4.'],
    ['the version of a specification', "const doc = { openapi: '3.1.0', info };"],
    ['a protocol, a schema and an API', "const a = { protocolVersion: '1.0', schema_version: '2.1' }; const API_VERSION = '2.0';"],
    ['a runtime', 'python_version = "3.12"'],
    ['an XML declaration and an SVG', '`<?xml version="1.0"?><svg version="1.1">`'],
    ['a word that only sounds like it', "const conversion = '1.25';"],
    ['a wrapped comment', ' * a hold that was fixed in\n * v4.72.1 for good'],
    ['decimals', 'const scale = [0.5, 1.25, 12.5];'],
  ])('accepts %s', (_, text) => {
    expect(scan('app/page.tsx', text)).toEqual([]);
  });

  it('reads every package that ships, and no test', () => {
    for (const file of ['cli/lib/a.js', 'mcp-server/src/a.ts', 'packages/x/src/a.ts', 'sdk/a.d.ts',
      'sdk-python/dashclaw/a.py', 'hooks/a.py', 'cli/test/a.js', 'app/a.test.js', 'hooks/tests/a.py']) {
      scan(file, "'5.40.4'");
    }
    expect(findVersionLiterals(root).map((f) => f.file)).toEqual([
      'cli/lib/a.js', 'hooks/a.py', 'mcp-server/src/a.ts', 'packages/x/src/a.ts', 'sdk-python/dashclaw/a.py', 'sdk/a.d.ts',
    ]);
  });
});

describe('versions read from a manifest', () => {
  const show = '\nexport const V = () => <b>{pkg.version}</b>;';
  it.each([
    ['app/page.tsx', `import pkg from '../package.json';${show}`],
    ['app/page.tsx', `import pkg from '@/plugins/dashclaw/.claude-plugin/plugin.json' with { type: 'json' };${show}`],
    ['app/api/a/route.ts', "const v = process.env.V || require('../../../package.json').version;"],
    ['app/lib/a.ts', "const { version } = JSON.parse(readFileSync(join(process.cwd(), 'mcp-server/server.json'), 'utf8'));"],
    ['app/lib/a.ts', "const file = 'sdk-python/pyproject.toml';\nconst version = /version = (.*)/.exec(readFileSync(file, 'utf8'))[1];"],
    ['app/lib/a.ts', 'const v = process.env.npm_package_version;'],
    ['next.config.js', "const { version } = require('./package.json');"],
    ['cli/lib/a.js', "const { version } = require('../../package.json');"],
    ['mcp-server/src/a.ts', "const { version } = require('../../sdk/package.json');"],
  ])('flags %s: %j', (file, text) => {
    expect(scan(file, text)).toEqual(['manifest']);
  });

  it.each([
    ['cli/lib/version.js', "const { version } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));"],
    ['mcp-server/src/a.ts', "const { version } = require('../package.json');"],
    ['packages/x/src/a.ts', "import { version } from '../package.json';"],
    ['app/a.tsx', '<Card version={v} manifest="plugins/dashclaw/.claude-plugin/plugin.json" />'],
    ['app/lib/a.ts', "const config = JSON.parse(readFileSync('openclaw.plugin.json', 'utf8')).plugins;"],
  ])('accepts %s: %j', (file, text) => {
    expect(scan(file, text)).toEqual([]);
  });
});

describe('files that are neither docs nor source', () => {
  it.each([
    ['install-mac.sh', 'echo "DashClaw 5.40.4"', 'literal'],
    ['scripts/install.ps1', 'npm install -g @dashclaw/cli@0.15.2', 'pin'],
    ['install-windows.bat', 'npx dashclaw@5.40.4 up', 'pin'],
    ['Dockerfile', 'RUN npm i -g dashclaw@5.40.4', 'pin'],
    ['examples/a/requirements.txt', 'dashclaw==5.40.4', 'pin'],
    ['public/embed.html', '<p>DashClaw 5.40.4</p>', 'literal'],
    ['public/a.svg', '<svg><text>DashClaw <tspan>v5.40.4</tspan></text></svg>', 'literal'],
    ['media/a.svg', '<svg><text>version</text><text\n  x="3">5.40</text></svg>', 'literal'],
    ['install-mac.sh', 'DASHCLAW_VERSION="5.40"', 'literal'],
    ['app/page.tsx', '<code>npm i dashclaw<b>@5.40.4</b></code>', 'pin'],
    ['app/page.tsx', '<code>pip install dashclaw{"=="}5.40.4</code>', 'pin'],
    ['glama.json', '{\n  "name": "dashclaw",\n  "version": "5.40.4"\n}', 'field'],
    ['plugins/new-runtime/plugin.yaml', 'name: dashclaw\nversion: 1.2.3', 'field'],
  ])('flags %s: %j', (file, text, rule) => {
    expect(new Set(scan(file, text))).toEqual(new Set([rule]));
  });

  it.each([
    ['sdk/package.json', '{\n  "version": "0.0.0-dev"\n}'],
    ['package-lock.json', '{\n  "version": "1.2.3"\n}'],
    ['docker-compose.yml', "version: '3'\nservices: {}"],
    ['examples/a/package.json', '{\n  "version": "1.0.0"\n}'],
    ['examples/a/requirements.txt', 'dashclaw>=4.8.0\ncrewai==1.11.0'],
    ['Dockerfile', 'FROM node:20.11.1-alpine'],
    ['openapi.yaml', 'info:\n  title: x'],
    ['public/a.svg', '<svg version="1.1" viewBox="0 0 28.5.1 5.40"><path\n  d="M12 .297C5.373.297 0 5.67 0 12.297s.13-1.43.35-2.09"/><text x="1.2.3">Dash</text></svg>'],
  ])('accepts %s: %j', (file, text) => {
    expect(scan(file, text)).toEqual([]);
  });
});

describe('install commands and version variables', () => {
  it.each([
    ['npm', 'npm install dashclaw@5.40.4'],
    ['a short version', 'npm i dashclaw@5'],
    ['a range', 'npm i dashclaw@^5.40.4'],
    ['pip', 'pip install "dashclaw==5.40.4"'],
    ['pip with an extra', 'pip install dashclaw[langchain]==5.40.4'],
    ['a pip minimum', 'pip install "dashclaw>=5.40.4"'],
    ['a scoped package', 'npx @dashclaw/cli@0.15.2 up'],
    ['the demo', 'npx dashclaw-demo@1.4.0'],
    ['a CDN link', 'https://unpkg.com/dashclaw@5.40.4/dashclaw.js'],
    ['a manifest snippet', '"dashclaw": "^5.40.4"'],
    ['a template variable', '`npm i dashclaw@${version}`'],
    ['a JSX variable', '<code>pip install dashclaw=={version}</code>'],
    ['a shell variable', 'npm i -g @dashclaw/cli@$CLI_VERSION'],
    ['a joined string', "'npm i dashclaw@' + version"],
  ])('flags %s in code and in markdown', (_, text) => {
    expect(scan('app/page.tsx', text)).toEqual(['pin']);
    expect(scan('README.md', text)).toEqual(['pin', 'pin']);
  });

  it.each([
    ['plain commands', 'npm install dashclaw && pip install dashclaw && npx dashclaw-demo'],
    ['a dist tag', 'npx @dashclaw/cli@latest up'],
    ['a marketplace name', '/plugin install dashclaw@dashclaw'],
    ['a database URL', 'postgresql://dashclaw:dashclaw@127.0.0.1:5432/dashclaw'],
    ['a placeholder', 'npm run drill -- --cli @dashclaw/cli@<version>'],
    ['someone else in the same command', 'pip install dashclaw langgraph==1.1.3 langchain-core==1.2.21'],
  ])('accepts %s', (_, text) => {
    expect(scan('app/page.tsx', text)).toEqual([]);
  });

  it.each([
    ['a file that may not show it', 'app/page.tsx', '<p>v{process.env.NEXT_PUBLIC_DASHCLAW_VERSION}</p>'],
    ['an alias', 'app/connect/page.tsx', 'const v = process.env.NEXT_PUBLIC_DASHCLAW_VERSION;'],
    ['an SDK label', 'app/components/Sidebar.tsx', '<b>Node SDK v{process.env.NEXT_PUBLIC_DASHCLAW_VERSION}</b>'],
    ['a pip label', 'app/settings/page.tsx', '<b>pip: {process.env.NEXT_PUBLIC_DASHCLAW_VERSION}</b>'],
    ['an install component', 'app/settings/page.tsx', '<InstallCommand\n  name="node"\n  version={process.env.NEXT_PUBLIC_DASHCLAW_VERSION}\n/>'],
    ['the platform variable on the plugin card', 'app/downloads/page.tsx', '<Card v={process.env.NEXT_PUBLIC_DASHCLAW_VERSION} />'],
    ['the plugin variable elsewhere', 'app/page.tsx', 'const v = process.env.NEXT_PUBLIC_PLUGIN_MANIFEST_VERSION;'],
    ['a new variable', 'next.config.js', 'env: { NEXT_PUBLIC_SDK_VERSION: VERSIONS.sdk },'],
  ])('flags a version variable in %s', (_, file, text) => {
    expect(scan(file, text)).toEqual(['variable']);
  });

  it.each([
    ['app/components/Sidebar.tsx', '<div>DashClaw v{process.env.NEXT_PUBLIC_DASHCLAW_VERSION}</div>'],
    ['app/downloads/page.tsx', 'role={`Manifest version v${process.env.NEXT_PUBLIC_PLUGIN_MANIFEST_VERSION}.`}'],
    ['next.config.js', 'env: { NEXT_PUBLIC_DASHCLAW_VERSION: VERSIONS.platform },'],
  ])('accepts the variable in %s', (file, text) => {
    expect(scan(file, text)).toEqual([]);
  });
});

describe('this repository', () => {
  it('has no finding', () => {
    expect(findVersionLiterals(process.cwd())).toEqual([]);
  });

  it('lists no example value that left its file', () => {
    for (const [file, values] of Object.entries(EXAMPLES)) {
      const text = readFileSync(file, 'utf8');
      for (const value of Object.keys(values)) expect(text, file).toContain(value);
    }
  });
});
