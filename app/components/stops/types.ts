/**
 * Shapes returned by the data module `app/lib/stops/index.js`. That module is
 * plain JS, so these types are the pages' reading of its contract. The pages
 * render only what the module returns: no verdict is typed by hand here.
 */

export type Decision = 'allow' | 'warn' | 'allow_contained' | 'require_approval' | 'block';

export type StopMode = 'default' | 'installed' | 'short-list' | 'none';

export interface StopPack {
  id: string;
  name: string;
  isDefault: boolean;
  summary: string;
  /** A policy pack, or a policy mode. Both are evaluated the same way. */
  kind?: 'pack' | 'mode';
  /**
   * What the product's own installer left behind for this pack: every line,
   * the active ones, the ones parked dormant, and how many of the active ones
   * can interrupt an agent. `interrupting: 0` means the pack installs in Watch.
   */
  install?: { lines: number; active: number; dormant: number; interrupting: number };
  /** The pack's rules. `kind` says what the rule matches: named commands or actions, a risk score, or something else. */
  rules?: Array<{ name: string; kind: 'named' | 'threshold' | 'other' }>;
}

/** What the guard answered for one run under one pack. */
export interface StopOutcome {
  decision: Decision;
  riskScore: number;
  matchedPolicies: string[];
  reasons: string[];
}

export interface StopVerdict extends StopOutcome {
  pack: string;
  /**
   * The separate answer for the same pack once its owner has put the pack's
   * lines on the Short List. Null where that question does not apply (the
   * default pack, whose lines already interrupt, and policy modes).
   */
  whenShortListed?: StopOutcome | null;
}

export interface StopRun {
  id: string;
  tool: string;
  input: Record<string, unknown>;
  display: string;
  shell: 'posix' | 'powershell' | 'cmd' | null;
  reconstruction: boolean;
  hook: { actionType: string; riskScore: number; declaredGoal: string };
  plain: { headline: string; confidence: string } | null;
  verdicts: StopVerdict[];
}

export interface StopSource {
  title: string;
  url: string;
  publisher: string;
  date: string;
}

export interface StopIncident {
  date: string;
  agent: string;
  affected: string;
  whatHappened: string[];
  sources: StopSource[];
  reconstructionNote: string | null;
}

export interface StopEntry {
  slug: string;
  kind: 'command' | 'incident';
  title: string;
  searchTitle: string;
  description: string;
  summary: string;
  whyItHurts: string[];
  safeTwin: { display: string; note: string } | null;
  safeTwinRun: StopRun | null;
  runs: StopRun[];
  defaultDecision: Decision;
  /** Packs that hold or block runs[0] as the product installs them. */
  stoppedBy: string[];
  /** Packs that hold or block runs[0] once their lines are on the Short List. */
  stoppedByWhenShortListed?: string[];
  /**
   * Where the first stop comes from: the default pack on a fresh install, an
   * extra pack as installed, a pack's lines on the Short List, or nowhere.
   * Older data omits it. Then it is derived from the fields above.
   */
  stopMode?: StopMode;
  /** The pack the page names as the one that stops runs[0]. An id, or an object carrying one. */
  bestPack?: string | { id: string; name?: string } | null;
  /**
   * The one rule of `bestPack` that stops runs[0]. For 'short-list' the
   * generator really put this rule, alone, on the Short List. `instructions`
   * is what a person does on the Policies page to do the same.
   */
  bestRule?: { name: string; steps?: string[]; instructions?: string[] } | null;
  /** The verdict to show for `bestPack`: as installed, or with `bestRule` on the Short List. */
  bestVerdict?: (StopOutcome & { pack?: string }) | null;
  /** What `bestPack`, in that same state, answers for the safe twin. A stop here has to be said on the page. */
  bestSafeTwinVerdict?: (StopOutcome & { pack?: string }) | null;
  /** Set when the entry is held back from publishing for a review. Such an entry is never listed. */
  heldReason?: string | null;
  publishable: boolean;
  related: string[];
  incident: StopIncident | null;
}

export interface StopsMeta {
  generatedAt: string;
  dashclawVersion: string;
  hookFile: string;
  evaluatorFile: string;
  reproduce: string;
}
