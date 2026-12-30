// The working state of one profile run: the digest, an index of its files, and
// the facts gathered so far. Sources add facts; `resolve.ts` settles them.

import type { DigestFile, Evidence, RepoDigest, TargetKind } from '../types';
import type { ToolDefault } from './commands';
import { labelInName, tierOfLabel, type Tier } from './labels';
import type { Said } from './said';
import type { Tunnel } from './tunnels';

export interface Fact {
  kind: TargetKind;
  value: string;
  /** What the source itself says; null when the source gives no label. */
  tier: Tier | null;
  /** Prose and comments: enough to confirm, not enough to decide. */
  weak: boolean;
  /** A row of a table that sets environments side by side: more than prose, less than configuration. */
  doc: boolean;
  /** An address a command merely calls (`curl https://…`): ours only when something else says so. */
  guest?: boolean;
  /** The repository ships here, or runs on it, and nothing in this source says which environment that is. */
  ships?: boolean;
  /** The documentation says it, about a name the repository's own files use. */
  sure?: boolean;
  /** A short word a configuration file maps to a target: matched as written, however plain. */
  named?: boolean;
  /** Production depends on it even when other environments use it too (a state bucket, a deploy account). */
  sticky: boolean;
  /**
   * Names that are alternatives of one another share a family: the apps of one
   * PaaS, the namespaces of one cluster layout, the databases of one config.
   * An unlabelled name is judged against the rest of its family.
   */
  family: string;
  evidence: Evidence;
}

export interface FactOptions {
  line?: number;
  weak?: boolean;
  doc?: boolean;
  guest?: boolean;
  ships?: boolean;
  sure?: boolean;
  named?: boolean;
  sticky?: boolean;
  family?: string;
}

const MAX_LINE_SCAN = 4000;
const MAX_LINE = 4000;
// A configuration written on one line is still a configuration.
const MAX_JSON_LINE = 60_000;

/**
 * The collector writes `[REDACTED]` where a value was. Inside a word the brackets
 * break the file it stands in: `{ansible_host: app1.[REDACTED].example}` is no
 * longer YAML, and the names around it go with it. The mark stays, as a word.
 */
function unmarked(file: DigestFile): DigestFile {
  return file.content.includes('[REDACTED]') ? { ...file, content: file.content.replaceAll('[REDACTED]', 'REDACTED') } : file;
}

/** The file as the readers see it: line numbers kept, but no line or run of blanks long enough to make a pattern crawl. */
function readable(file: DigestFile): DigestFile {
  const max = /\.(?:json|jsonc|json5|webmanifest)$|(?:^|\/)\.firebaserc$/i.test(file.path) ? MAX_JSON_LINE : MAX_LINE;
  const lines = file.content.split(/\r?\n/);
  if (lines.length <= MAX_LINE_SCAN && lines.every((l) => l.length <= max && !/[ \t]{200}/.test(l))) return file;
  return { ...file, content: lines.slice(0, MAX_LINE_SCAN).map((l) => l.slice(0, max).replace(/[ \t]{200,}/g, ' ')).join('\n') };
}

export class Scan {
  readonly digest: RepoDigest;
  readonly facts: Fact[] = [];
  readonly questions: string[] = [];
  /** What each deploy tool does when a command names no target. */
  readonly defaults: ToolDefault[] = [];
  /** Tools this repository shows signs of using (`prisma`, `terraform`, `heroku`). */
  readonly tools = new Map<string, Evidence>();
  /** Values a variable NAME has labelled (`LIVE_APP := acme-eu`), before their kind is known. */
  private readonly hints = new Map<string, Tier>();
  /** Words this repository itself uses for an environment (`east`, `nightly`), with the tier they were settled to. */
  readonly labels = new Map<string, Tier>();
  /** Names used together in one command, for names only their company can settle. */
  readonly groups: Array<Array<{ kind: TargetKind; value: string }>> = [];
  /** Two names for one thing: once the first is settled, so is the second. */
  readonly pairs: Array<{ from: { kind: TargetKind; value: string }; to: { kind: TargetKind; value: string }; evidence: Evidence }> = [];
  /** Git remotes the documentation pairs with an app. */
  readonly remotes: Array<{ remote: string; app: string; file: string; line: number }> = [];
  /** Ports on this machine that lead somewhere else. */
  readonly tunnels: Tunnel[] = [];
  /** Ports a local service of this repository listens on. */
  readonly localPorts = new Set<string>();
  /** What the documentation says of a name, by the name in lower case. */
  readonly said = new Map<string, Said>();
  /** Names the documentation gives to production and to something else alike: one project for everything. */
  readonly both = new Set<string>();
  /** What the documentation says an env file with no label of its own is for. */
  readonly envSaid = new Map<string, { tier: Tier; file: string; line: number }>();
  /** Per folder: which environment a tool's flag value means there, with '' for no flag at all. */
  readonly settings = new Map<string, Map<string, Tier>>();
  /** What a tool's own configuration chooses when a command names no target. */
  readonly selectors: Array<{ tool: string; words: string[]; file: string; line?: number; local?: boolean }> = [];
  /** Machines the documentation or an inventory lists by name. */
  readonly machines: Array<{ name: string; tier: Tier | null; file: string; line?: number }> = [];
  /** Ports of this machine the documentation gives a destination for. */
  readonly ports: Array<{ port: string; tier: Tier | null; file: string; line: number; note: string }> = [];
  private readonly byPath = new Map<string, DigestFile>();
  private readonly lineCache = new Map<string, string[]>();

  constructor(digest: RepoDigest) {
    this.digest = digest;
    for (const file of digest.files ?? []) {
      if (file && typeof file.path === 'string' && typeof file.content === 'string') {
        this.byPath.set(normPath(file.path), unmarked(readable(file)));
      }
    }
  }

  get files(): DigestFile[] {
    return [...this.byPath.values()];
  }

  file(path: string): DigestFile | undefined {
    return this.byPath.get(normPath(path));
  }

  /** Files whose repository-relative path matches. */
  match(pattern: RegExp): DigestFile[] {
    return this.files.filter((f) => pattern.test(normPath(f.path)));
  }

  lines(file: DigestFile): string[] {
    const hit = this.lineCache.get(file.path);
    if (hit) return hit;
    const made = file.content.split(/\r?\n/).slice(0, MAX_LINE_SCAN);
    this.lineCache.set(file.path, made);
    return made;
  }

  /** 1-based line of the first line that contains every needle, else undefined. */
  lineOf(file: DigestFile | undefined, ...needles: string[]): number | undefined {
    if (!file) return undefined;
    const wants = needles.filter(Boolean);
    if (wants.length === 0) return undefined;
    const lines = this.lines(file);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? '';
      if (wants.every((n) => line.includes(n))) return i + 1;
    }
    // Fall back to the most specific needle alone.
    const last = wants[wants.length - 1] ?? '';
    for (let i = 0; i < lines.length; i += 1) {
      if ((lines[i] ?? '').includes(last)) return i + 1;
    }
    return undefined;
  }

  note(kind: TargetKind, value: string, tier: Tier | null, file: string, note: string, options: FactOptions = {}): void {
    const v = String(value ?? '').trim();
    // Part of it was blanked, so no command carries what is left.
    if (!v || v.length > 200 || v.includes('REDACTED')) return;
    const evidence: Evidence = { file, note };
    if (options.line != null) evidence.line = options.line;
    this.facts.push({
      kind, value: v, tier, weak: options.weak === true || options.doc === true, doc: options.doc === true,
      sticky: options.sticky === true, family: options.family ?? kind, evidence, ...(options.guest ? { guest: true } : {}), ...(options.ships ? { ships: true } : {}), ...(options.sure ? { sure: true } : {}), ...(options.named ? { named: true } : {}),
    });
  }

  labelFor(word: string): Tier | null {
    return this.labels.get(word.trim().toLowerCase()) ?? null;
  }

  /** The environment one word names here: the repository's own meaning first, then the usual one. */
  tierOfWord(word: string, envContext = false): Tier | null {
    return this.labelFor(word) ?? tierOfLabel(word, envContext);
  }

  /** The label a name carries, in the usual words or in this repository's own (`pg-harbor`, `ward-admin`). */
  tierInName(name: string): Tier | null {
    const usual = labelInName(name)?.tier ?? null;
    if (usual || this.labels.size === 0) return usual;
    const tokens = name.toLowerCase().split(/[-_./:@\s]+/).filter(Boolean);
    if (tokens.length < 2) return null;
    for (let i = tokens.length - 1; i >= 0; i -= 1) {
      const t = this.labels.get(tokens[i] ?? '');
      if (t) return t;
    }
    return null;
  }

  /** A value some variable name called production (or staging, or dev). */
  hint(value: string, tier: Tier): void {
    const v = value.trim().toLowerCase();
    if (v && !this.hints.has(v)) this.hints.set(v, tier);
  }

  hintFor(value: string): Tier | null {
    return this.hints.get(value.trim().toLowerCase()) ?? null;
  }

  uses(tool: string, file: string, note: string, line?: number): void {
    if (this.tools.has(tool)) return;
    const ev: Evidence = { file, note };
    if (line != null) ev.line = line;
    this.tools.set(tool, ev);
  }

  ask(question: string): void {
    const q = question.trim();
    if (q && !this.questions.includes(q)) this.questions.push(q);
  }
}

export function normPath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

export function baseName(path: string): string {
  const p = normPath(path);
  const at = p.lastIndexOf('/');
  return at >= 0 ? p.slice(at + 1) : p;
}

export function dirName(path: string): string {
  const p = normPath(path);
  const at = p.lastIndexOf('/');
  return at >= 0 ? p.slice(0, at) : '';
}

export function evidence(file: string, note: string, line?: number): Evidence {
  const out: Evidence = { file, note };
  if (line != null) out.line = line;
  return out;
}

/** `../x` and `./x` from a folder, as a path from the root. */
export function joinPath(dir: string, path: string): string {
  const out = dir.split('/').filter(Boolean);
  for (const part of path.split('/')) {
    if (part === '..') out.pop();
    else if (part && part !== '.') out.push(part);
  }
  return out.join('/');
}
