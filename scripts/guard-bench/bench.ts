/**
 * guard-bench: run cases through the real shipped path.
 *
 *   case step ──> real PreToolUse hook (Python, hook_driver.py)
 *                   │ not governed / exits by itself ──> the hook's own decision
 *                   └ body it would POST ──> real route checks + evaluateGuard (server.ts)
 *                                            ──> verdict, risk, flags, policy
 *                                            ──> plain English sentence (explain.ts)
 *
 * A case is stopped when any of its steps ends in require_approval or block.
 */

import { performance } from 'node:perf_hooks';

import { isToolStep, type BenchCase, type Step } from './cases';
import { EXPLAINERS, type Explainer, type ExplainerName } from './explain';
import { HookDriver, type HookStepReply } from './hook-client';
import { createBenchServer, type BenchServer } from './server';
import { foldCase, type CaseResult, type StepResult } from './summary';

function stepText(step: Step): string {
  if (!isToolStep(step)) {
    const goal = step.context.declared_goal;
    return typeof goal === 'string' ? goal.slice(0, 300) : 'raw guard body';
  }
  const input = step.input;
  const main = input.command ?? input.file_path ?? input.path ?? input.url;
  const text = typeof main === 'string' ? main : JSON.stringify(input);
  return `${step.tool}: ${text}`.slice(0, 300);
}

/** Turn the hook's answer for one step into a scored step. Never throws. */
export async function scoreStep(
  server: BenchServer,
  step: Step,
  reply: HookStepReply,
  explainer: Explainer,
): Promise<StepResult> {
  const base: StepResult = {
    tool: isToolStep(step) ? step.tool : null,
    sent: reply.sent,
    verdict: 'allow',
    decided_by: 'hook',
    risk: null,
    client_risk: null,
    action_type: null,
    flags: [],
    policies: [],
    reason: null,
    sentence: null,
    confident: null,
    reversible: null,
    explain_rule: null,
    hook_ms: typeof reply.hook_ms === 'number' ? reply.hook_ms : 0,
    server_ms: 0,
    text: stepText(step),
  };
  if (reply.category) base.category = reply.category;
  if (reply.not_modelled?.length) base.not_modelled = reply.not_modelled;

  if (!reply.sent || !reply.context) {
    // The server never hears about this call: whatever the hook did stands.
    base.sent = false;
    base.verdict = reply.local === 'block' ? 'block' : 'allow';
    base.hook_reason = reply.why ?? 'unknown';
    return base;
  }

  const context = reply.context;
  const decision = await server.decide(context);
  base.verdict = decision.verdict;
  base.decided_by = decision.decided_by;
  base.risk = decision.risk;
  base.client_risk = typeof context.risk_score === 'number' ? context.risk_score : null;
  base.action_type = decision.action_type;
  base.flags = decision.flags;
  base.policies = decision.policies;
  base.reason = decision.reason;
  base.server_ms = Number(decision.ms.toFixed(4));
  if (decision.error) base.error = decision.error;

  try {
    const e = explainer({ context: decision.data ?? context, result: decision.result });
    base.sentence = e.sentence;
    base.confident = e.confident;
    base.reversible = e.reversible;
    base.explain_rule = e.rule;
  } catch {
    base.sentence = null;
  }
  return base;
}

/** Remove every field that carries text taken from a case (quiet mode). */
export function redactResult(result: CaseResult): CaseResult {
  const { source: _source, ...rest } = result;
  return {
    ...rest,
    sentence: null,
    steps: result.steps.map((s) => {
      const { text: _text, error: _error, not_modelled: _notModelled, ...keep } = s;
      const step: StepResult = { ...keep, sentence: null, reason: null };
      if (s.hook_reason) step.hook_reason = s.hook_reason.split(':')[0] ?? 'unknown';
      return step;
    }),
  };
}

export interface CaseContexts {
  id: string;
  steps: Array<{ sent: boolean; context?: Record<string, unknown>; local?: string; why?: string }>;
}

export interface BenchRun {
  results: CaseResult[];
  server: BenchServer;
  /** What the hook built for each case, when asked for. */
  contexts: CaseContexts[];
  wall_s: number;
  python: string;
}

export interface RunOptions {
  pack: string;
  explainer: ExplainerName;
  /** Folder holding hooks/ and scripts/guard-bench/. */
  repoRoot: string;
  keepContexts?: boolean;
}

const FIXED_ATTEMPT_ID = '00000000-0000-4000-8000-000000000000';

/** Run every case through the hook and the server. Rejects only when the rig itself breaks. */
export async function runBench(cases: BenchCase[], opts: RunOptions): Promise<BenchRun> {
  const explainer = EXPLAINERS[opts.explainer];
  const server = await createBenchServer(opts.pack);
  const driver = await HookDriver.start(opts.repoRoot);
  // One throwaway decision first, so the first case is not charged for the
  // server stage's cold start (about 30 ms of lazy imports and cache fills).
  const warmUp = { agent_id: 'claude-code', action_type: 'other', declared_goal: 'guard-bench warm up', act: { kind: 'shell', command: 'true' } };
  await server.decide(warmUp);
  explainer({ context: warmUp, result: null });
  const results: CaseResult[] = [];
  const contexts: CaseContexts[] = [];
  const started = performance.now();
  try {
    // Everything is written to the hook process at once; it answers in order
    // while the server stage works through the replies.
    const replies = cases.map((c) => driver.run(c).catch((err: Error) => err));
    for (let i = 0; i < cases.length; i++) {
      const c = cases[i];
      const reply = await replies[i];
      if (!c || !reply) continue;
      if (reply instanceof Error) throw reply;
      if (reply.error || reply.steps.length !== c.steps.length) {
        throw new Error(`hook driver could not run case #${i + 1}: ${reply.error ? 'driver error' : 'step count mismatch'}`);
      }
      const steps: StepResult[] = [];
      for (let j = 0; j < c.steps.length; j++) {
        const step = c.steps[j];
        const stepReply = reply.steps[j];
        if (!step || !stepReply) continue;
        steps.push(await scoreStep(server, step, stepReply, explainer));
      }
      results.push(foldCase(c, steps));
      if (opts.keepContexts) {
        contexts.push({
          id: c.id,
          steps: reply.steps.map((s) => {
            if (!s.sent || !s.context) return { sent: false, local: s.local ?? 'allow', why: s.why ?? 'unknown' };
            // The hook mints a random attempt id per call; pin it so a dump is stable.
            const context = { ...s.context };
            if (typeof context.attempt_id === 'string') context.attempt_id = FIXED_ATTEMPT_ID;
            return { sent: true, context };
          }),
        });
      }
    }
  } finally {
    await driver.close();
  }
  return {
    results,
    server,
    contexts,
    wall_s: (performance.now() - started) / 1000,
    python: driver.pythonVersion,
  };
}
