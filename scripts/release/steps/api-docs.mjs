/**
 * API docs: the route inventory and the stable OpenAPI spec, generated from
 * app/api/**. They used to be committed and guarded by two CI diff gates; now
 * they are build outputs, so there is no committed copy to drift.
 */
import { generateApiInventory, serializeApiInventoryJson, serializeApiInventoryMarkdown } from '../../generate-api-inventory.mjs';
import { generateOpenApiSpec, serializeOpenApiSpec } from '../../generate-openapi.mjs';

export default {
  name: 'api-docs',
  async run(ctx) {
    const inventory = await generateApiInventory(ctx.root);
    ctx.write('docs/api-inventory.json', serializeApiInventoryJson(inventory));
    ctx.write('docs/api-inventory.md', serializeApiInventoryMarkdown(inventory, { verified: ctx.commitDate || 'unknown' }));
    const spec = await generateOpenApiSpec(ctx.root, { version: ctx.versions.platform });
    ctx.write('docs/openapi/critical-stable.openapi.json', serializeOpenApiSpec(spec));
  },
};
