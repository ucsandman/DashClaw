import Link from 'next/link';
import { ArrowRight, ArrowUpRight, ChevronRight } from 'lucide-react';

import CopyableCodeBlock from '../CopyableCodeBlock';
import DecisionBadge from './DecisionBadge';
import ShortListExplainer from './ShortListExplainer';
import StopsTrialCta from './StopsTrialCta';
import TerminalBlock from './TerminalBlock';
import VerdictTable from './VerdictTable';
import type { StopEntry, StopMode, StopOutcome, StopPack, StopRun, StopsMeta } from './types';
import {
  decisionLabel,
  defaultFollowUp,
  defaultSentence,
  entryStance,
  freshInstallSentence,
  hasReconstruction,
  headlineRun,
  isRiskScoreRule,
  joinNames,
  nothingHoldsSentence,
  othersInstallInWatch,
  packNoun,
  packPhrase,
  resolveBestStop,
  safeTwinBestSentence,
  shortListCountLabel,
  shortListSentence,
  stopCountLabel,
  stoppersSentence,
  summarizeRun,
  unlockParts,
} from './verdicts';
import type { PackRow, RunSummary, UnlockParts } from './verdicts';

const REPO_URL = 'https://github.com/ucsandman/DashClaw';
const ENFORCEMENT_DOC_URL = `${REPO_URL}/blob/main/docs/architecture/enforcement-boundary.md`;
const FALLBACK_REPRODUCE = 'npm run stops:generate';
const FALLBACK_RECONSTRUCTION_NOTE =
  'The exact command is not public. The command on this page is a rebuilt equivalent, labelled as a reconstruction.';

const AUTHORSHIP_LINE =
  "Written by DashClaw's AI maintainer. Verdicts are produced by running the shipped guard code, not typed by hand.";

const EYEBROW = 'font-mono text-[11px] font-semibold uppercase tracking-[0.18em] text-text-tertiary';
const STRONG = 'font-semibold text-text-primary';

export interface StopDetailProps {
  entry: StopEntry;
  packs: StopPack[];
  meta: StopsMeta;
  /** Related entries, already resolved to publishable ones by the page. */
  related: StopEntry[];
  /** The Short List cap, read from the product's own constant. The number is stated only when given. */
  shortListCap?: number;
}

/**
 * One /stops/[slug] page body: a dangerous command class or a public incident,
 * with what the shipped guard does with the literal command under every
 * shipped policy pack. It takes plain props and renders only what it is
 * given, so the same component runs against the data module and against a
 * test fixture.
 *
 * The first thing under the title is the out of the box verdict. It is
 * worded from the default pack's own verdict, so a page can say a fresh
 * install holds a command only when the data says the default pack holds it.
 */
export default function StopDetail({ entry, packs, meta, related, shortListCap }: StopDetailProps) {
  const headline = headlineRun(entry);
  const summary = headline ? summarizeRun(headline, packs) : null;
  const variants = entry.runs.slice(1);
  const incident = entry.incident;
  const reconstruction = hasReconstruction(entry);
  const noun = packNoun(packs);
  const watch = othersInstallInWatch(packs);
  const defaultPack = packs.find((pack) => pack.isDefault) ?? null;
  // 'default' holds only when the default pack's own verdict is a stop. Otherwise the stance is
  // whatever the run data can prove: an add on pack as installed, a pack on the Short List, or nothing.
  const mode: StopMode = entryStance(entry, packs);
  const defaultStops = mode === 'default';
  const best = defaultStops ? null : resolveBestStop(entry, packs);
  const unlock = unlockParts(best);
  // Said in place of a pack name when nothing can be named.
  const nothingHolds = nothingHoldsSentence(summary?.shortListStoppers.length ?? 0);
  const twinUnderBest = unlock && entry.bestSafeTwinVerdict ? entry.bestSafeTwinVerdict : null;

  return (
    <article className="mx-auto max-w-4xl">
      <nav aria-label="Breadcrumb" className="mb-8 flex flex-wrap items-center gap-2 text-sm text-text-tertiary">
        <Link href="/" className="transition-colors hover:text-text-primary">
          Home
        </Link>
        <ChevronRight size={14} aria-hidden="true" />
        <Link href="/stops" className="transition-colors hover:text-text-primary">
          What it stops
        </Link>
        <ChevronRight size={14} aria-hidden="true" />
        <span className="text-text-secondary">{entry.title}</span>
      </nav>

      <header>
        <p className={EYEBROW}>
          {incident ? (
            <>
              Public incident
              <span className="mx-2 text-text-disabled" aria-hidden="true">/</span>
              {incident.date}
              <span className="mx-2 text-text-disabled" aria-hidden="true">/</span>
              {incident.agent}
            </>
          ) : (
            'Dangerous command class'
          )}
        </p>
        <h1 className="mt-3 text-3xl font-bold leading-tight tracking-tight text-text-primary [text-wrap:balance] sm:text-4xl">
          {entry.title}
        </h1>

        <div className="mt-5 flex flex-col items-start gap-3 rounded-xl border border-border bg-surface-secondary px-4 py-4 sm:flex-row sm:gap-4 sm:px-5">
          <span className="shrink-0 sm:mt-0.5">
            <DecisionBadge decision={entry.defaultDecision} size="md" />
          </span>
          <p data-testid="stops-fresh-install" className="text-lg font-medium leading-snug text-text-primary">
            {freshInstallSentence(entry.defaultDecision)}
            {defaultStops ? null : (
              <>
                {' '}
                <UnlockSentence unlock={unlock} nothingHolds={nothingHolds} />
              </>
            )}
          </p>
        </div>

        <p className="mt-5 max-w-3xl text-lg leading-relaxed text-text-secondary">{entry.summary}</p>
      </header>

      {headline ? (
        <section aria-labelledby="stops-command" className="mt-8">
          <h2 id="stops-command" className="sr-only">
            The command
          </h2>
          <TerminalBlock run={headline} label="The literal command sent to the guard" />
          <p className="mt-2.5 text-xs leading-relaxed text-text-tertiary">
            Sent to the hook as a <span className="font-mono text-text-secondary">{headline.tool}</span> call.
            The hook classifies it as{' '}
            <span className="font-mono text-text-secondary">{headline.hook.actionType}</span> with risk score{' '}
            <span className="font-mono tabular-nums text-text-secondary">{headline.hook.riskScore}</span>.
            {headline.reconstruction ? (
              <>
                {' '}
                This command is a reconstruction.{' '}
                <a
                  href="#stops-reconstruction"
                  className="text-text-secondary underline underline-offset-4 decoration-border-hover transition-colors hover:text-text-primary"
                >
                  Read the note
                </a>
                .
              </>
            ) : null}
          </p>
        </section>
      ) : null}

      {headline && summary ? (
        <section aria-labelledby="stops-verdict" className="mt-10">
          <h2 id="stops-verdict" className={EYEBROW}>
            What the guard does with it
          </h2>

          <div className={`mt-3 grid gap-3 ${best ? 'sm:grid-cols-2' : ''}`}>
            {summary.defaultRow ? (
              <VerdictCard
                testId="stops-default-verdict"
                label="As installed"
                packLabel={`Default pack, ${summary.defaultRow.pack.name}`}
                outcome={summary.defaultRow.installed}
                sentence={defaultSentence(entry.defaultDecision)}
                note={defaultFollowUp(entry.defaultDecision)}
              />
            ) : null}
            {best ? (
              <VerdictCard
                testId="stops-best-verdict"
                label={best.via === 'short-list' ? 'On the Short List' : 'As installed'}
                packLabel={best.singleRule ? `${best.pack.name}, one rule` : best.pack.name}
                outcome={best.verdict}
                sentence={`${decisionLabel(best.verdict.decision)} by ${best.pack.name}.`}
                note={bestNote(best.pack, best.via, best.singleRule ? unlock?.rule ?? null : null, isRiskScoreRule(best))}
              />
            ) : null}
          </div>

          <div className="mt-8 max-w-3xl space-y-2 leading-relaxed text-text-secondary">
            <p data-testid="stops-stoppers">
              <span className="font-medium text-text-primary">
                {stopCountLabel(summary.stoppers.length, summary.total, noun)}.
              </span>{' '}
              {stoppersSentence(summary.stoppers)}
            </p>
            {summary.shortListStoppers.length > 0 ? (
              <p data-testid="stops-short-list">
                <span className="font-medium text-text-primary">
                  {shortListCountLabel(summary.shortListStoppers.length)}.
                </span>{' '}
                {stoppersSentence(summary.shortListStoppers, 'shortListed')}
              </p>
            ) : null}
          </div>

          <div className="mt-4">
            <VerdictTable rows={primaryRows(summary)} caption={`Verdict per pack for: ${headline.display}`} />
          </div>

          <RemainingPacks rows={remainingRows(summary)} noun={noun} command={headline.display} />

          <div className="mt-4 max-w-3xl space-y-2 text-sm leading-relaxed text-text-tertiary">
            <p data-testid="stops-method">
              Each row is one pack installed alone on an empty workspace, the way the product installs it.
              {watch ? (
                <>
                  {' '}
                  Every one except the default installs in Watch: its lines record and warn, and none can
                  interrupt until you add them to the Short List on the Policies page.
                </>
              ) : null}{' '}
              The Short List column is the same pack with every one of its lines on the Short List.
              {notApplicableNote(summary)}
            </p>
            <p data-testid="stops-short-list-explainer">
              <ShortListExplainer cap={shortListCap} />
            </p>
          </div>

          {headline.plain ? (
            <div className="mt-6 rounded-xl border border-border bg-surface-secondary px-4 py-3.5">
              <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.18em] text-text-tertiary">
                In plain language
              </p>
              <p className="mt-1.5 text-text-primary">{headline.plain.headline}</p>
              <p className="mt-1 text-xs text-text-tertiary">
                The headline DashClaw writes for this action on the approval card. Describer confidence:{' '}
                {headline.plain.confidence}.
              </p>
            </div>
          ) : null}

          <div className="mt-6 flex flex-col gap-4 rounded-xl border border-border bg-surface-secondary px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
            <p data-testid="stops-cta-strip" className="text-sm leading-relaxed text-text-secondary">
              <CtaStripCopy mode={mode} unlock={unlock} />
            </p>
            <div className="shrink-0">
              <StopsTrialCta slug={entry.slug} placement="verdict" />
            </div>
          </div>
        </section>
      ) : null}

      {variants.length > 0 ? (
        <Section id="stops-variants" title="Other forms of the same command">
          <p className="max-w-3xl leading-relaxed text-text-secondary">
            The same intent, written another way. Each form went through the same hook and the same {noun}. A
            form that nothing holds is listed as such.
          </p>
          <ul className="mt-5 space-y-6">
            {variants.map((run) => (
              <li key={run.id}>
                <RunCard run={run} packs={packs} />
              </li>
            ))}
          </ul>
        </Section>
      ) : null}

      {entry.safeTwin ? (
        <Section id="stops-safe-twin" title="What still runs without a question">
          <p className="max-w-3xl leading-relaxed text-text-secondary">
            A guard that holds everything gets turned off. This is the routine neighbour of the command above.
          </p>
          <div className="mt-5">
            {entry.safeTwinRun ? (
              <RunCard run={entry.safeTwinRun} packs={packs} safeTwin />
            ) : (
              <TerminalBlock
                run={{ tool: 'Bash', display: entry.safeTwin.display, shell: null, reconstruction: false }}
                label="The safe twin command"
                size="sm"
              />
            )}
          </div>
          <p className="mt-4 max-w-3xl leading-relaxed text-text-secondary">{entry.safeTwin.note}</p>
          {unlock && twinUnderBest ? (
            <p data-testid="stops-safe-twin-best" className="mt-3 max-w-3xl text-sm leading-relaxed text-text-secondary">
              {safeTwinBestSentence(unlock, twinUnderBest)}
            </p>
          ) : null}
        </Section>
      ) : null}

      {entry.whyItHurts.length > 0 ? (
        <Section id="stops-why" title="Why it hurts">
          <Prose paragraphs={entry.whyItHurts} />
        </Section>
      ) : null}

      {incident ? (
        <Section id="stops-incident" title="What happened">
          <dl className="grid grid-cols-1 gap-px overflow-hidden rounded-xl border border-border bg-border sm:grid-cols-3">
            <Fact term="When" value={incident.date} />
            <Fact term="Agent" value={incident.agent} />
            <Fact term="Affected" value={incident.affected} />
          </dl>
          <div className="mt-5">
            <Prose paragraphs={incident.whatHappened} />
          </div>

          <h3 className="mt-8 text-base font-semibold text-text-primary">Sources</h3>
          <ul data-testid="stops-sources" className="mt-3 space-y-2.5">
            {incident.sources.map((source) => (
              <li key={source.url} className="text-sm leading-relaxed">
                <a
                  href={source.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-start gap-1.5 text-text-primary underline underline-offset-4 decoration-border-hover transition-colors hover:decoration-text-secondary"
                >
                  <span>{source.title}</span>
                  <ArrowUpRight size={14} className="mt-1 shrink-0 text-text-tertiary" aria-hidden="true" />
                </a>
                <span className="block text-xs text-text-tertiary">
                  {source.publisher}, <span className="tabular-nums">{source.date}</span>
                </span>
              </li>
            ))}
          </ul>

          {reconstruction ? (
            <div
              id="stops-reconstruction"
              data-testid="stops-reconstruction-note"
              className="mt-8 scroll-mt-24 rounded-xl border border-status-warning/30 bg-status-warning-subtle px-4 py-3.5"
            >
              <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.18em] text-status-warning">
                Reconstruction note
              </p>
              <p className="mt-1.5 text-sm leading-relaxed text-text-primary">
                {incident.reconstructionNote || FALLBACK_RECONSTRUCTION_NOTE}
              </p>
            </div>
          ) : null}
        </Section>
      ) : null}

      <Section id="stops-reproduce" title="Run it yourself">
        <p className="max-w-3xl leading-relaxed text-text-secondary">
          Do not take this page on trust. Clone the repository and run the check. It sends every literal command
          on these pages through the shipped hook code and the shipped guard evaluator, under every shipped pack,
          and fails if any verdict differs from what is published here. Nothing is executed. The commands are
          only ever handled as text. It needs Node and Python 3, because the hook itself is Python.
        </p>
        <div className="mt-5">
          <CopyableCodeBlock title="Terminal">
            {`git clone ${REPO_URL}.git\ncd DashClaw\nnpm ci\n${checkCommand(meta.reproduce)}`}
          </CopyableCodeBlock>
        </div>
      </Section>

      <Section id="stops-boundary" title="Where this is enforced">
        <p data-testid="stops-enforcement-boundary" className="max-w-3xl leading-relaxed text-text-secondary">
          A hold or a block is hard enforcement only at the hook seams: Claude Code, Codex, Hermes and OpenClaw.
          There the call is stopped before it runs. Every other integration, including the SDKs, MCP and REST, is
          cooperative: the caller asks the guard and is expected to honor the answer.{' '}
          <a
            href={ENFORCEMENT_DOC_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="text-text-primary underline underline-offset-4 decoration-border-hover transition-colors hover:decoration-text-secondary"
          >
            Read the enforcement boundary
          </a>
          .
        </p>
      </Section>

      <section
        aria-labelledby="stops-cta"
        className="mt-14 rounded-2xl border border-border bg-surface-secondary px-6 py-8 sm:px-8"
      >
        <h2 id="stops-cta" className="text-xl font-semibold tracking-tight text-text-primary sm:text-2xl">
          {ctaHeading(mode, unlock)}
        </h2>
        <p data-testid="stops-cta-body" className="mt-3 max-w-2xl leading-relaxed text-text-secondary">
          <CtaBody
            mode={mode}
            unlock={unlock}
            defaultPack={defaultPack}
            defaultDecision={entry.defaultDecision}
            nothingHolds={nothingHolds}
          />
        </p>
        {mode === 'short-list' && unlock && unlock.instructions.length > 0 ? (
          <ol
            data-testid="stops-unlock-steps"
            className="mt-4 max-w-2xl list-decimal space-y-2 pl-5 text-sm leading-relaxed text-text-secondary marker:font-mono marker:text-text-tertiary"
          >
            <li>Install {packPhrase(unlock.pack)} from the Policy packs page.</li>
            {unlock.instructions.map((step) => (
              <li key={step}>{step}</li>
            ))}
            <li>
              Send the command from your agent. The guard {unlock.verb === 'blocked' ? 'blocks it' : 'holds it for your approval'}.
            </li>
          </ol>
        ) : null}
        <div className="mt-6 flex flex-col gap-4 sm:flex-row sm:items-center">
          <StopsTrialCta slug={entry.slug} placement="footer" />
          <Link
            href="/self-host"
            className="inline-flex items-center gap-1.5 text-sm text-text-secondary underline underline-offset-4 decoration-border-hover transition-colors hover:text-text-primary"
          >
            Self host instead <ArrowRight size={14} aria-hidden="true" />
          </Link>
        </div>
      </section>

      {related.length > 0 ? (
        <Section id="stops-related" title="Related">
          <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {related.map((item) => (
              <li key={item.slug}>
                <Link
                  href={`/stops/${item.slug}`}
                  className="group block h-full rounded-xl border border-border bg-surface-secondary p-4 transition-colors hover:border-border-hover"
                >
                  <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.18em] text-text-tertiary">
                    {item.kind === 'incident' ? 'Public incident' : 'Command class'}
                  </span>
                  <span className="mt-1.5 flex items-start justify-between gap-3 text-sm font-semibold text-text-primary">
                    {item.title}
                    <ArrowRight
                      size={14}
                      className="mt-1 shrink-0 text-text-disabled transition-colors group-hover:text-text-secondary"
                      aria-hidden="true"
                    />
                  </span>
                  {item.runs[0] ? (
                    <span className="mt-2 block truncate font-mono text-xs text-text-tertiary">
                      {item.runs[0].display}
                    </span>
                  ) : null}
                </Link>
              </li>
            ))}
          </ul>
        </Section>
      ) : null}

      <footer
        data-testid="stops-provenance"
        className="mt-14 border-t border-border pt-6 text-xs leading-relaxed text-text-tertiary"
      >
        <p>
          Generated <span className="tabular-nums text-text-secondary">{meta.generatedAt}</span> from DashClaw{' '}
          <span className="font-mono tabular-nums text-text-secondary">{meta.dashclawVersion}</span>. Hook code:{' '}
          <SourceFileLink path={meta.hookFile} />. Guard evaluator: <SourceFileLink path={meta.evaluatorFile} />.
        </p>
        <p className="mt-2">{AUTHORSHIP_LINE}</p>
      </footer>
    </article>
  );
}

/** The check form of the reproduce command: it fails when a verdict differs instead of rewriting the data. */
export function checkCommand(reproduce: string | null | undefined): string {
  const base = (reproduce || FALLBACK_REPRODUCE).trim();
  return base.includes('--check') ? base : `${base} -- --check`;
}

/**
 * What it takes to stop a command the fresh install lets through. The same
 * words as `unlockSentence` in verdicts.ts, with the rule and the pack set
 * apart so the eye finds them.
 */
function UnlockSentence({ unlock, nothingHolds }: { unlock: UnlockParts | null; nothingHolds: string }) {
  if (!unlock) return <>{nothingHolds}</>;
  const pack =
    unlock.pack.kind === 'mode' ? (
      <span className={STRONG}>{unlock.pack.name}</span>
    ) : (
      <>
        the <span className={STRONG}>{unlock.pack.name}</span> pack
      </>
    );
  if (unlock.via === 'short-list') {
    return unlock.rule ? (
      <>
        It is {unlock.verb} once you put the <span className={STRONG}>{unlock.rule}</span> rule from {pack} on
        your Short List.
      </>
    ) : (
      <>
        It is {unlock.verb} once you put the rules from {pack} on your Short List.
      </>
    );
  }
  return (
    <>
      It is {unlock.verb} once you install {pack}.
    </>
  );
}

function ctaHeading(mode: StopMode, unlock: UnlockParts | null): string {
  if (mode === 'short-list' && unlock) return 'Turn the rule on and watch it hold';
  if (mode === 'installed' && unlock) return 'Install the pack and watch it hold';
  return 'Try it on a hosted trial';
}

/** The strip under the verdict. On a page the fresh install lets through, it never promises a stop without setup. */
function CtaStripCopy({ mode, unlock }: { mode: StopMode; unlock: UnlockParts | null }) {
  if (mode === 'short-list' && unlock) {
    return (
      <>
        <span className="font-medium text-text-primary">Turn the rule on in a hosted trial.</span> The trial starts
        on the default pack. You add this rule to the Short List yourself, then watch it hold.
      </>
    );
  }
  if (mode === 'installed' && unlock) {
    return (
      <>
        <span className="font-medium text-text-primary">Install the pack in a hosted trial.</span> The trial starts
        on the default pack. You add {packPhrase(unlock.pack)} yourself, then watch it hold.
      </>
    );
  }
  if (mode === 'default') {
    return (
      <>
        <span className="font-medium text-text-primary">Put the guard in front of your own agent.</span> The hosted
        trial opens an Approvals inbox in your browser. No install.
      </>
    );
  }
  return (
    <>
      <span className="font-medium text-text-primary">See what the guard records for your own agent.</span> The
      hosted trial opens an Approvals inbox in your browser.
    </>
  );
}

function CtaBody({
  mode,
  unlock,
  defaultPack,
  defaultDecision,
  nothingHolds,
}: {
  mode: StopMode;
  unlock: UnlockParts | null;
  defaultPack: StopPack | null;
  defaultDecision: StopEntry['defaultDecision'];
  nothingHolds: string;
}) {
  const startsOn = defaultPack ? (
    <>
      A hosted trial starts on the default pack, {defaultPack.name}, which lets this command run.
    </>
  ) : (
    <>A hosted trial starts on the default pack, which lets this command run.</>
  );
  const outcome = unlock?.verb === 'blocked' ? 'block the command' : 'hold the command for your approval';

  if (mode === 'default') {
    return (
      <>
        The trial opens an Approvals inbox in your browser, with no install.
        {defaultPack ? <> It starts on the default pack, {defaultPack.name}.</> : null}{' '}
        {defaultDecision === 'block'
          ? 'That pack already blocks this command.'
          : 'That pack already holds this command for approval.'}
      </>
    );
  }
  if (mode === 'short-list' && unlock) {
    const ruleOwner = unlock.instructions.length > 0 ? 'the' : 'its';
    const rule = unlock.rule ? (
      <>
        {ruleOwner} <span className="font-medium text-text-primary">{unlock.rule}</span> rule
      </>
    ) : (
      `${ruleOwner} rules`
    );
    // With steps from the data, the steps carry the how. Without them, the sentence does.
    return unlock.instructions.length > 0 ? (
      <>
        {startsOn} In the trial you turn on {rule} from {packPhrase(unlock.pack)} and watch the guard {outcome}.
        Nothing holds this command until you do it. The steps:
      </>
    ) : (
      <>
        {startsOn} In the trial you install {packPhrase(unlock.pack)} from the Policy packs page, add {rule} to
        the Short List on the Policies page, and watch the guard {outcome}. That is a few clicks of setup. Nothing
        holds this command until you do it.
      </>
    );
  }
  if (mode === 'installed' && unlock) {
    return (
      <>
        {startsOn} In the trial you install {packPhrase(unlock.pack)} from the Policy packs page and watch the
        guard {outcome}. Nothing holds this command until you do it.
      </>
    );
  }
  return (
    <>
      {startsOn} {nothingHolds} The trial shows you what the guard records when it runs.
    </>
  );
}

/** Which state the second labelled run is in, in one or two plain sentences. */
function bestNote(
  pack: StopPack,
  via: 'installed' | 'short-list',
  singleRule: string | null,
  riskScoreRule: boolean,
): string {
  if (via === 'installed') {
    return `This is ${packPhrase(pack)} installed next to nothing else. It is not part of a fresh install.`;
  }
  return singleRule
    ? `This is ${packPhrase(pack)} with only its ${singleRule} rule on the Short List. ${
        riskScoreRule ? 'The rule matches on risk score, so it applies to any tool call that scores high enough. ' : ''
      }As installed, it does not stop the command.`
    : `This is ${packPhrase(pack)} with its lines on the Short List. As installed, it does not stop the command.`;
}

/** One labelled real run: which answer it is, which pack, what the guard returned. */
function VerdictCard({
  testId,
  label,
  packLabel,
  outcome,
  sentence,
  note,
}: {
  testId: string;
  label: string;
  packLabel: string;
  outcome: StopOutcome;
  sentence: string;
  note: string;
}) {
  return (
    <div data-testid={testId} className="rounded-xl border border-border bg-surface-secondary px-4 py-4 sm:px-5">
      <p className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.18em] text-text-secondary">
          {label}
        </span>
        <span className="text-xs text-text-tertiary">{packLabel}</span>
      </p>
      <p className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 text-lg font-semibold tracking-tight text-text-primary">
        <DecisionBadge decision={outcome.decision} size="md" />
        <span>{sentence}</span>
      </p>
      {note ? <p className="mt-2 text-sm leading-relaxed text-text-secondary">{note}</p> : null}
      <dl className="mt-3 space-y-1 text-xs text-text-tertiary">
        <div className="flex gap-2">
          <dt className="shrink-0">Risk score</dt>
          <dd className="font-mono tabular-nums text-text-secondary">{outcome.riskScore}</dd>
        </div>
        <div className="flex gap-2">
          <dt className="shrink-0">Matched policy</dt>
          <dd className="text-text-secondary [overflow-wrap:anywhere]">
            {outcome.matchedPolicies.length > 0 ? outcome.matchedPolicies.join(', ') : 'None'}
          </dd>
        </div>
      </dl>
    </div>
  );
}

/** Default pack first, then every pack that holds or blocks it, as installed or on the Short List. */
function primaryRows(summary: RunSummary): PackRow[] {
  const rows: PackRow[] = [];
  const add = (row: PackRow | null) => {
    if (row && !rows.some((existing) => existing.pack.id === row.pack.id)) rows.push(row);
  };
  add(summary.defaultRow);
  summary.stoppers.forEach(add);
  summary.shortListStoppers.forEach(add);
  return rows;
}

/** Packs that stop it in neither case, minus the default row already shown. */
function remainingRows(summary: RunSummary): PackRow[] {
  return summary.others.filter((row) => !row.pack.isDefault);
}

/** Says what "Not applicable" means, naming only the kinds of row the data really marks that way. */
function notApplicableNote(summary: RunSummary): string {
  const rows = summary.rows.filter((row) => row.shortListed === null);
  if (rows.length === 0) return '';
  const hasDefault = rows.some((row) => row.pack.isDefault);
  const hasModes = rows.some((row) => row.pack.kind === 'mode');
  const onlyThose = rows.every((row) => row.pack.isDefault || row.pack.kind === 'mode');
  if (!onlyThose) return ' Not applicable marks a row with no Short List run.';
  const kinds = [hasDefault ? 'the default pack' : null, hasModes ? 'policy modes' : null].filter(
    (kind): kind is string => kind !== null,
  );
  return ` Not applicable marks a row with no Short List run: ${joinNames(kinds)}.`;
}

function RemainingPacks({ rows, noun, command }: { rows: PackRow[]; noun: string; command: string }) {
  if (rows.length === 0) return null;
  return (
    <details data-testid="stops-remaining" className="group mt-3 rounded-xl border border-border bg-surface-secondary">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-3 text-sm text-text-secondary transition-colors hover:text-text-primary [&::-webkit-details-marker]:hidden">
        <ChevronRight size={14} className="shrink-0 transition-transform group-open:rotate-90" aria-hidden="true" />
        <span>
          {rows.length === 1
            ? '1 other does not stop it, as installed or on the Short List'
            : `${rows.length} other ${noun} do not stop it, as installed or on the Short List`}
          {rows.length <= 4 ? (
            <span className="text-text-tertiary"> ({joinNames(rows.map((row) => row.pack.name))})</span>
          ) : null}
        </span>
      </summary>
      <div className="border-t border-border p-3">
        <VerdictTable rows={rows} caption={`Packs that do not stop: ${command}`} />
      </div>
    </details>
  );
}

/** A variant or the safe twin: the command, then what the default pack and the other packs do with it. */
function RunCard({ run, packs, safeTwin = false }: { run: StopRun; packs: StopPack[]; safeTwin?: boolean }) {
  const summary = summarizeRun(run, packs);
  const noun = packNoun(packs);
  const defaultDecision = summary.defaultRow?.installed.decision ?? null;
  const allAllow = summary.total > 0 && summary.rows.every((row) => row.installed.decision === 'allow');
  const addOnStoppers = summary.stoppers.filter((row) => !row.pack.isDefault);
  const onShortList = shortListSentence(summary.shortListStoppers);
  const nothing = summary.stoppers.length === 0;

  return (
    <div data-run={run.id}>
      <TerminalBlock run={run} label={safeTwin ? 'The safe twin command' : 'A variant of the command'} size="sm" />
      <div className="mt-3 flex flex-wrap items-start gap-x-3 gap-y-2 text-sm leading-relaxed text-text-secondary">
        {defaultDecision ? <DecisionBadge decision={defaultDecision} /> : null}
        <span data-testid="stops-run-verdict" className="min-w-0 flex-1 basis-64">
          {allAllow ? (
            `Allowed by all ${summary.total} ${noun} as installed. No hold, no warning.`
          ) : (
            <>
              {defaultDecision ? defaultSentence(defaultDecision) : null}
              {addOnStoppers.length > 0 ? ` ${stoppersSentence(addOnStoppers)}` : null}
              {nothing
                ? safeTwin
                  ? ' Nothing holds or blocks it as installed.'
                  : ' Nothing holds or blocks this form as installed.'
                : null}
            </>
          )}
          {onShortList ? ` ${onShortList}` : null}
        </span>
      </div>
      {!allAllow || onShortList ? (
        <details className="group mt-2">
          <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 text-xs text-text-tertiary transition-colors hover:text-text-secondary [&::-webkit-details-marker]:hidden">
            <ChevronRight size={13} className="transition-transform group-open:rotate-90" aria-hidden="true" />
            All {summary.total} verdicts
          </summary>
          <div className="mt-2">
            <VerdictTable rows={summary.rows} caption={`Verdict per pack for: ${run.display}`} />
          </div>
        </details>
      ) : null}
    </div>
  );
}

function Section({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  return (
    <section aria-labelledby={id} className="mt-14">
      <h2 id={id} className="mb-4 text-xl font-semibold tracking-tight text-text-primary sm:text-2xl">
        {title}
      </h2>
      {children}
    </section>
  );
}

function Prose({ paragraphs }: { paragraphs: string[] }) {
  return (
    <div className="max-w-3xl space-y-4 leading-relaxed text-text-secondary">
      {paragraphs.map((paragraph, index) => (
        <p key={index}>{paragraph}</p>
      ))}
    </div>
  );
}

function Fact({ term, value }: { term: string; value: string }) {
  return (
    <div className="bg-surface-secondary px-4 py-3">
      <dt className="font-mono text-[10px] font-semibold uppercase tracking-[0.18em] text-text-tertiary">{term}</dt>
      <dd className="mt-1 text-sm text-text-primary">{value}</dd>
    </div>
  );
}

function SourceFileLink({ path }: { path: string }) {
  return (
    <a
      href={`${REPO_URL}/blob/main/${path}`}
      target="_blank"
      rel="noopener noreferrer"
      className="font-mono text-text-secondary underline underline-offset-4 decoration-border-hover transition-colors hover:text-text-primary"
    >
      {path}
    </a>
  );
}
