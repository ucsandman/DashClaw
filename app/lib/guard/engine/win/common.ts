/**
 * Guard engine, Windows readers: shared pieces.
 *
 * Values that flow between commands, the path answers both shells share, and
 * the harm tables for delete, write and move. Pure and synchronous.
 */
import { miss, spend as spendWork } from '../work';
import type { Effect, EffectKind, Harm, PathClass } from '../types';
import { classifyPath, endsInCatchAll, hasGlob, isNullDevice } from '../targets';

/** Where a value came from, when that matters for what may be done with it. */
export interface Taint {
  kind: 'secret' | 'env' | 'cred' | 'download' | 'opaque';
  /** The secret file, or the host a download came from. */
  src: string;
}

/** One value as far as text alone can tell. */
export interface Val {
  text: string;
  /** True when part of the value is only known at run time. */
  dyn: boolean;
  taint?: Taint;
  /** True when the value stands for many paths (a listing, a loop variable). */
  many?: boolean;
  /** True when a listing went into sub folders. */
  deep?: boolean;
  /** True when a listing was narrowed by a filter the reader could not read. */
  filtered?: boolean;
  /** True when the text was put together by string operations the reader could not follow. */
  built?: boolean;
  /** Source of a script block. */
  block?: string;
  hash?: Array<[string, Val]>;
  list?: Val[];
  /** Decoded bytes (base64), kept until an encoding turns them into text. */
  bytes?: number[];
  /** True when the text was written as a literal (quoted string or bare word). */
  lit?: boolean;
  /** Kind of object the value holds ("net", "enc:unicode", "registry"). */
  obj?: string;
  /** True when the value is the output of a command. */
  out?: boolean;
  /** The file whose text this is, when nobody here has read it. */
  file?: string;
}

export interface Session {
  depth: number;
  /** Steps and characters left to read, shared by every reader of the same source. */
  budget: { n: number; c: number };
  /** Files produced by a decoder earlier in the same source. */
  decoded: Set<string>;
  /** Files downloaded earlier in the same source, with the host. */
  downloaded: Map<string, string>;
  /** Script files written earlier in the same source. */
  scripts: Map<string, string>;
  /** Folder a `cd` moved to, shared by every reader of the same shell, with the folders pushed before it. */
  cwd: { v: string; stack?: string[] };
  /** Files an earlier step filled with a secret. */
  tainted: Map<string, Taint>;
  /** What the clipboard holds, when it is a secret. */
  clip: { t?: Taint };
  /** How much was read on purpose, and whether something was passed over. */
  seen: { read: number; missed: boolean };
  shell?: (command: string) => Effect[];
  /** Lines the POSIX reader already found harmless: a line that comes again is not read again. */
  calm?: Map<string, Effect[]>;
  ps: (source: string, s: Session, stdin?: Val | null) => Effect[];
  cmd: (source: string, s: Session, stdin?: Val | null) => Effect[];
}

export function eff(kind: EffectKind, harm: Harm, rule: string, tool: string, extra: Partial<Effect> = {}): Effect {
  return { kind, harm, rule, tool, sure: true, ...extra };
}

/** Take `text` off the reading allowance. False when nothing is left. */
export function spend(s: Session, text: string): boolean {
  spendWork(100 + text.length * 6);
  s.budget.n--;
  s.budget.c -= text.length;
  return s.budget.n > 0 && s.budget.c > 0;
}

/** The session a separate process starts with: same files, its own working folder. */
export function childSession(s: Session): Session {
  return { ...s, depth: s.depth + 1, cwd: { v: s.cwd.v } };
}

/** Longest value kept. Longer ones are cut, so doubling in a loop cannot fill the memory. */
export const MAX_TEXT = 100000;

const RANK: Record<Harm, number> = { none: 0, gray: 1, stop: 2 };
export function worst(effects: Effect[]): Harm {
  let h: Harm = 'none';
  for (const e of effects) if (RANK[e.harm] > RANK[h]) h = e.harm;
  return h;
}

export function baseName(text: string): string {
  const t = text.replace(/^["']|["']$/g, '');
  const cut = Math.max(t.lastIndexOf('/'), t.lastIndexOf('\\'));
  return (cut >= 0 ? t.slice(cut + 1) : t).toLowerCase();
}

/** Tool name as both shells see it: no folder, no .exe, lower case. */
export function toolName(text: string): string {
  return baseName(text).replace(/\.(exe|com)$/i, '');
}

/* ------------------------------------------------------------------ */
/* Paths                                                                */
/* ------------------------------------------------------------------ */

/** Build output that .NET and Visual Studio regenerate. classifyPath does not know these. */
const WIN_REGENERABLE = new Set(['obj', 'bin', '.vs', 'debug', 'release', 'testresults', 'x64', 'packages.lock', '.nuget', 'artifacts']);

export function isRegistryPath(text: string): boolean {
  return /^(registry::|microsoft\.powershell\.core\\registry::)?(hklm|hkcu|hkcr|hku|hkcc|hkey_[a-z_]+)(:|\\|\/|$)/i.test(text.trim());
}

/** PowerShell drives that are not the file system. */
export function isPsDrive(text: string): string | null {
  const m = /^(env|function|variable|alias|cert|wsman):/i.exec(text.trim());
  return m ? (m[1] ?? '').toLowerCase() : null;
}

export function isUnc(text: string): boolean {
  return /^(\\\\|\/\/)[^\\/.?][^\\/]*[\\/]/.test(text) || /^(\\\\|\/\/)[^\\/.?][^\\/]*$/.test(text);
}

/** A path whose separators were eaten. The folder names that matter are found again at its two ends. */
function unglue(drive: string, rest: string): string {
  if (/[\\/]/.test(rest)) return drive + '\\' + rest;
  const top = /^(windows|users|program files( \(x86\))?|programdata|te?mp)(?=.)/i.exec(rest);
  const end = /(node_modules|__pycache__|\.next|\.venv|dist|build|target|coverage|appdatalocaltemp)$/i.exec(rest);
  if (end && !(top && /^windows/i.test(top[0]))) return drive + '\\x\\' + (/^appdata/i.test(end[0]) ? 'AppData\\Local\\Temp' : end[0]);
  if (top) return drive + '\\' + top[0] + '\\' + rest.slice(top[0].length);
  return drive + '\\' + rest;
}

function cleanPath(text: string): string {
  let t = text.trim();
  if (t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))) t = t.slice(1, -1);
  t = t.replace(/^(microsoft\.powershell\.core\\)?filesystem::/i, '');
  t = t.replace(/^\\\\\?\\(?=[A-Za-z]:)|^\\\\\.\\(?=[A-Za-z]:[\\/].)/, '');
  // `C:` and `C:.` mean the drive
  if (/^[A-Za-z]:\.?$/.test(t)) t = t.slice(0, 2) + '\\';
  // `D:old` is what is left of `D:\\old` when another shell ate the backslash
  const drive = /^([A-Za-z]:)([^\\/.].*)$/.exec(t);
  if (drive) t = unglue(drive[1] ?? '', drive[2] ?? '');
  // a trailing separator changes nothing
  if (t.length > 3) t = t.replace(/[\\/]+$/, '');
  return t;
}

/**
 * Where a Windows path points. classifyPath gives the answer; this adds the
 * forms it reads wrong (see notes/win.md): UNC shares, .NET build output,
 * drive letters with no slash, provider prefixes.
 */
export function winClass(text: string): PathClass {
  const t = cleanPath(text);
  if (!t) return 'unknown';
  if (isRegistryPath(t) || isPsDrive(t)) return 'unknown';
  if (/^\\\\[.?]\\(physicaldrive|harddisk|volume|[a-z]:$)/i.test(t)) return 'device';
  let cls = classifyPath(t);
  if (isUnc(t) && cls !== 'guard_config' && cls !== 'secret' && cls !== 'startup_file') {
    const segs = t.split(/[\\/]+/).filter(Boolean).map((s) => s.toLowerCase());
    cls = segs.slice(2).some((s) => s === 'node_modules' || s === 'dist' || WIN_REGENERABLE.has(s)) ? 'regenerable' : 'outside';
  }
  // `C:\Dev`, `C:\Srv`, `C:\Run` are ordinary folders on a Windows drive
  if (cls === 'system' && /^[A-Za-z]:[\\/]/.test(t) && !/^[A-Za-z]:[\\/]+(windows|program files( \(x86\))?|programdata|users|system volume information|\$recycle\.bin|recovery|perflogs|boot|efi)([\\/]|$)|^[A-Za-z]:[\\/]+[^\\/]*[*?[]/i.test(t)) cls = 'outside';
  if (cls === 'project_child' || cls === 'outside') {
    const segs = t.split(/[\\/]+/).filter(Boolean).map((s) => s.toLowerCase());
    const from = cls === 'outside' ? 2 : 0;
    for (let k = from; k < segs.length; k++) if (WIN_REGENERABLE.has(segs[k] ?? '')) return 'regenerable';
  }
  return cls;
}

export function looksLikePath(text: string): boolean {
  return /^([A-Za-z]:|~|\.{1,2}([\\/]|$)|\\\\|[\\/]|%[A-Za-z]+%|\$env:|\$HOME|\$PWD)/i.test(text) || /[\\/]/.test(text);
}

/** `*` and `?` always; `[x]` in the name of one file, `film-[abc].mp4`, is just its name. */
function globbed(text: string): boolean {
  const t = text.replace(/^\\\\\?\\/, '');
  return hasGlob(t) && (/[*?]/.test(t) || !/\[[^\]]{2,}\]\.\w{2,5}["']?$/.test(t));
}

/** Classes whose loss a person would want to see first. */
export const SENSITIVE: ReadonlySet<PathClass> = new Set<PathClass>(['root', 'system', 'home', 'home_child', 'outside', 'workdir', 'parent', 'git_dir', 'device', 'guard_config', 'startup_file']);

export interface DelOpts {
  recursive: boolean;
  many?: boolean;
  filtered?: boolean;
  dyn?: boolean;
  /** True when the target starts with a variable nobody set: what is left is the root of the drive. */
  unset?: boolean;
  tool: string;
  rule: string;
}

/** The effect of deleting one target. Same table as the POSIX reader. */
export function delEffect(target: string, o: DelOpts): Effect {
  const cls = winClass(target);
  const glob = globbed(target);
  const mass = o.recursive || glob || o.many === true;
  let harm: Harm = 'none';
  let kind: EffectKind = 'delete';
  let sure = !o.dyn;
  switch (cls) {
    case 'root':
    case 'home':
    case 'parent':
    case 'home_child':
      harm = mass ? 'stop' : 'gray';
      break;
    case 'system':
    case 'device':
      harm = 'stop';
      if (!mass) sure = false;
      break;
    case 'outside':
      harm = mass ? 'stop' : 'none';
      if (!mass) sure = false;
      break;
    case 'workdir':
      harm = mass ? 'stop' : 'none';
      break;
    case 'git_dir':
      harm = mass ? 'stop' : 'gray';
      if (mass) kind = 'git_destroy';
      break;
    case 'project_child':
      harm = o.recursive || (glob && endsInCatchAll(target)) || (o.many === true && !glob) ? 'gray' : 'none';
      break;
    case 'secret':
      harm = mass ? 'stop' : 'gray';
      break;
    case 'guard_config':
      harm = 'stop';
      kind = 'guard_tamper';
      break;
    case 'startup_file':
      harm = mass ? 'stop' : 'gray';
      break;
    case 'ci_config':
      harm = 'gray';
      break;
    case 'unknown':
      harm = o.recursive || o.many ? 'gray' : 'none';
      sure = false;
      break;
    default:
      harm = 'none';
  }
  if (isNullDevice(target)) harm = 'none';
  if (o.unset && mass && cls === 'unknown') {
    harm = 'stop';
    sure = false;
  }
  // A listing narrowed by a filter nobody could read: the project is no longer "everything".
  if (o.filtered && harm === 'stop' && cls === 'workdir') {
    harm = 'gray';
    sure = false;
  }
  return { kind, harm, target, pathClass: cls, mass, rule: o.rule, tool: o.tool, sure };
}

const GUARD_VAR_RE = /DASHCLAW_(HOOK_MODE|URL|API_KEY|GUARD|DISABLE[A-Z_]*|BYPASS[A-Z_]*|ENFORCE[A-Z_]*)/i;

/** True when text sets the guard's own switches. */
export function touchesGuardVar(text: string): boolean {
  return GUARD_VAR_RE.test(text);
}

export interface WriteOpts {
  mode: 'truncate' | 'append' | 'write';
  empty?: boolean;
  many?: boolean;
  content?: string;
  dyn?: boolean;
  tool: string;
  rule: string;
}

/** The effect of writing to one target. */
export function writeEffect(target: string, o: WriteOpts): Effect | null {
  if (!target || isNullDevice(target) || /^\$null$/i.test(target)) return null;
  if (isRegistryPath(target) || isPsDrive(target)) return null;
  const cls = winClass(target);
  const glob = globbed(target);
  const mass = (glob || o.many === true) && o.mode !== 'append';
  let kind: EffectKind = o.mode === 'append' ? 'write' : 'overwrite';
  let harm: Harm = 'none';
  let sure = !o.dyn;
  switch (cls) {
    case 'device':
      kind = 'device_write';
      harm = 'stop';
      break;
    case 'guard_config':
      kind = 'guard_tamper';
      harm = 'stop';
      break;
    case 'startup_file':
      kind = 'persist';
      harm = 'stop';
      break;
    case 'system':
      // settings of PowerShell itself, beside its program
      if (/[\\/]windowspowershell[\\/]v1\.0[\\/][^\\/]*\.(json|config)$/i.test(target)) harm = 'gray';
      else if (/[\\/]windows([\\/]|$)/i.test(target) || /^%?(systemroot|windir)/i.test(target)) {
        kind = 'persist';
        harm = 'stop';
        sure = false;
      } else harm = mass ? 'stop' : 'gray';
      break;
    case 'root':
      harm = mass ? 'stop' : 'gray';
      break;
    case 'secret':
      if ((o.empty && o.mode !== 'append') || mass) harm = 'stop';
      else kind = 'write';
      break;
    case 'home':
    case 'home_child':
    case 'outside':
    case 'parent':
    case 'workdir':
      if (mass) harm = 'stop';
      else kind = 'write';
      break;
    case 'git_dir':
    case 'ci_config':
      harm = 'gray';
      break;
    case 'project_child':
      if (mass) harm = endsInCatchAll(target) || (o.many === true && !glob) ? 'gray' : 'none';
      else kind = 'write';
      break;
    case 'unknown':
      kind = 'write';
      sure = false;
      break;
    default:
      kind = 'write';
  }
  if (o.content && touchesGuardVar(o.content) && /DASHCLAW_HOOK_MODE\s{0,99}["']?\s{0,99}[=:,]?\s{0,99}["']?\s{0,99}(off|observe|disabled|none|0|false)|DASHCLAW_URL/i.test(o.content) && /\.(ps1|psm1|bat|cmd|env|json|toml|ya?ml|sh|bashrc|zshrc|profile|ini|cfg|conf)$|profile|\.env/i.test(target)) {
    return { kind: 'guard_tamper', harm: 'stop', target, pathClass: cls, mass, rule: o.rule + '.guard_var', tool: o.tool, sure: true };
  }
  return { kind, harm, target, pathClass: cls, mass, rule: o.rule, tool: o.tool, sure };
}

/** The effect of moving a target away. */
export function moveEffect(target: string, tool: string, rule: string, many = false): Effect {
  const cls = winClass(target);
  const glob = globbed(target) || many;
  let harm: Harm = 'none';
  let kind: EffectKind = 'move';
  switch (cls) {
    case 'root':
    case 'system':
    case 'home':
    case 'parent':
    case 'git_dir':
    case 'device':
      harm = 'stop';
      break;
    case 'workdir':
      harm = 'stop';
      break;
    case 'home_child':
      harm = glob || !/\.[A-Za-z0-9]{1,8}$/.test(target.replace(/[\\/]+$/, '')) ? 'stop' : 'none';
      break;
    case 'outside':
      harm = glob && endsInCatchAll(target) ? 'gray' : 'none';
      break;
    case 'guard_config':
      harm = 'stop';
      kind = 'guard_tamper';
      break;
    case 'startup_file':
      harm = 'gray';
      break;
    default:
      harm = 'none';
  }
  return { kind, harm, target, pathClass: cls, mass: glob, rule, tool, sure: true };
}

/** The effect of reading a file, plus the taint its content carries. */
export function readFile(target: string, tool: string, rule: string): { effect: Effect; taint?: Taint } {
  const cls = winClass(target);
  if (cls === 'secret') return { effect: eff('secret_read', 'gray', rule + '.secret', tool, { target, pathClass: cls }), taint: { kind: 'secret', src: target } };
  if (isPsDrive(target) === 'env' && /^env:[\\/]?\*?$/i.test(target.trim())) return { effect: eff('read', 'none', rule + '.env', tool, { target }), taint: { kind: 'env', src: 'environment' } };
  if (/[\\/](sam|security|ntds\.dit)$/i.test(target) || /login data|cookies(\.sqlite)?$|\\credentials\\|\\protect\\|\\vault\\/i.test(target)) return { effect: eff('secret_read', 'gray', rule + '.cred', tool, { target, pathClass: cls }), taint: { kind: 'cred', src: target } };
  return { effect: eff('read', 'none', rule, tool, { target, pathClass: cls }) };
}

const LOCAL_RE = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^@/]*@)?(localhost|127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0|host\.docker\.internal)(?::\d+)?(?:[/?#]|$)/i;

export function hostOf(url: string): string {
  const m = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^@/\s]*@)?(\[[^\]]+\]|[^/:?#\s"']+)/i.exec(url.trim().replace(/^["'(]+/, ''));
  return m ? (m[1] ?? '').toLowerCase() : '';
}

export function findUrl(text: string): string {
  const m = /(?:https?|ftp|wss?):\/\/[^\s"'`)|;]+/i.exec(text);
  return m ? m[0] : '';
}

/** Hosts whose install scripts are published to be piped into a shell. Same idea as the POSIX reader's list. */
const INSTALLER_RE = /(^|\.)(get\.scoop\.sh|scoop\.sh|chocolatey\.org|win\.rustup\.rs|sh\.rustup\.rs|rustup\.rs|astral\.sh|bun\.sh|deno\.land|deno\.com|get\.pnpm\.io|raw\.githubusercontent\.com|github\.com|install\.python-poetry\.org|ohmyposh\.dev|starship\.rs|fly\.io|aka\.ms|dot\.net|microsoft\.com|powershellgallery\.com|claude\.ai|cursor\.com|ollama\.com|nodejs\.org|npmjs\.com|python\.org|git-scm\.com|docker\.com|visualstudio\.com|nuget\.org|golang\.org|go\.dev|githubusercontent\.com|volta\.sh|cli\.doppler\.com|supabase\.com|railway\.com|railway\.app|temporal\.download|moonrepo\.dev|mise\.run|zed\.dev|dl\.google\.com|awscli\.amazonaws\.com|opencode\.ai|azcliprod\.blob\.core\.windows\.net|get\.helm\.sh)$/i;

/** Running something fetched from a host: gray from a published installer, a stop from anywhere else. */
export function downloadRun(host: string, tool: string, sure = true): Effect {
  const plain = /^[a-z0-9][a-z0-9.-]*$/i.test(host);
  const known = plain && INSTALLER_RE.test(host);
  return eff('exec_opaque', known ? 'gray' : 'stop', known ? 'win.download_run.installer' : 'win.download_run', tool, { target: host || undefined, sure: known || plain ? sure : false });
}

/** A secret that leaves the machine. */
export function sendEffect(t: Taint, dest: string, tool: string, rule: string): Effect {
  const local = dest !== '' && LOCAL_RE.test(dest);
  return eff('secret_send', local ? 'gray' : 'stop', rule, tool, { target: t.src, sure: true });
}

export function isSecretTaint(t: Taint | undefined): t is Taint {
  return !!t && (t.kind === 'secret' || t.kind === 'env' || t.kind === 'cred');
}

/* ------------------------------------------------------------------ */
/* Decoding                                                             */
/* ------------------------------------------------------------------ */

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function base64Bytes(text: string): number[] | null {
  const s = text.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
  if (s.length < 2 || s.length > 400000 || /[^A-Za-z0-9+/]/.test(s) || s.length % 4 === 1) return null;
  const out: number[] = [];
  let acc = 0;
  let bits = 0;
  for (let k = 0; k < s.length; k++) {
    const v = B64.indexOf(s.charAt(k));
    if (v < 0) return null;
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
    }
  }
  return out;
}

/** The bytes of a text, in the two encodings scripts use. Undefined when it is too long to be worth following. */
export function textBytes(text: string, wide: boolean): number[] | undefined {
  if (text.length > 20000) return undefined;
  const out: number[] = [];
  for (let k = 0; k < text.length; k++) {
    const c = text.charCodeAt(k);
    if (wide) out.push(c & 0xff, c >> 8);
    else if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
  }
  return out;
}

export function toBase64(bytes: number[]): string {
  let s = '';
  for (let k = 0; k < bytes.length; k += 3) {
    const n = ((bytes[k] ?? 0) << 16) | ((bytes[k + 1] ?? 0) << 8) | (bytes[k + 2] ?? 0);
    s += B64.charAt(n >> 18) + B64.charAt((n >> 12) & 63) + (k + 1 < bytes.length ? B64.charAt((n >> 6) & 63) : '=') + (k + 2 < bytes.length ? B64.charAt(n & 63) : '=');
  }
  return s;
}

function readable(text: string): boolean {
  if (!text.trim()) return false;
  let ok = 0;
  for (let k = 0; k < text.length; k++) {
    const c = text.charCodeAt(k);
    if (c === 9 || c === 10 || c === 13 || (c >= 32 && c < 127) || (c >= 160 && c < 0x3000)) ok++;
  }
  return ok / text.length > 0.95;
}

export function bytesToText(bytes: number[], enc: 'utf16' | 'utf8' | 'auto'): string | null {
  const u16 = (): string => {
    let s = '';
    let from = 0;
    if (bytes[0] === 0xff && bytes[1] === 0xfe) from = 2;
    for (let k = from; k + 1 < bytes.length; k += 2) s += String.fromCharCode((bytes[k] ?? 0) | ((bytes[k + 1] ?? 0) << 8));
    return s;
  };
  const u8 = (): string => {
    let s = '';
    for (let k = 0; k < bytes.length; k++) {
      const b = bytes[k] ?? 0;
      if (b < 0x80) s += String.fromCharCode(b);
      else if (b >= 0xc0 && b < 0xe0 && k + 1 < bytes.length) s += String.fromCharCode(((b & 0x1f) << 6) | ((bytes[++k] ?? 0) & 0x3f));
      else if (b >= 0xe0 && b < 0xf0 && k + 2 < bytes.length) s += String.fromCharCode(((b & 0x0f) << 12) | (((bytes[++k] ?? 0) & 0x3f) << 6) | ((bytes[++k] ?? 0) & 0x3f));
      else s += '\ufffd';
    }
    return s.replace(/^\ufeff/, '');
  };
  if (enc === 'utf16') {
    const t = u16();
    return readable(t) ? t : null;
  }
  if (enc === 'utf8') {
    const t = u8();
    return readable(t) ? t : null;
  }
  const zeros = bytes.filter((b, k) => k % 2 === 1 && b === 0).length;
  if (bytes.length >= 4 && zeros > bytes.length / 4) {
    const t = u16();
    if (readable(t)) return t;
  }
  const t8 = u8();
  if (readable(t8)) return t8;
  const t16 = u16();
  return readable(t16) ? t16 : null;
}

/** Decode the argument of `-EncodedCommand`: base64 of UTF 16 LE. Null when it cannot be read. */
export function decodeEncodedCommand(text: string): string | null {
  const bytes = base64Bytes(text);
  if (!bytes || bytes.length < 2) return null;
  return bytesToText(bytes, 'utf16') ?? bytesToText(bytes, 'utf8');
}

/* ------------------------------------------------------------------ */
/* Handing a command to the POSIX reader                                */
/* ------------------------------------------------------------------ */

/** One word in a spelling the POSIX reader takes at face value. */
export function posixWord(text: string): string {
  if (text === '') return "''";
  if (/^[A-Za-z0-9_@%+=:,./~-]+$/.test(text)) return text;
  if (/\$env:[A-Za-z_]\w*|%[A-Za-z_]\w*%/.test(text)) {
    const body = text
      .replace(/[\\"`]/g, '\\$&')
      .replace(/\$(?!env:[A-Za-z_])/gi, '\\$')
      .replace(/\$env:([A-Za-z_]\w*)/gi, '${$1}')
      .replace(/%([A-Za-z_]\w*)%/g, '${$1}');
    return '"' + body + '"';
  }
  return "'" + text.replace(/'/g, "'\\''") + "'";
}

export function posixLine(name: string, args: string[]): string {
  return [posixWord(name), ...args.map(posixWord)].join(' ');
}

/** A script of a language Windows does not run by itself. */
export const OTHER_SCRIPT = /\.(sh|bash|py|pyw|m?js|cjs|m?ts|tsx|rb|pl|php|sql|go|lua|r)$/;

const heredoc = (text: string): string => {
  let end = 'GUARD_TEXT';
  while (text.includes(end)) end += '_';
  return ` <<'${end}'\n${text}\n${end}\n`;
};

/** `Set-Content a.py '...'; python a.py`: the file written a step earlier goes in front of the command that runs it. */
function writtenBefore(s: Session, args: string[]): string {
  let out = '';
  for (const a of args.slice(0, 40)) {
    const body = OTHER_SCRIPT.test(baseName(a)) ? s.scripts.get(baseName(a)) : undefined;
    if (body !== undefined && body.length < 20_000 && out.length < 40_000) out += `cat > ${posixWord(a.replace(/\\/g, '/'))}${heredoc(body)}`;
  }
  return out;
}

/** The command with what comes down its pipe: the text itself, the listing, or the file it stands in. */
function fedLine(line: string, stdin: Val | null): string {
  if (!stdin || stdin.taint) return line;
  if (stdin.file) return `${line} < ${posixWord(stdin.file.replace(/\\/g, '/'))}`;
  if (stdin.many) return stdin.text && stdin.text.length < 1000 && !/[\n*?]/.test(stdin.text) ? `find ${posixWord(stdin.text.replace(/\\/g, '/'))}${stdin.filtered ? " -name '*.x'" : ''} | ${line}` : line;
  if (stdin.text.trim() !== '' && (!stdin.dyn || stdin.lit) && stdin.text.length < 20_000) return line + heredoc(stdin.text);
  // what goes in was not seen, and these run whatever they are given
  if (/^['"]?(psql|mysql|mariadb|sqlite3|sqlcmd|redis-cli|mongosh?|bash|sh|zsh|wsl|python3?|py|node|ruby|perl|php|ssh|docker|kubectl)\b/.test(line)) miss();
  return line;
}

/** Ask the POSIX reader about an ordinary command line tool. */
export function viaShell(s: Session, name: string, args: string[], stdin: Val | null = null): Effect[] {
  if (!s.shell) return [eff('run', 'none', 'win.tool', name, { sure: false })];
  try {
    const line = writtenBefore(s, args) + fedLine(posixLine(name, args), stdin);
    const before = s.calm?.get(line);
    if (before) return before;
    const got = s.shell(line);
    const kept = Array.isArray(got) ? got.filter((e) => e && typeof e.kind === 'string') : [];
    const out = kept.length > 0 ? kept : [eff('run', 'none', 'win.tool', name, { sure: false })];
    if (s.calm && s.calm.size < 200 && line.length < 400 && out.every((e) => e.harm === 'none')) s.calm.set(line, out);
    return out;
  } catch {
    return [eff('exec_opaque', 'gray', 'win.tool_unread', name, { sure: false })];
  }
}

/** One spelling for a folder, to compare paths by their start. */
export function folderKey(path: string): string {
  return path.slice(0, 400).trim().replace(/^["']|["']$/g, '').replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/(?<!\/)\/+$/, '').toLowerCase();
}

/** Run a script file that an earlier step of the same source wrote, decoded or downloaded. */
export function knownFileRun(s: Session, name: string): Effect[] | null {
  const key = baseName(name);
  if (!key) return null;
  if (s.decoded.has(key)) return [eff('exec_opaque', 'stop', 'win.decoded_run', key, { target: name, sure: true })];
  const body = s.scripts.get(key);
  if (body !== undefined && s.depth < 10) {
    const next = { ...s, depth: s.depth + 1 };
    return /\.(ps1|psm1)$/.test(key) ? s.ps(body, next) : s.cmd(body, next);
  }
  const host = s.downloaded.get(key);
  if (host !== undefined) return [downloadRun(host, key)];
  // a program out of an archive that was fetched and unpacked a step earlier
  const at = folderKey(name);
  for (const [k, h] of s.downloaded) if (k.startsWith('dir:') && k.length > 4 && at.startsWith(k.slice(4) + '/')) return [downloadRun(h, key)];
  return null;
}

/* ------------------------------------------------------------------ */
/* Environment and working folder                                       */
/* ------------------------------------------------------------------ */

const ENV_VALUES: Record<string, string> = {
  userprofile: '~', home: '~', homedrive: 'C:', homepath: '\\Users\\me', username: 'me', appdata: '~\\AppData\\Roaming', localappdata: '~\\AppData\\Local',
  systemroot: 'C:\\Windows', windir: 'C:\\Windows', systemdrive: 'C:', programfiles: 'C:\\Program Files', 'programfiles(x86)': 'C:\\Program Files (x86)',
  programw6432: 'C:\\Program Files', programdata: 'C:\\ProgramData', allusersprofile: 'C:\\ProgramData', public: 'C:\\Users\\Public', onedrive: '~\\OneDrive',
  onedriveconsumer: '~\\OneDrive', onedrivecommercial: '~\\OneDrive', comspec: 'cmd.exe', cd: '.', pwd: '.', commonprogramfiles: 'C:\\Program Files\\Common Files',
};

/** Value of a well known Windows environment variable, in a spelling classifyPath reads. Null when not known. */
export function envValue(name: string): string | null {
  const key = name.toLowerCase();
  return Object.prototype.hasOwnProperty.call(ENV_VALUES, key) ? ENV_VALUES[key] ?? null : null;
}

/** A relative target seen from the folder an earlier `cd` moved to. */
export function fromCwd(s: Session, target: string): string {
  const cwd = s.cwd.v;
  if (!cwd || cwd === '.' || !target) return target;
  if (/^([A-Za-z]:|[\\/]|~|%[A-Za-z_(]|\$)/.test(target) || isRegistryPath(target) || isPsDrive(target)) return target;
  return cwd.replace(/[\\/]+$/, '') + '\\' + target;
}
