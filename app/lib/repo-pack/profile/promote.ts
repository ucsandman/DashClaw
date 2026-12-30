// Two environments a pipeline ships to, with names nobody explains: `crane` on
// every push to main, `pier` when somebody moves `stable`. How a repository
// promotes a change says which of them is the real one, and the names are
// learned from that for every other reader.

import type { CiUnit } from './ci';
import { isRecord, leaves, readJson, readToml } from './formats';
import { tierOfLabel, tierOfName, type Tier } from './labels';
import type { Scan } from './scan';
import { typedNames } from './typing';

const RELEASE_BRANCH = /^(?:stable|production|prod|live|release|releases|ship|shipped|public)$|^(?:release|releases|stable|production)[/-]/;
const EARLY_BRANCH = /^(?:develop|development|dev|next|edge|nightly|staging|integration|trunk|main|master)$/;
// `eu.acme.com` beside `acme.com` is another region, `api.acme.com` another service.
const NOT_A_SIDE = /^(?:[a-z]{2}|[a-z]{2,4}-?[a-z]*-?\d+|www|api|app|apps|admin|docs|status|cdn|static|assets|img|images|media|auth|id|login|mail|shop|store|blog|portal|dashboard|asia|europe|america|global|github-pages|npm|pypi)$/;

interface Place { name: string; units: CiUnit[]; tags: boolean; release: boolean; early: boolean; manual: boolean; hosts: Set<string> }

function hostsOf(unit: CiUnit): string[] {
  return [...Object.values(unit.env), ...Object.values(unit.with), ...unit.run]
    .flatMap((t) => [...t.slice(0, 4000).matchAll(/https?:\/\/([a-z0-9.-]{4,100})/gi)].map((m) => (m[1] ?? '').toLowerCase()));
}

/** `roll-pier` and `roll-crane` run the same thing: the word they differ in names the place. */
function placesOf(units: CiUnit[]): Place[] {
  const out = new Map<string, Place>();
  const add = (name: string, u: CiUnit) => {
    const key = name.toLowerCase();
    const p = out.get(key) ?? { name: key, units: [], tags: false, release: false, early: false, manual: false, hosts: new Set<string>() };
    p.units.push(u);
    p.tags ||= u.tags.length > 0 || u.onRelease;
    p.release ||= u.branches.some((b) => RELEASE_BRANCH.test(b));
    p.early ||= u.branches.some((b) => EARLY_BRANCH.test(b) && !RELEASE_BRANCH.test(b));
    p.manual ||= u.manual && u.branches.length === 0;
    for (const h of hostsOf(u)) p.hosts.add(h);
    out.set(key, p);
  };
  const declared = units.filter((u) => u.environment && /^[A-Za-z][\w-]{1,30}$/.test(u.environment));
  if (new Set(declared.map((u) => u.environment?.toLowerCase())).size > 1) {
    for (const u of declared) add(u.environment ?? '', u);
    return [...out.values()];
  }
  for (let i = 0; i < units.length && i < 60; i += 1) for (let j = i + 1; j < units.length && j < 60; j += 1) {
    const [a, b] = [units[i], units[j]];
    if (!a || !b || a.job === b.job || a.uses !== b.uses) continue;
    const [x, y] = [a.job.toLowerCase().split(/[^a-z0-9]+/), b.job.toLowerCase().split(/[^a-z0-9]+/)];
    if (x.length !== y.length || x.length < 2) continue;
    const at = x.flatMap((w, k) => (w === y[k] ? [] : [k]));
    const [p, q] = [x[at[0] ?? -1], y[at[0] ?? -1]];
    // The same program with other names behind it.
    const head = (u: CiUnit) => (u.uses ?? u.run.join('\n').trim().split(/\s+/).slice(0, 2).join(' '));
    if (at.length === 1 && p && q && head(a) === head(b)) { add(p, a); add(q, b); }
  }
  return [...out.values()];
}

// Words that tell the parts of a product apart, not its copies.
const A_PART = /^(?:web|worker|workers|server|client|frontend|backend|jobs?|queue|mailer?|email|search|gateway|proxy|billing|payments?|orders?|reports?|metrics|analytics|help|support|status|forum|community|news|events?|files?|uploads?|downloads?|assets?|data|db|sql|cache|legacy|v\d+|all|help|usage|list|build|test|push|pull|up|down|start|stop|clean|yes|no|true|false|mobile|desktop|ios|android|\w+(?:er|or|bot))$/;

/** `proofs.gazette.example` beside `gazette.example`: the word in front, when the longer one is a side copy of the shorter. */
function sideWord(long: string, short: string): string | null {
  return long.length > short.length + 1 && long.endsWith(`.${short}`) && short.includes('.') ? long.slice(0, -short.length - 1) : null;
}

const learnable = (w: string) => /^[a-z][a-z0-9]{2,20}$/.test(w) && !NOT_A_SIDE.test(w) && !A_PART.test(w) && !tierOfLabel(w, true);

/** What a script sets when `proofs` is asked for: all of it belongs to the copy. */
function noteArm(scan: Scan, path: string, text: string, word: string, host: string, short: string): void {
  const lines = text.split('\n');
  const starts = new RegExp(`(?:=[ \\t]*["']?${word}["']?[ \\t]*\\]|^[ \\t]*\\(?["']?${word}["']?\\)|===?[ \\t]*["']${word}["'])`);
  const from = lines.findIndex((l) => starts.test(l.slice(0, 300)));
  const note = `Used when \`${word}\` is asked for, instead of ${short}.`;
  const seen = new Set<string>();
  for (let i = Math.max(0, from); from >= 0 && i < Math.min(lines.length, from + 15); i += 1) {
    const line = (lines[i] ?? '').slice(0, 300);
    if (i > from && /^[ \t]*(?:(?:fi|else|elif|esac)\b|\})/.test(line)) break;
    for (const m of line.matchAll(/\b([A-Za-z_]\w{0,60})[ \t]?=[ \t]?["']?([\w.:/-]{4,120})/g)) {
      const value = (m[2] ?? '').replace(/^\w+:\/\//, '').replace(/\/$/, '');
      if (value === word || !/[-_.\d]/.test(value) || value.includes('/') || value.includes(':')) continue;
      const kinds = typedNames(m[1] ?? '', value);
      for (const t of kinds.length > 0 ? kinds : [{ kind: 'app' as const, value }]) {
        seen.add(t.value);
        scan.note(t.kind, t.value, 'staging', path, note, { line: i + 1, family: `arm-${t.kind}` });
      }
    }
    if (/;;[ \t]*$/.test(line)) break;
  }
  if (!seen.has(host)) scan.note('host', host, 'staging', path, note, { line: scan.lineOf(scan.file(path), host), family: 'arm-host' });
  scan.note('stage', word, 'staging', path, note, { ...(from >= 0 ? { line: from + 1 } : {}), family: 'stage' });
}

/**
 * A script or a configuration that serves `gazette.example`, and
 * `proofs.gazette.example` when `proofs` is asked for: the product lives at the
 * shorter address, and `proofs` is the copy.
 */
export function learnFromVariants(scan: Scan): void {
  const learn = (w: string) => { if (!scan.labels.has(w)) scan.labels.set(w, 'staging'); };
  for (const file of scan.files) {
    const path = file.path;
    if (/(?:^|\/)wrangler\.(?:toml|jsonc?)$/.test(path)) {
      const doc = /\.toml$/.test(path) ? readToml(file.content) : readJson(file.content);
      if (!isRecord(doc) || !isRecord(doc.env)) continue;
      const envs = Object.keys(doc.env);
      if (envs.length > 3 || envs.some((e) => (tierOfLabel(e, true) ?? scan.labelFor(e)) === 'prod')) continue;
      const names = (tree: unknown) => new Set(leaves(tree).filter((l) => l.path[0] !== 'env' && /^(?:name|pattern|route|routes|database_name|bucket_name|queue|\d+)$/.test(l.key)).map((l) => l.value.replace(/^https?:\/\//, '').split('/')[0]?.toLowerCase() ?? ''));
      const top = names(doc);
      for (const e of envs) {
        if (!learnable(e.toLowerCase())) continue;
        const own = names(doc.env[e]);
        // Every name of it is a name of the top level with the word added.
        if ([...own].some((n) => [...top].some((t) => sideWord(n, t) === e || n === `${t}-${e}` || n === `${t}_${e}`))) learn(e.toLowerCase());
      }
      continue;
    }
    if (/\.(?:md|rst|txt|json|ya?ml|toml|lock|css|html|svg)$/i.test(path) || file.content.length > 60_000) continue;
    const hosts = [...new Set([...file.content.matchAll(/(?<![\w.-])((?:[a-z0-9-]{1,40}\.){1,5}[a-z]{2,15})(?![\w.-])/g)].map((m) => m[1] ?? ''))].slice(0, 60);
    // `[ "$1" = proofs ]`, `proofs)`, `=== 'proofs'`: the words it is asked with.
    const asked = new Set([...file.content.matchAll(/(?:={1,3}[ \t]*["']?|^[ \t]*\(?)([a-z][a-z0-9]{2,20})(?:["']?[ \t]*\]|["']|\))/gm)].map((m) => m[1] ?? ''));
    for (const long of hosts) for (const short of hosts) {
      const word = sideWord(long, short);
      if (!word || !asked.has(word) || !(learnable(word) || scan.labelFor(word) === 'staging')) continue;
      learn(word);
      noteArm(scan, file.path, file.content, word, long, short);
    }
  }
}

/** Learn which of a pipeline's unnamed environments is the real one. */
export function learnFromPromotion(scan: Scan, units: CiUnit[]): void {
  const byFile = new Map<string, CiUnit[]>();
  // One workflow per environment is as common as one job per environment.
  for (const u of units) if (!u.pullRequestOnly) {
    const folder = u.file.includes('/workflows/') ? u.file.replace(/[^/]*$/, '') : u.file;
    byFile.set(folder, [...(byFile.get(folder) ?? []), u]);
  }
  for (const group of byFile.values()) {
    const places = placesOf(group).filter((p) => !NOT_A_SIDE.test(p.name));
    if (places.length < 2 || places.length > 8) continue;
    const side = (p: Place): Tier | null => tierOfLabel(p.name, true) ?? tierOfName(p.name) ?? scan.labelFor(p.name);
    // Somebody already said which one is the real one.
    if (places.some((p) => side(p) === 'prod')) continue;
    const open = places.filter((p) => side(p) == null && /^[a-z][a-z0-9-]{1,24}$/.test(p.name));
    const learn = (p: Place, tier: Tier) => { if (!scan.labels.has(p.name)) scan.labels.set(p.name, tier); };
    // `crane.freight.example` beside `freight.example`: the product lives at the shorter one.
    for (const p of open) {
      const parent = open.find((o) => o !== p && [...p.hosts].some((h) => h.startsWith(`${p.name}.`) && o.hosts.has(h.slice(p.name.length + 1))));
      if (parent) { learn(parent, 'prod'); learn(p, 'staging'); }
    }
    const last = open.filter((p) => (p.release || p.tags) && !p.early);
    const first = open.filter((p) => p.early && !p.release && !p.tags);
    if (last.length > 0 && first.length > 0 && last.length + first.length === open.length) {
      for (const p of last) learn(p, 'prod');
      for (const p of first) learn(p, 'staging');
      continue;
    }
    // Every push goes to one, and a person starts the other.
    const byHand = open.filter((p) => p.manual && !p.early && !p.release && !p.tags);
    if (byHand.length === 1 && first.length === open.length - 1 && first.length > 0 && byHand[0]) {
      learn(byHand[0], 'prod');
      for (const p of first) learn(p, 'staging');
    }
  }
}
