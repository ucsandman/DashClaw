/**
 * Surface counts, computed from source every time. Nothing stores a count:
 * the app imports the derived JSON, and prose in the repo does not cite numbers.
 *
 *   routes        app/api/**​/route.*           (by maturity)
 *   sdk           public methods of the DashClaw client class, Node and Python
 *   mcp           tool and resource definitions in mcp-server/src
 *   policyTypes   POLICY_TYPES in app/lib/validate.js
 *   shields       shield definitions in app/policies/lib/shields.js
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { generateApiInventory } from '../../generate-api-inventory.mjs';

function countMatches(root, file, re) {
  return (readFileSync(join(root, file), 'utf8').match(re) || []).length;
}

export async function computeCounts(root) {
  const inventory = await generateApiInventory(root);
  const sdkOut = execFileSync(process.execPath, ['scripts/count-sdk-methods.mjs'], { cwd: root, encoding: 'utf8' });
  const node = Number(/Node[^:]*:\s*(\d+)/.exec(sdkOut)?.[1]);
  const python = Number(/Python[^:]*:\s*(\d+)/.exec(sdkOut)?.[1]);
  if (!node || !python) throw new Error('count-sdk-methods.mjs did not return both SDK counts');
  const validateSrc = readFileSync(join(root, 'app/lib/validate.js'), 'utf8');
  const ptMatch = /const POLICY_TYPES\s*=\s*\[([^\]]+)\]/.exec(validateSrc);
  const toolsSrc = readFileSync(join(root, 'mcp-server/src/tools.ts'), 'utf8');
  return {
    routes: {
      total: inventory.summary.total_routes,
      stable: inventory.summary.stable_routes,
      beta: inventory.summary.beta_routes,
      experimental: inventory.summary.experimental_routes,
    },
    sdk: { node, python },
    mcp: {
      tools: countMatches(root, 'mcp-server/src/tools.ts', /^\s*name:\s*['"]dashclaw_/gm),
      resources: countMatches(root, 'mcp-server/src/resources.ts', /^\s*uri:\s*['"]/gm),
      toolNames: [...toolsSrc.matchAll(/^\s*name:\s*['"](dashclaw_\w+)['"]/gm)].map((m) => m[1]).sort(),
    },
    policyTypes: ptMatch ? (ptMatch[1].match(/'[^']+'/g) || []).length : 0,
    shields: countMatches(root, 'app/policies/lib/shields.js', /^\s*id:\s*['"]/gm),
  };
}
