'use client';

import { useEffect, useState } from 'react';
import { Card, CardContent, CardHeader } from '../components/ui/Card';
import {
  parseRemoteApprovalRouting,
  REMOTE_APPROVAL_ROUTING_KEY,
  type RemoteApprovalRule,
} from '../lib/remoteApprovalRouting';

const FILTERS = [
  { field: 'agent', label: 'Agent ID' },
  { field: 'environment', label: 'Deployment environment' },
  { field: 'category', label: 'Action category' },
  { field: 'policy', label: 'Policy ID' },
] as const;

const INPUT = 'min-w-0 w-full rounded-md border border-border bg-surface-tertiary px-2 py-1.5 text-sm text-primary focus-visible:outline-brand';

export default function ApprovalRoutingPanel({ initialValue }: { initialValue?: string }) {
  const [rules, setRules] = useState<RemoteApprovalRule[]>(() => parseRemoteApprovalRouting(initialValue) ?? []);
  const [configured, setConfigured] = useState(initialValue !== undefined);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    if (window.location.hash === '#approval-routing') {
      document.getElementById('approval-routing')?.scrollIntoView?.({ block: 'start' });
    }
  }, []);

  function changeRule(index: number, changes: Partial<RemoteApprovalRule>) {
    setRules((current) => current.map((rule, position) => position === index ? { ...rule, ...changes } : rule));
    setMessage('');
  }

  function moveRule(index: number, offset: number) {
    setRules((current) => {
      const next = [...current];
      const other = index + offset;
      [next[index], next[other]] = [next[other]!, next[index]!];
      return next;
    });
    setMessage('');
  }

  async function save(useDefaults = false) {
    setMessage('');
    setSaving(true);
    try {
      const value = JSON.stringify(rules);
      if (!useDefaults && !parseRemoteApprovalRouting(value)) {
        setMessage('Use up to 128 letters, numbers, dots, colons, dashes or underscores in each filter.');
        return;
      }
      const response = useDefaults
        ? await fetch('/api/settings?key=' + REMOTE_APPROVAL_ROUTING_KEY, { method: 'DELETE' })
        : await fetch('/api/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key: REMOTE_APPROVAL_ROUTING_KEY, value, category: 'integration' }),
        });
      if (!response.ok) throw new Error('Failed to save approval routing.');
      if (useDefaults) setRules([]);
      setConfigured(!useDefaults);
      setMessage(useDefaults ? 'Default routing restored.' : 'Approval routing saved.');
    } catch {
      setMessage('Could not save approval routing. Try again.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card id="approval-routing" className="mb-6 scroll-mt-24">
      <CardHeader title="Approval routing" />
      <CardContent>
        <p className="mb-2 text-sm text-secondary">
          Route new requests to the first matching rule. Leave a filter blank to match any value.
          Requests stay in the Approvals inbox when no rule matches or when a destination is unavailable.
        </p>
        <p className="mb-4 text-sm text-tertiary">
          {configured ? 'Custom routing is active.' : 'Default routing sends to every channel that is set up below.'}
        </p>
        <div className="space-y-3">
          {rules.map((rule, index) => (
            <fieldset key={index} className="rounded-lg border border-border px-3 pb-3">
              <legend className="px-1 text-sm text-secondary">Rule {index + 1}</legend>
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {FILTERS.map(({ field, label }) => (
                  <label key={field} className="text-sm text-secondary">
                    {label}
                    <input className={INPUT} value={rule[field] ?? ''} maxLength={128}
                      onChange={(event) => changeRule(index, { [field]: event.target.value || undefined })} />
                  </label>
                ))}
                <label className="text-sm text-secondary">
                  Risk
                  <select className={INPUT} value={rule.risk ?? ''}
                    onChange={(event) => changeRule(index, { risk: (event.target.value || undefined) as RemoteApprovalRule['risk'] })}>
                    <option value="">Any</option><option value="low">Low</option>
                    <option value="medium">Medium</option><option value="high">High</option>
                  </select>
                </label>
                <label className="text-sm text-secondary">
                  Destination
                  <select className={INPUT} value={rule.destination}
                    onChange={(event) => changeRule(index, { destination: event.target.value as RemoteApprovalRule['destination'] })}>
                    <option value="dashboard">DashClaw inbox only</option>
                    <option value="telegram">Telegram</option><option value="discord">Discord</option>
                    <option value="both">Telegram and Discord</option>
                    <option value="slack">Slack</option><option value="teams">Microsoft Teams</option>
                    <option value="email">Email</option><option value="sms">SMS</option>
                    <option value="pagerduty">PagerDuty</option><option value="push">Phone notification</option>
                    <option value="all">Every channel that is set up</option>
                  </select>
                </label>
              </div>
              <div className="mt-2 flex flex-wrap gap-3 text-xs text-secondary">
                <button type="button" disabled={index === 0 || saving} className="disabled:text-disabled" onClick={() => moveRule(index, -1)}>Move up</button>
                <button type="button" disabled={index === rules.length - 1 || saving} className="disabled:text-disabled" onClick={() => moveRule(index, 1)}>Move down</button>
                <button type="button" disabled={saving} onClick={() => setRules((current) => current.filter((_, position) => position !== index))}>Remove</button>
              </div>
            </fieldset>
          ))}
        </div>
        <div className="mt-4 flex flex-wrap gap-3">
          <button type="button" disabled={rules.length >= 20 || saving}
            className="rounded-md border border-border px-3 py-1.5 text-sm text-secondary disabled:text-disabled"
            onClick={() => setRules((current) => [...current, { destination: 'dashboard' }])}>Add rule</button>
          <button type="button" disabled={saving}
            className="rounded-md border border-brand/30 bg-brand/10 px-3 py-1.5 text-sm text-brand disabled:text-disabled"
            onClick={() => void save()}>{saving ? 'Saving…' : 'Save routing'}</button>
          {configured && <button type="button" disabled={saving} className="px-3 py-1.5 text-sm text-secondary"
            onClick={() => void save(true)}>Restore default routing</button>}
        </div>
        {message && <p role="status" className="mt-2 text-sm text-secondary">{message}</p>}
      </CardContent>
    </Card>
  );
}
