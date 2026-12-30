import Link from 'next/link';
import { ArrowRight, ChevronRight } from 'lucide-react';

import DecisionBadge from './DecisionBadge';
import ShortListExplainer from './ShortListExplainer';
import StopsTrialCta from './StopsTrialCta';
import type { StopEntry, StopMode, StopPack, StopsMeta } from './types';
import {
  entryStance,
  headlineRun,
  othersInstallInWatch,
  packNoun,
  packPhrase,
  resolveBestStop,
  shellPrompt,
  stopCountLabel,
  summarizeRun,
  unlockParts,
} from './verdicts';

const AUTHORSHIP_LINE =
  "Written by DashClaw's AI maintainer. Verdicts are produced by running the shipped guard code, not typed by hand.";

/** The groups, in page order. What a fresh install holds comes first. */
const GROUPS: ReadonlyArray<{ stance: StopMode; id: string; title: string; blurb: string }> = [
  {
    stance: 'default',
    id: 'stops-held-default',
    title: 'Held on a fresh install',
    blurb: 'The default pack holds these with nothing else installed.',
  },
  {
    stance: 'installed',
    id: 'stops-held-installed',
    title: 'Held once the pack is installed',
    blurb: 'A fresh install lets these run. Each is held once you install the pack named on its row.',
  },
  {
    stance: 'short-list',
    id: 'stops-held-short-list',
    title: 'Held once the rule is on your Short List',
    blurb: 'A fresh install lets these run. Each is held once you put the rule named on its row on your Short List.',
  },
  {
    stance: 'none',
    id: 'stops-held-none',
    title: 'No rule aimed at these',
    blurb:
      'A fresh install lets these run, and no shipped rule that is about the command holds them. They have no page.',
  },
];

export interface StopsIndexProps {
  /**
   * Every tested entry, in catalog order. An entry links to its page only
   * when the data module publishes it. The rest are still listed, so the
   * index never hides a command the guard lets through.
   */
  entries: StopEntry[];
  packs: StopPack[];
  meta: StopsMeta;
  /** The Short List cap, read from the product's own constant. The number is stated only when given. */
  shortListCap?: number;
}

/**
 * The /stops index body. Entries are grouped by what it takes to stop them:
 * held on a fresh install first, then held once a rule is on the Short List.
 * Every count on the page is taken from the entries it is given.
 */
export default function StopsIndex({ entries, packs, meta, shortListCap }: StopsIndexProps) {
  const defaultPack = packs.find((pack) => pack.isDefault) ?? null;
  const noun = packNoun(packs);
  const watch = othersInstallInWatch(packs);
  const grouped = GROUPS.map((group) => ({
    ...group,
    entries: entries.filter((entry) => entryStance(entry, packs) === group.stance),
  }));
  const hasIncidents = entries.some((entry) => entry.kind === 'incident');
  const count = (stance: StopMode) => grouped.find((group) => group.stance === stance)?.entries.length ?? 0;

  return (
    <div className="mx-auto max-w-4xl">
      <nav aria-label="Breadcrumb" className="mb-8 flex flex-wrap items-center gap-2 text-sm text-text-tertiary">
        <Link href="/" className="transition-colors hover:text-text-primary">
          Home
        </Link>
        <ChevronRight size={14} aria-hidden="true" />
        <span className="text-text-secondary">What it stops</span>
      </nav>

      <header>
        <p className="font-mono text-[11px] font-semibold uppercase tracking-[0.18em] text-text-tertiary">
          Evidence, per command
        </p>
        <h1 className="mt-3 text-3xl font-bold leading-tight tracking-tight text-text-primary [text-wrap:balance] sm:text-4xl">
          What DashClaw stops, and what it lets through
        </h1>
        <p className="mt-4 max-w-3xl text-lg leading-relaxed text-text-secondary">
          One page per dangerous command class{hasIncidents ? ' and per public AI agent incident' : ''}. Each page
          shows what the shipped guard does with the literal command, under every shipped policy pack.
        </p>
        <p className="mt-4 max-w-3xl leading-relaxed text-text-secondary">
          No verdict here is typed by hand. A generator sends each command through the shipped hook code and the
          shipped guard evaluator, once per pack, and these pages render the output.
        </p>
        {defaultPack ? (
          <p data-testid="stops-index-default" className="mt-4 max-w-3xl leading-relaxed text-text-secondary">
            A fresh install runs the default pack,{' '}
            <span className="font-medium text-text-primary">{defaultPack.name}</span>. Of the {entries.length}{' '}
            commands tested here, it holds {count('default')}.
            {count('installed') > 0 ? (
              <>
                {' '}
                {count('installed')} more {be(count('installed'))} held once another pack is installed.
              </>
            ) : null}
            {count('short-list') > 0 ? (
              <>
                {' '}
                {count('short-list')} more {be(count('short-list'))} held once a rule is on your Short List.
              </>
            ) : null}
            {count('none') > 0 ? (
              <>
                {' '}
                {count('none')} {be(count('none'))} not held by any rule aimed at {count('none') === 1 ? 'it' : 'them'}.
              </>
            ) : null}
          </p>
        ) : null}
        <p data-testid="stops-short-list-explainer" className="mt-4 max-w-3xl leading-relaxed text-text-secondary">
          <ShortListExplainer cap={shortListCap} />
          {watch ? (
            <>
              {' '}
              Every pack except the default installs in Watch: its lines record and warn, and none can interrupt
              until you add them to the Short List.
            </>
          ) : null}
        </p>

        <dl
          data-testid="stops-index-meta"
          className="mt-6 flex flex-wrap gap-x-6 gap-y-2 font-mono text-xs text-text-tertiary"
        >
          <Stat term="Tested" value={String(entries.length)} />
          <Stat term="Held on a fresh install" value={String(count('default'))} />
          <Stat term={noun === 'packs' ? 'Packs' : 'Packs and modes'} value={String(packs.length)} />
          <Stat term="Generated" value={meta.generatedAt} />
          <Stat term="DashClaw" value={meta.dashclawVersion} />
        </dl>
      </header>

      {entries.length === 0 ? (
        <p className="mt-12 rounded-xl border border-border bg-surface-secondary px-5 py-6 text-text-secondary">
          No commands are listed yet.
        </p>
      ) : null}

      {grouped.map((group) =>
        group.entries.length > 0 ? (
          <section key={group.id} aria-labelledby={group.id} data-stops-group={group.stance} className="mt-12">
            <h2
              id={group.id}
              className="flex items-baseline gap-3 text-xl font-semibold tracking-tight text-text-primary sm:text-2xl"
            >
              {group.title}
              <span className="font-mono text-sm font-normal tabular-nums text-text-tertiary">
                {group.entries.length}
              </span>
            </h2>
            <p className="mb-4 mt-2 max-w-3xl leading-relaxed text-text-secondary">{group.blurb}</p>
            <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface-secondary">
              {group.entries.map((entry) => (
                <li key={entry.slug}>
                  <EntryRow entry={entry} packs={packs} noun={noun} stance={group.stance} />
                </li>
              ))}
            </ul>
          </section>
        ) : null,
      )}

      <section
        aria-labelledby="stops-index-cta"
        className="mt-14 rounded-2xl border border-border bg-surface-secondary px-6 py-8 sm:px-8"
      >
        <h2 id="stops-index-cta" className="text-xl font-semibold tracking-tight text-text-primary sm:text-2xl">
          Put the guard in front of your own agent
        </h2>
        <p data-testid="stops-index-cta-body" className="mt-3 max-w-2xl leading-relaxed text-text-secondary">
          The hosted trial opens an Approvals inbox in your browser.
          {defaultPack ? (
            <>
              {' '}
              It starts on the default pack, {defaultPack.name}, which holds the first group on this page and
              nothing else.
            </>
          ) : null}{' '}
          A rule from another pack holds a command only after you add it to the Short List. Hard enforcement
          applies at the Claude Code, Codex, Hermes and OpenClaw hook seams. Other integrations are cooperative.
        </p>
        <div className="mt-6 flex flex-col gap-4 sm:flex-row sm:items-center">
          <StopsTrialCta slug="index" placement="index" />
          <Link
            href="/self-host"
            className="inline-flex items-center gap-1.5 text-sm text-text-secondary underline underline-offset-4 decoration-border-hover transition-colors hover:text-text-primary"
          >
            Self host instead <ArrowRight size={14} aria-hidden="true" />
          </Link>
        </div>
      </section>

      <footer
        data-testid="stops-provenance"
        className="mt-14 border-t border-border pt-6 text-xs leading-relaxed text-text-tertiary"
      >
        <p>
          Generated <span className="tabular-nums text-text-secondary">{meta.generatedAt}</span> from DashClaw{' '}
          <span className="font-mono tabular-nums text-text-secondary">{meta.dashclawVersion}</span>. Hook code:{' '}
          <span className="font-mono text-text-secondary">{meta.hookFile}</span>. Guard evaluator:{' '}
          <span className="font-mono text-text-secondary">{meta.evaluatorFile}</span>. Regenerate with{' '}
          <span className="font-mono text-text-secondary">{meta.reproduce}</span>.
        </p>
        <p className="mt-2">{AUTHORSHIP_LINE}</p>
      </footer>
    </div>
  );
}

function be(count: number): string {
  return count === 1 ? 'is' : 'are';
}

function Stat({ term, value }: { term: string; value: string }) {
  return (
    <div className="flex items-baseline gap-2">
      <dt className="uppercase tracking-[0.14em]">{term}</dt>
      <dd className="tabular-nums text-text-primary">{value}</dd>
    </div>
  );
}

const ROW_LAYOUT = 'grid gap-3 px-4 py-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center sm:gap-6 sm:px-5';

/**
 * One tested command. It links to its page when the data module publishes
 * one. Otherwise it is listed as plain text with the same facts.
 */
function EntryRow({
  entry,
  packs,
  noun,
  stance,
}: {
  entry: StopEntry;
  packs: StopPack[];
  noun: string;
  stance: StopMode;
}) {
  const run = headlineRun(entry);
  const summary = run ? summarizeRun(run, packs) : null;
  const prompt = run ? shellPrompt(run.shell) : null;
  const unlock = stance === 'default' || stance === 'none' ? null : unlockParts(resolveBestStop(entry, packs));
  const shortListCount = summary?.shortListStoppers.length ?? 0;

  const body = (
    <>
      <span className="min-w-0">
        <span className="flex items-start gap-2 font-semibold text-text-primary">
          {entry.title}
          {entry.publishable ? (
            <ArrowRight
              size={14}
              className="mt-1.5 shrink-0 text-text-disabled transition-colors group-hover:text-text-secondary"
              aria-hidden="true"
            />
          ) : null}
        </span>
        {entry.incident ? (
          <span className="mt-0.5 block text-xs text-text-tertiary">
            Public incident, <span className="tabular-nums">{entry.incident.date}</span>, {entry.incident.agent}
          </span>
        ) : null}
        {run ? (
          <span className="mt-1.5 flex gap-2 font-mono text-xs text-text-secondary sm:text-sm">
            {prompt ? (
              <span className="select-none text-text-disabled" aria-hidden="true">
                {prompt}
              </span>
            ) : null}
            <span className="min-w-0 truncate">{run.display}</span>
          </span>
        ) : null}
        {unlock ? (
          <span data-testid="stops-row-unlock" className="mt-2 block text-xs leading-relaxed text-text-tertiary">
            {unlock.via === 'short-list' ? (
              unlock.rule ? (
                <>
                  {unlock.verb === 'blocked' ? 'Blocked' : 'Held'} by the{' '}
                  <span className="text-text-secondary">{unlock.rule}</span> rule from {packPhrase(unlock.pack)},
                  once it is on your Short List.
                </>
              ) : (
                <>
                  {unlock.verb === 'blocked' ? 'Blocked' : 'Held'} by {packPhrase(unlock.pack)}, once its rules are
                  on your Short List.
                </>
              )
            ) : (
              <>
                {unlock.verb === 'blocked' ? 'Blocked' : 'Held'} by {packPhrase(unlock.pack)}, once it is
                installed.
              </>
            )}
          </span>
        ) : null}
      </span>
      <span className="flex flex-wrap items-center gap-x-4 gap-y-2 sm:flex-col sm:items-end sm:gap-y-1.5">
        <span className="inline-flex items-center gap-2 text-xs text-text-tertiary">
          Fresh install
          <DecisionBadge decision={entry.defaultDecision} />
        </span>
        {summary ? (
          <span className="text-xs tabular-nums text-text-secondary sm:text-right">
            <span data-testid="stops-row-count" className="block">
              {stopCountLabel(summary.stoppers.length, summary.total, noun)}
            </span>
            {shortListCount > 0 ? (
              <span data-testid="stops-row-short-list" className="block text-text-tertiary">
                {shortListCount} more on the Short List
              </span>
            ) : null}
          </span>
        ) : null}
      </span>
    </>
  );

  if (!entry.publishable) {
    return (
      <div data-unlisted-row={entry.slug} className={ROW_LAYOUT}>
        {body}
      </div>
    );
  }
  return (
    <Link
      href={`/stops/${entry.slug}`}
      data-stop-row={entry.slug}
      className={`group transition-colors hover:bg-surface-tertiary ${ROW_LAYOUT}`}
    >
      {body}
    </Link>
  );
}
