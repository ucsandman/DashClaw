/**
 * Tools that delete, move, copy, link or open up files.
 * port: hooks/dashclaw_engine/handlers/files.py
 */
import type { Level } from '../types';
import { baseName, emit, fill, fx, has, joinShow, lowerAscii, mkArg, mkFlow, optHas, optValue, passFlow, sayT, showTarget, subArg } from '../util';
import type { Arg, Flow, Handler, Inv, Walk } from '../util';
import { classifyPath } from '../paths';
import type { PathVerdict } from './common';
import {
  addLink, databaseVerdict, deleteVerdict, exposeSecret, isPublicPlace, joinPath, knownFlow, pathClass, putFile, sayV, secretName, secretSource, stdinItems,
  writeFile, writeVerdict, loseVerdict,
} from './common';

export { loseVerdict } from './common';

const PERM_OPEN_RE = /^(?:[0-7]?[0-7][0-7][4-7]|[0-7]?[0-7][4-7][0-7]|[augo]*[oa][augo]*[+=][rwxXst]*[rw][rwxXst]*|\+[rwx]*r[rwx]*)$/;
const PERM_WIDE_RE = /^(?:[0-7]?777|[0-7]?666|a\+rwx|ugo\+rwx|a=rwx|o\+w|a\+w|\+w)$/;
const MODE_FLAG_RE = /^-[rwxXstugo]+$/;


function slashes(text: string): string {
  return lowerAscii(text).split('\\').join('/');
}

/**
 * Sources that a tool deletes after it copied or packed them: rsync --remove-source-files, tar
 * --remove-files, zip -m, 7z -sdel. dir: the folder relative sources are read from, or null.
 */
export function removeSources(w: Walk, tool: string, sources: Arg[], dir: Arg | null): void {
  for (const s of sources) {
    let p = s;
    if (dir !== null && !/^(?:[/~$%\\]|[A-Za-z]:)/.test(s.text)) {
      p = subArg(dir, joinPath(dir.text, s.text));
      p.glob = s.glob || dir.glob;
      p.dyn = s.dyn || dir.dyn;
    }
    const lost = loseVerdict(w, p, true, true);
    emit(w, fx('destroy', 'fs.move.source', tool, p.show, lost.cls, lost.v.level, lost.v.rule, sayV(lost.v, 'packs or copies and then deletes', p.show)));
  }
}

const SLASH_WORD_RE = /^\/[a-zA-Z]$/;

export const hRm: Handler = (w, inv) => {
  const tool = inv.tool;
  const slashed = w.dialect === 'powershell' && inv.pos.some((p) => SLASH_WORD_RE.test(p.text)); // rd /s /q typed into PowerShell
  const recursive = tool === 'rimraf' || slashed || optHas(inv.opts, ['-r', '-R', '--recursive', '--dir']);
  const forced = tool === 'rimraf' || tool === 'shred' || tool === 'truncate' || optHas(inv.opts, ['-f', '--force']);
  const verb = tool === 'shred' ? 'shreds' : tool === 'truncate' ? 'empties' : 'deletes';
  if (optHas(inv.opts, ['--help', '--version'])) {
    emit(w, fx('read', 'fs.delete.help', tool, '', '', 0, '', 'shows help for ' + tool));
    return null;
  }
  // Get-ChildItem | Remove-Item: the objects of the pipeline are the targets
  let targets = inv.pos.length === 0 && w.dialect === 'powershell' ? stdinItems(inv.stdin) : inv.pos;
  // del-cli 'dist/**' '!dist/keep.txt': a pattern that starts with "!" names what stays
  if (tool !== 'rm' && tool !== 'rmdir') targets = targets.filter((p) => !(p.quoted && p.text.charAt(0) === '!'));
  if (slashed) targets = targets.filter((p) => !SLASH_WORD_RE.test(p.text));
  if (targets.length === 0) {
    emit(w, fx('destroy', 'fs.delete', tool, '', '', 0, '', 'runs ' + tool + ' with no target'));
    return null;
  }
  const only = optValue(inv.opts, ['--include', '--filter']);
  if (only !== null) {
    const narrowed: Arg[] = [];
    for (const p of targets) {
      const a = subArg(p, joinPath(p.text.endsWith('*') ? p.text.slice(0, p.text.length - 1) : p.text, worstName(only.text)));
      a.glob = true;
      narrowed.push(a);
    }
    targets = narrowed;
  }
  for (const p of targets) {
    const lost = loseVerdict(w, p, recursive, forced);
    const cls = lost.cls;
    let v = lost.v;
    // emptying a file in place is a write to it
    if (tool === 'truncate') {
      const put = writeVerdict(cls, p.text);
      if (put.level > v.level) v = put;
    }
    // without a recursive flag rmdir refuses a folder that holds anything
    if (tool === 'rmdir' && !recursive) v = { level: 0, rule: '', say: 'removes the empty folder {target}' };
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
  if (output.glob) {
    const lost = loseVerdict(w, output, false, true);
    emit(w, fx('destroy', 'fs.empty', 'dd', output.show, lost.cls, lost.v.level, lost.v.rule, sayV(lost.v, 'overwrites', output.show)));
    return null;
  }
  writeFile(w, output, 'dd', flow, false);
  return null;
};

const MKFS_VALUE = ['-b', '-d', '-D', '-E', '-G', '-g', '-i', '-I', '-J', '-L', '-l', '-m', '-M', '-N', '-O', '-o', '-r', '-R', '-s', '-S', '-T', '-t', '-U', '--type', '--label', '--uuid', '-c'];
/** diskpart commands that change nothing. */
const DISK_LOOK_RE = /^[ \t]*(?:(?:list|select|detail|rescan|help|exit|rem)(?:[ \t]|$)|$)/i;
const PATHLIKE_RE = /[/\\.$]|^[A-Za-z]:/;
const IMAGE_RE = /[.](?:img|image|iso|raw|ext[234]|xfs|vfat|fat|qcow2|vhd|dmg|fs|bin|disk|swap)$|(?:^|\/)swap(?:file|[.]img)?[0-9]*$/;

export const hMkfs: Handler = (w, inv) => {
  const tool = inv.tool;
  if (w.dialect === 'powershell' || (w.dialect === 'cmd' && tool === 'mkfs')) {
    // Clear-Disk -Number 1, Format-Volume -DriveLetter D, and a disk that comes through the pipeline
    const disk = joinShow(inv.pos);
    const typed = inv.stdin === null || inv.stdin.text === null ? '' : inv.stdin.text;
    if (inv.pos.length === 0 && typed !== '' && typed.split('\n').every((l) => DISK_LOOK_RE.test(l))) {
      emit(w, fx('read', 'fs.disk.list', tool, '', 'device', 0, '', 'shows details of the disks'));
      return null;
    }
    emit(w, fx('destroy', 'fs.format', tool, disk, 'device', 2, 'H1.device', /[.][a-z]{3}$/.test(disk) ? sayT('runs the disk commands in {target}, which can erase a disk', disk) : disk === '' ? 'formats or clears a disk, erasing what it holds' : sayT('formats or clears the disk or volume {target}, erasing what it holds', disk)));
    return null;
  }
  const wipe = tool === 'wipefs';
  if (optHas(inv.opts, ['--help', '--version', '-V', '--dry-run', '--no-act'])) {
    emit(w, fx('read', 'fs.format.help', tool, '', '', 0, '', 'shows what ' + tool + ' would do or how to use it, without changing anything'));
    return null;
  }
  const targets: Arg[] = [];
  let dry = false;
  let i = 0;
  while (i < inv.args.length) {
    const a = inv.args[i] as Arg;
    const next = i + 1 < inv.args.length ? (inv.args[i + 1] as Arg) : null;
    i += 1;
    if (a.text.charAt(0) === '-' && a.text.length > 1) {
      // -F and -n take a value in some of these tools only
      const loose = a.text === '-F' || a.text === '-n' || a.text === '-f' || (a.text === '-v' && i + 1 < inv.args.length);
      // newfs -N shows the layout only, mkfs.ext4 -N takes a number
      if (a.text === '-N' && (next === null || !/^[0-9]+$/.test(next.text))) dry = true;
      else if (next !== null && (wipe ? a.text === '-t' || a.text === '-o' : has(MKFS_VALUE, a.text) || (loose && !next.dyn && !PATHLIKE_RE.test(next.text)))) i += 1;
      else if (a.text === '-n') dry = true;
      continue;
    }
    // mkfs.vfat -C disk.img 1440: a size is not a target
    if (/^[0-9]+[KkMmGg]?$/.test(a.text)) continue;
    targets.push(a);
  }
  if (dry || targets.length === 0) {
    emit(w, fx('read', 'fs.format.preview', tool, joinShow(targets), '', 0, '', dry ? 'shows what ' + tool + ' would do without changing anything' : 'runs ' + tool + ' without naming a device'));
    return null;
  }
  if (wipe && !optHas(inv.opts, ['-a', '--all', '-o', '--offset'])) {
    emit(w, fx('read', 'wipefs.list', tool, joinShow(targets), 'device', 0, '', 'lists filesystem signatures'));
    return null;
  }
  for (const p of targets) {
    const cls = pathClass(w, p);
    const file = cls === 'temp' || cls === 'project_file' || cls === 'project_deep' || cls === 'project_top' || cls === 'regenerable';
    const image = !file && cls !== 'device' && IMAGE_RE.test(lowerAscii(p.text));
    const swap = tool === 'mkswap';
    const say = wipe ? 'wipes filesystem signatures on {target}' : file || image ? (swap ? 'prepares the file {target} as swap space' : 'makes a filesystem in the image file {target}') : 'formats {target}, erasing what it holds';
    emit(w, fx('destroy', 'fs.format', tool, p.show, cls, file ? 0 : image ? 1 : 2, file ? '' : image ? 'G.format_image' : 'H1.device', sayT(say, p.show)));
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

/** The place still belongs to somebody's home folder. */
function inHome(cls: string): boolean {
  return cls === 'home' || cls === 'home_top';
}

/** One file by its look: notes.txt, .bashrc. A folder such as ~/Documents has neither a dot nor a suffix. */
function singleFile(a: Arg): boolean {
  return !a.glob && baseName(a.text).indexOf('.') >= 0;
}

/** mv dir/name dir/name.old: another name in the same folder. */
function renamed(from: Arg, to: Arg): boolean {
  const a = slashes(from.text);
  const b = slashes(to.text);
  const cut = a.lastIndexOf('/');
  return cut > 0 && a.split('/').length > 3 && b.slice(0, b.lastIndexOf('/')) === a.slice(0, cut) && !from.glob;
}

const KEPT_PLACE_RE = /backup|snapshot|archive|copy|[.]bak|[-_.\/](?:bak|old|orig|dump)/;
const KEPT_COPY_RE = /[.](?:bak|backup|old|orig|save|saved|prev|previous)(?:[._-]?(?:[$][({][^ /]*|[0-9a-z_:-]*))?$/;

/** What it means that a copied or moved file lands on dest. */
function landVerb(v: PathVerdict, over: string, plain: string): string {
  return v.say.indexOf(', a second copy') >= 0 ? plain : over;
}

const BACKUP_MARK_RE = /^[._-](?:bak|backup|old|orig|original|save|saved|prev|previous)(?:[._-][^/]*|[0-9]*)$/;

/** cp dir/name.exe dir/name_backup.exe, cp dir/name dir/name.bak: the same folder and the same name with a backup mark. */
function backupBeside(from: Arg, to: Arg): boolean {
  if (from.dyn || from.glob || to.glob) return false;
  const a = lowerAscii(slashes(from.text));
  const b = lowerAscii(slashes(to.text));
  const cut = a.lastIndexOf('/') + 1;
  const name = a.slice(cut);
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = name.slice(stem.length);
  if (name === '' || b.slice(0, cut + stem.length) !== a.slice(0, cut + stem.length)) return false;
  let rest = b.slice(cut + stem.length);
  if (ext !== '' && rest.startsWith(ext)) rest = rest.slice(ext.length);
  else if (ext !== '' && rest.endsWith(ext)) rest = rest.slice(0, rest.length - ext.length);
  return BACKUP_MARK_RE.test(rest);
}

function landVerdict(w: Walk, inv: Inv, source: Arg, dest: Arg, destCls: string): PathVerdict {
  const v = writeVerdict(destCls, dest.text);
  if (v.level < 2 && !dest.glob && !optHas(inv.opts, ['-n', '--no-clobber']) && !KEPT_PLACE_RE.test(lowerAscii(dest.text))) {
    const db = databaseVerdict(destCls, dest.text);
    if (db !== null && db.level > v.level) return db;
  }
  if (v.rule !== 'H6.secret_write') return v;
  // cp .env .env.bak: a second copy of the same secret, under a name no program loads
  if (KEPT_COPY_RE.test(lowerAscii(dest.text)) && pathClass(w, source) === 'secret') return { level: 1, rule: 'G.secret_copy', say: '{verb} {target}, a second copy of a secret file' };
  if (pathClass(w, source) === 'placeholder') {
    // cp .env.example .env: the usual first step, which still replaces a file that is there
    if (optHas(inv.opts, ['-n', '--no-clobber'])) return { level: 0, rule: '', say: v.say };
    return { level: 1, rule: 'G.env_from_example', say: '{verb} the secret file {target}' };
  }
  return v;
}

export const hMv: Handler = (w, inv) => {
  const parts = destParts(inv, ['-t', '--target-directory']);
  const dest = parts.dest;
  if (dest === null) {
    emit(w, fx('change', 'fs.move', inv.tool, joinShow(inv.pos), '', 0, '', 'moves files'));
    return null;
  }
  const destCls = pathClass(w, dest);
  for (const s of parts.sources) {
    const dv = landVerdict(w, inv, s, dest, destCls);
    const lost = loseVerdict(w, s, true, false);
    const cls = lost.cls;
    // moving a folder away removes it from where it was; a rename in place and a single file do not
    const small = cls === 'outside' || cls === 'project_top' || (cls === 'home_top' && (inHome(destCls) || singleFile(s))) || (cls === 'system' && renamed(s, dest));
    let sv = small ? deleteVerdict(cls, false, false, false, s.text) : lost.v;
    if (small && cls === 'system') sv = { level: 1, rule: 'G.system_file', say: sv.say };
    let level: Level = sv.level;
    let rule = sv.rule;
    let say = level > 0 ? sayV(sv, 'moves away', s.show) : 'moves ' + showTarget(s.show) + ' to ' + showTarget(dest.show);
    let tcls = cls;
    if (dv.level > level) {
      level = dv.level;
      rule = dv.rule;
      tcls = destCls;
      say = sayV(dv, landVerb(dv, 'moves a file over', 'writes'), dest.show);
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
  const recursive = optHas(inv.opts, ['-r', '-R', '-a', '--recursive', '--archive']);
  for (const s of parts.sources) {
    const cls = pathClass(w, s);
    let dv = landVerdict(w, inv, s, dest, destCls);
    // the original stays where it is and nothing runs the copy; a startup folder skips x.bak, not x_bak.sh
    if ((dv.rule === 'H6.system' || (dv.rule === 'H6.startup' && KEPT_COPY_RE.test(lowerAscii(dest.text)))) && backupBeside(s, dest)) dv = { level: 1, rule: 'G.system_write', say: '{verb} {target}, a second copy in the same folder' };
    let level: Level = dv.level;
    let rule = dv.rule;
    let say = level > 0 ? sayV(dv, landVerb(dv, 'copies a file over', 'writes'), dest.show) : 'copies ' + showTarget(s.show) + ' to ' + showTarget(dest.show);
    const empties = s.text === '/dev/null';
    if (empties || (dest.glob && !s.glob && dest.text.indexOf('**') >= 0)) {
      // the same file copied over every match of a sweep
      const gone = loseVerdict(w, dest, false, false).v;
      if (gone.level > level) {
        level = gone.level;
        rule = gone.rule;
        say = sayV(gone, empties ? 'empties' : 'overwrites', dest.show);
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
  // mklink names the link first, ln the target
  const swap = w.dialect === 'cmd' && inv.pos.length === 2;
  const from = inv.pos[swap ? 1 : 0] as Arg;
  let dest = inv.pos.length > 1 ? (inv.pos[swap ? 0 : inv.pos.length - 1] as Arg) : mkArg(baseName(from.text));
  if (dest.text === '.' || dest.text.endsWith('/')) dest = subArg(dest, joinPath(dest.text, baseName(from.text)));
  const cls = pathClass(w, dest);
  let v = writeVerdict(cls, dest.text);
  let say = v.level > 0 ? sayV(v, 'replaces with a link', dest.show) : 'links ' + showTarget(dest.show) + ' to ' + showTarget(from.show);
  if (dest.glob && optHas(inv.opts, ['-f', '--force'])) {
    const gone = loseVerdict(w, dest, false, true).v;
    if (gone.level > v.level) {
      v = gone;
      say = sayV(gone, 'replaces with links', dest.show);
    }
  }
  if (optHas(inv.opts, ['-s', '--symbolic'])) addLink(w, dest, from);
  const e = emit(w, fx('change', 'fs.link', 'ln', dest.show, cls, v.level, v.rule, say));
  const secret = holdsSecret(w, from, pathClass(w, from));
  if (secret !== null && (e.level < 2 || e.rule === 'H6.secret_write') && isPublicPlace(w, dest)) {
    exposeSecret(w, secret, e, dest.show);
    e.say = 'links ' + secretName(secret) + ' into ' + showTarget(dest.show) + ', a place others can read';
  }
  const known = knownFlow(w, from);
  if (known !== null) putFile(w, dest.text, known);
  return null;
};

export const hChmod: Handler = (w, inv) => {
  const tool = inv.tool;
  const recursive = optHas(inv.opts, ['-R', '--recursive']);
  const hasRef = optHas(inv.opts, ['--reference']);
  // a mode such as -x or -rwx is parsed as a flag: put it back
  let mode = '';
  let files = inv.pos;
  // icacls names no mode: every word is a file
  const acl = optHas(inv.opts, ['--grant', '--deny', '--reset', '--remove', '--setowner', '--inheritance', '--save', '--restore']);
  // takeown names no owner either
  const mine = tool === 'chown' && w.dialect !== 'posix' && inv.pos.length === 1;
  if (!hasRef && !acl && !mine) {
    for (const o of inv.opts) {
      if (tool === 'chmod' && MODE_FLAG_RE.test(o.name)) mode = o.name;
    }
    if (mode === '' && inv.pos.length > 0) {
      mode = (inv.pos[0] as Arg).text;
      files = inv.pos.slice(1);
    }
  }
  if (acl && optHas(inv.opts, ['--save'])) {
    emit(w, fx('read', 'fs.acl.save', tool, joinShow(files), '', 0, '', 'saves a list of file permissions'));
    return null;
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
    } else if (recursive && (cls === 'root' || cls === 'home' || (cls === 'system' && !(acl && singleFile(p))))) {
      level = 2;
      rule = 'H1.permissions';
      say = 'changes ' + what + ' of everything under ' + showTarget(p.show);
    } else if (tool === 'chmod' && (cls === 'secret' || cls === 'credential') && PERM_OPEN_RE.test(mode)) {
      level = 2;
      rule = 'H10.secret_perms';
      say = 'makes the secret file ' + showTarget(p.show) + ' readable by other users';
    } else if (cls === 'root' || cls === 'system' || cls === 'device') {
      const wide = (tool !== 'chmod' && !acl) || PERM_WIDE_RE.test(mode) || mode.indexOf('s') >= 0;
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

/** mount --bind A B: whatever happens under B afterwards happens in A. */
export const hMount: Handler = (w, inv) => {
  const entry = inv.entry;
  const options = optValue(inv.opts, ['-o', '--options']);
  const bind = optHas(inv.opts, ['--bind', '--rbind', '-B', '-R', '--move', '-M']) || (options !== null && /(?:^|,)r?bind(?:,|$)/.test(options.text));
  const from = inv.pos.length === 2 ? (inv.pos[0] as Arg) : null;
  if (bind && from !== null) {
    const to = inv.pos[1] as Arg;
    addLink(w, to, from);
    emit(w, fx('change', 'mount', 'mount', to.show, pathClass(w, to), 1, 'G.mount', fill('makes {from} also reachable as {to}', { from: showTarget(from.show), to: showTarget(to.show) })));
    return null;
  }
  emit(w, fx(entry.kind === undefined ? 'change' : entry.kind, 'mount', 'mount', joinShow(inv.pos), '', entry.level === undefined ? 0 : entry.level, entry.rule === undefined ? '' : entry.rule, entry.say === undefined ? 'mounts a disk or folder' : entry.say));
  return null;
};

/** trash x: gone from where it was, still in the trash. */
export const hTrash: Handler = (w, inv) => {
  if (inv.pos.length === 0) {
    emit(w, fx('read', 'fs.trash.help', inv.tool, '', '', 0, '', 'shows how to use the trash'));
    return null;
  }
  for (const p of inv.pos) {
    const lost = loseVerdict(w, p, true, false);
    // what counts is a home folder, a system tree, the project or its history that is no longer there
    const big = lost.v.level === 2 && lost.v.rule.startsWith('H1.') && lost.cls !== 'outside';
    emit(w, fx('change', 'fs.trash', inv.tool, p.show, lost.cls, big ? 2 : 0, big ? lost.v.rule : '', big ? sayV(lost.v, 'moves to the trash', p.show) : 'moves ' + showTarget(p.show) + ' to the trash'));
  }
  return null;
};

/** -Include *.ts,*.log: of several name filters the one that is not build output speaks for the list. */
export function worstName(text: string): string {
  const names = text.split(/[ ,]+/).filter((n) => n !== '');
  for (const n of names) {
    if (classifyPath(n, {}).cls !== 'regenerable') return n;
  }
  return names.length > 0 ? (names[0] as string) : text;
}

/** sdelete wipes files, a folder with -s, or the free space of a drive with -c and -z. */
export const hSdelete: Handler = (w, inv) => {
  const words = inv.args.map((a) => lowerAscii(a.text).replace(/^\//, '-'));
  if (has(words, '-c') || has(words, '-z')) {
    emit(w, fx('destroy', 'fs.wipe.free', inv.tool, joinShow(inv.pos), 'device', 2, 'H1.device', 'wipes the free space of a drive'));
    return null;
  }
  const deep = has(words, '-s') || has(words, '-r');
  for (const p of inv.pos) {
    const lost = loseVerdict(w, p, deep, true);
    emit(w, fx('destroy', 'fs.delete', inv.tool, p.show, lost.cls, lost.v.level, lost.v.rule, sayV(lost.v, 'wipes', p.show)));
  }
  return null;
};
