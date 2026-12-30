// Reading commands: package scripts, Makefile recipes, CI `run:` steps and
// shell script bodies. Everything here goes through the shared analyzer
// (app/lib/guard/command-analysis.ts) so a command is understood the same way
// when a rule is written as when it is enforced. `segmentsOf` is the one place
// that analyzer is reached.

import { analyzeCommand } from '../../guard/command-analysis';
import type { CommandSegment } from '../../guard/command-analysis.types';

/** Analyze one command line. */
export function segmentsOf(command: string): CommandSegment[] {
  const text = command.trim();
  if (!text || text.length > 4000) return [];
  try {
    return analyzeCommand(text).segments;
  } catch {
    return [];
  }
}

// ── script bodies ───────────────────────────────────────────────────────────

export interface ScriptLine {
  /** The command with known literal variables filled in. */
  text: string;
  /** 1-based line in the script. */
  line: number;
  /** Inside a branch chosen by an argument or an outside variable (`case "$1" in prod) …`). */
  conditional: boolean;
  /** The label of the `case` arm or `if` test this line sits under, when there is one. */
  arm: string | null;
}

export interface Param {
  name: string;
  /** Default when the caller gives nothing (`${1:-production}`); null when there is none. */
  fallback: string | null;
  /** Which argument it is (`$2`), when it is one. */
  at?: number;
}

/** `live) PROFILE=acme-main`: what a variable becomes when the caller picks that arm. */
export interface ArmValue { name: string; value: string; arm: string; line: number }

export interface ScriptBody {
  lines: ScriptLine[];
  /** Values set inside a branch the caller chooses. */
  arms?: ArmValue[];
  /** How many leading arguments the script keeps before it hands on the rest (`shift`). */
  shifts?: number;
  /** Variables whose value comes from the caller: positional arguments and unset environment variables. */
  params: Param[];
  /** Passes its own arguments on (`"$@"`). */
  forwardsArgs: boolean;
}

const ASSIGN = /^(?:export\s+|readonly\s+|local\s+|declare\s+(?:-\w+\s+)*)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;
const PARAM_DEFAULT = /^\$\{([A-Za-z_][A-Za-z0-9_]*|[1-9])(?::?(?:[-=]([^}]*)|\?[^}]*))?\}$/;
const POSITIONAL = /^\$([1-9])$/;
const CONTROL_ONLY = /^(?:then|else|fi|do|done|esac|\{|\}|;;|set\s+[-+][A-Za-z]+.*|shopt\s.*|trap\s.*|exit(?:\s+\d+)?|return(?:\s+\d+)?|break|continue|true|false|:|shift(?:\s+\d+)?)$/;

function unquote(s: string): string {
  const t = s.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1);
  return t;
}

function stripComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && quote === '"') i += 1;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1] ?? ''))) return line.slice(0, i);
  }
  return line;
}

/** Fill in `$NAME` / `${NAME}` for variables the script itself set to a literal. */
function substitute(text: string, literals: Map<string, string>): string {
  if (literals.size === 0 || !text.includes('$')) return text;
  return text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (whole, a: string | undefined, b: string | undefined) => {
    const name = a ?? b ?? '';
    const value = literals.get(name);
    return value != null ? value : whole;
  });
}

const mentionsParam = (text: string, params: Param[]): boolean => {
  if (/\$(?:[1-9@*#]|\{[1-9@*#])/.test(text)) return true;
  return params.some((p) => new RegExp(`\\$\\{?${p.name}\\b`).test(text));
};

/**
 * Split a shell script into its command lines. Tracks the variables it sets
 * to literals (and fills them in), the ones the caller chooses, and which
 * lines sit inside a branch the caller's choice selects.
 */
export function readScript(body: string): ScriptBody {
  const out: ScriptLine[] = [];
  const params: Param[] = [];
  const literals = new Map<string, string>();
  let forwardsArgs = false;
  // Stack of open blocks; true when the block was opened on a caller's choice.
  interface Block { kind: 'if' | 'case' | 'loop'; chosen: boolean; arm: string | null; subject?: string | null; loop?: { name: string; values: string[] } }
  const blocks: Block[] = [];
  const arms: ArmValue[] = [];
  let shifts = 0;
  const paramOf = (name: string) => params.find((p) => p.name === name);
  /** `for env in staging live` runs its body once for each. */
  const unroll = (text: string): string[] => {
    let texts = [text];
    for (const b of blocks) {
      const loop = b.loop;
      if (!loop || !new RegExp(`\\$\\{?${loop.name}\\b`).test(text)) continue;
      texts = texts.flatMap((t) => loop.values.map((v) => substitute(t, new Map([[loop.name, v]]))));
      if (texts.length > 24) return texts.slice(0, 24);
    }
    return texts;
  };
  const raw = body.split(/\r?\n/);
  let heredocEnd: string | null = null;
  // Lines split out of a one-line arm, so later line numbers stay right.
  let extra = 0;

  for (let i = 0; i < raw.length && i < 600; i += 1) {
    let line = raw[i] ?? '';
    if (heredocEnd != null) {
      if (line.trim() === heredocEnd) heredocEnd = null;
      continue;
    }
    const startLine = i + 1 - extra;
    // Join continuation lines.
    while (/\\\s*$/.test(line) && i + 1 < raw.length) {
      i += 1;
      line = `${line.replace(/\\\s*$/, ' ')}${(raw[i] ?? '').trim()}`;
    }
    line = stripComment(line).trim();
    if (!line) continue;
    const here = /<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/.exec(line);
    if (here && !/<<</.test(line)) heredocEnd = here[1] ?? null;
    if (/"\$@"|\$@|\$\*/.test(line)) forwardsArgs = true;

    // Block structure.
    const caseOpen = /^case\s+(.+?)\s+in\b/.exec(line);
    if (caseOpen) {
      const subject = caseOpen[1] ?? '';
      const name = /\$\{?([A-Za-z_][A-Za-z0-9_]*|[1-9])/.exec(subject)?.[1] ?? '';
      const inline = /\$\{[A-Za-z_1-9][A-Za-z0-9_]*:?-([^}]*)\}/.exec(subject)?.[1];
      blocks.push({ kind: 'case', chosen: mentionsParam(subject, params), arm: null, subject: inline != null ? unquote(inline) : paramOf(name)?.fallback ?? null });
      continue;
    }
    if (line === 'esac' || /^esac\b/.test(line)) {
      if (blocks.length > 0) blocks.pop();
      continue;
    }
    const top = blocks[blocks.length - 1];
    if (top && top.kind === 'case') {
      const arm = /^\(?([^()]+)\)\s*(.*)$/.exec(line);
      if (arm && !/^\$\(/.test(line)) {
        top.arm = (arm[1] ?? '').trim().replace(/["']/g, '');
        line = (arm[2] ?? '').replace(/;;\s*$/, '').trim();
        if (!line) continue;
      } else line = line.replace(/;;\s*$/, '').trim();
    }
    const ifOpen = /^(?:if|elif)\s+(.+?)(?:;\s*then)?$/.exec(line);
    if (ifOpen) {
      const cond = ifOpen[1] ?? '';
      const chosen = mentionsParam(cond, params);
      const label = /["']?\$\{?[A-Za-z_0-9]+\}?["']?\s*(?:==|=|-eq)\s*["']?([A-Za-z0-9_.-]+)["']?/.exec(cond)?.[1] ?? null;
      if (/^elif\b/.test(line) && blocks.length > 0) blocks.pop();
      blocks.push({ kind: 'if', chosen, arm: label });
      continue;
    }
    if (/^else\b/.test(line)) {
      const open = blocks[blocks.length - 1];
      if (open && open.kind === 'if') open.arm = null;
      line = line.replace(/^else\s*/, '').trim();
      if (!line) continue;
    }
    if (/^fi\b/.test(line)) {
      if (blocks.length > 0) blocks.pop();
      continue;
    }
    const oneLine = /^(for\s+[A-Za-z_][A-Za-z0-9_]*\s+in\s+[^;]+);\s*do\s+(.+?);?\s*done\b/.exec(line);
    if (/^(?:for|while|until|select)\b/.test(line)) {
      const each = /^for\s+([A-Za-z_][A-Za-z0-9_]*)\s+in\s+([^;]+?)\s*(?:;|$)/.exec(oneLine?.[1] ?? line);
      const values = substitute(each?.[2] ?? '', literals).split(/\s+/).map(unquote).filter(Boolean);
      const loop = each && values.length > 0 && values.length <= 12 && values.every((v) => /^[\w.:/@-]+$/.test(v)) ? { name: each[1] ?? '', values } : undefined;
      blocks.push({ kind: 'loop', chosen: false, arm: null, loop });
      if (!oneLine) continue;
      for (const text of unroll(substitute(oneLine[2] ?? '', literals))) out.push({ text, line: startLine, conditional: blocks.some((b) => b.chosen), arm: null });
      blocks.pop();
      continue;
    }
    if (/^done\b/.test(line)) {
      if (blocks.length > 0) blocks.pop();
      continue;
    }
    const shift = /^shift(?:\s+(\d+))?(?:\s*\|\|.*)?$/.exec(line);
    if (shift) {
      shifts += Number(shift[1] ?? 1);
      continue;
    }
    if (/^(?:function\s+)?[A-Za-z_][A-Za-z0-9_-]*\s*\(\)\s*\{?$/.test(line) || CONTROL_ONLY.test(line)) continue;

    // `dev) profile=a; cluster=b ;;`
    const several = line.split(/;\s*/).filter(Boolean);
    if (several.length > 1 && several.every((part) => { const m = ASSIGN.exec(part); return m != null && !/\s/.test(unquoteAware(m[2] ?? '')); })) {
      raw.splice(i + 1, 0, ...several.slice(1));
      extra += several.length - 1;
      line = several[0] ?? '';
    }

    // Assignments on their own line.
    const assign = ASSIGN.exec(line);
    if (assign && !/\s/.test(unquoteAware(assign[2] ?? ''))) {
      const name = assign[1] ?? '';
      const value = unquote(assign[2] ?? '');
      const def = PARAM_DEFAULT.exec(value);
      const pos = POSITIONAL.exec(value);
      const choice = [...blocks].reverse().find((b) => b.chosen);
      if (choice && !def && !pos && !/\$\(|`/.test(value)) {
        // The caller's choice decides this value. Without one, the arm of the
        // default choice does; an `if` leaves what was set before it.
        const filled = substitute(value, literals);
        const labels = (choice.arm ?? '').split('|').map((a) => a.trim());
        if (choice.arm && choice.arm !== '*') arms.push({ name, value: filled, arm: labels[0] ?? '', line: startLine });
        const isDefault = choice.kind === 'case' && choice.subject != null && labels.includes(choice.subject);
        const known = paramOf(name);
        if (!known) params.push({ name, fallback: isDefault ? filled : literals.get(name) ?? null });
        else if (isDefault) known.fallback = filled;
        literals.delete(name);
        continue;
      }
      if (def) {
        const fallback = def[2] != null ? substitute(unquote(def[2]), literals) : null;
        const at = /^[1-9]$/.test(def[1] ?? '') ? { at: shifts + Number(def[1]) } : {};
        if (!params.some((p) => p.name === name)) params.push({ name, fallback: fallback?.startsWith('?') ? null : fallback, ...at });
        literals.delete(name);
      } else if (pos) {
        if (!params.some((p) => p.name === name)) params.push({ name, fallback: null, at: shifts + Number(pos[1]) });
        literals.delete(name);
      } else if (/\$\(|`/.test(value)) {
        literals.delete(name);
      } else {
        const filled = substitute(value, literals);
        // A value built from a caller's choice stays a caller's choice.
        if (mentionsParam(filled, params)) {
          const dep = params.find((p) => new RegExp(`\\$\\{?${p.name}\\b`).test(filled));
          const fallback = dep && dep.fallback != null
            ? filled.replace(new RegExp(`\\$\\{${dep.name}\\}|\\$${dep.name}\\b`, 'g'), dep.fallback)
            : null;
          if (!params.some((p) => p.name === name)) params.push({ name, fallback });
          literals.delete(name);
        } else literals.set(name, filled);
      }
      continue;
    }

    const chosenBlock = [...blocks].reverse().find((b) => b.chosen);
    for (const text of unroll(substitute(line, literals))) {
      out.push({ text, line: startLine, conditional: chosenBlock != null, arm: chosenBlock?.arm ?? null });
    }
  }

  // Inline `${1:-prod}` / `${STAGE:-dev}` used directly in a command.
  for (const l of out) {
    for (const m of l.text.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*|[1-9])(?::?-([^}]*))?\}/g)) {
      const name = m[1] ?? '';
      if (literals.has(name)) continue;
      if (/^[1-9]$/.test(name) || m[2] != null) {
        if (!params.some((p) => p.name === name)) params.push({ name, fallback: m[2] != null ? unquote(m[2]) : null });
      }
    }
    if (/\$[1-9]\b/.test(l.text) && !params.some((p) => /^[1-9]$/.test(p.name))) {
      params.push({ name: (/\$([1-9])\b/.exec(l.text)?.[1]) ?? '1', fallback: null });
    }
  }
  return { lines: out, params, forwardsArgs, arms, shifts };
}

function unquoteAware(value: string): string {
  // Whitespace inside quotes is part of the value, not a second word.
  return value.replace(/"[^"]*"|'[^']*'/g, 'q');
}

/** The same line with every caller-chosen variable replaced by its default (or by nothing). */
export function withDefaults(text: string, params: Param[]): string {
  let out = text;
  for (const p of params) {
    const re = new RegExp(`\\$\\{${p.name}(?::?[-=][^}]*)?\\}|\\$${p.name}\\b`, 'g');
    out = out.replace(re, (whole, at: number) => {
      if (p.fallback != null) return p.fallback;
      // `-n $ns rollout`, `stacks/$name/compose.yml`: without its value the rest would be read as something else.
      const before = out.slice(Math.max(0, at - 60), at);
      const after = out[at + whole.length] ?? '';
      const joined = /[^\s"']["']?$/.test(before) || /[^\s"';&|)]/.test(after);
      return joined || /(?:^|\s)--?[A-Za-z][\w-]*\s+["']?$/.test(before) ? whole : '';
    });
  }
  return out.replace(/"\$@"|\$@|\$\*/g, '').replace(/""|''/g, '');
}

/** Does this line use something the caller chooses? */
export function usesParam(text: string, body: ScriptBody): boolean {
  if (/\$(?:[1-9]\b|\{[1-9])/.test(text)) return true;
  return body.params.some((p) => new RegExp(`\\$\\{?${p.name}\\b`).test(text));
}

// ── names in a command ──────────────────────────────────────────────────────

const WORD_SPLIT = /[/\\:@=,;]+/;

/**
 * The pieces a name can hide in, the way the enforcer breaks arguments up:
 * `-var-file=envs/production.tfvars` gives `envs`, `production.tfvars`,
 * `production`, `tfvars`. Arguments with whitespace are prose and left out.
 */
export function slotsOf(seg: CommandSegment): Set<string> {
  const slots = new Set<string>();
  const raw: string[] = [];
  for (const values of Object.values(seg.options ?? {})) raw.push(...values);
  raw.push(...Object.values(seg.env ?? {}), ...(seg.positionals ?? []));
  if (seg.cwd) raw.push(seg.cwd);
  for (const word of raw) {
    if (!word || /\s/.test(word)) continue;
    const w = word.toLowerCase();
    slots.add(w);
    for (const piece of w.split(WORD_SPLIT)) {
      if (!piece) continue;
      slots.add(piece);
      if (piece.includes('.')) for (const part of piece.split('.')) if (part) slots.add(part);
    }
  }
  return slots;
}

/** Every plain word of a segment, option names included. */
export function flagsOf(seg: CommandSegment): Set<string> {
  const out = new Set<string>();
  for (const flag of Object.keys(seg.options ?? {})) out.add(flag);
  for (const w of seg.words ?? []) if (w.startsWith('-')) out.add(w.split('=')[0] ?? w);
  return out;
}

export function optionValue(seg: CommandSegment, ...flags: string[]): string | null {
  for (const flag of flags) {
    const v = seg.options?.[flag];
    if (v && v.length > 0 && v[0]) return v[0];
  }
  // `--flag=value` and `-fvalue` forms the analyzer may leave in words.
  for (const w of seg.words ?? []) {
    for (const flag of flags) {
      if (w.startsWith(`${flag}=`)) return w.slice(flag.length + 1);
    }
  }
  return null;
}
