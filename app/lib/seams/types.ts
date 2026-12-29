/**
 * Shapes of the two JSON files that describe one enforcement seam:
 *   hooks/adapters/<id>.seam.json            the facts (schema: hooks/adapters/README.md)
 *   app/guides/[runtime]/content/<id>.json   the prose of the guide page
 *
 * Only the fields a page cannot be built without are required. Everything else
 * is optional so a manifest that omits one still renders.
 */

export interface SeamGap {
  what: string;
  why?: string;
}

/** Config locations per platform. Keys are Node platform names. */
export type SeamPaths = Partial<Record<'linux' | 'darwin' | 'win32', string[]>>;

export interface SeamManifest {
  schema: number;
  id: string;
  label: string;
  vendor?: string;
  agent_id?: string;
  install_command: string;
  seam: {
    /** command-hook | plugin | ... as the manifest author names it. */
    kind?: string;
    covers?: string[];
    not_covered?: SeamGap[];
    min_version?: string;
    verified_version?: string;
    verified_on?: string;
    /** What the agent does with a call when the hook itself fails. */
    runtime_fail_mode?: string;
    surfaces?: string[];
    evidence?: string;
  };
  config?: {
    kind?: string;
    paths?: SeamPaths;
  };
}

export interface SeamGuide {
  id: string;
  title: string;
  summary: string;
  how_it_works: string;
  requirements?: string[];
  install: {
    command: string;
    flags?: Array<{ flag: string; why: string }>;
  };
  writes?: Array<{ path: string; what: string }>;
  after_install?: string[];
  try_it?: { ask: string; expect: string };
  governed?: string[];
  limits: string[];
  troubleshooting?: Array<{ symptom: string; fix: string }>;
  uninstall?: string;
  verified?: {
    version?: string;
    date?: string;
    how?: string;
    /** Set when the version belongs to a program with another name than the agent. */
    program?: string;
    /** Set when surfaces of the agent were verified to different depths. */
    levels?: Array<{ surface: string; how: string }>;
  };
}
