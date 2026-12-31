/**
 * Counts: one JSON file the app imports wherever it shows a number of routes,
 * SDK methods, MCP tools, policy types or shields. Replaces the hand-kept
 * numbers that scripts/check-doc-counts.mjs used to rewrite across twenty files.
 */
import { computeCounts } from '../lib/counts.mjs';

export default {
  name: 'counts',
  async run(ctx) {
    ctx.counts = await computeCounts(ctx.root);
    ctx.write('app/lib/derived/counts.json', `${JSON.stringify(ctx.counts, null, 2)}\n`);
  },
};
