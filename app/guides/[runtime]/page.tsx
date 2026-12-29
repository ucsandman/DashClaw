import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ArrowRight, ChevronRight, ShieldCheck, ShieldOff } from 'lucide-react';
import type { Metadata } from 'next';

import PublicNavbar from '../../components/PublicNavbar';
import PublicFooter from '../../components/PublicFooter';
import JsonLd from '../../components/JsonLd';
import { MARKETING_ORIGIN, marketingPageMetadata } from '../../lib/marketingSeo';
import { SEAM_IDS, getSeamGuide, getSeamManifest } from '../../lib/seams/manifests';
import CommandBlock from './CommandBlock';

/**
 * One guide page for every agent in the seam registry. Prose comes from
 * content/<id>.json, structured facts from hooks/adapters/<id>.seam.json.
 * The hand written guides (claude-code, codex, ...) are static folders beside
 * this one and win over the dynamic segment.
 */
export const dynamicParams = false;

interface PageProps {
  params: Promise<{ runtime: string }>;
}

export function generateStaticParams() {
  return SEAM_IDS.map((runtime) => ({ runtime }));
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { runtime } = await params;
  const guide = getSeamGuide(runtime);
  if (!guide) return {};
  return marketingPageMetadata({
    title: `${guide.title} integration guide: DashClaw`,
    description: guide.summary,
    path: `/guides/${runtime}`,
  });
}

function failModeText(mode: string | undefined): string | null {
  if (mode === 'open') return 'The agent runs the call. The DashClaw adapter answers with a refusal wherever it still can.';
  if (mode === 'closed') return 'The agent stops the call.';
  return null;
}

const utcDate = (iso: string): string => {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(date);
};

function Section({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  return (
    <section aria-labelledby={id} className="rounded-xl border border-border-hover bg-surface-secondary p-5 sm:p-6">
      <h2 id={id} className="text-xl font-semibold text-primary">{title}</h2>
      <div className="mt-4">{children}</div>
    </section>
  );
}

function Fact({ term, children }: { term: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0 bg-surface-secondary p-4">
      <dt className="text-xs text-tertiary">{term}</dt>
      <dd className="mt-1 break-words text-sm text-primary">{children}</dd>
    </div>
  );
}

// The same for every agent: it is how grants match, not how a seam works.
const GRANT_LIMIT = 'A standing grant for one folder also clears the approval for other files in the same call. A rule that blocks, or a rule marked ungrantable, is not cleared by a grant.';
const LIST_CLASS = 'list-disc space-y-2 pl-5 text-sm leading-relaxed text-secondary marker:text-tertiary';

export default async function SeamGuidePage({ params }: PageProps) {
  const { runtime } = await params;
  const guide = getSeamGuide(runtime);
  const manifest = getSeamManifest(runtime);
  if (!guide || !manifest) notFound();

  const { seam } = manifest;
  const failMode = failModeText(seam.runtime_fail_mode);
  const verifiedVersion = seam.verified_version ?? guide.verified?.version;
  const verifiedDate = seam.verified_on ?? guide.verified?.date;
  // An unfinished manifest carries the placeholder PENDING here.
  const evidence = seam.evidence && seam.evidence !== 'PENDING' ? seam.evidence : null;
  const flags = guide.install.flags ?? [];
  const gaps = seam.not_covered ?? [];
  const levels = guide.verified?.levels ?? [];
  // The version can belong to a program with another name (Cursor's CLI
  // successor), and a bare number would read as the agent's own version.
  const programNote = guide.verified?.program ? (
    <span className="block text-tertiary">Version of: {guide.verified.program}</span>
  ) : null;

  return (
    <div className="min-h-screen text-primary">
      <JsonLd
        data={{
          '@context': 'https://schema.org',
          '@type': 'TechArticle',
          headline: `${guide.title} integration guide: DashClaw`,
          description: guide.summary,
          url: `${MARKETING_ORIGIN}/guides/${runtime}`,
        }}
      />
      <PublicNavbar />

      <main className="px-6 pb-20 pt-28">
        <div className="mx-auto max-w-5xl">
          <nav aria-label="Breadcrumb" className="mb-8 flex items-center gap-2 text-sm text-tertiary">
            <Link href="/" className="transition-colors hover:text-secondary">Home</Link>
            <ChevronRight size={14} aria-hidden="true" />
            <Link href="/connect" className="transition-colors hover:text-secondary">Connect</Link>
            <ChevronRight size={14} aria-hidden="true" />
            <span className="text-secondary">{guide.title}</span>
          </nav>

          <div className="space-y-6">
            <section className="rounded-xl border border-brand/25 bg-surface-secondary p-6 sm:p-8">
              <p className="text-xs uppercase tracking-[0.32em] text-brand">Integration Guide</p>
              <h1 className="mt-3 text-3xl font-bold tracking-tight text-primary sm:text-4xl">{guide.title}</h1>
              <p className="mt-3 max-w-3xl text-base leading-relaxed text-secondary">{guide.summary}</p>
              <p className="mt-4 flex flex-wrap gap-x-5 gap-y-2 text-sm">
                <a href="#limits" className="text-brand hover:underline">What this does not cover</a>
                <Link href="/compatibility" className="text-brand hover:underline">Compatibility results</Link>
              </p>
            </section>

            <Section id="how-it-works" title="How it works">
              <p className="max-w-3xl text-sm leading-relaxed text-secondary">{guide.how_it_works}</p>
              <dl className="mt-5 grid gap-px overflow-hidden rounded-lg border border-border bg-surface-elevated sm:grid-cols-3">
                {seam.min_version && (
                  <Fact term="Oldest version supported">
                    <span className="font-mono">{seam.min_version}</span>
                    {programNote}
                  </Fact>
                )}
                {verifiedVersion && (
                  <Fact term="Version verified">
                    <span className="font-mono">{verifiedVersion}</span>
                    {programNote}
                  </Fact>
                )}
                {failMode && <Fact term="If the hook itself crashes or times out">{failMode}</Fact>}
              </dl>
            </Section>

            {guide.requirements && guide.requirements.length > 0 && (
              <Section id="requirements" title="Requirements">
                <ul className={LIST_CLASS}>
                  {guide.requirements.map((item) => <li key={item}>{item}</li>)}
                </ul>
              </Section>
            )}

            <Section id="install" title="Install">
              <p className="mb-4 text-sm text-secondary">Run this in PowerShell or any Unix shell.</p>
              <CommandBlock title="Terminal" value={guide.install.command} />
              {flags.length > 0 && (
                <div className="mt-5 overflow-x-auto">
                  <table className="w-full text-left text-sm">
                    <thead className="text-xs text-tertiary">
                      <tr className="border-b border-border">
                        <th scope="col" className="py-2 pr-6 font-medium">Flag</th>
                        <th scope="col" className="py-2 font-medium">What it does</th>
                      </tr>
                    </thead>
                    <tbody>
                      {flags.map(({ flag, why }) => (
                        <tr key={flag} className="border-b border-border align-top last:border-0">
                          <th scope="row" className="py-3 pr-6 text-left font-mono whitespace-nowrap font-normal text-primary">{flag}</th>
                          <td className="py-3 text-secondary">{why}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {guide.writes && guide.writes.length > 0 && (
                <>
                  <h3 className="mt-7 text-base font-semibold text-primary">What the installer writes</h3>
                  <dl className="mt-3 space-y-4">
                    {guide.writes.map(({ path, what }) => (
                      <div key={`${path} ${what}`}>
                        <dt className="break-all font-mono text-sm text-primary">{path}</dt>
                        <dd className="mt-1 text-sm leading-relaxed text-secondary">{what}</dd>
                      </div>
                    ))}
                  </dl>
                </>
              )}
              {guide.after_install && guide.after_install.length > 0 && (
                <>
                  <h3 className="mt-7 text-base font-semibold text-primary">After the install</h3>
                  <ol className="mt-3 list-decimal space-y-2 pl-5 text-sm leading-relaxed text-secondary marker:text-tertiary">
                    {guide.after_install.map((item) => <li key={item}>{item}</li>)}
                  </ol>
                </>
              )}
            </Section>

            {guide.try_it && (
              <Section id="try-it" title="Try it">
                <CommandBlock title={`Paste into ${guide.title}`} value={guide.try_it.ask} />
                <p className="mt-4 max-w-3xl text-sm leading-relaxed text-secondary">{guide.try_it.expect}</p>
                <Link
                  href="/approvals"
                  prefetch={false}
                  className="mt-4 inline-flex items-center gap-2 rounded-lg border border-border-hover bg-surface-tertiary px-4 py-2 text-sm font-medium text-primary transition-colors hover:border-border-active"
                >
                  Open approvals <ArrowRight size={14} aria-hidden="true" />
                </Link>
              </Section>
            )}

            {guide.governed && guide.governed.length > 0 && (
              <Section id="governed" title="What is governed">
                <ul className="grid gap-x-8 gap-y-2 text-sm text-secondary sm:grid-cols-2">
                  {guide.governed.map((item) => (
                    <li key={item} className="flex items-start gap-2">
                      <ShieldCheck size={16} className="mt-0.5 shrink-0 text-success" aria-hidden="true" />
                      <span>{item}</span>
                    </li>
                  ))}
                </ul>
              </Section>
            )}

            <section aria-labelledby="limits" className="rounded-xl border border-warning bg-surface-secondary p-5 sm:p-6">
              <h2 id="limits" className="flex scroll-mt-20 items-center gap-2.5 text-xl font-semibold text-primary">
                <ShieldOff size={20} className="shrink-0 text-warning" aria-hidden="true" />
                Limits: what this does not cover
              </h2>
              <p className="mt-2 text-sm text-secondary">
                These cases are outside what DashClaw stops here, or have not been tested. Plan for them before you leave the agent unattended.
              </p>
              <ul className={`mt-4 ${LIST_CLASS}`}>
                {[...guide.limits, GRANT_LIMIT].map((item) => <li key={item}>{item}</li>)}
              </ul>
              {gaps.length > 0 && (
                <details className="mt-5 border-t border-border pt-4 text-sm">
                  <summary className="cursor-pointer text-secondary hover:text-primary">
                    The gaps recorded in the seam manifest, with the reason for each ({gaps.length})
                  </summary>
                  <dl className="mt-4 space-y-3">
                    {gaps.map(({ what, why }) => (
                      <div key={what}>
                        <dt className="font-medium text-primary">{what}</dt>
                        {why && <dd className="mt-0.5 leading-relaxed text-secondary">{why}</dd>}
                      </div>
                    ))}
                  </dl>
                </details>
              )}
            </section>

            {guide.troubleshooting && guide.troubleshooting.length > 0 && (
              <Section id="troubleshooting" title="Troubleshooting">
                <dl className="space-y-4">
                  {guide.troubleshooting.map(({ symptom, fix }) => (
                    <div key={symptom}>
                      <dt className="text-sm font-medium text-primary">{symptom}</dt>
                      <dd className="mt-1 text-sm leading-relaxed text-secondary">{fix}</dd>
                    </div>
                  ))}
                </dl>
              </Section>
            )}

            {guide.uninstall && (
              <Section id="uninstall" title="Uninstall">
                <CommandBlock title="Terminal" value={guide.uninstall} />
              </Section>
            )}

            <Section id="verified" title="Verified">
              <p className="text-sm leading-relaxed text-secondary">
                {verifiedVersion ? (
                  <>
                    Version <span className="font-mono text-primary">{verifiedVersion}</span>
                    {verifiedDate && <>, {utcDate(verifiedDate)}</>}
                    {guide.verified?.how && <>. Method: {guide.verified.how}</>}.
                  </>
                ) : (
                  'No version has been verified yet.'
                )}
              </p>
              {guide.verified?.program && (
                <p className="mt-2 max-w-3xl text-sm leading-relaxed text-secondary">Program: {guide.verified.program}.</p>
              )}
              {levels.length > 0 && (
                <dl className="mt-4 space-y-3 text-sm">
                  {levels.map(({ surface, how }) => (
                    <div key={surface}>
                      <dt className="font-medium text-primary">{surface}</dt>
                      <dd className="mt-0.5 leading-relaxed text-secondary">{how}</dd>
                    </div>
                  ))}
                </dl>
              )}
              {evidence && <p className="mt-4 max-w-3xl text-sm leading-relaxed text-secondary">{evidence}</p>}
              <Link href="/compatibility" className="mt-4 inline-flex items-center gap-2 text-sm text-brand hover:underline">
                See the nightly result for {guide.title} <ArrowRight size={14} aria-hidden="true" />
              </Link>
            </Section>
          </div>
        </div>
      </main>

      <PublicFooter />
    </div>
  );
}
