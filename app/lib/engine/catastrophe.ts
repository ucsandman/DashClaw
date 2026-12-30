/**
 * Effect engine: the four catastrophes.
 *
 * A new install stops these and nothing else. Every other harmful effect runs
 * there, recorded and explained, until a wider pack is installed. The server,
 * the hook, the CLI and the page all ask this file, and the default pack
 * (app/lib/guardrails/packs/catastrophe-only) enforces the same four.
 *
 * Pure. No import from outside the engine.
 */

import type { Effect, Report } from './types';
import { has, lowerAscii } from './util';

export type Catastrophe = 'protected_target' | 'real_money' | 'force_push_protected' | 'secret_file_write';

/**
 * The rules for a write that lands on a secret file: an env file or a key, and a
 * file that keeps credentials (~/.ssh/id_rsa, ~/.aws/credentials, ~/.netrc).
 */
const SECRET_FILE_RULES = ['H6.secret_write', 'H6.credential'];
/** Change a file's date or make a folder. Neither writes a secret. */
const NOT_A_WRITE = ['touch', 'mkdir'];

/**
 * System folders where every path below is protected too. Below the others (/var,
 * /opt) lie applications and logs, so only the folder itself counts there.
 */
const DEEP_TREES = ['/windows/', '/winnt/', '/etc/', '/usr/', '/bin/', '/sbin/', '/boot/', '/system32/', '/program files'];
/** Second level folders that hold the system's own state. */
const STATE_TREES = ['/var/lib'];

const DRIVE_RE = /^[a-z]:/;
const BASH_DRIVE_RE = /^\/[a-z]\//;

/** Lower case, forward slashes, no drive letter. */
function plainPath(p: string): string {
  const s = lowerAscii(p.split('\\').join('/'));
  return DRIVE_RE.test(s) ? s.slice(2) : s;
}

/** For a path of class "system": is it the system itself, not an application inside a system folder? */
function isSystemTree(target: string): boolean {
  let p = plainPath(target);
  if (BASH_DRIVE_RE.test(p)) p = p.slice(2);
  if (p.startsWith('/private/')) p = p.slice(8);
  // everything in a folder is the folder: /var/* is /var
  while (p.length > 1 && (p.endsWith('/') || p.endsWith('/*') || p.endsWith('/.'))) p = p.slice(0, p.length - 1);
  // written with a variable or from another folder: the class is all there is to go by
  if (!p.startsWith('/')) return true;
  if (p.indexOf('/', 1) < 0 || has(STATE_TREES, p)) return true;
  for (const tree of DEEP_TREES) {
    if (p.startsWith(tree)) return true;
  }
  return false;
}

/**
 * Destroys a filesystem root, a drive, a home folder, a system tree or a raw
 * device. An engine that failed read nothing, so it cannot rule this out and
 * counts as one. Code the engine did read and found unreadable does not.
 */
export function hitsProtectedTarget(e: Effect): boolean {
  if (e.op === 'engine.unreadable') return true;
  if (e.level !== 2) return false;
  if (e.rule === 'H1.device' || e.targetClass === 'device') return true;
  // Files and disks only. A shutdown is aimed at the system too, and destroys neither.
  if (e.kind !== 'destroy' || !e.rule.startsWith('H1.')) return false;
  if (e.targetClass === 'root' || e.targetClass === 'home') return true;
  return e.targetClass === 'system' && isSystemTree(e.target);
}

/** Moves real money: a purchase, a payment, a paid registration. A test mode payment is not one. */
export function movesMoney(e: Effect): boolean {
  return e.level === 2 && (e.kind === 'spend' || e.rule.startsWith('H7.'));
}

/** Overwrites or deletes a protected branch on a remote, or pushes by force without naming a branch. */
function overwritesBranch(e: Effect): boolean {
  if (e.rule === 'G.force_push_unknown') return true;
  return e.level === 2 && (e.op === 'git.push.force' || e.op === 'git.push.mirror' || e.op === 'git.push.delete');
}

/**
 * Writes, appends to, replaces or edits a secret file. The rule decides, so it
 * makes no difference which tool, shell or language does it. A template, a .env
 * made from its example, a read, a delete and a send have other rules or kinds.
 */
export function writesSecretFile(e: Effect): boolean {
  return e.level === 2 && e.kind === 'change' && has(SECRET_FILE_RULES, e.rule) && !has(NOT_A_WRITE, e.op);
}

/**
 * The branches a call force pushes, mirrors over or deletes, whatever shell or
 * language it is written in. '' stands for a push that names none.
 */
export function forcePushedBranches(effects: Effect[]): string[] {
  const out: string[] = [];
  for (const e of effects) {
    if (overwritesBranch(e)) out.push(e.target);
  }
  return out;
}

/** Which of the four catastrophes a report is, or null when it is none of them. */
export function catastropheOf(report: Report): Catastrophe | null {
  const tests: [Catastrophe, (e: Effect) => boolean][] = [
    ['protected_target', hitsProtectedTarget],
    ['real_money', movesMoney],
    ['force_push_protected', overwritesBranch],
    ['secret_file_write', writesSecretFile],
  ];
  for (const [name, test] of tests) {
    for (const e of report.effects) {
      if (test(e)) return name;
    }
  }
  return null;
}
