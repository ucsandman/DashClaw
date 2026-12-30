/**
 * Typed access to the stops data module for the pages. `app/lib/stops` is
 * plain JS and owns the data. This file only gives its return values the
 * shapes in ./types and resolves related slugs. It adds no data of its own.
 */

import { SHORT_LIST_CAP } from '../../lib/guardrails/short-list';
import { getAllStopEntries, getStopEntries, getStopEntry, getStopPacks, getStopsMeta } from '../../lib/stops';
import type { StopEntry, StopPack, StopsMeta } from './types';
import { entryStance, freshInstallSentence } from './verdicts';

/** Publishable entries only, commands first then incidents. */
export function loadStopEntries(): StopEntry[] {
  return getStopEntries() as unknown as StopEntry[];
}

/**
 * What the index lists, in catalog order: every published entry, plus the
 * command classes that have no page, so the index never hides a command the
 * guard lets through. An incident with no page is never listed: its account
 * of someone else's product has no page to carry the sources, and one held
 * for review has not been checked against them yet.
 */
export function loadIndexEntries(): StopEntry[] {
  return (getAllStopEntries() as unknown as StopEntry[]).filter(
    (entry) => entry.publishable || (entry.kind === 'command' && !entry.heldReason),
  );
}

/** The Short List cap, from the product's own constant. Pages state the number only from here. */
export function loadShortListCap(): number {
  return SHORT_LIST_CAP;
}

/** A publishable entry, or null. Unpublishable and unknown slugs both return null. */
export function loadStopEntry(slug: string): StopEntry | null {
  return (getStopEntry(slug) as unknown as StopEntry | null) ?? null;
}

export function loadStopPacks(): StopPack[] {
  return getStopPacks() as unknown as StopPack[];
}

export function loadStopsMeta(): StopsMeta {
  return getStopsMeta() as unknown as StopsMeta;
}

/** Related entries that are themselves published. A related slug with no public page is dropped. */
export function loadRelatedEntries(entry: StopEntry): StopEntry[] {
  const related: StopEntry[] = [];
  for (const slug of entry.related) {
    if (slug === entry.slug) continue;
    const other = loadStopEntry(slug);
    if (other && !related.some((item) => item.slug === other.slug)) related.push(other);
  }
  return related;
}

/**
 * The meta description for a detail page. A page whose command the fresh
 * install lets through says so first, before anything else, so a search
 * result or a social card can never read as a claim that DashClaw stops it
 * by default. A page the default pack holds uses the catalog description.
 */
export function stopMetaDescription(entry: StopEntry, packs: StopPack[]): string {
  if (entryStance(entry, packs) === 'default') return entry.description;
  const lead = freshInstallSentence(entry.defaultDecision);
  return entry.description.startsWith(lead) ? entry.description : `${lead} ${entry.description}`;
}
