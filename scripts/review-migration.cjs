// This must run before loading any environment file or database module.
require('./review-only.cjs');
const fixtures = new Set([
  'postgresql://dashclaw:dashclaw@127.0.0.1:5432/dashclaw',
  'postgresql://dashclaw:dashclaw@127.0.0.1:5432/dashclaw_hosted_integration',
]);
if (!fixtures.has(process.env.DATABASE_URL)) {
  throw new Error('Review only. Migration requires an exact disposable CI fixture.');
}

// Never source an override after the exact fixture check.
process.env.DASHCLAW_ENV_FILE_DISABLE = '1';
