// Settle the gathered facts: which names are production, which are proven
// safe, and which could not be decided.

import type { Evidence, ProfileTarget, TargetKind } from '../types';
import { isGenericName, isLocalHost, labelInName, tierOfLabel, type Tier } from './labels';
import { isTenantHost } from './typing';
import { baseName, type Fact, type Scan } from './scan';
import { readJson, dig, asString } from './formats';

// Names the enforcer already treats as not production, whatever the repository.
const ALWAYS_LOCAL = /^(?:kind-.*|k3d-.*|minikube|docker-desktop|docker-for-desktop|rancher-desktop|orbstack|colima|localstack|localhost|local|test|testing|dev|develop|development|ci|sandbox|preview|staging|stage|stg|qa|uat)$/;

// Same order the enforcer walks its kinds in (repo-boundary.ts TARGET_KINDS).
// Kept as a local list so this module loads without the guard code.
const TARGET_KINDS: TargetKind[] = [
  'host', 'db', 'var', 'namespace', 'context', 'app', 'project', 'stage', 'bucket', 'path', 'remote', 'dataset',
];

const BRANCH_WORD = /^(?:main|master|trunk|head|release|releases|www|default)$/;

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
    const sure = facts.some((f) => f.sure && f.tier);
    for (const f of facts) if (f.tier && f.weak && (f.sure || !sure)) said.add(f.tier);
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

// Words too common to tie a domain to a repository by.
const PLAIN_WORD = /^(?:platform|service|services|server|client|website|backend|frontend|mobile|project|application|infra|infrastructure|tools?|scripts?|monorepo|public|private|internal|company|teams?|cloud|digital|software|systems?|labs?|studio|media|online|group|store|market|health|finance|payments?|analytics|pipeline|library|template|example|dashboard|console|portal|docs?)$/;

/** Domain of a host without its public ending: `api.eu.acme.co.uk` gives `acme`. */
function ownLabel(host: string): { label: string; domain: string } {
  const parts = host.toLowerCase().split('.');
  const tail = parts.length > 2 && /^(?:co|com|org|net|gov|ac|gob|gouv)$/.test(parts[parts.length - 2] ?? '') ? 3 : 2;
  return { label: parts[parts.length - tail] ?? '', domain: parts.slice(-tail).join('.') };
}

/** Is a host the scripts merely call one of this project's own? */
function makeOurs(scan: Scan): (host: string) => boolean {
  const names = new Set<string>();
  const addName = (raw: string | null | undefined) => {
    if (!raw) return;
    const whole = raw.toLowerCase().replace(/[^a-z0-9]+/g, '');
    if (whole.length >= 4 && !PLAIN_WORD.test(whole)) names.add(whole);
    for (const part of raw.toLowerCase().split(/[^a-z0-9]+/)) if (part.length >= 5 && !PLAIN_WORD.test(part)) names.add(part);
  };
  addName(scan.digest.repo?.name);
  for (const r of scan.digest.git?.remotes ?? []) for (const part of r.url.replace(/\.git$/, '').split(/[/:]/).slice(-2)) if (!part.includes('.')) addName(part);
  for (const f of scan.files) if (baseName(f.path) === 'package.json') addName(asString(dig(readJson(f.content), 'name'))?.replace(/^@/, ''));
  const domains = new Set<string>();
  for (const f of scan.facts) if (f.kind === 'host' && !f.guest && !f.weak) domains.add(ownLabel(f.value).domain);
  return (host) => {
    const { label, domain } = ownLabel(host);
    const flat = label.replace(/[^a-z0-9]+/g, '');
    if (domains.has(domain) || isTenantHost(host)) return true;
    return [...names].some((n) => flat === n || (flat.length >= 5 && n.length >= 5 && (flat.startsWith(n) || n.startsWith(flat))));
  };
}

export function resolveFacts(scan: Scan): Resolved {
  const entries = new Map<string, Entry>();
  for (const fact of scan.facts) {
    const k = keyOf(fact.kind, fact.value);
    const hit = entries.get(k);
    if (hit) hit.facts.push(fact);
    else entries.set(k, { kind: fact.kind, value: fact.value, facts: [fact], tier: null });
  }

  const ours = makeOurs(scan);
  const sharedQuestions: string[] = [];
  for (const entry of entries.values()) {
    // A release job calls registries, chat hooks and status pages: none of them is where this runs.
    if (entry.kind === 'host' && entry.facts.every((f) => f.guest || f.weak) && !ours(entry.value)) {
      entry.facts = entry.facts.map((f) => ({ ...f, tier: null, weak: true }));
      continue;
    }
    const { tier, shared } = settle(entry.facts);
    entry.tier = tier;
    if (shared && tier === 'prod' && entry.kind !== 'stage' && !(entry.kind === 'host' && isLocalHost(entry.value.toLowerCase()))) {
      sharedQuestions.push(`${entry.value} is used by production and by staging, so it is treated as production.`);
    }
    if (entry.tier == null && !shared && entry.facts.some((f) => !f.weak)) {
      // The source gave no label: does the name carry one?
      const own = entry.kind === 'stage' ? scan.tierOfWord(entry.value, true) : scan.tierInName(entry.value);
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

  // The documentation tells what a name is for without saying what kind of thing it is
  // ("you work in acme-lab-19"), and the configuration only gives the kind.
  const told = new Map<string, Entry>();
  for (const entry of entries.values()) {
    if (entry.tier && entry.kind !== 'stage' && /[-_.\d]/.test(entry.value) && entry.facts.some((f) => f.doc)) told.set(entry.value.toLowerCase(), entry);
  }
  for (const entry of entries.values()) {
    if (entry.tier != null || entry.kind === 'stage' || entry.kind === 'path' || entry.kind === 'var') continue;
    const other = told.get(entry.value.toLowerCase());
    if (!other || other === entry || entry.facts.some((f) => f.tier && f.tier !== other.tier)) continue;
    entry.tier = other.tier;
    entry.inferred = other.facts.find((f) => f.doc)?.evidence.note ?? 'The documentation says so.';
  }

  // One environment, no label: a name this repository ships to, or keeps in its
  // committed configuration, that nothing calls staging, test or local.
  for (const entry of entries.values()) {
    if (entry.tier != null || entry.kind === 'stage' || entry.kind === 'path' || entry.kind === 'var') continue;
    const from = entry.facts.find((f) => f.ships);
    // One project for everything: its name alone says nothing.
    if (scan.both.has(entry.value.toLowerCase())) continue;
    if (!from || settle(entry.facts).shared || entry.facts.some((f) => f.tier && f.tier !== 'prod')) continue;
    entry.tier = 'prod';
    entry.inferred = 'Nothing in the repository marks it as staging, test or local.';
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

  // A tunnel is as much production as the far end is.
  const portTiers = new Map<string, Set<Tier | null>>();
  for (const t of scan.tunnels) {
    const tiers = new Set<Tier>();
    for (const word of t.words) for (const piece of [word, ...word.split(/[/:@=,]+/)]) {
      if (!piece) continue;
      for (const kind of TARGET_KINDS) {
        const e = entries.get(keyOf(kind, piece));
        if (e?.tier) tiers.add(e.tier);
      }
      const own = tierOfLabel(piece) ?? labelInName(piece)?.tier ?? scan.labelFor(piece);
      if (own) tiers.add(own);
    }
    const tier: Tier | null = tiers.has('prod') ? 'prod' : [...tiers][0] ?? null;
    portTiers.set(t.port, (portTiers.get(t.port) ?? new Set<Tier | null>()).add(tier));
  }
  for (const t of scan.tunnels) {
    const tiers = portTiers.get(t.port) ?? new Set<Tier | null>();
    if ([...tiers].some((x) => x === 'staging' || x === 'dev')) continue;
    if (scan.localPorts.has(t.port)) {
      scan.ask(`Port ${t.port} is used both by a local service and by a tunnel (${t.command}). A command on that port cannot be told apart.`);
      continue;
    }
    for (const host of ['127.0.0.1', 'localhost']) {
      const value = `${host}:${t.port}`;
      const k = keyOf('host', value);
      if (entries.has(k)) continue;
      entries.set(k, {
        kind: 'host', value, tier: 'prod',
        facts: [{ kind: 'host', value, tier: 'prod', weak: false, doc: false, sticky: false, family: 'tunnel', evidence: { file: t.file, note: `${t.command} opens a tunnel to ${t.words.find((w) => w && !w.startsWith('-')) ?? 'another machine'} on this port.`, ...(t.line != null ? { line: t.line } : {}) } }],
      });
    }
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
    if (isGenericName(entry.kind, entry.value) && !entry.facts.some((f) => f.named)) continue;
    const lower = entry.value.toLowerCase();
    if (entry.tier === 'prod') {
      // A branch name used for an environment would match every pull request.
      if (entry.kind === 'stage' && BRANCH_WORD.test(lower)) continue;
      if (entry.kind === 'stage' && tierOfLabel(lower, true) !== 'prod' && !/^@?[a-z][a-z0-9_.-]{1,40}$/.test(lower)) continue;
      if (SLOT_KINDS.has(entry.kind) && entry.kind !== 'namespace' && entry.kind !== 'context' && collide.has(lower)) continue;
      if (!specificEnough(entry.kind, entry.value)) continue;
      // A name only the documentation gives must be distinctive to be matched.
      if (entry.facts.every((f) => f.weak && !f.sure) && !/[-_.\d]/.test(entry.value)) continue;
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
