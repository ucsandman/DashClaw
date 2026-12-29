// Build an MCPB bundle of the PUBLISHED @dashclaw/mcp-server, the form Smithery accepts for a
// local stdio server (`smithery mcp publish <bundle.mcpb> -n <namespace>/dashclaw`).
// Usage: node scripts/listings/build-mcpb.mjs [outDir]   Publishes nothing.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, copyFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { freshDir } from './mcp-stdio.mjs';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));

export function buildMcpb(outDir = freshDir('mcpb-out')) {
  const stage = freshDir('mcpb-stage');
  const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  writeFileSync(join(stage, 'package.json'), '{"private":true}\n');
  run('npm', ['install', '--omit=dev', '--no-audit', '--no-fund', '@dashclaw/mcp-server'], stage);
  const pkg = JSON.parse(readFileSync(join(stage, 'node_modules/@dashclaw/mcp-server/package.json'), 'utf8'));
  const entry = 'node_modules/@dashclaw/mcp-server/bin/dashclaw-mcp.js';
  copyFileSync(join(root, 'docs/launch/listings/logo-400.png'), join(stage, 'icon.png'));
  const manifest = {
    manifest_version: '0.3',
    name: 'dashclaw',
    display_name: 'DashClaw',
    version: pkg.version,
    description: pkg.description,
    author: { name: 'DashClaw', url: 'https://github.com/ucsandman/DashClaw' },
    repository: { type: 'git', url: 'https://github.com/ucsandman/DashClaw' },
    license: pkg.license,
    icon: 'icon.png',
    server: {
      type: 'node',
      entry_point: entry,
      mcp_config: {
        command: 'node',
        args: [`\${__dirname}/${entry}`],
        env: {
          DASHCLAW_URL: '${user_config.dashclaw_url}',
          DASHCLAW_API_KEY: '${user_config.dashclaw_api_key}',
          DASHCLAW_AGENT_ID: '${user_config.dashclaw_agent_id}',
          DASHCLAW_LOCAL_HOME: '${HOME}/.dashclaw-local',
        },
      },
    },
    user_config: {
      dashclaw_url: { type: 'string', title: 'DashClaw URL', description: 'Base URL of your DashClaw instance.', required: true },
      dashclaw_api_key: { type: 'string', title: 'API key', description: 'DashClaw workspace API key (oc_live_...).', required: true, sensitive: true },
      dashclaw_agent_id: { type: 'string', title: 'Agent ID', description: 'Name shown in DashClaw for this agent.', required: false, default: 'smithery' },
    },
  };
  writeFileSync(join(stage, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  const bundle = join(outDir, 'server.mcpb');
  const validate = run('npx', ['-y', '@anthropic-ai/mcpb', 'validate', join(stage, 'manifest.json')], stage);
  run('npx', ['-y', '@anthropic-ai/mcpb', 'pack', stage, bundle], stage);
  return { bundle, bytes: statSync(bundle).size, validate: validate.trim(), manifest };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const r = buildMcpb(process.argv[2] ? resolve(process.argv[2]) : undefined);
  console.log(`${r.validate}\nBundle: ${r.bundle} (${r.bytes} bytes)`);
}
