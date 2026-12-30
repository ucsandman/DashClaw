import type { Metadata } from 'next';
import { notFound } from 'next/navigation';

import JsonLd from '../../components/JsonLd';
import MarketingPageView from '../../components/MarketingPageView';
import PublicFooter from '../../components/PublicFooter';
import PublicNavbar from '../../components/PublicNavbar';
import StopDetail from '../../components/stops/StopDetail';
import {
  loadRelatedEntries,
  loadShortListCap,
  loadStopEntries,
  loadStopEntry,
  loadStopPacks,
  loadStopsMeta,
  stopMetaDescription,
} from '../../components/stops/data';
import { MARKETING_ORIGIN, marketingPageMetadata } from '../../lib/marketingSeo';

/*
 * /stops/[slug]: one page per dangerous command class and per public
 * incident. Statically generated from the entries the data module publishes,
 * so a slug that is unknown or unpublished is a 404.
 *
 * The title is the catalog's search title, which is about the command. The
 * description leads with the out of the box verdict whenever the fresh
 * install lets the command run, so no title, description or social card
 * implies a default stop the data does not show.
 */

export const dynamicParams = false;

export function generateStaticParams() {
  return loadStopEntries().map((entry) => ({ slug: entry.slug }));
}

interface StopPageProps {
  params: Promise<{ slug: string }>;
}

export async function generateMetadata({ params }: StopPageProps): Promise<Metadata> {
  const { slug } = await params;
  const entry = loadStopEntry(slug);
  if (!entry) return {};
  const route = `/stops/${entry.slug}`;
  return marketingPageMetadata({
    title: `${entry.searchTitle} | DashClaw`,
    description: stopMetaDescription(entry, loadStopPacks()),
    path: route,
    ogType: 'article',
  });
}

export default async function StopPage({ params }: StopPageProps) {
  const { slug } = await params;
  const entry = loadStopEntry(slug);
  if (!entry) notFound();

  const packs = loadStopPacks();
  const meta = loadStopsMeta();
  const related = loadRelatedEntries(entry);
  const url = `${MARKETING_ORIGIN}/stops/${entry.slug}`;
  const organization = { '@type': 'Organization', name: 'DashClaw', url: MARKETING_ORIGIN };

  return (
    <div className="min-h-screen bg-surface-primary text-text-primary">
      <JsonLd
        data={{
          '@context': 'https://schema.org',
          '@graph': [
            {
              '@type': 'TechArticle',
              headline: entry.title,
              description: stopMetaDescription(entry, packs),
              url,
              mainEntityOfPage: url,
              dateModified: meta.generatedAt,
              author: organization,
              publisher: organization,
              ...(entry.incident
                ? {
                    citation: entry.incident.sources.map((source) => ({
                      '@type': 'CreativeWork',
                      name: source.title,
                      url: source.url,
                      publisher: source.publisher,
                    })),
                  }
                : {}),
            },
            {
              '@type': 'BreadcrumbList',
              itemListElement: [
                { '@type': 'ListItem', position: 1, name: 'Home', item: MARKETING_ORIGIN },
                { '@type': 'ListItem', position: 2, name: 'What it stops', item: `${MARKETING_ORIGIN}/stops` },
                { '@type': 'ListItem', position: 3, name: entry.title, item: url },
              ],
            },
          ],
        }}
      />
      <MarketingPageView event="marketing_stops_visited" properties={{ slug: entry.slug }} />
      <PublicNavbar />

      <main className="px-6 pb-20 pt-28">
        <StopDetail entry={entry} packs={packs} meta={meta} related={related} shortListCap={loadShortListCap()} />
      </main>

      <PublicFooter />
    </div>
  );
}
