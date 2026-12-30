/**
 * Rules that need more than one word of a command: engine-spec/line-rules.json.
 * Each rule is a regex over the whole command line in lower case, with single spaces.
 * port: hooks/dashclaw_engine/handlers/lines.py
 */
import specData from '../../../../hooks/dashclaw_engine/spec.json';
import type { EffectKind, Level } from '../types';
import { has, lowerAscii, own } from '../util';
import type { Walk } from '../util';

interface LineRule {
  /** Tools the rule is for. "http" stands for every request: "method url body". */
  tools: string[];
  re: string;
  /** The rule does not hold when this matches as well. */
  not?: string;
  /** Match the line as written instead of in lower case. */
  cased?: boolean;
  kind?: EffectKind;
  level: Level;
  rule: string;
  say: string;
  /** False when the environment of the target changes nothing (a change to this machine). */
  env?: boolean;
}

export interface LineHit {
  kind: EffectKind;
  level: Level;
  rule: string;
  say: string;
}

const RULES = lineRules();
const COMPILED: Record<string, RegExp> = {};
const GAPS_RE = /[ \t\r\n]+/g;

function lineRules(): LineRule[] {
  const tables = (specData as unknown as { tables: Record<string, unknown> }).tables;
  const table = own(tables, 'line-rules') as { rules?: LineRule[] } | null;
  return table === null || table.rules === undefined ? [] : table.rules;
}

function matches(src: string, line: string): boolean {
  let re = own(COMPILED, src);
  if (re === null) {
    re = new RegExp(src); // port: re.compile(src, re.ASCII)
    COMPILED[src] = re;
  }
  return re.test(line);
}

/** The strongest rule for this command line, with its level after the environment is taken into account. null when none holds. */
export function ruleHit(w: Walk, tool: string, line: string, env: string): LineHit | null {
  let best: LineHit | null = null;
  let low = '';
  let raw = '';
  for (const r of RULES) {
    if (!has(r.tools, tool) || (best !== null && best.level >= r.level)) continue;
    if (raw === '') {
      raw = line.replace(GAPS_RE, ' ') + ' ';
      low = lowerAscii(raw);
    }
    const text = r.cased === true ? raw : low;
    if (!matches(r.re, text) || (r.not !== undefined && matches(r.not, text))) continue;
    let level = r.level;
    if (r.env !== false && level > 0) {
      if (env === 'test') continue;
      if (env === 'local' && level === 2) level = 1;
    }
    best = { kind: r.kind === undefined ? 'change' : r.kind, level: level, rule: level === r.level ? r.rule : 'G.local', say: r.say };
  }
  return best;
}

/** True when a rule exists for the tool, so that callers can skip the work of building the line. */
export function hasRules(tool: string): boolean {
  for (const r of RULES) {
    if (has(r.tools, tool)) return true;
  }
  return false;
}
