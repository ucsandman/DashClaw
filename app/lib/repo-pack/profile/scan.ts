// The working state of one profile run: the digest, an index of its files, and
// the facts gathered so far. Sources add facts; `resolve.ts` settles them.

import type { DigestFile, Evidence, RepoDigest, TargetKind } from '../types';
import type { ToolDefault } from './commands';
import type { Tier } from './labels';

export interface Fact {
  kind: TargetKind;
  value: string;
  /** What the source itself says; null when the source gives no label. */
  tier: Tier | null;
  /** Prose and comments: enough to confirm, not enough to decide. */
  weak: boolean;
  /** A row of a table that sets environments side by side: more than prose, less than configuration. */
  doc: boolean;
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
  sticky?: boolean;
  family?: string;
}

const MAX_LINE_SCAN = 4000;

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
  private readonly byPath = new Map<string, DigestFile>();
  private readonly lineCache = new Map<string, string[]>();

  constructor(digest: RepoDigest) {
    this.digest = digest;
    for (const file of digest.files ?? []) {
      if (file && typeof file.path === 'string' && typeof file.content === 'string') {
        this.byPath.set(normPath(file.path), file);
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
    if (!v || v.length > 200) return;
    const evidence: Evidence = { file, note };
    if (options.line != null) evidence.line = options.line;
    this.facts.push({
      kind, value: v, tier, weak: options.weak === true || options.doc === true, doc: options.doc === true,
      sticky: options.sticky === true, family: options.family ?? kind, evidence,
    });
  }

  labelFor(word: string): Tier | null {
    return this.labels.get(word.trim().toLowerCase()) ?? null;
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
