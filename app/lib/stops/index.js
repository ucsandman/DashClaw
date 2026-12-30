// Data for the public /stops pages.
//
// Two sources, joined here and nowhere else:
//   - catalog/commands.js and catalog/incidents.js: hand authored editorial
//     copy and the literal tool calls.
//   - verdicts.generated.json: what the real hook and the real guard did with
//     each literal, written only by `npm run stops:generate`.
//
// A page never states a verdict of its own. If a catalog literal no longer
// matches the literal the generated data was produced from, this module
// throws instead of serving a verdict for a different command.
//
// What a verdict means: the pack or mode was installed alone, on an empty
// workspace, through the product's own install path, and the guard was asked
// about the call. The product installs every pack except the default one in
// Watch (its rules record and warn, none can interrupt), so `stoppedBy` is the
// answer for a real install and, today, only ever names the default pack.
//
// The default pack is narrow on purpose, so most entries are stopped in a
// second way: one rule of one pack, put on the Short List with the controls on
// the Policies page. That state is really built and really evaluated by the
// generator, one rule at a time, and stored as the entry's recipe. An entry
// says how it is stopped in `stopMode`, and a page must say it first:
//
//   'default'    the default pack stops the headline call as installed
//   'installed'  the default does not, another pack or mode does as installed
//   'short-list' nothing does as installed. `bestPack` stops it once the rule
//                in `bestRule` is on the Short List (`bestRule.steps`)
//   'none'       nothing shipped stops it for a reason that has to do with
//                the command. Never publishable.
//
// `bestVerdict` is the verdict to show for `bestPack`, and
// `bestSafeTwinVerdict` is what the same pack in the same state answers for
// the safe twin. When that is also a stop, the page has to say so.

import generated from './verdicts.generated.json';
import { listCatalogEntries, isHeldForReview } from './catalog/entries.js';
import { expandVerdicts, stopCandidates, compareCandidates, stopModeBeforeRecipe, isStop } from './choose.js';

const REGENERATE = 'Run `npm run stops:generate` and commit hook-contexts.generated.json.';
const HELD_REASON = 'Waiting for the owner to compare the quotes with the source';

// What a person does on the Policies page for each recorded step. The harness
// performs the same writes through the product's own form code and the real
// PATCH /api/policies handler. The quoted labels are pinned to the component
// source by the tests.
const SHORT_LIST_STEPS = {
  'switch-on': 'On the Policies page, find the rule in the section "The Short List" and press "On".',
  'edit-set-hold-tick-save':
    'On the Policies page, press "Edit" on the rule. Set its action to "Require Approval", tick "Interrupts unattended runs (Short List)", and press "Save changes".',
  'edit-tick-save':
    'On the Policies page, press "Edit" on the rule. Tick "Interrupts unattended runs (Short List)" and press "Save changes".',
  'hold-instead':
    'The rule now shows in the section "The Short List". Press "Hold instead" next to it, then press "Make it a hold?".',
};

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function joinRun(run) {
  const stored = generated.runs[run.id];
  if (!stored) {
    throw new Error(`[stops] no generated verdicts for run "${run.id}". ${REGENERATE}`);
  }
  if (stored.tool !== run.tool || canonical(stored.input) !== canonical(run.input)) {
    throw new Error(`[stops] run "${run.id}" changed in the catalog after its verdicts were generated. ${REGENERATE}`);
  }
  if (stored.verdicts.length !== generated.packs.length) {
    throw new Error(`[stops] run "${run.id}" does not have one verdict per pack. ${REGENERATE}`);
  }
  stored.verdicts.forEach((verdict, index) => {
    if (verdict.pack !== generated.packs[index].id) {
      throw new Error(`[stops] run "${run.id}" has verdicts out of pack order. ${REGENERATE}`);
    }
  });
  return {
    id: run.id,
    tool: run.tool,
    input: run.input,
    display: run.display,
    shell: run.shell,
    reconstruction: run.reconstruction,
    hook: stored.hook,
    plain: stored.plain,
    verdicts: expandVerdicts(stored.verdicts),
  };
}

/** The contract's Verdict, without the Short List variant riding along. */
function plainVerdict(pack, verdict) {
  if (!verdict) return null;
  return {
    pack,
    decision: verdict.decision,
    riskScore: verdict.riskScore,
    matchedPolicies: verdict.matchedPolicies,
    reasons: verdict.reasons,
  };
}

/** The pack to name when something stops the headline call as installed. */
function bestInstalled(headline, safeTwinRun, mode) {
  const packs = generated.packs;
  const candidates = stopCandidates(packs, headline.verdicts, 'installed')
    // 'default' always names the default pack, whatever else also stops it.
    .filter((candidate) => mode !== 'default' || packs[candidate.packIndex].isDefault)
    .map((candidate) => ({
      ...candidate,
      twinStopped: Boolean(safeTwinRun && isStop(safeTwinRun.verdicts[candidate.packIndex].decision)),
    }))
    .sort(compareCandidates);
  const best = candidates[0];
  return {
    bestPack: best.pack,
    bestRule: best.rule ? { name: best.rule.name, steps: [], instructions: [] } : null,
    bestVerdict: plainVerdict(best.pack, headline.verdicts[best.packIndex]),
    bestSafeTwinVerdict: safeTwinRun ? plainVerdict(best.pack, safeTwinRun.verdicts[best.packIndex]) : null,
  };
}

/** The pack to name when only a rule on the Short List stops the headline call. */
function bestShortListed(slug) {
  const recipe = generated.recipes?.[slug];
  if (!recipe || !isStop(recipe.headline.decision)) return null;
  const pack = generated.packs.find((candidate) => candidate.id === recipe.pack);
  const rule = pack?.rules.find((candidate) => candidate.name === recipe.rule);
  if (!rule || canonical(rule.promotion?.steps) !== canonical(recipe.steps)) {
    throw new Error(`[stops] the stored recipe for "${slug}" names a rule the pack data does not have. ${REGENERATE}`);
  }
  return {
    bestPack: recipe.pack,
    bestRule: {
      name: recipe.rule,
      steps: recipe.steps,
      instructions: recipe.steps.map((step) => SHORT_LIST_STEPS[step]),
    },
    bestVerdict: plainVerdict(recipe.pack, recipe.headline),
    bestSafeTwinVerdict: plainVerdict(recipe.pack, recipe.safeTwin),
    ruleKind: rule.promotion.kind,
  };
}

function buildEntry(entry) {
  const runs = entry.runs.map(joinRun);
  const headline = runs[0];
  const safeTwinRun = entry.safeTwinRun ? joinRun(entry.safeTwinRun) : null;
  const defaultIndex = generated.packs.findIndex((pack) => pack.isDefault);
  const stoppedBy = headline.verdicts.filter((v) => isStop(v.decision)).map((v) => v.pack);

  let stopMode = stopModeBeforeRecipe(generated.packs, headline.verdicts);
  let best = { bestPack: null, bestRule: null, bestVerdict: null, bestSafeTwinVerdict: null };
  if (stopMode === 'default' || stopMode === 'installed') {
    best = bestInstalled(headline, safeTwinRun, stopMode);
  } else if (stopMode === 'short-list') {
    // 'short-list' needs a recipe that was really run: one named rule, put on
    // the Short List alone, stopping this call. Without one, nothing is claimed.
    // A recipe whose best rule is of kind 'other' (a test status gate, a role
    // envelope) stops the call for a reason that has nothing to do with the
    // command, so a page built on it would mislead. That is 'none' too.
    const recipe = bestShortListed(entry.slug);
    if (recipe && recipe.ruleKind !== 'other') {
      const { ruleKind: _ruleKind, ...named } = recipe;
      best = named;
    } else {
      stopMode = 'none';
    }
  }

  const held = isHeldForReview(entry);
  // A safe twin the default pack stops is not a safe twin. No such entry ships.
  const twinStoppedByDefault = Boolean(safeTwinRun && isStop(safeTwinRun.verdicts[defaultIndex].decision));

  return {
    slug: entry.slug,
    kind: entry.kind,
    title: entry.title,
    searchTitle: entry.searchTitle,
    description: entry.description,
    summary: entry.summary,
    whyItHurts: entry.whyItHurts,
    safeTwin: entry.safeTwin,
    safeTwinRun,
    runs,
    defaultDecision: headline.verdicts[defaultIndex].decision,
    // Packs and modes that stop the headline call as the product installs them.
    stoppedBy,
    // Packs that stop it once every rule of the pack is on the Short List.
    // Wider than the recipe: `bestPack` is the one whose single named rule
    // was run on its own.
    stoppedByWhenShortListed: headline.verdicts
      .filter((v) => v.whenShortListed && isStop(v.whenShortListed.decision))
      .map((v) => v.pack),
    stopMode,
    ...best,
    // Every single rule recipe that stops the headline call, best first:
    // { pack, rule, steps, exact, decision, safeTwinDecision }.
    shortListOptions: generated.recipes?.[entry.slug]?.options || [],
    heldReason: held ? HELD_REASON : null,
    publishable: stopMode !== 'none' && !held && !twinStoppedByDefault,
    related: entry.related,
    incident: entry.incident,
  };
}

let cache = null;

function load() {
  if (cache) return cache;
  if (!generated.packs.some((pack) => pack.isDefault)) {
    throw new Error(`[stops] the generated data has no default pack. ${REGENERATE}`);
  }
  const built = listCatalogEntries().map(buildEntry);
  // A published page never links to a page that is not published.
  const published = new Set(built.filter((entry) => entry.publishable).map((entry) => entry.slug));
  const entries = built.map((entry) => ({ ...entry, related: entry.related.filter((slug) => published.has(slug)) }));
  const packs = generated.packs.map((pack) => ({
    id: pack.id,
    name: pack.name,
    isDefault: pack.isDefault,
    summary: pack.summary,
    // Additive: 'pack' or 'mode', what the product's installer left behind
    // ({ lines, active, dormant, interrupting }), and each rule with what it
    // took to put it on the Short List.
    kind: pack.kind,
    install: pack.install,
    rules: pack.rules,
  }));
  cache = { entries, packs };
  return cache;
}

/** Every shipped pack and policy mode that was evaluated, default pack first. */
export function getStopPacks() {
  return clone(load().packs);
}

/** Publishable entries only, commands first then incidents, in catalog order. */
export function getStopEntries() {
  return clone(load().entries.filter((entry) => entry.publishable));
}

/** Every entry, including held incidents and the ones nothing shipped stops. */
export function getAllStopEntries() {
  return clone(load().entries);
}

/** One publishable entry by slug, or null. */
export function getStopEntry(slug) {
  const entry = load().entries.find((candidate) => candidate.slug === slug && candidate.publishable);
  return entry ? clone(entry) : null;
}

export function getStopsMeta() {
  return {
    generatedAt: generated.generatedAt,
    dashclawVersion: generated.dashclawVersion,
    hookFile: generated.hookFile,
    evaluatorFile: generated.evaluatorFile,
    reproduce: generated.reproduce,
    // Additive: the Short List in product terms. Only rules on it can
    // interrupt an unattended run, and it holds at most `cap` rules.
    shortList: {
      cap: generated.shortListCap,
      screen: '/policies',
      steps: { ...SHORT_LIST_STEPS },
    },
  };
}
