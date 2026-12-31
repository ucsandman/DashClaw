/**
 * Turns a saved risk_breakdown (app/lib/guard/risk.ts RiskBreakdown) into the
 * lines the "How the risk score was set" panel prints, and into the short
 * version on the replay page. Pure and dependency free, so every case is
 * testable without rendering.
 *
 * The rule it explains: the HIGHEST of up to four scores is taken (they are
 * never summed), then the history adjustment is applied, then the result is
 * held between 0 and 100. Any arithmetic returned here has been checked
 * against the saved numbers. When a stored record does not add up, it says so
 * instead of printing a sum that is false.
 */

export interface RiskScoreLine {
  key: 'server' | 'template' | 'agent' | 'evidence';
  label: string;
  /** How this score was reached, in words. */
  detail: string;
  score: number;
  /** True for the score (or tied scores) the result starts from. */
  highest: boolean;
}

export interface RiskAdjustmentLine {
  label: string;
  detail: string;
  /** Signed, e.g. "+5". */
  amount: string;
}

export interface RiskExplanation {
  scores: RiskScoreLine[];
  tied: boolean;
  adjustments: RiskAdjustmentLine[];
  /** How the final score follows: "15 + 5 = 20". Empty when the record cannot show it. */
  how: string;
  /** "capped at 100", "raised to 0" or "rounded to 33" when that happened. */
  held: string | null;
  final: number;
  /** What the saved record cannot account for. Empty for a complete record. */
  gaps: string[];
}

type Obj = Record<string, unknown>;

const obj = (v: unknown): Obj | null => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null);
const clamp = (n: number): number => Math.max(0, Math.min(n, 100));
const near = (a: number, b: number): boolean => Math.abs(a - b) < 1e-6;
/** Drops floating point noise (15.1 + 0.2) without hiding a real fraction. */
const show = (n: number): string => String(Number(n.toFixed(2)));
const signed = (n: number): string => (n < 0 ? `-${show(-n)}` : `+${show(n)}`);
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

const FACTOR_WORDS: Record<string, string> = {
  irreversible: 'cannot be undone',
  'goal:destructive-pattern': 'the goal describes something destructive',
  'goal:deployment-pattern': 'the goal mentions a push, release or deploy',
  'goal:secret-pattern': 'the goal mentions a secret or key',
};

function factorWords(factor: string): string {
  if (factor.startsWith('systems:')) return `touches ${factor.slice('systems:'.length)}`;
  return FACTOR_WORDS[factor] ?? factor;
}

/** The named points on top of a starting score. Malformed entries are dropped. */
function points(raw: unknown, nameKey: 'factor' | 'reason'): { name: string; delta: number }[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    const o = obj(entry);
    const name = text(o?.[nameKey]);
    const delta = num(o?.delta);
    return name && delta !== null ? [{ name: nameKey === 'factor' ? factorWords(name) : name, delta }] : [];
  });
}

/**
 * "deploy starts at 75, +15 cannot be undone". Says when the total was held at
 * 0 or 100, and when the saved points do not lead to the saved total.
 */
function buildUp(start: string, base: number, extra: { name: string; delta: number }[], total: number): string {
  const parts = [`${start} ${show(base)}`, ...extra.map((p) => `${signed(p.delta)} ${p.name}`)];
  const raw = base + extra.reduce((s, p) => s + p.delta, 0);
  if (!near(clamp(raw), total)) parts.push(`saved as ${show(total)}`);
  else if (raw > 100) parts.push('capped at 100');
  else if (raw < 0) parts.push('raised to 0');
  return parts.join(', ');
}

function collectScores(b: Obj): Omit<RiskScoreLine, 'highest'>[] {
  const scores: Omit<RiskScoreLine, 'highest'>[] = [];

  const base = obj(b.base);
  const baseScore = num(base?.score);
  const serverTotal = num(b.server_total);
  if (serverTotal !== null || baseScore !== null) {
    const modifiers = points(b.modifiers, 'factor');
    const score = serverTotal ?? clamp((baseScore ?? 0) + modifiers.reduce((s, m) => s + m.delta, 0));
    scores.push({
      key: 'server',
      label: "DashClaw's own score",
      detail: baseScore === null ? '' : buildUp(`${text(base?.action_type) ?? 'other'} starts at`, baseScore, modifiers, score),
      score,
    });
  }

  const evidence = obj(b.evidence_derived);
  const evidenceTotal = num(evidence?.total);
  if (evidence && evidenceTotal !== null) {
    const kind = text(evidence.derived_action_type) ?? 'other';
    const evidenceBase = num(evidence.base_risk);
    // The one modifier the evaluator words for itself. The rest are readable.
    const extra = points(evidence.modifiers, 'reason').map((p) =>
      p.name.startsWith('declared/derived mismatch') ? { ...p, name: 'not what the agent said it was' } : p);
    scores.push({
      key: 'evidence',
      label: 'What the call itself shows',
      detail: evidenceBase === null ? `read as ${kind}` : buildUp(`read as ${kind}, which starts at`, evidenceBase, extra, evidenceTotal),
      score: evidenceTotal,
    });
  }

  const template = obj(b.template);
  const templateScore = num(template?.score);
  if (template && templateScore !== null) {
    scores.push({
      key: 'template',
      label: 'Your risk template',
      detail: text(template.name) ?? '',
      score: templateScore,
    });
  }

  const agent = num(b.client_reported);
  if (agent !== null) {
    scores.push({ key: 'agent', label: 'What the agent reported', detail: 'it can raise the score, never lower it', score: agent });
  }

  return scores;
}

function historyWords(p: Obj): { label: string; detail: string } {
  if (p.basis === 'no_history') {
    return { label: 'No history yet', detail: 'this agent has no actions of this kind in the last 30 days' };
  }
  const total = num(p.total_actions);
  if (total === null) return { label: 'History', detail: '' };
  const failed = Math.round((num(p.failure_rate) ?? 0) * 100);
  const recent = num(p.velocity);
  return {
    label: 'History',
    detail: [
      `${plural(total, 'action', 'actions')} of this kind in 30 days`,
      // Failed tool calls that a hook reports are left out (predictive-risk.ts).
      `${failed}% failed, not counting ordinary command errors`,
      ...(recent === null ? [] : [`${recent} in the last hour`]),
    ].join(', '),
  };
}

/** The adjustment lines, and the total that was really applied. */
function collectAdjustments(raw: unknown): { lines: RiskAdjustmentLine[]; total: number } {
  const p = obj(raw);
  if (!p) return { lines: [], total: 0 };

  const history = num(p.statistical_adjustment);
  const llm = obj(p.llm);
  const llmAmount = num(llm?.adjustment);
  const split = (history ?? 0) + (llmAmount ?? 0);
  const total = num(p.adjustment) ?? split;

  // Older records hold the total only. Show the split only when it really is
  // the split of what was applied.
  if ((history === null && llmAmount === null) || !near(split, total)) {
    if (total === 0 && p.total_actions == null) return { lines: [], total };
    const words = p.basis === 'no_history' && total !== 5
      ? { label: 'History adjustment', detail: '' }
      : historyWords(p);
    return { lines: [{ ...words, amount: signed(total) }], total };
  }

  const lines: RiskAdjustmentLine[] = [];
  if (history !== null) lines.push({ ...historyWords(p), amount: signed(history) });
  if (llm && llmAmount !== null) {
    lines.push({
      label: 'AI review of recent actions',
      detail: [text(llm.model), text(llm.reasoning)].filter(Boolean).join(': '),
      amount: signed(llmAmount),
    });
  }
  return { lines, total };
}

export function explainRiskBreakdown(breakdown: unknown): RiskExplanation | null {
  const b = obj(breakdown);
  const final = num(b?.final);
  if (!b || final === null) return null;

  const found = collectScores(b);
  const { lines: adjustments, total: adjustment } = collectAdjustments(b.predictive);
  const top = found.length > 0 ? Math.max(...found.map((s) => s.score)) : null;
  const start = num(b.effective) ?? top;
  const gaps: string[] = [];

  const scoresExplainStart = start !== null && top !== null && near(top, start);
  if (start !== null && !scoresExplainStart) {
    gaps.push(`DashClaw started from ${show(start)} here, but the highest score saved with it is ${top === null ? 'missing' : show(top)}. Where the ${show(start)} came from was not saved.`);
  }
  const scores = found.map((s) => ({ ...s, highest: scoresExplainStart && near(s.score, start) }));
  const tied = scores.filter((s) => s.highest).length > 1;

  const raw = start === null ? null : start + adjustment;
  if (start === null || raw === null || (!near(clamp(raw), final) && Math.round(clamp(raw)) !== final)) {
    gaps.push(
      raw === null
        ? `Only the final score of ${show(final)} was saved, not how it was reached.`
        : `The saved numbers come to ${show(Math.round(clamp(raw)))}, but the saved score is ${show(final)}. Part of how it was reached was not saved.`,
    );
    return { scores, tied, adjustments, how: '', held: null, final, gaps };
  }

  const held = raw > 100 ? 'capped at 100' : raw < 0 ? 'raised to 0' : near(clamp(raw), final) ? null : `rounded to ${show(final)}`;
  // One term per adjustment line that changed something, so every number in the
  // sum is also on screen.
  const terms = adjustments.filter((a) => a.amount !== '+0').map((a) => `${a.amount.slice(0, 1)} ${a.amount.slice(1)}`).join(' ');
  const how = terms !== ''
    ? `${show(start)} ${terms} = ${show(raw)}`
    : `${scores.length > 1 ? 'the highest score' : 'the starting score'}, with nothing added`;
  return { scores, tied, adjustments, how: held ? `${how}, ${held}` : how, held, final, gaps };
}

const SHORT_NAMES: Record<RiskScoreLine['key'], string> = {
  server: 'DashClaw',
  evidence: 'the call itself',
  template: 'risk template',
  agent: 'agent',
};

/**
 * The same explanation in a sentence or two, for the replay page: "Highest of
 * DashClaw 10, risk template 15, agent 10 is 15. No history yet: 15 + 5 = 20."
 * That page is made to be shared, so this names no template and quotes no
 * model output. It carries the scores and nothing else.
 */
export function summarizeRiskBreakdown(breakdown: unknown): string | null {
  const risk = explainRiskBreakdown(breakdown);
  if (!risk) return null;

  const sentences: string[] = [];
  const listed = risk.scores.map((s) => `${SHORT_NAMES[s.key]} ${show(s.score)}`).join(', ');
  const winner = risk.scores.find((s) => s.highest);
  if (listed) {
    if (risk.scores.length === 1) sentences.push(`Starting score: ${listed}.`);
    else sentences.push(winner ? `Highest of ${listed} is ${show(winner.score)}.` : `Scores: ${listed}.`);
  }

  const changed = risk.adjustments.filter((a) => a.amount !== '+0');
  if (risk.how && changed.length > 0) sentences.push(`${changed.map((a) => a.label).join(' and ')}: ${risk.how}.`);
  else if (risk.how) sentences.push(`Nothing added${risk.held ? `, ${risk.held}` : ''}.`);

  return [...sentences, ...risk.gaps].join(' ');
}
