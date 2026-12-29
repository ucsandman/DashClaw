'use client';

import { useState } from 'react';
import { CheckCircle2, CirclePause, Ban, RotateCcw } from 'lucide-react';
import { examples, previewGrant, scopes } from './preview';
import styles from './preview.module.css';

const icons = { Allowed: CheckCircle2, Ask: CirclePause, Blocked: Ban };

export default function PermissionPreview() {
  const [scope, setScope] = useState<typeof scopes[number]>(scopes[0]);
  const [hours, setHours] = useState(1);
  const [elapsed, setElapsed] = useState(0);
  const results = examples.map(example => ({ ...example, ...previewGrant(example, scope, hours, elapsed) }));
  const count = results.filter(row => row.verdict === 'Allowed').length;

  return <main className={styles.preview}>
    <header><a href="https://www.dashclaw.io/">DashClaw</a><span>Interactive demo</span></header>
    <h1>What would this grant allow?</h1>
    <p>Choose how far an agent’s permission to edit Button.tsx should extend. No files change and no permissions are saved.</p>
    <div className={styles.grid}>
      <section aria-label="Sample grant">
        <fieldset><legend>Edit scope</legend>
          {scopes.map(option => <label key={option.name}>
            <input type="radio" name="scope" checked={scope === option} onChange={() => setScope(option)} />
            <span>{option.name}<code>{option.target}</code></span>
          </label>)}
        </fieldset>
        <label>Grant duration
          <select value={hours} onChange={e => setHours(Number(e.target.value))}>
            <option value={1}>1 hour</option><option value={24}>24 hours</option><option value={168}>7 days</option>
          </select>
        </label>
        <button type="button" onClick={() => { setScope(scopes[0]); setHours(1); setElapsed(0); }}>
          <RotateCcw size={15} aria-hidden />Reset preview
        </button>
      </section>
      <section aria-label="Sample decisions">
        <div className={styles.top}>
          <h2 aria-live="polite">{count} of {results.length} allowed{elapsed >= hours ? ' · Expired' : ''}</h2>
          <select aria-label="Preview time" value={elapsed} onChange={e => setElapsed(Number(e.target.value))}>
            <option value={0}>Now</option><option value={2}>After 2 hours</option>
            <option value={48}>After 2 days</option><option value={168}>After 7 days</option>
          </select>
        </div>
        <ul>{results.map(row => {
          const Icon = icons[row.verdict];
          return <li key={row.target}>
            <code>{row.action_type} {row.target}</code>
            <strong data-verdict={row.verdict}><Icon aria-hidden size={16}/>{row.verdict}</strong>
            <span>{row.reason}</span>
          </li>;
        })}</ul>
      </section>
    </div>
    <footer>Sample policy · Secret files are blocked. Other actions ask for approval unless a matching grant covers them below the high-risk threshold. This uses DashClaw’s matching rules with fictional actions and scores.</footer>
  </main>;
}
