// Rerunnable install evidence for the MCP directory listings.
//
//   node scripts/listings/install-test.mjs [--cline] [--mcpb] [--out report.md] [--transcripts dir]
//
// Tests the PUBLISHED npm package, not the working tree. Docker tests run only when a daemon answers.
// Extra `docker build` flags for proxied networks go in INSTALL_TEST_DOCKER_BUILD_ARGS; anything
// else a reader must know about the environment goes in INSTALL_TEST_NOTE.
// Uses dummy credentials only. It never contacts a DashClaw instance: the dummy URL is 127.0.0.1:9.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { release, type as osType } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { probe, cleanEnv, freshDir } from './mcp-stdio.mjs';
import { buildMcpb } from './build-mcpb.mjs';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const value = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const DUMMY = { DASHCLAW_URL: 'http://127.0.0.1:9', DASHCLAW_API_KEY: 'dummy' };
const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim();

const lines = [];
const transcripts = {};
const results = [];
const say = (...s) => lines.push(...s);
const check = (name, pass, detail) => { results.push({ name, pass, detail }); };

function describe(title, key, r) {
  transcripts[key] = [...r.transcript, ...r.stderr.split('\n').filter(Boolean).map((l) => `!! ${l}`)];
  say(`### ${title}`, '');
  if (!r.ok) say(`Failed: ${r.error}`);
  if (r.init) {
    say(`- Startup to initialize reply: ${r.startupMs} ms`);
    say(`- Server: ${r.init.serverInfo.name} ${r.init.serverInfo.version}, capabilities: ${Object.keys(r.init.capabilities).join(', ')}`);
    for (const [label, v] of [['tools/list', r.tools], ['resources/list', r.resources], ['resources/templates/list', r.templates]]) {
      if (v) say(`- ${label}: ${v.error ? `error ${v.error}` : `${v.names.length}${v.names.length ? ` (${v.names.join(', ')})` : ''}`}`);
    }
  }
  for (const [name, res] of Object.entries(r.calls)) say(`- tools/call ${name}: isError=${res.isError}, reply \`${String(res.text ?? res.message).replace(/\s+/g, ' ').slice(0, 220)}\``);
  say('', 'stderr:', '```', r.stderr.trim().slice(0, 1500) || '(empty)', '```', '');
}

// 1. Registry truth
const npmView = JSON.parse(sh('npm', ['view', '@dashclaw/mcp-server', 'version', 'dist-tags', 'bin', '--json']));
// The manifest on main holds a placeholder. The version is computed from history.
const repoVersion = createRequire(import.meta.url)('../release/lib/versions.cjs').resolveVersions(root).versions.mcp;
say('## Registry', '', `- npm \`version\`: ${npmView.version}, dist-tags: ${JSON.stringify(npmView['dist-tags'])}, bin: ${JSON.stringify(npmView.bin)}`, `- Version this commit computes: ${repoVersion}`, '');
check('npm version equals the version of this commit', npmView.version === repoVersion, `${npmView.version} / ${repoVersion}`);

// 2. Fresh npx start, exactly as the README says
say('## Fresh npx start of the published package', '', 'Empty HOME, empty npm cache, empty working directory. `npx -y @dashclaw/mcp-server`.', '');
const npx = (extra, calls) => probe('npx', ['-y', '@dashclaw/mcp-server'], { env: cleanEnv(extra), calls });
const bare = await npx({});
describe('No env vars', 'npx-no-env', bare);
check('npx, no env: starts and answers initialize', bare.ok, bare.error ?? '');
check('npx, no env: registers no tools (documented in the README)', Boolean(bare.ok && bare.tools?.error), bare.tools?.error ?? `${bare.tools?.names.length} tools`);
const dummy = await npx(DUMMY, ['dashclaw_status', 'dashclaw_policies_list']);
describe('Dummy DASHCLAW_URL and DASHCLAW_API_KEY', 'npx-dummy-env', dummy);
check('npx, dummy env: lists tools', (dummy.tools?.names.length ?? 0) > 0, `${dummy.tools?.names.length ?? 0} tools`);
const half = await npx({ DASHCLAW_URL: DUMMY.DASHCLAW_URL });
describe('Only DASHCLAW_URL set', 'npx-url-only', half);

// 3. llms-install.md followed literally (mechanical dry run)
say('## llms-install.md, followed mechanically', '', 'The JSON block is read from `mcp-server/llms-install.md`. Only the placeholder values are replaced. No model reads the file in this step.', '');
const doc = readFileSync(join(root, 'mcp-server/llms-install.md'), 'utf8');
const settings = JSON.parse(doc.match(/```json\n([\s\S]*?)```/)[1]);
const entry = settings.mcpServers.dashclaw;
Object.assign(entry.env, DUMMY, { DASHCLAW_LOCAL_HOME: join(freshDir('local'), '.dashclaw-local') });
const settingsPath = join(freshDir('cline-settings'), 'cline_mcp_settings.json');
writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
const followed = await probe(entry.command, entry.args, { env: cleanEnv(entry.env), calls: ['dashclaw_policies_list'] });
say('Settings file written:', '```json', JSON.stringify(settings, null, 2), '```', '');
describe('Start from that entry', 'llms-install', followed);
check('llms-install entry: connects and lists dashclaw_guard', followed.tools?.names.includes('dashclaw_guard') ?? false, followed.error ?? '');

// 4. Cline CLI and Cline's MCP client library
if (flag('--cline')) {
  say('## Cline CLI and Cline MCP client library', '');
  try {
    const dir = freshDir('cline');
    writeFileSync(join(dir, 'package.json'), '{"private":true}\n');
    sh('npm', ['install', '--no-audit', '--no-fund', 'cline'], { cwd: dir });
    const cli = join(dir, 'node_modules/cline/bin/cline');
    const env = cleanEnv();
    const version = sh(process.execPath, [cli, '--version'], { env });
    const installed = sh(process.execPath, [cli, 'mcp', 'install', 'dashclaw', '--yes', '--json', '--', 'npx', '-y', '@dashclaw/mcp-server'], { env });
    say(`- \`cline --version\`: ${version}`, '- `cline mcp install dashclaw --yes --json -- npx -y @dashclaw/mcp-server`:', '```json', installed, '```');
    const listed = spawnSync(process.execPath, [join(root, 'scripts/listings/cline-client-check.mjs'), dir, settingsPath], { env: cleanEnv(), encoding: 'utf8', timeout: 180_000 });
    const names = JSON.parse(listed.stdout.trim().split('\n').at(-1)).tools;
    say(`- @cline/core \`InMemoryMcpManager\` on the llms-install settings file connected and listed ${names.length} tools.`, '');
    check("Cline's MCP client library connects from the llms-install settings", names.includes('dashclaw_guard'), `${names.length} tools`);
  } catch (e) {
    say(`Failed: ${e.message.slice(0, 1500)}`, '');
    check("Cline's MCP client library connects from the llms-install settings", false, e.message.slice(0, 200));
  }
}

// 5. MCPB bundle for Smithery
if (flag('--mcpb')) {
  say('## MCPB bundle (Smithery local server format)', '');
  try {
    const built = buildMcpb();
    const unpacked = freshDir('mcpb-unpacked');
    sh('npx', ['-y', '@anthropic-ai/mcpb', 'unpack', built.bundle, unpacked]);
    const cfg = built.manifest.server.mcp_config;
    const env = cleanEnv();
    const values = { dashclaw_url: DUMMY.DASHCLAW_URL, dashclaw_api_key: DUMMY.DASHCLAW_API_KEY, dashclaw_agent_id: 'smithery' };
    const fill = (s) => s.replace('${__dirname}', unpacked).replace('${HOME}', env.HOME).replace(/\$\{user_config\.(\w+)\}/, (_, k) => values[k]);
    const bundled = await probe(cfg.command, cfg.args.map(fill), { env: { ...env, ...Object.fromEntries(Object.entries(cfg.env).map(([k, v]) => [k, fill(v)])) } });
    say(`- \`mcpb validate\`: ${built.validate}`, `- Bundle size: ${built.bytes} bytes (Smithery CLI limit: 25 MB)`, '');
    describe('Unpacked bundle started from its manifest', 'mcpb', bundled);
    check('MCPB bundle: validates, unpacks and lists tools', (bundled.tools?.names.length ?? 0) > 0 && built.bytes < 25 * 1024 * 1024, `${bundled.tools?.names.length} tools`);
  } catch (e) {
    say(`Failed: ${e.message.slice(0, 1500)}`, '');
    check('MCPB bundle: validates, unpacks and lists tools', false, e.message.slice(0, 200));
  }
}

// 6. Docker image from mcp-server/Dockerfile
say('## Docker image from mcp-server/Dockerfile', '');
const daemon = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], { encoding: 'utf8' });
if (daemon.status !== 0) {
  say(`Not tested. No Docker daemon answered: ${(daemon.stderr || daemon.error?.message || '').trim().slice(0, 300)}`, '');
} else {
  const tag = 'dashclaw-mcp:installtest';
  const extra = (process.env.INSTALL_TEST_DOCKER_BUILD_ARGS ?? '').split(' ').filter(Boolean);
  try {
    sh('docker', ['build', '--no-cache', ...extra, '-f', 'mcp-server/Dockerfile', '-t', tag, 'mcp-server'], { cwd: root });
    say(`- Docker server ${daemon.stdout.trim()}. Image built.`, `- Installed in the image: \`${sh('docker', ['run', '--rm', '--entrypoint', 'sh', tag, '-c', 'node -v; npm ls -g @dashclaw/mcp-server --depth=0']).replace(/\s+/g, ' ')}\``, '');
    const run = (flags, calls) => probe('docker', ['run', '-i', '--rm', ...flags, tag], { env: { ...process.env }, calls });
    const e = (o) => Object.entries(o).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
    const noEnv = await run([]);
    describe('Container, no env vars', 'docker-no-env', noEnv);
    check('Docker, no env: registers no tools', Boolean(noEnv.ok && noEnv.tools?.error), noEnv.tools?.error ?? `${noEnv.tools?.names.length} tools`);
    const withEnv = await run(e(DUMMY));
    describe('Container, dummy env vars', 'docker-dummy-env', withEnv);
    check('Docker, dummy env: lists tools', (withEnv.tools?.names.length ?? 0) > 0, `${withEnv.tools?.names.length ?? 0} tools`);
    const nonRoot = await run(['--user', 'node', ...e(DUMMY)]);
    describe('Container as a non root user (working directory / is not writable)', 'docker-non-root', nonRoot);
    check('Server starts when the working directory is not writable', nonRoot.ok, nonRoot.error ?? '');
  } catch (err) {
    say(`Build or run failed: ${String(err.stderr || err.message).slice(-1500)}`, '');
    check('Docker image builds', false, 'see log');
  }
}

const header = [
  `# MCP server install test, ${new Date().toISOString().slice(0, 10)}`,
  '',
  `Generated by \`node scripts/listings/install-test.mjs ${argv.join(' ')}\`.`,
  '',
  `- OS: ${osType()} ${release()}${(() => { try { return `, ${readFileSync('/etc/os-release', 'utf8').match(/PRETTY_NAME="(.*)"/)[1]}`; } catch { return ''; } })()}`,
  `- Node: ${process.version}, npm ${sh('npm', ['-v'])}`,
  `- Package: @dashclaw/mcp-server ${npmView.version} from the npm registry`,
  '- Credentials: dummy values only. No DashClaw instance was contacted. No tool call reached a server.',
  ...(process.env.INSTALL_TEST_NOTE ? [`- Note: ${process.env.INSTALL_TEST_NOTE}`] : []),
  '',
  '## Results',
  '',
  '| Check | Result | Detail |',
  '|---|---|---|',
  ...results.map((r) => `| ${r.name} | ${r.pass ? 'pass' : 'FAIL'} | ${String(r.detail).replace(/\|/g, '/')} |`),
  '',
];
const report = `${[...header, ...lines].join('\n')}\n`;
if (value('--transcripts')) {
  const dir = resolve(value('--transcripts'));
  mkdirSync(dir, { recursive: true });
  for (const [k, t] of Object.entries(transcripts)) writeFileSync(join(dir, `${k}.txt`), `${t.join('\n')}\n`);
}
if (value('--out')) writeFileSync(resolve(value('--out')), report);
else process.stdout.write(report);
console.error(results.map((r) => `${r.pass ? 'pass' : 'FAIL'}  ${r.name}: ${r.detail}`).join('\n'));
