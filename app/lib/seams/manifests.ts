/**
 * Registry of the enforcement seams that have a guide page.
 *
 * Static imports on purpose: the server bundle traces them, so no page reads
 * the filesystem at runtime.
 *
 * TO ADD A RUNTIME: one import line plus one map entry in each of the two
 * blocks below, MANIFESTS and GUIDES, and its id in DISPLAY_ORDER if it is
 * new. An id that is missing from either map, or whose file is still a stub,
 * is not listed anywhere: no guide page, no link, no sitemap entry.
 */

import type { SeamGuide, SeamManifest } from './types';

// 1. Manifests: hooks/adapters/<id>.seam.json
import ampManifest from '../../../hooks/adapters/amp.seam.json';
import clineManifest from '../../../hooks/adapters/cline.seam.json';
import cursorManifest from '../../../hooks/adapters/cursor.seam.json';
import copilotManifest from '../../../hooks/adapters/copilot.seam.json';
import geminiManifest from '../../../hooks/adapters/gemini.seam.json';
import windsurfManifest from '../../../hooks/adapters/windsurf.seam.json';
import openhandsManifest from '../../../hooks/adapters/openhands.seam.json';
import opencodeManifest from '../../../hooks/adapters/opencode.seam.json';

// 2. Guide content: app/guides/[runtime]/content/<id>.json
import ampGuide from '../../guides/[runtime]/content/amp.json';
import clineGuide from '../../guides/[runtime]/content/cline.json';
import cursorGuide from '../../guides/[runtime]/content/cursor.json';
import copilotGuide from '../../guides/[runtime]/content/copilot.json';
import geminiGuide from '../../guides/[runtime]/content/gemini.json';
import windsurfGuide from '../../guides/[runtime]/content/windsurf.json';
import openhandsGuide from '../../guides/[runtime]/content/openhands.json';
import opencodeGuide from '../../guides/[runtime]/content/opencode.json';

const DISPLAY_ORDER = [
  'cursor',
  'copilot',
  'gemini',
  'cline',
  'windsurf',
  'opencode',
  'amp',
  'openhands',
] as const;

export type SeamId = (typeof DISPLAY_ORDER)[number];

// The JSON is cast rather than inferred: each file infers its own literal
// shape, and the optional fields differ between them. seam-registry.test.ts
// checks the real files.
const MANIFESTS: Partial<Record<SeamId, unknown>> = {
  cursor: cursorManifest,
  copilot: copilotManifest,
  gemini: geminiManifest,
  cline: clineManifest,
  windsurf: windsurfManifest,
  opencode: opencodeManifest,
  amp: ampManifest,
  openhands: openhandsManifest,
};

const GUIDES: Partial<Record<SeamId, unknown>> = {
  cursor: cursorGuide,
  copilot: copilotGuide,
  gemini: geminiGuide,
  cline: clineGuide,
  windsurf: windsurfGuide,
  opencode: opencodeGuide,
  amp: ampGuide,
  openhands: openhandsGuide,
};

export interface SeamEntry {
  id: SeamId;
  manifest: SeamManifest;
  guide: SeamGuide;
}

function readEntry(id: SeamId): SeamEntry | null {
  const manifest = MANIFESTS[id] as Partial<SeamManifest> | undefined;
  const guide = GUIDES[id] as Partial<SeamGuide> | undefined;
  if (!manifest?.label || !manifest.install_command || !manifest.seam) return null;
  if (!guide?.title || !guide.summary || !guide.install?.command || !guide.limits?.length) return null;
  return { id, manifest: manifest as SeamManifest, guide: guide as SeamGuide };
}

const ENTRIES: SeamEntry[] = DISPLAY_ORDER.map(readEntry).filter((entry): entry is SeamEntry => entry !== null);

/** Ids with both a manifest and guide content, in display order. */
export const SEAM_IDS: readonly SeamId[] = ENTRIES.map((entry) => entry.id);

export function listSeams(): readonly SeamEntry[] {
  return ENTRIES;
}

export function getSeamManifest(id: string): SeamManifest | null {
  return ENTRIES.find((entry) => entry.id === id)?.manifest ?? null;
}

export function getSeamGuide(id: string): SeamGuide | null {
  return ENTRIES.find((entry) => entry.id === id)?.guide ?? null;
}
