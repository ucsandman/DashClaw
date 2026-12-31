import fs from 'node:fs/promises';
import path from 'node:path';
import { DashClaw } from '../../../sdk/dashclaw.js';

async function readJson(rootDir, relativePath) {
  const fullPath = path.join(rootDir, relativePath);
  const raw = await fs.readFile(fullPath, 'utf8');
  return JSON.parse(raw);
}

async function readPythonMethods(rootDir) {
  const clientPath = path.join(rootDir, 'sdk-python', 'dashclaw', 'client.py');
  const raw = await fs.readFile(clientPath, 'utf8');
  return Array.from(raw.matchAll(/^    def ([A-Za-z_][A-Za-z0-9_]*)\(/gm), (match) => match[1]);
}

function selectPythonMethods(methods, canonicalRoot) {
  if (canonicalRoot === 'capabilities') {
    return methods.filter((method) => method.includes('capability') || method.includes('capabilities'));
  }

  if (canonicalRoot === 'workflows') {
    return methods.filter((method) => method.includes('workflow') || method.includes('workflows'));
  }

  return methods.filter((method) => !method.startsWith('_'));
}

function getPythonDomains(publicSurface) {
  const domains = publicSurface.python?.domains;
  if (domains) return domains;

  if (publicSurface.python?.required_methods) {
    return {
      default: {
        canonical_root: publicSurface.python?.canonical_root || 'public surface',
        required_methods: publicSurface.python.required_methods,
      },
    };
  }

  return {};
}

function discoverNodeMethods() {
  const sdk = new DashClaw({
    baseUrl: 'http://localhost',
    apiKey: 'test-key',
    agentId: 'test-agent',
  });
  return Object.keys(sdk.execution?.capabilities || {});
}

export async function discoverSdkSurface(rootDir) {
  const publicSurface = await readJson(rootDir, 'contracts/sdk/public-surface.json');
  const pythonMethodList = await readPythonMethods(rootDir);
  const pythonDomains = getPythonDomains(publicSurface);
  const pythonMethods = Object.fromEntries(
    Object.entries(pythonDomains).map(([name, domain]) => [
      name,
      selectPythonMethods(pythonMethodList, domain?.canonical_root),
    ]),
  );

  return {
    nodeMethods: discoverNodeMethods(),
    pythonMethods,
  };
}

export async function checkSdkSurface(contracts, discoveredSurface = null) {
  const findings = [];
  const publicSurface = contracts.sdk['public-surface'];
  const discovered = discoveredSurface || await discoverSdkSurface(process.cwd());

  for (const method of publicSurface.node?.required_methods || []) {
    if (!discovered.nodeMethods.includes(method)) {
      findings.push({
        code: 'missing_node_sdk_method',
        message: `Node SDK execution.capabilities is missing required method "${method}"`,
      });
    }
  }

  for (const method of discovered.nodeMethods || []) {
    if (!(publicSurface.node?.required_methods || []).includes(method)) {
      findings.push({
        code: 'undeclared_node_sdk_method',
        message: `Node SDK execution.capabilities exposes undeclared public method "${method}". Update contracts/sdk/public-surface.json.`,
      });
    }
  }

  const pythonDomains = getPythonDomains(publicSurface);
  for (const domain of Object.values(pythonDomains)) {
    const canonicalRoot = domain?.canonical_root || 'public surface';
    const discoveredMethods = Array.isArray(discovered.pythonMethods)
      ? discovered.pythonMethods
      : discovered.pythonMethods?.[Object.keys(pythonDomains).find((key) => pythonDomains[key] === domain)] || [];

    for (const method of domain?.required_methods || []) {
      if (!discoveredMethods.includes(method)) {
        findings.push({
          code: 'missing_python_sdk_method',
          message: `Python SDK ${canonicalRoot} is missing required method "${method}"`,
        });
      }
    }

    for (const method of discoveredMethods) {
      if (!(domain?.required_methods || []).includes(method)) {
        findings.push({
          code: 'undeclared_python_sdk_method',
          message: `Python SDK ${canonicalRoot} exposes undeclared public method "${method}". Update contracts/sdk/public-surface.json.`,
        });
      }
    }
  }

  return {
    ok: findings.length === 0,
    findings,
    discovered,
  };
}
