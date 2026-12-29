// The `--port <n>` flag of scripts/setup.mjs: which local port the dashboard will use.
const DEFAULT_PORT = 3000;

export function parseSetupPort(argv) {
  let port = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== '--port') continue;
    const value = argv[++i] ?? '';
    const n = Number(value);
    if (!/^\d+$/.test(value) || n < 1 || n > 65535) {
      throw new Error('--port requires a port number from 1 to 65535');
    }
    port = n;
  }
  return port;
}

export function localDashboardUrl(port) {
  return `http://localhost:${port ?? DEFAULT_PORT}`;
}
