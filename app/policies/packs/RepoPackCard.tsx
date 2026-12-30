'use client';

/**
 * "Written from this repository" (/policies/packs, above the static packs).
 *
 * The SessionStart hook sends a repository's facts to the server, the server
 * writes a pack from them and replays it on the repository's own recorded
 * calls, and this card is where the owner reads the result and decides. Nothing
 * here is live until "Turn on this pack" is clicked.
 *
 * Reads:   `repo_packs` on GET /api/policies/templates (fetched by PackGallery)
 * Apply:   POST /api/policies/import   { repo_pack: { root_hash, policies } }
 * Dismiss: POST /api/policies/generate { repo_pack: { root_hash, pack_hash, status } }
 * Choose:  POST /api/policies/generate { repo_pack: { root_hash, pack_hash, choices } }
 *
 * Spec: docs/superpowers/specs/2026-12-29-repo-pack-generator.md
 */

import { useCallback, useState } from 'react';
import Link from 'next/link';
import { Check, ChevronRight, GitBranch } from 'lucide-react';
import { patchPolicy } from '../lib/shortListClient';
import type { RepoPackView } from '../../lib/repo-pack/proposal';
import type { RepoPackChange, RepoPackPlan } from '../../lib/guardrails/import-pack';
import type { NeverAsked } from '../../lib/guardrails/repo-pack-exemptions';
import type { PackLine } from '../../lib/repo-pack/types';

export const REPO_PACK_ANCHOR = 'repository-pack';

const LABEL = 'text-xs font-mono uppercase tracking-wider text-tertiary';
const QUIET_BUTTON =
  'rounded-lg border border-border px-3 py-1.5 text-xs text-secondary transition-colors hover:border-hover hover:text-primary disabled:opacity-50 motion-reduce:transition-none';
const PRIMARY_BUTTON =
  'rounded-lg bg-brand px-3.5 py-1.5 text-xs font-medium text-white transition-colors hover:bg-brand-hover disabled:opacity-50 motion-reduce:transition-none';
const LINK = 'text-secondary underline underline-offset-2 hover:text-primary';

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function when(iso: string | null): string {
  const date = iso ? new Date(iso) : null;
  if (!date || Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/** Who sent the digest, as the owner knows them. */
function sentBy(sender: RepoPackView['sent_by']): string {
  if (sender?.kind === 'user') return sender.name ?? 'a member of this workspace';
  if (sender?.kind === 'key') return sender.name ? `the API key "${sender.name}"` : 'an API key without a name';
  if (sender?.kind === 'operator') return 'the main API key of this server';
  return 'an unknown sender';
}

/** "main", "main and release", "main, release and 2 more". */
function branchList(branches: string[]): string {
  if (branches.length <= 2) return branches.join(' and ');
  if (branches.length === 3) return `${branches[0]}, ${branches[1]} and ${branches[2]}`;
  return `${branches[0]}, ${branches[1]} and ${branches.length - 2} more`;
}

/** True when a click on "Turn on" would write something. */
function hasWork(changes: RepoPackChange[] | undefined): boolean {
  return (changes ?? []).some((c) => c.change === 'add' || c.change === 'update');
}

interface ApplyResult {
  added: string[];
  updated: string[];
  unchanged: string[];
  kept: string[];
  keptOff: string[];
  errors: string[];
}

interface FullList {
  message: string;
  overBy: number;
  candidates: Array<{ id: string; name: string }>;
}

async function post(url: string, body: unknown): Promise<{ ok: boolean; status: number; json: Record<string, unknown> }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { ok: res.ok, status: res.status, json };
}

const names = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);

export default function RepoPackSection({ packs, onChanged }: { packs: RepoPackView[]; onChanged: () => void | Promise<void> }) {
  return (
    <section aria-labelledby="repository-pack-title" className="rounded-xl border border-border bg-secondary p-5">
      <div className="flex items-center gap-2">
        <GitBranch size={16} className="shrink-0 text-tertiary" aria-hidden="true" />
        <h2 id="repository-pack-title" className="text-sm font-medium text-primary">Written from this repository</h2>
      </div>

      {packs.length === 0 ? (
        <div className="mt-2 max-w-3xl space-y-1.5 text-xs leading-relaxed text-tertiary">
          <p className="text-secondary">
            No pack yet. One is written the next time an agent session starts in your repository, with nothing to
            install or run beyond the DashClaw plugin you already have.
          </p>
          <p>
            It names your own production targets, ship commands, secret files and the files git cannot bring back, and
            shows what it would have stopped in your recent sessions. Nothing turns on until you click.
          </p>
          <WhatIsSent />
        </div>
      ) : (
        <>
          <div className="mt-1.5 max-w-3xl space-y-1.5 text-xs leading-relaxed text-tertiary">
            <p>
              Written from the repository&apos;s own config files, then tried on the calls your agent made there in the
              last 14 days. Nothing turns on until you click.
            </p>
            <WhatIsSent />
          </div>
          <div className="mt-4 divide-y divide-border border-t border-border">
            {packs.map((pack) => <RepoPack key={pack.repo.root_hash} pack={pack} onChanged={onChanged} />)}
          </div>
        </>
      )}
    </section>
  );
}

/** The card is where the owner learns what left the machine, so it says exactly that, limits included. */
function WhatIsSent() {
  return (
    <p>
      Names, hosts, commands and settings from the repository, and the calls your agent made there, are sent to this
      DashClaw server only. Values that look like secrets are blanked before they leave your machine. That is best
      effort: a secret that does not look like one can still arrive here.
    </p>
  );
}

function RepoPack({ pack, onChanged }: { pack: RepoPackView; onChanged: () => void | Promise<void> }) {
  const [busy, setBusy] = useState<'apply' | 'status' | string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [full, setFull] = useState<FullList | null>(null);
  const [result, setResult] = useState<ApplyResult | null>(null);
  const [showChanges, setShowChanges] = useState(false);
  const [showLines, setShowLines] = useState(false);
  const [chose, setChose] = useState(false);

  const { changes, replay, status, push_choice: pushes } = pack;
  const updatesOlderPack = changes?.has_applied === true;
  const pending = hasWork(changes?.changes);
  // Whether the pack is on is read from the rules themselves, not from the last
  // click: a line can be edited or turned off since, and a choice that is taken
  // back leads to the pack that is on already.
  const live = status !== 'dismissed' && updatesOlderPack && !pending;
  const leftover = changes?.stale ?? [];
  const over = changes?.slots.over_by ?? 0;
  const list = full ?? (pending && over > 0 && changes
    ? { message: '', overBy: over, candidates: changes.slots.candidates }
    : null);

  const turnOn = useCallback(async () => {
    setBusy('apply');
    setError(null);
    setFull(null);
    setResult(null);
    setChose(false);
    try {
      const res = await post('/api/policies/import', {
        repo_pack: { root_hash: pack.repo.root_hash, policies: pack.policies },
      });
      if (res.ok) {
        setResult({
          added: names(res.json.added),
          updated: names(res.json.updated),
          unchanged: names(res.json.unchanged),
          kept: names(res.json.kept),
          keptOff: names(res.json.kept_off),
          errors: names(res.json.errors),
        });
        await onChanged();
      } else if (res.json.code === 'SHORT_LIST_FULL') {
        const candidates = Array.isArray(res.json.turn_off_candidates)
          ? (res.json.turn_off_candidates as FullList['candidates'])
          : [];
        setFull({ message: String(res.json.error ?? ''), overBy: Number(res.json.over_by) || 1, candidates });
      } else {
        setError(res.status === 403 ? 'Only an admin can turn on a pack.' : String(res.json.error ?? 'The pack could not be turned on.'));
        if (res.json.code === 'STALE_REPO_PACK') await onChanged();
      }
    } catch {
      setError('The pack could not be turned on. The server did not answer.');
    } finally {
      setBusy(null);
    }
  }, [pack, onChanged]);

  const setStatus = useCallback(async (next: 'dismissed' | 'proposed') => {
    setBusy('status');
    setError(null);
    try {
      const res = await post('/api/policies/generate', {
        repo_pack: { root_hash: pack.repo.root_hash, pack_hash: pack.pack_hash, status: next },
      });
      if (!res.ok) {
        setError(res.status === 403 ? 'Only an admin can decide on a pack.' : String(res.json.error ?? 'That did not save.'));
        if (res.status === 409) await onChanged();
        return;
      }
      await onChanged();
    } catch {
      setError('That did not save. The server did not answer.');
    } finally {
      setBusy(null);
    }
  }, [pack.repo.root_hash, pack.pack_hash, onChanged]);

  const choosePushes = useCallback(async (next: 'ask' | 'record') => {
    setBusy('choice');
    setError(null);
    setFull(null);
    setResult(null);
    setChose(false);
    try {
      const res = await post('/api/policies/generate', {
        repo_pack: { root_hash: pack.repo.root_hash, pack_hash: pack.pack_hash, choices: { ship_pushes: next } },
      });
      if (!res.ok) {
        setError(res.status === 403 ? 'Only an admin can change this.' : String(res.json.error ?? 'That did not save.'));
        if (res.status === 409) await onChanged();
        return;
      }
      await onChanged();
      setChose(true);
    } catch {
      setError('That did not save. The server did not answer.');
    } finally {
      setBusy(null);
    }
  }, [pack.repo.root_hash, pack.pack_hash, onChanged]);

  const turnOff = useCallback(async (line: { id: string; name: string }) => {
    setBusy(line.id);
    setError(null);
    try {
      const res = await patchPolicy(line.id, { active: false });
      if (!res.ok) {
        setError(res.status === 403 ? 'Only an admin can turn a line off.' : String(res.json.error ?? `"${line.name}" is still on.`));
        return;
      }
      setFull(null);
      await onChanged();
    } catch {
      setError(`"${line.name}" is still on. The server did not answer.`);
    } finally {
      setBusy(null);
    }
  }, [onChanged]);

  const holds = pack.lines.filter((l) => l.tier === 'hold');
  const watches = pack.lines.filter((l) => l.tier === 'watch');
  const free = pack.lines.filter((l) => l.tier === 'free');

  const heading = (
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
      <h3 className="text-sm font-medium text-primary">{pack.repo.name}</h3>
      <span className="min-w-0 break-words text-xs text-tertiary">
        {pack.sent_by ? `Sent by ${sentBy(pack.sent_by)} on` : 'Written'} {when(pack.generated_at)}
      </span>
      {live && (
        <span className="flex items-center gap-1 self-center rounded-full border border-status-success/30 px-2 py-0.5 text-[11px] uppercase tracking-wider text-success">
          <Check size={11} aria-hidden="true" />On
        </span>
      )}
      {status === 'dismissed' && (
        <span className="self-center rounded-full border border-border px-2 py-0.5 text-[11px] uppercase tracking-wider text-tertiary">Set aside</span>
      )}
    </div>
  );

  // One quiet button, on the line that speaks about those pushes now.
  const pushButton = (line: PackLine) => (pushes && line.policy === pushes.policy ? (
    <button
      type="button"
      className={`mt-2 ${QUIET_BUTTON}`}
      disabled={busy !== null}
      onClick={() => choosePushes(pushes.current === 'record' ? 'ask' : 'record')}
    >
      {pushes.current === 'record' ? 'Ask before' : 'Only record'} pushes to {branchList(pushes.branches)}
    </button>
  ) : null);

  const alert = error ? <p role="alert" className="mt-3 text-xs text-error">{error}</p> : null;

  if (status === 'dismissed') {
    return (
      <article aria-label={`Pack for ${pack.repo.name}`} className="py-4 last:pb-0">
        {heading}
        <p className="mt-1.5 text-xs leading-relaxed text-tertiary">
          You set this pack aside{pack.decided_at ? ` on ${when(pack.decided_at)}` : ''}.{' '}
          {updatesOlderPack
            ? 'The lines you turned on from an earlier one stay as they are.'
            : 'Nothing from it is on.'}{' '}
          It comes back when the repository changes enough to change the pack.
        </p>
        <button type="button" className={`mt-3 ${QUIET_BUTTON}`} disabled={busy !== null} onClick={() => setStatus('proposed')}>
          Show it again
        </button>
        {alert}
      </article>
    );
  }

  const compact = live && !showLines;

  return (
    <article aria-label={`Pack for ${pack.repo.name}`} className="py-4 last:pb-0">
      {heading}

      {live && (
        <p className="mt-1.5 text-xs leading-relaxed text-secondary">
          This pack is on{pack.decided_at ? ` since ${when(pack.decided_at)}` : ''}. You can edit or turn off each of its
          lines under <Link href="/policies" className={LINK}>Policies</Link>.
        </p>
      )}
      {!live && updatesOlderPack && (
        <p className="mt-1.5 text-xs leading-relaxed text-secondary">
          {status === 'applied'
            ? 'Some lines of this pack were edited or turned off since you turned it on.'
            : 'This pack differs from the one you turned on. That one stays as it is until you turn on this one.'}
        </p>
      )}

      {!compact && (
        <>
          <Replay replay={replay} live={live} />

          <div className="mt-4">
            <span className={LABEL}>What it asks about</span>
            <ul className="mt-2 divide-y divide-border">
              {holds.map((line) => <Line key={line.policy ?? line.sentence} line={line}>{pushButton(line)}</Line>)}
            </ul>
          </div>

          {watches.length > 0 && (
            <div className="mt-4">
              <span className={LABEL}>Recorded, never stopped</span>
              <ul className="mt-2 divide-y divide-border">
                {watches.map((line) => <Line key={line.policy ?? line.sentence} line={line}>{pushButton(line)}</Line>)}
              </ul>
            </div>
          )}

          {free.length > 0 && (
            <div className="mt-4">
              <span className={LABEL}>Free to delete</span>
              <ul className="mt-2 divide-y divide-border">
                {free.map((line) => <Line key={line.sentence} line={line} />)}
              </ul>
            </div>
          )}

          <Passes groups={pack.never_asked} live={live} />

          {pack.open_questions.length > 0 && (
            <div className="mt-4">
              <span className={LABEL}>What the files did not settle</span>
              <ul className="mt-2 list-disc space-y-1 pl-4 text-xs leading-relaxed text-secondary">
                {pack.open_questions.map((q) => <li key={q}>{q}</li>)}
              </ul>
            </div>
          )}
        </>
      )}

      {showChanges && changes && <Changes changes={changes.changes} stale={leftover} />}

      {list && (
        <div role="group" aria-label="Make room on the Short List" className="mt-4 rounded-lg border border-status-warning/30 p-3">
          <p role={full ? 'alert' : undefined} className="text-xs leading-relaxed text-secondary">
            The Short List holds {changes?.slots.cap ?? 10} lines that can stop your agent, and this pack needs{' '}
            {count(list.overBy, 'more slot')}. Turn off {count(list.overBy, 'line')} you need least, then turn on this pack.
          </p>
          <ul className="mt-2 divide-y divide-border">
            {list.candidates.map((line) => (
              <li key={line.id} className="flex items-center justify-between gap-3 py-1.5">
                <span className="min-w-0 text-xs text-secondary">{line.name}</span>
                <button
                  type="button"
                  className={`shrink-0 ${QUIET_BUTTON}`}
                  disabled={busy !== null}
                  aria-label={`Turn off ${line.name}`}
                  onClick={() => turnOff(line)}
                >
                  {busy === line.id ? 'Turning off…' : 'Turn off'}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {result && <Applied result={result} />}
      {chose && (
        <p role="status" className="mt-3 text-xs text-success">
          {live ? 'Saved. The pack that is on already does this.' : 'Saved. It takes effect when you turn on this pack.'}
        </p>
      )}

      {live && leftover.length > 0 && (
        <div role="group" aria-label="Left on from the older pack" className="mt-4 rounded-lg border border-border p-3">
          <span className={LABEL}>Left on from the older pack</span>
          <ul className="mt-2 divide-y divide-border">
            {leftover.map((line) => (
              <li key={line.id} className="flex items-center justify-between gap-3 py-1.5">
                <span className="min-w-0 text-xs leading-relaxed text-secondary">
                  <span className="text-primary">{line.name}</span>{' '}
                  {line.interrupts ? 'can still stop your agent.' : 'only records. It stops nothing.'}
                </span>
                <button
                  type="button"
                  className={`shrink-0 ${QUIET_BUTTON}`}
                  disabled={busy !== null}
                  aria-label={`Turn off ${line.name}`}
                  onClick={() => turnOff(line)}
                >
                  {busy === line.id ? 'Turning off…' : 'Turn off'}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {alert}

      <div className="mt-4 flex flex-wrap items-center gap-2">
        {!live && (
          <button type="button" className={PRIMARY_BUTTON} disabled={busy !== null || (list?.overBy ?? 0) > 0} onClick={turnOn}>
            {busy === 'apply' ? 'Turning on…' : 'Turn on this pack'}
          </button>
        )}
        {!live && status === 'proposed' && (
          <button type="button" className={QUIET_BUTTON} disabled={busy !== null} onClick={() => setStatus('dismissed')}>
            Not now
          </button>
        )}
        {!live && updatesOlderPack && (
          <button type="button" className={QUIET_BUTTON} aria-expanded={showChanges} onClick={() => setShowChanges((v) => !v)}>
            {showChanges ? 'Hide what changes' : 'See what changes'}
          </button>
        )}
        {live && (
          <button type="button" className={QUIET_BUTTON} aria-expanded={showLines} onClick={() => setShowLines((v) => !v)}>
            {showLines ? 'Hide its lines' : 'Show its lines'}
          </button>
        )}
      </div>
    </article>
  );
}

/**
 * The proof: the same recorded calls, under this pack and under the rules the
 * org had when it was written. Once the pack is on that second number is about
 * the past, so it is left out.
 */
function Replay({ replay, live }: { replay: RepoPackView['replay']; live: boolean }) {
  if (replay.calls === 0) {
    return (
      <p className="mt-3 text-sm leading-relaxed text-secondary">
        No recorded actions were found for this repository in the last 14 days, so there is nothing to try this pack on yet.
      </p>
    );
  }
  const shown = replay.stopped.length;
  return (
    <div className="mt-3">
      <p className="text-sm leading-relaxed text-secondary">
        On your last <strong className="font-medium tabular-nums text-primary">{replay.calls}</strong> recorded{' '}
        {replay.calls === 1 ? 'action' : 'actions'} this pack would have interrupted you{' '}
        <strong className="font-medium tabular-nums text-primary">{count(replay.interrupts_with_pack, 'time')}</strong>.
        {!live && (
          <>
            {' '}Your rules today would have interrupted you{' '}
            <strong className="font-medium tabular-nums text-primary">{count(replay.interrupts_now, 'time')}</strong>.
          </>
        )}
      </p>
      {shown > 0 && (
        <details className="group mt-2">
          <Summary>
            {shown < replay.interrupts_with_pack
              ? `The latest ${count(shown, 'call')} it would have stopped`
              : `The ${count(shown, 'call')} it would have stopped`}
          </Summary>
          <ul className="mt-2 divide-y divide-border border-l border-border pl-3">
            {replay.stopped.map((stop, i) => (
              <li key={i} className="py-2">
                <code className="block break-words font-mono text-xs text-primary">{stop.text}</code>
                <span className="mt-0.5 block text-xs leading-relaxed text-tertiary">
                  <Coded text={stop.reason} />
                  {stop.stopped_now && !live ? ' Your rules today stop this too.' : ''}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

/** The guard writes commands between backticks; show them as code. */
function Coded({ text }: { text: string }) {
  return text.split('`').map((part, i) => (i % 2 === 1 ? <code key={i} className="font-mono text-secondary">{part}</code> : part));
}

function Summary({ children }: { children: React.ReactNode }) {
  return (
    <summary className="inline-flex cursor-pointer list-none items-center gap-1 text-xs text-tertiary transition-colors hover:text-secondary motion-reduce:transition-none [&::-webkit-details-marker]:hidden">
      <ChevronRight size={13} aria-hidden="true" className="transition-transform group-open:rotate-90 motion-reduce:transition-none" />
      {children}
    </summary>
  );
}

function Line({ line, children }: { line: PackLine; children?: React.ReactNode }) {
  const { names: named, evidence } = line;
  return (
    <li className="py-2.5">
      <p className="break-words text-sm leading-relaxed text-secondary">{line.sentence}</p>
      {(named.length > 0 || evidence.length > 0) && (
        <details className="group mt-1">
          <Summary>{evidence.length > 0 ? 'Names and where they come from' : 'Names'}</Summary>
          <div className="mt-2 space-y-2 border-l border-border pl-3">
            {named.length > 0 && (
              <ul className="flex flex-wrap gap-1.5" aria-label="Names">
                {named.map((name) => (
                  <li key={name} className="break-all rounded border border-border px-1.5 py-0.5 font-mono text-[11px] text-secondary">{name}</li>
                ))}
              </ul>
            )}
            {evidence.length > 0 && (
              <ul className="space-y-1" aria-label="Evidence">
                {evidence.map((e, i) => (
                  <li key={i} className="text-xs leading-relaxed text-tertiary">
                    <code className="break-all font-mono text-secondary">{e.file}{e.line ? `:${e.line}` : ''}</code>{' '}
                    {e.note}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </details>
      )}
      {children}
    </li>
  );
}

const passCount = (groups: NeverAsked[]) => groups.reduce((n, group) => n + Math.max(1, group.names.length), 0);

/**
 * What the pack lets through. Closed, with the number in sight: the owner
 * approves these with the same click as the lines that ask.
 */
function Passes({ groups, live }: { groups: NeverAsked[]; live: boolean }) {
  if (groups.length === 0) return null;
  return (
    <div className="mt-4" role="group" aria-label="Never asked about">
      <span className={LABEL}>Never asked about</span>
      <p className="mt-2 text-sm leading-relaxed text-secondary">
        The lines above let these through without asking. A wrong name here is a hole in the pack
        {live ? '.' : ', so read them before you turn it on.'}
      </p>
      <details className="group mt-1">
        <Summary>{count(passCount(groups), 'thing')} it lets through</Summary>
        <ul className="mt-2 space-y-3 border-l border-border pl-3">
          {groups.map((group) => (
            <li key={group.what}>
              <p className="break-words text-xs leading-relaxed text-tertiary">
                <Coded text={group.what} />{group.names.length > 0 ? ` (${group.names.length})` : ''}
              </p>
              {group.names.length > 0 && (
                <ul className="mt-1 flex flex-wrap gap-1.5" aria-label={group.what.replaceAll('`', '')}>
                  {group.names.map((name) => (
                    <li key={name} className="break-all rounded border border-border px-1.5 py-0.5 font-mono text-[11px] text-secondary">{name}</li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}

/** The same in a comparison: what one rule lets through from now on, or no longer. Never shortened. */
function PassChange({ title, groups }: { title: string; groups: NeverAsked[] }) {
  if (groups.length === 0) return null;
  return (
    <span className="mt-1 block text-tertiary">
      <span className="text-secondary">{title}</span>
      {groups.map((group) => (
        <span key={group.what} className="block break-words pl-3">
          <Coded text={group.what} />{group.names.length > 0 ? `: ${group.names.join(', ')}` : ''}.
        </span>
      ))}
    </span>
  );
}

function Changes({ changes, stale }: { changes: RepoPackChange[]; stale: RepoPackPlan['stale'] }) {
  const writes = changes.filter((c) => c.change === 'add' || c.change === 'update');
  const off = changes.filter((c) => c.change === 'kept' && !c.active);
  const still = changes.length - writes.length - off.length;
  return (
    <div className="mt-4 rounded-lg border border-border p-3" role="region" aria-label="What changes">
      <span className={LABEL}>What changes</span>
      <ul className="mt-2 space-y-2 text-xs leading-relaxed text-secondary">
        {writes.map((c) => (
          <li key={c.name}>
            <span className="text-primary">{c.name}</span>{' '}
            {c.change === 'add' ? (c.interrupts ? 'is new.' : 'is new. It only records.') : c.change === 'update' && c.turns_on ? 'is off now and will be turned on.' : 'is rewritten.'}
            {c.change === 'update' && c.added.length > 0 && <span className="block text-tertiary">Adds {c.added.join(', ')}.</span>}
            {c.change === 'update' && c.removed.length > 0 && <span className="block text-tertiary">Drops {c.removed.join(', ')}.</span>}
            <PassChange title={c.change === 'add' ? 'Never asked about' : 'Never asked about from now on'} groups={c.lets_through} />
            {c.change === 'update' && <PassChange title="No longer let through" groups={c.no_longer_lets_through} />}
          </li>
        ))}
        {off.map((c) => <li key={c.name}><span className="text-primary">{c.name}</span> is off now and stays off.</li>)}
        {stale.map((s) => (
          <li key={s.id}>
            <span className="text-primary">{s.name}</span> is no longer part of the pack.{' '}
            {s.interrupts ? 'It can still stop your agent until you turn it off.' : 'It only records, and stays on until you turn it off.'}
          </li>
        ))}
        {still > 0 && <li className="text-tertiary">{count(still, 'line')} {still === 1 ? 'stays' : 'stay'} as {still === 1 ? 'it is' : 'they are'}.</li>}
      </ul>
    </div>
  );
}

function Applied({ result }: { result: ApplyResult }) {
  const there = result.unchanged.length + result.kept.length;
  const parts = [
    result.added.length > 0 ? `${count(result.added.length, 'line')} added` : '',
    result.updated.length > 0 ? `${count(result.updated.length, 'line')} updated` : '',
    there > 0 ? `${count(there, 'line')} already there` : '',
  ].filter(Boolean);
  const failed = result.errors.length > 0;
  return (
    <div role="status" className="mt-3 text-xs leading-relaxed">
      <p className={failed ? 'text-warning' : 'text-success'}>
        {failed ? 'Part of this pack is on' : 'This pack is on'}{parts.length > 0 ? `: ${parts.join(', ')}.` : '.'}{' '}
        <Link href="/policies" className={LINK}>See them under Policies</Link>
      </p>
      {result.errors.map((message) => <p key={message} className="mt-1 text-error">{message}</p>)}
      {result.keptOff.length > 0 && (
        <p className="mt-1 text-tertiary">Off before, and left off: {result.keptOff.join(', ')}.</p>
      )}
    </div>
  );
}
