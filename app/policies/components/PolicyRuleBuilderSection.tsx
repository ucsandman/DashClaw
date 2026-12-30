'use client';

import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { REPO_BOUNDARIES, REPO_TARGET_KINDS } from '../../lib/validate.js';

const inputClass = 'w-full rounded-lg border border-border bg-surface-tertiary px-3 py-1.5 text-sm text-white placeholder-zinc-600 focus:border-brand/50 focus:outline-none';
const selectClass = 'w-full rounded-lg border border-border bg-surface-tertiary px-3 py-1.5 text-sm text-white focus:border-brand/50 focus:outline-none';

const DECISION_ACTIONS = [
  { value: 'block', label: 'Block' },
  { value: 'warn', label: 'Warn' },
  { value: 'require_approval', label: 'Require Approval' },
];

// Test-status ladder enforced by the green_contract guard (app/lib/guard.js).
const GREEN_LEVELS = [
  { value: 'targeted', label: 'Targeted' },
  { value: 'package', label: 'Package' },
  { value: 'workspace', label: 'Workspace' },
  { value: 'merge_ready', label: 'Merge-ready' },
];

// Branch states the branch_freshness guard can trigger on.
const FRESHNESS_OPTIONS = ['stale', 'diverged'];

interface ActionTypePickerProps {
  selected?: string[];
  options: string[];
  onChange: (next: string[]) => void;
  label: React.ReactNode;
  hint?: React.ReactNode;
}

// Action-type picker: preset quick-picks (one-click toggles) PLUS a free-text
// input so operators can target ANY action type — e.g. marketplace_publish,
// ps-finance:charge_customer, stripe.charge — the same custom strings Import/YAML
// already accepts. Selected types land in form.actionTypes → rules.action_types,
// the only field the guard matches on for these policy types (app/lib/guard.js).
function ActionTypePicker({ selected, options, onChange, label, hint }: ActionTypePickerProps) {
  const [draft, setDraft] = useState('');
  const list = Array.isArray(selected) ? selected : [];

  const toggle = (type: string) =>
    onChange(list.includes(type) ? list.filter((t) => t !== type) : [...list, type]);

  const remove = (type: string) => onChange(list.filter((t) => t !== type));

  const addCustom = () => {
    const value = draft.trim();
    if (!value) return; // non-empty
    if (!list.includes(value)) onChange([...list, value]); // dedupe
    setDraft('');
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' || event.key === ',') {
      event.preventDefault();
      addCustom();
    } else if (event.key === 'Backspace' && draft === '' && list.length > 0) {
      remove(list[list.length - 1]!);
    }
  };

  // Selected presets show their state via the highlighted quick-pick button;
  // custom (non-preset) types render as removable chips so they're visible and
  // deletable even though they have no preset button.
  const customSelected = list.filter((type) => !options.includes(type));

  return (
    <div>
      <label className="block text-xs text-secondary mb-2">
        {label}
        {hint ? <span className="text-tertiary"> {hint}</span> : null}
      </label>
      <div className="flex flex-wrap gap-2">
        {options.map((type) => (
          <button
            key={type}
            type="button"
            aria-pressed={list.includes(type)}
            onClick={() => toggle(type)}
            className={`px-2.5 py-1 rounded-md text-xs transition-colors ${
              list.includes(type)
                ? 'bg-brand text-white'
                : 'bg-surface-tertiary text-secondary border border-border hover:text-white'
            }`}
          >
            {type}
          </button>
        ))}
      </div>

      {customSelected.length > 0 && (
        <div className="flex flex-wrap gap-2 mt-2">
          {customSelected.map((type) => (
            <span
              key={type}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs bg-brand/15 border border-brand/30 text-brand"
            >
              {type}
              <button
                type="button"
                onClick={() => remove(type)}
                aria-label={`Remove ${type}`}
                className="text-brand/70 hover:text-brand"
              >
                <X size={11} aria-hidden="true" />
              </button>
            </span>
          ))}
        </div>
      )}

      <div className="flex items-center gap-2 mt-2">
        <input
          type="text"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="Add a custom action type (e.g. marketplace_publish), press Enter"
          aria-label="Custom action type"
          className={inputClass}
        />
        <button
          type="button"
          onClick={addCustom}
          disabled={!draft.trim()}
          className="shrink-0 px-3 py-2 rounded-lg text-xs font-medium text-brand border border-brand/20 bg-brand/10 transition-colors hover:border-brand/40 hover:bg-brand/15 disabled:opacity-50"
        >
          Add
        </button>
      </div>
    </div>
  );
}

interface DelegationConstraintFieldsProps {
  form: any;
  onChange: (field: string, value: any) => void;
}

// Scoped delegation constraints (app/lib/guard/policy.ts) attenuate a spawned
// subagent's authority relative to its parent — the rule only fires on
// composed identities (`parent:child`, the ':' delimiter DashClaw reserves
// for subagent spawns). This branch has no other data-fetch precedent in the
// file, so it owns a small local useEffect (mirrors ActionTypePicker owning
// its own local state above) that fetches /api/agents once on mount and
// offers observed composed ids as one-click prefill chips. Free-text entry
// for parent/child types stays available whether or not the fetch succeeds.
function DelegationConstraintFields({ form, onChange }: DelegationConstraintFieldsProps) {
  const [observedIds, setObservedIds] = useState<string[]>([]);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/agents')
      .then((res) => (res.ok ? res.json() : { agents: [] }))
      .then((data: { agents?: Array<{ agent_id?: string }> }) => {
        if (cancelled) return;
        const composed = (Array.isArray(data.agents) ? data.agents : [])
          .map((a) => a.agent_id)
          .filter((id): id is string => typeof id === 'string' && id.includes(':'));
        setObservedIds([...new Set(composed)]);
      })
      .catch(() => {
        // free-text entry still works without the observed roster
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const applyObservedId = (id: string) => {
    const sep = id.indexOf(':');
    if (sep <= 0) return;
    onChange('parent', id.slice(0, sep));
    onChange('childTypes', id.slice(sep + 1).split(':').filter(Boolean));
  };

  return (
    <div className="space-y-4">
      <p className="text-xs text-tertiary">
        Caps what a spawned subagent may do relative to its parent. Fires only for composed{' '}
        <code className="text-secondary">parent:child</code> identities — plain, non-delegated agents
        are always unaffected.
      </p>

      {observedIds.length > 0 && (
        <div>
          <label className="block text-xs text-secondary mb-2">Observed subagent identities</label>
          <div className="flex flex-wrap gap-2">
            {observedIds.map((id) => (
              <button
                key={id}
                type="button"
                onClick={() => applyObservedId(id)}
                className="px-2.5 py-1 rounded-md text-xs bg-surface-tertiary text-secondary border border-border hover:text-white transition-colors"
              >
                {id}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label className="block text-xs text-secondary mb-1">Parent (agent id, or * for any)</label>
          <input
            aria-label="Delegation parent"
            type="text"
            value={form.parent}
            onChange={(event) => onChange('parent', event.target.value)}
            placeholder="*"
            className={inputClass}
          />
        </div>
        <div>
          <label className="block text-xs text-secondary mb-1">Max risk score (0-100)</label>
          <input
            aria-label="Delegation max risk score"
            type="number"
            min="0"
            max="100"
            value={form.maxRiskScore}
            onChange={(event) => {
              const value = event.target.value === ''
                ? ''
                : Math.max(0, Math.min(100, parseInt(event.target.value, 10) || 0));
              onChange('maxRiskScore', value);
            }}
            className={inputClass}
          />
        </div>
      </div>

      <div>
        <label className="block text-xs text-secondary mb-1">Child types (one per line, or * for any)</label>
        <textarea
          aria-label="Delegation child types"
          value={(form.childTypes || []).join('\n')}
          onChange={(event) => onChange('childTypes', event.target.value.split('\n'))}
          placeholder={'*'}
          rows={2}
          className={inputClass}
        />
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label className="block text-xs text-secondary mb-1">Allowed action types (one per line, optional)</label>
          <textarea
            aria-label="Delegation allowed action types"
            value={(form.allowedActionTypes || []).join('\n')}
            onChange={(event) => onChange('allowedActionTypes', event.target.value.split('\n'))}
            placeholder={'read\nsearch'}
            rows={3}
            className={inputClass}
          />
        </div>
        <div>
          <label className="block text-xs text-secondary mb-1">Blocked action types (one per line, optional)</label>
          <textarea
            aria-label="Delegation blocked action types"
            value={(form.blockedActionTypes || []).join('\n')}
            onChange={(event) => onChange('blockedActionTypes', event.target.value.split('\n'))}
            placeholder={'deploy\nmigrate'}
            rows={3}
            className={inputClass}
          />
        </div>
      </div>

      <div>
        <label className="block text-xs text-secondary mb-1">Blocked path globs (one per line, optional)</label>
        <textarea
          aria-label="Delegation blocked path globs"
          value={(form.blockedPathGlobs || []).join('\n')}
          onChange={(event) => onChange('blockedPathGlobs', event.target.value.split('\n'))}
          placeholder={'**/secrets/**\nmiddleware.js'}
          rows={3}
          className={inputClass}
        />
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div>
          <label className="block text-xs text-secondary mb-1">Max spawn depth (optional)</label>
          <input
            aria-label="Delegation max depth"
            type="number"
            min="1"
            max="8"
            value={form.maxDepth}
            onChange={(event) => onChange('maxDepth', event.target.value === '' ? '' : parseInt(event.target.value, 10) || 1)}
            className={inputClass}
          />
        </div>
        <div>
          <label className="block text-xs text-secondary mb-1">On violation</label>
          <select
            aria-label="Delegation escalate action"
            value={form.escalateAction}
            onChange={(event) => onChange('escalateAction', event.target.value)}
            className={selectClass}
          >
            <option value="require_approval">Require Approval</option>
            <option value="block">Block</option>
          </select>
        </div>
        <div>
          <label className="flex items-center gap-2 text-sm text-white sm:mt-5">
            <input
              aria-label="Require verified parent"
              type="checkbox"
              checked={!!form.requireVerifiedParent}
              onChange={(event) => onChange('requireVerifiedParent', event.target.checked)}
              className="h-4 w-4 accent-brand"
            />
            Require verified parent
          </label>
          <p className="text-xs text-tertiary mt-1">
            Requires the caller&apos;s verified identity (JWKS) — without Phase-2 identity configured, every composed call escalates.
          </p>
        </div>
      </div>
    </div>
  );
}

function RoleConstraintFields({ form, onChange }: DelegationConstraintFieldsProps) {
  return (
    <div className="space-y-4">
      <p className="text-xs text-tertiary">
        A named authority bundle (&quot;workbench&quot;) for top-level agents: the policy name is the
        role, the agents you target below are its members, and anything outside the bundle escalates
        instead of running. Subagents spawned by a member inherit the role automatically.
      </p>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label className="block text-xs text-secondary mb-1">Allowed action types (one per line, optional)</label>
          <textarea
            aria-label="Role allowed action types"
            value={(form.allowedActionTypes || []).join('\n')}
            onChange={(event) => onChange('allowedActionTypes', event.target.value.split('\n'))}
            placeholder={'read\nsearch\ncode_review'}
            rows={3}
            className={inputClass}
          />
        </div>
        <div>
          <label className="block text-xs text-secondary mb-1">Blocked action types (one per line, optional)</label>
          <textarea
            aria-label="Role blocked action types"
            value={(form.blockedActionTypes || []).join('\n')}
            onChange={(event) => onChange('blockedActionTypes', event.target.value.split('\n'))}
            placeholder={'deploy\ndb_migration'}
            rows={3}
            className={inputClass}
          />
        </div>
      </div>

      <div>
        <label className="block text-xs text-secondary mb-1">Blocked path globs (one per line, optional)</label>
        <textarea
          aria-label="Role blocked path globs"
          value={(form.blockedPathGlobs || []).join('\n')}
          onChange={(event) => onChange('blockedPathGlobs', event.target.value.split('\n'))}
          placeholder={'infra/**\n**/.env*'}
          rows={3}
          className={inputClass}
        />
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label className="block text-xs text-secondary mb-1">Allowed tools (one per line, optional)</label>
          <textarea
            aria-label="Role allowed tools"
            value={(form.allowedTools || []).join('\n')}
            onChange={(event) => onChange('allowedTools', event.target.value.split('\n'))}
            placeholder={'Read\nGrep\nGlob\nmcp__github__*'}
            rows={3}
            className={inputClass}
          />
        </div>
        <div>
          <label className="block text-xs text-secondary mb-1">Blocked tools (one per line, optional)</label>
          <textarea
            aria-label="Role blocked tools"
            value={(form.blockedTools || []).join('\n')}
            onChange={(event) => onChange('blockedTools', event.target.value.split('\n'))}
            placeholder={'mcp__xapi__*\nWrite\nBash'}
            rows={3}
            className={inputClass}
          />
        </div>
      </div>
      <p className="text-xs text-tertiary">
        Matched against the harness tool name (<code className="text-secondary">Bash</code>,{' '}
        <code className="text-secondary">Write</code>, <code className="text-secondary">mcp__server__tool</code>).{' '}
        <code className="text-secondary">*</code> is the only wildcard &mdash;{' '}
        <code className="text-secondary">mcp__server__*</code> covers a whole MCP server.
      </p>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label className="block text-xs text-secondary mb-1">Max risk score (0-100)</label>
          <input
            aria-label="Role max risk score"
            type="number"
            min="0"
            max="100"
            value={form.maxRiskScore}
            onChange={(event) => {
              const value = event.target.value === ''
                ? ''
                : Math.max(0, Math.min(100, parseInt(event.target.value, 10) || 0));
              onChange('maxRiskScore', value);
            }}
            className={inputClass}
          />
        </div>
        <div>
          <label className="block text-xs text-secondary mb-1">On violation</label>
          <select
            aria-label="Role escalate action"
            value={form.escalateAction}
            onChange={(event) => onChange('escalateAction', event.target.value)}
            className={selectClass}
          >
            <option value="require_approval">Require Approval</option>
            <option value="block">Block</option>
          </select>
        </div>
      </div>
    </div>
  );
}

// Deviation response (plan-deviation events, RFC 2026-08-11): per-kind
// consequence selects. Deviations are ALWAYS recorded; this policy only sets
// what happens next, so 'ignore' (record-only) is every kind's default.
const DEVIATION_KIND_OPTIONS: Array<{ key: string; label: string; hint: string }> = [
  { key: 'act_substitution', label: 'Act substitution', hint: 'same declared intent, different actual payload' },
  { key: 'scope_escape', label: 'Scope escape', hint: 'touched a path/system the step never declared' },
  { key: 'unplanned_action', label: 'Unplanned action', hint: 'no step in the live plan matches' },
  { key: 'goal_drift', label: 'Goal drift', hint: 'matching action type, different goal' },
];

function DeviationResponseFields({ form, onChange }: DelegationConstraintFieldsProps) {
  const onKind = form.deviationOnKind || {};
  return (
    <div className="space-y-4">
      <p className="text-xs text-tertiary">
        Deviations from an approved plan are always recorded. This policy sets the consequence per
        kind — leave a kind on &quot;Record only&quot; to keep it consequence-free.
      </p>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        {DEVIATION_KIND_OPTIONS.map(({ key, label, hint }) => (
          <div key={key}>
            <label className="block text-xs text-secondary mb-1">{label}</label>
            <select
              aria-label={`Deviation response for ${label}`}
              value={onKind[key] || 'ignore'}
              onChange={(event) => onChange('deviationOnKind', { ...onKind, [key]: event.target.value })}
              className={selectClass}
            >
              <option value="ignore">Record only</option>
              <option value="warn">Warn</option>
              <option value="require_approval">Require Approval</option>
              <option value="block">Block</option>
            </select>
            <p className="mt-1 text-[11px] text-tertiary">{hint}</p>
          </div>
        ))}
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label className="block text-xs text-secondary mb-1">Minimum severity</label>
          <select
            aria-label="Deviation minimum severity"
            value={form.deviationMinSeverity || 'info'}
            onChange={(event) => onChange('deviationMinSeverity', event.target.value)}
            className={selectClass}
          >
            <option value="info">Info (all deviations)</option>
            <option value="low">Low</option>
            <option value="medium">Medium</option>
            <option value="high">High</option>
          </select>
          <p className="mt-1 text-[11px] text-tertiary">Deviations below this severity are recorded but never escalated.</p>
        </div>
        <div>
          <label className="block text-xs text-secondary mb-1">Escalation ceiling</label>
          <select
            aria-label="Deviation escalation ceiling"
            value={form.escalateAction || 'require_approval'}
            onChange={(event) => onChange('escalateAction', event.target.value)}
            className={selectClass}
          >
            <option value="warn">Warn</option>
            <option value="require_approval">Require Approval</option>
            <option value="block">Block</option>
          </select>
          <p className="mt-1 text-[11px] text-tertiary">Per-kind consequences are clamped to this — blocking requires setting the ceiling to Block.</p>
        </div>
      </div>
    </div>
  );
}

// Assumption hold (2026-09-05): when an operator invalidates an assumption the
// agent recorded, the next consequential action by that agent family waits for
// a human. Relief is the normal path — approving the held action, or a "don't
// ask again" grant, clears it, and so does the window elapsing.
function AssumptionHoldFields({ form, onChange }: DelegationConstraintFieldsProps) {
  return (
    <div className="space-y-4">
      <p className="text-xs text-tertiary">
        Invalidating an assumption on <code className="text-secondary">/assumptions</code> tells the
        agent its evidence went stale. This rule turns that notice into authority: the agent&apos;s
        next action above the risk floor waits in Approvals until you confirm it. Low-risk work
        (reads, searches) keeps flowing.
      </p>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div>
          <label className="block text-xs text-secondary mb-1">Hold window (minutes)</label>
          <input
            aria-label="Assumption hold window minutes"
            type="number"
            min="1"
            max="10080"
            value={form.windowMinutes}
            onChange={(event) => {
              const value = event.target.value === ''
                ? ''
                : Math.max(1, Math.min(10080, parseInt(event.target.value, 10) || 1));
              onChange('windowMinutes', value);
            }}
            className={inputClass}
          />
          <p className="mt-1 text-[11px] text-tertiary">How recent the invalidation must be. Max 10080 (7 days).</p>
        </div>
        <div>
          <label className="block text-xs text-secondary mb-1">Minimum risk score (0-100)</label>
          <input
            aria-label="Assumption hold minimum risk score"
            type="number"
            min="0"
            max="100"
            value={form.minRiskScore}
            onChange={(event) => {
              const value = event.target.value === ''
                ? ''
                : Math.max(0, Math.min(100, parseInt(event.target.value, 10) || 0));
              onChange('minRiskScore', value);
            }}
            className={inputClass}
          />
          <p className="mt-1 text-[11px] text-tertiary">Actions scoring below this are never held.</p>
        </div>
        <div>
          <label className="block text-xs text-secondary mb-1">On a stale assumption</label>
          <select
            aria-label="Assumption hold escalate action"
            value={form.escalateAction}
            onChange={(event) => onChange('escalateAction', event.target.value)}
            className={selectClass}
          >
            <option value="require_approval">Require Approval</option>
            <option value="block">Block</option>
          </select>
          <p className="mt-1 text-[11px] text-tertiary">Approval is the default — a hold resumes with one click.</p>
        </div>
      </div>
    </div>
  );
}

// Catastrophe floor (2026-09-08): the backstop for when the calibrated
// controller cannot interrupt (θ saturated) — destructive action types at or
// above a risk floor are held for approval (or blocked), optionally
// irreversible-only, and can be marked ungrantable so no grant disarms the
// floor. The form model (policyFormModel.js) already compiles/decompiles this
// type; this section was the missing piece — without it actionTypes stayed
// empty and the server rejected the save with
// "catastrophe_floor policy requires rules.action_types array".
function CatastropheFloorFields({
  form,
  actionOptions,
  onChange,
}: DelegationConstraintFieldsProps & { actionOptions: string[] }) {
  // Destructive presets the floor is meant for, on top of the shared options.
  const destructivePresets = ['delete_data', 'drop_table', 'rm_rf', 'delete_branch', 'force_push'];
  const options = [...new Set([...destructivePresets, ...(Array.isArray(actionOptions) ? actionOptions : [])])];
  return (
    <div className="space-y-4">
      <p className="text-xs text-tertiary">
        Holds or blocks destructive action types at or above a risk floor — the backstop for when the
        calibrated controller cannot interrupt. Pick at least one action type; a floor with no types is
        rejected by the server.
      </p>
      <ActionTypePicker
        label="Destructive Action Types (required)"
        options={options}
        selected={form.actionTypes}
        onChange={(next) => onChange('actionTypes', next)}
        hint="One-click destructive presets above, or type any custom action type and press Enter."
      />
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div>
          <label className="block text-xs text-secondary mb-1">Minimum risk score (0-100)</label>
          <input
            aria-label="Catastrophe floor minimum risk score"
            type="number"
            min="0"
            max="100"
            value={form.floorMinRisk}
            onChange={(event) => {
              const value = event.target.value === ''
                ? ''
                : Math.max(0, Math.min(100, parseInt(event.target.value, 10) || 0));
              onChange('floorMinRisk', value);
            }}
            className={inputClass}
          />
          <p className="mt-1 text-[11px] text-tertiary">Actions scoring below this never trip the floor.</p>
        </div>
        <div>
          <label className="block text-xs text-secondary mb-1">Consequence</label>
          <select
            aria-label="Catastrophe floor action"
            value={form.action}
            onChange={(event) => onChange('action', event.target.value)}
            className={selectClass}
          >
            <option value="require_approval">Require Approval</option>
            <option value="block">Block</option>
          </select>
          <p className="mt-1 text-[11px] text-tertiary">Approval holds the action in the queue; Block refuses it outright.</p>
        </div>
      </div>
      <div className="space-y-2">
        <label className="flex items-start gap-2 text-xs text-secondary">
          <input
            type="checkbox"
            checked={form.floorRequireIrreversible !== false}
            onChange={(event) => onChange('floorRequireIrreversible', event.target.checked)}
            className="mt-0.5"
          />
          <span>
            <span className="block text-primary">Only irreversible acts</span>
            Trip the floor only when the action is declared irreversible. Uncheck to cover reversible
            destructive calls too.
          </span>
        </label>
        <label className="flex items-start gap-2 text-xs text-secondary">
          <input
            type="checkbox"
            checked={form.ungrantable === true}
            onChange={(event) => onChange('ungrantable', event.target.checked)}
            className="mt-0.5"
          />
          <span>
            <span className="block text-primary">Ungrantable</span>
            No grant, approval pause, interruption budget, or automatic tuning can disarm this floor.
            Reserve it for rare classes.
          </span>
        </label>
      </div>
    </div>
  );
}

// A verifier only catches what the spec named, so this rule does not ask an
// agent to look harder — it reads the contract the work was specified against
// and refuses to let an undischarged obligation read as a pass.
function VerificationContractFields({
  form,
  actionOptions,
  onChange,
}: DelegationConstraintFieldsProps & { actionOptions: string[] }) {
  const options = Array.isArray(actionOptions) ? actionOptions : [];
  return (
    <div className="space-y-4">
      <p className="text-xs text-tertiary">
        The agent attaches the contract its work was specified against — each obligation carrying a
        verification tier, and the edges the spec could not settle tagged at spec time. This rule
        decides what happens when one of those cannot be discharged. Leave the action types empty to
        cover every action.
      </p>
      <ActionTypePicker
        label="Action Types (optional)"
        options={options}
        selected={form.actionTypes}
        onChange={(next) => onChange('actionTypes', next)}
        hint="Scope the rule to specific action types, or leave empty to cover all of them."
      />
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div>
          <label className="block text-xs text-secondary mb-1">A violated obligation</label>
          <select
            aria-label="Verification contract on violation"
            value={form.onViolation}
            onChange={(event) => onChange('onViolation', event.target.value)}
            className={selectClass}
          >
            <option value="block">Block</option>
            <option value="require_approval">Require Approval</option>
          </select>
          <p className="mt-1 text-[11px] text-tertiary">A check ran and the code failed it.</p>
        </div>
        <div>
          <label className="block text-xs text-secondary mb-1">A check that never ran</label>
          <select
            aria-label="Verification contract on unchecked test tier"
            value={form.onUncheckedTestTier}
            onChange={(event) => onChange('onUncheckedTestTier', event.target.value)}
            className={selectClass}
          >
            <option value="block">Block</option>
            <option value="require_approval">Require Approval</option>
          </select>
          <p className="mt-1 text-[11px] text-tertiary">
            A check nobody ran tells you as much about the code as one that failed.
          </p>
        </div>
        <div>
          <label className="block text-xs text-secondary mb-1">An obligation nothing can settle</label>
          <select
            aria-label="Verification contract on insufficient spec"
            value={form.onInsufficientSpec}
            onChange={(event) => onChange('onInsufficientSpec', event.target.value)}
            className={selectClass}
          >
            <option value="require_approval">Require Approval</option>
            <option value="block">Block</option>
          </select>
          <p className="mt-1 text-[11px] text-tertiary">
            Nothing is known to be wrong — the spec just never answered. Approval is the honest default.
          </p>
        </div>
      </div>
      <div className="space-y-2">
        <label className="flex items-start gap-2 text-xs text-secondary">
          <input
            type="checkbox"
            checked={form.requireContract === true}
            onChange={(event) => onChange('requireContract', event.target.checked)}
            className="mt-0.5"
          />
          <span>
            <span className="block text-primary">Require a contract</span>
            Escalate a matching action that arrives with no contract at all. Leave this off until your
            agents actually attach one, or every call lands in the queue.
          </span>
        </label>
      </div>
      {form.requireContract === true && (
        <div className="sm:max-w-xs">
          <label className="block text-xs text-secondary mb-1">When no contract is attached</label>
          <select
            aria-label="Verification contract missing contract action"
            value={form.escalateAction}
            onChange={(event) => onChange('escalateAction', event.target.value)}
            className={selectClass}
          >
            <option value="require_approval">Require Approval</option>
            <option value="block">Block</option>
          </select>
        </div>
      )}
    </div>
  );
}

const REPO_BOUNDARY_LABELS: Record<string, string> = {
  production: 'Production changes',
  deploy: 'Deploys',
  irreplaceable: 'Files git cannot bring back',
  secret_egress: 'Secrets leaving this machine',
  machine_trust: 'What this machine trusts',
  spend: 'New billed resources',
};

const REPO_LIST_LABELS: Record<string, string> = {
  unscoped: 'Commands that reach production when nothing else is named',
  scoped: 'Scripts that act on whichever environment is selected',
  local_config: 'Local config files that can point at production',
  commands: 'Deploy commands',
  branches: 'Deploy branches',
  tags: 'Deploy tag patterns',
  paths: 'Path patterns',
  free: 'Folders that are free to delete',
  tracked: 'Folders git holds, so a delete can be undone',
  unsorted: 'Folders git does not hold and nothing explains',
  vars: 'Secret variable names',
};

const REPO_SET_LABELS: Record<string, string> = {
  targets: 'Production names',
  safe: 'Names proven local, test or staging',
};

// The fields each boundary reads. A field that already holds values is shown
// whatever the boundary, so nothing stored is ever hidden.
const REPO_BOUNDARY_FIELDS: Record<string, string[]> = {
  production: ['targets', 'safe', 'unscoped', 'scoped', 'local_config'],
  deploy: ['commands', 'branches', 'tags', 'safe'],
  irreplaceable: ['paths', 'free', 'tracked', 'unsorted'],
  secret_egress: ['paths', 'vars'],
  machine_trust: ['paths'],
  spend: [],
};

function RepoNameList({ label, value, onChange }: { label: string; value: unknown; onChange: (next: string[]) => void }) {
  return (
    <div>
      <label className="block text-xs text-secondary mb-1">{label} (one per line)</label>
      <textarea
        aria-label={label}
        value={Array.isArray(value) ? value.join('\n') : ''}
        onChange={(event) => onChange(event.target.value.split('\n'))}
        rows={3}
        className={inputClass}
      />
    </div>
  );
}

const REPO_SWITCHES: Array<{ field: string; label: string; boundaries: string[] }> = [
  { field: 'merges', label: 'A merged pull request ships', boundaries: ['deploy'] },
  { field: 'common_forms', label: 'Also hold what looks like this in any repository, listed here or not', boundaries: ['production', 'deploy', 'irreplaceable'] },
  { field: 'budget_exempt', label: 'Keep asking, even after this rule has interrupted often', boundaries: [...REPO_BOUNDARIES] },
];

/** `scripts/tf.sh` runs `terraform`; `npm run backfill` changes nothing until `--apply`. */
function readSentence(entry: { run?: string; unless?: string[]; only_with?: string[]; as?: string }): string {
  if (entry.as) return `${entry.run} is judged as ${entry.as}`;
  if (entry.only_with?.length) return `${entry.run} changes nothing while it is given ${entry.only_with.join(' or ')}`;
  return entry.unless?.length ? `${entry.run} changes nothing until it is given ${entry.unless.join(' or ')}` : `${entry.run} changes nothing`;
}

/** `serverless deploy` goes to a test target until `--stage` is given. */
function defaultSentence(entry: { run?: string; unless?: string[] }): string {
  return `${entry.run} goes to a test target ${entry.unless?.length ? `until it is given ${entry.unless.join(' or ')}, or names another` : 'unless it names another'}`;
}

/** Commands a rule does not ask about, each with a way to take it off the list. */
function RepoEntryList({ title, entries, sentence, onChange }: {
  title: string; entries: Array<{ run?: string }>; sentence: (entry: any) => string; onChange: (next: Array<{ run?: string }>) => void;
}) {
  if (entries.length === 0) return null;
  return (
    <fieldset className="space-y-1">
      <legend className="text-xs text-primary mb-1">{title}</legend>
      <ul className="space-y-1">
        {entries.map((entry, index) => (
          <li key={`${entry.run}-${index}`} className="flex items-start justify-between gap-3 text-xs text-secondary">
            <span className="break-all">{sentence(entry)}</span>
            <button
              type="button"
              aria-label={`Remove ${entry.run}`}
              onClick={() => onChange(entries.filter((_, i) => i !== index))}
              className="shrink-0 text-tertiary hover:text-primary"
            >
              Remove
            </button>
          </li>
        ))}
      </ul>
    </fieldset>
  );
}

// A boundary one repository draws. The editor writes into form.repoRules, the
// whole stored rules object, so keys without a control survive a save.
function RepoBoundaryFields({ form, onChange }: DelegationConstraintFieldsProps) {
  const rules: Record<string, any> = form.repoRules || {};
  const set = (field: string, value: unknown) => onChange('repoRules', { ...rules, [field]: value });
  const boundaryFields = REPO_BOUNDARY_FIELDS[rules.boundary] ?? [];
  const entries = (field: string): Array<{ run?: string }> => (Array.isArray(rules[field]) ? rules[field] : []);
  const also = (Array.isArray(rules.also) ? rules.also : []).filter((b: string) => b !== rules.boundary && REPO_BOUNDARY_LABELS[b]);
  const shows = (field: string) => {
    const value = rules[field];
    const filled = Array.isArray(value) ? value.length > 0 : !!value && Object.keys(value).length > 0;
    return boundaryFields.includes(field) || filled;
  };

  return (
    <div className="space-y-4">
      <p className="text-xs text-tertiary">
        One line this repository draws, with the names that belong to it. Reads never trigger it.
        {also.length > 0 && ` This rule also covers: ${also.map((b: string) => REPO_BOUNDARY_LABELS[b]!.toLowerCase()).join(', ')}.`}
      </p>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label className="block text-xs text-secondary mb-1">Boundary</label>
          <select
            aria-label="Repository boundary"
            value={rules.boundary ?? ''}
            onChange={(event) => set('boundary', event.target.value)}
            className={selectClass}
          >
            {REPO_BOUNDARIES.map((boundary) => (
              <option key={boundary} value={boundary}>{REPO_BOUNDARY_LABELS[boundary]}</option>
            ))}
          </select>
        </div>
        <div>
          <label className="block text-xs text-secondary mb-1">Action</label>
          <select
            aria-label="Repository boundary action"
            value={rules.action ?? 'require_approval'}
            onChange={(event) => set('action', event.target.value)}
            className={selectClass}
          >
            <option value="require_approval">Require Approval</option>
            <option value="block">Block</option>
            <option value="warn">Warn</option>
          </select>
        </div>
      </div>

      {Object.entries(REPO_SET_LABELS).filter(([field]) => shows(field)).map(([field, label]) => {
        const names: Record<string, string[]> = rules[field] || {};
        const unused = REPO_TARGET_KINDS.filter((kind) => !(kind in names));
        return (
          <fieldset key={field} className="space-y-2">
            <legend className="text-xs text-primary mb-1">{label}</legend>
            {Object.keys(names).map((kind) => (
              <RepoNameList
                key={kind}
                label={`${label}: ${kind}`}
                value={names[kind]}
                onChange={(next) => set(field, { ...names, [kind]: next })}
              />
            ))}
            <select
              aria-label={`Add a kind of name to ${label}`}
              value=""
              onChange={(event) => set(field, { ...names, [event.target.value]: [] })}
              className={selectClass}
            >
              <option value="" disabled>Add a kind of name</option>
              {unused.map((kind) => <option key={kind} value={kind}>{kind}</option>)}
            </select>
          </fieldset>
        );
      })}

      {Object.entries(REPO_LIST_LABELS).filter(([field]) => shows(field)).map(([field, label]) => (
        <RepoNameList key={field} label={label} value={rules[field]} onChange={(next) => set(field, next)} />
      ))}

      <RepoEntryList title="Commands proven to change nothing" entries={entries('reads')} sentence={readSentence} onChange={(next) => set('reads', next)} />
      <RepoEntryList title="Commands that go to a test target when they name none" entries={entries('safe_default')} sentence={defaultSentence} onChange={(next) => set('safe_default', next)} />

      {REPO_SWITCHES.filter(({ field, boundaries }) => boundaries.includes(rules.boundary) || rules[field] === true).map(({ field, label }) => (
        <label key={field} className="flex items-start gap-2 text-xs text-secondary">
          <input
            type="checkbox"
            checked={rules[field] === true}
            onChange={(event) => set(field, event.target.checked)}
            className="mt-0.5"
          />
          <span>{label}</span>
        </label>
      ))}
      {(['production', 'irreplaceable'].includes(rules.boundary) || rules.proof_from !== undefined) && (
        <label className="flex items-start gap-2 text-xs text-secondary">
          <input
            type="checkbox"
            checked={typeof rules.proof_from === 'number'}
            onChange={(event) => set('proof_from', event.target.checked ? 100 : undefined)}
            className="mt-0.5"
          />
          <span>Ask about the most dangerous calls unless something shows they are harmless</span>
        </label>
      )}
    </div>
  );
}

interface PolicyRuleBuilderSectionProps {
  form: any;
  actionOptions: string[];
  onChange: (field: string, value: any) => void;
}

export default function PolicyRuleBuilderSection({
  form,
  actionOptions,
  onChange,
}: PolicyRuleBuilderSectionProps) {
  const toggleFreshness = (state: string) => {
    const current = Array.isArray(form.freshness) ? form.freshness : [];
    onChange(
      'freshness',
      current.includes(state)
        ? current.filter((value: string) => value !== state)
        : [...current, state]
    );
  };

  return (
    <>
      {form.type === 'risk_threshold' && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs text-secondary mb-1">Risk Threshold (0-100)</label>
            <input
              aria-label="Risk Threshold"
              type="number"
              min="0"
              max="100"
              value={form.threshold}
              onChange={(event) => {
                const value = event.target.value === ''
                  ? ''
                  : Math.max(0, Math.min(100, parseInt(event.target.value, 10) || 0));
                onChange('threshold', value);
              }}
              className={inputClass}
            />
          </div>
          <div>
            <label className="block text-xs text-secondary mb-1">Action</label>
            <select
              aria-label="Action"
              value={form.action}
              onChange={(event) => onChange('action', event.target.value)}
              className={selectClass}
            >
              {DECISION_ACTIONS.map((action) => (
                <option key={action.value} value={action.value}>{action.label}</option>
              ))}
            </select>
          </div>

          {/* Containment band (RFC containment-verdicts, Locked Decision 10)
              — only meaningful on an interrupt policy: it carves a lower
              band that executes contained (isolated worktree, operator
              promote/discard) instead of interrupting outright. IMPORTANT 4
              (final fix wave, 2026-07-27). */}
          {form.action === 'require_approval' && (
            <div className="sm:col-span-2">
              <label className="block text-xs text-secondary mb-1">
                Contain below the interrupt threshold (optional)
              </label>
              <input
                aria-label="Contain Above"
                type="number"
                min="0"
                max={Math.max(0, (Number(form.threshold) || 0) - 1)}
                placeholder="e.g. 50 — unset means no containment band"
                value={form.containAbove}
                onChange={(event) => {
                  const value = event.target.value === ''
                    ? ''
                    : Math.max(0, Math.min(100, parseInt(event.target.value, 10) || 0));
                  onChange('containAbove', value);
                }}
                className={inputClass}
              />
              <p className="mt-1 text-[11px] text-tertiary">
                Risk scores from this value up to (but below) the threshold execute in an isolated
                worktree for one-click operator Promote/Discard, instead of interrupting the agent.
                Must be lower than the threshold above.
              </p>
            </div>
          )}
        </div>
      )}

      {(form.type === 'require_approval' || form.type === 'block_action_type') && (
        <ActionTypePicker
          label="Action Types"
          options={actionOptions}
          selected={form.actionTypes}
          onChange={(next) => onChange('actionTypes', next)}
        />
      )}

      {form.type === 'rate_limit' && (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div>
            <label className="block text-xs text-secondary mb-1">Max Actions</label>
            <input
              aria-label="Max Actions"
              type="number"
              min="1"
              value={form.maxActions}
              onChange={(event) => onChange('maxActions', parseInt(event.target.value, 10) || 1)}
              className={inputClass}
            />
          </div>
          <div>
            <label className="block text-xs text-secondary mb-1">Window (minutes)</label>
            <input
              aria-label="Window Minutes"
              type="number"
              min="1"
              value={form.windowMinutes}
              onChange={(event) => onChange('windowMinutes', parseInt(event.target.value, 10) || 1)}
              className={inputClass}
            />
          </div>
          <div>
            <label className="block text-xs text-secondary mb-1">Action</label>
            <select
              aria-label="Rate Limit Action"
              value={form.action}
              onChange={(event) => onChange('action', event.target.value)}
              className={selectClass}
            >
              {DECISION_ACTIONS.map((action) => (
                <option key={action.value} value={action.value}>{action.label}</option>
              ))}
            </select>
          </div>
        </div>
      )}

      {form.type === 'webhook_check' && (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div className="sm:col-span-3">
            <label className="block text-xs text-secondary mb-1">Webhook URL (HTTPS required)</label>
            <input
              aria-label="Webhook URL"
              type="url"
              value={form.webhookUrl}
              onChange={(event) => onChange('webhookUrl', event.target.value)}
              placeholder="https://your-api.example.com/guard"
              required
              className={inputClass}
            />
          </div>
          <div>
            <label className="block text-xs text-secondary mb-1">Timeout (ms)</label>
            <input
              aria-label="Webhook Timeout"
              type="number"
              min="1000"
              max="10000"
              step="500"
              value={form.webhookTimeout}
              onChange={(event) => onChange('webhookTimeout', parseInt(event.target.value, 10) || 5000)}
              className={inputClass}
            />
          </div>
          <div>
            <label className="block text-xs text-secondary mb-1">On Timeout</label>
            <select
              aria-label="Webhook On Timeout"
              value={form.webhookOnTimeout}
              onChange={(event) => onChange('webhookOnTimeout', event.target.value)}
              className={selectClass}
            >
              <option value="require_approval">Require approval (fail-closed default)</option>
              <option value="block">Block (strict fail-closed)</option>
              <option value="allow">Allow (fail-open escape hatch)</option>
            </select>
          </div>
        </div>
      )}

      {form.type === 'non_fabrication' && (
        <div className="space-y-4">
          <p className="text-xs text-tertiary">
            Verifies the action&apos;s outbound content against a source-of-truth: every amount, date,
            percentage, and registered ID must trace to an allowed fact, and no forbidden pattern may
            appear. Attach <code className="text-secondary">content</code> and{' '}
            <code className="text-secondary">source_of_truth</code> to the action (SDK:{' '}
            <code className="text-secondary">content</code> + <code className="text-secondary">sourceOfTruth</code>).
            Fail-closed: a missing or malformed source-of-truth blocks.
          </p>
          <ActionTypePicker
            label="Action Types"
            hint="(optional, leave empty to apply to all)"
            options={actionOptions}
            selected={form.actionTypes}
            onChange={(next) => onChange('actionTypes', next)}
          />
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label className="block text-xs text-secondary mb-1">On Violation</label>
              <select
                aria-label="On Violation"
                value={form.onViolation}
                onChange={(event) => onChange('onViolation', event.target.value)}
                className={selectClass}
              >
                <option value="block">Block (fail-closed)</option>
                <option value="require_approval">Require Approval</option>
              </select>
            </div>
            <div>
              <label className="block text-xs text-secondary mb-1">Content field path</label>
              <input
                aria-label="Content field path"
                type="text"
                value={form.contentPath}
                onChange={(event) => onChange('contentPath', event.target.value)}
                placeholder="content"
                className={inputClass}
              />
            </div>
            <div>
              <label className="block text-xs text-secondary mb-1">Source-of-truth field path</label>
              <input
                aria-label="Source-of-truth field path"
                type="text"
                value={form.sourcePath}
                onChange={(event) => onChange('sourcePath', event.target.value)}
                placeholder="source_of_truth"
                className={inputClass}
              />
            </div>
          </div>
        </div>
      )}

      {form.type === 'permission_escalation' && (
        <div className="space-y-4">
          <p className="text-xs text-tertiary">
            Compares the permission a tool requires against the agent&apos;s approved pairing level.
            The policy is inert until enforcement is turned on.
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <label className="flex items-center gap-2 text-sm text-white">
              <input
                aria-label="Enforce permission escalation"
                type="checkbox"
                checked={!!form.enforce}
                onChange={(event) => onChange('enforce', event.target.checked)}
                className="h-4 w-4 accent-brand"
              />
              Enforce this policy
            </label>
            <div>
              <label className="block text-xs text-secondary mb-1">On escalation</label>
              <select
                aria-label="Permission escalation action"
                value={form.action}
                onChange={(event) => onChange('action', event.target.value)}
                className={selectClass}
              >
                {DECISION_ACTIONS.map((action) => (
                  <option key={action.value} value={action.value}>{action.label}</option>
                ))}
              </select>
            </div>
          </div>
        </div>
      )}

      {form.type === 'green_contract' && (
        <div className="space-y-4">
          <p className="text-xs text-tertiary">
            Gates the selected actions until the agent reports a test status at or above the required
            level. A missing test status fails the contract.
          </p>
          <ActionTypePicker
            label="Action Types"
            options={actionOptions}
            selected={form.actionTypes}
            onChange={(next) => onChange('actionTypes', next)}
          />
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs text-secondary mb-1">Required green level</label>
              <select
                aria-label="Required green level"
                value={form.requiredLevel}
                onChange={(event) => onChange('requiredLevel', event.target.value)}
                className={selectClass}
              >
                {GREEN_LEVELS.map((level) => (
                  <option key={level.value} value={level.value}>{level.label}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs text-secondary mb-1">On violation</label>
              <select
                aria-label="Green contract action"
                value={form.action}
                onChange={(event) => onChange('action', event.target.value)}
                className={selectClass}
              >
                {DECISION_ACTIONS.map((action) => (
                  <option key={action.value} value={action.value}>{action.label}</option>
                ))}
              </select>
            </div>
          </div>
        </div>
      )}

      {form.type === 'branch_freshness' && (
        <div className="space-y-4">
          <p className="text-xs text-tertiary">
            Blocks the selected actions when the agent&apos;s working branch is in one of the chosen
            states and is too many commits behind its base.
          </p>
          <ActionTypePicker
            label="Action Types"
            options={actionOptions}
            selected={form.actionTypes}
            onChange={(next) => onChange('actionTypes', next)}
          />
          <div>
            <label className="block text-xs text-secondary mb-2">Trigger when branch is</label>
            <div className="flex flex-wrap gap-2">
              {FRESHNESS_OPTIONS.map((state) => (
                <button
                  key={state}
                  type="button"
                  aria-pressed={(form.freshness || []).includes(state)}
                  onClick={() => toggleFreshness(state)}
                  className={`px-2.5 py-1 rounded-md text-xs transition-colors ${
                    (form.freshness || []).includes(state)
                      ? 'bg-brand text-white'
                      : 'bg-surface-tertiary text-secondary border border-border hover:text-white'
                  }`}
                >
                  {state}
                </button>
              ))}
            </div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs text-secondary mb-1">Max commits behind</label>
              <input
                aria-label="Max commits behind"
                type="number"
                min="0"
                value={form.maxCommitsBehind}
                onChange={(event) => onChange('maxCommitsBehind', parseInt(event.target.value, 10) || 0)}
                className={inputClass}
              />
            </div>
            <div>
              <label className="block text-xs text-secondary mb-1">On violation</label>
              <select
                aria-label="Branch freshness action"
                value={form.action}
                onChange={(event) => onChange('action', event.target.value)}
                className={selectClass}
              >
                {DECISION_ACTIONS.map((action) => (
                  <option key={action.value} value={action.value}>{action.label}</option>
                ))}
              </select>
            </div>
          </div>
        </div>
      )}

      {form.type === 'require_evidence' && (
        <div className="space-y-4">
          <p className="text-xs text-tertiary">
            Escalates guard calls that declare intent without attaching the actual act (the shell
            command, HTTP request, SQL statement, or file write) for the server to classify.
            Leave the action types empty to require evidence on every call.
          </p>
          <ActionTypePicker
            label="Action Types"
            options={actionOptions}
            selected={form.actionTypes}
            onChange={(next) => onChange('actionTypes', next)}
          />
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs text-secondary mb-1">When evidence is missing</label>
              <select
                aria-label="Require evidence enforcement"
                value={form.enforcement}
                onChange={(event) => onChange('enforcement', event.target.value)}
                className={selectClass}
              >
                {DECISION_ACTIONS.map((action) => (
                  <option key={action.value} value={action.value}>{action.label}</option>
                ))}
              </select>
            </div>
          </div>
        </div>
      )}

      {form.type === 'protected_path' && (
        <div className="space-y-4">
          <p className="text-xs text-tertiary">
            Warns or requires approval when an action&apos;s target path matches one of these globs.
            Patterns support <code className="text-secondary">**</code> (any depth) and{' '}
            <code className="text-secondary">*</code> (one segment). The Policy Coach pre-fills these
            from observed protected-path writes (auth, secrets, billing, middleware, cron/gateway).
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="sm:col-span-2">
              <label className="block text-xs text-secondary mb-1">Protected path globs (one per line)</label>
              <textarea
                aria-label="Protected path globs"
                value={(form.protectedPaths || []).join('\n')}
                onChange={(event) => onChange('protectedPaths', event.target.value.split('\n'))}
                placeholder={'**/auth/**\n**/secrets/**\nmiddleware.js'}
                rows={4}
                className={inputClass}
              />
            </div>
            <div>
              <label className="block text-xs text-secondary mb-1">Action</label>
              <select
                aria-label="Protected path action"
                value={form.action}
                onChange={(event) => onChange('action', event.target.value)}
                className={selectClass}
              >
                {DECISION_ACTIONS.map((action) => (
                  <option key={action.value} value={action.value}>{action.label}</option>
                ))}
              </select>
            </div>
          </div>
        </div>
      )}

      {form.type === 'agent_allowlist' && (
        <div className="space-y-4">
          <p className="text-xs text-tertiary">
            Warns (or escalates) when the agent uses an action type outside this list: its observed
            safe envelope. The Policy Coach pre-fills the list from the agent&apos;s recorded behavior;
            the policy fires only on novel action types.
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="sm:col-span-2">
              <label className="block text-xs text-secondary mb-1">Allowed action types (one per line)</label>
              <textarea
                aria-label="Allowed action types"
                value={(form.allowedActionTypes || []).join('\n')}
                onChange={(event) => onChange('allowedActionTypes', event.target.value.split('\n'))}
                placeholder={'read\nsearch\nbuild'}
                rows={4}
                className={inputClass}
              />
            </div>
            <div>
              <label className="block text-xs text-secondary mb-1">Action</label>
              <select
                aria-label="Agent allowlist action"
                value={form.action}
                onChange={(event) => onChange('action', event.target.value)}
                className={selectClass}
              >
                {DECISION_ACTIONS.map((action) => (
                  <option key={action.value} value={action.value}>{action.label}</option>
                ))}
              </select>
            </div>
          </div>
        </div>
      )}

      {form.type === 'delegation_constraint' && (
        <DelegationConstraintFields form={form} onChange={onChange} />
      )}

      {form.type === 'role_constraint' && (
        <RoleConstraintFields form={form} onChange={onChange} />
      )}

      {form.type === 'deviation_response' && (
        <DeviationResponseFields form={form} onChange={onChange} />
      )}

      {form.type === 'assumption_hold' && (
        <AssumptionHoldFields form={form} onChange={onChange} />
      )}

      {form.type === 'catastrophe_floor' && (
        <CatastropheFloorFields form={form} actionOptions={actionOptions} onChange={onChange} />
      )}

      {form.type === 'verification_contract' && (
        <VerificationContractFields form={form} actionOptions={actionOptions} onChange={onChange} />
      )}

      {form.type === 'repo_boundary' && (
        <RepoBoundaryFields form={form} onChange={onChange} />
      )}

    </>
  );
}
