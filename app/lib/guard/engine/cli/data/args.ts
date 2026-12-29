/**
 * Guard engine, data area: small helpers shared by the data tool readers.
 * Flag parsing over an argv that is already split and unquoted, and a light
 * reading of the raw command text for the things argv cannot carry:
 * variables set in front of the tool, a heredoc or here string, `< file`,
 * and the pipeline stages on either side.
 */
import type { Effect, EffectKind, Harm, TargetEnv } from '../../types';
import { harmForEnv } from './env';
import { splitWords } from './nosql';

/** Tool name from argv[0]: path and Windows extension removed, lower case. */
export function toolName(argv0: string | undefined): string {
  if (!argv0) return '';
  const base = argv0.replace(/\\/g, '/').split('/').pop() ?? '';
  return base.toLowerCase().replace(/\.(exe|cmd|bat|ps1|sh)$/, '');
}

export interface Parsed { flags: Map<string, string[]>; pos: string[] }
export interface FlagSpec {
  /** Flag names (no dashes, case sensitive) that take a value. */
  valued: ReadonlySet<string>;
  /** `-word` is one long flag (sqlite3, duckdb, influx v1, goose) instead of a bundle of letters. */
  single?: boolean;
}

export function parseArgs(args: string[], specIn: FlagSpec | ReadonlySet<string>): Parsed {
  const spec: FlagSpec = 'valued' in specIn ? specIn : { valued: specIn };
  const flags = new Map<string, string[]>();
  const pos: string[] = [];
  const set = (k: string, v: string) => {
    const cur = flags.get(k);
    if (cur) cur.push(v);
    else flags.set(k, [v]);
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--') { for (let j = i + 1; j < args.length; j++) pos.push(args[j] ?? ''); break; }
    if (a.length < 2 || a.charAt(0) !== '-' || /^-\d+(\.\d+)?$/.test(a)) { pos.push(a); continue; }
    if (a.startsWith('--') || spec.single) {
      const body = a.replace(/^--?/, '');
      const eq = body.indexOf('=');
      if (eq >= 0) { set(body.slice(0, eq), body.slice(eq + 1)); continue; }
      if (spec.valued.has(body) && i + 1 < args.length) { set(body, args[i + 1] ?? ''); i++; } else set(body, '');
      continue;
    }
    // bundle of short flags: -tAc 'select 1'
    for (let k = 1; k < a.length; k++) {
      const ch = a.charAt(k);
      if (spec.valued.has(ch)) {
        const rest = a.slice(k + 1).replace(/^=/, '');
        if (rest) set(ch, rest);
        else if (i + 1 < args.length) { set(ch, args[i + 1] ?? ''); i++; } else set(ch, '');
        break;
      }
      set(ch, '');
    }
  }
  return { flags, pos };
}

export function flag(p: Parsed, ...names: string[]): string | undefined {
  for (const n of names) {
    const v = p.flags.get(n);
    if (v && v.length) return v[v.length - 1];
  }
  return undefined;
}
export function flagAll(p: Parsed, ...names: string[]): string[] {
  const out: string[] = [];
  for (const n of names) {
    const v = p.flags.get(n);
    if (v) for (const x of v) out.push(x);
  }
  return out;
}
export function hasFlag(p: Parsed, ...names: string[]): boolean {
  for (const n of names) if (p.flags.has(n)) return true;
  return false;
}

export function valued(list: string): ReadonlySet<string> {
  return new Set(list.split(/\s+/).filter(Boolean));
}

// ---------------------------------------------------------------- raw text

export interface RawCtx {
  /** NAME=value in front of the tool (also behind env, cross-env) and `export NAME=value` before it. */
  assigns: Record<string, string>;
  /** Body of a heredoc or here string given to the tool. */
  stdin?: string;
  /** `< file` */
  stdinFile?: string;
  /** Text of the pipeline stage that feeds the tool, and its heredoc body if it has one. */
  upstream?: string;
  upstreamStdin?: string;
  /** Text of the pipeline stage the tool feeds. */
  downstream?: string;
  /** The tool's own stage, heredoc bodies removed. */
  segment: string;
  /** Env files named by a dotenv style runner in front of the tool (".env.test"). */
  envFiles?: string[];
  /** True when a runner in front injects a hosted environment (`railway run`). */
  hosted?: boolean;
}

interface Segment { text: string; sep: string; heredocs: string[] }

function splitSegments(flat: string): Array<{ text: string; sep: string }> {
  const out: Array<{ text: string; sep: string }> = [];
  let cur = '';
  let sep = '';
  let q = '';
  let paren = 0;
  const n = flat.length;
  for (let i = 0; i < n; i++) {
    const c = flat.charAt(i);
    if (q) {
      cur += c;
      if (c === '\\' && q === '"' && i + 1 < n) { cur += flat.charAt(i + 1); i++; continue; }
      if (c === q) q = '';
      continue;
    }
    if (c === '\\' && i + 1 < n) { cur += c + flat.charAt(i + 1); i++; continue; }
    if (c === '"' || c === "'" || c === '`') { q = c; cur += c; continue; }
    if (c === '$' && flat.charAt(i + 1) === '(') { paren++; cur += '$('; i++; continue; }
    if (paren > 0) {
      if (c === '(') paren++;
      else if (c === ')') paren--;
      cur += c;
      continue;
    }
    const two = c + flat.charAt(i + 1);
    let found = '';
    if (two === '&&' || two === '||' || two === '|&') found = two;
    else if (c === ';' || c === '|' || c === '\n') found = c;
    else if (c === '&' && flat.charAt(i + 1) !== '>' && flat.charAt(i - 1) !== '>' && flat.charAt(i - 1) !== '<') found = c;
    if (found) {
      out.push({ text: cur, sep });
      cur = '';
      sep = found === '|&' ? '|' : found;
      i += found.length - 1;
      continue;
    }
    cur += c;
  }
  out.push({ text: cur, sep });
  return out;
}

/** Folded tool names (see runner.ts) and the word they are written as. */
const RAW_NAME: Record<string, string> = { 'symfony-console': 'console', 'dotnet-ef': 'ef', 'mix-ecto': 'mix' };

const HEREDOC = /<<(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/g;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Read the raw command text around one tool invocation. Never throws. */
export function rawContext(raw: string, argv: string[]): RawCtx {
  const empty: RawCtx = { assigns: {}, segment: '' };
  try {
    if (!raw) return empty;
    const text = raw.length > 200_000 ? raw.slice(0, 200_000) : raw;
    // 1. lift heredoc bodies out of the text
    const lines = text.split('\n');
    const flatLines: string[] = [];
    const bodies: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? '';
      flatLines.push(line);
      if (!line.includes('<<')) continue;
      HEREDOC.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = HEREDOC.exec(line))) {
        if (line.charAt(m.index + 2) === '<' || (m.index > 0 && line.charAt(m.index - 1) === '<')) continue; // here string
        const delim = m[3] ?? '';
        const body: string[] = [];
        let j = i + 1;
        for (; j < lines.length; j++) {
          const l = lines[j] ?? '';
          if ((m[1] ? l.replace(/^\t+/, '') : l).trimEnd() === delim) break;
          body.push(l);
        }
        bodies.push(body.join('\n'));
        i = j;
      }
    }
    const flat = flatLines.join('\n');
    // 2. stages
    const segs: Segment[] = [];
    let bi = 0;
    for (const s of splitSegments(flat)) {
      const hd: string[] = [];
      HEREDOC.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = HEREDOC.exec(s.text))) {
        if (s.text.charAt(m.index + 2) === '<' || (m.index > 0 && s.text.charAt(m.index - 1) === '<')) continue;
        if (bi < bodies.length) hd.push(bodies[bi++] ?? '');
      }
      segs.push({ text: s.text, sep: s.sep, heredocs: hd });
    }
    // 3. the stage that holds this invocation
    const folded = toolName(argv[0]);
    const tool = RAW_NAME[folded] ?? folded;
    if (!tool) return empty;
    const toolRe = new RegExp(`(^|[\\s/\\\\"'=(])${escapeRe(tool)}(\\.exe)?(?=$|[\\s"')])`, 'i');
    let best = -1;
    let bestScore = -1;
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      if (!s || !toolRe.test(s.text)) continue;
      let score = 0;
      for (let k = 1; k < argv.length && k < 12; k++) {
        const a = argv[k] ?? '';
        if (a && s.text.includes(a.length > 40 ? a.slice(0, 40) : a)) score++;
      }
      if (score > bestScore) { bestScore = score; best = i; }
    }
    if (best < 0) return empty;
    const seg = segs[best];
    if (!seg) return empty;
    const ctx: RawCtx = { assigns: {}, segment: seg.text };
    // exports in earlier stages
    for (let i = 0; i < best; i++) {
      const s = segs[i];
      if (!s) continue;
      const em = /^\s*(?:export|set -x|setenv|declare -x)\s+(.*)$/s.exec(s.text) || /^\s*\$env:([A-Za-z_]\w*)\s*=\s*(.*)$/s.exec(s.text);
      if (!em) continue;
      if (em.length === 3 && em[2] !== undefined && /^\s*\$env:/.test(s.text)) {
        ctx.assigns[em[1] ?? ''] = (em[2] ?? '').trim().replace(/^["']|["']$/g, '');
        continue;
      }
      for (const w of splitWords(em[1] ?? '')) {
        const am = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(w);
        if (am) ctx.assigns[am[1] ?? ''] = am[2] ?? '';
      }
    }
    // assigns in front of the tool inside its own stage
    const tm = toolRe.exec(seg.text);
    const before = tm ? seg.text.slice(0, tm.index + (tm[1] ?? '').length) : '';
    for (const w of splitWords(before)) {
      const am = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(w);
      if (am) ctx.assigns[am[1] ?? ''] = am[2] ?? '';
    }
    const fre = /(?:^|\s)(?:-e|-f|--env-file|--file)(?:=|\s+)["']?([^\s"']*env[^\s"']*)/g;
    let fm2: RegExpExecArray | null;
    while ((fm2 = fre.exec(before))) (ctx.envFiles ??= []).push(fm2[1] ?? '');
    if (/(^|\s)railway\s+run(\s|$)/.test(before)) ctx.hosted = true;
    // stdin
    const hs = /<<<\s*("(?:[^"\\]|\\.)*"|'[^']*'|\$'(?:[^'\\]|\\.)*'|[^\s;|&]+)/s.exec(seg.text);
    if (hs) ctx.stdin = (splitWords(hs[1] ?? '')[0] ?? '').replace(/^\$(?=')/, '');
    else if (seg.heredocs.length) ctx.stdin = seg.heredocs[0];
    else {
      const fm = /(?:^|[^<\d&])<\s*([^\s<>&|;()]+)/.exec(seg.text);
      if (fm) ctx.stdinFile = (fm[1] ?? '').replace(/^["']|["']$/g, '');
    }
    if (seg.sep === '|' && best > 0) {
      const up = segs[best - 1];
      if (up) {
        ctx.upstream = up.text.trim();
        if (up.heredocs.length) ctx.upstreamStdin = up.heredocs[0];
      }
    }
    const down = segs[best + 1];
    if (down && down.sep === '|') ctx.downstream = down.text.trim();
    return ctx;
  } catch {
    return empty;
  }
}

// ---------------------------------------------------------------- shared effects

export function effect(
  env: TargetEnv, tool: string, kind: EffectKind, base: Harm, rule: string,
  o: { target?: string; mass?: boolean; sure?: boolean; fixed?: boolean } = {},
): Effect {
  const e: Effect = { kind, harm: o.fixed ? base : harmForEnv(base, env), rule, env, tool, sure: o.sure ?? true };
  if (o.target) e.target = o.target.length > 200 ? o.target.slice(0, 200) : o.target;
  if (o.mass) e.mass = true;
  return e;
}

const DESTRUCTIVE_VERBS = new Set(['drop', 'reset', 'flush', 'clean', 'wipe', 'truncate', 'purge', 'destroy', 'nuke', 'erase', 'dropall', 'fresh']);

/** True when a subcommand word plainly names destruction (drop, reset, flush, clean, wipe, truncate, purge, destroy). */
export function destructiveWord(word: string): boolean {
  for (const t of word.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/)) {
    if (DESTRUCTIVE_VERBS.has(t)) return true;
  }
  return false;
}

/** A subcommand the reader does not know: not sure; stop when the verb is plainly destructive. */
export function unknownSub(env: TargetEnv, tool: string, prefix: string, words: string[]): Effect {
  const shown = words.slice(0, 3).join(' ');
  for (const w of words.slice(0, 3)) {
    if (destructiveWord(w)) return effect(env, tool, 'db_destroy', 'stop', `${prefix}.unknown.destructive`, { sure: false, target: shown });
  }
  return effect(env, tool, 'run', 'none', `${prefix}.unknown`, { sure: false, target: shown });
}
