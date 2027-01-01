// This checkout is inert outside the isolated review job, even without Git metadata.
const e = process.env;
if (e.GITHUB_ACTIONS !== 'true' || e.GITHUB_EVENT_NAME !== 'pull_request' ||
    e.SCOUT_REVIEW_FIXTURES !== 'only' || e.VERCEL || e.VERCEL_ENV || e.VERCEL_URL) {
  throw new Error('Review only. Refusing to build or migrate outside fixture CI.');
}
