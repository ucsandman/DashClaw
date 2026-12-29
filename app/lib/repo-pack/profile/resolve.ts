// Settle the gathered facts: which names are production, which are proven
// safe, and which could not be decided.

import type { Evidence, ProfileTarget, TargetKind } from '../types';
import { isGenericName, isLocalHost, labelInName, tierOfLabel, type Tier } from './labels';
import type { Fact, Scan } from './scan';

// Names the enforcer already treats as not production, whatever the repository.
const ALWAYS_LOCAL = /^(?:kind-.*|k3d-.*|minikube|docker-desktop|docker-for-desktop|rancher-desktop|orbstack|colima|localstack|localhost|local|test|testing|dev|develop|development|ci|sandbox|preview|staging|stage|stg|qa|uat)$/;

// Same order the enforcer walks its kinds in (repo-boundary.ts TARGET_KINDS).
// Kept as a local list so this module loads without the guard code.
const TARGET_KINDS: TargetKind[] = [
  'host', 'db', 'var', 'namespace', 'context', 'app', 'project', 'stage', 'bucket', 'path', 'remote', 'dataset',
];

const MAX_PRODUCTION = 40;
const MAX_SAFE = 40;
const MAX_EVIDENCE = 3;

interface Entry {
  kind: TargetKind;
  value: string;
  facts: Fact[];
  tier: Tier | null;
  /** How the tier was reached, for the evidence line when it was inferred. */
  inferred?: string;
}

export interface Resolved {
  production: ProfileTarget[];
  safe: ProfileTarget[];
  /** Tier of a name, whatever its kind; null when unknown. */
  tierOf(value: string, kind?: TargetKind): Tier | null;
  /** Unlabelled names that stayed unlabelled, by family. */
  unsettled: Map<string, Entry[]>;
}

const keyOf = (kind: TargetKind, value: string) => `${kind}\u0000${value.toLowerCase()}`;

function settle(facts: Fact[]): { tier: Tier | null; shared: boolean } {
  const strong = new Set<Tier>();
  for (const f of facts) if (f.tier && !f.weak) strong.add(f.tier);
  if (facts.some((f) => f.sticky && f.tier === 'prod')) return { tier: 'prod', shared: false };
  if (strong.size === 0) {
    // Configuration names it without a label, and the documentation says which
    // environment it belongs to: the two together settle it.
    const said = new Set<Tier>();
    for (const f of facts) if (f.tier && f.weak) said.add(f.tier);
    const one = said.size === 1 ? [...said][0] ?? null : null;
    if (one && facts.some((f) => !f.weak || f.doc)) return { tier: one, shared: false };
    return { tier: null, shared: false };
  }
  if (strong.size === 1) return { tier: [...strong][0] ?? null, shared: false };
  // The same name on both sides of the line. Shared with a developer's
  // machine: it marks nothing. Shared between staging and production only: it
  // holds production.
  if (strong.has('prod') && !strong.has('dev')) return { tier: 'prod', shared: true };
  if (strong.has('prod')) return { tier: null, shared: true };
  return { tier: 'staging', shared: false };
}

function evidenceOf(entry: Entry): Evidence[] {
  const out: Evidence[] = [];
  const ranked = [...entry.facts].sort((a, b) => Number(a.weak) - Number(b.weak)
    || Number(b.tier === entry.tier) - Number(a.tier === entry.tier));
  for (const f of ranked) {
    if (out.some((e) => e.file === f.evidence.file && e.note === f.evidence.note)) continue;
    out.push(f.evidence);
    if (out.length >= MAX_EVIDENCE) break;
  }
  if (entry.inferred && out[0]) {
    out[0] = { ...out[0], note: `${out[0].note} ${entry.inferred}`.trim() };
  }
  return out;
}

/** Names that are also folders or the checkout itself turn up in ordinary paths. */
function collisions(scan: Scan): Set<string> {
  const out = new Set<string>();
  const digest = scan.digest;
  if (digest.repo?.name) out.add(digest.repo.name.toLowerCase());
  for (const p of [...(digest.tree?.tracked_top ?? []), ...(digest.tree?.tracked_dirs ?? [])]) {
    for (const part of String(p).toLowerCase().split('/')) if (part) out.add(part);
  }
  return out;
}

/** Names that place a whole command: what is used beside them lives where they live. */
const COMPANY = new Set<TargetKind>(['project', 'context', 'namespace', 'app', 'host']);
const SLOT_KINDS = new Set<TargetKind>(['app', 'project', 'namespace', 'context', 'db', 'bucket', 'dataset']);

/** Is a database name safe to match on its own? Short plain words are also user names and folder names. */
function specificEnough(kind: TargetKind, value: string): boolean {
  if (kind !== 'db' && kind !== 'dataset') return true;
  return (value.length >= 5 && /[-_.\d]/.test(value)) || value.length >= 9;
}

export function resolveFacts(scan: Scan): Resolved {
  const entries = new Map<string, Entry>();
  for (const fact of scan.facts) {
    const k = keyOf(fact.kind, fact.value);
    const hit = entries.get(k);
    if (hit) hit.facts.push(fact);
    else entries.set(k, { kind: fact.kind, value: fact.value, facts: [fact], tier: null });
  }

  const sharedQuestions: string[] = [];
  for (const entry of entries.values()) {
    const { tier, shared } = settle(entry.facts);
    entry.tier = tier;
    if (shared && tier === 'prod' && entry.kind !== 'stage') {
      sharedQuestions.push(`${entry.value} is used by production and by staging, so it is treated as production.`);
    }
    if (entry.tier == null && !shared && entry.facts.some((f) => !f.weak)) {
      // The source gave no label: does the name carry one?
      const own = entry.kind === 'stage' ? tierOfLabel(entry.value, true) : labelInName(entry.value)?.tier ?? null;
      if (own) {
        entry.tier = own;
        if (entry.kind !== 'stage') entry.inferred = `The name itself says ${own === 'prod' ? 'production' : own === 'staging' ? 'staging' : 'development'}.`;
      }
    }
  }

  // Siblings: an unlabelled name beside labelled variants of itself is the
  // production one (`acme-web` beside `acme-web-stg`).
  const families = new Map<string, Entry[]>();
  for (const entry of entries.values()) {
    for (const family of new Set(entry.facts.filter((f) => !f.weak).map((f) => f.family))) {
      const list = families.get(family) ?? [];
      list.push(entry);
      families.set(family, list);
    }
  }
  const variants = new Map<string, { value: string; tier: Tier; label: string }>();
  for (const entry of entries.values()) {
    if (!entry.tier || entry.tier === 'prod') continue;
    const label = labelInName(entry.value);
    // A `_test` twin says nothing: development databases have one too.
    if (!label || label.tier === 'prod' || /^(?:tests?|testing|ci|e2e)$/.test(label.label)) continue;
    const k = keyOf(entry.kind, label.base);
    if (!variants.has(k)) variants.set(k, { value: entry.value, tier: entry.tier, label: label.label });
  }
  for (const entry of entries.values()) {
    if (entry.tier != null || entry.kind === 'stage' || entry.kind === 'path' || entry.kind === 'var') continue;
    if (settle(entry.facts).shared) continue;
    if (entry.facts.every((f) => f.weak) && !entry.facts.some((f) => f.tier === 'prod')) continue;
    const variant = variants.get(keyOf(entry.kind, entry.value));
    if (!variant) continue;
    entry.tier = 'prod';
    entry.inferred = `${variant.value} is the ${variant.tier === 'staging' ? 'staging' : 'development'} copy, so the plain name is production.`;
  }

  // Company: an unlabelled name used in the same command as a production name
  // (`gcloud composer environments run acme-airflow --project acme-warehouse`).
  for (let round = 0; round < 2; round += 1) {
    for (const group of scan.groups) {
      const mine = group.map((g) => entries.get(keyOf(g.kind, g.value))).filter((e): e is Entry => e != null);
      const prod = mine.find((e) => e.tier === 'prod' && COMPANY.has(e.kind));
      if (!prod || mine.some((e) => e.tier && e.tier !== 'prod')) continue;
      for (const entry of mine) {
        if (entry.tier != null || entry === prod || !SLOT_KINDS.has(entry.kind) || settle(entry.facts).shared) continue;
        entry.tier = 'prod';
        entry.inferred = `It is used together with production ${prod.value}.`;
      }
    }
  }

  for (const pair of scan.pairs) {
    const from = entries.get(keyOf(pair.from.kind, pair.from.value));
    if (!from?.tier || entries.has(keyOf(pair.to.kind, pair.to.value))) continue;
    entries.set(keyOf(pair.to.kind, pair.to.value), {
      kind: pair.to.kind, value: pair.to.value, tier: from.tier,
      facts: [{ kind: pair.to.kind, value: pair.to.value, tier: from.tier, weak: false, doc: false, sticky: false, family: 'pair', evidence: pair.evidence }],
    });
  }

  const unsettled = new Map<string, Entry[]>();
  for (const [family, members] of families) {
    const open = members.filter((e) => e.tier == null);
    if (open.length > 0) unsettled.set(family, open);
  }

  const collide = collisions(scan);
  const production: Entry[] = [];
  const safe: Entry[] = [];
  for (const entry of entries.values()) {
    if (!entry.tier) continue;
    if (!entry.facts.some((f) => (!f.weak && (f.tier === entry.tier || f.tier == null || entry.inferred)) || f.doc || entry.inferred)) continue;
    if (isGenericName(entry.kind, entry.value)) continue;
    const lower = entry.value.toLowerCase();
    if (entry.tier === 'prod') {
      if (entry.kind === 'stage' && tierOfLabel(lower, true) !== 'prod' && !/^[a-z][a-z0-9-]{1,30}$/.test(lower)) continue;
      if (SLOT_KINDS.has(entry.kind) && entry.kind !== 'namespace' && entry.kind !== 'context' && collide.has(lower)) continue;
      if (!specificEnough(entry.kind, entry.value)) continue;
      // A name only the documentation gives must be distinctive to be matched.
      if (entry.facts.every((f) => f.weak) && !/[-_.\d]/.test(entry.value)) continue;
      production.push(entry);
    } else {
      if (entry.kind === 'host' && isLocalHost(lower)) continue;
      if (entry.kind !== 'path' && entry.kind !== 'host' && ALWAYS_LOCAL.test(lower)) continue;
      if (entry.kind === 'var' || entry.kind === 'remote') continue;
      safe.push(entry);
    }
  }

  // A weak mention alone never decides; say so once per name.
  for (const entry of entries.values()) {
    if (entry.tier != null || entry.kind === 'stage') continue;
    const weakProd = entry.facts.filter((f) => f.weak && f.tier === 'prod');
    if (weakProd.length > 0 && entry.facts.every((f) => f.weak) && !isGenericName(entry.kind, entry.value)) {
      const src = weakProd[0]?.evidence.file ?? 'a file';
      scan.ask(`${src} mentions ${entry.value} as production, and no configuration file confirms it.`);
    }
  }
  for (const q of sharedQuestions.slice(0, 4)) scan.ask(q);

  const order = (kind: TargetKind) => TARGET_KINDS.indexOf(kind);
  const strength = (e: Entry) => e.facts.filter((f) => !f.weak).length;
  const finish = (list: Entry[], max: number): ProfileTarget[] => {
    const kept = [...list]
      .sort((a, b) => strength(b) - strength(a) || order(a.kind) - order(b.kind) || a.value.localeCompare(b.value))
      .slice(0, max);
    return kept
      .sort((a, b) => order(a.kind) - order(b.kind) || a.value.localeCompare(b.value))
      .map((e) => ({ kind: e.kind, value: e.value, evidence: evidenceOf(e) }));
  };

  const tiers = new Map<string, Tier>();
  for (const entry of entries.values()) if (entry.tier) tiers.set(keyOf(entry.kind, entry.value), entry.tier);

  return {
    production: finish(production, MAX_PRODUCTION),
    safe: finish(safe, MAX_SAFE),
    tierOf(value: string, kind?: TargetKind): Tier | null {
      if (kind) return tiers.get(keyOf(kind, value)) ?? null;
      for (const k of TARGET_KINDS) {
        const t = tiers.get(keyOf(k, value));
        if (t) return t;
      }
      return null;
    },
    unsettled,
  };
}
