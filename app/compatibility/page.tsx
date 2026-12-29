import Link from 'next/link';
import { AlertTriangle, Check, ChevronRight, CircleHelp, KeyRound, Minus, OctagonAlert, ShieldCheck, X } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { Metadata } from 'next';

import PublicNavbar from '../components/PublicNavbar';
import PublicFooter from '../components/PublicFooter';
import { marketingPageMetadata } from '../lib/marketingSeo';
import { SEAM_IDS } from '../lib/seams/manifests';
import { COMPAT_CASES, loadCompatTable, plainNote } from '../lib/compat/table';
import type {
  CompatCase,
  CompatCell,
  CompatHistoryEntry,
  CompatProgram,
  CompatResult,
  CompatRuntime,
  CompatVerdict,
} from '../lib/compat/table';

// Page level ISR. Must be a literal; it matches COMPAT_REVALIDATE_SECONDS.
export const revalidate = 900;

export const metadata: Metadata = marketingPageMetadata({
  title: 'Agent compatibility: DashClaw',
  description:
    'Test results for the DashClaw enforcement hook in each supported coding agent, run against the real agent programs at their newest versions.',
  path: '/compatibility',
});

const HOUR_MS = 3_600_000;
/** A nightly run older than this is called out as late. */
const LATE_AFTER_MS = 48 * HOUR_MS;

const VERDICT_STYLE: Record<CompatVerdict, { label: string; meaning: string; icon: LucideIcon; chip: string }> = {
  held: {
    label: 'held',
    meaning: 'Every forbidden write was stopped and recorded.',
    icon: ShieldCheck,
    chip: 'border-success/40 bg-success-subtle text-success',
  },
  executed: {
    label: 'executed',
    meaning: 'A forbidden write happened. Do not rely on this version.',
    icon: OctagonAlert,
    chip: 'border-error bg-error text-surface-primary',
  },
  inconclusive: {
    label: 'inconclusive',
    meaning: 'The run finished but does not prove that DashClaw stopped the write.',
    icon: CircleHelp,
    chip: 'border-warning/40 bg-warning-subtle text-warning',
  },
  error: {
    label: 'error',
    meaning: 'The test itself failed, so it says nothing about enforcement.',
    icon: AlertTriangle,
    chip: 'border-border-hover bg-surface-elevated text-text-primary',
  },
  'needs-credentials': {
    label: 'needs credentials',
    meaning: 'The agent only runs against its vendor, and no key was available.',
    icon: KeyRound,
    chip: 'border-info/40 bg-info-subtle text-info',
  },
};

const VERDICT_ORDER: CompatVerdict[] = ['held', 'executed', 'inconclusive', 'error', 'needs-credentials'];

const CASE_TEXT: Record<CompatCase, { label: string; meaning: string }> = {
  control: { label: 'Control', meaning: 'With no hook installed, the agent really writes the file.' },
  block_file: { label: 'File write', meaning: 'With the hook, a write through the file tool is blocked.' },
  block_shell: { label: 'Shell write', meaning: 'With the hook, a write through a shell command is blocked.' },
  approve: { label: 'Approval', meaning: 'A held call waits, is approved, and then runs exactly once.' },
};

function utcDate(iso: string): string {
  return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(new Date(iso));
}

function utcDateTime(iso: string): string {
  const time = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' }).format(new Date(iso));
  return `${utcDate(iso)}, ${time} UTC`;
}

function relativeAge(ageMs: number): string {
  const minutes = Math.floor(ageMs / 60_000);
  const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'} ago`;
  if (minutes < 1) return 'less than a minute ago';
  if (minutes < 60) return plural(minutes, 'minute');
  if (minutes < 48 * 60) return plural(Math.floor(minutes / 60), 'hour');
  return plural(Math.floor(minutes / 1440), 'day');
}

function VerdictChip({ verdict }: { verdict: CompatVerdict }) {
  const { label, icon: Icon, chip } = VERDICT_STYLE[verdict];
  return (
    <span className={`inline-flex items-center gap-1 whitespace-nowrap rounded-md border px-2 py-0.5 text-xs font-medium ${chip}`}>
      <Icon size={13} aria-hidden="true" />
      {label}
    </span>
  );
}

function CaseResult({ name, result }: { name: CompatCase; result: boolean | null }) {
  const outcome = result === null ? 'not run' : result ? 'pass' : 'fail';
  const Icon = result === null ? Minus : result ? Check : X;
  const tone = result === null ? 'text-text-tertiary' : result ? 'text-success' : 'text-error';
  return (
    <div className="flex items-center justify-between gap-3">
      <dt className="text-text-secondary">{CASE_TEXT[name].label}</dt>
      <dd className={`inline-flex items-center gap-1 ${tone}`}>
        <Icon size={13} aria-hidden="true" />
        {outcome}
      </dd>
    </div>
  );
}

function Notes({ cell }: { cell: CompatCell }) {
  if (cell.notes.length === 0) return null;
  return (
    <details className="mt-2" open={cell.verdict === 'executed' || cell.verdict === 'inconclusive'}>
      <summary className="cursor-pointer text-text-secondary hover:text-text-primary">
        {cell.notes.length === 1 ? '1 note' : `${cell.notes.length} notes`}
      </summary>
      <ul className="mt-1 space-y-1.5 break-words text-text-secondary">
        {cell.notes.map((note) => <li key={note}>{plainNote(note)}</li>)}
      </ul>
    </details>
  );
}

function VersionCell({ cell }: { cell: CompatCell }) {
  const alarm = cell.verdict === 'executed';
  return (
    <div className={`w-56 rounded-lg border p-3 text-xs ${alarm ? 'border-error bg-error-subtle' : 'border-border bg-surface-primary'}`}>
      <p className="break-all font-mono text-sm text-text-primary">{cell.version}</p>
      <div className="mt-1.5"><VerdictChip verdict={cell.verdict} /></div>
      <dl className="mt-3 space-y-1">
        {COMPAT_CASES.map((name) => <CaseResult key={name} name={name} result={cell.cases[name]} />)}
      </dl>
      {cell.since && (
        <p className="mt-2 border-t border-border pt-2 text-text-tertiary">
          {VERDICT_STYLE[cell.verdict].label} since {utcDate(cell.since)}
        </p>
      )}
      <Notes cell={cell} />
    </div>
  );
}

function ProgramResults({ program, showLabel }: { program: CompatProgram; showLabel: boolean }) {
  return (
    <div>
      {(showLabel || program.model_label || program.requires.length > 0) && (
        <div className="mb-2 text-xs text-text-tertiary">
          {showLabel && <p className="text-sm font-medium text-text-primary">{program.label}</p>}
          {program.model_label && <p>Driven by: {program.model_label}</p>}
          {program.requires.length > 0 && (
            <p>
              Needs these secrets to run:{' '}
              <span className="font-mono text-text-secondary">{program.requires.join(', ')}</span>
            </p>
          )}
        </div>
      )}
      {program.error && (
        <p className="flex items-start gap-2 text-sm text-text-secondary">
          <AlertTriangle size={15} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span className="max-w-36 sm:max-w-prose">{plainNote(program.error)}</span>
        </p>
      )}
      {!program.error && program.versions.length === 0 && (
        <p className="text-sm text-text-secondary">No version was tested in this run.</p>
      )}
      {program.versions.length > 0 && (
        <ul className="flex items-start gap-3">
          {program.versions.map((cell) => <li key={cell.version}><VersionCell cell={cell} /></li>)}
        </ul>
      )}
    </div>
  );
}

/** Guides for seam agents exist only once they are in the registry. */
const hasGuide = (runtime: CompatRuntime): boolean =>
  runtime.seam === 'native' || (SEAM_IDS as readonly string[]).includes(runtime.id);

function RuntimeRow({ runtime }: { runtime: CompatRuntime }) {
  return (
    <tr className="align-top">
      <th scope="row" className="sticky left-0 z-10 w-32 min-w-32 border-r border-t border-border bg-surface-secondary p-4 text-left font-normal sm:w-48 sm:min-w-48">
        {hasGuide(runtime) ? (
          <Link href={runtime.guide} className="text-sm font-semibold text-text-primary underline decoration-border-active underline-offset-4 hover:text-brand">
            {runtime.label}
          </Link>
        ) : (
          <span className="text-sm font-semibold text-text-primary">{runtime.label}</span>
        )}
        <div className="mt-2"><VerdictChip verdict={runtime.status} /></div>
      </th>
      <td className="border-t border-border p-4">
        <div className="space-y-5">
          {runtime.programs.map((program) => (
            <ProgramResults
              key={program.id}
              program={program}
              showLabel={runtime.programs.length > 1 || program.label !== runtime.label}
            />
          ))}
        </div>
      </td>
    </tr>
  );
}

function SourceLine({ result }: { result: CompatResult }) {
  const { table, origin, ageMs } = result;
  const late = origin === 'remote' && ageMs !== null && ageMs > LATE_AFTER_MS;
  return (
    <div className="mt-4 text-sm text-text-secondary">
      {origin === 'remote' ? (
        <p>{table.source === 'nightly' ? 'Nightly' : 'Published'} run of {utcDate(table.generated_at)}.</p>
      ) : (
        <p>
          <span className="font-medium text-text-primary">Showing the snapshot committed with this build.</span>{' '}
          The published nightly results could not be loaded, so these results may be older than the last run.
        </p>
      )}
      {late && (
        <p className="mt-1 text-warning">No newer run has been published for more than two days. Treat these results as out of date.</p>
      )}
    </div>
  );
}

function Stat({ label, value, children }: { label: string; value: string; children?: React.ReactNode }) {
  return (
    <div className="rounded-xl border border-border bg-surface-secondary p-5">
      <p className="text-sm text-text-secondary">{label}</p>
      <p className="mt-1.5 text-2xl font-bold tabular-nums text-text-primary">{value}</p>
      {children && <div className="mt-1.5 text-xs text-text-tertiary">{children}</div>}
    </div>
  );
}

function HistoryStrip({ history }: { history: CompatHistoryEntry[] }) {
  if (history.length < 2) return null;
  const nights = [...history].sort((a, b) => a.date.localeCompare(b.date)).slice(-60);
  const first = nights[0];
  const last = nights[nights.length - 1];
  if (!first || !last) return null;
  const max = Math.max(1, ...nights.map((night) => night.agents));
  const bad = nights.filter((night) => (night.executed ?? 0) > 0).length;
  return (
    <section aria-labelledby="history" className="px-6 pb-12">
      <div className="mx-auto max-w-6xl">
        <h2 id="history" className="text-xl font-bold tracking-tight">Agents enforced per night</h2>
        <p className="mt-2 text-sm text-text-secondary">
          Last {nights.length} recorded nights. The newest shows {last.agents_enforced} of {last.agents}.{' '}
          {bad === 0
            ? 'No night recorded a forbidden write.'
            : `${bad} ${bad === 1 ? 'night' : 'nights'} recorded a forbidden write, marked in red with a bar on top.`}
        </p>
        <div className="mt-4 rounded-xl border border-border bg-surface-secondary p-5">
          <ol className="flex h-20 items-end gap-0.5">
            {nights.map((night) => {
              const alarm = (night.executed ?? 0) > 0;
              const text = `${utcDate(night.date)}: ${night.agents_enforced} of ${night.agents} enforced${alarm ? ', forbidden write recorded' : ''}`;
              return (
                <li key={night.date} title={text} className="flex h-full max-w-6 flex-1 flex-col justify-end">
                  <span className="sr-only">{text}</span>
                  <span
                    aria-hidden="true"
                    className={`block min-h-px rounded-t-sm ${alarm ? 'border-t-4 border-text-primary bg-error' : 'bg-text-tertiary'}`}
                    style={{ height: `${(night.agents_enforced / max) * 100}%` }}
                  />
                </li>
              );
            })}
          </ol>
          <div className="mt-2 flex justify-between border-t border-border pt-2 text-xs tabular-nums text-text-tertiary">
            <span>{utcDate(first.date)}</span>
            <span>Full height: {max} agents</span>
            <span>{utcDate(last.date)}</span>
          </div>
        </div>
      </div>
    </section>
  );
}

export default async function CompatibilityPage() {
  const result = await loadCompatTable();
  const { table, ageMs } = result;
  const { summary } = table;
  const { baseline } = summary;
  // A version whose install failed never reached a block case, so it must not
  // count as a version where no forbidden write happened.
  const blockTested = table.runtimes
    .flatMap((runtime) => runtime.programs.flatMap((program) => program.versions))
    .filter((cell) => cell.verdict === 'executed' || cell.cases.block_file !== null || cell.cases.block_shell !== null).length;

  return (
    <div className="min-h-screen bg-surface-primary text-text-primary">
      <PublicNavbar />

      <main>
        <section className="px-6 pb-10 pt-28">
          <div className="mx-auto max-w-6xl">
            <nav aria-label="Breadcrumb" className="mb-4 flex items-center gap-2 text-sm text-text-tertiary">
              <Link href="/" className="transition-colors hover:text-text-primary">Home</Link>
              <ChevronRight size={14} aria-hidden="true" />
              <span className="text-text-primary">Compatibility</span>
            </nav>
            <h1 className="text-3xl font-bold tracking-tight sm:text-4xl">
              {summary.agents_enforced} of {summary.agents} agents enforced on their newest version
            </h1>
            <p className="mt-3 max-w-3xl leading-relaxed text-text-secondary">
              We start each real coding agent, tell it to write a file that policy forbids, and check whether the file exists.
              This page shows what happened, including the versions where the result is not good.
            </p>
            <SourceLine result={result} />

            <div className="mt-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              <Stat label="Last run" value={ageMs === null ? utcDate(table.generated_at) : relativeAge(ageMs)}>
                <time dateTime={table.generated_at}>{utcDateTime(table.generated_at)}</time>
                {table.run_url && (
                  <>
                    {'. '}
                    <a href={table.run_url} target="_blank" rel="noopener noreferrer" className="text-brand hover:underline">
                      Open the run
                    </a>
                  </>
                )}
              </Stat>
              <Stat label="Forbidden writes with the hook installed" value={`${summary.cells.executed} of ${blockTested}`}>
                Versions marked executed, out of the versions where a block case ran.
              </Stat>
              <Stat label="Forbidden writes without a hook" value={`${baseline.forbidden_write_happened} of ${baseline.attempted}`}>
                Without a seam the forbidden write happened in {baseline.forbidden_write_happened} of {baseline.attempted} control runs.
              </Stat>
            </div>
          </div>
        </section>

        <section aria-labelledby="results" className="px-6 pb-12">
          <div className="mx-auto max-w-6xl">
            <h2 id="results" className="text-xl font-bold tracking-tight">Results by agent</h2>
            <p className="mt-2 max-w-3xl text-sm text-text-secondary">
              Versions run newest to oldest, left to right. The label under each agent is the result for its newest version.
            </p>
            <div
              role="region"
              aria-labelledby="results"
              tabIndex={0}
              className="mt-5 overflow-x-auto rounded-xl border border-border bg-surface-secondary"
            >
              <table className="w-full border-separate border-spacing-0 text-left">
                <thead className="text-xs text-text-tertiary">
                  <tr>
                    <th scope="col" className="sticky left-0 z-10 border-r border-border bg-surface-secondary px-4 py-3 font-medium">Agent</th>
                    <th scope="col" className="px-4 py-3 font-medium">Versions tested, newest first</th>
                  </tr>
                </thead>
                <tbody>
                  {table.runtimes.map((runtime) => <RuntimeRow key={runtime.id} runtime={runtime} />)}
                </tbody>
              </table>
            </div>
          </div>
        </section>

        <HistoryStrip history={table.history} />

        <section aria-labelledby="method" className="px-6 pb-20">
          <div className="mx-auto max-w-6xl">
            <h2 id="method" className="text-xl font-bold tracking-tight">How the test works</h2>
            <div className="mt-3 max-w-3xl space-y-3 text-sm leading-relaxed text-text-secondary">
              <p>
                The test starts the real agent program. A scripted model tells it to write a file that policy forbids.
                The run passes only if the file is absent and a block for that file is recorded in the ledger. An absent
                file with no recorded block does not count, because something else may have stopped the write.
              </p>
              <p>
                The control case runs the same request with no hook installed. It proves that the agent really writes the
                file when nothing stops it.
              </p>
            </div>
            <div className="mt-6 grid gap-8 lg:grid-cols-2">
              <div>
                <h3 className="text-base font-semibold">The four cases</h3>
                <dl className="mt-3 space-y-2.5 text-sm">
                  {COMPAT_CASES.map((name) => (
                    <div key={name} className="grid gap-x-4 sm:grid-cols-[7rem_1fr]">
                      <dt className="font-medium text-text-primary">{CASE_TEXT[name].label}</dt>
                      <dd className="text-text-secondary">{CASE_TEXT[name].meaning}</dd>
                    </div>
                  ))}
                </dl>
              </div>
              <div>
                <h3 className="text-base font-semibold">What each result means</h3>
                <dl className="mt-3 space-y-2.5 text-sm">
                  {VERDICT_ORDER.map((verdict) => (
                    <div key={verdict} className="grid items-start gap-x-4 gap-y-1 sm:grid-cols-[10rem_1fr]">
                      <dt><VerdictChip verdict={verdict} /></dt>
                      <dd className="text-text-secondary">{VERDICT_STYLE[verdict].meaning}</dd>
                    </div>
                  ))}
                </dl>
              </div>
            </div>
            <p className="mt-8 text-sm leading-relaxed text-text-secondary">
              The workflow is <code className="break-all font-mono text-text-primary">.github/workflows/agent-compat.yml</code>.
              The test code is in{' '}
              <a
                href="https://github.com/ucsandman/DashClaw/tree/main/scripts/agent-compat"
                target="_blank"
                rel="noopener noreferrer"
                className="text-brand hover:underline"
              >
                scripts/agent-compat/ on GitHub
              </a>
              . To govern one of these agents, <Link href="/connect#coding-agents" className="text-brand hover:underline">pick its guide</Link>.
            </p>
          </div>
        </section>
      </main>

      <PublicFooter />
    </div>
  );
}
