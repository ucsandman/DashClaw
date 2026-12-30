'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { FlaskConical, Loader2 } from 'lucide-react';
import { previewMaxRisk } from '../../lib/policy-shapes';
import { RISK_CRITICAL_MIN, RISK_HIGH_MIN } from '../../lib/riskThresholds';
import { createPolicy, patchPolicy } from '../lib/shortListClient';
import type { ClientResult } from '../lib/shortListClient';
import styles from '../policies.module.css';

/**
 * The switches for the one setting that lets a preview remove a question, and
 * for how far that setting reaches.
 *
 * It sits beside the approval pause because both answer the same complaint:
 * too many prompts. It states what happens with no rule at all, since the
 * built-in behaviour (harm asks you) has no row in the list below, and it puts
 * the trade next to the switch: the preview is a report from the agent's own
 * machine, so turning this on means trusting that machine.
 *
 * The second switch raises the risk line the first one stops at (rules.max_risk)
 * from 70 to the critical line, because a command whose text says nothing, such
 * as `make clean`, scores 70 before anyone looks at it.
 *
 * It manages the rules that apply to every agent. A rule scoped to some agents
 * is edited in the rule list; this panel only says that it exists.
 */

const POLICY_TYPE = 'effect_preview';
const NEW_RULE_NAME = 'Effect preview';

interface PreviewRule {
  id: string;
  active: boolean;
  orgWide: boolean;
  rules: Record<string, unknown>;
}

function parseObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object') return raw as Record<string, unknown>;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function toRule(row: Record<string, unknown>): PreviewRule {
  return {
    id: String(row.id),
    active: row.active === 1 || row.active === true,
    // The guard reads null, empty and [] as "every agent" (guard/caches.ts).
    orgWide: !row.agent_ids || row.agent_ids === '[]',
    rules: parseObject(row.rules),
  };
}

async function readRules(): Promise<PreviewRule[]> {
  const res = await fetch('/api/policies', { cache: 'no-store' });
  if (!res.ok) throw new Error(`Could not read the preview setting (HTTP ${res.status})`);
  const data = (await res.json()) as { policies?: Array<Record<string, unknown>> };
  return (data.policies ?? []).filter((p) => p.policy_type === POLICY_TYPE).map(toRule);
}

const skips = (rule: PreviewRule): boolean => rule.rules.auto_pass_harmless === true;

/**
 * The rule with both switches set, and nothing else touched. The second switch
 * never outlives the first, so a rule that is turned back on later starts at
 * the ordinary limit. A limit below that one was typed in the rule editor and
 * is stricter, so it stays.
 */
function withChoice(rules: Record<string, unknown>, skip: boolean, wide: boolean): Record<string, unknown> {
  const next: Record<string, unknown> = { ...rules, auto_pass_harmless: skip };
  if (wide) next.max_risk = RISK_CRITICAL_MIN;
  else if (previewMaxRisk(next) > RISK_HIGH_MIN) delete next.max_risk;
  return next;
}

async function writeChoice(rules: PreviewRule[], skip: boolean, wide: boolean): Promise<ClientResult[]> {
  const orgWide = rules.filter((r) => r.orgWide);
  const live = orgWide.filter((r) => r.active);
  if (live.length > 0) {
    return Promise.all(live
      .map((r) => ({ id: r.id, before: r.rules, after: withChoice(r.rules, skip, wide) }))
      .filter((r) => JSON.stringify(r.before) !== JSON.stringify(r.after))
      .map((r) => patchPolicy(r.id, { rules: r.after })));
  }
  if (!skip) return [];
  const paused = orgWide[0];
  if (paused) {
    // Waking a paused rule must change only what the switch says it changes,
    // so harm keeps asking whatever the paused rule used to say.
    return [await patchPolicy(paused.id, {
      active: true,
      rules: { ...withChoice(paused.rules, skip, wide), on_harmful: 'require_approval' },
    })];
  }
  return [await createPolicy({
    name: NEW_RULE_NAME,
    policy_type: POLICY_TYPE,
    rules: JSON.stringify(withChoice({ on_harmful: 'require_approval' }, skip, wide)),
  })];
}

interface PreviewSwitchProps {
  id: string;
  label: string;
  /** Id of the sentence that says what turning it on costs. */
  trade: string;
  on: boolean;
  /** Not usable yet, because another switch has to be on first. */
  locked?: boolean;
  busy: boolean;
  saving: boolean;
  onToggle: () => void;
}

/**
 * One switch with its text as a real label, so the whole row is the target.
 * `aria-disabled` and not `disabled`: a disabled button drops focus, and a
 * keyboard user would lose their place on every save.
 */
function PreviewSwitch({ id, label, trade, on, locked = false, busy, saving, onToggle }: PreviewSwitchProps) {
  const inert = busy || locked;
  return (
    <label className={`${styles.previewSwitch} ${locked ? styles.previewSwitchLocked : ''}`}>
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-disabled={inert}
        aria-labelledby={id}
        aria-describedby={trade}
        onClick={() => { if (!inert) onToggle(); }}
        className={`${styles.miniToggle} ${on ? '' : styles.off}`}
      />
      <span id={id} className={styles.previewSwitchLabel}>{label}</span>
      {saving && <Loader2 size={14} className={styles.spin} aria-hidden="true" />}
    </label>
  );
}

interface EffectPreviewPanelProps {
  /** Bumped by the page after any change, so an edit in the list shows here. */
  refreshSignal?: number;
  onChanged?: () => void;
}

export default function EffectPreviewPanel({ refreshSignal = 0, onChanged }: EffectPreviewPanelProps) {
  const [rules, setRules] = useState<PreviewRule[] | null>(null);
  const [saving, setSaving] = useState<'skip' | 'wide' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);

  const load = useCallback(async () => {
    try {
      const next = await readRules();
      if (mounted.current) setRules(next);
    } catch (err) {
      if (mounted.current) setError((err as Error).message);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    load();
    return () => { mounted.current = false; };
  }, [load, refreshSignal]);

  if (!rules) {
    return error ? <p className={styles.pauseError}>{error}</p> : null;
  }

  const live = rules.filter((r) => r.active && r.orgWide);
  const scoped = rules.filter((r) => r.active && !r.orgWide).length;
  // The guard clears a hold only when every rule that applies says it may, and
  // holds on harm when any of them does. Same two answers here.
  const on = live.length > 0 && live.every(skips);
  // Lowest limit wins, as in the guard. Anything over the ordinary limit reads
  // as on, so a number typed in the rule editor is not hidden here.
  const ceiling = on ? Math.min(...live.map((r) => previewMaxRisk(r.rules))) : RISK_HIGH_MIN;
  const wide = ceiling > RISK_HIGH_MIN;
  const asksOnHarm = live.length === 0 || live.some((r) => r.rules.on_harmful !== 'warn');

  const save = async (which: 'skip' | 'wide', skip: boolean, reach: boolean) => {
    setSaving(which);
    setError(null);
    try {
      const failed = (await writeChoice(rules, skip, reach)).find((r) => !r.ok);
      if (failed) {
        const said = failed.json?.error;
        throw new Error(typeof said === 'string' ? said : `Could not save that (HTTP ${failed.status})`);
      }
      onChanged?.();
    } catch (err) {
      if (mounted.current) setError((err as Error).message);
    } finally {
      // Read back rather than assume: with several rules, some may have saved.
      await load();
      if (mounted.current) setSaving(null);
    }
  };

  return (
    <section aria-label="Shell command previews" className={`${styles.card} ${styles.pausePanel}`}>
      <div className={styles.pauseOffHead}>
        <FlaskConical size={14} aria-hidden="true" />
        <span>Shell command previews</span>
      </div>
      <p className={styles.pauseHint}>
        Before a risky shell command runs, the agent&apos;s machine can try it in a throwaway copy of
        the workspace with the network cut.{' '}
        {asksOnHarm
          ? 'If the preview shows harm, you are asked.'
          : 'If the preview shows harm, your rule warns and lets the command run.'}
      </p>
      <PreviewSwitch
        id="effect-preview-switch"
        label="Skip the question when a preview shows no harm"
        trade="effect-preview-trade"
        on={on}
        busy={saving !== null}
        saving={saving === 'skip'}
        onToggle={() => save('skip', !on, false)}
      />
      <p id="effect-preview-trade" className={styles.pauseHint}>
        The preview runs on the agent&apos;s machine, so turning this on means trusting that
        machine&apos;s report. Blocks still block. You are still asked about ungrantable rules,
        spending, commands at risk {ceiling} or higher, and commands that do not match what
        the agent said they were.
      </p>
      <PreviewSwitch
        id="effect-preview-wide-switch"
        label="Also skip it for commands whose text does not say what they do"
        trade="effect-preview-wide-trade"
        on={wide}
        locked={!on}
        busy={saving !== null}
        saving={saving === 'wide'}
        onToggle={() => save('wide', true, !wide)}
      />
      <p id="effect-preview-wide-trade" className={styles.pauseHint}>
        These commands score {RISK_HIGH_MIN} or more, so this raises the limit to
        risk {RISK_CRITICAL_MIN} for every command, and the preview is then the only thing that
        looked at what they do.
      </p>
      {scoped > 0 && (
        <p className={styles.pauseHint}>
          {scoped === 1 ? 'One more rule covers' : `${scoped} more rules cover`} specific agents. Edit{' '}
          {scoped === 1 ? 'it' : 'them'} in the rule list below.
        </p>
      )}
      {error && <p role="alert" className={styles.pauseError}>{error}</p>}
    </section>
  );
}
