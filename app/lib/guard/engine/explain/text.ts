/**
 * Guard engine, explainer: the only place where text from the act enters a sentence.
 *
 * Every sentence is a fixed phrase from the tables with at most three slots:
 * the target, the tool and the destination. A slot value is data the agent
 * wrote, so it is cleaned, bounded and quoted here, and a value shaped like a
 * sentence of its own is refused outright.
 *
 * Pure and synchronous. Never throws.
 */

const MAX_TARGET = 60;

/** A target fit to be quoted inside a phrase, or null when it must not be shown. */
export function cleanTarget(value: unknown, max: number = MAX_TARGET): string | null {
  if (typeof value !== 'string') return null;
  // the engine's own marker for words that arrive through a pipe, not something the person typed
  if (typeof value === 'string' && value.includes('XARGS_INPUT')) return null;
  let flat = '';
  for (let k = 0; k < value.length && flat.length < 400; k++) {
    const code = value.charCodeAt(k);
    flat += code < 32 || code === 127 || (code >= 0x2028 && code <= 0x202f) ? ' ' : value.charAt(k);
  }
  // direction marks and invisible characters make a name read as another one
  flat = flat.replace(/\p{Cf}/gu, '\ufffd').replace(/\s+/g, ' ').trim();
  if (!flat) return null;
  // A value that reads as prose would become our words. Refuse it.
  if (/[.!?]\s+[A-Za-z]/.test(flat)) return null;
  if (flat.split(' ').length > 8) return null;
  flat = flat.replace(/"/g, "'");
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Shorten an already clean value from the middle, so the end of a path stays readable. */
export function shorten(value: string | null, max: number): string | null {
  if (value === null || value.length <= max) return value;
  const tail = Math.ceil((max - 1) / 2);
  return `${value.slice(0, max - 1 - tail)}…${value.slice(-tail)}`;
}

/** A tool name fit to be shown, or null. Tool names never contain prose. */
export function cleanTool(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const flat = value.trim();
  if (!flat || flat.length > 64) return null;
  if (!/^[A-Za-z0-9_@.+:/\\[\]-]+( [A-Za-z0-9_@.+:/-]+){0,2}$/.test(flat)) return null;
  return flat;
}

/** A host name fit to be shown, or null. */
export function cleanHost(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const flat = value.trim().toLowerCase();
  if (!flat || flat.length > 60) return null;
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(flat)) return null;
  return flat;
}

export interface Slots {
  /** The target, already cleaned. */
  t?: string | null;
  /** The tool, already cleaned. */
  tool?: string | null;
  /** Where data goes, already cleaned. */
  to?: string | null;
  /** The folder a pattern is looked for in, already cleaned. */
  in?: string | null;
}

const NO_TARGET = 'a target the command does not name';
/** Words that cannot end a phrase: something has to follow them. */
const NEEDS_OBJECT = / (in|on|at|to|from|of|for|with|by|as|into|under|over|off|from|through|match|runs|run|running|than|that|and|or)$/i;
const NO_DEST = 'another computer';

/**
 * Put the slot values into a fixed phrase.
 *   {t}    the target in quotes
 *   {T}    the target bare, for use inside brackets (quoted when it has spaces or brackets)
 *   {tool} the tool
 *   {to}   the destination host
 *   {in}   the folder a pattern is looked for in
 * A phrase whose slot has no value drops the bracket or the word around it.
 */
export function fill(template: string, slots: Slots): string {
  let out = template;
  const t = slots.t ?? null;
  if (t) {
    const bare = /[\s()]/.test(t) ? `"${t}"` : t;
    out = out.split('{T}').join(bare).split('{t}').join(`"${t}"`);
  } else {
    // "the branch {t}" reads well without the name. A verb or a preposition needs something after it.
    out = out
      .replace(/ \(\{T\}\)/g, '')
      .replace(/( an app| one item) from \{t\}/, '$1')
      .replace(/( running programs) that match \{t\}/, '$1')
      .replace(/( network connection) to \{T\}/, '$1')
      .replace(/( rows? in) \{t\}/, '$1 a table the command does not name')
      .replace(/((?:^| )(?:the|its?|a|an|local|every|one)(?: [\w,'-]+){0,8}) \{t\}/gi, (whole: string, before: string) => (NEEDS_OBJECT.test(before) ? whole : before))
      .split('{T}')
      .join(NO_TARGET)
      .split('{t}')
      .join(NO_TARGET);
  }
  const tool = slots.tool ?? null;
  if (tool) out = out.split('{tool}').join(tool);
  else out = out.replace(/ \([^()]*\{tool\}[^()]*\)/g, '').split(' with {tool}').join('').split('{tool}').join('a tool');
  if (slots.in) out = out.split('{in}').join(slots.in);
  const to = slots.to ?? null;
  out = out.split('{to}').join(to ?? NO_DEST);
  return out.replace(/\s+/g, ' ').replace(/ ,/g, ',').replace(/ \.( |$)/g, '.$1').trim();
}

/** "1 routine step" or "3 routine steps". Both forms are fixed strings. */
export function count(n: number, one: string, many: string): string {
  return n === 1 ? `1 ${one}` : `${n} ${many}`;
}
