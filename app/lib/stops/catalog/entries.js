// Normalised view of the hand authored catalog (commands.js + incidents.js).
// Pure data handling with no Node APIs, so the generator, the page module and
// the tests all read the catalog through the same code.

import { COMMAND_CLASSES } from './commands.js';
import { INCIDENTS } from './incidents.js';

const SHELLS = new Set(['posix', 'powershell', 'cmd', null]);
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DATE = /^\d{4}-\d{2}(-\d{2})?$/;
const REVIEW_STATUSES = new Set(['awaiting-owner', 'source-checked', 'owner-confirmed']);

function normaliseRun(run) {
  return {
    id: run.id,
    tool: run.tool,
    input: run.input,
    display: run.display,
    shell: run.shell ?? null,
    reconstruction: run.reconstruction === true,
  };
}

function normaliseEntry(raw, kind) {
  const twin = raw.safeTwin || null;
  return {
    slug: raw.slug,
    kind,
    title: raw.title,
    searchTitle: raw.searchTitle,
    description: raw.description,
    summary: raw.summary,
    whyItHurts: raw.whyItHurts || [],
    safeTwin: twin ? { display: twin.display, note: twin.note } : null,
    safeTwinRun: twin ? normaliseRun(twin) : null,
    runs: (raw.runs || []).map(normaliseRun),
    related: raw.related || [],
    incident: kind === 'incident' ? raw.incident || null : null,
  };
}

/**
 * Every catalog entry, commands first then incidents, in file order.
 * `source` replaces either list. The pages never pass it. It exists so an
 * incident can be tried through the generator before it is added to the
 * catalog (see the header of scripts/stops/generate.mjs).
 */
export function listCatalogEntries(source = {}) {
  const commands = source.commands || COMMAND_CLASSES;
  const incidents = source.incidents || INCIDENTS;
  return [
    ...commands.map((c) => normaliseEntry(c, 'command')),
    ...incidents.map((i) => normaliseEntry(i, 'incident')),
  ];
}

/** Every literal run in the catalog, safe twins included, in catalog order. */
export function listCatalogRuns(source = {}) {
  const runs = [];
  for (const entry of listCatalogEntries(source)) {
    for (const run of entry.runs) runs.push(run);
    if (entry.safeTwinRun) runs.push(entry.safeTwinRun);
  }
  return runs;
}

// Copy rules that can be checked mechanically: no em dash, no en dash, no
// hyphen used as a sentence separator, no exclamation mark.
function copyProblems(text) {
  const problems = [];
  if (/[\u2013\u2014]/.test(text)) problems.push('contains an em dash or en dash');
  if (/ - /.test(text)) problems.push('uses " - " as a separator');
  if (/!/.test(text)) problems.push('contains an exclamation mark');
  return problems;
}

function checkCopy(errors, where, text) {
  if (typeof text !== 'string' || text.trim() === '') {
    errors.push(`${where}: missing`);
    return;
  }
  for (const problem of copyProblems(text)) errors.push(`${where}: ${problem}`);
}

function checkRun(errors, where, run, seenRunIds) {
  if (!run.id || !SLUG.test(run.id)) errors.push(`${where}: run id must be lowercase with hyphens`);
  if (seenRunIds.has(run.id)) errors.push(`${where}: run id "${run.id}" is used twice`);
  seenRunIds.add(run.id);
  if (typeof run.tool !== 'string' || !run.tool) errors.push(`${where}: tool is required`);
  if (!run.input || typeof run.input !== 'object') errors.push(`${where}: input must be an object`);
  if (typeof run.display !== 'string' || !run.display) errors.push(`${where}: display is required`);
  if (!SHELLS.has(run.shell)) errors.push(`${where}: shell must be posix, powershell, cmd or null`);
  // A shell run shows exactly the command that was graded.
  if (typeof run.input?.command === 'string' && run.display !== run.input.command) {
    errors.push(`${where}: display must equal the literal command`);
  }
}

function checkIncident(errors, where, entry) {
  const incident = entry.incident;
  if (!incident) {
    errors.push(`${where}: an incident entry needs an incident block`);
    return;
  }
  if (!DATE.test(incident.date || '')) errors.push(`${where}: incident.date must be YYYY-MM or YYYY-MM-DD`);
  checkCopy(errors, `${where} incident.agent`, incident.agent);
  checkCopy(errors, `${where} incident.affected`, incident.affected);
  const paragraphs = incident.whatHappened || [];
  if (paragraphs.length < 2 || paragraphs.length > 4) errors.push(`${where}: incident.whatHappened needs 2 to 4 paragraphs`);
  paragraphs.forEach((p, i) => checkCopy(errors, `${where} incident.whatHappened[${i}]`, p));
  const sources = incident.sources || [];
  if (sources.length === 0) errors.push(`${where}: an incident needs at least one source`);
  sources.forEach((s, i) => {
    if (!s.title || !s.publisher) errors.push(`${where}: source ${i} needs a title and a publisher`);
    if (!/^https:\/\//.test(s.url || '')) errors.push(`${where}: source ${i} needs an https url`);
    if (!DATE.test(s.date || '')) errors.push(`${where}: source ${i} date must be YYYY-MM or YYYY-MM-DD`);
  });
  const rebuilt = entry.runs.some((r) => r.reconstruction);
  if (rebuilt && !incident.reconstructionNote) errors.push(`${where}: reconstructionNote is required when a run is a reconstruction`);
  if (incident.reconstructionNote) checkCopy(errors, `${where} incident.reconstructionNote`, incident.reconstructionNote);
  if (!Array.isArray(incident.caveats)) errors.push(`${where}: incident.caveats must be a list (it may be empty)`);
  else incident.caveats.forEach((c, i) => checkCopy(errors, `${where} incident.caveats[${i}]`, c));
  const review = incident.review;
  if (!review || !REVIEW_STATUSES.has(review.status)) {
    errors.push(`${where}: incident.review.status must be awaiting-owner, source-checked or owner-confirmed`);
  } else {
    if (typeof review.method !== 'string' || !review.method) errors.push(`${where}: incident.review.method is required`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(review.readOn || '')) errors.push(`${where}: incident.review.readOn must be YYYY-MM-DD`);
  }
}

/**
 * The review statuses that let an incident reach the pages. 'source-checked'
 * means every quote, title and quoted command was compared exactly with the
 * text of the live report. 'owner-confirmed' means the owner did that
 * comparison. Never write the second for work the owner did not do.
 */
export const PUBLISHABLE_REVIEWS = new Set(['source-checked', 'owner-confirmed']);

/** True when an entry must stay off the pages whatever its verdicts are. */
export function isHeldForReview(entry) {
  return entry.kind === 'incident' && !PUBLISHABLE_REVIEWS.has(entry.incident?.review?.status);
}

/** Returns a list of problems with the catalog. Empty means it is well formed. */
export function validateCatalog(source = {}) {
  const errors = [];
  const entries = listCatalogEntries(source);
  const slugs = new Set();
  const seenRunIds = new Set();

  for (const entry of entries) {
    const where = `[${entry.slug || 'entry without slug'}]`;
    if (!entry.slug || !SLUG.test(entry.slug)) errors.push(`${where}: slug must be lowercase with hyphens`);
    if (slugs.has(entry.slug)) errors.push(`${where}: slug is used twice`);
    slugs.add(entry.slug);

    checkCopy(errors, `${where} title`, entry.title);
    checkCopy(errors, `${where} searchTitle`, entry.searchTitle);
    checkCopy(errors, `${where} description`, entry.description);
    checkCopy(errors, `${where} summary`, entry.summary);
    if ((entry.searchTitle || '').length >= 60) errors.push(`${where}: searchTitle must be under 60 characters`);
    const descriptionLength = (entry.description || '').length;
    if (descriptionLength < 120 || descriptionLength > 155) {
      errors.push(`${where}: description is ${descriptionLength} characters, needs 120 to 155`);
    }
    if (entry.whyItHurts.length < 2 || entry.whyItHurts.length > 4) errors.push(`${where}: whyItHurts needs 2 to 4 paragraphs`);
    entry.whyItHurts.forEach((p, i) => checkCopy(errors, `${where} whyItHurts[${i}]`, p));

    if (entry.runs.length === 0) errors.push(`${where}: at least one run is required`);
    entry.runs.forEach((run, i) => checkRun(errors, `${where} runs[${i}]`, run, seenRunIds));
    if (entry.kind === 'command' && entry.runs.some((r) => r.reconstruction)) {
      errors.push(`${where}: a command class cannot contain a reconstruction`);
    }
    if (entry.safeTwinRun) {
      checkRun(errors, `${where} safeTwin`, entry.safeTwinRun, seenRunIds);
      checkCopy(errors, `${where} safeTwin.note`, entry.safeTwin.note);
      if (entry.safeTwinRun.reconstruction) errors.push(`${where}: a safe twin cannot be a reconstruction`);
    }
    if (entry.kind === 'incident') checkIncident(errors, where, entry);
  }

  for (const entry of entries) {
    for (const slug of entry.related) {
      if (!slugs.has(slug)) errors.push(`[${entry.slug}]: related slug "${slug}" does not exist`);
      if (slug === entry.slug) errors.push(`[${entry.slug}]: an entry cannot be related to itself`);
    }
  }
  return errors;
}
