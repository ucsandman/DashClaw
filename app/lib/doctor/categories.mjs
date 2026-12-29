// app/lib/doctor/categories.mjs

/**
 * Every doctor category in the order it runs and prints, with its heading.
 * engine.mjs and format.mjs both read this. A category missing here never runs,
 * and format.mjs used to keep its own list that dropped checks from the output.
 */
export const CATEGORY_LABELS = {
  database: 'Database',
  config: 'Configuration',
  auth: 'Auth',
  deployment: 'Deployment',
  sdk: 'SDK',
  governance: 'Governance',
  'write-canary': 'Write Canary',
  'openclaw-plugin': 'OpenClaw Plugin',
  hosted: 'Hosted',
  'data-hygiene': 'Data Hygiene',
};

export const CATEGORY_ORDER = Object.keys(CATEGORY_LABELS);
