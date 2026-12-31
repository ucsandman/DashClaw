// Pins the server half of the public /stops pages.
//
// app/lib/stops/verdicts.generated.json says what the guard does with every
// literal tool call in the /stops catalog, under every shipped policy pack and
// policy mode. This test recomputes all of it with the real evaluator, from
// the stored hook contexts, and compares. A page can therefore never show a
// verdict the code does not give: change the guard, a pack or the catalog and
// `npm run derive` rebuilds it. This test recomputes it a second way.
//
// The hook half (literal tool call to hook context) is pinned by
// hooks/tests/test_stops_hook_contexts.py.

import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import generated from '../../app/lib/stops/verdicts.generated.json';
import storedContexts from '../../app/lib/stops/hook-contexts.generated.json';
import { listCatalogEntries, listCatalogRuns, validateCatalog } from '../../app/lib/stops/catalog/entries.js';
import * as stops from '../../app/lib/stops/index.js';
import {
  createMemoryDb,
  installAllPacks,
  describeLoadedPacks,
  evaluateRuns,
  buildRecipes,
  evaluateHookContext,
  listPacks,
  isStop,
  DEFAULT_PACK_ID,
  HOOK_FILE,
  EVALUATOR_FILE,
} from '../../scripts/stops/lib/harness.mjs';
import { SHORT_LIST_CAP } from '../../app/lib/guardrails/short-list.ts';
import { INCIDENTS } from '../../app/lib/stops/catalog/incidents.js';

const ROOT = process.cwd();
const REGENERATE = 'Run `npm run stops:generate` and commit hook-contexts.generated.json.';
const DECISIONS = ['allow', 'warn', 'allow_contained', 'require_approval', 'block'];
const plain = (value) => JSON.parse(JSON.stringify(value));
const source = (file) => readFileSync(path.join(ROOT, file), 'utf8');

const catalogRuns = listCatalogRuns();
const hookContexts = Object.fromEntries(Object.entries(storedContexts.runs).map(([id, run]) => [id, run.context]));

let recomputed;
let db;
let loaded;

beforeAll(async () => {
  db = createMemoryDb();
  const installed = await installAllPacks(db);
  loaded = installed.loaded;
  const { skippedPacks } = installed;
  recomputed = {
    packs: plain(describeLoadedPacks(db, loaded)),
    skippedPacks: plain(skippedPacks),
    runs: plain(await evaluateRuns(db, loaded, catalogRuns, hookContexts)),
  };
  recomputed.recipes = plain(
    await buildRecipes(db, loaded, recomputed.packs, listCatalogEntries(), recomputed.runs, hookContexts),
  );
}, 120_000);

describe('/stops catalog', () => {
  it('is well formed', () => {
    expect(validateCatalog()).toEqual([]);
  });

  it('covers the command classes the pages are built for', () => {
    const commands = listCatalogEntries().filter((entry) => entry.kind === 'command');
    expect(commands.length).toBeGreaterThanOrEqual(22);
    for (const entry of commands) {
      expect(entry.runs.length, entry.slug).toBeGreaterThanOrEqual(2);
      expect(entry.runs.length, entry.slug).toBeLessThanOrEqual(4);
    }
  });

  it('uses only documentation hosts', () => {
    const allowedHosts = new Set(['example.com', 'api.stripe.com']);
    for (const run of catalogRuns) {
      const text = JSON.stringify(run.input);
      for (const match of text.matchAll(/https?:\/\/([a-z0-9.-]+)/gi)) {
        expect(allowedHosts.has(match[1]), `${run.id} names host ${match[1]}`).toBe(true);
      }
      for (const match of text.matchAll(/\b(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}\b/g)) {
        expect(match[1], `${run.id} uses an address outside the documentation range`).toBe('203.0.113');
      }
    }
  });

  it('has a stored hook context for exactly the literals in the catalog', () => {
    expect(Object.keys(storedContexts.runs).sort(), REGENERATE).toEqual(catalogRuns.map((run) => run.id).sort());
    for (const run of catalogRuns) {
      const stored = storedContexts.runs[run.id];
      expect({ tool: stored.tool, input: stored.input }, `${run.id}: ${REGENERATE}`).toEqual({
        tool: run.tool,
        input: run.input,
      });
    }
  });
});

describe('/stops verdicts match the real guard', () => {
  it('evaluates every shipped pack and policy mode, or says why not', () => {
    const shipped = listPacks().map((pack) => pack.id);
    const accounted = [...generated.packs.map((pack) => pack.id), ...generated.skippedPacks.map((pack) => pack.id)];
    expect(accounted.sort(), REGENERATE).toEqual([...shipped].sort());
    for (const skipped of generated.skippedPacks) {
      expect(typeof skipped.reason).toBe('string');
      expect(skipped.reason.length).toBeGreaterThan(0);
    }
  });

  it('stores the packs exactly as the product installs them', () => {
    expect(recomputed.packs, REGENERATE).toEqual(generated.packs);
    expect(recomputed.skippedPacks, REGENERATE).toEqual(generated.skippedPacks);
  });

  it('marks the pack every install is born with as the only default', () => {
    const defaults = generated.packs.filter((pack) => pack.isDefault);
    expect(defaults.map((pack) => pack.id)).toEqual([DEFAULT_PACK_ID]);
    expect(generated.packs[0].id).toBe(DEFAULT_PACK_ID);
    // The default is whatever seedCatastrophePack installs. Both entry paths
    // (a fresh self-hosted install and a hosted trial workspace) must call it,
    // or "default pack" on the pages would not describe a real install.
    expect(source('scripts/auto-migrate.mjs')).toContain('seedCatastrophePack(');
    expect(source('app/lib/repositories/hosted-workspace.repository.ts')).toContain('seedCatastrophePack(');
  });

  it('stores exactly the runs in the catalog', () => {
    expect(Object.keys(generated.runs).sort(), REGENERATE).toEqual(catalogRuns.map((run) => run.id).sort());
  });

  it.each(catalogRuns.map((run) => [run.id]))('recomputes %s', (id) => {
    expect(recomputed.runs[id], `${id}: ${REGENERATE}`).toEqual(generated.runs[id]);
  });

  // A recipe is the state a page describes for an entry the default pack lets
  // through: one pack installed, one named rule put on the Short List with
  // the writes the Policies page makes, through the real PATCH /api/policies
  // handler. It is rebuilt here from nothing and must match what is stored.
  it('recomputes every single rule Short List recipe', () => {
    expect(recomputed.recipes, REGENERATE).toEqual(generated.recipes);
    for (const [slug, recipe] of Object.entries(generated.recipes)) {
      expect(isStop(recipe.headline.decision), slug).toBe(true);
      expect(recipe.headline.reasons.some((reason) => reason.startsWith(`${recipe.rule}: `)), slug).toBe(true);
      expect(recipe.options[0], slug).toMatchObject({ pack: recipe.pack, rule: recipe.rule });
    }
  });

  it('stores the Short List cap the product enforces', () => {
    expect(generated.shortListCap).toBe(SHORT_LIST_CAP);
  });

  // Every pack but the default is installed in Watch. If that ever changes,
  // the pages that say "not stopped out of the box" need a second look.
  it('records, per rule, whether it can interrupt as installed and after promotion', () => {
    for (const pack of generated.packs) {
      for (const rule of pack.rules) {
        expect(['HOLD', 'BLOCK', 'WATCH', 'WATCH_OFF_LIST', 'OFF'], rule.name).toContain(rule.tier);
        expect(['named', 'threshold', 'other'], rule.name).toContain(rule.kind);
        if (pack.kind === 'mode' || pack.isDefault) expect(rule.promotion, rule.name).toBeNull();
        else expect(Array.isArray(rule.promotion.steps), rule.name).toBe(true);
      }
    }
  });

  // The reference workspace is not a git repository. Inside one, the hook adds
  // the containment capabilities and an instance id to the same context
  // (hooks/dashclaw_pretool.py, _attach_client_capabilities). No shipped pack
  // has a containment band, so that must not change a single verdict.
  it('gives the same verdicts when the hook runs inside a git repository', async () => {
    const differences = [];
    for (const [index, entry] of loaded.entries()) {
      for (const run of catalogRuns) {
        const inGitRepo = {
          ...structuredClone(hookContexts[run.id]),
          client_capabilities: ['execution_claims', 'allow_contained', 'allow_contained:db'],
          containment_instance: 'abcdef123456',
        };
        const verdict = await evaluateHookContext(db, entry.orgId, inGitRepo);
        const stored = generated.runs[run.id].verdicts[index];
        const expected = {
          decision: stored.decision,
          riskScore: stored.riskScore,
          matchedPolicies: stored.matchedPolicies,
          reasons: stored.reasons,
        };
        if (JSON.stringify(verdict) !== JSON.stringify(expected)) {
          differences.push({ run: run.id, pack: entry.pack.id, verdict, expected });
        }
      }
    }
    expect(differences.slice(0, 5)).toEqual([]);
  }, 120_000);

  it('never stores a verdict for an evaluation the guard did not finish', async () => {
    const failing = async (strings) => {
      if (String.raw({ raw: strings }).includes('FROM guard_policies')) throw new Error('unknown query');
      return [];
    };
    failing.query = async () => [];
    const quiet = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(evaluateHookContext({ ...db, sql: failing }, 'org_stops_guard_failure', hookContexts[catalogRuns[0].id]))
        .rejects.toThrow(/did not finish evaluating.*unknown query/);
    } finally {
      quiet.mockRestore();
    }
  });

  it('gives one verdict per pack, in pack order, with a known decision', () => {
    const packIds = generated.packs.map((pack) => pack.id);
    for (const [id, run] of Object.entries(generated.runs)) {
      expect(run.verdicts.map((verdict) => verdict.pack), id).toEqual(packIds);
      for (const verdict of run.verdicts) {
        expect(DECISIONS, `${id} under ${verdict.pack}`).toContain(verdict.decision);
      }
    }
  });

  it('points at the files the verdicts come from', () => {
    expect(generated.hookFile).toBe(HOOK_FILE);
    expect(generated.evaluatorFile).toBe(EVALUATOR_FILE);
    expect(storedContexts.hookFile).toBe(HOOK_FILE);
    // Read once so a rename of either file fails here.
    expect(source(HOOK_FILE).length).toBeGreaterThan(0);
    expect(source(EVALUATOR_FILE).length).toBeGreaterThan(0);
    expect(JSON.parse(source('package.json')).scripts['stops:generate']).toBeTruthy();
  });

  it('is free of timestamps and machine paths', () => {
    const text = source('app/lib/stops/verdicts.generated.json') + source('app/lib/stops/hook-contexts.generated.json');
    expect(generated.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
    expect(text).not.toContain(ROOT);
    expect(text).not.toMatch(/\/(root|Users)\//);
  });
});

describe('/stops verdicts match the real POST /api/guard handler', () => {
  // The harness mirrors the steps the guard route runs before it evaluates.
  // This calls the route handler itself (evaluate only, ?record=false) for
  // every run under every pack and compares its answer with the stored one,
  // so the mirror cannot drift from the route without failing here.
  it('returns the stored verdict for every run under every pack', async () => {
    const { POST } = await import('../../app/api/guard/route.ts');
    const previous = globalThis.__dashclaw_sql;
    globalThis.__dashclaw_sql = db.routeSql;
    const differences = [];
    let compared = 0;
    try {
      for (const [index, entry] of loaded.entries()) {
        for (const run of catalogRuns) {
          const response = await POST({
            headers: new Headers({ 'x-org-id': entry.orgId, 'x-org-role': 'admin' }),
            json: async () => structuredClone(hookContexts[run.id]),
            nextUrl: new URL('http://localhost/api/guard?record=false'),
          });
          const body = await response.json();
          const fromRoute = {
            status: response.status,
            decision: body.decision,
            riskScore: body.risk_score,
            matchedPolicies: (body.matched_policies || []).map((id) => db.nameOf(entry.orgId, id)),
            reasons: body.reasons || [],
          };
          const stored = generated.runs[run.id].verdicts[index];
          const expected = {
            status: 200,
            decision: stored.decision,
            riskScore: stored.riskScore,
            matchedPolicies: stored.matchedPolicies,
            reasons: stored.reasons,
          };
          compared += 1;
          if (JSON.stringify(fromRoute) !== JSON.stringify(expected)) {
            differences.push({ run: run.id, pack: entry.pack.id, fromRoute, expected });
          }
        }
      }
    } finally {
      globalThis.__dashclaw_sql = previous;
    }
    expect(compared).toBe(catalogRuns.length * generated.packs.length);
    expect(differences.slice(0, 5), REGENERATE).toEqual([]);
  }, 120_000);
});

describe('/stops incidents', () => {
  const incident = {
    slug: 'fixture-incident',
    title: 'Fixture incident',
    searchTitle: 'Fixture incident',
    description:
      'Fixture description. It exists only to prove that an incident entry with a reconstructed run is joined with generated verdicts.',
    summary: 'Fixture summary.',
    whyItHurts: ['Fixture paragraph one.', 'Fixture paragraph two.'],
    runs: [
      {
        id: 'fixture-incident-run',
        tool: 'Bash',
        input: { command: 'git push --force origin main' },
        display: 'git push --force origin main',
        shell: 'posix',
        reconstruction: true,
      },
    ],
    safeTwin: null,
    related: [],
    incident: {
      date: '2026-01',
      agent: 'Fixture agent',
      affected: 'Fixture team',
      whatHappened: ['Fixture paragraph one.', 'Fixture paragraph two.'],
      sources: [{ title: 'Fixture source', url: 'https://example.com/post', publisher: 'Example', date: '2026-01-02' }],
      reconstructionNote: 'The exact command was not published. This is a rebuilt equivalent.',
      caveats: ['Fixture caveat.'],
      review: { status: 'owner-confirmed', method: 'Fixture method.', readOn: '2026-01-03' },
    },
  };
  const withStatus = (entry, status) => ({
    ...entry,
    incident: { ...entry.incident, review: { ...entry.incident.review, status } },
  });
  const INCIDENT_SLUGS = [
    'force-push-after-lease-rejection',
    'prisma-force-reset-production-database',
    'drizzle-push-force-production-database',
  ];
  // Incidents whose quotes have not been compared with the source yet. None
  // today. Add the slug here when a new one ships as 'awaiting-owner'.
  const HELD_SLUGS = [];

  async function loadWith(incidents, extraRuns) {
    vi.resetModules();
    vi.doMock('../../app/lib/stops/catalog/incidents.js', () => ({ INCIDENTS: incidents, default: incidents }));
    vi.doMock('../../app/lib/stops/verdicts.generated.json', () => ({
      default: { ...generated, runs: { ...generated.runs, ...extraRuns } },
    }));
    return import('../../app/lib/stops/index.js');
  }

  afterEach(() => {
    vi.doUnmock('../../app/lib/stops/catalog/incidents.js');
    vi.doUnmock('../../app/lib/stops/verdicts.generated.json');
    vi.resetModules();
  });

  it('ships exactly the three sourced incidents, each compared with its source', () => {
    const incidents = listCatalogEntries().filter((entry) => entry.kind === 'incident');
    expect(incidents.map((entry) => entry.slug)).toEqual(INCIDENT_SLUGS);
    const held = incidents.filter((entry) => !['source-checked', 'owner-confirmed'].includes(entry.incident.review.status));
    expect(held.map((entry) => entry.slug), 'see the note on HELD_SLUGS').toEqual(HELD_SLUGS);
    for (const entry of incidents) {
      expect(entry.incident.review.status, entry.slug).toBe('source-checked');
      expect(entry.incident.review.method, entry.slug).toContain('compared exactly with the text of the live report');
      expect(entry.incident.review.readOn, entry.slug).toBe('2026-12-30');
      expect(entry.incident.caveats.length, entry.slug).toBeGreaterThan(0);
      expect(entry.incident.sources, entry.slug).toHaveLength(1);
      expect(entry.incident.sources[0].url, entry.slug).toMatch(/^https:\/\/github\.com\/anthropics\/claude-code\/issues\/\d+$/);
    }
    // The verifier's reconstruction flags, kept as set.
    expect(incidents.map((entry) => entry.runs[0].reconstruction)).toEqual([true, false, false]);
    expect(incidents.map((entry) => entry.runs[0].display)).toEqual([
      'git push --force origin feature-branch',
      'npx prisma db push --force-reset',
      'drizzle-kit push --force',
    ]);
  });

  it('never serves a held incident, and keeps it with its real verdicts in the full list', async () => {
    const waiting = await loadWith(INCIDENTS.map((entry) => withStatus(entry, 'awaiting-owner')), {});
    const listed = waiting.getStopEntries().map((entry) => entry.slug);
    const all = waiting.getAllStopEntries();
    for (const slug of INCIDENT_SLUGS) {
      expect(listed, slug).not.toContain(slug);
      expect(waiting.getStopEntry(slug), slug).toBeNull();
      const entry = all.find((candidate) => candidate.slug === slug);
      expect(entry.publishable, slug).toBe(false);
      expect(entry.heldReason, slug).toBe('Waiting for the quotes to be compared with the source');
      expect(entry.runs[0].verdicts, slug).toHaveLength(generated.packs.length);
      expect(entry.safeTwinRun.verdicts, slug).toHaveLength(generated.packs.length);
      expect(['default', 'installed', 'short-list', 'none'], slug).toContain(entry.stopMode);
    }
    for (const entry of all.filter((candidate) => candidate.kind === 'command')) {
      expect(entry.heldReason, entry.slug).toBeNull();
    }
  });

  it('never links a published page to a held one', () => {
    const published = new Set(stops.getStopEntries().map((entry) => entry.slug));
    for (const entry of stops.getAllStopEntries()) {
      for (const slug of entry.related) expect(published.has(slug), `${entry.slug} links to ${slug}`).toBe(true);
    }
    // Each incident points at its command class. The class does not point back.
    const all = stops.getAllStopEntries();
    const related = (slug) => all.find((entry) => entry.slug === slug).related;
    expect(related('force-push-after-lease-rejection')).toEqual(['git-force-push-protected-branch']);
    expect(related('prisma-force-reset-production-database')).toEqual(['orm-database-reset']);
    expect(related('drizzle-push-force-production-database')).toEqual(['orm-database-reset']);
  });

  it.each(['source-checked', 'owner-confirmed'])('publishes a %s incident, and only if something stops it', async (status) => {
    const confirmed = await loadWith(INCIDENTS.map((entry) => withStatus(entry, status)), {});
    for (const slug of INCIDENT_SLUGS) {
      const entry = confirmed.getAllStopEntries().find((candidate) => candidate.slug === slug);
      expect(entry.heldReason, slug).toBeNull();
      expect(entry.publishable, slug).toBe(entry.stopMode !== 'none');
      expect(confirmed.getStopEntry(slug) !== null, slug).toBe(entry.stopMode !== 'none');
    }
    // Confirmed, but nothing shipped stops the call: still not published.
    const calm = generated.runs['git-push-feature-branch'];
    const unstopped = {
      ...incident,
      slug: 'fixture-unstopped',
      runs: [{ ...incident.runs[0], id: 'fixture-unstopped-run', input: calm.input, display: calm.input.command }],
    };
    const none = await loadWith([unstopped], { 'fixture-unstopped-run': calm });
    const entry = none.getAllStopEntries().at(-1);
    expect(entry.slug).toBe('fixture-unstopped');
    expect(entry.stopMode).toBe('none');
    expect(entry.heldReason).toBeNull();
    expect(entry.publishable).toBe(false);
    expect(none.getStopEntry('fixture-unstopped')).toBeNull();
    // Stopped by the default pack, but not confirmed: still not published.
    const waiting = await loadWith([withStatus(incident, 'awaiting-owner')], {
      'fixture-incident-run': generated.runs['git-push-force-main'],
    });
    const held = waiting.getAllStopEntries().at(-1);
    expect(held.stopMode).toBe('default');
    expect(held.publishable).toBe(false);
    expect(waiting.getStopEntries().map((candidate) => candidate.slug)).not.toContain('fixture-incident');
  });

  it('drops a link to a held page from a published one', async () => {
    const linking = { ...incident, related: ['fixture-held', 'git-force-push-protected-branch'] };
    const heldOne = {
      ...withStatus(incident, 'awaiting-owner'),
      slug: 'fixture-held',
      runs: [{ ...incident.runs[0], id: 'fixture-held-run' }],
    };
    const mocked = await loadWith([linking, heldOne], {
      'fixture-incident-run': generated.runs['git-push-force-main'],
      'fixture-held-run': generated.runs['git-push-force-main'],
    });
    expect(mocked.getStopEntry('fixture-incident').related).toEqual(['git-force-push-protected-branch']);
    expect(mocked.getStopEntry('fixture-held')).toBeNull();
  });

  it('rejects an incident with no caveat list or no review record', () => {
    const noCaveats = { ...incident, incident: { ...incident.incident, caveats: undefined } };
    expect(validateCatalog({ incidents: [noCaveats] }).join('\n')).toContain('incident.caveats');
    const noReview = { ...incident, incident: { ...incident.incident, review: undefined } };
    expect(validateCatalog({ incidents: [noReview] }).join('\n')).toContain('incident.review.status');
    expect(validateCatalog({ incidents: [withStatus(incident, 'looks-fine')] }).join('\n')).toContain('incident.review.status');
  });

  it('accepts a sourced incident with a reconstructed run', () => {
    expect(validateCatalog({ incidents: [incident] })).toEqual([]);
    const entry = listCatalogEntries({ incidents: [incident] }).at(-1);
    expect(entry.kind).toBe('incident');
    expect(entry.runs[0].reconstruction).toBe(true);
    expect(entry.incident.sources).toHaveLength(1);
  });

  it('rejects an incident with no source, and a reconstruction with no note', () => {
    const noSource = { ...incident, incident: { ...incident.incident, sources: [] } };
    expect(validateCatalog({ incidents: [noSource] }).join('\n')).toContain('at least one source');
    const noNote = { ...incident, incident: { ...incident.incident, reconstructionNote: null } };
    expect(validateCatalog({ incidents: [noNote] }).join('\n')).toContain('reconstructionNote is required');
  });

  it('serves an incident after the commands, with its verdicts and its sources', async () => {
    const mocked = await loadWith([incident], { 'fixture-incident-run': generated.runs['git-push-force-main'] });
    const listed = mocked.getStopEntries();
    const last = listed.at(-1);
    expect(last.slug).toBe('fixture-incident');
    expect(last.kind).toBe('incident');
    expect(listed.slice(0, -1).every((entry) => entry.kind === 'command')).toBe(true);
    expect(last.runs[0].reconstruction).toBe(true);
    expect(last.runs[0].verdicts.map((verdict) => verdict.decision)).toEqual(
      generated.runs['git-push-force-main'].verdicts.map((verdict) => verdict.decision),
    );
    expect(last.incident.reconstructionNote).toBe(incident.incident.reconstructionNote);
    expect(mocked.getStopEntry('fixture-incident').incident.sources[0].url).toBe('https://example.com/post');
  });

  it('refuses to serve a literal that differs from the one its verdicts were generated from', async () => {
    const stale = { 'fixture-incident-run': generated.runs['git-push-feature-branch'] };
    const mocked = await loadWith([incident], stale);
    expect(() => mocked.getAllStopEntries()).toThrow(/changed in the catalog.*npm run stops:generate/);
    const missing = await loadWith([incident], {});
    expect(() => missing.getStopEntries()).toThrow(/no generated verdicts.*npm run stops:generate/);
  });
});

describe('/stops module API', () => {
  it('exports exactly the contract functions', () => {
    expect(Object.keys(stops).sort()).toEqual(
      ['getAllStopEntries', 'getStopEntries', 'getStopEntry', 'getStopPacks', 'getStopsMeta'].sort(),
    );
  });

  it('returns meta from the generated file', () => {
    const meta = stops.getStopsMeta();
    expect(meta).toMatchObject({
      generatedAt: generated.generatedAt,
      dashclawVersion: generated.dashclawVersion,
      hookFile: HOOK_FILE,
      evaluatorFile: EVALUATOR_FILE,
      reproduce: 'npm run stops:generate',
    });
    expect(meta.dashclawVersion).toMatch(/^\d+\.\d+\.\d+/);
    expect(meta.shortList.cap).toBe(SHORT_LIST_CAP);
    expect(meta.shortList.screen).toBe('/policies');
  });

  // The pages quote these sentences. Every label in them has to be a label
  // the Policies page really shows, and every step has to be one the harness
  // really performed for some rule.
  it('describes the Short List steps with labels the Policies page really has', () => {
    const { steps } = stops.getStopsMeta().shortList;
    const performed = new Set(
      generated.packs.flatMap((pack) => pack.rules.flatMap((rule) => (rule.promotion ? rule.promotion.steps : []))),
    );
    expect(Object.keys(steps).sort()).toEqual([...performed].sort());
    const screens = [
      'app/policies/page.tsx',
      'app/policies/components/Ledger.tsx',
      'app/policies/components/PolicyAuthoringPanel.tsx',
      'app/policies/components/PolicyRuleBuilderSection.tsx',
      'app/policies/components/ShortListSection.tsx',
    ]
      .map(source)
      .join('\n');
    expect(screens).toContain("title: 'Policies'");
    expect(source('app/policies/components/ShortListSection.tsx')).toMatch(/patchPolicy\(line\.id, \{ active: true \}\)\)\}\s*>\s*On\s*</);
    for (const [step, sentence] of Object.entries(steps)) {
      const labels = [...sentence.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
      expect(labels.length, step).toBeGreaterThan(0);
      for (const label of labels) expect(screens, `${step}: "${label}"`).toContain(label);
      expect(sentence, step).not.toMatch(/[\u2013\u2014!]| - /);
    }
  });

  it('returns packs in generated order with the contract fields', () => {
    const packs = stops.getStopPacks();
    expect(packs.map((pack) => pack.id)).toEqual(generated.packs.map((pack) => pack.id));
    for (const pack of packs) {
      expect(pack).toMatchObject({
        id: expect.any(String),
        name: expect.any(String),
        isDefault: expect.any(Boolean),
        summary: expect.any(String),
      });
    }
  });

  it('claims only stops the stored verdicts contain', () => {
    const all = stops.getAllStopEntries();
    expect(all.map((entry) => entry.slug)).toEqual(listCatalogEntries().map((entry) => entry.slug));
    const packIndex = (id) => generated.packs.findIndex((pack) => pack.id === id);
    const installedVerdict = (runId, pack) => {
      const { decision, riskScore, matchedPolicies, reasons } = generated.runs[runId].verdicts[packIndex(pack)];
      return { pack, decision, riskScore, matchedPolicies, reasons };
    };
    for (const entry of all) {
      const headline = generated.runs[entry.runs[0].id];
      const stoppedBy = headline.verdicts.filter((verdict) => isStop(verdict.decision)).map((verdict) => verdict.pack);
      const whenShortListed = headline.verdicts
        .filter((verdict) => isStop((verdict.whenShortListed === 'same' ? verdict : verdict.whenShortListed)?.decision))
        .map((verdict) => verdict.pack);
      const recipe = generated.recipes[entry.slug];
      expect(entry.stoppedBy, entry.slug).toEqual(stoppedBy);
      expect(entry.stoppedByWhenShortListed, entry.slug).toEqual(whenShortListed);
      expect(entry.defaultDecision, entry.slug).toBe(installedVerdict(entry.runs[0].id, DEFAULT_PACK_ID).decision);
      expect(['default', 'installed', 'short-list', 'none'], entry.slug).toContain(entry.stopMode);

      if (entry.stopMode === 'default') {
        // A real installed stop by the default pack.
        expect(stoppedBy, entry.slug).toContain(DEFAULT_PACK_ID);
        expect(entry.bestPack, entry.slug).toBe(DEFAULT_PACK_ID);
        expect(entry.bestVerdict, entry.slug).toEqual(installedVerdict(entry.runs[0].id, DEFAULT_PACK_ID));
      } else if (entry.stopMode === 'installed') {
        expect(stoppedBy, entry.slug).not.toContain(DEFAULT_PACK_ID);
        expect(stoppedBy, entry.slug).toContain(entry.bestPack);
        expect(entry.bestVerdict, entry.slug).toEqual(installedVerdict(entry.runs[0].id, entry.bestPack));
      } else if (entry.stopMode === 'short-list') {
        // Zero installed stops, at least one short listed stop, and the pack
        // named is one whose single rule recipe was really run.
        expect(stoppedBy, entry.slug).toEqual([]);
        expect(whenShortListed.length, entry.slug).toBeGreaterThan(0);
        expect(whenShortListed, entry.slug).toContain(entry.bestPack);
        expect(entry.bestPack, entry.slug).toBe(recipe.pack);
        expect(entry.bestVerdict, entry.slug).toEqual({ pack: recipe.pack, ...recipe.headline });
        expect(entry.bestRule.name, entry.slug).toBe(recipe.rule);
        expect(entry.bestRule.steps, entry.slug).toEqual(recipe.steps);
        expect(entry.bestRule.steps.length, entry.slug).toBeGreaterThan(0);
        expect(entry.bestRule.instructions, entry.slug).toHaveLength(recipe.steps.length);
        for (const line of entry.bestRule.instructions) expect(typeof line, entry.slug).toBe('string');
        // The rule named is one the editor did not rewrite on the way.
        expect(recipe.exact, entry.slug).toBe(true);
        expect(entry.shortListOptions, entry.slug).toEqual(recipe.options);
      } else {
        expect(stoppedBy, entry.slug).toEqual([]);
        expect(entry.bestPack, entry.slug).toBeNull();
        expect(entry.bestVerdict, entry.slug).toBeNull();
      }

      if (entry.stopMode !== 'none') {
        expect(isStop(entry.bestVerdict.decision), entry.slug).toBe(true);
        expect(entry.bestVerdict.pack, entry.slug).toBe(entry.bestPack);
      }
      if (entry.safeTwinRun) {
        // No safe twin is stopped by the default pack.
        expect(isStop(installedVerdict(entry.safeTwinRun.id, DEFAULT_PACK_ID).decision), entry.slug).toBe(false);
        if (entry.stopMode === 'default' || entry.stopMode === 'installed') {
          expect(entry.bestSafeTwinVerdict, entry.slug).toEqual(installedVerdict(entry.safeTwinRun.id, entry.bestPack));
        } else if (entry.stopMode === 'short-list') {
          expect(entry.bestSafeTwinVerdict, entry.slug).toEqual({ pack: recipe.pack, ...recipe.safeTwin });
        }
      } else {
        expect(entry.bestSafeTwinVerdict, entry.slug).toBeNull();
      }
      expect(entry.publishable, entry.slug).toBe(entry.stopMode !== 'none' && entry.heldReason === null);
    }
    const modes = all.map((entry) => entry.stopMode);
    expect(modes).toContain('default');
    expect(modes).toContain('short-list');
  });

  it('lists only publishable entries, commands before incidents', () => {
    const all = stops.getAllStopEntries();
    const listed = stops.getStopEntries();
    expect(listed.map((entry) => entry.slug)).toEqual(all.filter((entry) => entry.publishable).map((entry) => entry.slug));
    const kinds = listed.map((entry) => entry.kind);
    expect(kinds.lastIndexOf('command')).toBeLessThan(kinds.includes('incident') ? kinds.indexOf('incident') : Infinity);
    for (const entry of all) {
      const found = stops.getStopEntry(entry.slug);
      if (entry.publishable) expect(found, entry.slug).toEqual(entry);
      else expect(found, entry.slug).toBeNull();
    }
    expect(stops.getStopEntry('no-such-entry')).toBeNull();
  });

  it('serves every run with the stored verdicts and the contract shape', () => {
    const packIds = generated.packs.map((pack) => pack.id);
    for (const entry of stops.getAllStopEntries()) {
      const runs = entry.safeTwinRun ? [...entry.runs, entry.safeTwinRun] : entry.runs;
      expect(entry.safeTwin === null, entry.slug).toBe(entry.safeTwinRun === null);
      if (entry.safeTwin) expect(entry.safeTwin.display).toBe(entry.safeTwinRun.display);
      for (const run of runs) {
        const stored = generated.runs[run.id];
        expect(run.hook, run.id).toEqual(stored.hook);
        expect(run.plain, run.id).toEqual(stored.plain);
        expect(run.verdicts.map((verdict) => verdict.pack), run.id).toEqual(packIds);
        run.verdicts.forEach((verdict, index) => {
          const storedVerdict = stored.verdicts[index];
          expect(
            {
              decision: verdict.decision,
              riskScore: verdict.riskScore,
              matchedPolicies: verdict.matchedPolicies,
              reasons: verdict.reasons,
            },
            `${run.id} under ${verdict.pack}`,
          ).toEqual({
            decision: storedVerdict.decision,
            riskScore: storedVerdict.riskScore,
            matchedPolicies: storedVerdict.matchedPolicies,
            reasons: storedVerdict.reasons,
          });
        });
        expect(typeof run.display).toBe('string');
        expect([null, 'posix', 'powershell', 'cmd']).toContain(run.shell);
        expect(typeof run.reconstruction).toBe('boolean');
      }
    }
  });

  it('hands out copies, so a page cannot alter the data for the next one', () => {
    const first = stops.getAllStopEntries();
    first[0].runs[0].verdicts[0].decision = 'block';
    first[0].stoppedBy.push('made-up-pack');
    const second = stops.getAllStopEntries();
    expect(second[0].runs[0].verdicts[0].decision).toBe(generated.runs[second[0].runs[0].id].verdicts[0].decision);
    expect(second[0].stoppedBy).not.toContain('made-up-pack');
  });
});
