// Connect with Cline's own MCP client library (@cline/core) using a cline_mcp_settings.json.
// No model and no model key involved, so this is NOT a test of the Cline agent reading llms-install.md.
// Usage: node cline-client-check.mjs <dir holding node_modules/@cline/core> <settings.json>
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [, , clineDir, settings] = process.argv;
const core = await import(pathToFileURL(join(clineDir, 'node_modules/@cline/core/dist/index.js')).href);
const manager = new core.InMemoryMcpManager({
  clientFactory: core.createDefaultMcpServerClientFactory({ settingsPath: settings }),
});
await core.registerMcpServersFromSettingsFile(manager, { filePath: settings });
await manager.connectServer('dashclaw');
const tools = await manager.listTools('dashclaw');
console.log(JSON.stringify({ tools: tools.map((t) => t.name) }));
await manager.dispose();
process.exit(0);
