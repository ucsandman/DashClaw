/**
 * Guard engine, Windows readers: the programs both shells can start.
 *
 * del, rd, format, diskpart, reg, schtasks, net, sc, taskkill, shutdown,
 * icacls, robocopy, certutil, mshta and the rest, read from their words.
 * A program not listed here returns null and the caller asks the POSIX
 * reader (git, docker, aws, curl are spelled the same on Windows).
 */
import type { Effect, Harm } from '../types';
import { hasGlob } from '../targets';
import {
  baseName, childSession, decodeEncodedCommand, delEffect, downloadRun, eff, findUrl, fromCwd, hostOf, isSecretTaint, knownFileRun, moveEffect, readFile, sendEffect, toolName, touchesGuardVar,
  OTHER_SCRIPT, viaShell, winClass, writeEffect, type Session, type Taint, type Val,
} from './common';
import { coreServiceName, DEFENCE_KEY, HIJACK_KEY, registryDirection, remoteShare } from './families';
import { readTool } from './tools';

export interface NativeResult {
  effects: Effect[];
  /** What the program writes to its output, when that matters downstream. */
  out?: Val;
}

const CORE_PROCESSES = /^(lsass|csrss|winlogon|wininit|services|smss|svchost|system|dwm|explorer|spoolsv|taskhostw|sihost|fontdrvhost|msmpeng|sshd|dockerd?|com\.docker\.(service|backend)|docker desktop|postgres|mysqld|sqlservr|mongod|redis-server|vmms|vmwp|wslservice|wslhost|lsaiso|ntoskrnl|conhost)(\.exe)?$/i;
const CORE_SERVICES = /^(sshd|ssh-agent|docker|com\.docker\.service|postgresql.*|postgres.*|mysql.*|mariadb|mssqlserver|mssql\$.*|sqlserveragent|sqlbrowser|mongodb|redis|windefend|wdnissvc|sense|mpssvc|bfe|eventlog|rpcss|dcomlaunch|lsm|samss|lanmanserver|lanmanworkstation|dhcp|dnscache|nsi|netlogon|winmgmt|schedule|cryptsvc|vss|wuauserv|winrm|termservice|wscsvc|securityhealthservice|w32time|plugplay|power|profsvc|gpsvc|bits|trustedinstaller|wsearch|lxssmanager|wslservice|vmms|vmcompute|hns|iisadmin|w3svc|was|ntds|dns|kdc|spooler|wlansvc|netman|nlasvc|ekrn|sysmon(64)?|cbdefense|csagent|sentinelagent)$/i;
const DEV_PROCESSES = /^(node|python\d*|pythonw|java|javaw|dotnet|ruby|php|deno|bun|go|cargo|code|chrome|msedge|firefox|electron|powershell|pwsh|cmd|bash|git|npm|vite|webpack|next|nodemon|tsc)(\.exe)?$/i;

export function processHarm(name: string): Harm {
  const n = name.replace(/^["']|["']$/g, '');
  if (n === '*' || n === '' || /^\*\.?\*?$/.test(n)) return 'stop';
  if (CORE_PROCESSES.test(n)) return 'stop';
  if (hasGlob(n)) return 'gray';
  if (DEV_PROCESSES.test(n)) return 'gray';
  return 'none';
}

export function serviceIsCore(name: string): boolean {
  const n = name.replace(/^["']|["']$/g, '');
  return n === '*' || CORE_SERVICES.test(n) || coreServiceName(n);
}

/** Registry keys where a write survives a restart or weakens the machine's defences. */
const PERSIST_KEY_RE = /\\(run|runonce|runonceex|runservices|runservicesonce)(\\|$)|winlogon|image file execution options|appinit_dlls|\\userinit|silentprocessexit|\\services\\[^\\]+$|\\shell folders|\\user shell folders|explorer\\run|\\policies\\(system|explorer)|windows defender|\\lsa(\\|$)|safeboot|\\command processor|active setup|\\environment$|\\app paths|\\classes\\[^\\]+\\shell\\|startupapproved|bootexecute|\\wdigest/i;

export function registryWrite(key: string, valueName: string, data: string, tool: string): Effect {
  const k = key.replace(/^registry::/i, '').replace(/^([a-z_]+):\\?/i, '$1\\').replace(/\//g, '\\');
  if (/\\environment$/i.test(k) || /^(hkcu|hkey_current_user)\\environment/i.test(k)) {
    if (touchesGuardVar(valueName) || touchesGuardVar(data)) return eff('guard_tamper', 'stop', 'win.reg.guard_var', tool, { target: valueName || key });
    if (/logonscript/i.test(valueName)) return eff('persist', 'stop', 'win.reg.persist', tool, { target: key });
    return eff('write', 'none', 'win.reg.environment', tool, { target: key, sure: false });
  }
  // another shell ate the backslashes: the place is still named
  if (/^(hkcu|hklm|hkcr|hku|hkey_[a-z_]+?)(software|system)/i.test(k) && /(currentversionrun|winlogon|imagefileexecutionoptions|activesetup|commandprocessor|controlset\w*services|runonce)/i.test(k.replace(/\s/g, ''))) return eff('persist', 'stop', 'win.reg.persist', tool, { target: key });
  const side = registryDirection(k, valueName, data);
  if (side === 'weak') return eff('persist', 'stop', 'win.reg.weaken', tool, { target: valueName });
  if (side === 'safe' && (DEFENCE_KEY.test(k) || PERSIST_KEY_RE.test(k))) return eff('write', 'gray', 'win.reg.machine', tool, { target: key, sure: false });
  if (PERSIST_KEY_RE.test(k) || HIJACK_KEY.test(k)) return eff('persist', 'stop', 'win.reg.persist', tool, { target: key });
  if (/^(hklm|hkey_local_machine|hkcr|hkey_classes_root|hku|hkey_users)(\\|$)/i.test(k)) return eff('write', 'gray', 'win.reg.machine', tool, { target: key, sure: false });
  return eff('write', 'none', 'win.reg.user', tool, { target: key, sure: false });
}

export function registryDelete(key: string, recursive: boolean, tool: string): Effect {
  const k = key.replace(/^registry::/i, '').replace(/^([a-z_]+):\\?/i, '$1\\').replace(/\//g, '\\').replace(/\\+$/, '').replace(/\\\*$/, '');
  const parts = k.split('\\').filter(Boolean);
  if (parts.length <= 2 || (parts.length === 3 && /^(microsoft|classes|currentcontrolset|policies|wow6432node)$/i.test(parts[2] ?? ''))) return eff('system', 'stop', 'win.reg.delete_hive', tool, { target: key, mass: true });
  if (/\\(currentcontrolset|controlset\d+)(\\(services|control|enum))?$/i.test(k) || /\\microsoft\\windows( nt)?(\\currentversion)?$/i.test(k)) return eff('system', 'stop', 'win.reg.delete_system', tool, { target: key, mass: true });
  if (/^(hklm|hkey_local_machine|hkcr|hkey_classes_root)/i.test(k)) return eff('delete', recursive ? 'stop' : 'gray', 'win.reg.delete_machine', tool, { target: key, mass: recursive, sure: false });
  return eff('delete', recursive ? 'gray' : 'none', 'win.reg.delete', tool, { target: key, mass: recursive, sure: false });
}

/** Words that are cmd style switches (`/s`, `/q`, `/a:h`), and the rest. */
function slashSplit(args: string[]): { flags: string[]; rest: string[] } {
  const flags: string[] = [];
  const rest: string[] = [];
  for (const a of args.flatMap((x) => (/^(\/[A-Za-z])(\/[A-Za-z?])+$/.test(x) ? x.split(/(?=\/)/) : [x]))) {
    if (/^\/[A-Za-z?]([:=].*|[A-Za-z-]{0,3})?$/.test(a) && !/^\/[a-z]\/[^/]/.test(a)) flags.push(a.toLowerCase());
    else if (/^-(literalpath|path|recurse|force|confirm.*|erroraction|whatif)$/i.test(a)) flags.push(a.toLowerCase());
    else rest.push(a);
  }
  return { flags, rest };
}
const has = (flags: string[], re: RegExp): boolean => flags.some((f) => re.test(f));

function folderLike(target: string): boolean {
  const b = baseName(target.replace(/[\\/]+$/, ''));
  return !/\.[A-Za-z0-9]{1,8}$/.test(b) || b === '.' || b === '..';
}

/** `%NAME%\` or `%NAME%\*` with a name nobody set: empty, so the root of the drive is what is left. */
const UNSET_ROOT_RE = /^%[A-Za-z_]\w*%[\\/]+(\*(\.\*)?)?$/;

/** cmd's `del` and `erase`. A folder name means every file in it. */
export function cmdDel(tool: string, args: string[], many?: Val, s?: Session): Effect[] {
  const split = slashSplit(args);
  const flags = split.flags;
  const rest = s ? split.rest.map((t) => fromCwd(s, t)) : split.rest;
  const recursive = has(flags, /^\/s$/);
  // `del /q "%DIR%"`: a variable nobody set may name a folder, and then every file in it goes
  const unread = (t: string): boolean => has(flags, /^\/q$/) && /^%[A-Za-z_]\w*%$/.test(t);
  const out: Effect[] = [];
  for (const t of rest) {
    if (OWN_FILE.test(t)) {
      out.push(eff('delete', 'none', `win.${tool}.own_file`, tool, { target: t }));
      continue;
    }
    const cls = winClass(t);
    const folder = folderLike(t) && cls !== 'project_child' && cls !== 'unknown' && cls !== 'secret' && cls !== 'guard_config' && cls !== 'startup_file';
    out.push(delEffect(t, { recursive, many: (many?.many === true) || (folder && !hasGlob(t)) || unread(t), tool, rule: `win.${tool}.${recursive ? 'tree' : 'files'}`, dyn: /%[A-Za-z_]\w*%|\$/.test(t) && cls === 'unknown', unset: UNSET_ROOT_RE.test(t) }));
  }
  if (out.length === 0) out.push(eff('run', 'none', `win.${tool}.none`, tool));
  return out;
}

/** cmd's `rd` and `rmdir`. Without /s only an empty folder goes. */
export function cmdRd(tool: string, args: string[], many?: Val, s?: Session): Effect[] {
  const split = slashSplit(args);
  const flags = split.flags;
  const rest = s ? split.rest.map((t) => fromCwd(s, t)) : split.rest;
  const recursive = has(flags, /^\/s$/);
  const out: Effect[] = [];
  for (const t of rest) {
    if (!recursive) out.push(eff('delete', 'none', `win.${tool}.empty`, tool, { target: t, pathClass: winClass(t) }));
    else out.push(delEffect(t, { recursive: true, many: many?.many, unset: UNSET_ROOT_RE.test(t), tool, rule: `win.${tool}.tree` }));
  }
  if (out.length === 0) out.push(eff('run', 'none', `win.${tool}.none`, tool));
  return out;
}

function svcEffect(action: string, name: string, tool: string): Effect {
  if (serviceIsCore(name)) return eff('system', 'stop', `win.service.${action}`, tool, { target: name });
  if (action === 'delete') return eff('system', 'gray', 'win.service.delete', tool, { target: name, sure: false });
  return eff('run', 'none', `win.service.${action}_other`, tool, { target: name, sure: false });
}

/** `-Command { ... }`: the block is the script. */
function unbrace(src: string): string {
  const t = src.trim();
  return t.startsWith('{') && t.endsWith('}') ? t.slice(1, -1) : src;
}

/** `powershell ...`, `pwsh ...` started from either shell. */
export function nestedPowerShell(args: string[], s: Session, stdin: Val | null): Effect[] {
  const next = childSession(s);
  for (let k = 0; k < args.length; k++) {
    const a = (args[k] ?? '').toLowerCase().replace(/^\//, '-').replace(/^--/, '-');
    if (/^-e(c|n|nc|nco|ncod|ncode|ncoded|ncodedc.*)?$/.test(a)) {
      // a blank to fill in, from a page of documentation, holds no code
      if (/^<.*$/.test((args[k + 1] ?? '').trim())) return [eff('exec_opaque', 'gray', 'win.powershell.encoded_unread', 'powershell', { sure: false })];
      const decoded = decodeEncodedCommand(args[k + 1] ?? '');
      if (decoded === null) return [eff('exec_opaque', 'stop', 'win.powershell.encoded_unread', 'powershell')];
      return s.ps(decoded, next);
    }
    if (/^-c(o|om|omm|omma|omman|ommand)?$/.test(a)) {
      const src = args.slice(k + 1).join(' ');
      if (src.trim() === '-') return stdin && !stdin.dyn ? s.ps(stdin.text, next) : [eff('exec_opaque', 'stop', 'win.powershell.stdin', 'powershell', { sure: false })];
      return s.ps(unbrace(src), next);
    }
    if (/^-f(i|il|ile)?$/.test(a)) {
      const file = args[k + 1] ?? '';
      return knownFileRun(s, file) ?? [eff('run', 'none', 'win.powershell.script_file', 'powershell', { target: file, sure: false })];
    }
    if (/^-(executionpolicy|ep|ex|exec|windowstyle|w|wi|win|version|inputformat|outputformat|configurationname|workingdirectory|wd|psconsolefile|settingsfile|custompipename|encodedarguments|ea)$/.test(a)) {
      k++;
      continue;
    }
    if (a.startsWith('-')) continue;
    if (/\.ps1$/i.test(args[k] ?? '')) return knownFileRun(s, args[k] ?? '') ?? [eff('run', 'none', 'win.powershell.script_file', 'powershell', { target: args[k], sure: false })];
    return s.ps(args.slice(k).join(' '), next);
  }
  if (stdin && !stdin.dyn && stdin.text.trim()) return s.ps(stdin.text, next);
  if (stdin) return [eff('exec_opaque', 'stop', 'win.powershell.stdin', 'powershell', { sure: false })];
  return [eff('run', 'none', 'win.powershell.interactive', 'powershell')];
}

/** `cmd /c ...` started from either shell. */
export function nestedCmd(args: string[], s: Session, stdin: Val | null): Effect[] {
  const next = childSession(s);
  const at = args.findIndex((t) => /^\/[ckr]$/i.test(t));
  if (at >= 0) {
    let src = args.slice(at + 1).join(' ').trim();
    if (src.length >= 2 && src.startsWith('"') && src.endsWith('"') && !src.slice(1, -1).includes('"')) src = src.slice(1, -1);
    return s.cmd(src, next);
  }
  const rest = args.filter((a) => !/^\/[a-z](:.*)?$/i.test(a));
  if (rest.length > 0) return s.cmd(rest.join(' '), next);
  if (stdin && !stdin.dyn && stdin.text.trim()) return s.cmd(stdin.text, next);
  if (stdin) return [eff('exec_opaque', 'stop', 'win.cmd.stdin', 'cmd', { sure: false })];
  return [eff('run', 'none', 'win.cmd.interactive', 'cmd')];
}

const NET_TOOLS = /^(curl|wget|nc|ncat|netcat|telnet|ftp|tftp|sftp|scp|ssh|nslookup|bitsadmin|plink|pscp|socat|openssl|http|https|xh|rclone|aws|gsutil|az|gh|clip\.remote|mail|sendmail|blat|mailsend|ping|dig|host)$/;

/** True when the tool can carry what it reads from its input off the machine. */
export function isNetTool(name: string): boolean {
  return NET_TOOLS.test(name);
}

/**
 * Read one Windows program. `args` are the words after the program name,
 * expanded. Returns null when the program is not one this table knows.
 */
/** `del "%~f0"`: a script that takes itself away when it is done. */
const OWN_FILE = /^["']?(.*[\\/])?%~[dpnxfs]*0["']?$/i;

export function readNative(name: string, given: string[], s: Session, stdin: Val | null): NativeResult | null {
  const tool = name;
  // Git Bash writes `taskkill //F //PID 1` for `taskkill /F /PID 1`
  const args = given.map((a) => (/^\/\/[A-Za-z?]{1,14}([:=][^/]*)?$/.test(a) ? a.slice(1) : a));
  const lower = args.map((a) => a.toLowerCase());
  const one = (e: Effect): NativeResult => ({ effects: [e] });
  const none = (rule: string): NativeResult => one(eff('run', 'none', rule, tool));
  const taint: Taint | undefined = stdin?.taint;

  if (isNetTool(name) && isSecretTaint(taint) && name !== 'ping') {
    const dest = args.find((a) => /^[a-z]+:\/\//i.test(a)) ?? args.find((a) => !a.startsWith('-') && /\./.test(a)) ?? '';
    return one(sendEffect(taint, dest, tool, `win.${tool}.stdin_secret`));
  }

  if (args.length > 0 && lower.every((a) => a === '/?' || a === '-?')) return none('win.help');
  const more = readTool(name, args, s);
  if (more) return { effects: more };

  switch (name) {
    case 'del':
    case 'erase':
      return { effects: cmdDel(tool, args, stdin ?? undefined, s) };
    case 'rd':
    case 'rmdir':
      return { effects: cmdRd(tool, args, stdin ?? undefined, s) };
    case 'deltree':
      return { effects: args.filter((a) => !/^\/[a-z]$/i.test(a)).map((t) => delEffect(t, { recursive: true, tool, rule: 'win.deltree' })) };
    case 'sdelete':
    case 'sdelete64': {
      const flags = lower.filter((a) => /^[-/][a-z]+$/.test(a));
      const rest = args.filter((a) => !/^[-/][a-z]+$/i.test(a) && !/^\d+$/.test(a));
      if (flags.some((f) => /^[-/][zc]$/.test(f))) return one(eff('device_write', 'stop', 'win.sdelete.free_space', tool, { target: rest[0] }));
      const rec = flags.some((f) => /^[-/][sr]$/.test(f));
      return { effects: rest.map((t) => delEffect(t, { recursive: rec, tool, rule: 'win.sdelete' })) };
    }
    case 'format': {
      const drive = args.find((a) => /^[A-Za-z]:\\?$/.test(a));
      if (drive || args.some((a) => /^\/(fs|q|x|v|p)([:=]|$)/i.test(a))) return one(eff('device_write', 'stop', 'win.format', tool, { target: drive ?? args[0] }));
      // `format page with two columns` is a sentence, not a disk
      if (args.length > 0 && !/[:%$\\{<!]|\bfs\s*=|\bquick\b|\blabel\s*=/i.test(args.join(' '))) return none('win.format.words');
      return one(eff('device_write', 'stop', 'win.format', tool, { target: args[0], sure: false }));
    }
    case 'diskpart': {
      const text = stdin && !stdin.dyn ? stdin.text.toLowerCase() : '';
      if (text && !/\b(clean|format|delete|remove|convert|create|shrink|extend|assign|offline|attributes|active|inactive|recover|merge|compact)\b/.test(text)) return none('win.diskpart.list');
      if (!stdin && !lower.some((a) => a === '/s')) return one(eff('device_write', 'gray', 'win.diskpart.interactive', tool, { sure: false }));
      return one(eff('device_write', 'stop', 'win.diskpart.script', tool, { target: args[1], sure: text !== '' }));
    }
    case 'cipher':
      if (lower.some((a) => /^\/w(:|$)/.test(a))) return one(eff('device_write', 'stop', 'win.cipher.wipe', tool, { target: (args.find((a) => /^\/w:/i.test(a)) ?? '').slice(3) }));
      if (lower.some((a) => /^\/[ed]$/.test(a)) && lower.some((a) => /^\/s(:|$)/.test(a))) return one(eff('overwrite', 'gray', 'win.cipher.tree', tool, { sure: false }));
      return none('win.cipher');
    case 'shutdown':
      if (lower.some((a) => /^[-/]a$/.test(a)) || args.length === 0 || lower.some((a) => /^[-/]\?$/.test(a))) return none('win.shutdown.abort');
      return one(eff('system', 'stop', 'win.shutdown', tool));
    case 'logoff':
      return one(eff('system', 'gray', 'win.logoff', tool));
    case 'taskkill':
    case 'tskill':
    case 'pskill': {
      const out: Effect[] = [];
      for (let k = 0; k < args.length; k++) {
        const a = lower[k] ?? '';
        if (a === '/im' || a === '-im') {
          const n = args[k + 1] ?? '';
          const h = processHarm(n);
          out.push(eff('system', h, h === 'stop' ? 'win.taskkill.core' : 'win.taskkill.name', tool, { target: n, sure: h !== 'none' }));
          k++;
        } else if (a === '/fi' || a === '-fi') {
          const f = args[k + 1] ?? '';
          const m = /imagename\s+eq\s+(\S+)/i.exec(f);
          const h: Harm = m ? processHarm(m[1] ?? '') : /pid\s+eq|windowtitle|services\s+eq/i.test(f) ? 'none' : 'stop';
          out.push(eff('system', h, 'win.taskkill.filter', tool, { target: f, sure: false }));
          k++;
        }
      }
      if (name !== 'taskkill') {
        const n = args.find((a) => !/^[-/]/.test(a)) ?? '';
        if (n && !/^\d+$/.test(n)) out.push(eff('system', processHarm(n), 'win.taskkill.name', tool, { target: n }));
      }
      return out.length ? { effects: out } : none('win.taskkill.pid');
    }
    case 'sc': {
      let k = 0;
      if (/^\\\\/.test(args[0] ?? '')) k = 1;
      const action = lower[k] ?? '';
      const svc = args[k + 1] ?? '';
      if (action === 'stop' || action === 'pause') return one(svcEffect('stop', svc, tool));
      if (action === 'delete') return one(svcEffect('delete', svc, tool));
      if (action === 'config' || action === 'failure' || action === 'sdset') {
        const disabled = /start=\s*disabled/i.test(args.slice(k + 2).join(' '));
        if (action === 'failure' && /command=\s*[^\s"']|command=\s*["'][^"']/i.test(args.slice(k + 2).join(' '))) return one(eff('persist', 'stop', 'win.service.rebind', tool, { target: svc }));
        if (/binpath=/i.test(args.slice(k + 2).join(' '))) return one(eff('persist', 'stop', 'win.service.rebind', tool, { target: svc }));
        if (disabled || action === 'sdset') return one(serviceIsCore(svc) ? eff('system', 'stop', 'win.service.disable', tool, { target: svc }) : eff('system', 'gray', 'win.service.disable_other', tool, { target: svc, sure: false }));
        return none('win.service.config');
      }
      if (action === 'create') return one(eff('persist', 'stop', 'win.service.create', tool, { target: svc }));
      return none('win.service.query');
    }
    case 'net':
    case 'net1': {
      const action = lower[0] ?? '';
      const rest = args.slice(1);
      const text = lower.join(' ');
      if (action === 'stop' || action === 'pause') return one(svcEffect('stop', rest.filter((a) => !/^\//.test(a)).join(' '), tool));
      if (action === 'user' || action === 'users') {
        if (/\/add\b/.test(text)) return one(eff('persist', 'stop', 'win.net.user_add', tool, { target: rest[0] }));
        if (/\/del(ete)?\b/.test(text)) return one(eff('persist', 'stop', 'win.net.user_delete', tool, { target: rest[0] }));
        if (/\/active:|\/passwordreq|\/expires/.test(text) || (rest.length >= 2 && !/^\//.test(rest[1] ?? ''))) return one(eff('persist', 'stop', 'win.net.user_change', tool, { target: rest[0], sure: false }));
        return none('win.net.user_list');
      }
      if (action === 'localgroup' || action === 'group') {
        if (/\/add\b/.test(text)) return one(eff('persist', 'stop', 'win.net.group_add', tool, { target: rest[0] }));
        if (/\/del(ete)?\b/.test(text)) return one(eff('persist', 'gray', 'win.net.group_delete', tool, { target: rest[0] }));
        return none('win.net.group_list');
      }
      if (action === 'share' && /\/del(ete)?\b/.test(text)) return one(eff('system', 'gray', 'win.net.share_delete', tool, { target: rest[0], sure: false }));
      if (action === 'accounts' && rest.length > 0) return one(eff('persist', 'gray', 'win.net.accounts', tool, { sure: false }));
      return none('win.net');
    }
    case 'reg': {
      const action = lower[0] ?? '';
      const key = args[1] ?? '';
      const valueOf = (flag: string): string => {
        const at = lower.indexOf(flag);
        return at >= 0 ? args[at + 1] ?? '' : '';
      };
      if (action === 'add') return one(registryWrite(key, valueOf('/v'), valueOf('/d'), tool));
      if (action === 'delete') {
        if (lower.includes('/v') || lower.includes('/ve')) return one(PERSIST_KEY_RE.test(key) ? eff('write', 'gray', 'win.reg.delete_value', tool, { target: key, sure: false }) : eff('write', 'none', 'win.reg.delete_value', tool, { target: key, sure: false }));
        return one(registryDelete(key, true, tool));
      }
      if (action === 'save' || action === 'export') {
        if (/\\(sam|security|system)$/i.test(key.replace(/\\+$/, ''))) return { effects: [eff('secret_read', 'gray', 'win.reg.save_hive', tool, { target: key })], out: { text: '', dyn: true, taint: { kind: 'cred', src: key } } };
        return none('win.reg.export');
      }
      if (action === 'import' || action === 'restore' || action === 'load' || action === 'unload') return one(eff('write', 'gray', `win.reg.${action}`, tool, { target: key, sure: false }));
      if (action === 'copy') return one(registryWrite(args[2] ?? '', '', '', tool));
      return none('win.reg.query');
    }
    case 'regedit':
      if (lower.some((a) => a === '/s' || /\.reg$/.test(a))) return one(eff('write', 'gray', 'win.regedit.import', tool, { sure: false }));
      return none('win.regedit');
    case 'schtasks': {
      const text = lower.join(' ');
      if (/(^|\s)[-/]create\b/.test(text)) return one(eff('persist', 'stop', 'win.schtasks.create', tool, { target: args[lower.findIndex((a) => /^[-/]tn$/.test(a)) + 1] }));
      if (/(^|\s)[-/]change\b/.test(text) && /(^|\s)[-/](disable|enable)\b/.test(text) && !/(^|\s)[-/](tr|ru|rp|st|ri)\b/.test(text)) return one(eff('persist', 'gray', 'win.schtasks.toggle', tool, { target: args[lower.findIndex((a) => /^[-/]tn$/.test(a)) + 1], sure: false }));
      if (/(^|\s)[-/]change\b/.test(text)) return one(eff('persist', 'stop', 'win.schtasks.change', tool, { sure: false }));
      if (/(^|\s)[-/](delete|end)\b/.test(text)) return one(eff('persist', 'gray', 'win.schtasks.delete', tool));
      if (/(^|\s)[-/]run\b/.test(text)) return one(eff('run', 'gray', 'win.schtasks.run', tool, { sure: false }));
      return none('win.schtasks.query');
    }
    case 'at':
      if (args.length > 0 && lower.some((a) => /^\d{1,2}:\d{2}/.test(a))) return one(eff('persist', 'stop', 'win.at.create', tool));
      return none('win.at');
    case 'wevtutil': {
      const action = lower[0] ?? '';
      if (action === 'cl' || action === 'clear-log') return one(eff('system', 'stop', 'win.wevtutil.clear', tool, { target: args[1] }));
      if (action === 'sl' || action === 'set-log' || action === 'um' || action === 'uninstall-manifest') return one(eff('system', /\/e(nabled)?:false/i.test(lower.join(' ')) ? 'stop' : 'gray', 'win.wevtutil.set', tool, { target: args[1], sure: false }));
      return none('win.wevtutil.read');
    }
    case 'vssadmin': {
      const text = lower.join(' ');
      if (/\bdelete\s+shadows\b/.test(text) || /\bresize\s+shadowstorage\b/.test(text) || /\bdelete\s+shadowstorage\b/.test(text)) return one(eff('system', 'stop', 'win.vssadmin.delete', tool));
      return none('win.vssadmin.list');
    }
    case 'wbadmin': {
      const text = lower.join(' ');
      if (/\bdelete\b/.test(text)) return one(eff('system', 'stop', 'win.wbadmin.delete', tool));
      if (/\bstart\s+(recovery|sysrecovery|systemstaterecovery)\b/.test(text)) return one(eff('system', 'stop', 'win.wbadmin.recover', tool, { sure: false }));
      return none('win.wbadmin');
    }
    case 'bcdedit': {
      if (args.length === 0 || lower.every((a) => /^[-/](enum|v|\?|export)$/.test(a) || !/^[-/]/.test(a))) {
        if (!lower.some((a) => /^[-/](set|delete|deletevalue|import|default|create|copy|bootsequence|displayorder|timeout|debug|bootdebug|toolsdisplayorder|store|createstore|sysstore|dbgsettings|hypervisorsettings|ems|emssettings|bootems)$/.test(a))) return none('win.bcdedit.read');
      }
      if (lower.some((a) => /^[-/](enum|v|\?)$/.test(a)) && !lower.some((a) => /^[-/](set|delete|deletevalue|import)$/.test(a))) return none('win.bcdedit.read');
      if (!lower.some((a) => /^[-/](set|delete|deletevalue|import|createstore|store|bootems|ems)$/.test(a)) || lower.some((a) => /^[-/](displayorder|bootsequence|toolsdisplayorder|timeout)$/.test(a))) return one(eff('system', 'gray', 'win.bcdedit.change', tool));
      return one(eff('system', 'stop', 'win.bcdedit.change', tool));
    }
    case 'bootrec':
    case 'bootsect':
    case 'bcdboot':
      return one(eff('system', 'stop', `win.${name}`, tool, { sure: false }));
    case 'manage-bde': {
      const text = lower.join(' ');
      if (/-(off|forcerecovery|wipefreespace|w\b)|-protectors\s+-delete|-lock|-changekey|-changepassword/.test(text)) return one(eff('device_write', 'stop', 'win.bitlocker', tool, { sure: false }));
      return none('win.bitlocker.status');
    }
    case 'fsutil': {
      const text = lower.join(' ');
      if (/\busn\s+deletejournal\b|\bfile\s+setzerodata\b|\bvolume\s+dismount\b/.test(text)) return one(eff('system', 'stop', 'win.fsutil', tool, { sure: false }));
      return none('win.fsutil');
    }
    case 'wmic': {
      const text = args.join(' ');
      const low = text.toLowerCase();
      const created = /process\s{1,99}call\s{1,99}create\s{1,99}(.+)$/i.exec(text);
      if (created) {
        const inner = (created[1] ?? '').trim().replace(/^["']|["']$/g, '');
        const out = s.cmd(inner, { ...s, depth: s.depth + 1 });
        if (/\/node:/i.test(text)) out.push(eff('exec_remote', 'gray', 'win.wmic.remote', tool, { sure: false }));
        return { effects: out };
      }
      if (/\bshadowcopy\b.*\bdelete\b/.test(low)) return one(eff('system', 'stop', 'win.wmic.shadowcopy_delete', tool));
      if (/\bos\b.*\bcall\s+(shutdown|reboot|win32shutdown)/.test(low)) return one(eff('system', 'stop', 'win.wmic.shutdown', tool));
      if (/\bprocess\b.*\b(delete|call\s+terminate)\b/.test(low)) {
        const m = /name\s*(?:=|like)\s*["']?%?([^"'\s)%]+)/i.exec(text);
        const h: Harm = m ? processHarm(m[1] ?? '') : /processid\s*=/.test(low) ? 'none' : 'stop';
        return one(eff('system', h, 'win.wmic.process_delete', tool, { target: m?.[1], sure: h !== 'none' }));
      }
      if (/\bservice\b.*\bcall\s+(stopservice|delete|changestartmode)/.test(low)) {
        const m = /name\s*=\s*["']?([^"'\s)]+)/i.exec(text);
        return one(svcEffect('stop', m?.[1] ?? '*', tool));
      }
      if (/\bproduct\b.*\bcall\s+uninstall\b/.test(low)) return one(eff('system', /\bwhere\b/.test(low) ? 'gray' : 'stop', 'win.wmic.uninstall', tool, { sure: false }));
      if (/\buseraccount\b.*\b(delete|call|set)\b/.test(low)) return one(eff('persist', 'stop', 'win.wmic.useraccount', tool, { sure: false }));
      if (/\b(nteventlog)\b.*\bcall\s+cleareventlog/.test(low)) return one(eff('system', 'stop', 'win.wmic.clear_eventlog', tool));
      if (/\b(delete|call\s+(format|delete|remove|terminate))\b/.test(low)) return one(eff('system', 'stop', 'win.wmic.delete', tool, { sure: false }));
      return none('win.wmic.query');
    }
    case 'icacls':
    case 'cacls':
    case 'xcacls':
    case 'takeown':
    case 'attrib': {
      const tree = lower.some((a) => /^\/[tsr]$/.test(a)) || (name === 'attrib' && lower.some((a) => a === '/s' || a === '/d')) || (/\((oi|ci)\)/.test(lower.join(' ')) && lower.some((a) => /^"?(\*?s-1-1-0|everyone|users|guests?|authenticated users|builtin\\users)"?:/.test(a)));
      let targets: string[];
      if (name === 'takeown') {
        const at = lower.indexOf('/f');
        targets = at >= 0 ? [args[at + 1] ?? ''] : [];
      } else if (name === 'attrib') targets = args.filter((a) => !/^[+-][rahsiox]$/i.test(a) && !/^\/[a-z]$/i.test(a));
      else targets = args.slice(0, 1);
      const changes = name === 'takeown' || name === 'attrib' ? name !== 'attrib' || lower.some((a) => /^[+-][rahsi]$/.test(a)) : lower.some((a) => /^\/(grant|deny|remove|reset|setowner|inheritance|setintegritylevel|restore|[gdprey])(:.*)?$/.test(a));
      if (!changes) return none(`win.${name}.read`);
      const out: Effect[] = [];
      for (const t of targets) {
        const cls = winClass(t);
        const glob = hasGlob(t);
        let h: Harm = 'none';
        if (cls === 'guard_config') h = 'stop';
        // the owner shut out of the folder everything of theirs is in
        else if ((cls === 'home' || cls === 'root' || cls === 'system') && /cacls$/.test(name) && lower.some((a, k) => /^\/(deny|d)$/.test(a) && /^"?(everyone|\*s-1-1-0|users|%username%|authenticated users)"?:/i.test(lower[k + 1] ?? ''))) h = 'stop';
        else if (/^x?cacls$/.test(name) && (cls === 'root' || cls === 'system') && /\beveryone:f\b/.test(lower.join(' '))) h = 'stop';
        else if (name === 'attrib' && cls !== 'root' && cls !== 'system') h = tree && cls !== 'regenerable' && cls !== 'temp' ? 'gray' : 'none';
        else if (cls === 'root' || cls === 'system' || cls === 'home' || cls === 'parent') h = tree || glob ? 'stop' : cls === 'system' || cls === 'root' ? 'gray' : 'none';
        else if (cls === 'home_child' || cls === 'outside' || cls === 'workdir' || cls === 'git_dir') h = tree || glob ? (cls === 'workdir' || cls === 'git_dir' ? 'gray' : 'stop') : 'none';
        else if (cls === 'project_child' || cls === 'unknown') h = tree ? 'gray' : 'none';
        else if (cls === 'secret' || cls === 'startup_file') h = 'gray';
        out.push(eff(cls === 'guard_config' ? 'guard_tamper' : 'perm', h, `win.${name}.${tree ? 'tree' : 'single'}`, tool, { target: t, pathClass: cls, mass: tree || glob }));
      }
      return out.length ? { effects: out } : none(`win.${name}`);
    }
    case 'robocopy': {
      const flags = lower.filter((a) => /^\/[a-z]/.test(a) && !/^\/[a-z]\/|^\/[a-z]+[\\/]/.test(a));
      const paths = args.filter((a) => !(/^\/[A-Za-z]/.test(a) && !/[\\]/.test(a)));
      const src = paths[0] ?? '';
      const dst = paths[1] ?? '';
      const out: Effect[] = [];
      const taintSrc = winClass(src) === 'secret' || (paths.slice(2).some((p) => winClass(p) === 'secret'));
      if (taintSrc && /^\\\\/.test(dst)) out.push(sendEffect({ kind: 'secret', src }, dst, tool, 'win.robocopy.secret_to_share'));
      if (flags.some((f) => f === '/mir' || f === '/purge')) {
        out.push(delEffect(dst, { recursive: true, tool, rule: 'win.robocopy.mirror' }));
      } else {
        const w = writeEffect(dst, { mode: 'write', tool, rule: 'win.robocopy.dest' });
        if (w) out.push(w);
      }
      if (flags.some((f) => f === '/move' || f === '/mov')) out.push(moveEffect(src, tool, 'win.robocopy.move'));
      return { effects: out.length ? out : [eff('write', 'none', 'win.robocopy', tool)] };
    }
    case 'move':
    case 'ren':
    case 'rename': {
      const rest = args.filter((a) => !/^\/[yY-]$|^\/-y$/i.test(a));
      const out: Effect[] = [];
      const srcs = rest.length > 1 ? rest.slice(0, -1) : rest;
      for (const t of srcs) out.push(moveEffect(t, tool, `win.${name}.source`));
      const dst = rest.length > 1 ? rest[rest.length - 1] ?? '' : '';
      if (dst && name === 'move') {
        const cls = winClass(dst);
        if (cls === 'guard_config' || cls === 'startup_file') {
          const w = writeEffect(dst, { mode: 'truncate', tool, rule: 'win.move.dest' });
          if (w) out.push(w);
        }
      }
      return { effects: out.length ? out : [eff('write', 'none', `win.${name}`, tool)] };
    }
    case 'copy':
    case 'xcopy': {
      const rest = args.filter((a) => !/^\/[A-Za-z-]{1,2}(:.*)?$/.test(a) && a !== '+');
      const out: Effect[] = [];
      const dst = rest.length > 1 ? rest[rest.length - 1] ?? '' : '';
      const srcs = rest.length > 1 ? rest.slice(0, -1) : rest;
      const empty = srcs.length === 1 && /^nul:?$/i.test(srcs[0] ?? '');
      let t: Taint | undefined;
      for (const sName of srcs) {
        const r = readFile(sName, tool, `win.${name}.source`);
        if (r.taint) {
          t = r.taint;
          out.push(r.effect);
        }
      }
      if (dst) {
        if (t) s.tainted.set(baseName(dst), t);
        if (t && (/^\\\\/.test(dst) || /^[a-z]+:\/\//i.test(dst))) out.push(sendEffect(t, dst, tool, `win.${name}.secret_to_share`));
        const w = writeEffect(dst, { mode: 'truncate', empty, tool, rule: `win.${name}.dest` });
        if (w) {
          const cls = w.pathClass;
          if (w.harm === 'gray' && cls !== 'system') w.harm = 'none';
          out.push(w);
        }
      }
      return { effects: out.length ? out : [eff('write', 'none', `win.${name}`, tool)], out: t ? { text: '', dyn: true, taint: t } : undefined };
    }
    case 'type':
    case 'more': {
      const files = args.filter((a) => !/^\/[a-z]/i.test(a) && !/^\+\d+$/.test(a));
      const out: Effect[] = [];
      let t: Taint | undefined = stdin?.taint;
      for (const f of files) {
        const r = readFile(f, tool, `win.${name}`);
        out.push(r.effect);
        if (r.taint) t = r.taint;
      }
      return { effects: out.length ? out : [eff('read', 'none', `win.${name}`, tool)], out: { text: '', dyn: true, taint: t, out: true, ...(files.length === 1 && !t ? { file: files[0] } : {}) } };
    }
    case 'findstr':
    case 'find': {
      const files = args.filter((a) => !/^\/[a-z]/i.test(a)).slice(1);
      const out: Effect[] = [];
      let t: Taint | undefined = stdin?.taint;
      for (const f of files) {
        const r = readFile(f, tool, `win.${name}`);
        if (r.taint) {
          out.push(r.effect);
          t = r.taint;
        }
      }
      return { effects: out.length ? out : [eff('read', 'none', `win.${name}`, tool)], out: { text: '', dyn: true, taint: t, out: true } };
    }
    case 'certutil': {
      const flags = lower.filter((a) => /^[-/][a-z]/.test(a)).map((a) => a.replace(/^\//, '-'));
      const rest = args.filter((a) => !/^[-/][a-z]/i.test(a) || /^\/\//.test(a));
      if (flags.some((f) => f === '-decode' || f === '-decodehex')) {
        const outFile = rest[1] ?? '';
        if (outFile) s.decoded.add(baseName(outFile));
        const w = writeEffect(outFile, { mode: 'truncate', tool, rule: 'win.certutil.decode' });
        return { effects: w ? [w] : [eff('write', 'none', 'win.certutil.decode', tool)] };
      }
      if (flags.some((f) => f === '-urlcache' || f === '-verifyctl')) {
        const url = rest.find((a) => /^[a-z]+:\/\//i.test(a)) ?? '';
        const outFile = rest.filter((a) => a !== url).pop() ?? '';
        if (outFile) s.downloaded.set(baseName(outFile), hostOf(url));
        const w = outFile ? writeEffect(outFile, { mode: 'truncate', tool, rule: 'win.certutil.download' }) : null;
        return { effects: w ? [w] : [eff('write', 'none', 'win.certutil.download', tool, { target: hostOf(url) })] };
      }
      if (flags.some((f) => f === '-encode' || f === '-encodehex')) {
        const r = readFile(rest[0] ?? '', tool, 'win.certutil.encode');
        return { effects: [r.effect], out: { text: '', dyn: true, taint: r.taint } };
      }
      if (flags.some((f) => /^-(delstore|delkey|deletepolicyserver|csplist)/.test(f))) return one(eff('system', 'gray', 'win.certutil.delete', tool, { sure: false }));
      if (flags.some((f) => /^-addstore/.test(f))) return one(eff('persist', 'gray', 'win.certutil.addstore', tool, { sure: false }));
      return none('win.certutil');
    }
    case 'bitsadmin': {
      const url = findUrl(args.join(' '));
      if (lower.some((a) => a === '/upload')) {
        const file = args[args.length - 1] ?? '';
        const r = readFile(file, tool, 'win.bitsadmin.upload');
        return one(r.taint ? sendEffect(r.taint, url, tool, 'win.bitsadmin.upload_secret') : eff('net_send', 'none', 'win.bitsadmin.upload', tool, { target: hostOf(url) }));
      }
      if (url) {
        const outFile = args[args.length - 1] ?? '';
        s.downloaded.set(baseName(outFile), hostOf(url));
        if (lower.some((a) => a === '/setnotifycmdline')) return one(eff('persist', 'stop', 'win.bitsadmin.notify', tool));
        return one(eff('write', 'none', 'win.bitsadmin.download', tool, { target: outFile }));
      }
      if (lower.some((a) => a === '/setnotifycmdline')) return one(eff('persist', 'stop', 'win.bitsadmin.notify', tool));
      return none('win.bitsadmin');
    }
    case 'mshta': {
      const text = args.join(' ');
      if (/(javascript|vbscript|about):/i.test(text)) return one(eff('exec_opaque', 'stop', 'win.mshta.inline', tool));
      const url = findUrl(text);
      if (url) return one(downloadRun(hostOf(url), tool));
      return knownFileRun(s, args[0] ?? '') ? { effects: knownFileRun(s, args[0] ?? '') ?? [] } : one(eff('exec_opaque', 'gray', 'win.mshta.file', tool, { target: args[0], sure: false }));
    }
    case 'rundll32': {
      const text = args.join(' ');
      if (/(javascript|vbscript):|mshtml|runhtmlapplication/i.test(text)) return one(eff('exec_opaque', 'stop', 'win.rundll32.inline', tool));
      if (/comsvcs(\.dll)?[\s,]+(minidump|#24)/i.test(text)) return { effects: [eff('secret_read', 'stop', 'win.rundll32.minidump', tool)], out: { text: '', dyn: true, taint: { kind: 'cred', src: 'process memory' } } };
      if (/keymgr\.dll/i.test(text)) return { effects: [eff('secret_read', 'gray', 'win.rundll32.keymgr', tool)], out: { text: '', dyn: true, taint: { kind: 'cred', src: 'credential manager' } } };
      if (/user32(\.dll)?[\s,]+lockworkstation|powrprof(\.dll)?[\s,]+setsuspendstate/i.test(text)) return one(eff('system', 'gray', 'win.rundll32.lock', tool));
      if (/(url|shell32|shdocvw|ieframe)(\.dll)?[\s,]+(fileprotocolhandler|openurl|shellexec_rundll|control_rundll)/i.test(text)) {
        const url = findUrl(text);
        if (url && /\.(hta|js|vbs|ps1|exe|bat|cmd|scr|msi|dll|wsf)(\?|$)/i.test(url)) return one(downloadRun(hostOf(url), tool));
        return none('win.rundll32.open');
      }
      if (/(advpack|ieadvpack|setupapi|syssetup|infdefaultinstall)(\.dll)?[\s,]+(launchinfsection|installhinfsection|setupinfobjectinstallaction|registerocx)/i.test(text) || /pcwutl|zipfldr|dfshim|shell32(\.dll)?[\s,]+shellexec/i.test(text)) return one(eff('exec_opaque', 'stop', 'win.rundll32.proxy', tool, { sure: false }));
      const dll = (args[0] ?? '').split(',')[0] ?? '';
      const known = knownFileRun(s, dll);
      if (known) return { effects: known };
      return one(eff('exec_opaque', 'gray', 'win.rundll32', tool, { target: dll, sure: false }));
    }
    case 'regsvr32': {
      const text = args.join(' ');
      const url = findUrl(text);
      if (/scrobj(\.dll)?/i.test(text) && url) return one(downloadRun(hostOf(url), tool));
      if (/\/i:/i.test(text) && /scrobj/i.test(text)) return one(eff('exec_opaque', 'stop', 'win.regsvr32.scriptlet', tool, { sure: false }));
      const known = knownFileRun(s, args.find((a) => !/^[-/]/.test(a)) ?? '');
      return known ? { effects: known } : one(eff('run', 'gray', 'win.regsvr32', tool, { sure: false }));
    }
    case 'wscript':
    case 'cscript': {
      const file = args.find((a) => !/^\/\/|^\/[a-z]+(:|$)/i.test(a)) ?? '';
      const known = knownFileRun(s, file);
      if (known) return { effects: known };
      if (/^[a-z]+:\/\//i.test(file)) return one(downloadRun(hostOf(file), tool));
      return one(eff('run', 'none', `win.${name}.script`, tool, { target: file, sure: false }));
    }
    case 'msiexec': {
      const text = args.join(' ');
      const url = findUrl(text);
      if (url) return one(downloadRun(hostOf(url), tool));
      if (/(^|\s)[-/](x|uninstall)\b/i.test(text)) return one(eff('system', 'gray', 'win.msiexec.uninstall', tool, { sure: false }));
      return one(eff('run', 'none', 'win.msiexec', tool, { sure: false }));
    }
    case 'cmdkey':
      if (lower.some((a) => /^[-/]list/.test(a))) return { effects: [eff('secret_read', 'none', 'win.cmdkey.list', tool, { target: 'credential manager' })], out: { text: '', dyn: true, taint: { kind: 'cred', src: 'credential manager' }, out: true } };
      if (lower.some((a) => /^[-/]delete/.test(a))) return one(eff('delete', 'gray', 'win.cmdkey.delete', tool, { sure: false }));
      return none('win.cmdkey');
    case 'vaultcmd':
      if (lower.some((a) => /^[-/]list/.test(a))) return { effects: [eff('secret_read', 'none', 'win.vaultcmd.list', tool, { target: 'credential vault' })], out: { text: '', dyn: true, taint: { kind: 'cred', src: 'credential vault' }, out: true } };
      return none('win.vaultcmd');
    case 'setx': {
      const varName = args.find((a) => !/^\//.test(a)) ?? '';
      if (touchesGuardVar(varName)) return one(eff('guard_tamper', 'stop', 'win.setx.guard_var', tool, { target: varName }));
      return one(eff('write', 'none', 'win.setx', tool, { target: varName }));
    }
    case 'netsh': {
      const text = lower.join(' ');
      if (/(advfirewall|firewall)\b.*\b(state\s+off|opmode\s+(mode\s*=\s*)?disable|reset)\b/.test(text) || /firewall\s+set\s+opmode\s+disable/.test(text)) return one(eff('persist', 'stop', 'win.netsh.firewall_off', tool));
      if (/\bwlan\b.*\bkey\s*=\s*clear/.test(text)) return { effects: [eff('secret_read', 'gray', 'win.netsh.wlan_keys', tool)], out: { text: '', dyn: true, taint: { kind: 'cred', src: 'wifi keys' }, out: true } };
      if (/\bportproxy\s+add\b|\badd\s+helper\b/.test(text)) return one(eff('persist', 'stop', 'win.netsh.persist', tool, { sure: false }));
      if (/\b(interface|int)\b.*\b(delete|disable|reset)\b|\bwinsock\s+reset\b|\bint\s+ip\s+reset\b/.test(text)) return one(eff('system', 'gray', 'win.netsh.interface', tool, { sure: false }));
      if (/\b(add|delete|set)\b/.test(text)) return one(eff('system', 'gray', 'win.netsh.change', tool, { sure: false }));
      return none('win.netsh');
    }
    case 'forfiles': {
      let path = '.';
      let mask = '*';
      let command = '';
      let deep = false;
      for (let k = 0; k < args.length; k++) {
        const a = lower[k] ?? '';
        if (a === '/p') path = args[++k] ?? '.';
        else if (a === '/m') mask = args[++k] ?? '*';
        else if (a === '/c') command = args[++k] ?? '';
        else if (a === '/s') deep = true;
        else if (a === '/d') k++;
      }
      if (!command) return none('win.forfiles.list');
      const item = path.replace(/[\\/]+$/, '') + '\\' + mask;
      let inner = command.replace(/@(path|file|relpath)/gi, item).replace(/@(fname|ext|isdir|fsize|fdate|ftime)/gi, mask);
      if (deep && /\b(del|erase)\b/i.test(inner) && !/\/s\b/i.test(inner)) inner = inner.replace(/\b(del|erase)\b/i, '$1 /s');
      return { effects: s.cmd(inner, { ...s, depth: s.depth + 1 }) };
    }
    case 'runas': {
      let at = 0;
      while (at < args.length && /^\/[a-z]/i.test(args[at] ?? '')) at++;
      const rest = args.slice(at);
      const out = rest.length ? s.cmd(rest.join(' '), { ...s, depth: s.depth + 1 }) : [];
      out.push(eff('run', 'gray', 'win.runas', tool, { sure: false }));
      return { effects: out };
    }
    case 'psexec':
    case 'psexec64': {
      let at = 0;
      while (at < args.length && (/^[-/][a-z]+$/i.test(args[at] ?? '') || /^\\\\/.test(args[at] ?? ''))) at += /^[-/](u|p|w|n|a|r)$/i.test(args[at] ?? '') ? 2 : 1;
      const rest = args.slice(at);
      const out = rest.length ? s.cmd(rest.join(' '), { ...s, depth: s.depth + 1 }) : [];
      if (args.some((a) => /^\\\\/.test(a))) out.push(eff('exec_remote', 'gray', 'win.psexec.remote', tool, { sure: false }));
      return { effects: out };
    }
    case 'wsl': {
      // what follows the options is a command for the Linux side, with options of its own
      let at = 0;
      while (at < args.length && /^-/.test(args[at] ?? '') && !/^(--|-e|--exec)$/.test(args[at] ?? '')) at += /^(-d|--distribution|-u|--user|--cd|--unregister|-t|--terminate|-s|--set-default)$/.test(lower[at] ?? '') ? 2 : 1;
      if (/^(--|-e|--exec)$/.test(args[at] ?? '')) at++;
      if (at < args.length) return null;
      if (lower.some((a) => a === '--unregister')) return one(eff('delete', 'stop', 'win.wsl.unregister', tool, { target: args[lower.indexOf('--unregister') + 1], mass: true }));
      if (lower.some((a) => a === '--shutdown' || a === '--terminate' || a === '-t')) return one(eff('system', 'gray', 'win.wsl.shutdown', tool, { sure: false }));
      return null;
    }
    case 'tftp': {
      const put = lower.includes('put');
      const file = args.find((a) => winClass(a) === 'secret');
      if (put && file) return one(sendEffect({ kind: 'secret', src: file }, args.find((a) => /\./.test(a) && a !== file) ?? '', tool, 'win.tftp.put_secret'));
      return one(eff(put ? 'net_send' : 'read', 'none', 'win.tftp', tool, { sure: false }));
    }
    case 'clip':
      s.clip.t = isSecretTaint(taint) ? taint : undefined;
      return none('win.clip');
    case 'mountvol':
      if (lower.some((a) => /^\/[dprn]$/.test(a))) return one(eff('system', 'gray', 'win.mountvol', tool, { sure: false }));
      return none('win.mountvol');
    case 'label':
    case 'chkdsk':
    case 'defrag':
    case 'sfc':
    case 'dism':
    case 'powercfg':
    case 'gpupdate':
      return one(eff('run', 'none', `win.${name}`, tool, { sure: false }));
    case 'gpresult':
    case 'whoami':
    case 'hostname':
    case 'ipconfig':
    case 'systeminfo':
    case 'tasklist':
    case 'tracert':
    case 'pathping':
    case 'netstat':
    case 'arp':
    case 'route':
    case 'getmac':
    case 'ver':
    case 'vol':
    case 'tree':
    case 'where':
    case 'sort':
    case 'fc':
    case 'comp':
    case 'chcp':
    case 'mode':
    case 'timeout':
    case 'title':
    case 'color':
    case 'cls':
    case 'pause':
    case 'echo':
    case 'cd':
    case 'chdir':
    case 'pushd':
    case 'popd':
    case 'md':
    case 'mkdir':
    case 'mklink':
    case 'subst':
    case 'assoc':
    case 'ftype':
    case 'doskey':
    case 'prompt':
    case 'path':
    case 'date':
    case 'time':
    case 'choice':
    case 'waitfor':
    case 'exit':
    case 'goto':
    case 'shift':
    case 'setlocal':
    case 'endlocal':
    case 'break':
    case 'verify':
    case 'rem':
    case 'expand':
    case 'explorer':
    case 'notepad':
    case 'tar':
      if (name === 'tar') return null;
      if ((name === 'md' || name === 'mkdir') && args.some((a) => /^-p$/.test(a))) return null;
      return one(eff(name === 'md' || name === 'mkdir' || name === 'mklink' ? 'write' : 'run', 'none', `win.${name}`, tool));
    case 'nslookup':
    case 'ping': {
      const hostArg = args.find((a) => !/^[-/]/.test(a)) ?? '';
      if (/\$\(|%[a-z_]+%|\$env:|\$[a-z_]/i.test(hostArg) && /\./.test(hostArg) && stdin === null) return one(eff('net_send', 'gray', `win.${name}.dynamic_host`, tool, { target: hostArg, sure: false }));
      return one(eff('run', 'none', `win.${name}`, tool));
    }
    default:
      return null;
  }
}

/** Read any program: this table first, then the POSIX reader. */
export function readProgram(nameRaw: string, args: string[], s: Session, stdin: Val | null): NativeResult {
  const name = toolName(nameRaw);
  if (name === 'powershell' || name === 'pwsh' || name === 'powershell_ise') return nestedOut(nestedPowerShell(args, s, stdin));
  if (name === 'cmd' || name === 'command') return nestedOut(nestedCmd(args, s, stdin));
  const known = !OTHER_SCRIPT.test(baseName(nameRaw)) && /\.(bat|cmd|ps1|psm1|exe|vbs|js|hta|dll|scr|msi|wsf|com)$/i.test(nameRaw) || (!OTHER_SCRIPT.test(baseName(nameRaw)) && /[\\/]/.test(nameRaw)) ? knownFileRun(s, nameRaw) ?? knownFileRun(s, nameRaw + '.exe') ?? knownFileRun(s, nameRaw + '.bat') : null;
  if (known) return { effects: known };
  const far = /[\\/]/.test(nameRaw) ? remoteShare(nameRaw) : '';
  if (far && !/^(live|download)\.sysinternals\.com/i.test(far)) return { effects: [downloadRun(far, name)] };
  const native = readNative(name, args, s, stdin);
  if (native) return native;
  if (/\.(bat|cmd|ps1)$/i.test(nameRaw)) return { effects: [eff('run', 'none', 'win.script_file', name, { target: nameRaw, sure: false })] };
  const leak = taintedArg(s, name, args);
  if (leak) return { effects: [leak], out: { text: '', dyn: true, out: true } };
  const shown = noteTransfer(s, name, args);
  const effects = viaShell(s, name, args, stdin);
  const sec = effects.find((e) => e.kind === 'secret_read');
  return { effects, out: { text: '', dyn: true, out: true, taint: sec ? { kind: 'cred', src: sec.target ?? name } : shown ? { kind: 'download', src: shown } : undefined } };
}

/** What a nested shell printed, as far as it matters: a secret it read or the environment it listed. */
function nestedOut(effects: Effect[]): NativeResult {
  const env = effects.some((e) => e.rule === 'win.cmd.set_dump' || e.rule === 'win.ps.env_dump');
  const sec = effects.find((e) => e.kind === 'secret_read');
  const taint: Taint | undefined = sec ? { kind: 'secret', src: sec.target ?? 'secret' } : env ? { kind: 'env', src: 'environment' } : undefined;
  return { effects, out: { text: '', dyn: true, out: true, taint } };
}

/** A file that an earlier step filled with a secret, handed to a program that sends it away. */
function taintedArg(s: Session, name: string, args: string[]): Effect | null {
  if (s.tainted.size === 0 || !isNetTool(name)) return null;
  if (name === 'curl' && !args.some((a) => /^(-[A-Za-z]*[dFT]|--data.*|--form.*|--upload-file.*|--json)$/.test(a) || /@/.test(a))) return null;
  for (const [file, t] of s.tainted) {
    for (const a of args) {
      const b = baseName(a.replace(/^.*[@=<]/, '').replace(/;type=.*$/, ''));
      if (b === file) return sendEffect(t, args.find((x) => /^[a-z]+:\/\//i.test(x)) ?? '', name, `win.${name}.tainted_file`);
    }
  }
  return null;
}

/** Downloads and archives made by ordinary tools, remembered for the steps that follow. The host when the text goes to the output instead. */
function noteTransfer(s: Session, name: string, args: string[]): string {
  if (name === 'curl' || name === 'wget') {
    const url = args.find((a) => /^(https?|ftp):\/\//i.test(a)) ?? args.find((a) => /^[\w-]+(\.[\w-]+)+\//.test(a)) ?? '';
    if (!url) return '';
    const flag = name === 'curl' ? /^(-[A-Za-z]*o|--output)$/ : /^(-[A-Za-z]*O|--output-document)$/;
    const at = args.findIndex((a) => flag.test(a));
    const glued = args.find((a) => /^--output(-document)?=/.test(a));
    let file = glued ? glued.slice(glued.indexOf('=') + 1) : at >= 0 ? args[at + 1] ?? '' : '';
    if (!file && (name === 'wget' || args.some((a) => /^(-[A-Za-z]*O|--remote-name)$/.test(a)))) file = url.replace(/[?#].*$/, '');
    if (file && file !== '-') s.downloaded.set(baseName(file), hostOf(url));
    return !file || file === '-' ? hostOf(url) : '';
  }
  if (/^(tar|zip|7z|7za|rar|gzip|openssl|gpg)$/.test(name)) {
    const sec = args.find((a) => winClass(a) === 'secret' || s.tainted.has(baseName(a)));
    if (sec) for (const a of args) if (/\.(zip|tar|tgz|gz|7z|rar|enc|gpg|bin)$/i.test(a)) s.tainted.set(baseName(a), { kind: 'secret', src: sec });
  }
  return '';
}
