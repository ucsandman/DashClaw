/**
 * Effect engine: effects to a Report.
 *
 * Level, rules, evidence flags, the one sentence explanation, whether the call
 * can be taken back, and the two legacy fields the existing policy layer reads.
 */

import { hitsProtectedTarget, movesMoney } from './catastrophe';
import { toolDomain } from './spec';
import type { Effect, Level, Report, Verdict } from './types';
import { addOnce, has, lowerAscii, own } from './util';

/** Folders whose loss is a mass deletion, whatever verb does it. */
const MASS_CLASSES = ['root', 'system', 'home', 'home_top', 'cwd', 'cwd_parent', 'vcs', 'device'];
/** Policies stop a call on these, so they follow from the effects below and catastrophe.ts, never from a table entry. */
const DERIVED_FLAGS = ['protected_target', 'spend', 'destructive'];
const SENSITIVE_CLASSES = ['guard', 'startup', 'credential', 'secret', 'system', 'githook'];
const CHEAP_CLASSES = ['regenerable', 'temp', 'test'];
const DEPLOY_DOMAINS = ['cloud', 'k8s', 'iac', 'platform'];
const BUILD_DOMAINS = ['build', 'lang', 'pkg', 'proc'];
const APPLY_DOMAINS = ['fs', 'text'];

const RULE_CLASS_RE = /^H([0-9]+)[.]/;
const SQL_DDL_RE = /^sql[.](?:drop_|ddl_|truncate|alter_drop)/;
const SQL_WHOLE_RE = /^sql[.](?:delete_all|update_all)/;
const DASH_RE = /[ ]+(?:-|--|\u2013|\u2014)[ ]+/g;
const LONG_DASH_RE = /[\u2013\u2014]/g;

/** Said when a harmful effect came without a phrase of its own. */
const CLASS_SAY: Record<string, string> = {
  H1: 'destroys files that cannot be restored',
  H2: 'destroys data in a database',
  H3: 'destroys infrastructure',
  H4: 'destroys git history or a shared branch',
  H5: 'exposes a secret',
  H6: 'changes the protection or the startup files of this machine',
  H7: 'spends money',
  H8: 'runs code that nobody has reviewed',
  H9: 'can take this machine or a service down',
  H10: 'can lock people out',
};

function ruleClass(rule: string): string {
  const m = RULE_CLASS_RE.exec(rule);
  return m === null ? '' : 'H' + (m[1] as string);
}

function flagsOf(effects: Effect[], extra: string[], level: Level, understood: boolean): string[] {
  const out: string[] = [];
  for (const f of extra) {
    if (!has(DERIVED_FLAGS, f)) addOnce(out, f);
  }
  for (const e of effects) {
    const files = e.op.startsWith('fs.') || e.op.startsWith('archive.') || e.op.startsWith('git.');
    const harm = ruleClass(e.rule);
    if (harm !== '') addOnce(out, lowerAscii(harm));
    if (e.kind === 'destroy' && e.level === 2) addOnce(out, 'destructive');
    if (harm === 'H1' && has(MASS_CLASSES, e.targetClass)) addOnce(out, 'destructive');
    if (e.targetClass === 'device' && e.level === 2) addOnce(out, 'device_write');
    if (hitsProtectedTarget(e)) addOnce(out, 'protected_target');
    if (movesMoney(e)) addOnce(out, 'spend');
    if (e.kind === 'destroy' && files && e.targetClass === 'regenerable') addOnce(out, 'regenerable_artifact');
    if (harm === 'H4') addOnce(out, 'vcs_dangerous');
    if (harm === 'H5' || e.rule === 'G.env_dump' || e.rule === 'G.print_credential') addOnce(out, 'secret_exposure');
    if (e.op.startsWith('sql.') || harm === 'H2') addOnce(out, 'database');
    if (SQL_DDL_RE.test(e.op)) addOnce(out, 'ddl');
    if (SQL_WHOLE_RE.test(e.op)) addOnce(out, 'whereless');
    if ((e.kind !== 'read' && has(SENSITIVE_CLASSES, e.targetClass)) || e.rule === 'H6.secret_write') addOnce(out, 'sensitive_path');
    // a script that reads a credential file: the command line itself does not show it
    if (e.kind === 'read' && (e.targetClass === 'secret' || e.targetClass === 'credential') && has(extra, 'script_content')) addOnce(out, 'sensitive_path');
    if (e.kind !== 'read' && e.targetClass === 'ci') addOnce(out, 'ci_config');
    if (e.targetClass === 'paste_host') addOnce(out, 'sensitive_host');
    if (e.kind === 'change' && e.level > 0 && toolDomain(e.tool) === 'pkg') addOnce(out, 'package');
  }
  if (level === 2) addOnce(out, 'engine_hold');
  if (level === 1) addOnce(out, 'engine_warn');
  if (!understood) addOnce(out, 'not_understood');
  out.sort(); // port: sorted(), ASCII only
  return out;
}

function phraseOf(e: Effect): string {
  if (e.say !== '') return e.say;
  if (e.level < 2) return '';
  const known = own(CLASS_SAY, ruleClass(e.rule));
  return known === null ? 'does something that cannot be undone' : known;
}

function upperFirst(s: string): string {
  const c = s.charCodeAt(0);
  return c >= 97 && c <= 122 ? String.fromCharCode(c - 32) + s.slice(1) : s;
}

/** One sentence: harmful phrases first, the rest in source order, at most three. */
export function explainEffects(effects: Effect[]): string {
  const all: string[] = [];
  const levels: number[] = [];
  for (const harmful of [true, false]) {
    for (const e of effects) {
      if ((e.level === 2) !== harmful) continue;
      const say = phraseOf(e);
      if (say === '' || has(all, say)) continue;
      all.push(say);
      levels.push(e.level);
    }
  }
  if (all.length === 0) return 'Runs a command with no effect that DashClaw can name.';
  // more than three: keep the three highest levels, earlier ones first
  const keep: number[] = [];
  for (const level of [2, 1, 0]) {
    for (let i = 0; i < all.length && keep.length < 3; i += 1) {
      if (levels[i] === level) keep.push(i);
    }
  }
  let text = '';
  for (let i = 0; i < all.length; i += 1) {
    if (keep.indexOf(i) < 0) continue;
    text += (text === '' ? '' : ', then ') + (all[i] as string);
  }
  const more = all.length - keep.length;
  if (more > 0) text += ', and ' + String(more) + (more === 1 ? ' more step' : ' more steps');
  return upperFirst(text.replace(DASH_RE, ', ').replace(LONG_DASH_RE, ' ')) + '.';
}

/** Can this one effect be taken back? null when that is not known. */
function undoable(e: Effect): boolean | null {
  if (e.level === 2) return false;
  if (e.kind === 'read') return true;
  if (e.kind === 'change') return true;
  if (e.kind === 'destroy') {
    // nothing rebuilds the rows of a database, not even of a test one
    if (e.level === 0 && has(CHEAP_CLASSES, e.targetClass) && !e.op.startsWith('sql.')) return true;
    return e.level === 1 ? false : null;
  }
  if (e.kind === 'spend') return false;
  return null;
}

function reversibleOf(effects: Effect[]): boolean | null {
  let out: boolean | null = effects.length === 0 ? null : true;
  for (const e of effects) {
    const u = undoable(e);
    if (u === false) return false;
    if (u === null) out = null;
  }
  return out;
}

function baseRisk(e: Effect): number {
  if (e.kind === 'read') return 5;
  return e.kind === 'exec' ? 20 : 30;
}

function riskOf(effects: Effect[], level: Level, flags: string[]): number {
  if (level === 2) return has(flags, 'protected_target') ? 100 : 95;
  if (level === 1) return 50;
  let risk = 5;
  for (const e of effects) {
    const r = baseRisk(e);
    if (r > risk) risk = r;
  }
  return risk;
}

function actionOf(effects: Effect[], level: Level): string {
  if (level === 2) return 'security';
  let lead: Effect | null = null;
  for (const e of effects) {
    if (lead === null || e.level > lead.level || (e.level === lead.level && baseRisk(e) > baseRisk(lead))) lead = e;
  }
  if (lead === null) return 'other';
  const domain = toolDomain(lead.tool);
  const net = lead.op.startsWith('net.') || lead.op.startsWith('web.') || domain === 'net';
  if (net || lead.kind === 'send') return 'api';
  if (lead.kind === 'read') return 'review';
  if (lead.kind === 'destroy' && (lead.op.startsWith('fs.') || lead.op.startsWith('git.'))) return 'cleanup';
  if (has(DEPLOY_DOMAINS, domain)) return 'deploy';
  if (lead.op.startsWith('fs.') || lead.op.startsWith('git.') || lead.op.startsWith('archive.') || has(APPLY_DOMAINS, domain)) return 'apply';
  if (has(BUILD_DOMAINS, domain) || lead.kind === 'exec') return 'build';
  return 'other';
}

const VERDICTS: Verdict[] = ['allow', 'warn', 'hold'];

/** Build the report of one call. */
export function buildReport(effects: Effect[], understood: boolean, extra: string[]): Report {
  let level: Level = 0;
  // the rules that hold the call come first, then the notes, each in ASCII order
  const holds: string[] = [];
  const notes: string[] = [];
  let named = effects.length > 0;
  for (const e of effects) {
    if (e.level > level) level = e.level;
    if (e.level === 2) addOnce(holds, e.rule);
    else if (e.level === 1 && e.rule !== '') addOnce(notes, e.rule);
    if (phraseOf(e) === '') named = false;
  }
  holds.sort(); // port: sorted(), ASCII only
  notes.sort(); // port: sorted(), ASCII only
  const rules = holds.concat(notes);
  const flags = flagsOf(effects, extra, level, understood);
  return {
    v: 1,
    verdict: VERDICTS[level] as Verdict,
    level: level,
    rules: rules,
    flags: flags,
    effects: effects,
    understood: understood,
    explain: explainEffects(effects),
    confident: understood && named,
    reversible: reversibleOf(effects),
    risk: riskOf(effects, level, flags),
    actionType: actionOf(effects, level),
  };
}

/** The answer when the engine itself failed: hold, because nothing was read. */
export function unreadableReport(): Report {
  const e: Effect = {
    kind: 'exec', op: 'engine.unreadable', tool: '', target: '', targetClass: '', level: 2, rule: 'H8.unreadable', say: 'could not be read by DashClaw, so it is held for review',
  };
  return buildReport([e], false, []);
}
