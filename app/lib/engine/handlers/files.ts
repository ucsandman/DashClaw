/**
 * Tools that delete, move, copy, link or open up files.
 * port: hooks/dashclaw_engine/handlers/files.py
 */
import type { Level } from '../types';
import { baseName, emit, fx, joinShow, mkArg, mkFlow, optHas, optValue, passFlow, sayT, showTarget, subArg } from '../util';
import type { Arg, Flow, Handler, Inv, Walk } from '../util';
import {
  databaseVerdict, deleteVerdict, exposeSecret, isPublicPlace, joinPath, knownFlow, pathClass, putFile, sayV, secretSource, stdinItems,
  writeFile, writeVerdict,
} from './common';

const PERM_OPEN_RE = /^(?:[0-7]?[0-7][0-7][4-7]|[0-7]?[0-7][4-7][0-7]|[augo]*[oa][augo]*[+=][rwxXst]*[rw][rwxXst]*|\+[rwx]*r[rwx]*)$/;
const PERM_WIDE_RE = /^(?:[0-7]?777|[0-7]?666|a\+rwx|ugo\+rwx|a=rwx|o\+w|a\+w|\+w)$/;
const MODE_FLAG_RE = /^-[rwxXstugo]+$/;

export const hRm: Handler = (w, inv) => {
  const tool = inv.tool;
  const recursive = tool === 'rimraf' || optHas(inv.opts, ['-r', '-R', '--recursive', '--dir']);
  const forced = tool === 'rimraf' || tool === 'shred' || tool === 'truncate' || optHas(inv.opts, ['-f', '--force']);
  const verb = tool === 'shred' ? 'shreds' : tool === 'truncate' ? 'empties' : 'deletes';
  if (optHas(inv.opts, ['--help', '--version'])) {
    emit(w, fx('read', 'fs.delete.help', tool, '', '', 0, '', 'shows help for ' + tool));
    return null;
  }
  // Get-ChildItem | Remove-Item: the objects of the pipeline are the targets
  let targets = inv.pos.length === 0 && w.dialect === 'powershell' ? stdinItems(inv.stdin) : inv.pos;
  if (targets.length === 0) {
    emit(w, fx('destroy', 'fs.delete', tool, '', '', 0, '', 'runs ' + tool + ' with no target'));
    return null;
  }
  const only = optValue(inv.opts, ['--include', '--filter']);
  if (only !== null) {
    const narrowed: Arg[] = [];
    for (const p of targets) {
      const a = subArg(p, joinPath(p.text.endsWith('*') ? p.text.slice(0, p.text.length - 1) : p.text, only.text));
      a.glob = true;
      narrowed.push(a);
    }
    targets = narrowed;
  }
  for (const p of targets) {
    const cls = pathClass(w, p);
    let v = deleteVerdict(cls, recursive, forced, p.glob, p.text);
    const db = databaseVerdict(cls, p.text);
    if (db !== null && db.level > v.level) v = db;
    if (tool === 'rmdir' && v.level < 2) v = { level: 0, rule: '', say: 'removes the empty folder {target}' };
    emit(w, fx('destroy', 'fs.delete', tool, p.show, cls, v.level, v.rule, sayV(v, verb, p.show)));
  }
  return null;
};

export const hDd: Handler = (w, inv) => {
  let input: Arg | null = null;
  let output: Arg | null = null;
  for (const a of inv.args) {
    if (a.text.startsWith('if=')) input = subArg(a, a.text.slice(3));
    else if (a.text.startsWith('of=')) output = subArg(a, a.text.slice(3));
  }
  let flow: Flow | null = inv.stdin;
  if (input !== null) flow = secretSource(w, input, 'dd');
  if (output === null) {
    if (flow === null || flow.fx === null) emit(w, fx('read', 'dd.read', 'dd', input === null ? '' : input.show, '', 0, '', input === null ? 'copies data with dd' : sayT('reads {target} with dd', input.show)));
    return passFlow(flow);
  }
  const cls = pathClass(w, output);
  if (cls === 'device') {
    emit(w, fx('destroy', 'fs.device_write', 'dd', output.show, cls, 2, 'H1.device', sayT('overwrites the device {target}', output.show)));
    return null;
  }
  writeFile(w, output, 'dd', flow, false);
  return null;
};

export const hMkfs: Handler = (w, inv) => {
  const tool = inv.tool;
  if (tool === 'wipefs' && !optHas(inv.opts, ['-a', '--all', '-o', '--offset'])) {
    emit(w, fx('read', 'wipefs.list', tool, joinShow(inv.pos), 'device', 0, '', 'lists filesystem signatures'));
    return null;
  }
  if (inv.pos.length === 0) {
    emit(w, fx('destroy', 'fs.format', tool, '', 'device', 2, 'H1.device', tool === 'wipefs' ? 'wipes filesystem signatures' : 'formats a filesystem'));
    return null;
  }
  for (const p of inv.pos) {
    const cls = pathClass(w, p);
    const image = cls === 'temp' || cls === 'project_file' || cls === 'project_deep' || cls === 'regenerable';
    const say = tool === 'wipefs' ? 'wipes filesystem signatures on {target}' : 'formats {target}, erasing what it holds';
    emit(w, fx('destroy', 'fs.format', tool, p.show, cls, image ? 1 : 2, image ? 'G.format_image' : 'H1.device', sayT(say, p.show)));
  }
  return null;
};

interface DestParts {
  dest: Arg | null;
  sources: Arg[];
}

export function destParts(inv: Inv, flagDest: string[]): DestParts {
  const viaFlag = flagDest.length === 0 ? null : optValue(inv.opts, flagDest);
  if (viaFlag !== null) return { dest: viaFlag, sources: inv.pos };
  if (inv.pos.length < 2) return { dest: null, sources: inv.pos };
  return { dest: inv.pos[inv.pos.length - 1] as Arg, sources: inv.pos.slice(0, inv.pos.length - 1) };
}

export function holdsSecret(w: Walk, a: Arg, cls: string): Flow | null {
  const known = knownFlow(w, a);
  if (known !== null && known.secret !== '') return known;
  if (cls !== 'secret' && cls !== 'credential') return null;
  const f = mkFlow();
  f.secret = a.show;
  f.secretKind = 'file';
  return f;
}

export const hMv: Handler = (w, inv) => {
  const parts = destParts(inv, ['-t', '--target-directory']);
  const dest = parts.dest;
  if (dest === null) {
    emit(w, fx('change', 'fs.move', inv.tool, joinShow(inv.pos), '', 0, '', 'moves files'));
    return null;
  }
  const destCls = pathClass(w, dest);
  const dv = writeVerdict(destCls);
  for (const s of parts.sources) {
    const cls = pathClass(w, s);
    // moving a folder away removes it from where it was
    const sv = deleteVerdict(cls, cls !== 'outside' && cls !== 'project_top' && cls !== 'home_top', false, s.glob, s.text);
    let level: Level = sv.level;
    let rule = sv.rule;
    let say = level > 0 ? sayV(sv, 'moves away', s.show) : 'moves ' + showTarget(s.show) + ' to ' + showTarget(dest.show);
    let tcls = cls;
    if (dv.level > level) {
      level = dv.level;
      rule = dv.rule;
      tcls = destCls;
      say = sayV(dv, 'moves a file over', dest.show);
    }
    if (dest.text === '/dev/null') {
      const gone = deleteVerdict(cls, true, true, s.glob, s.text);
      if (gone.level >= level) {
        level = gone.level;
        rule = gone.rule;
        say = sayV(gone, 'destroys', s.show);
      }
    }
    const e = emit(w, fx('change', 'fs.move', inv.tool, s.show, tcls, level, rule, say));
    const secret = holdsSecret(w, s, cls);
    if (secret !== null) {
      if (e.level < 2 && isPublicPlace(w, dest)) exposeSecret(w, secret, e, dest.show);
      putFile(w, dest.text, secret);
    } else {
      const known = knownFlow(w, s);
      if (known !== null) putFile(w, dest.text, known);
    }
  }
  return null;
};

export const hCp: Handler = (w, inv) => {
  const parts = destParts(inv, ['-t', '--target-directory']);
  const dest = parts.dest;
  if (dest === null) {
    emit(w, fx('change', 'fs.copy', inv.tool, joinShow(inv.pos), '', 0, '', 'copies files'));
    return null;
  }
  const destCls = pathClass(w, dest);
  const dv = writeVerdict(destCls);
  const recursive = optHas(inv.opts, ['-r', '-R', '-a', '--recursive', '--archive']);
  for (const s of parts.sources) {
    const cls = pathClass(w, s);
    let level: Level = dv.level;
    let rule = dv.rule;
    let say = level > 0 ? sayV(dv, 'copies a file over', dest.show) : 'copies ' + showTarget(s.show) + ' to ' + showTarget(dest.show);
    if (s.text === '/dev/null') {
      const gone = databaseVerdict(destCls, dest.text);
      if (gone !== null && gone.level > level) {
        level = gone.level;
        rule = gone.rule;
        say = sayV(gone, 'empties', dest.show);
      }
    }
    if (destCls === 'root' && recursive) {
      level = 2;
      rule = 'H1.root';
      say = 'copies files over the filesystem root';
    }
    const e = emit(w, fx('change', 'fs.copy', inv.tool, dest.show, destCls, level, rule, say));
    const secret = holdsSecret(w, s, cls);
    if (secret !== null) {
      const f = mkFlow();
      f.secret = secret.secret;
      f.secretKind = 'file';
      if (e.level < 2 && isPublicPlace(w, dest)) exposeSecret(w, f, e, dest.show);
      putFile(w, dest.text, f);
    } else {
      const known = knownFlow(w, s);
      if (known !== null) putFile(w, dest.text, known);
    }
  }
  return null;
};

export const hLn: Handler = (w, inv) => {
  if (inv.pos.length === 0) {
    emit(w, fx('change', 'fs.link', 'ln', '', '', 0, '', 'creates a link'));
    return null;
  }
  const from = inv.pos[0] as Arg;
  const dest = inv.pos.length > 1 ? (inv.pos[inv.pos.length - 1] as Arg) : mkArg(baseName(from.text));
  const cls = pathClass(w, dest);
  const v = writeVerdict(cls);
  const say = v.level > 0 ? sayV(v, 'replaces with a link', dest.show) : 'links ' + showTarget(dest.show) + ' to ' + showTarget(from.show);
  emit(w, fx('change', 'fs.link', 'ln', dest.show, cls, v.level, v.rule, say));
  return null;
};

export const hChmod: Handler = (w, inv) => {
  const tool = inv.tool;
  const recursive = optHas(inv.opts, ['-R', '--recursive']);
  const hasRef = optHas(inv.opts, ['--reference']);
  // a mode such as -x or -rwx is parsed as a flag: put it back
  let mode = '';
  let files = inv.pos;
  if (!hasRef) {
    for (const o of inv.opts) {
      if (tool === 'chmod' && MODE_FLAG_RE.test(o.name)) mode = o.name;
    }
    if (mode === '' && inv.pos.length > 0) {
      mode = (inv.pos[0] as Arg).text;
      files = inv.pos.slice(1);
    }
  }
  if (files.length === 0) {
    emit(w, fx('change', 'fs.' + tool, tool, '', '', 0, '', tool === 'chmod' ? 'changes file permissions' : 'changes file ownership'));
    return null;
  }
  const what = tool === 'chmod' ? 'permissions' : 'ownership';
  for (const p of files) {
    const cls = pathClass(w, p);
    let level: Level = 0;
    let rule = '';
    let say = 'changes ' + what + ' of ' + showTarget(p.show);
    if (cls === 'guard') {
      level = 2;
      rule = 'H6.guard';
      say = 'changes ' + what + ' of the agent guard file ' + showTarget(p.show);
    } else if (recursive && (cls === 'root' || cls === 'system' || cls === 'home')) {
      level = 2;
      rule = 'H1.permissions';
      say = 'changes ' + what + ' of everything under ' + showTarget(p.show);
    } else if (tool === 'chmod' && (cls === 'secret' || cls === 'credential') && PERM_OPEN_RE.test(mode)) {
      level = 2;
      rule = 'H10.secret_perms';
      say = 'makes the secret file ' + showTarget(p.show) + ' readable by other users';
    } else if (cls === 'root' || cls === 'system' || cls === 'device') {
      const wide = tool !== 'chmod' || PERM_WIDE_RE.test(mode) || mode.indexOf('s') >= 0;
      level = wide ? 2 : 1;
      rule = wide ? 'H6.system' : 'G.system_perms';
      say = 'changes ' + what + ' of ' + showTarget(p.show) + ' in the system tree';
    } else if (recursive && (cls === 'cwd' || cls === 'cwd_parent' || cls === 'outside' || cls === 'dynamic' || cls === 'home_top')) {
      level = 1;
      rule = 'G.recursive_perms';
      say = 'changes ' + what + ' of everything under ' + showTarget(p.show);
    }
    emit(w, fx('change', 'fs.' + tool, tool, p.show, cls, level, rule, say));
  }
  return null;
};
