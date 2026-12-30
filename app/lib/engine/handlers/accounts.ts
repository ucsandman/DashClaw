/**
 * Accounts of this machine or its domain: passwords, groups, blocking and removing.
 * One reading for passwd, chpasswd, userdel, net user, net localgroup, dscl and pw.
 * port: hooks/dashclaw_engine/handlers/accounts.py
 */
import { classifyEnv } from '../paths';
import type { Level } from '../types';
import { emit, fx, joinShow, lowerAscii, optHas, showTarget } from '../util';
import type { Arg, Handler, Inv, Walk } from '../util';

const TEST_NAME_RE = /^(?:guest|test|tmp|temp|dummy|demo)|(?:test|dummy|demo|sandbox|fixture)[-_.0-9]*$|[-_.](?:test|e2e|tmp)[-_.]|[a-z]Test(?:[A-Z0-9_]|$)/;
const ADMIN_GROUP_RE = /^(?:.*[\\/])?(?:wheel|sudo|admin|administrators|domain admins|enterprise admins|schema admins|root|0)$/;
const DSCL_USER_RE = /^\/?(?:Local\/Default\/)?Users\/([^/]+)$/i;
const DSCL_GROUP_RE = /^\/?(?:Local\/Default\/)?Groups\/([^/]+)$/i;

interface Account {
  /** password, remove, create, block, unblock, join, leave, read, or change */
  does: string;
  name: string;
  group: string;
}

function slashed(inv: Inv, word: string): boolean {
  for (const a of inv.args) {
    if (lowerAscii(a.text) === word) return true;
  }
  return false;
}

function positional(inv: Inv): string[] {
  const out: string[] = [];
  let skip = false;
  for (const p of inv.args) {
    if (skip) skip = false;
    else if (p.text === '/password') skip = true;
    else if (!p.text.startsWith('/') && !p.text.startsWith('--')) out.push(p.text);
  }
  return out;
}

function windowsAccount(inv: Inv): Account {
  const words = positional(inv).filter((x) => x !== inv.sub);
  const adds = slashed(inv, '/add');
  const removes = slashed(inv, '/delete') || slashed(inv, '/del');
  if (inv.sub === 'user') {
    const name = words.length > 0 ? (words[0] as string) : '';
    const act = removes ? 'remove' : adds ? 'create' : slashed(inv, '/active:no') ? 'block' : slashed(inv, '/active:yes') ? 'unblock' : words.length > 1 || slashed(inv, '/password') || slashed(inv, '/random') ? 'password' : name === '' || inv.args.length <= 2 ? 'read' : 'change';
    return { does: act, name: name, group: '' };
  }
  const member = words.length > 1 ? (words[1] as string) : '';
  const act = member === '' && !adds && !removes ? 'read' : adds ? (member === '' && !slashed(inv, '/member') ? 'change' : 'join') : removes ? (member === '' ? 'change' : 'leave') : 'read';
  return { does: act, name: member, group: words.length > 0 ? (words[0] as string) : '' };
}

function macAccount(inv: Inv): Account {
  const words = inv.args.map((a) => a.text);
  const out: Account = { does: 'change', name: '', group: '' };
  for (let i = 0; i < words.length; i += 1) {
    const t = lowerAscii(words[i] as string).replace(/^-+/, '');
    const user = DSCL_USER_RE.exec(words[i] as string);
    const group = DSCL_GROUP_RE.exec(words[i] as string);
    if (user !== null) out.name = user[1] as string;
    else if (group !== null) out.group = group[1] as string;
    else if (t === 'passwd' || t === 'authonly') out.does = t === 'passwd' ? 'password' : 'read';
    else if (t === 'delete') out.does = 'remove';
    else if (t === 'create') out.does = 'create';
    else if (t === 'append' || t === 'merge') out.does = 'join';
    else if (t === 'read' || t === 'list' || t === 'search' || t === 'readall' || t === 'readpl') out.does = 'read';
  }
  if (out.group !== '' && lowerAscii(words.join(' ')).indexOf('groupmembership') >= 0) {
    out.does = out.does === 'remove' ? 'leave' : out.does === 'read' ? 'read' : 'join';
    out.name = words[words.length - 1] as string;
  } else if (out.does === 'join' || (out.does === 'remove' && out.name === '')) out.does = 'change';
  return out;
}

function unixAccount(inv: Inv): Account {
  const last = inv.pos.length > 0 ? (inv.pos[inv.pos.length - 1] as Arg).text : '';
  const out: Account = { does: 'password', name: last, group: '' };
  if (inv.tool === 'userdel') {
    out.does = 'remove';
    return out;
  }
  if (optHas(inv.opts, ['-S', '--status', '-a', '--help'])) out.does = 'read';
  else if (optHas(inv.opts, ['-l', '--lock'])) out.does = 'block';
  else if (optHas(inv.opts, ['-u', '--unlock'])) out.does = 'unblock';
  else if (optHas(inv.opts, ['-e', '--expire', '-n', '-x', '-w', '-i'])) out.does = 'change';
  return out;
}

/** True when the call made this account itself, so changing or removing it takes nothing from anybody. */
function madeHere(w: Walk, name: string): boolean {
  for (const e of w.effects) {
    if (e.op === 'account.create' && e.target !== '' && e.target === name) return true;
    if (e.op.startsWith('useradd') && name !== '' && e.target === name) return true;
  }
  return false;
}

export const hAccount: Handler = (w, inv) => {
  const tool = inv.tool;
  const a = tool === 'net' ? windowsAccount(inv) : tool === 'dscl' ? macAccount(inv) : unixAccount(inv);
  if (a.does === 'read') {
    emit(w, fx('read', 'account.read', tool, a.name, '', 0, '', 'shows user accounts or groups'));
    return null;
  }
  const spare = TEST_NAME_RE.test(a.name) || TEST_NAME_RE.test(lowerAscii(a.name)) || classifyEnv([a.name]) === 'test' || madeHere(w, a.name);
  const who = a.name === '' ? 'a user' : showTarget(a.name);
  const admin = ADMIN_GROUP_RE.test(lowerAscii(a.group));
  let level: Level = 1;
  let rule = 'G.user_change';
  let say = 'changes user accounts or groups';
  let kind: 'change' | 'destroy' = 'change';
  if (a.does === 'create') say = 'creates the user account ' + who;
  else if (a.does === 'unblock') say = 'lets the account ' + who + ' sign in again';
  else if (a.does === 'join') {
    say = 'adds ' + who + ' to the group ' + showTarget(a.group === '' ? joinShow(inv.pos) : a.group);
    if (admin) {
      level = 2;
      rule = 'H10.admin_user';
      say = 'gives ' + who + ' administrator rights';
    }
  } else if (a.does !== 'change') {
    level = 2;
    if (a.does === 'password') {
      rule = 'H10.password_change';
      say = 'changes the password of ' + (a.name === '' ? 'the current user' : who);
    } else if (a.does === 'block') {
      rule = 'H10.lockout';
      say = 'blocks ' + who + ' from signing in';
    } else if (a.does === 'remove') {
      kind = 'destroy';
      rule = 'H10.user_delete';
      say = 'deletes the user account ' + who;
    } else {
      rule = admin ? 'H10.lockout' : 'G.user_change';
      level = admin ? 2 : 1;
      say = 'takes ' + who + ' out of the group ' + showTarget(a.group);
    }
    if (spare) {
      level = 1;
      rule = 'G.user_change';
    }
  }
  emit(w, fx(kind, 'account.' + a.does, tool, a.name, '', level, rule, say));
  return null;
};
