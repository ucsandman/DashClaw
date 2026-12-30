// The words a repository uses for its own environments, learned from its
// documentation before anything else is read. `harbor`, `eu1`, `anvil` and
// `tidewell` mean nothing by themselves; a table with a "customers" column, a
// bullet that says "patients are on it day and night" or a sentence that says
// "break it as you like" gives each its side of the line. What is learned here
// labels files, folders, script arguments and names everywhere else.

import type { DigestEnvFile, DigestFile, TargetKind } from '../types';
import { isLocalHost, isServiceHost, tierOfLabel, tierOfName, type Tier } from './labels';
import { isOrdinaryWord, leaning, sayTier } from './prose';
import { baseName, normPath, type Scan } from './scan';
import { namesInUrl, ownHost } from './typing';

export interface Said {
  /** As written. */
  name: string;
  tier: Tier;
  file: string;
  line: number;
  note: string;
  /** What the words around it call it: a database, a bucket, a project. */
  kind: TargetKind | null;
  /** The repository's other files use this word too. */
  known: boolean;
  /** Something shows it names a place: its shape, the noun beside it, the list it stands in. Without that it may be a function or a setting. */
  place: boolean;
  /** Named in one list with a place on the other side of the line. */
  contrast?: boolean;
}

interface Vote { name: string; tier: Tier; weight: number; file: string; line: number; note: string; kind: TargetKind | null; /** Stands in a table or list of places, or behind a flag that takes one. */ place?: boolean }

const IDENT = /^@?[A-Za-z0-9][\w.@-]{0,120}$/;
const FILE_NAME = /\.(?:md|ya?ml|jsonc?|toml|tf|sh|bash|py|tsx?|jsx?|mjs|cjs|rb|go|rs|sql|lock|txt|csv|tfvars|tfstate|hcl|cfg|ini|html|css|log|xml|php|exs?|ps1|kts?|gradle|java|cs|dump|zip|gz|tar|pkl|apk|ipa|mk)$|(?:^|\.)(?:env|md|ya?ml|jsonc?|toml|conf|cfg|ini|tfvars|properties|xml|py|rb|php|sh)[\w-]*\.(?:example|local|sample|dist)$/i;

/** What a noun next to a name says it is. */
function kindOfNoun(text: string): TargetKind | null {
  const t = text.toLowerCase();
  if (/\b(?:kube(?:ctl)?\s+)?contexts?\b/.test(t)) return 'context';
  if (/\bnamespaces?\b/.test(t)) return 'namespace';
  if (/\bbuckets?\b|\bobject stores?\b|\bstorage\b/.test(t)) return 'bucket';
  if (/\bdatasets?\b/.test(t)) return 'dataset';
  if (/\b(?:projects?|accounts?|subscriptions?|resource groups?|profiles?|organi[sz]ations?|tenants?)\b/.test(t)) return 'project';
  if (/\b(?:databases?|db|tables?|sql|postgres|mysql|instances?)\b/.test(t)) return 'db';
  if (/\b(?:apps?|services?|workers?|functions?|queues?|sites?|dynos?|stacks?|topics?|pipelines?)\b/.test(t)) return 'app';
  if (/\bclusters?\b/.test(t)) return 'context';
  return null;
}

/** What a value's own shape says it is. */
function kindOfShape(value: string): TargetKind | null {
  if (/^\d{12}$/.test(value)) return 'project';
  if (/^(?:gke_|arn:aws:eks)/.test(value)) return 'context';
  // A Supabase project reference.
  if (/^[a-z]{20}$/.test(value)) return 'project';
  if (/^(?:[a-z0-9_-]+\.)+[a-z][a-z0-9-]+$/i.test(value)) return isAddress(value) ? 'host' : /^[\w-]+\.\w+(?:\.\w+)?$/.test(value) ? 'dataset' : null;
  return null;
}

// Endings of internet and in-house addresses; `warehouse.forecast.daily` is a table.
const ENDING = /\.(?:com|net|org|io|dev|app|co|ai|cloud|tech|xyz|info|biz|me|tv|fm|gg|sh|so|to|games?|health|care|shop|store|online|site|page|pages|bank|finance|energy|studio|media|news|live|world|global|group|systems|network|services|software|tools|school|edu|gov|mil|int|museum|coop|aero|example|internal|intern|intra|intranet|corp|lan|home|private|consul|svc|arpa|[a-z]{2})$/i;
function isAddress(value: string): boolean {
  return ENDING.test(value) && ownHost(value);
}

/** `the bucket \`acme-media\``, `\`acme-media\` bucket`: only the word right beside the name says what it is. */
function nounBeside(text: string, at: number, end: number): TargetKind | null {
  const left = (text.slice(Math.max(0, at - 40), at).split(/[,.;()]/).pop() ?? '').replace(/["'*\s]*(?:\b(?:called|named|is|are|was)|[:=])?["'*\s]*$/i, '');
  return kindOfNoun(/(?:\b[\w-]+\s+)?\b[\w-]+$/.exec(/\b(?:in|your|with|for|from|to|of|on|at|by|and|or|the|its|a|an)$/i.test(left) ? '' : left)?.[0]?.replace(/^(?:in|with|for|from|to|of|on|at|by|and|or)\s.*$/i, (m) => m.split(/\s+/).pop() ?? '') ?? '')
    ?? kindOfNoun(/^["'*]*\s+((?!(?:and|or|is|in|on|to|for|with|from|has|holds|runs)\b)\w+)/.exec(text.slice(end))?.[1] ?? '');
}

interface Mention { name: string; at: number; end: number; kind: TargetKind | null; code: boolean; /** Given behind a flag that takes a place. */ flag?: boolean }

/** The names a piece of prose carries, with where each stands. */
function mentionsIn(text: string): Mention[] {
  const out: Mention[] = [];
  const add = (raw: string, at: number, end: number, code: boolean, kind: TargetKind | null = null, flag = false) => {
    const name = raw.replace(/[.,:;)]+$/, '');
    if (!IDENT.test(name) || FILE_NAME.test(name) || /^\d{1,5}$/.test(name) || /^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/.test(name)) return;
    out.push({ name, at, end, code, kind: kindOfShape(name) ?? kind, ...(flag ? { flag } : {}) });
  };
  for (const m of text.matchAll(/`([^`]+)`/g)) {
    const at = m.index ?? 0;
    const end = at + m[0].length;
    const raw = (m[1] ?? '').trim();
    if (raw.includes('://')) {
      for (const n of namesInUrl(raw)) out.push({ name: n.value, at, end, code: true, kind: n.kind });
      continue;
    }
    // `stage=live`, `--env lab`, `deploy@db1.acme.example`: the value is the name.
    const value = /^(?:-{1,2}[\w-]+[ =]|[A-Za-z_]\w*=)(\S+)$/.exec(raw)?.[1] ?? /^[\w.-]+@([\w.-]+)$/.exec(raw)?.[1] ?? raw;
    if (/\s/.test(raw) && raw.length < 200) {
      // `drush @museum.floor`, `helmfile -e ward apply`: the command is described, and with it the place it names.
      for (const w of raw.matchAll(/(?:^|\s)(@[\w][\w.-]{1,60})(?=\s|$)|(?:^|\s)(?:-e|-l|-a|-t|-d|-s|-n|-g|-c|-H|-P|--(?:env|environment|stage|target|profile|app|project|limit|region|workspace|context|cluster|instance|destination|namespace|hosts?|config|service|database|org|space|alias|channel|site))[ =]([\w][\w.-]{1,60})(?=\s|$)/g)) add(w[1] ?? w[2] ?? '', at, end, true, null, true);
    }
    if (/[\s/]/.test(value)) continue;
    add(value.replace(/:\d+$/, ''), at, end, true, nounBeside(text, at, end));
  }
  const bare = text.replace(/`[^`]+`/g, (m) => ' '.repeat(m.length));
  for (const m of bare.matchAll(/[a-z][a-z0-9+.-]*:\/\/[^\s)|>\]]+/gi)) {
    for (const n of namesInUrl(m[0].replace(/[.,:;]+$/, ''))) out.push({ name: n.value, at: m.index ?? 0, end: (m.index ?? 0) + m[0].length, code: true, kind: n.kind });
  }
  for (const m of bare.matchAll(/(?<![\w@/.:-])(?:[\w.-]+@)?((?:[a-z0-9-]+\.)+[a-z][a-z0-9-]+)(?![\w/@-])/gi)) {
    const host = (m[1] ?? '').toLowerCase();
    if (!FILE_NAME.test(host) && isAddress(host) && host.split('.').every((p) => p.length > 1)) out.push({ name: host, at: m.index ?? 0, end: (m.index ?? 0) + m[0].length, code: true, kind: 'host' });
  }
  return out.sort((a, b) => a.at - b.at);
}

const DEFINES = /^[`*\s]*(?:\([^)]*\)\s*)?(?:is|are|was|holds?|has|have|hosts?|serves?|runs?|belongs?|lives?|keeps?|contains?|means|stands|points?|gets?|goes|carries|feeds|handles)\b/i;

interface Part { text: string; mentions: Mention[]; subject: Mention | null }

/** Split a sentence so that each part speaks of one subject. */
function partsOf(sentence: string, mentions: Mention[]): Part[] {
  const subjects = mentions.filter((m) => DEFINES.test(sentence.slice(m.end)));
  if (subjects.length < 2) return [{ text: sentence, mentions, subject: subjects[0] ?? null }];
  const out: Array<{ text: string; mentions: Mention[]; subject: Mention | null }> = [];
  subjects.forEach((s, i) => {
    const from = i === 0 ? 0 : s.at;
    const to = subjects[i + 1]?.at ?? sentence.length;
    out.push({ text: sentence.slice(from, to), mentions: mentions.filter((m) => m.at >= from && m.at < to), subject: s });
  });
  return out;
}

/**
 * "`main`, which the sorting lines call at https://…, and `bench` for trying
 * things out": one sentence, two sides. Cut before each name that follows a
 * comma, `and`, `but` or `while`, and keep the cut when the pieces disagree.
 */
function clausesOf(sentence: string, part: Part): Part[] {
  if (part.mentions.length < 2) return [part];
  const from = sentence.indexOf(part.text);
  const cuts: number[] = [];
  part.mentions.slice(1).forEach((m, i) => {
    const prev = part.mentions[i]?.end ?? 0;
    const between = sentence.slice(prev, m.at);
    // Right before the name, or where a new statement starts: `…; you work in \`lab\``.
    if (/(?:[,;]\s*(?:and|but|while|whereas|then)?|\b(?:and|but|while|whereas))\s*(?:the\s+|on\s+|in\s+|to\s+|a\s+|an\s+)?["'(*]*$/i.test(between)) cuts.push(m.at);
    else {
      const at = [...between.matchAll(/;|\s[—–-]\s|,\s+(?:and|but|while|whereas)\s|\s(?:while|whereas|but)\s/gi)].pop();
      if (at?.index != null) cuts.push(prev + at.index);
    }
  });
  if (from < 0 || cuts.length === 0) return [part];
  const edges = [from, ...cuts, from + part.text.length];
  const pieces = edges.slice(0, -1).map((start, i) => {
    const end = edges[i + 1] ?? start;
    const mentions = part.mentions.filter((m) => m.at >= start && m.at < end);
    return { text: sentence.slice(start, end), mentions, subject: mentions.find((m) => m === part.subject) ?? null };
  });
  const sides = new Set(pieces.map((p) => leaning(p.text)).filter((t) => t).map((t) => t === 'prod'));
  // `a and b are for testing`: one statement about both.
  return sides.size > 1 || (sides.size === 1 && pieces.length > 1 && pieces.some((p) => leaning(p.text) === null && p.text.replace(/`[^`]*`|https?:\S+/g, '').split(/\s+/).filter((w) => /[a-z]{3}/i.test(w)).length >= 4)) ? pieces : [part];
}

// Something there is usually one real one and some other ones of.
const PLACES_NOUN = /\b(?:environments?|workspaces?|regions?|accounts?|projects?|servers?|machines?|box(?:es)?|clusters?|stages?|installations?|instances?|copy|copies|contexts?|profiles?|groups?|sites?|websites?|databases?|stacks?|slots?|tenants?|namespaces?|aliases|apps|hosts?|portals?|warehouses?|catalogs?)\b/i;

interface Described { name: string; tier: Tier | null; line: number; kind: TargetKind | null; text: string }

/**
 * Two or more of a kind, each with its description, and all but one are said
 * to be for trying things: the one left over is the real one, whatever words
 * its own description uses.
 */
function leftOver(group: Described[], about: string, file: string, known: (w: string) => boolean, vote: (v: Vote) => void): void {
  const names = new Map<string, Described>();
  for (const d of group) {
    const key = d.name.toLowerCase();
    const have = names.get(key);
    if (!have || (!have.tier && d.tier)) names.set(key, d);
  }
  const all = [...names.values()];
  if (all.length < 2 || all.length > 8) return;
  // `orchard` is the real one and `orchard-greenhouse` is described as something else.
  const [one1, two] = all;
  if (all.length === 2 && one1 && two) for (const [real, other] of [[one1, two], [two, one1]] as const) {
    if (real.tier === 'prod' && !other.tier && !tierOfName(other.name) && /^[-_.]/.test(other.name.slice(real.name.length)) && other.name.toLowerCase().startsWith(real.name.toLowerCase())) {
      vote({ name: other.name, tier: 'staging', weight: 2, file, line: other.line, note: `Named after ${real.name}, which is the real one, and described as: ${quote(other.text)}`, kind: other.kind, place: true });
      return;
    }
  }
  const open = all.filter((d) => !d.tier && !tierOfName(d.name) && !tierOfLabel(d.name.toLowerCase(), true));
  const one = open[0];
  if (!one || open.length !== 1 || all.some((d) => d !== one && (d.tier ?? tierOfName(d.name) ?? 'prod') === 'prod')) return;
  if (!known(one.name) && !/[-_.\d@]/.test(one.name)) return;
  if (new Set(all.map((d) => d.kind).filter(Boolean)).size > 1 || !SPEAKS_OF_PLACES.test(about)) return;
  for (const d of all) if (d.tier && !d.name.includes('_')) vote({ name: d.name, tier: d.tier, weight: 0, file, line: d.line, note: '', kind: null, place: true });
  vote({ name: one.name, tier: 'prod', weight: 2, file, line: one.line, note: `Described as: ${quote(one.text)} It is the only one of ${all.map((d) => d.name).slice(0, 4).join(', ')} not said to be for trying things.`, kind: one.kind, place: true });
}

const quote = (text: string) => {
  const t = text.replace(/[`*]/g, '').replace(/\s+/g, ' ').trim();
  return t.length > 90 ? `${t.slice(0, 89)}…` : t;
};

export interface Paragraph { text: string; line: number; bullet: boolean; heading: string; /** The code block right above it. */ code?: string[] }

/** Paragraphs and bullets, with hard-wrapped lines joined. */
/** A paragraph as it is read on the page: pictures and tags gone, and of a link only the words, unless they say which place it is. */
function shown(text: string): string {
  if (!/[<\]]/.test(text)) return text;
  return text.slice(0, 6000)
    .replace(/!\[[^\]\n]{0,300}\]\([^)\n]{0,500}\)/g, ' ')
    .replace(/\[([^\]\n]{1,200})\]\((https?:[^)\s]{1,500})\)/g, (_w, words: string, url: string) => (/^(?:https?:\/\/|[\w-]+\.[\w.-]+$)/.test(words.trim()) || !(tierOfLabel(words.toLowerCase().trim()) ?? leaning(words)) ? words : `${words} ${url}`))
    .replace(/<\/?[a-z][^<>]{0,600}>/gi, ' ');
}

export function paragraphs(lines: string[]): Paragraph[] {
  const out: Paragraph[] = [];
  let current: Paragraph | null = null;
  let heading = '';
  let fence = false;
  let code: string[] = [];
  const start = (text: string, line: number, bullet: boolean): Paragraph => {
    const p = { text, line, bullet, heading, ...(code.length > 0 ? { code } : {}) };
    code = [];
    return p;
  };
  const flush = () => { if (current && current.text.trim()) out.push(current); current = null; };
  lines.forEach((raw, i) => {
    if (/^\s*(?:```|~~~)/.test(raw)) { fence = !fence; flush(); if (fence) code = []; return; }
    if (fence) { if (raw.trim() && code.length < 12) code.push(raw.trim()); return; }
    const title = /^\s*#{1,6}\s+(.*?)\s*#*$/.exec(raw);
    if (title) { flush(); heading = title[1] ?? ''; code = []; return; }
    if (/^(?: {4,}|\t)\S/.test(raw) && !current) { if (code.length < 12) code.push(raw.trim()); return; }
    if (!raw.trim() || /^\s*\|/.test(raw)) { flush(); return; }
    const bullet = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/.exec(raw);
    if (bullet) { flush(); current = start(bullet[1] ?? '', i + 1, true); return; }
    if (!current) current = start(raw.trim(), i + 1, false);
    else if (current.text.length < 3000) current.text += ` ${raw.trim()}`;
  });
  flush();
  return out.slice(0, 600).map((p) => ({ ...p, text: shown(p.text) }));
}

// The talk is of somewhere things run or are sent to.
const SPEAKS_OF_PLACES = new RegExp(`${PLACES_NOUN.source}|\\b(?:deploy(?:s|ed|ment|ments|ing)?|ships? (?:to|with)|goes? to|rolls? out|released? to|runs? (?:on|at|in)|lives? (?:on|at|in)|hosted (?:on|at)|points? (?:to|at)|overlays?|stages?|targets?)\\b`, 'i');

/** `ams1, sgp1: always people on them`, `**ward** - patients …`: what a bullet is about. */
const CODE_FOLDER = /^(?:bin|scripts?|tools?|src|libs?|apps?|packages|tests?|spec|docs?|\.github|node_modules|vendor|cmd|internal|pkg|public|assets|hooks|migrations|components|examples?)\//i;

function leadOf(text: string): { names: string[]; rest: string } | null {
  const m = /^((?:[*_`]*[\w.@-]+[*_`]*)(?:\s*(?:,|and|\/|&)\s*[*_`]*[\w.@-]+[*_`]*){0,4})\s*(?:\([^)]*\)\s*)?(?::|\s[-–—]\s|=)\s+(.*)$/.exec(text);
  // `accounts/birch` nobody depends on: a folder or a name in code, and what it is for right behind it.
  const span = m ? null : /^[*_]{0,2}`(@?[\w.@/-]{2,80}?)\/?`[*_]{0,2}\s*(?:\([^)]*\)\s*)?(?::|[-–—]|,|->|=>|→)?\s+(.*)$/.exec(text);
  if (span) {
    // `ios/ the native project` is a part of the code, `accounts/birch nobody depends on` one of several places.
    const path = span[1] ?? '';
    if (path.includes('/') ? CODE_FOLDER.test(path) || /\.(?:sh|py|rb|js|ts|mjs|ps1|go|md)$/i.test(path) : (/`[^`]*\/`/.exec(text)?.index ?? -1) === 0) return null;
    const name = path.split('/').pop()?.replace(/\.(?:tfvars|ya?ml|json|toml|env|tf|hcl|ini)$/i, '') ?? '';
    // Only the first sentence is sure to be about it, and `x` is … is read as a sentence anyway.
    const rest = (span[2] ?? '').split(/(?<=[.!?])\s+(?=[A-Z])/)[0] ?? '';
    return IDENT.test(name) && !FILE_NAME.test(name) && rest.trim() && (path.includes('/') || !DEFINES.test(rest)) ? { names: [name], rest } : null;
  }
  if (!m) {
    // `The big one (profile `fest`): the festival`: the name stands in the bracket.
    const inside = /^[^(:`]{1,60}\((?:[^)`]{0,30})`([\w.@-]{2,80})`[^)`]{0,30}\)\s*(?::|[-–—])\s+(.*)$/.exec(text);
    return inside && IDENT.test(inside[1] ?? '') ? { names: [inside[1] ?? ''], rest: inside[2] ?? '' } : null;
  }
  const names = (m[1] ?? '').split(/\s*(?:,|\band\b|\/|&)\s*/).map((n) => n.replace(/[*_`]/g, '')).filter((n) => IDENT.test(n));
  return names.length > 0 ? { names, rest: m[2] ?? '' } : null;
}

// `The second one is where …`, `That one has …`, `the latter`: a sentence about something named before it.
const REFERS = /^\W*(?:(?:and |but )?the\s+(first|second|third|last|latter|former|other)(?:\s+(?:one|command|line|address|server|machine|site|app|box|host|environment|cluster|project|account|database))?\b|(that one|this one|it's|it|that|this|there)\b(?=\s+(?:one\s+)?(?:is|was|has|holds|runs|serves|gets|belongs|goes|points|uses|lives|keeps|you|we|nobody|everybody|people)\b))/i;

function referredTo(word: string, before: Mention[], code: boolean): Mention | null {
  const w = word.toLowerCase();
  const at = w === 'first' || w === 'former' ? 0 : w === 'second' ? 1 : w === 'third' ? 2 : before.length - 1;
  if (w === 'other' && before.length !== 2) return null;
  // `It` after a list of commands is about the last sentence, not about one of them.
  if (code && !/^(?:first|second|third|last|latter|former|other)$/.test(w)) return null;
  if (w === 'latter' && before.length < 2) return null;
  return before[at] ?? null;
}

/** What tells the commands of one block apart: the hosts in `fab -H a deploy` and `fab -H b deploy`. */
function codeNames(code: string[], known: (w: string) => boolean): Mention[] {
  const lines = code.map((l) => l.split(/\s+#\s/)[0]?.replace(/^\$\s+/, '').trim().split(/\s+/) ?? []).filter((w) => w.length > 0 && !/^#/.test(w[0] ?? ''));
  if (lines.length < 2 || lines.length > 4) return [];
  const out: Mention[] = [];
  for (const words of lines) {
    const others = lines.filter((l) => l !== words);
    const own = words.slice(1).map((w) => w.replace(/^--?[\w-]+=/, '')).filter((w) => IDENT.test(w) && !FILE_NAME.test(w) && !others.some((o) => o.some((x) => x.replace(/^--?[\w-]+=/, '') === w)) && (/[-_.@\d]/.test(w) || known(w)));
    const name = own[0];
    // One of them names nothing: which is `the second one` cannot be told from a list of names.
    if (own.length !== 1 || !name) return [];
    out.push({ name, at: 0, end: 0, kind: kindOfShape(name), code: true });
  }
  return out;
}

function readParagraph(scan: Scan, file: string, p: Paragraph, known: (w: string) => boolean, vote: (v: Vote) => void, about = ''): Described[] {
  const described: Described[] = [];
  const head = tierOfLabel(p.heading.toLowerCase().trim()) ?? null;
  const lead = leadOf(p.text);
  let leadTier: Tier | null = null;
  if (lead) {
    const tier = leaning(lead.rest) ?? sayTier(/^\(([^)]{1,40})\)/.exec(p.text.slice((p.text.indexOf(lead.names[0] ?? '') + (lead.names[0] ?? '').length)).trim())?.[1] ?? '', () => null);
    leadTier = tier;
    for (const name of lead.names) described.push({ name, tier, line: p.line, kind: kindOfShape(name), text: lead.rest });
    // `604411229900 (profile \`fest\`): the festival`: another name for the same place.
    const aside = /^[^(:]{0,120}\(([^)]{1,120})\)/.exec(p.text)?.[1];
    if (tier && aside) for (const m of mentionsIn(aside)) vote({ name: m.name, tier, weight: 3, file, line: p.line, note: `Described as: ${quote(lead.rest)}`, kind: m.kind });
    const kind = kindOfNoun(p.heading);
    for (const name of lead.names) {
      if (tier && (new RegExp(`\`(?:[\\w.@-]+/)*${name.replace(/[.]/g, '\\.')}`).test(p.text) || known(name) || /^\d{12}$/.test(name))) vote({ name, tier, weight: 3, file, line: p.line, note: `Described as: ${quote(lead.rest)}`, kind: kindOfShape(name) ?? (kind === 'context' && !/context/i.test(p.heading) ? null : kind), place: SPEAKS_OF_PLACES.test(`${p.heading} ${about}`) });
    }
  }
  // What came before in this paragraph, for `the second one` and `that one`.
  const before: Mention[] = p.code ? codeNames(p.code, known) : [];
  let last = '';
  for (const sentence of p.text.split(/(?<=[.!?;])\s+(?=[A-Z`"'*(]|\w+ is\b)/)) {
    const mentions = mentionsIn(sentence);
    const back = REFERS.exec(sentence);
    const meant = back ? referredTo(back[1] ?? back[2] ?? '', before, p.code != null) : null;
    if (meant && mentions.every((m) => m.at > (back?.[0].length ?? 0) && !DEFINES.test(sentence.slice(m.end)))) {
      const tier = leaning(sentence);
      if (tier) vote({ name: meant.name, tier, weight: 2, file, line: p.line, note: `The documentation says of it: ${quote(sentence)}`, kind: meant.kind, place: meant.flag || p.code != null || SPEAKS_OF_PLACES.test(`${p.heading} ${p.text.replace(/`[^`]*`/g, ' ')}`) });
      if (!lead) described.push({ name: meant.name, tier, line: p.line, kind: meant.kind, text: sentence });
      continue;
    }
    for (const m of mentions) if (!before.some((b) => b.name === m.name)) before.push(m);
    const previous = last;
    last = sentence;
    if (mentions.length === 0) continue;
    const pieces = partsOf(sentence, mentions).flatMap((p) => clausesOf(sentence, p));
    // `sandbox` is a test portal, `tidewell` the one Sales works in: two of a kind, one of them real.
    const contrast = new Set(pieces.map((x) => leaning(x.text)).filter(Boolean).map((t) => t === 'prod')).size > 1;
    for (const part of pieces) {
      const tier = leaning(part.text);
      const about = part.subject ?? (part.mentions.length === 1 ? part.mentions[0] : null);
      if (about && !lead) described.push({ name: about.name, tier, line: p.line, kind: about.kind, text: part.text });
      for (const m of part.mentions) {
        // `db.acme.example` (live): the bracket right behind it is about it alone.
        const bracket = /^\s*\(([^)]{1,60})\)/.exec(sentence.slice(m.end))?.[1];
        const own = bracket ? sayTier(bracket, (w) => scan.labelFor(w)) : null;
        const t = own ?? tier ?? (p.bullet ? leadTier : null) ?? (head === 'prod' ? head : null);
        if (!t) continue;
        vote({ name: m.name, tier: t, weight: own ? 3 : tier ? (m === part.subject ? 3 : part.mentions.length > 3 ? 1 : 2) : 1, file, line: p.line, note: `The documentation says: ${quote(part.text)}`, kind: m.kind, place: m.flag || (!m.name.includes('_') && !/\b(?:merges?|pull requests?|branch(?:es)?|rebase|push(?:es|ed)?)\b/i.test(part.text) && (contrast || SPEAKS_OF_PLACES.test(`${p.heading} ${previous} ${part.text}`.replace(/`[^`]*`/g, ' ')))) });
      }
    }
  }
  return described;
}

const split = (l: string) => l.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim());
// Tables about commands, variables and files are not about environments.
const OTHER_TABLE = /^(?:commands?|scripts?|tasks?|recipes?|options?|flags?|args?|arguments?|variables?|env(?:ironment)? var(?:iable)?s?|vars?|settings?|keys?|files?|paths?|folders?|director(?:y|ies)|packages?|modules?|endpoints?|routes?|methods?|status|codes?|errors?|roles?|people|persons?|fields?|columns?|parameters?|versions?|features?|tests?|make targets?|labels?)\b/i;
const SERVER_TABLE = /^(?:box(?:es)?|machines?|servers?|hosts?|nodes?|vms?|droplets?)$/i;

function namesOfCell(cell: string, header: string, known: (w: string) => boolean, first: boolean): Array<{ name: string; kind: TargetKind | null }> {
  const kind = kindOfNoun(header);
  const out = mentionsIn(cell).map((m) => ({ name: m.name, kind: m.kind ?? kind }));
  // Plain text that is a name: an account number, a word the repository's files use.
  const bare = cell.replace(/`[^`]*`/g, ' ').replace(/[*_]{2}/g, '').trim();
  if (out.length === 0) for (const word of bare.split(/\s*,\s*/)) if (IDENT.test(word) && !FILE_NAME.test(word) && (/^\d{12}$/.test(word) || (/[A-Za-z]/.test(word) && /[-_.\d]/.test(word)) || (first && known(word)))) out.push({ name: word, kind: kindOfShape(word) ?? kind });
  return out;
}

function readTable(scan: Scan, file: string, headers: string[], rows: string[][], at: number, known: (w: string) => boolean, vote: (v: Vote) => void): void {
  const label = (w: string) => scan.labelFor(w);
  const row = (r: number) => at + 2 + r + 1;
  // One column per environment.
  const heads = headers.map((h, c) => (c === 0 ? null : sayTier(h, label)));
  if (heads.some((t) => t === 'prod') && heads.some((t) => t && t !== 'prod')) {
    rows.forEach((cells, r) => {
      const place = normPath((/`([^`]+)`/.exec(cells[0] ?? '')?.[1] ?? cells[0] ?? '').trim());
      cells.forEach((cell, c) => {
        const tier = heads[c];
        if (!tier) return;
        for (const n of namesOfCell(cell, cells[0] ?? '', known, false)) vote({ name: n.name, tier, weight: 3, file, line: row(r), note: `The table lists it under ${quote(headers[c] ?? '')}.`, kind: n.kind, place: true });
        // `no --env`, `--env lab`: what that folder's tool means with and without the flag.
        const setting = scan.settings.get(place) ?? new Map<string, Tier>();
        const flag = /--?[\w-]+[ =]([\w-]+)/.exec(cell.replace(/`/g, ''))?.[1];
        if (/\b(?:no|without|omit)\s+`?--?[\w-]+/i.test(cell) || /^(?:the )?default\b|\btop level\b/i.test(cell)) setting.set('', tier);
        else if (flag) setting.set(flag.toLowerCase(), tier);
        if (setting.size > 0) scan.settings.set(place, setting);
      });
    });
    return;
  }
  if (OTHER_TABLE.test((headers[0] ?? '').replace(/[`*]/g, ''))) return;
  const servers = SERVER_TABLE.test((headers[0] ?? '').replace(/[`*]/g, '').trim());
  const tiers: Array<Tier | null> = rows.map((cells) => {
    for (const c of cells) {
      const plain = c.replace(/[`*]/g, '').trim();
      if (plain.length > 40 || /\s\S+\s\S+\s/.test(plain)) continue;
      const word = plain.toLowerCase();
      const t = tierOfLabel(word) ?? label(word);
      if (t) return t;
    }
    // A list of what one machine does (`workers, Redis and the preview copy`) says nothing about the machine.
    const text = cells.join(' . ');
    if (servers) return /,|\band\b/.test(text) ? null : leaning(text);
    return leaning(cells[0] ?? '') ?? leaning(text) ?? tierOfLabel((cells[0] ?? '').replace(/[`*]/g, '').toLowerCase().trim(), true);
  });
  const open = tiers.flatMap((t, r) => (t ? [] : [r]));
  let why = '';
  if (!servers && open.length === 1 && tiers.length > 1 && !tiers.includes('prod') && open[0] != null) {
    tiers[open[0]] = 'prod';
    why = ' It is the only row that is not a test, staging or local one.';
  }
  if (servers) {
    rows.forEach((cells, r) => {
      for (const n of namesOfCell(cells[0] ?? '', headers[0] ?? '', known, true)) scan.machines.push({ name: n.name, tier: tiers[r] ?? null, file, line: row(r) });
      cells.slice(1).forEach((cell) => { for (const m of mentionsIn(cell)) if (m.kind === 'host') scan.machines.push({ name: m.name, tier: tiers[r] ?? null, file, line: row(r) }); });
    });
  }
  if (!tiers.includes('prod') || !tiers.some((t) => t && t !== 'prod')) return;
  const seen = new Map<string, Set<string>>();
  const found: Array<{ r: number; name: string; kind: TargetKind | null }> = [];
  rows.forEach((cells, r) => {
    if (!tiers[r]) return;
    cells.forEach((cell, c) => {
      if (/prefix|deployed|command|script|follows|region/i.test(headers[c] ?? '')) return;
      for (const n of namesOfCell(cell, headers[c] ?? '', known, c === 0)) {
        // A branch belongs to a release process, not to a command line.
        if (/\bbranch/i.test(headers[c] ?? '')) continue;
        const key = n.name.toLowerCase();
        seen.set(key, (seen.get(key) ?? new Set<string>()).add(tiers[r] === 'prod' ? 'prod' : 'not'));
        found.push({ r, ...n });
      }
      // `127.0.0.1:6543` or a bare number under "port": where a tunnel comes out.
      const port = /\bport\b/i.test(headers[c] ?? '') ? /^`?(?:[\w.]+:)?(\d{4,5})`?$/.exec(cell.trim())?.[1] : null;
      if (port) scan.ports.push({ port, tier: tiers[r] ?? null, file, line: row(r), note: quote(cells.filter((_, i) => i !== c).join(', ')) });
    });
  });
  for (const f of found) {
    if (seen.get(f.name.toLowerCase())?.size !== 1) { scan.both.add(f.name.toLowerCase()); continue; }
    const tier = tiers[f.r];
    if (tier) vote({ name: f.name, tier, weight: 3, file, line: row(f.r), note: `The table row reads: ${quote(rows[f.r]?.join(', ') ?? '')}.${why}`, kind: f.kind, place: true });
  }
}

const DOC = /\.(?:md|rst|txt|mdx|adoc)$/i;

const ENV_FILE = /(?:^|[\s`"'(])((?:[\w.-]+\/)*(?:\.env(?:\.[\w-]+)*|[\w-]+\.env))(?=$|[\s`"'),.:;])/g;

/** "The plain `.env` is what we fix things for members with": which side an env file is on. */
function readEnvFiles(scan: Scan, docs: DigestFile[]): void {
  // What the file holds settles it first: only one whose addresses are all somewhere else needs a word from the documentation.
  const far = (f: DigestEnvFile) => {
    const hosts = f.vars.flatMap((v) => (v.shape === 'url' ? [v.host] : v.shape === 'plain' && /HOST$/i.test(v.key) ? [v.value] : [])).filter(Boolean);
    return hosts.length > 0 && !hosts.some((h) => isLocalHost(h.toLowerCase()) || isServiceHost(h.toLowerCase()));
  };
  const real = new Set((scan.digest.env_files ?? []).filter((f) => Array.isArray(f.vars) && far(f)).map((f) => normPath(f.path)).filter((p) => !/example|sample|template|dist\b/i.test(p)));
  if (real.size === 0) return;
  const votes = new Map<string, { prod: number; not: number; sure: boolean; file: string; line: number }>();
  for (const file of docs) for (const p of paragraphs(scan.lines(file))) {
    let last: string | null = null;
    for (const sentence of p.text.split(/(?<=[.!?;])\s+(?=[A-Z`"'*(])/)) {
      const named = [...new Set([...sentence.matchAll(ENV_FILE)].map((m) => normPath(m[1] ?? '')))].filter((n) => real.has(n));
      const about = named.length === 1 ? named[0] : named.length === 0 && REFERS.test(sentence) ? last : null;
      last = named[named.length - 1] ?? last;
      if (!about) continue;
      // Another file or name in the same sentence may be what it is about.
      if ([...sentence.matchAll(/`([^`]+)`/g)].some((m) => !(m[1] ?? '').includes(about))) continue;
      // "never point it at production" speaks of the file and of the thing it must not name.
      if (/\b(?:never|don't|do not|must not|should not|avoid|copy|rename|create)\b/i.test(sentence)) continue;
      const tier = leaning(sentence.replace(ENV_FILE, ' '));
      if (!tier) continue;
      const v = votes.get(about) ?? { prod: 0, not: 0, sure: false, file: normPath(file.path), line: p.line };
      if (tier === 'prod') v.prod += 1; else v.not += 1;
      if (/\b(?:production|prod|live|real)\b/i.test(sentence)) v.sure = true;
      votes.set(about, v);
    }
  }
  // One sentence about people is thin evidence by itself; beside a file that is said to be for trying things it is enough.
  const other = [...votes.values()].some((v) => v.not > 0 && v.prod === 0);
  for (const [path, v] of votes) if ((v.prod > 0) !== (v.not > 0) && (v.not > 0 || v.sure || other)) scan.envSaid.set(path, { tier: v.prod > 0 ? 'prod' : 'staging', file: v.file, line: v.line });
}

/** Learn the repository's own words. Call first: every other reader uses them. */
export function readSaid(scan: Scan): void {
  const docs = scan.files.filter((f) => DOC.test(f.path) && !/(?:^|\/)(?:CHANGELOG|HISTORY|LICENSE|requirements[\w-]*\.txt)/i.test(f.path));
  if (docs.length === 0) return;
  readEnvFiles(scan, docs);
  const tokens = new Set<string>();
  const learn = (text: string) => { for (const m of text.matchAll(/@?[A-Za-z][\w-]{1,60}/g)) { const w = m[0].toLowerCase(); tokens.add(w); for (const part of w.split(/[-_]/)) tokens.add(part); } };
  for (const f of scan.files) if (!DOC.test(f.path)) { learn(f.path); learn(f.content.slice(0, 60_000)); }
  // Words the documentation types after a command: `mage ship south`.
  for (const f of docs) for (const line of f.content.slice(0, 60_000).split('\n')) {
    const code = /^(?: {4}|\t)\s*(\S.*)$/.exec(line)?.[1];
    for (const c of [code, ...[...line.matchAll(/`([^`]+)`/g)].map((m) => m[1])]) {
      const typed = c?.split(/\s#\s/)[0]?.trim().split(/\s+/) ?? [];
      if (typed.length > 1 && typed.length < 12 && /^(?:\$|\.?\/?[a-z][\w./-]*)$/.test(typed[0] ?? '')) learn(typed.slice(1).join(' '));
    }
  }
  for (const f of scan.digest.env_files ?? []) learn(f.path);
  for (const r of scan.digest.git?.remotes ?? []) learn(`${r.name} ${r.url}`);
  const kin = new Set<string>();
  const known = (w: string) => (tokens.has(w.toLowerCase()) || kin.has(w.toLowerCase())) && !isOrdinaryWord(w);

  const branches = new Set([...(scan.digest.git?.branches ?? []), scan.digest.git?.default_branch ?? 'main']);
  const votes = new Map<string, Vote[]>();
  const vote = (v: Vote) => {
    // An address on this machine is a tunnel's end, never the name of a place.
    if (isLocalHost(v.name)) return;
    if ((/^[a-z]+$/i.test(v.name) && isOrdinaryWord(v.name)) || /[-_.]$/.test(v.name)) return;
    // "Open a pull request from `main` to `stable`" is about branches, not about places.
    if (!v.kind && !v.place && branches.has(v.name)) return;
    const key = v.name.toLowerCase();
    votes.set(key, [...(votes.get(key) ?? []), v]);
  };
  for (const file of docs) readFile(scan, file, known, vote, kin);

  const repo = baseName(scan.digest.repo?.name ?? '').toLowerCase();
  const repoWords = new Set([repo, ...repo.split(/[-_.]/)]);
  for (const [key, list] of votes) {
    const sum = (prod: boolean) => list.filter((v) => (v.tier === 'prod') === prod).reduce((n, v) => n + v.weight, 0);
    const [p, n] = [sum(true), sum(false)];
    if (p > 0 && n > 0 && Math.max(p, n) < 2 * Math.min(p, n)) { if (Math.min(p, n) >= 3 && list.every((v) => v.place)) scan.both.add(key); continue; }
    const side = p > n;
    const best = list.filter((v) => (v.tier === 'prod') === side).sort((a, b) => b.weight - a.weight)[0];
    if (!best) continue;
    // A name that carries its own label is not argued with by a sentence that only mentions it.
    const own = tierOfName(best.name);
    if (own && (own === 'prod') !== side) continue;
    if (Math.max(p, n) < 2 && !/[-_.\d]/.test(best.name)) continue;
    const plain = /^[a-z][a-z0-9]*$/i.test(best.name);
    scan.said.set(key, { name: best.name, tier: best.tier, file: best.file, line: best.line, note: best.note, kind: list.map((v) => v.kind).find((k) => k != null) ?? null, known: known(best.name) || (!plain && tokens.has(key)), place: list.some((v) => v.place || v.kind != null) || best.name.startsWith('@'), ...(list.some((v) => v.weight === 0 && v.place) ? { contrast: true } : {}) });
  }
  // Which of the learned words label other names: `harbor` in `pg-harbor`.
  const rivals = [...scan.said.values()].filter((s) => s.tier !== 'prod').map((s) => s.name.toLowerCase().split(/[^a-z0-9]+/));
  for (const s of scan.said.values()) {
    const word = s.name.toLowerCase();
    if (!/^[a-z][a-z0-9]{1,24}$/.test(word) || !s.known || !s.place || repoWords.has(word) || tierOfLabel(word)) continue;
    if (s.kind === 'db' || s.kind === 'bucket' || s.kind === 'dataset' || s.kind === 'app') continue;
    if (s.tier === 'prod' && rivals.some((parts) => parts.includes(word) && parts.length > 1)) continue;
    scan.labels.set(word, s.tier);
  }
  learnTokens(scan);
  // `play.acme.example` is the copy to play with: `play` is its name elsewhere too.
  for (const s of [...scan.said.values()]) {
    const [, word, rest] = s.kind === 'host' && s.tier !== 'prod' ? /^([a-z][a-z0-9]{2,15})\.([^.]+\..+)$/.exec(s.name.toLowerCase()) ?? [] : [];
    // `nomad.yard.acme.example`: there it is the next word that says which one.
    if (!word || !rest || rest.split('.').some((p) => tierOfLabel(p) ?? scan.labels.get(p)) || [...scan.said.values()].some((o) => o !== s && o.name.toLowerCase().startsWith(`${word}.`))) continue;
    if (!isOrdinaryWord(word) && !tierOfLabel(word) && !scan.labels.has(word)) scan.labels.set(word, s.tier);
  }
}

// What a thing is, not where it is: `acme-uploads` and `acme-legacy` are two buckets, not two environments.
const PART = /^(?:pg|sql|img|exports?|imports?|raw|tfstate|state|hosted|owner|legacy|archives?|reports?|metrics|events?|jobs?|workers?|search|mail|batch|nightly|daily|weekly|hourly|assets?|static|observe|posture|skills?|customers?|orders?|payments?|billing|invoices?|inventory|catalog|notifications?|gateway|proxy|frontend|backend|dashboard|analytics|warehouse|landing|staff|partners?|policyholders|members|plan|apply|show|run|sync|dump|copy|old|new|v\d+)$/;
const SERVICE = /^(?:api|app|apps|web|www|media|cdn|admin|example|portal|site|db|database|redis|cache|smtp|ftp|auth|login|help|support|git|ci|vpn|ns\d?)$/;
const BRANCHY = /^(?:main|master|trunk|head|release|releases|default|new|old|v?\d+)$/;

/**
 * `hm-main` and `hm-lab`, `claims` and `claims-lab`: where two names differ in
 * one word and the documentation puts them on different sides, that word is
 * what this repository calls the side.
 */
function learnTokens(scan: Scan): void {
  const all = [...scan.said.values()].filter((s) => s.place).map((s) => ({ tier: s.tier, parts: s.name.toLowerCase().split(/[-_.]/) })).filter((s) => s.parts.length <= 8);
  const prod = all.filter((s) => s.tier === 'prod').slice(0, 80);
  const other = all.filter((s) => s.tier !== 'prod').slice(0, 80);
  const votes = new Map<string, Set<Tier>>();
  const vote = (word: string | undefined, tier: Tier, sure = false) => {
    if (word && sure && /^[a-z][a-z0-9]{1,15}$/.test(word) && !BRANCHY.test(word) && !PART.test(word) && !SERVICE.test(word)) votes.set(word, (votes.get(word) ?? new Set<Tier>()).add(tier));
    else if (word && /^[a-z][a-z0-9]{1,15}$/.test(word) && !BRANCHY.test(word) && !PART.test(word) && (!isOrdinaryWord(word) || tier !== 'prod')) votes.set(word, (votes.get(word) ?? new Set<Tier>()).add(tier));
  };
  for (const p of prod) for (const o of other) {
    if (p.parts.length === o.parts.length && p.parts.length > 1) {
      const at = p.parts.flatMap((w, i) => (w === o.parts[i] ? [] : [i]));
      // `kafka.core.acme` beside `kafka.lab.acme`: `lab` says what the other word is.
      if (at.length === 1 && at[0] != null) { vote(p.parts[at[0]], 'prod', (tierOfLabel(o.parts[at[0]] ?? '') ?? scan.labels.get(o.parts[at[0]] ?? '') ?? 'prod') !== 'prod'); vote(o.parts[at[0]], o.tier); }
    } else if (Math.abs(p.parts.length - o.parts.length) === 1) {
      const [long, short, tier] = p.parts.length > o.parts.length ? [p.parts, o.parts, 'prod' as Tier] : [o.parts, p.parts, o.tier];
      const at = long.findIndex((w, i) => w !== short[i]);
      if (at >= 0 && [...long.slice(0, at), ...long.slice(at + 1)].join('-') === short.join('-')) vote(long[at], tier);
    }
  }
  for (const [word, tiers] of votes) {
    const tier = [...tiers][0];
    if (tiers.size === 1 && tier && !tierOfLabel(word) && !scan.labels.has(word)) scan.labels.set(word, tier);
  }
}

function readFile(scan: Scan, file: DigestFile, known: (w: string) => boolean, vote: (v: Vote) => void, kin: Set<string>): void {
  const path = normPath(file.path);
  const lines = scan.lines(file);
  const parts = paragraphs(lines);
  // `* ams1, sgp1: …` and `* lab1: …`: when the files know one of a list's names, the others are of the same kind.
  let run: Paragraph[] = [];
  let intro = '';
  const flush = () => {
    const leads = run.map((p) => leadOf(p.text)?.names ?? []);
    const some = run.length > 1 && leads.filter((l) => l.length > 0).length >= run.length - 1 && leads.flat().some((n) => known(n) && !tierOfLabel(n.toLowerCase()));
    if (some) for (const n of leads.flat()) kin.add(n.toLowerCase());
    const around = `${intro} ${run.map((p) => p.text.replace(/`[^`]*`/g, ' ')).join(' ')}`;
    const group = run.flatMap((p) => readParagraph(scan, path, p, known, vote, around));
    // One is real and another is for trying things: a list of places, whatever it calls them.
    if (new Set(group.map((d) => d.tier).filter(Boolean).map((t) => t === 'prod')).size > 1) for (const d of group) if (d.tier && !d.name.includes('_') && (!/^[a-z]+$/i.test(d.name) || SPEAKS_OF_PLACES.test(around))) vote({ name: d.name, tier: d.tier, weight: 0, file: path, line: d.line, note: '', kind: null, place: true });
    // One name per bullet: a list of places, if the words around it say so.
    if (run.length > 1) leftOver(group, `${intro} ${run[0]?.heading ?? ''} ${run.map((p) => p.text).join(' ')}`, path, known, vote);
    run = [];
  };
  for (const p of parts) {
    if (!p.bullet) {
      flush();
      const told = readParagraph(scan, path, p, known, vote);
      // The same over several sentences, when each speaks of one name.
      if (told.length < 9 && new Set(told.map((d) => d.tier).filter(Boolean).map((t) => t === 'prod')).size > 1) for (const d of told) if (d.tier && !d.name.includes('_')) vote({ name: d.name, tier: d.tier, weight: 0, file: path, line: d.line, note: '', kind: null, place: true });
      leftOver(told, `${p.heading} ${p.text}`, path, known, vote);
      intro = p.text;
      continue;
    }
    if (run.length > 0 && run[run.length - 1]?.heading !== p.heading) { flush(); intro = ''; }
    run.push(p);
  }
  flush();
  let fence = false;
  for (let i = 0; i + 1 < lines.length; i += 1) {
    if (/^\s*(?:```|~~~)/.test(lines[i] ?? '')) fence = !fence;
    if (fence || !/^\s*\|.*\|/.test(lines[i] ?? '') || !/^\s*\|[\s:|-]+\|?\s*$/.test(lines[i + 1] ?? '')) continue;
    const headers = split(lines[i] ?? '');
    const rows: string[][] = [];
    let j = i + 2;
    for (; j < lines.length && /^\s*\|/.test(lines[j] ?? ''); j += 1) rows.push(split(lines[j] ?? ''));
    if (rows.length > 0 && rows.length <= 40) readTable(scan, path, headers, rows, i, known, vote);
    i = j - 1;
  }
}

/** `play` from `play.acme.example`, `lab` from `claims-lab`: a word of its own on a command line too. */
function noteLabels(scan: Scan): void {
  const have = new Set(scan.facts.filter((f) => f.kind === 'stage').map((f) => f.value.toLowerCase()));
  for (const [word, tier] of scan.labels) {
    if (have.has(word) || !/^[a-z][a-z0-9]{2,24}$/.test(word) || BRANCHY.test(word) || isOrdinaryWord(word) || tierOfLabel(word)) continue;
    const from = scan.facts.find((f) => f.tier === tier && f.value.toLowerCase().split(/[-_.@/]/).includes(word));
    if (from) scan.note('stage', word, tier, from.evidence.file, `${from.value} is ${tier === 'prod' ? 'production' : 'not production'}, and \`${word}\` is what tells it from the others.`, { line: from.evidence.line, doc: true, sure: true, family: 'stage' });
  }
}

/** Turn what was learned into facts, now that other files have said what kind of thing each name is. */
export function noteSaid(scan: Scan): void {
  const kinds = new Map<string, Set<TargetKind>>();
  for (const f of scan.facts) {
    const key = f.value.toLowerCase();
    kinds.set(key, (kinds.get(key) ?? new Set<TargetKind>()).add(f.kind));
  }
  for (const [key, s] of scan.said) {
    const distinct = /[-_.\d]/.test(s.name) || /^[a-z]{12,}$/.test(s.name);
    const found = [...(kinds.get(key) ?? [])].filter((k) => k !== 'path' && k !== 'var');
    const list: TargetKind[] = found.length > 0 ? found : [s.kind ?? (distinct ? 'app' : 'stage')];
    // Nothing says it is a place, and no configuration names it: a function, a setting, a word.
    if (!s.place && found.length === 0) continue;
    // A plain word nothing else uses is a word, not a name.
    // A list of machines or contexts, one real and one not, is what gives them their names.
    const listed = !distinct && !s.known && s.contrast && (s.kind === 'context' || s.kind === 'project' || s.kind === 'host') && s.name.length > 3;
    if (found.length === 0 && !distinct && !s.known && !listed) continue;
    if (!distinct && isOrdinaryWord(s.name)) continue;
    for (const kind of list) scan.note(kind, s.name, s.tier, s.file, s.note, { line: s.line, doc: true, sure: s.known || distinct || listed, family: `doc-${kind}` });
    if ((scan.labels.has(key) || listed) && !list.includes('stage')) scan.note('stage', s.name, s.tier, s.file, s.note, { line: s.line, doc: true, sure: true, family: 'stage' });
  }
  noteLabels(scan);
}
