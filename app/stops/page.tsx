import type { Metadata } from 'next';

import JsonLd from '../components/JsonLd';
import MarketingPageView from '../components/MarketingPageView';
import PublicFooter from '../components/PublicFooter';
import PublicNavbar from '../components/PublicNavbar';
import StopsIndex from '../components/stops/StopsIndex';
import {
  loadIndexEntries,
  loadShortListCap,
  loadStopEntries,
  loadStopPacks,
  loadStopsMeta,
} from '../components/stops/data';
import { MARKETING_ORIGIN, marketingPageMetadata } from '../lib/marketingSeo';

/*
 * /stops: the index of the "what it stops" evidence pages. One row per
 * tested command class (and public incident, once one is published), grouped by what it takes to stop
 * it: held on a fresh install first, then held once a rule is on the Short
 * List. Everything shown is read from the generated data in app/lib/stops.
 * This page states no verdict of its own.
 */

const TITLE = 'What a guard does with dangerous AI agent commands | DashClaw';
const DESCRIPTION =
  'One page per dangerous command class. Each shows what the shipped DashClaw guard does with the literal command, per pack, fresh install first.';

export const metadata: Metadata = marketingPageMetadata({
  title: TITLE,
  description: DESCRIPTION,
  path: '/stops',
});

export default function StopsIndexPage() {
  // The page lists every tested command. Only published entries have a URL to put in the item list.
  const tested = loadIndexEntries();
  const entries = loadStopEntries();
  const packs = loadStopPacks();
  const meta = loadStopsMeta();
  const url = `${MARKETING_ORIGIN}/stops`;

  return (
    <div className="min-h-screen bg-surface-primary text-text-primary">
      <JsonLd
        data={{
          '@context': 'https://schema.org',
          '@graph': [
            {
              '@type': 'CollectionPage',
              name: 'What DashClaw stops, and what it lets through',
              description: DESCRIPTION,
              url,
              dateModified: meta.generatedAt,
              mainEntity: {
                '@type': 'ItemList',
                numberOfItems: entries.length,
                itemListElement: entries.map((entry, index) => ({
                  '@type': 'ListItem',
                  position: index + 1,
                  name: entry.title,
                  url: `${url}/${entry.slug}`,
                })),
              },
            },
            {
              '@type': 'BreadcrumbList',
              itemListElement: [
                { '@type': 'ListItem', position: 1, name: 'Home', item: MARKETING_ORIGIN },
                { '@type': 'ListItem', position: 2, name: 'What it stops', item: url },
              ],
            },
          ],
        }}
      />
      <MarketingPageView event="marketing_stops_visited" properties={{ slug: 'index' }} />
      <PublicNavbar />

      <main className="px-6 pb-20 pt-28">
        <StopsIndex entries={tested} packs={packs} meta={meta} shortListCap={loadShortListCap()} />
      </main>

      <PublicFooter />
    </div>
  );
}
