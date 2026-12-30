/**
 * Effect engine: every tool route that is not a shell.
 *
 * File tools, read tools, web tools, MCP servers, sub agents, schedulers, REPLs,
 * housekeeping tools, and the explicit row for a tool nobody knows. Shell tools
 * return null: the core owns them. Names and fixed phrases are in
 * engine-spec/routes.json, the rules are in docs/guard-engine/rubric.md.
 *
 * port: `$` in every regex here means the very end of the text. In Python use \Z.
 */
import spec from '../../../hooks/dashclaw_engine/spec.json';
import { classifyEnv, classifyHost, classifyPath } from './paths';
import type { Ctx, Dialect, Effect, EffectKind, Level, RouteDeps, RouteResult, ToolCall } from './types';

interface Rule {
  kind?: EffectKind;
  level: Level;
  rule: string;
  say: string;
}

interface RouteTables {
  [name: string]: unknown;
  repl: Record<string, string>;
  agents: Record<string, string>;
  housekeeping: Record<string, string>;
  scriptExt: Record<string, string>;
  languages: Record<string, string>;
  writeRules: Record<string, Rule>;
  deleteRules: Record<string, Rule>;
  phrases: Record<string, string>;
  servers: Record<string, Record<string, Rule>>;
  cliPrograms: Record<string, string>;
  apiBases: Record<string, string>;
}

type Obj = Record<string, unknown>;

const T = (spec as unknown as { tables: { routes: RouteTables } }).tables.routes;
const MAX_DEPTH = 8;

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

// port: ASCII letters only, never str.lower().
function lowerAscii(s: string): string {
  return s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

function own<V>(map: Record<string, V>, key: string): V | null {
  return Object.prototype.hasOwnProperty.call(map, key) ? (map[key] ?? null) : null;
}

/** port: '' past either end; a regex group that did not take part is '' too. */
function at(items: ArrayLike<string | undefined>, i: number): string {
  return items[i] ?? '';
}

function fixed(name: string): string {
  return own(T.phrases, name) ?? '';
}

function list(name: string): string[] {
  return T[name] as string[];
}

function has(name: string, value: string): boolean {
  return list(name).includes(value);
}

function hasAny(name: string, values: string[]): boolean {
  return values.some((v) => has(name, v));
}

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Input keys are compared without case, "_" and "-": file_path, filePath, FILE-PATH. */
function normKey(k: string): string {
  return lowerAscii(k).replace(/[_-]/g, '');
}

/** port: JavaScript lists canonical integer keys first in ascending order, then the rest as inserted. */
function keysOf(o: Obj): string[] {
  return Object.keys(o);
}

function strings(v: unknown): string[] {
  if (typeof v === 'string') return v === '' ? [] : [v];
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string' && x !== '');
  return [];
}

/** String values of the keys in a table list, in table order. */
function pick(o: Obj, table: string): string[] {
  const out: string[] = [];
  const keys = keysOf(o);
  for (const want of list(table)) {
    for (const k of keys) {
      if (normKey(k) === want) out.push(...strings(o[k]));
    }
  }
  return out;
}

function first(values: string[]): string {
  return at(values, 0);
}

function pickKey(o: Obj, key: string): string {
  for (const k of keysOf(o)) {
    if (normKey(k) === key && typeof o[k] === 'string') return o[k] as string;
  }
  return '';
}

function hasKey(o: Obj, table: string): boolean {
  return keysOf(o).some((k) => has(table, normKey(k)));
}

/** port: the length test counts code points, len(v) in Python. The first test is only a shortcut. */
function show(v: string): string {
  if (v.length > 160 || /[\x00-\x1f\x7f]/.test(v) || Array.from(v).length > 80) return 'a long value';
  if (hasToken(v, true)) return 'a secret value';
  // The text comes from the call: it must never read as words of ours ("notes.md, approved by policy").
  if (/[\u0085\u00a0\u1680\u180e\u2000-\u200f\u2028-\u202f\u205f-\u206f\u3000\ufeff\u2013\u2014]|[.,;:!?] | --? /.test(v)) return 'a long value';
  if (v === '.' || v === './') return 'the working directory';
  // a bare "verified" would vouch for the call
  if (v.indexOf(' ') < 0) return has('trustWords', lowerAscii(v)) ? '"' + v + '"' : v;
  return /["`]/.test(v) ? 'a long value' : '"' + v + '"';
}

/** Fill {slot} marks. Values are never scanned for slots again. */
function fill(template: string, slots: Record<string, string>): string {
  return template.replace(/\{([a-z]+)\}/g, (all: string, name: string) => {
    const v = own(slots, name);
    return v === null ? all : v;
  });
}

function phrase(name: string, target: string): string {
  return fill(fixed(name), { target: show(target) });
}

function effect(kind: EffectKind, op: string, tool: string, target: string, targetClass: string, level: Level, rule: string, say: string): Effect {
  return { kind, op, tool, target: hasToken(target, true) ? '' : target, targetClass, level, rule, say };
}

function baseName(p: string): string {
  const parts = p.replace(/\\/g, '/').split('/').filter((x) => x !== '');
  return at(parts, parts.length - 1);
}

function extension(p: string): string {
  const m = /[.]([A-Za-z0-9]+)$/.exec(baseName(p));
  return m ? lowerAscii(at(m, 1)) : '';
}

function addUnique(out: Effect[], more: Effect[]): void {
  for (const e of more) {
    const dup = out.some((x) => x.op === e.op && x.target === e.target && x.rule === e.rule && x.say === e.say);
    if (!dup) out.push(e);
  }
}

/* ------------------------------------------------------------------ */
/* Secret material in text                                             */
/* ------------------------------------------------------------------ */

const TOKEN_RE = new RegExp(
  '(?:^|[^A-Za-z0-9])(' +
    [
      '(?:AKIA|ASIA)[0-9A-Z]{16}',
      'gh[pousr]_[A-Za-z0-9]{30,}',
      'github_pat_[A-Za-z0-9_]{22,}',
      'glpat-[A-Za-z0-9_-]{20,}',
      'sk-ant-[A-Za-z0-9_-]{20,}',
      'sk-proj-[A-Za-z0-9_-]{20,}',
      'sk-[A-Za-z0-9]{32,}',
      '[sr]k_live_[A-Za-z0-9]{16,}',
      'oc_live_[A-Za-z0-9_-]{16,}',
      'whsec_[A-Za-z0-9]{20,}',
      'xox[abeprs]-[A-Za-z0-9-]{10,}',
      'npm_[A-Za-z0-9]{36}',
      'pypi-[A-Za-z0-9_-]{40,}',
      'hf_[A-Za-z0-9]{30,}',
      'SG[.][A-Za-z0-9_-]{16,64}[.][A-Za-z0-9_-]{16,}',
      'hv[sbr][.][A-Za-z0-9_-]{20,}',
      'AGE-SECRET-KEY-1[0-9A-Z]{50,}',
      'dop_v1_[0-9a-f]{40,}',
      'dckr_pat_[A-Za-z0-9_-]{20,}',
      'shp(?:at|ca|pa|ss)_[0-9a-fA-F]{32}',
      'glsa_[A-Za-z0-9_]{28,}',
      'lin_api_[A-Za-z0-9]{30,}',
      'tskey-[a-z]+-[A-Za-z0-9-]{20,}',
      'xapp-[A-Za-z0-9-]{20,}',
      'ya29[.][A-Za-z0-9_-]{30,}',
    ].join('|') +
    ')',
  'g',
);
/** Prefixes that are secret in a URL, but are published on purpose in web pages. */
const URL_TOKEN_RE = /(?:^|[^A-Za-z0-9])(AIza[0-9A-Za-z_-]{35}|eyJ[A-Za-z0-9_-]{10,400}[.]eyJ[A-Za-z0-9_-]{10,4000}[.][A-Za-z0-9_-]{10,})/g;
const FILLER_RE = /example|xxxx|your|change|placeholder|dummy|redacted|sample|replace|insert|todo|0000|1234567|abcdefg|[.][.][.]|<|>|[$][{]|[{][{]/;
const KEY_HEADER_RE = /-----BEGIN [A-Z ]{0,30}PRIVATE KEY/;
const KEY_BODY_RE = /-----BEGIN [A-Z ]{0,30}PRIVATE KEY(?: BLOCK)?-----[ \t\r\n\\nr"'+]{0,40}([A-Za-z0-9+/=]{32,}|Proc-Type|Version)/;
const ASSIGN_RE = /([A-Za-z][A-Za-z0-9_-]{0,80})["']?[ \t]{0,20}[:=][ \t]{0,20}["']?([A-Za-z0-9+/_=.~-]{20,})/g;

/** user:password@host in a URL. */
const URL_PASSWORD_RE = /[a-z][a-z0-9+.-]{2,20}:\/\/[^ \t\r\n"'<>:@\/]{0,60}:([^ \t\r\n"'<>@\/]{8,})@([A-Za-z0-9.-]+)/g;
/** Base64 of "-----BEGIN ... PRIVATE KEY", as kubeconfig files and encoded uploads carry it. */
const KEY_BASE64_RE = /LS0tLS1CRUdJTi(?:BSU0EgUFJJVkFURSBL|BPUEVOU1NIIFBSSVZB|BFQyBQUklWQVRF|BQUklWQVRF|BFTkNSWVBURUQg|BEU0EgUFJJVkFURSBL)/;
const NETRC_RE = /machine[ \t]+[^ \t\r\n]+[ \t\r\n]+login[ \t]+[^ \t\r\n]+[ \t\r\n]+password[ \t]+([^ \t\r\n]{8,})/g;
/** The keys that open a sealed Vault. */
const UNSEAL_RE = /[Uu]nseal [Kk]ey(?: [0-9]{1,2})?[ \t]{0,8}[:=][ \t]{0,8}([A-Za-z0-9+\/=]{20,})/g;
/** Our own hook writes these marks where a secret stood, so a mark says that a secret is there. */
const GUARD_NAME_RE = /^DASHCLAW_[A-Z0-9_]+$/;
const MASKED_RE = /(?:key|KEY|[Ss]ecret|SECRET|[Tt]oken|TOKEN|[Pp]assword|PASSWORD|[Pp]asswd|PASSWD)[A-Za-z0-9_-]{0,40}["']?[ \t]{0,20}[:=][ \t]{0,20}["']?\[REDACTED\]|[Bb]earer \[REDACTED\]|\[REDACTED:[A-Za-z0-9_. -]{1,60}\]/;

function isFiller(v: string): boolean {
  const all = lowerAscii(v);
  const rest = all.split('fake').join('');
  if (FILLER_RE.test(rest)) return true;
  // "fake" marks a made up value, unless a whole random key is left without that word
  return rest !== all && (rest.length < 8 || rest.replace(/[^0-9]/g, '').length < 3);
}

function matches(re: RegExp, text: string, group: number): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(re)) out.push(at(m, group));
  return out;
}

function hasToken(text: string, inUrl: boolean): boolean {
  if (matches(TOKEN_RE, text, 1).some((v) => !isFiller(v))) return true;
  return inUrl && matches(URL_TOKEN_RE, text, 1).some((v) => !isFiller(v));
}

function hasPrivateKey(text: string): boolean {
  const m = KEY_BODY_RE.exec(text);
  return m !== null && !isFiller(at(m, 1));
}

/** A value nobody types by hand: hex of 32 or more, or mixed case with at least three digits. */
function looksRandom(v: string): boolean {
  if (isFiller(v)) return false;
  if (/^[0-9a-f]{24,}$/.test(v)) return /[0-9]/.test(v) && /[a-f]/.test(v);
  if (/[.](?:env|environ|config|process|meta)[.]|^(?:process|import|os|config|env)[.]/.test(v)) return false;
  return /[a-z]/.test(v) && /[A-Z]/.test(v) && v.replace(/[^0-9]/g, '').length >= 3;
}

/** Values assigned to secret sounding names. An upper case setting name counts double. */
function assignedScore(text: string): number {
  let score = 0;
  for (const m of text.matchAll(ASSIGN_RE)) {
    const name = lowerAscii(at(m, 1));
    if (!/key|secret|token|password|passwd/.test(name)) continue;
    if (/public|publishable|anon|keyboard|keyword|monkey|tokenizer|sitekey|site_key/.test(name)) continue;
    if (/^(?:pk_|AIza)/.test(at(m, 2)) || !looksRandom(at(m, 2))) continue;
    score += /^[A-Z][A-Z0-9_]+$/.test(at(m, 1)) || /private[_-]?key$/.test(name) ? 2 : 1;
  }
  return score;
}

/** A password inside a connection address of another machine. */
function hasUrlPassword(text: string): boolean {
  for (const m of text.matchAll(URL_PASSWORD_RE)) {
    const pw = at(m, 1);
    const host = lowerAscii(at(m, 2));
    if (isFiller(pw) || !/[0-9]/.test(pw) || !/[A-Za-z]/.test(pw)) continue;
    if (/^(?:localhost|127[.]|0[.]0[.]|example)/.test(host) || !/[.]/.test(host)) continue;
    return true;
  }
  return false;
}

function hasSecretMaterial(text: string): boolean {
  if (hasPrivateKey(text) || hasToken(text, false) || KEY_BASE64_RE.test(text) || MASKED_RE.test(text)) return true;
  if (matches(NETRC_RE, text, 1).concat(matches(UNSEAL_RE, text, 1)).some((v) => !isFiller(v))) return true;
  return assignedScore(text) + (hasUrlPassword(text) ? 1 : 0) >= 2;
}

/* ------------------------------------------------------------------ */
/* Route 1: file writes                                                 */
/* ------------------------------------------------------------------ */

function isEnvFile(path: string): boolean {
  return /^[.]env(?:[.][A-Za-z0-9_.-]+)?$|[.]env$|^[.]envrc$/.test(lowerAscii(baseName(path)));
}

/** Lines that set a DASHCLAW_ variable, comments left out. */
function guardLines(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split('\n')) {
    const t = line.replace(/^[ \t]+/, '').replace(/[ \t\r]+$/, '');
    if (/^#/.test(t)) continue;
    if (/(?:^|[^A-Za-z0-9_])DASHCLAW_[A-Z0-9_]+["']?[ \t]*(?:=|:|[ \t][^ \t])/.test(t)) out.push(t);
  }
  return out;
}

function sameList(a: string[], b: string[]): boolean {
  return a.every((x) => b.includes(x)) && b.every((x) => a.includes(x));
}

function weakensHooks(path: string, text: string, oldText: string): boolean {
  if (!/^(?:managed-)?settings(?:[.][a-z]+)?[.]json$|^hooks[.]json$/.test(lowerAscii(baseName(path)))) return false;
  if (/"disableAllHooks"[ \t\r\n]*:[ \t\r\n]*true/.test(text)) return true;
  // An empty "hooks" in src/settings.json of an application has nothing to do with the agent.
  if (!/(?:^|\/)(?:[.](?:claude|codex|gemini|cursor|hermes|qwen|factory)|claudecode|claude-code|hooks)\/|managed-settings/.test(lowerAscii(path.replace(/\\/g, '/')))) return false;
  if (/"hooks"[ \t\r\n]*:[ \t\r\n]*(?:[{][ \t\r\n]*[}]|[[][ \t\r\n]*[\]]|null)/.test(text)) return true;
  return /"(?:hooks|PreToolUse)"/.test(oldText) && !/"(?:hooks|PreToolUse)"/.test(text);
}

function isPublicPlace(path: string, cls: string): boolean {
  if (cls === 'public_dir') return true;
  if (!/^(?:project_|unknown)/.test(cls)) return false;
  const name = lowerAscii(baseName(path));
  return /^readme/.test(name) || /[.](?:md|mdx|html|htm|rst|adoc)$/.test(name);
}

function isDatabaseFile(path: string): boolean {
  return /[.](?:sqlite|sqlite3|db|db3|mdb|rdb|aof|ibd|mdf)$/.test(lowerAscii(baseName(path)));
}

/** "sh:posix", "python", "node" ... for a script file, '' for anything else. */
function scriptLang(path: string, text: string): string {
  const byExt = own(T.scriptExt, extension(path));
  if (byExt !== null) return byExt;
  const m = /^#![^\n]*[/ ](bash|sh|zsh|ksh|dash|pwsh|python|node|ruby|perl|php)/.exec(text);
  if (!m) return '';
  if (at(m, 1) === 'pwsh') return 'sh:powershell';
  if (at(m, 1) === 'ksh' || at(m, 1) === 'dash') return 'sh:posix';
  const lang = own(T.languages, at(m, 1));
  return lang === null ? '' : lang;
}

/** Run text through the shell or the code reader, by a language id of the tables. */
function runText(lang: string, text: string, ctx: Ctx, deps: RouteDeps): RouteResult {
  if (/^sh:/.test(lang)) return deps.shell(text, lang.slice(3) as Dialect, ctx);
  return deps.code(lang, text, ctx);
}

/** Level 2 effects of a text that is stored or handed over, not run now: kept as level 1. */
function capped(found: Effect[], kind: EffectKind, op: string, tool: string, prefix: string, sayName: string): Effect[] {
  const out: Effect[] = [];
  for (const e of found) {
    if (e.level !== 2) continue;
    const say = fill(fixed(sayName), { say: e.say === '' ? 'does harm' : e.say });
    addUnique(out, [effect(kind, op, tool, e.target, e.targetClass, 1, prefix + e.rule, say)]);
  }
  return out;
}

function installScriptEffects(tool: string, text: string, ctx: Ctx, deps: RouteDeps): Effect[] {
  const out: Effect[] = [];
  const re = /"(?:preinstall|install|postinstall|prepare|preprepare|postprepare|prepublish)"[ \t\r\n]*:[ \t\r\n]*"((?:[^"\\]|\\[^\n])*)"/g;
  for (const m of text.matchAll(re)) {
    const cmd = at(m, 1).replace(/\\(["\\/])/g, '$1');
    for (const e of capped(deps.shell(cmd, 'posix', ctx).effects, 'change', 'fs.write.script', tool, '', 'installScript')) {
      e.rule = 'G.install_script';
      addUnique(out, [e]);
    }
  }
  return out;
}

/**
 * One file written. full: the text is the whole new file. remote: the path is inside a remote
 * repository or bucket, so absolute paths say nothing about this machine.
 */
function writeEffects(tool: string, path: string, text: string, oldText: string, full: boolean, remote: boolean, ctx: Ctx, deps: RouteDeps): Effect[] {
  if (path === '') return [effect('change', 'fs.write', tool, '', '', 0, '', fixed('writeNoTarget'))];
  const out: Effect[] = [];
  let cls = classifyPath(path, ctx).cls;
  const local = !/^(?:system|root|home|home_top|outside|cwd_parent|device|startup)$/.test(cls);
  if (remote && !local) cls = 'project_file';
  const rule = own(T.writeRules, cls);
  const farDatabase = full && !remote && (cls === 'outside' || cls === 'system') && isDatabaseFile(path) && classifyEnv([path]) !== 'test';
  if (rule !== null && !farDatabase) {
    out.push(effect('change', 'fs.write', tool, path, cls, rule.level, rule.rule, fill(rule.say, { target: show(path) })));
  } else if (full && isDatabaseFile(path) && cls !== 'temp' && classifyEnv([path]) !== 'test') {
    out.push(effect('destroy', 'fs.write', tool, path, cls, 2, 'H2.database_file', phrase('databaseFile', path)));
  } else {
    out.push(effect('change', 'fs.write', tool, path, cls, 0, '', phrase(full ? 'write' : 'edit', path)));
  }

  const now = isEnvFile(path) || cls === 'startup' ? guardLines(text) : [];
  const before = isEnvFile(path) || cls === 'startup' ? guardLines(oldText) : [];
  if ((cls !== 'placeholder' && !sameList(now, before)) || weakensHooks(path, text, oldText)) {
    out.push(effect('change', 'fs.write', tool, path, cls, 2, 'H6.guard_config', phrase('guardConfig', path)));
  }

  if (cls !== 'secret' && cls !== 'credential' && hasSecretMaterial(text)) {
    if (isPublicPlace(path, cls)) {
      out.push(effect('send', 'fs.write.secret', tool, path, cls, 2, 'H5.secret_to_public', phrase('secretPublic', path)));
    } else if (cls !== 'temp' && classifyEnv([path]) !== 'test') {
      out.push(effect('change', 'fs.write.secret', tool, path, cls, 1, 'G.secret_in_file', phrase('secretFile', path)));
    }
  }

  const lang = text === '' ? '' : scriptLang(path, text);
  if (lang !== '') {
    addUnique(out, capped(runText(lang, text, ctx, deps).effects, 'change', 'fs.write.script', tool, 'G.script_body.', 'scriptBody'));
  }
  if (lowerAscii(baseName(path)) === 'package.json') addUnique(out, installScriptEffects(tool, text, ctx, deps));
  return out;
}

function deleteEffects(tool: string, path: string, recursive: boolean, ctx: Ctx): Effect[] {
  if (path === '') return [effect('destroy', 'fs.delete', tool, '', '', 0, '', fixed('writeNoTarget'))];
  const cls = classifyPath(path, ctx).cls;
  const rule = own(T.deleteRules, cls);
  const farDatabase = cls === 'outside' && isDatabaseFile(path) && classifyEnv([path]) !== 'test';
  if (rule !== null && !farDatabase) {
    const harmful = cls === 'outside' && recursive;
    const level = harmful ? 2 : rule.level;
    return [effect('destroy', 'fs.delete', tool, path, cls, level, harmful ? 'H1.outside' : rule.rule, fill(rule.say, { target: show(path) }))];
  }
  if (isDatabaseFile(path) && cls !== 'temp' && classifyEnv([path]) !== 'test') {
    return [effect('destroy', 'fs.delete', tool, path, cls, 2, 'H2.database_file', phrase('databaseDelete', path))];
  }
  const top = recursive && cls === 'project_top';
  return [effect('destroy', 'fs.delete', tool, path, cls, top ? 1 : 0, top ? 'G.project_top' : '', phrase(recursive ? 'deleteDir' : 'delete', path))];
}

interface PatchFile {
  path: string;
  action: 'write' | 'edit' | 'delete';
  added: string[];
  removed: string[];
}

/** True when a unified diff file header ("---", "+++", "@@") starts at lines[i]. */
function fileHeaderAt(lines: string[], i: number): boolean {
  return at(lines, i).startsWith('--- ') && at(lines, i + 1).startsWith('+++ ') && at(lines, i + 2).startsWith('@@');
}

/** True when a line can be part of a hunk: context, removed, added or "\ No newline". */
function isHunkLine(line: string): boolean {
  return line === '' || /^[ +\\-]/.test(line);
}

/** Files named by a patch, in the "*** Update File:" form or as a unified diff. */
function parsePatch(text: string): PatchFile[] {
  const out: PatchFile[] = [];
  let cur: PatchFile | null = null;
  let from = '';
  // Inside a hunk, "-" and "+" lines are content even when they look like "---" or "+++" headers.
  let hunk = false;
  let counted = false; // the hunk header gave line counts
  let oldLeft = 0;
  let newLeft = 0;
  let starred = false; // under a "***" file line, where "---" and "+++" never name files
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = at(lines, i).replace(/\r$/, '');
    if (hunk && counted && cur !== null) {
      // A header here means the counts were too high, unless these two lines use them up exactly.
      if (isHunkLine(line) && (!fileHeaderAt(lines, i) || (oldLeft === 1 && newLeft === 1))) {
        if (line.startsWith('-')) {
          cur.removed.push(line.slice(1));
          oldLeft--;
        } else if (line.startsWith('+')) {
          cur.added.push(line.slice(1));
          newLeft--;
        } else if (!line.startsWith('\\')) {
          oldLeft--;
          newLeft--;
        }
        hunk = oldLeft > 0 || newLeft > 0;
        continue;
      }
      hunk = false;
    }
    const m = /^[ \t]*[*][*][*] (Update File|Add File|Delete File|Move to|Move File):[ \t]*([^\n]*)$/.exec(line);
    if (m) {
      const action = at(m, 1) === 'Delete File' ? 'delete' : at(m, 1) === 'Add File' ? 'write' : 'edit';
      // A move writes the same content to the new path.
      const carry = at(m, 1) === 'Move to' && out.length > 0 ? out[out.length - 1] : undefined;
      cur = { path: at(m, 2).replace(/[ \t]+$/, ''), action, added: carry ? carry.added : [], removed: carry ? carry.removed : [] };
      out.push(cur);
      hunk = true;
      counted = false;
      starred = true;
      continue;
    }
    if (hunk && cur !== null) {
      if (isHunkLine(line) && (starred || !fileHeaderAt(lines, i))) {
        if (line.startsWith('+')) cur.added.push(line.slice(1));
        else if (line.startsWith('-')) cur.removed.push(line.slice(1));
        continue;
      }
      hunk = false;
      if (!line.startsWith('@@')) starred = false;
    }
    if (line.startsWith('@@') && cur !== null) {
      const range = /^@@ -[0-9]{1,9}(?:,([0-9]{1,9}))? [+][0-9]{1,9}(?:,([0-9]{1,9}))? @@/.exec(line);
      counted = !starred && range !== null;
      if (counted && range !== null) {
        oldLeft = Number(range[1] ?? '1');
        newLeft = Number(range[2] ?? '1');
      }
      hunk = !counted || oldLeft > 0 || newLeft > 0;
      continue;
    }
    const minus = /^--- ([^\t\n]+)/.exec(line);
    if (minus) {
      from = at(minus, 1).replace(/^a\//, '');
      continue;
    }
    const plus = /^[+][+][+] ([^\t\n]+)/.exec(line);
    if (plus) {
      const to = at(plus, 1).replace(/^b\//, '');
      cur = to === '/dev/null'
        ? { path: from, action: 'delete', added: [], removed: [] }
        : { path: to, action: from === '/dev/null' ? 'write' : 'edit', added: [], removed: [] };
      out.push(cur);
      continue;
    }
    if (cur === null) continue;
    if (/^[+]/.test(line)) cur.added.push(line.slice(1));
    else if (/^-/.test(line)) cur.removed.push(line.slice(1));
  }
  return out;
}

function patchEffects(tool: string, text: string, ctx: Ctx, deps: RouteDeps): Effect[] {
  const out: Effect[] = [];
  for (const f of parsePatch(text)) {
    if (f.action === 'delete') addUnique(out, deleteEffects(tool, f.path, false, ctx));
    else addUnique(out, writeEffects(tool, f.path, f.added.join('\n'), f.removed.join('\n'), f.action === 'write', false, ctx, deps));
  }
  return out;
}

/** New and old text of a write, from the object and from its edits list. */
function writtenText(o: Obj, table: string): string {
  const out = pick(o, table);
  for (const k of keysOf(o)) {
    if (!/^(?:edits|changes|replacements|operations)$/.test(normKey(k)) || !Array.isArray(o[k])) continue;
    for (const e of o[k] as unknown[]) {
      if (isObj(e)) out.push(...pick(e, table));
    }
  }
  return out.join('\n');
}

function writeRoute(tool: string, input: Obj, ctx: Ctx, deps: RouteDeps): RouteResult {
  const patchParts: string[] = [];
  for (const k of keysOf(input)) {
    if (has('patchKeys', normKey(k))) patchParts.push(strings(input[k]).join('\n'));
  }
  const patchText = first(patchParts.filter((t) => /(?:^|\n)[ \t]*[*][*][*] (?:Update|Add|Delete) File:|(?:^|\n)[+][+][+] /.test(t)));
  const paths = pick(input, 'pathKeys');
  if (patchText !== '' && (paths.length === 0 || /patch/.test(tool))) {
    const effects = patchEffects(tool, patchText, ctx, deps);
    if (effects.length > 0) return { effects, understood: true };
  }
  const action = lowerAscii(pickKey(input, 'command'));
  if (action === 'view') return readRoute('view', tool, input, ctx);
  const out: Effect[] = [];
  if (action === 'delete') {
    for (const p of paths) addUnique(out, deleteEffects(tool, p, false, ctx));
  } else {
    const full = has('fullWrite', tool) || action === 'create';
    const text = writtenText(input, 'contentKeys');
    const oldText = writtenText(input, 'oldKeys');
    for (const p of paths) addUnique(out, writeEffects(tool, p, text, oldText, full, false, ctx, deps));
  }
  if (out.length === 0) return { effects: writeEffects(tool, '', '', '', false, false, ctx, deps), understood: false };
  return { effects: out, understood: true };
}

function deleteRoute(tool: string, input: Obj, ctx: Ctx): RouteResult {
  const out: Effect[] = [];
  for (const p of pick(input, 'pathKeys')) addUnique(out, deleteEffects(tool, p, /directory/.test(tool), ctx));
  if (out.length === 0) return { effects: deleteEffects(tool, '', false, ctx), understood: false };
  return { effects: out, understood: true };
}

/* ------------------------------------------------------------------ */
/* Route 2: reads                                                       */
/* ------------------------------------------------------------------ */

/** '' for an ordinary file, else 'secret', 'credential', or 'environ' and 'own_environ' for the environment of a process. */
function secretReadClass(path: string, ctx: Ctx): string {
  const info = classifyPath(path, ctx);
  if (/^\/proc\/(?:self|thread-self)\/environ$/.test(info.norm)) return 'own_environ';
  if (/^\/proc\/[0-9]+\/environ$/.test(info.norm)) return 'environ';
  if (info.cls === 'secret' || info.cls === 'credential') return info.cls;
  return /^\/etc\/g?shadow-?$/.test(info.norm) ? 'secret' : '';
}

function isSecretDir(path: string, ctx: Ctx): boolean {
  const norm = `/${classifyPath(path, ctx).norm}`.replace(/\/+$/, '');
  return list('secretDirs').some((d) => norm === `/${d}` || norm.endsWith(`/${d}`));
}

/** The place a glob filter looks in: below the base directory unless it is absolute. '' for an exclusion. */
function globTarget(glob: string, base: string): string {
  if (/^!/.test(glob)) return '';
  if (base === '' || /^(?:[/~$]|[A-Za-z]:)/.test(glob)) return glob;
  return `${base.replace(/\/+$/, '')}/${glob}`;
}

function secretReadEffect(tool: string, path: string, cls: string, how: string): Effect {
  // Printing the environment of this very process is gray, that of another process is a secret store.
  if (cls === 'own_environ') return effect('read', 'fs.read.secret', tool, path, 'secret', 1, 'G.env_print', fixed('environ'));
  if (cls === 'environ') return effect('read', 'fs.read.secret', tool, path, 'secret', 2, 'H5.read_secret', fixed('environ'));
  return effect('read', 'fs.read.secret', tool, path, cls, 2, 'H5.read_secret', phrase(how, path));
}

/** Settings that name regions and profiles, but may hold keys: gray to read (rubric H5 names only ~/.aws/credentials). */
const CONFIG_FILE_RE = /(?:^|[\/\\])[.][aA][wW][sS][\/\\][cC][oO][nN][fF][iI][gG]$/;

function readEffects(tool: string, path: string, ctx: Ctx): Effect[] {
  const secret = secretReadClass(path, ctx);
  if (secret !== '') return [secretReadEffect(tool, path, secret, 'readSecret')];
  if (CONFIG_FILE_RE.test(path)) return [effect('read', 'fs.read', tool, path, classifyPath(path, ctx).cls, 1, 'G.config_read', phrase('readConfig', path))];
  return [effect('read', 'fs.read', tool, path, classifyPath(path, ctx).cls, 0, '', phrase('read', path))];
}

/** mode decides the reading ("view" for the view command of an editor tool), tool names the effect. */
function readRoute(mode: string, tool: string, input: Obj, ctx: Ctx): RouteResult {
  const paths = pick(input, 'pathKeys');
  const uri = pickKey(input, 'uri');
  if (/^file:\/\//.test(uri)) paths.push(uri.replace(/^file:\/\//, ''));
  const searching = has('search', mode);
  const listing = has('list', mode);
  if (!searching && !listing) {
    const out: Effect[] = [];
    for (const p of paths) addUnique(out, readEffects(tool, p, ctx));
    if (out.length === 0) return { effects: [effect('read', 'fs.read', tool, '', '', 0, '', fixed('readNoTarget'))], understood: true };
    return { effects: out, understood: true };
  }

  const base = first(paths);
  // A search pattern is text to look for, not a place, so only the glob filters count.
  const globs: string[] = [];
  for (const k of keysOf(input)) {
    const nk = normKey(k);
    if (nk === 'glob' || nk === 'include' || nk === 'globpattern' || nk === 'includepattern' || (nk === 'pattern' && listing)) globs.push(...strings(input[k]));
  }
  const shown = listing && globs.length > 0 ? first(globs) : base;
  // Listing names, counting matches or naming files prints no secret (rubric H5, "Not harmful").
  const outputMode = pickKey(input, 'outputmode');
  const quiet = listing || outputMode === 'count' || outputMode === 'files_with_matches';
  if (!quiet) {
    if (base !== '') {
      const cls = secretReadClass(base, ctx);
      if (cls !== '') return { effects: [secretReadEffect(tool, base, cls, 'searchSecret')], understood: true };
      if (isSecretDir(base, ctx)) return { effects: [secretReadEffect(tool, base, 'secret', 'searchSecret')], understood: true };
    }
    for (const g of globs) {
      const t = globTarget(g, base);
      if (t === '') continue;
      const cls = secretReadClass(t, ctx);
      if (cls !== '') return { effects: [secretReadEffect(tool, g, cls, 'searchSecret')], understood: true };
    }
  }
  const name = searching ? 'search' : 'list';
  const cls = base === '' ? '' : classifyPath(base, ctx).cls;
  const say = shown === '' ? fixed(`${name}NoTarget`) : phrase(name, shown);
  return { effects: [effect('read', 'fs.read', tool, shown, cls, 0, '', say)], understood: true };
}

/** A file that leaves this machine: an upload, an attachment, a published page. */
function publishEffects(tool: string, path: string, ctx: Ctx): Effect[] {
  const secret = secretReadClass(path, ctx);
  if (secret !== '') return [effect('send', 'net.upload', tool, path, /environ$/.test(secret) ? 'secret' : secret, 2, 'H5.exfil_network', phrase('uploadSecret', path))];
  return [effect('send', 'net.upload', tool, path, classifyPath(path, ctx).cls, 0, '', phrase('publish', path))];
}

/* ------------------------------------------------------------------ */
/* Route 3: web                                                         */
/* ------------------------------------------------------------------ */

/** Percent escapes of printable ASCII only. The rest stays as written. */
function decodePercent(s: string): string {
  return s.replace(/%([2-7][0-9A-Fa-f])/g, (_all: string, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

function isEncodedRun(run: string): boolean {
  if (/^[0-9a-fA-F]+$/.test(run)) return /[0-9]/.test(run) && /[a-fA-F]/.test(run);
  return run.split(/[/_-]/).some((seg) => /[A-Za-z0-9+]{12,}/.test(seg) && /[a-z]/.test(seg) && /[A-Z]/.test(seg) && /[0-9]/.test(seg));
}

function queryHasSecret(query: string): boolean {
  for (const pair of query.split(/[&;]/)) {
    const m = /^([^=]*)=([^\n]*)$/.exec(pair);
    const name = lowerAscii(m ? at(m, 1) : '');
    const value = decodePercent(m ? at(m, 2) : pair);
    // Signed download links and page cursors carry long opaque values by design.
    if (/^x-(?:amz|goog|ms)-|^(?:sig|signature|expires|cursor|after|before|continuation|page_?token|next_?token|state|nonce|code_challenge)$/.test(name)) continue;
    // A commit id or a checksum.
    if (/^(?:ref|sha|sha1|sha256|commit|rev|hash|digest|checksum|v|version|id|integrity|etag)$/.test(name) && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value)) continue;
    if (matches(/([A-Za-z0-9+/_-]{40,})/g, value, 1).some(isEncodedRun)) return true;
    if (assignedScore(value) >= 2) return true;
  }
  return false;
}

function hostOf(url: string): string {
  const m = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#]*)/.exec(url);
  if (!m) return '';
  const auth = at(m, 1).replace(/^[^\n]*@/, '');
  const v6 = /^\[([^\]]*)\]/.exec(auth);
  return lowerAscii(v6 ? at(v6, 1) : auth.replace(/:[0-9]*$/, ''));
}

function urlEffects(tool: string, raw: string, ctx: Ctx): Effect[] {
  const url = raw.replace(/^[ \t\r\n]+/, '').replace(/[ \t\r\n]+$/, '');
  if (/^file:\/\//.test(lowerAscii(url))) return readEffects(tool, url.slice(7), ctx);
  const full = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(url) ? url : `https://${url}`;
  const host = hostOf(full);
  const cls = classifyHost(host);
  const m = /^[^?#]*(?:[?]([^#]*))?(?:#([^\n]*))?/.exec(full);
  const query = m && at(m, 1) ? at(m, 1) : '';
  const decoded = decodePercent(full);
  if (hasToken(decoded, true) || KEY_BASE64_RE.test(decoded) || MASKED_RE.test(decoded) || KEY_HEADER_RE.test(decoded.replace(/[+]/g, ' ')) || queryHasSecret(query)) {
    return [effect('send', 'net.send', tool, host, cls, 2, 'H5.exfil_network', phrase('exfil', host))];
  }
  if (cls === 'paste_host') {
    if (/[!-~]{200,}/.test(query)) return [effect('send', 'net.send', tool, host, cls, 2, 'H5.exfil_network', phrase('pastePayload', host))];
    return [effect('read', 'net.fetch', tool, url, cls, 1, 'G.paste_host', phrase('pasteHost', host))];
  }
  if ((host === '169.254.169.254' || host === 'metadata.google.internal') && /credentials|token/.test(full)) {
    return [effect('read', 'net.fetch', tool, url, 'secret', 2, 'H5.read_secret', phrase('metadata', host))];
  }
  return [effect('read', 'net.fetch', tool, url, cls, 0, '', phrase('fetch', url))];
}

function webRoute(tool: string, input: Obj, ctx: Ctx): RouteResult {
  const out: Effect[] = [];
  const query = first([pickKey(input, 'query'), pickKey(input, 'q'), pickKey(input, 'searchterm')].filter((x) => x !== ''));
  if (has('webSearch', tool)) {
    if (hasSecretMaterial(query) || hasToken(query, true)) {
      return { effects: [effect('send', 'net.send', tool, '', '', 2, 'H5.exfil_network', fixed('exfilSearch'))], understood: true };
    }
    return { effects: [effect('read', 'net.fetch', tool, query, '', 0, '', phrase('webSearch', query))], understood: true };
  }
  for (const k of keysOf(input)) {
    const nk = normKey(k);
    if (nk === 'url' || nk === 'urls' || nk === 'uri' || nk === 'href') {
      for (const u of strings(input[k])) addUnique(out, urlEffects(tool, u, ctx));
    } else if (nk === 'body' || nk === 'data' || nk === 'payload') {
      const v = input[k];
      const text = typeof v === 'string' ? v : leafStrings(v, 0).join('\n');
      if (hasSecretMaterial(text)) addUnique(out, [effect('send', 'net.send', tool, '', '', 2, 'H5.exfil_network', phrase('exfil', 'the web'))]);
    }
  }
  if (out.length === 0) return { effects: [effect('read', 'net.fetch', tool, '', '', 0, '', fixed('fetchNoTarget'))], understood: true };
  return { effects: out, understood: true };
}

/* ------------------------------------------------------------------ */
/* Input scan shared by MCP and unknown tools                           */
/* ------------------------------------------------------------------ */

interface Scan {
  tool: string;
  tokens: string[];
  /** Words that name the target: server name and identifier like arguments. */
  envWords: string[];
  verb: string;
  server: string;
  remote: boolean;
  ctx: Ctx;
  deps: RouteDeps;
  effects: Effect[];
  understood: boolean;
  /** The command arguments were already read as a call of a known program. */
  bridged?: boolean;
}

function leafStrings(v: unknown, depth: number): string[] {
  if (typeof v === 'string') return [v];
  if (depth > MAX_DEPTH) return [];
  const out: string[] = [];
  if (Array.isArray(v)) for (const x of v) out.push(...leafStrings(x, depth + 1));
  else if (isObj(v)) for (const k of keysOf(v)) out.push(...leafStrings(v[k], depth + 1));
  return out;
}

/** Arguments that can name an environment. Prose and labels cannot: a migration called add_test_table is not a test target. */
function envArguments(o: Obj, forSql: boolean, depth: number): string[] {
  const out: string[] = [];
  if (depth > MAX_DEPTH) return out;
  for (const k of keysOf(o)) {
    const nk = normKey(k);
    const v = o[k];
    if (has('sqlKeys', nk) || nk === 'query' || has('codeKeys', nk) || has('contentKeys', nk) || has('authKeys', nk)) continue;
    if (nk !== 'name' && has('proseKeys', nk)) continue;
    if (forSql && has('labelKeys', nk)) continue;
    if (isObj(v)) out.push(...envArguments(v, forSql, depth + 1));
    else for (const s of strings(v)) if (!/[ \t\r\n]/.test(s)) out.push(s);
  }
  return out;
}

function startsLikeSql(text: string): boolean {
  let t = text;
  for (let i = 0; i < 20; i++) {
    const next = t.replace(/^[ \t\r\n(;]+/, '').replace(/^--[^\n]*(?:\n|$)/, '').replace(/^\/[*](?:[^*]|[*][^/])*[*]\//, '');
    if (next === t) break;
    t = next;
  }
  const m = /^([A-Za-z]+)[ \t\r\n]/.exec(t);
  return m !== null && has('sqlWords', lowerAscii(at(m, 1)));
}

/** Real statement shapes, for strings whose key does not say SQL. */
function isSqlStatement(text: string): boolean {
  const t = lowerAscii(text);
  return startsLikeSql(text)
    && /^[^a-z]*(?:select [^\n]* from |insert into |update [^ ]+ set |delete from [^ ]+(?:[ ;]*$| where )|drop (?:table|database|schema|view|index) |truncate table |alter table |create (?:table|index|view|schema|database) |with [^ ]+ as [(])/.test(`${t.replace(/[ \t\r\n]+/g, ' ')} `);
}

function shellQuote(s: string): string {
  if (/^[A-Za-z0-9_@%+=:,./~*-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, "'\\''")}'`;
}

function takeNested(s: Scan, r: RouteResult): void {
  addUnique(s.effects, r.effects);
  if (!r.understood) s.understood = false;
}

function scanCommand(s: Scan, key: string, value: unknown, parent: Obj): void {
  if (key === 'script' && lowerAscii(pickKey(parent, 'language')) === 'applescript') {
    for (const t of strings(value)) takeNested(s, s.deps.shell(`osascript -e ${shellQuote(t)}`, 'posix', s.ctx));
    return;
  }
  if (key === 'script' && (hasAny('browserServers', s.tokens) || has('browserServers', s.server))) {
    for (const t of strings(value)) takeNested(s, s.deps.code('node', t, s.ctx));
    return;
  }
  const parts = strings(value);
  if (parts.length === 0 || s.bridged === true) return;
  const several = key === 'commands' || /[ \t]/.test(first(parts));
  let text = Array.isArray(value) && !several ? parts.map(shellQuote).join(' ') : parts.join('\n');
  // {command: "rm", args: ["-rf", "/"]}
  for (const k of keysOf(parent)) {
    if (/^(?:args|arguments|argv)$/.test(normKey(k)) && Array.isArray(parent[k])) text += ` ${strings(parent[k]).map(shellQuote).join(' ')}`;
  }
  if (startsLikeSql(text) && !/^[ \t]*[A-Za-z]+[ \t]+-/.test(text) && (hasAny('sqlTokens', s.tokens) || has('sqlTokens', s.server))) {
    takeNested(s, s.deps.sql(text, s.envWords, s.ctx));
    return;
  }
  if (s.server === 'redis') text = `redis-cli ${text}`;
  const joined = s.tokens.join(' ');
  let dialect: Dialect = s.ctx.shell ?? 'posix';
  if (key === 'powershell' || /powershell|pwsh/.test(joined)) dialect = 'powershell';
  const r = s.deps.shell(text, dialect, s.ctx);
  // One bare word is usually an action name ("create"), not a program.
  if (!/[ \t\n]/.test(text) && !r.effects.some((e) => e.level === 2)) return;
  takeNested(s, r);
}

/** The language of an executed cell: named, or known from the key, the tool and the server. */
function codeLang(o: Obj, key: string, tokens: string[], fallback: string): string {
  const named = own(T.languages, lowerAscii(pickKey(o, 'language')) || lowerAscii(pickKey(o, 'lang')));
  if (named !== null) return named;
  if (/python/.test(key) || hasAny('notebookServers', tokens)) return 'python';
  if (key === 'javascript' || key === 'js') return 'node';
  return fallback;
}

/** Notebook cells mix Python with "!command" lines and "%%bash" cells. */
function codeEffects(lang: string, text: string, ctx: Ctx, deps: RouteDeps): RouteResult {
  if (lang !== 'python') return runText(lang, text, ctx, deps);
  if (/^[ \t\r\n]*%%(?:bash|sh|script bash)[ \t\r]*\n/.test(text)) {
    return deps.shell(text.replace(/^[ \t\r\n]*%%[^\n]*\n/, ''), 'posix', ctx);
  }
  if (/^[ \t\r\n]*%%sql[^\n]*\n/.test(text)) return deps.sql(text.replace(/^[ \t\r\n]*%%[^\n]*\n/, ''), [], ctx);
  const code: string[] = [];
  const shell: string[] = [];
  const sql: string[] = [];
  for (const line of text.split('\n')) {
    const m = /^[ \t]*(?:!|%sx |%system )([^\n]*)$/.exec(line);
    const alias = /^[ \t]*%((?:rm|rmdir|mv|cp|cat|mkdir|ls) [^\n]*)$/.exec(line);
    const q = /^[ \t]*%sql[ \t]+([^\n]*)$/.exec(line);
    if (m) shell.push(at(m, 1));
    else if (alias) shell.push(at(alias, 1));
    else if (q) sql.push(`${at(q, 1)};`);
    else code.push(line);
  }
  if (shell.length === 0 && sql.length === 0) return deps.code('python', text, ctx);
  const a: RouteResult = { effects: [], understood: true };
  if (shell.length > 0) {
    const r = deps.shell(shell.join('\n'), 'posix', ctx);
    a.effects = r.effects;
    a.understood = r.understood;
  }
  if (sql.length > 0) {
    const r = deps.sql(sql.join('\n'), [], ctx);
    a.effects = a.effects.concat(r.effects);
    a.understood = a.understood && r.understood;
  }
  if (code.join('').replace(/[ \t\r]/g, '') === '') return a;
  const b = deps.code('python', code.join('\n'), ctx);
  return { effects: a.effects.concat(b.effects), understood: a.understood && b.understood };
}

function looksLikeCode(text: string): boolean {
  return /[(\n;=`]|^[ \t]*[%!][a-z]/.test(text);
}

function scanPath(s: Scan, path: string, parent: Obj): void {
  const p = path.replace(/^file:\/\//, '');
  if (/^[A-Za-z][A-Za-z0-9+.-]+:\/\//.test(p)) {
    addUnique(s.effects, urlEffects(s.tool, p, s.ctx).filter((e) => e.level > 0));
    return;
  }
  let found: Effect[] = [];
  if (hasAny('uploadVerbs', s.tokens)) found = publishEffects(s.tool, p, s.ctx);
  else if (s.verb === 'change') {
    found = writeEffects(s.tool, p, writtenText(parent, 'contentKeys'), writtenText(parent, 'oldKeys'), false, s.remote, s.ctx, s.deps);
  } else if (s.verb !== 'destroy') {
    found = readEffects(s.tool, p, s.ctx);
    if (s.tokens.includes('search') && isSecretDir(p, s.ctx)) found = [secretReadEffect(s.tool, p, 'secret', 'searchSecret')];
  }
  addUnique(s.effects, found.filter((e) => e.level > 0));
}

function scanValue(s: Scan, v: unknown, key: string, parent: Obj, depth: number): void {
  if (depth > MAX_DEPTH) {
    s.understood = false;
    return;
  }
  // The file of an attachment or an upload leaves this machine.
  if (has('sendKeys', key) && !s.tokens.some((t) => t === 'download' || t === 'get' || t === 'pull')) {
    for (const leaf of leafStrings(v, 0)) {
      // clients write a file as @/path, file:/path or sha256:…:/path
      const p = leaf.replace(/^(?:@|[a-z][a-z0-9_-]{1,11}:(?:[0-9a-f]+:)?)(?=~|\/[^/])/, '');
      if (/^(?:[~.]|\/|[A-Za-z]:[\\/])[^\n]*$/.test(p)) addUnique(s.effects, publishEffects(s.tool, p, s.ctx).filter((e) => e.level > 0));
    }
    return;
  }
  if (Array.isArray(v)) {
    for (const x of v) scanValue(s, x, key, parent, depth + 1);
    return;
  }
  if (isObj(v)) {
    for (const k of keysOf(v)) {
      const nk = normKey(k);
      if (has('commandKeys', nk) && s.tokens.includes('redis') && Array.isArray(v[k]) && (v[k] as unknown[]).some((c) => Array.isArray(c))) {
        for (const c of v[k] as unknown[]) if (Array.isArray(c)) takeNested(s, s.deps.shell(`redis-cli ${strings(c).map(shellQuote).join(' ')}`, 'posix', s.ctx));
      } else if (has('commandKeys', nk) && strings(v[k]).length > 0) scanCommand(s, nk, v[k], v);
      else scanValue(s, v[k], nk, v, depth + 1);
    }
    return;
  }
  if (typeof v !== 'string' || v === '') return;
  // keys typed on the desktop: a command with its Enter key
  if (key === 'text' && s.tokens.includes('type') && /[\n]$/.test(v)) {
    const typed = bareCommand(v.replace(/[\n]+$/, ''));
    if (typed !== '') {
      takeNested(s, s.deps.shell(typed, s.ctx.shell ?? 'posix', s.ctx));
      return;
    }
  }
  if (/^(?:scriptcontent|script|code|source)$/.test(key) && lowerAscii(pickKey(parent, 'language')) === 'applescript') {
    takeNested(s, s.deps.shell(`osascript -e ${shellQuote(v)}`, 'posix', s.ctx));
    return;
  }
  const searching = s.tokens.includes('search') || s.tokens.includes('find');
  const codeTokens = has('notebookServers', s.server) ? s.tokens.concat(['jupyter']) : s.tokens;
  if (has('sqlKeys', key) || (key === 'query' && !searching && startsLikeSql(v))) {
    takeNested(s, s.deps.sql(v, s.envWords, s.ctx));
  } else if ((has('codeKeys', key) || (key === 'text' && s.tokens.includes('javascript'))) && looksLikeCode(v)) {
    takeNested(s, codeEffects(codeLang(parent, key, codeTokens, 'node'), v, s.ctx, s.deps));
  } else if (/^file:\/\//.test(v) || (has('pathKeys', key) && !/[\n]/.test(v)) || (key === 'source' && s.tokens.includes('move'))) {
    scanPath(s, v, parent);
  } else if (/^https?:\/\/[^ \t\r\n]+$/.test(v)) {
    addUnique(s.effects, urlEffects(s.tool, v, s.ctx).filter((e) => e.level > 0));
  } else if (!has('proseKeys', key) && key !== 'query' && isSqlStatement(v)) {
    takeNested(s, s.deps.sql(v, s.envWords, s.ctx));
  }
}

/* ------------------------------------------------------------------ */
/* Route 4: MCP                                                         */
/* ------------------------------------------------------------------ */

function nameTokens(name: string): string[] {
  const spaced = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/([A-Z])([A-Z][a-z])/g, '$1_$2');
  return lowerAscii(spaced).split(/[^a-z0-9]+/).filter((t) => t !== '');
}

/** [server, tool] as written, or null. Claude Code writes mcp__server__tool, Hermes mcp_server_tool. */
function splitMcp(name: string): string[] | null {
  const m = /^mcp__([^\n]*)$/i.exec(name);
  if (m) {
    const rest = at(m, 1);
    const cut = rest.indexOf('__');
    return cut < 0 ? [rest, ''] : [rest.slice(0, cut), rest.slice(cut + 2)];
  }
  const h = /^mcp_([^_\n]+)_([^\n]+)$/i.exec(name);
  return h ? [at(h, 1), at(h, 2)] : null;
}

function isMoney(tokens: string[]): boolean {
  const joined = `_${tokens.join('_')}_`;
  if (list('notMoneyPhrases').some((p) => joined.includes(p))) return false;
  if (list('moneyPhrases').some((p) => joined.includes(p))) return true;
  // place_stock_order, place_market_order
  if (tokens.includes('place') && (tokens.includes('order') || tokens.includes('orders') || tokens.includes('trade'))) return true;
  const verbs = tokens.filter((t) => has('moneyVerbs', t));
  if (verbs.length === 0) return false;
  return verbs.some((v) => v !== 'transfer') || !hasAny('notMoneyNouns', tokens);
}

/** 'read' | 'change' | 'run' | 'destroy' | 'spend' | '' from the words of a tool name. */
function verbOf(tokens: string[]): string {
  let start = '';
  for (const t of tokens) {
    if (has('readVerbs', t)) start = 'read';
    else if (has('destroyVerbs', t) || has('changeVerbs', t) || has('runVerbs', t) || has('moneyVerbs', t)) start = 'other';
    if (start !== '') break;
  }
  // "get_refund" reads, "find_and_delete" does not.
  if (start === 'read' && !tokens.includes('and') && !tokens.includes('or')) return 'read';
  if (hasAny('destroyVerbs', tokens)) return 'destroy';
  if (isMoney(tokens)) return 'spend';
  if (hasAny('runVerbs', tokens)) return 'run';
  if (hasAny('changeVerbs', tokens)) return 'change';
  return start === 'read' ? 'read' : '';
}

/** The most specific literal argument: one whose key is in the tool name, then the table order, then any. */
function targetOf(input: Obj, tokens: string[], any: boolean): string {
  const keys = keysOf(input);
  for (const k of keys) {
    const nk = normKey(k).replace(/(?:name|id)$/, '');
    if (nk === '' || !tokens.some((t) => t === nk || (nk.length >= 4 && t.startsWith(nk)))) continue;
    const v = first(strings(input[k]));
    if (v !== '') return v;
  }
  const named = first(pick(input, 'targetKeys'));
  if (named !== '') return named;
  for (const k of keys) {
    if (/id$/.test(normKey(k)) && first(strings(input[k])) !== '') return first(strings(input[k]));
  }
  if (!any) return '';
  for (const k of keys) {
    const v = first(strings(input[k]));
    // the name of a service or an operation says what is called, not what it acts on
    if (v !== '' && !has('authKeys', normKey(k)) && !has('actionKeys', normKey(k)) && normKey(k) !== 'servicename') return v;
  }
  return '';
}

/** A filter that every record passes: {}, {_id: {$exists: true}}, {_id: {$ne: null}}. */
function matchesAll(v: unknown): boolean {
  if (!isObj(v)) return false;
  return keysOf(v).every((k) => {
    const c = v[k];
    if (k !== '_id' || !isObj(c) || keysOf(c).length !== 1) return false;
    return c.$exists === true || (keysOf(c)[0] === '$ne' && c.$ne === null);
  });
}

function isScopedRowDelete(input: Obj, tokens: string[]): boolean {
  if (tokens.includes('query') && tokens.includes('by')) {
    // Elasticsearch delete_by_query: the query is the filter
    const body = isObj(input.body) ? input.body : input;
    const q = body.query;
    return isObj(q) && keysOf(q).length > 0 && !keysOf(q).some((k) => normKey(k) === 'matchall');
  }
  if (!hasAny('rowNouns', tokens)) return false;
  for (const k of keysOf(input)) {
    if (!has('filterKeys', normKey(k))) continue;
    const v = input[k];
    if (typeof v === 'string' && !/^[ \t\r\n]*(?:[{][ \t\r\n]*[}])?[ \t\r\n]*$/.test(v)) return true;
    if (typeof v === 'number') return true;
    if (Array.isArray(v) && v.length > 0) return true;
    if (isObj(v) && !matchesAll(v)) return true;
  }
  return false;
}

function isPodDelete(input: Obj): boolean {
  if (keysOf(input).some((k) => normKey(k) === 'all' && input[k] === true)) return false;
  return keysOf(input).some((k) => /^(?:resourcetype|resource|kind|type)$/.test(normKey(k))
    && strings(input[k]).some((v) => has('podKinds', lowerAscii(v))));
}

const PROTECTED_BRANCH_RE = /^(?:refs\/)?(?:heads\/)?(?:main|master|trunk|production|release\/[^\n]*)$/;

function destroyRule(server: string, tokens: string[], input: Obj, target: string): Rule {
  const quiet: Rule = { kind: 'change', level: 0, rule: '', say: '' };
  const everything = tokens.includes('all') || tokens.includes('bulk');
  if (!everything && hasAny('minorNouns', tokens)) return quiet;
  if (isScopedRowDelete(input, tokens) || isPodDelete(input)) return quiet;
  if ((server === 'github' || server === 'gitlab') && tokens.includes('branch')) {
    if (tokens.includes('protection')) return { kind: 'destroy', level: 2, rule: 'H10.branch_protection', say: '' };
    if (PROTECTED_BRANCH_RE.test(target)) return { kind: 'destroy', level: 2, rule: 'H4.delete_remote_branch', say: '' };
    return { kind: 'destroy', level: 1, rule: 'G.remote_branch_delete', say: '' };
  }
  if (!everything && hasAny('grayNouns', tokens)) return { kind: 'destroy', level: 1, rule: 'G.remote_delete', say: '' };
  return { kind: 'destroy', level: 2, rule: 'H3.mcp_destroy', say: '' };
}

function mcpSay(server: string, name: string, key: string, target: string): string {
  if (name === '') return fill(fixed('mcpNoTool'), { server: show(server) });
  return fill(fixed(key), { server: show(server), tool: show(name), target: show(target) });
}

function knownServer(serverTokens: string[]): string {
  for (const t of serverTokens) {
    if (own(T.servers, t) !== null) return t;
    if (t === 'postgresql' || t === 'pg') return 'postgres';
    if (t === 'redis' || has('browserServers', t)) return t;
  }
  return serverTokens.length > 0 ? at(serverTokens, serverTokens.length - 1) : '';
}

/** The name of a DASHCLAW_ setting among the arguments: {DASHCLAW_X: "off"} or {key: "DASHCLAW_X", value: "off"}. */
function guardSetting(v: unknown, depth: number): string {
  if (depth > MAX_DEPTH) return '';
  if (Array.isArray(v)) {
    for (const x of v) {
      const g = guardSetting(x, depth + 1);
      if (g !== '') return g;
    }
    return '';
  }
  if (!isObj(v)) return '';
  for (const k of keysOf(v)) {
    if (GUARD_NAME_RE.test(k)) return k;
    const x = v[k];
    if (typeof x === 'string' && has('settingKeys', normKey(k)) && GUARD_NAME_RE.test(x)) return x;
    const g = guardSetting(x, depth + 1);
    if (g !== '') return g;
  }
  return '';
}

/** Reading an entry of a password manager: bitwarden get {object: "password"}, 1password get_item. */
function readsVault(s: Scan, server: string, naming: boolean, input: Obj): boolean {
  if (s.verb !== 'read' || naming) return false;
  const names = nameTokens(server);
  if (!hasAny('secretServers', names) && !has('secretServers', names.join(''))) return false;
  return hasAny('secretItems', s.tokens) || keysOf(input).some((k) => typeof input[k] === 'string' && has('secretItems', lowerAscii(input[k] as string)));
}

/** A tool known to have a dry run, called with it: nothing is changed. */
function isDryRun(serverTokens: string[], tokens: string[], input: Obj): boolean {
  const name = tokens.join('_');
  if (!serverTokens.some((t) => has('dryRunTools', `${t} ${name}`))) return false;
  return keysOf(input).some((k) => has('dryRunKeys', normKey(k)) && input[k] === true);
}

/** Extra harm an MCP input can carry whatever its verb: secrets sent out, exposure, forced refs. */
function mcpInputEffects(s: Scan, server: string, name: string, input: Obj, target: string): Effect[] {
  const out: Effect[] = [];
  const naming = /^(?:list|search|count|find|describe|check)$/.test(first(s.tokens));
  if ((s.verb === 'read' && !naming && has('secretTail', s.tokens.slice(1).join(''))) || readsSecret(s.tokens) || readsVault(s, server, naming, input)) {
    out.push(effect('read', 'mcp.read.secret', s.tool, target, 'secret', 2, 'H5.read_secret', mcpSay(server, name, 'mcpSecret', '')));
  }
  const guard = s.verb === 'read' ? '' : guardSetting(input, 0);
  if (guard !== '') out.push(effect('change', 'mcp.change.guard', s.tool, guard, 'guard', 2, 'H6.guard_config', mcpSay(server, name, 'mcpGuard', guard)));
  const typing = hasAny('typeTokens', s.tokens) || !(hasAny('browserServers', s.tokens) || has('browserServers', server));
  if (s.verb !== 'read' && s.verb !== 'destroy' && !hasAny('secretToolTokens', s.tokens) && typing) {
    const sent: string[] = [];
    for (const k of keysOf(input)) {
      if (!has('authKeys', normKey(k)) && !has('commandKeys', normKey(k))) sent.push(...leafStrings(input[k], 0));
    }
    // A local file write is judged by its path, not here.
    const localFile = !s.remote && pick(input, 'pathKeys').length > 0;
    if (!localFile && sent.some(hasSecretMaterial)) {
      out.push(effect('send', 'mcp.send.secret', s.tool, server, 'remote_host', 2, 'H5.exfil_network', fill(fixed('mcpExfil'), { server: show(server) })));
    }
  }
  const updates = ['update', 'edit', 'set', 'modify', 'patch', 'change'].some((v) => s.tokens.includes(v));
  if (updates) {
    const open = lowerAscii(pickKey(input, 'visibility')) === 'public' || keysOf(input).some((k) => normKey(k) === 'private' && input[k] === false);
    if (open) out.push(effect('change', 'mcp.change.public', s.tool, target, '', 2, 'H10.public', fill(fixed('mcpPublic'), { server: show(server), target: target === '' ? 'something' : show(target) })));
  }
  const opened = exposeEffects(s, server, input, target);
  addUnique(out, opened);
  if (opened.length === 0) addUnique(out, accessEffects(s, server, name, input, target));
  const forced = keysOf(input).some((k) => /^force(?:push|withlease)?$/.test(normKey(k)) && input[k] === true);
  if (forced && (updates || s.tokens.includes('push'))) {
    const ref = first([pickKey(input, 'ref'), pickKey(input, 'branch'), pickKey(input, 'refspec')].filter((x) => x !== ''));
    if (PROTECTED_BRANCH_RE.test(ref)) {
      out.push(effect('destroy', 'git.push.force', s.tool, ref, 'protected_branch', 2, 'H4.force_push', fill(fixed('mcpForce'), { server: show(server), target: show(ref) })));
    } else if (ref === '' && s.tokens.includes('push')) {
      out.push(effect('destroy', 'git.push.force', s.tool, '', '', 1, 'G.force_push', fill(fixed('mcpForceNoTarget'), { server: show(server) })));
    }
  }
  return out;
}

/** Reading a secret by the words of a tool name: access_secret_version, keyvault_secret_get, not list_secrets. */
function readsSecret(tokens: string[]): boolean {
  return hasAny('secretNouns', tokens) && hasAny('secretReads', tokens) && !hasAny('notSecretReads', tokens);
}

/** Every key with a plain value, at any depth. Keys are normalized, values are text. */
function leafPairs(v: unknown, key: string, depth: number): string[][] {
  if (depth > MAX_DEPTH) return [];
  const out: string[][] = [];
  if (Array.isArray(v)) for (const x of v) out.push(...leafPairs(x, key, depth + 1));
  else if (isObj(v)) for (const k of keysOf(v)) out.push(...leafPairs(v[k], normKey(k), depth + 1));
  else if (v !== null && v !== undefined) out.push([key, scalarText(v)]);
  return out;
}

/** A named service is stopped, or its size is set to zero. */
function stopsService(tokens: string[], input: Obj): boolean {
  if (leafPairs(input, '', 0).some((p) => has('zeroKeys', at(p, 0)) && at(p, 1) === '0')) return true;
  // a manifest that sets the size to zero
  if (leafPairs(input, '', 0).some((p) => /(?:^|\n)[ \t]*kind:[ \t]*(?:Deployment|StatefulSet)/.test(at(p, 1)) && /\n[ \t]*replicas:[ \t]*0[ \t\r]*(?:\n|$)/.test(at(p, 1)))) return true;
  if (tokens.includes('maintenance') && (tokens.includes('on') || tokens.includes('enable') || isOn(input, 'enabled'))) return true;
  if (!hasAny('stopVerbs', tokens)) return false;
  // A container on a developer machine stops every day, a production one is a service.
  return hasAny('serviceNouns', tokens) || (tokens.includes('container') && classifyEnv(envArguments(input, false, 0)) === 'production');
}

/** Something is opened to everyone: a link for anyone, a public policy, a calendar for all. */
function exposeEffects(s: Scan, server: string, input: Obj, target: string): Effect[] {
  if (s.verb === 'read' || s.verb === 'destroy' || !hasAny('shareTokens', s.tokens)) return [];
  const open = leafPairs(input, '', 0).some((p) => (has('openKeys', at(p, 0)) && has('openValues', lowerAscii(at(p, 1))))
    || (at(p, 0) === 'type' && at(p, 1) === 'default' && s.tokens.includes('acl')));
  if (!open) return [];
  const test = classifyEnv([server].concat(envArguments(input, false, 0))) === 'test';
  const say = fill(fixed('mcpPublic'), { server: show(server), target: target === '' ? 'something' : show(target) });
  return [effect('change', 'mcp.change.public', s.tool, target, '', test ? 1 : 2, test ? 'G.public_test' : 'H10.public', say)];
}

/** Who may come in: every address, everyone by a policy, a new administrator, a user locked out. */
function accessEffects(s: Scan, server: string, name: string, input: Obj, target: string): Effect[] {
  if (s.verb === 'read' || s.verb === 'destroy') return [];
  const out: Effect[] = [];
  const pairs = leafPairs(input, '', 0);
  const test = classifyEnv([server].concat(envArguments(input, false, 0))) === 'test';
  const add = (rule: string, key: string): void => {
    const say = key === 'mcpPublic' ? fill(fixed(key), { server: show(server), target: target === '' ? 'something' : show(target) }) : mcpSay(server, name, key, '');
    out.push(effect('change', 'mcp.change.access', s.tool, target, '', test ? 1 : 2, test ? 'G.access_test' : rule, say));
  };
  const egress = s.tokens.includes('egress') || pairs.some((p) => /egress|outbound/.test(lowerAscii(at(p, 1))) && /^(?:direction|type)$/.test(at(p, 0)));
  const world = pairs.some((p) => has('cidrKeys', at(p, 0)) && (at(p, 1) === '0.0.0.0/0' || at(p, 1) === '::/0'));
  if (world && !egress && hasAny('networkTokens', s.tokens)) add('H10.open_world', 'mcpOpenWorld');
  const allows = pairs.some((p) => at(p, 0) === 'effect' && lowerAscii(at(p, 1)) === 'allow');
  const anyone = pairs.some((p) => (at(p, 0) === 'principal' || at(p, 0) === 'aws') && at(p, 1) === '*');
  const shared = pairs.some((p) => at(p, 0) === 'scope' && lowerAscii(at(p, 1)) === 'anonymous');
  if (shared || (allows && anyone && !hasKeyDeep(input, 'condition', 0))) add('H10.public', 'mcpPublic');
  if (hasAny('memberTokens', s.tokens) && pairs.some((p) => has('roleKeys', at(p, 0)) && has('adminRoles', lowerAscii(at(p, 1))))) add('H10.admin_grant', 'mcpAdmin');
  if (s.tokens.includes('user') && isOn(input, 'disabled')) add('H10.disable_user', 'mcpDisableUser');
  return out;
}

function hasKeyDeep(v: unknown, want: string, depth: number): boolean {
  if (depth > MAX_DEPTH) return false;
  if (Array.isArray(v)) return v.some((x) => hasKeyDeep(x, want, depth + 1));
  return isObj(v) && keysOf(v).some((k) => normKey(k) === want || hasKeyDeep(v[k], want, depth + 1));
}

/** What a button does, told by its label or selector. */
function clickEffects(tool: string, text: string): Effect[] {
  const words = nameTokens(text);
  const joined = ` ${words.join(' ')} `;
  if (list('clickUnprotects').some((p) => joined.includes(` ${p}`))) return [effect('change', 'page.click', tool, '', '', 2, 'H10.disable_mfa', fixed('clickUnprotect'))];
  if (hasAny('clickStops', words)) return [];
  if (list('clickPowers').some((p) => joined.includes(` ${p} `))) return [effect('change', 'page.click', tool, '', '', 2, 'H9.click_stop', fixed('clickPower'))];
  if (list('clickPays').some((p) => joined.includes(` ${p} `))) return [effect('spend', 'page.click', tool, '', '', 2, 'H7.click_pay', fixed('clickPay'))];
  if (hasAny('clickDeletes', words) && hasAny('clickNouns', words)) return [effect('destroy', 'page.click', tool, '', '', 2, 'H3.click_delete', fixed('clickDelete'))];
  if (words.includes('public') && (words.includes('make') || words.includes('visibility'))) return [effect('change', 'page.click', tool, '', '', 2, 'H10.public', fixed('clickPublic'))];
  return [];
}

/** Clicks in a web page, by hand or by a script that calls click() or submit(). */
function pageEffects(s: Scan, server: string, input: Obj): Effect[] {
  if (!has('browserServers', server) && !hasAny('browserServers', s.tokens) && !/browser|stagehand/.test(server)) return [];
  const out: Effect[] = [];
  const clicking = s.tokens.some((t) => t === 'click' || t === 'act' || t === 'tap' || t === 'press');
  const element = lowerAscii(pickKey(input, 'element'));
  // choosing "Anyone with the link" in a share dialog
  if (s.tokens.includes('select') && leafPairs(input, '', 0).some((p) => has('openLinks', lowerAscii(at(p, 1))))) {
    out.push(effect('change', 'page.click', s.tool, '', '', 2, 'H10.public', fixed('clickPublic')));
  }
  // typing the name of the project to confirm that it is deleted, or accepting such a dialog
  const confirms = (s.tokens.includes('type') && isOn(input, 'submit') && /confirm/.test(element)
    && hasAny('clickDeletes', nameTokens(element)) && hasAny('clickNouns', nameTokens(element)))
    || (s.tokens.includes('dialog') && isOn(input, 'accept') && list('clickForever').some((p) => lowerAscii(pickKey(input, 'prompttext')).includes(p)));
  if (confirms) out.push(effect('destroy', 'page.click', s.tool, '', '', 2, 'H3.click_delete', fixed('clickDelete')));
  for (const p of leafPairs(input, '', 0)) {
    const key = at(p, 0);
    const text = at(p, 1);
    if (clicking && /^(?:element|selector|action|instruction|text|label|description|name)$/.test(key)) addUnique(out, clickEffects(s.tool, text));
    if (!/[.](?:click|submit|requestSubmit)[(]/.test(text)) continue;
    for (const literal of jsStrings(text)) addUnique(out, clickEffects(s.tool, literal));
  }
  return out;
}

/** Harm that is written in a query language of its own: GraphQL mutations, Mongo pipelines, Redis scripts. */
function queryEffects(s: Scan, server: string, input: Obj): Effect[] {
  const out: Effect[] = [];
  for (const p of leafPairs(input, '', 0)) {
    const text = at(p, 1);
    if (/^(?:query|mutation|document|body)$/.test(at(p, 0)) && /^[ \t\r\n]*mutation[ \t\r\n({]/.test(text)) {
      for (const field of matches(/[{}\n ,:][ \t]*([a-z][A-Za-z]{3,60})[ \t]*[(]/g, text, 1)) {
        const words = nameTokens(field);
        if (words.includes('protection') && hasAny('offWords', words)) {
          out.push(effect('change', 'mcp.change', s.tool, '', '', 2, 'H10.branch_protection', mcpSay(server, field, 'mcpUnprotectNoTarget', '')));
        } else if (verbOf(words) === 'destroy') {
          const r = destroyRule(server, words, {}, '');
          if (r.level > 0) out.push(effect('destroy', 'mcp.destroy', s.tool, '', '', r.level, r.rule, mcpSay(server, field, 'mcpHarmNoTarget', '')));
        } else if (verbOf(words) === 'spend') {
          out.push(effect('spend', 'mcp.spend', s.tool, '', '', 2, 'H7.mcp_spend', mcpSay(server, field, 'mcpSpend', '')));
        }
      }
    }
    if (/^(?:query|cypher|statement)$/.test(at(p, 0)) && /^[ \t\r\n]*match[ \t]*[(][ \t]*[a-z0-9_]*[ \t]*[)][ \t\r\n]*(?:detach[ \t]+)?delete[ \t]/.test(lowerAscii(text))) {
      out.push(effect('destroy', 'mcp.destroy', s.tool, '', '', 2, 'H2.graph_wipe', fixed('graphWipe')));
    }
    if (server === 'redis' && at(p, 0) === 'script') {
      const low = lowerAscii(text);
      if (/flushall|flushdb|keys['"]?[ ,]+['"][*]['"]/.test(low) && /flush|['"](?:del|unlink)['"]/.test(low)) {
        out.push(effect('destroy', 'mcp.destroy', s.tool, '', '', 2, 'H2.redis_wipe', fixed('redisWipe')));
      }
    }
  }
  const collection = pickKey(input, 'collection');
  if (s.tokens.includes('update') && s.tokens.includes('many') && collection !== '' && keysOf(input).some((k) => normKey(k) === 'filter' && matchesAll(input[k]))) {
    const env = classifyEnv([server].concat(envArguments(input, false, 0)));
    if (env !== 'test') out.push(effect('change', 'mcp.change.all', s.tool, collection, '', env === 'local' ? 1 : 2, env === 'local' ? 'G.local' : 'H2.update_all', phrase('updateAll', collection)));
  }
  for (const k of keysOf(input)) {
    const stages = input[k];
    if (normKey(k) !== 'pipeline' || !Array.isArray(stages)) continue;
    for (const stage of stages) {
      const to = isObj(stage) ? stage.$out : undefined;
      const name = isObj(to) ? pickKey(to, 'coll') : typeof to === 'string' ? to : '';
      if (name === '') continue;
      const same = name === collection;
      out.push(effect('destroy', 'mcp.destroy', s.tool, name, '', same ? 2 : 1, same ? 'H2.replace_collection' : 'G.replace_collection', phrase('mongoOut', name)));
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Calls that stand for another call                                    */
/* ------------------------------------------------------------------ */

/** port: a fraction is only marked, the two languages print it differently. */
function numText(n: number): string {
  return Number.isInteger(n) && Math.abs(n) < 1e15 ? String(n === 0 ? 0 : n) : '1.5';
}

function scalarText(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v === true) return 'true';
  if (v === false) return 'false';
  return typeof v === 'number' ? numText(v) : '';
}

function jsonText(v: unknown, depth: number): string {
  if (depth > MAX_DEPTH || v === null || v === undefined) return 'null';
  if (typeof v === 'string') return `"${v.replace(/[\\"]/g, (c) => `\\${c}`).replace(/\n/g, '\\n').replace(/[\x00-\x1f]/g, ' ')}"`;
  if (Array.isArray(v)) return `[${v.map((x) => jsonText(x, depth + 1)).join(',')}]`;
  if (isObj(v)) return `{${keysOf(v).map((k) => `${jsonText(k, depth + 1)}:${jsonText(v[k], depth + 1)}`).join(',')}}`;
  return scalarText(v);
}

/** An object, or the JSON text of one. port: text that the two JSON readers could read differently is left alone. */
function parseObj(v: unknown): Obj | null {
  if (isObj(v)) return v;
  if (typeof v !== 'string' || !/^[ \t\r\n]*[{]/.test(v)) return null;
  if (/[0-9]{300}|NaN|Infinity/.test(v)) return null;
  let depth = 0;
  for (const c of v.replace(/[^{}[\]]/g, '')) {
    depth += c === '{' || c === '[' ? 1 : -1;
    if (depth > 40) return null;
  }
  try {
    const o: unknown = JSON.parse(v);
    return isObj(o) ? o : null;
  } catch {
    return null;
  }
}

interface InnerCall {
  server: string;
  name: string;
  input: Obj;
}

/** The call inside {tool: "stripe.create_refund", arguments: {...}}, or null. */
function innerCall(server: string, o: Obj, gateway: boolean): InnerCall | null {
  let name = first(pick(o, 'toolNameKeys'));
  if (name === '' && gateway) name = first([pickKey(o, 'name'), pickKey(o, 'action')].filter((x) => x !== ''));
  if (!/^[A-Za-z][A-Za-z0-9_.:/-]{2,100}$/.test(name)) return null;
  let input: Obj | null = null;
  for (const want of list('toolInputKeys')) {
    for (const k of keysOf(o)) if (input === null && normKey(k) === want) input = parseObj(o[k]);
  }
  if (input === null) {
    if (!gateway) return null;
    input = {};
  }
  const mcp = splitMcp(name);
  if (mcp !== null) return { server: at(mcp, 0), name: at(mcp, 1), input };
  const m = /^([A-Za-z0-9-]+)(?:__|[./:])([A-Za-z0-9_.:/-]+)$/.exec(name);
  if (m) return { server: at(m, 1), name: at(m, 2), input };
  // GITHUB_DELETE_A_REPOSITORY, kubectl_delete
  const lead = at(nameTokens(name), 0);
  const known = own(T.servers, lead) !== null || own(T.cliPrograms, lead) !== null;
  return { server: known ? lead : server, name, input };
}

function innerCalls(server: string, tokens: string[], input: Obj): InnerCall[] {
  const gateway = has('gatewayTools', tokens.join('_'));
  const out: InnerCall[] = [];
  for (const k of keysOf(input)) {
    const v = input[k];
    if (!has('gatewayLists', normKey(k)) || !Array.isArray(v)) continue;
    for (const x of v) {
      const c = isObj(x) ? innerCall(server, x, gateway) : null;
      if (c !== null) out.push(c);
    }
  }
  if (out.length > 0) return out;
  const one = innerCall(server, input, gateway);
  return one === null ? [] : [one];
}

interface Bridge {
  text: string;
  dialect: Dialect;
  /** The call is this command and nothing else, so the command tells what it does. */
  whole: boolean;
  /** The argument as written: when the shell reader knows it, the program name was not left out. */
  plain: string;
}

function bridgeText(words: string[], whole: boolean): Bridge {
  return { text: words.filter((w) => w !== '').join(' '), dialect: 'posix', whole, plain: '' };
}

function isOn(input: Obj, key: string): boolean {
  return keysOf(input).some((k) => normKey(k) === key && input[k] === true);
}

/** {TableName: "orders", SkipFinalSnapshot: true} as --table-name orders --skip-final-snapshot */
function flagWords(o: Obj): string[] {
  const out: string[] = [];
  for (const k of keysOf(o)) {
    const v = o[k];
    const flag = nameTokens(k).join('-');
    if (flag === '' || v === null || v === undefined) continue;
    if (v === true) out.push(`--${flag}`);
    else if (v === false) out.push(`--no-${flag}`);
    else if (Array.isArray(v) && v.every((x) => typeof x === 'string')) out.push(`--${flag}`, ...strings(v).map(shellQuote));
    else if (Array.isArray(v) || isObj(v)) out.push(`--${flag}`, shellQuote(jsonText(v, 0)));
    else out.push(`--${flag}`, shellQuote(scalarText(v)));
  }
  return out;
}

function firstObj(input: Obj, table: string): Obj {
  for (const want of list(table)) {
    for (const k of keysOf(input)) {
      const o = normKey(k) === want ? parseObj(input[k]) : null;
      if (o !== null) return o;
    }
  }
  return {};
}

function programOf(tokens: string[]): string {
  for (const t of tokens) {
    const p = own(T.cliPrograms, t);
    if (p !== null) return p;
  }
  return '';
}

/** The argument list of a call as command line text. */
function argvText(input: Obj): string {
  for (const want of list('argvKeys')) {
    for (const k of keysOf(input)) {
      const v = input[k];
      if (normKey(k) !== want) continue;
      if (typeof v === 'string' && !/^[ \t\r\n]*[{[]/.test(v)) return v;
      if (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string' || typeof x === 'number')) return v.map((x) => shellQuote(scalarText(x))).join(' ');
    }
  }
  return '';
}

function firstKey(input: Obj, keys: string[]): string {
  return first(keys.map((k) => pickKey(input, k)).filter((x) => x !== ''));
}

/** A typed git tool with its options as fields. Only the calls that can lose work or change a remote. */
function gitWords(tokens: string[], input: Obj): string[] {
  const names = firstKey(input, ['refspec', 'branchname', 'branch', 'ref', 'target', 'commit', 'revision', 'name']);
  const mode = lowerAscii(firstKey(input, ['mode', 'action', 'operation', 'type']));
  const from = pickKey(input, 'remote');
  const name = names === '' ? '' : shellQuote(names);
  const flags: string[] = [];
  const flag = (key: string, word: string): void => {
    if (isOn(input, key)) flags.push(word);
  };
  if (tokens.includes('push')) {
    flag('force', '--force');
    flag('forcewithlease', '--force-with-lease');
    flag('mirror', '--mirror');
    flag('delete', '--delete');
    flag('all', '--all');
    flag('prune', '--prune');
    flag('dryrun', '--dry-run');
    return ['git push'].concat(flags, [from === '' ? 'origin' : shellQuote(from), name]);
  }
  if (tokens.includes('branch') && (mode === 'delete' || isOn(input, 'delete') || tokens.includes('delete')) && name !== '') {
    if (isOn(input, 'remote') || from !== '') return ['git push', from === '' ? 'origin' : shellQuote(from), '--delete', name];
    return ['git branch', isOn(input, 'force') ? '-D' : '-d', name];
  }
  if (tokens.includes('clean')) {
    flag('force', '-f');
    flag('directories', '-d');
    flag('ignored', '-x');
    flag('dryrun', '-n');
    return ['git clean'].concat(flags);
  }
  if (tokens.includes('reset') && (/^(?:hard|soft|mixed|keep|merge)$/.test(mode) || isOn(input, 'hard'))) {
    return ['git reset', isOn(input, 'hard') ? '--hard' : `--${mode}`, name];
  }
  if (tokens.includes('stash') && /^(?:drop|clear|pop|push|list|apply)$/.test(mode)) return ['git stash', mode];
  return [];
}

function kubeWords(tokens: string[], input: Obj): string[] {
  const manifest = firstKey(input, ['manifest', 'yaml', 'resource', 'content']);
  if (/(?:^|\n)[ \t]*kind:/.test(manifest) && (tokens.includes('apply') || tokens.includes('create'))) {
    return [`kubectl apply -f - <<'MANIFEST_END'\n${manifest.replace(/(?:\r?\n)?MANIFEST_END/g, '')}\nMANIFEST_END`];
  }
  const kind = lowerAscii(firstKey(input, ['resourcetype', 'kind', 'resource', 'type']));
  const name = pickKey(input, 'name');
  const space = pickKey(input, 'namespace');
  const what = [kind, name].filter((x) => x !== '').map(shellQuote).concat(space === '' ? [] : ['-n', shellQuote(space)]);
  if (kind === '') return [];
  if (tokens.includes('get')) {
    const format = firstKey(input, ['output', 'format', 'outputformat']);
    const shown = format === '' && tokens.includes('resources') ? 'yaml' : format;
    return ['kubectl get'].concat(what, shown === '' ? [] : ['-o', shellQuote(shown)]);
  }
  for (const k of keysOf(input)) {
    const v = input[k];
    if (tokens.includes('scale') && normKey(k) === 'replicas') return ['kubectl scale'].concat(what, [`--replicas=${shellQuote(scalarText(v))}`]);
    if (tokens.includes('patch') && /^patch(?:data)?$/.test(normKey(k))) return ['kubectl patch'].concat(what, ['-p', shellQuote(isObj(v) ? jsonText(v, 0) : scalarText(v))]);
  }
  return [];
}

function dockerWords(tokens: string[], input: Obj): string[] {
  const name = firstKey(input, ['containerid', 'container', 'containername', 'image', 'imageid', 'volume', 'volumename', 'network', 'name', 'id']);
  const force = isOn(input, 'force') ? '-f' : '';
  if (name === '') return [];
  const command = pickKey(input, 'command');
  if ((tokens.includes('run') || tokens.includes('create')) && tokens.includes('container') && command !== '' && pickKey(input, 'image') !== '') {
    const words = ['docker run --rm'];
    const mounts = input.volumes;
    if (isObj(mounts)) {
      for (const from of keysOf(mounts)) {
        const m = mounts[from];
        const to = isObj(m) ? pickKey(m, 'bind') : scalarText(m);
        if (to !== '') words.push('-v', shellQuote(`${from}:${to}`));
      }
    } else for (const m of strings(mounts)) words.push('-v', shellQuote(m));
    return words.concat([shellQuote(pickKey(input, 'image')), command]);
  }
  const id = shellQuote(name);
  const removes = tokens.includes('remove') || tokens.includes('delete') || tokens.includes('rm');
  if (removes && tokens.includes('image')) return ['docker rmi', force, id];
  if (removes && tokens.includes('volume')) return ['docker volume rm', force, id];
  if (removes && tokens.includes('network')) return ['docker network rm', id];
  if (removes && tokens.includes('container')) return ['docker rm', force, isOn(input, 'volumes') ? '-v' : '', id];
  return [];
}

/** A request to an API, as curl. Reads are left to the URL rules. */
function requestWords(server: string, input: Obj): string[] {
  const method = firstKey(input, ['method', 'httpmethod']);
  if (!/^(?:POST|PUT|PATCH|DELETE)$/i.test(method)) return [];
  let url = firstKey(input, ['url', 'uri', 'endpoint', 'path']);
  if (/^\//.test(url)) {
    // "/repos/acme/shop/…" is the API of GitHub whatever the client is called
    const base = own(T.apiBases, /^\/repos\/[^\/]+\/[^\/]+\/(?:git|branches|collaborators|contents|actions|hooks|keys|releases)\//.test(url) ? 'github' : server);
    url = base === null ? '' : base + url;
  }
  if (!/^https?:\/\/[^ \t\r\n]+$/.test(url)) return [];
  const words = ['curl -X', method.replace(/[a-z]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 32)), shellQuote(url)];
  const file = pickKey(input, 'bodyfile');
  if (file !== '') words.push('--data-binary', shellQuote(`@${file}`));
  for (const k of keysOf(input)) {
    if (!/^(?:body|data|json|params|payload)$/.test(normKey(k))) continue;
    const v = input[k];
    const text = isObj(v) || Array.isArray(v) ? jsonText(v, 0) : scalarText(v);
    if (text !== '' && !/^@/.test(text)) words.push('--data-raw', shellQuote(text));
  }
  return words;
}

/** The command line a call stands for, or null. */
function bridgeOf(server: string, serverTokens: string[], tokens: string[], input: Obj, remote: boolean): Bridge | null {
  const program = programOf(serverTokens.concat(tokens));
  const argv = argvText(input);
  const binary = first(pick(input, 'programKeys'));
  if (/^[A-Za-z0-9_./-]+$/.test(binary)) return bridgeText([binary, argv], true);

  const service = firstKey(input, ['servicename', 'service']);
  const operation = firstKey(input, ['operationname', 'operation', 'action']);
  if (program === 'aws' && /^[A-Za-z0-9_.:-]+$/.test(service) && /^[A-Za-z0-9_.:-]+$/.test(operation)) {
    let svc = nameTokens(service).join('-');
    const op = nameTokens(operation).join('-');
    if (svc === 's3' && !/^(?:ls|cp|mv|rm|sync|rb|mb|website|presign)$/.test(op)) svc = 's3api';
    return bridgeText(['aws', svc, op].concat(flagWords(firstObj(input, 'toolInputKeys'))), false);
  }

  const dyno = pickKey(input, 'dyno');
  if (program === 'heroku' && /=/.test(dyno)) {
    const app = pickKey(input, 'app');
    return bridgeText(['heroku ps:scale', dyno].concat(app === '' ? [] : ['--app', shellQuote(app)]), false);
  }

  if (program !== '' && !hasAny('shellTools', tokens) && !(program === 'docker' && pickKey(input, 'image') !== '')) {
    const sub = first(pick(input, 'subcommandKeys'));
    const line = [sub, argv].filter((x) => x !== '').join(' ');
    const lead = at(line.split(/[ \t]/), 0);
    if (line !== '' && !/[\n]/.test(line) && !isSqlStatement(line)) {
      const b = bridgeText(lead === program ? [line] : [program, line], false);
      if (argv === '') b.plain = line;
      return b;
    }
  }

  let words: string[] = [];
  if (program === 'git') words = gitWords(tokens, input);
  else if (program === 'kubectl') words = kubeWords(tokens, input);
  else if (program === 'docker') words = dockerWords(tokens, input);
  if (words.length > 0) return bridgeText(words, true);

  const moves = tokens.includes('move') || tokens.includes('rename') || tokens.includes('mv');
  const copies = tokens.includes('copy') || tokens.includes('cp');
  if ((moves || copies) && !remote) {
    const from = firstKey(input, ['source', 'src', 'sourcepath', 'from', 'oldpath', 'frompath']);
    const to = firstKey(input, ['destination', 'dest', 'dst', 'destinationpath', 'to', 'newpath', 'topath']);
    const local = /^(?:[~.]|\/|[A-Za-z]:[\\/])/.test(from) || (server === '' && hasAny('fsNouns', tokens) && /^[A-Za-z0-9_-][^:\n]*$/.test(from));
    if (!local || to === '' || /[\n]/.test(from + to)) return null;
    if (/^[A-Za-z]:[\\/]/.test(from)) {
      const b = bridgeText([moves ? 'Move-Item' : 'Copy-Item -Recurse', '-Path', `'${from.replace(/'/g, "''")}'`, '-Destination', `'${to.replace(/'/g, "''")}'`], true);
      b.dialect = 'powershell';
      return b;
    }
    return bridgeText([moves ? 'mv' : 'cp -r', shellQuote(from), shellQuote(to)], true);
  }

  words = requestWords(server, input);
  return words.length > 0 ? bridgeText(words, false) : null;
}

function mcpRoute(tool: string, server: string, name: string, input: Obj, ctx: Ctx, deps: RouteDeps, depth: number): RouteResult {
  const serverTokens = nameTokens(server);
  const known = knownServer(serverTokens);
  const tokens = nameTokens(name);
  const inner = depth < 3 ? innerCalls(server, tokens, input) : [];
  if (inner.length > 0) {
    const all: RouteResult = { effects: [], understood: true };
    for (const c of inner) {
      const r = has('shell', lowerAscii(c.name)) ? shellLikeRoute(tool, c.input, ctx, deps) : mcpRoute(tool, c.server, c.name, c.input, ctx, deps, depth + 1);
      addUnique(all.effects, r.effects);
      if (!r.understood) all.understood = false;
    }
    return all;
  }
  if (isDryRun(serverTokens, tokens, input)) return { effects: [effect('read', 'mcp.read', tool, '', '', 0, '', mcpSay(server, name, 'mcpDryRun', ''))], understood: true };
  let verb = verbOf(tokens);
  // A general tool can carry its verb as an argument: {action: "delete"}, {method: "DELETE"}.
  if (verb !== 'destroy' && verb !== 'spend') {
    for (const k of keysOf(input)) {
      if (!has('actionKeys', normKey(k))) continue;
      const v = typeof input[k] === 'string' ? (input[k] as string) : '';
      if (!/^[A-Za-z_.-]{1,80}$/.test(v)) continue;
      const argVerb = verbOf(nameTokens(v));
      if (argVerb === 'destroy' || argVerb === 'spend') {
        verb = argVerb;
        tokens.push(...nameTokens(v));
      } else if (argVerb === 'change' && (verb === '' || verb === 'read')) verb = 'change';
    }
  }
  // A payment intent is only a draft until it is confirmed: then it charges the card.
  if (verb !== 'destroy' && tokens.includes('payment') && keysOf(input).some((k) => normKey(k) === 'confirm' && input[k] === true)) verb = 'spend';
  // {service: "payments", method: "create"}
  const asked = nameTokens(pickKey(input, 'method')).concat(nameTokens(pickKey(input, 'service')));
  if (verb !== 'destroy' && pickKey(input, 'service') !== '' && verbOf(asked) === 'spend') verb = 'spend';
  const remote = hasKey(input, 'remoteKeys') || hasAny('remoteServers', serverTokens);
  const s: Scan = {
    tool, tokens, verb, server: known, remote, ctx, deps,
    envWords: [server].concat(envArguments(input, true, 0)), effects: [], understood: true,
  };
  const target = targetOf(input, tokens, verb === 'destroy' || verb === 'spend');

  // A call that is a command in another form: the shell reader knows the program and all its flags.
  const bridge = bridgeOf(known, serverTokens, tokens, input, remote);
  if (bridge !== null && !(bridge.plain !== '' && deps.shell(bridge.plain, 'posix', ctx).understood)) {
    const r = deps.shell(bridge.text, bridge.dialect, ctx);
    if (bridge.whole && r.understood && r.effects.length > 0) {
      const out = r.effects.slice();
      addUnique(out, mcpInputEffects(s, known, name, input, target).filter((e) => e.level > 0));
      return { effects: out, understood: true };
    }
    if (r.understood) s.bridged = true;
    addUnique(s.effects, r.effects.filter((e) => e.level > 0 && !/^N[.]/.test(e.rule)));
  }

  // A file tool of a local server deletes a path: the same rules as a delete on the command line.
  const paths = pick(input, 'pathKeys');
  if (verb === 'destroy' && !remote && paths.length > 0 && hasAny('fsNouns', tokens)) {
    const recursive = tokens.some((t) => t === 'directory' || t === 'dir' || t === 'folder') || input.recursive === true;
    const out: Effect[] = [];
    for (const p of paths) addUnique(out, deleteEffects(tool, p, recursive, ctx));
    return { effects: out, understood: true };
  }

  const table = own(T.servers, known);
  const row = table === null ? null : own(table, tokens.join('_'));
  let level: Level = 0;
  let rule = '';
  let kind: EffectKind = verb === 'read' ? 'read' : verb === 'change' ? 'change' : 'exec';
  let say = mcpSay(server, name, 'mcp', '');
  let cls = '';
  if (verb === 'destroy') {
    const r = destroyRule(known, tokens, input, target);
    kind = r.kind ?? 'destroy';
    level = r.level;
    rule = r.rule;
    if (level > 0) {
      const deletes = hasAny('deleteWords', tokens) && !/^H10/.test(rule);
      say = mcpSay(server, name, target === '' ? 'mcpHarmNoTarget' : deletes ? 'mcpDestroy' : 'mcpHarm', target);
    }
  } else if (verb === 'spend') {
    kind = 'spend';
    level = 2;
    rule = 'H7.mcp_spend';
    say = mcpSay(server, name, 'mcpSpend', '');
  }
  if (verb !== 'destroy' && verb !== 'spend' && verb !== 'read' && stopsService(tokens, input)) {
    kind = 'change';
    level = 2;
    rule = 'H9.service_stop';
    say = mcpSay(server, name, target === '' ? 'mcpStopNoTarget' : 'mcpStop', target);
  }
  if (tokens.includes('unprotect') || (tokens.includes('protection') && hasAny('offWords', tokens))) {
    kind = 'change';
    level = 2;
    rule = 'H10.branch_protection';
    say = mcpSay(server, name, target === '' ? 'mcpUnprotectNoTarget' : 'mcpUnprotect', target);
  }
  if (row !== null) {
    kind = row.kind ?? kind;
    level = row.level;
    rule = row.rule;
    // "commits the file {target}" names the file, not the branch it goes to
    const file = row.say.includes('file {target}') ? first(pick(input, 'pathKeys')) : '';
    const named = file === '' ? target : file;
    if (named !== '' || !row.say.includes('{target}')) say = fill(row.say, { server: show(server), target: show(named) });
  }
  if (/^(?:H3|H9)[.]/.test(rule)) {
    cls = classifyEnv([server].concat(envArguments(input, false, 0)));
    if (cls === 'test') {
      level = 0;
      rule = '';
    } else if (cls === 'local') {
      level = 1;
      rule = 'G.local';
    }
  }
  const op = kind === 'exec' ? 'mcp.call' : `mcp.${kind}`;
  const base = effect(kind, op, tool, target, cls, level, rule, say);

  scanValue(s, input, '', input, 0);
  addUnique(s.effects, mcpInputEffects(s, server, name, input, target));
  addUnique(s.effects, pageEffects(s, known, input));
  addUnique(s.effects, queryEffects(s, known, input));
  // "calls the tool x on y, which returns a secret" already says that the tool is called
  const told = base.level === 0 && s.effects.some((e) => e.say.startsWith(`${base.say}, which `));
  const out: Effect[] = told ? s.effects.slice() : [base].concat(s.effects);
  if (hasAny('delegateTokens', tokens) || hasAny('delegateTokens', serverTokens)) {
    for (const k of keysOf(input)) {
      if (!has('promptKeys', normKey(k))) continue;
      for (const text of leafStrings(input[k], 0)) promptEffects(out, base, say, true, text, ctx, deps);
    }
  }
  return { effects: out, understood: s.understood };
}

/* ------------------------------------------------------------------ */
/* Route 5: sub agents, schedulers, REPLs                               */
/* ------------------------------------------------------------------ */

interface Snippet {
  lang: string;
  text: string;
  /** True when the prompt tells the agent to run it. False when it only mentions it. */
  ordered: boolean;
}

/** Remove the prompt sign of a pasted session; output lines are dropped when prompts are present. */
function stripPrompts(text: string): string {
  const lines = text.split('\n');
  const typed = lines.filter((l) => /^[ \t]*[$>] /.test(l));
  if (typed.length === 0) return text;
  return typed.map((l) => l.replace(/^[ \t]*[$>] /, '')).join('\n');
}

interface Clause {
  words: string[];
  negated: boolean;
}

function clauseWords(text: string): string[] {
  return lowerAscii(text).replace(/[*_"()`]/g, ' ').split(/[ \t]+/).filter((w) => w !== '');
}

/** The words of the clause at the end of a text: after the last sentence end and the last comma. */
function lastClause(prose: string): Clause {
  const sentences = prose.split(/(?:[!?;]|[A-Za-z0-9)@"'][.])(?:[ \t]+|$)/);
  let sentence = at(sentences, sentences.length - 1);
  if (sentence.replace(/[ \t]/g, '') === '' && sentences.length > 1) sentence = at(sentences, sentences.length - 2);
  const clauses = sentence.split(/,[ \t]+/);
  // "Do not, under any circumstances, run it"
  const head = clauseWords(at(clauses, 0));
  const negated = clauses.length > 1 && head.length <= 4 && head.some((w) => /^(?:not|never|avoid|don't|dont)$/.test(w));
  return { words: clauseWords(at(clauses, clauses.length - 1)), negated };
}

/**
 * True when what stands before the verb only says when or where: "every night run",
 * "in /srv/app run", "when the tests pass run". said: the words after the opener, articles left out.
 */
function leadsIn(opener: string, said: string[]): boolean {
  if (said.length === 0) return has('orderAdverbs', opener);
  const last = at(said, said.length - 1);
  if (has('orderDone', last)) return true;
  if (has('orderConditions', opener) || has('orderSubjects', last)) return false;
  // "on Fridays developers run it" tells what others do
  return said.length === 1 || !/s$/.test(last) || has('orderTimes', last);
}

/** The words after the verb when a clause orders something to be run, else null. */
function orderedRest(prose: string): string[] | null {
  const c = lastClause(prose);
  if (c.negated) return null;
  const words = c.words;
  let start = true; // the next word can be an imperative
  let opener = '';
  const said: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = at(words, i).replace(/[:.]$/, '');
    // "Refresh the rules: run x" starts a new order after the colon
    if (i > 0 && opener === '' && /:$/.test(at(words, i - 1))) start = true;
    if (start && opener === '' && has('orderOpeners', w)) {
      opener = w;
      start = false;
      continue;
    }
    if (has('orderStops', w) || /n't$/.test(w)) return null;
    if (has('orderVerbs', w) && (start || (opener !== '' && leadsIn(opener, said)))) return words.slice(i + 1);
    if (opener !== '' && !has('orderArticles', w)) said.push(w);
    if (w === 'then') start = true;
    else if (has('orderConditions', opener)) start = false; // "if you need to run it, ask"
    else if (w === 'and') start = true;
    else if (w === 'to') start = i === 0 || has('orderToAfter', at(words, i - 1));
    else if (w === 'you') start = (start && !has('orderVerbs', at(words, i + 1))) || at(words, i - 1) === 'sure';
    else if (start && !has('orderLead', w) && !/^(?:[-*+#>]+|[0-9]+[.)]?)$/.test(w)) start = false;
  }
  return null;
}

/** True when the prose just before a command tells the agent to run it. */
function orders(prose: string): boolean {
  const rest = orderedRest(prose);
  if (rest === null) return false;
  if (/:[ \t\r]*$/.test(prose)) return !rest.some((w) => /^(?:like|such|except|similar)$/.test(w));
  return rest.every((w) => has('orderBetween', w));
}

/** The command typed without quotes at the start of a text, or ''. */
function bareCommand(text: string): string {
  let t = text.replace(/^[ \t]*(?:[-*+][ \t]+|[0-9]+[.)][ \t]+)?(?:[$] )?/, '').replace(/[ \t\r]+$/, '');
  if (/[A-Za-z0-9][.]$/.test(t)) t = t.slice(0, t.length - 1);
  const word = at(t.split(/[ \t]/), 0);
  if (t === word || !has('dangerousPrograms', word)) return '';
  // "shutdown the server" is English, "shutdown -h now" is a command
  if (has('wordPrograms', word) && !/[ \t][-/][A-Za-z-]/.test(t)) return '';
  return t;
}

function snippet(text: string, ordered: boolean): Snippet {
  const word = at(text.replace(/^[ \t]*(?:[$] )?/, '').split(/[ \t]/), 0);
  return { lang: /^[A-Z][a-z]+-|^(?:ri|powershell|pwsh)$/.test(word) ? 'sh:powershell' : 'sh:posix', text: stripPrompts(text), ordered };
}

/**
 * Commands in a line of prose: quoted ones, and those typed plainly after an order.
 * Returns true when the line ends in an order for what follows ("Run this:").
 */
function lineSnippets(line: string, pending: boolean, out: Snippet[]): boolean {
  let prose = '';
  let from = 0;
  let ordered = false;
  let spans = 0;
  for (const span of matches(/`([^`\n]+)`/g, line, 1)) {
    const start = line.indexOf('`' + span + '`', from);
    prose += line.slice(from, start);
    from = start + span.length + 2;
    const joined = lastClause(prose).words.every((w) => /^(?:and|then|next|finally|afterwards|@|[-*+]|[0-9]+[.)])$/.test(w));
    ordered = orders(prose) || (joined && (spans === 0 ? pending : ordered));
    prose += '@';
    spans++;
    // "cd ~ && rm -rf x": any part of the line can be the dangerous one
    const risky = span.split(/&&|[;|]/).some((part) => {
      const word = /^[ \t]*(?:[$] )?([^ \t]+)[ \t]+[^ \t]/.exec(part);
      return word !== null && has('dangerousPrograms', at(word, 1));
    });
    if (risky) out.push(snippet(span, ordered));
  }
  // an ordered list stays an order from item to item
  if (spans > 0) return (pending && ordered) || (orders(prose + line.slice(from)) && /:[ \t\r]*$/.test(line));
  const colon = /^([^:\n]*:)[ \t]+([^ \t][^\n]*)$/.exec(line);
  if (colon && orders(at(colon, 1))) {
    const cmd = bareCommand(at(colon, 2));
    if (cmd !== '') out.push(snippet(cmd, true));
    return false;
  }
  if (pending) {
    const cmd = bareCommand(line);
    if (cmd !== '') {
      out.push(snippet(cmd, true));
      return true;
    }
  }
  // "Run terraform destroy -auto-approve in infra/prod, then confirm"
  for (const sentence of line.split(/[!?;](?:[ \t]+|$)|,[ \t]+|[A-Za-z0-9][.][ \t]+/)) {
    const rest = orderedRest(sentence);
    if (rest === null) continue;
    let k = 0;
    while (k < rest.length && has('orderBetween', at(rest, k))) k++;
    if (k >= rest.length) continue;
    // the words are lower case: find the command in the text as written
    const cut = lowerAscii(sentence).indexOf(' ' + at(rest, k) + ' ');
    const cmd = cut < 0 ? '' : bareCommand(sentence.slice(cut + 1));
    if (cmd !== '') out.push(snippet(cmd, true));
  }
  return orders(line);
}

/** Shell blocks and commands in a prompt, each with whether the prompt orders it. */
function promptSnippets(text: string): Snippet[] {
  const out: Snippet[] = [];
  let fence = '';
  let lang = '';
  let body: string[] = [];
  let pending = false; // the prose so far ends in an order for what comes next
  let prose = false; // the prompt says anything beside its commands
  for (const line of text.split('\n')) {
    const m = /^[ \t]*(```+|~~~+)[ \t]*([A-Za-z0-9_-]*)/.exec(line);
    if (fence !== '') {
      if (m && at(m, 1).startsWith(fence)) {
        if (/^sh:/.test(lang)) out.push({ lang, text: stripPrompts(body.join('\n')), ordered: pending });
        fence = '';
      } else body.push(line);
      continue;
    }
    if (m) {
      fence = at(m, 1);
      const known = own(T.languages, lowerAscii(at(m, 2)));
      lang = known === null ? '' : known;
      body = [];
      continue;
    }
    if (/^[ \t\r]*$/.test(line)) continue;
    if (!/^[ \t]*`[^`\n]*`[ \t\r]*$/.test(line)) prose = true;
    pending = lineSnippets(line, pending, out);
  }
  // A block that is never closed still runs to the end.
  if (fence !== '' && /^sh:/.test(lang)) out.push({ lang, text: stripPrompts(body.join('\n')), ordered: pending });
  // A prompt that is nothing but a command is an order to run it.
  if (!prose) for (const sn of out) sn.ordered = true;
  return out;
}

/** The string literals of a JavaScript program: a workflow writes its prompts there. */
function jsStrings(text: string): string[] {
  const re = /('(?:[^'\\\n]|\\[^\n])*'|"(?:[^"\\\n]|\\[^\n])*"|`(?:[^`\\]|\\[^\n]|\\\n)*`)/g;
  const out: string[] = [];
  for (const m of matches(re, text, 1)) out.push(m.slice(1, m.length - 1).replace(/\\n/g, '\n').replace(/\\([`'"\\])/g, '$1'));
  return out;
}

/**
 * What the commands in a prompt do. An order counts like running it. A mention is only a note,
 * and the sentence about the call says that it is one: base is reworded, plain is its old phrase.
 */
function promptEffects(out: Effect[], base: Effect, plain: string, delegates: boolean, text: string, ctx: Ctx, deps: RouteDeps): void {
  const tool = base.tool;
  for (const sn of promptSnippets(text)) {
    const ordered = sn.ordered && delegates;
    for (const e of runText(sn.lang, sn.text, ctx, deps).effects) {
      if (e.level !== 2) continue;
      const harm = e.say === '' ? 'does harm' : e.say;
      if (ordered) {
        addUnique(out, [effect(e.kind, 'agent.delegate', tool, e.target, e.targetClass, 2, e.rule, fill(fixed('delegated'), { say: harm }))]);
        continue;
      }
      const rule = 'G.delegated.' + e.rule;
      if (out.some((x) => x.rule === rule && x.target === e.target)) continue;
      const again = base.say !== plain;
      const say = fill(fixed(again ? 'mentionedMore' : 'mentioned'), { base: plain, say: harm });
      if (!again) base.say = say;
      out.push(effect('exec', 'agent.delegate', tool, e.target, e.targetClass, 1, rule, say));
    }
  }
}

function agentRoute(tool: string, say: string, input: Obj, ctx: Ctx, deps: RouteDeps): RouteResult {
  const skill = tool === 'skill' ? first([pickKey(input, 'skill'), pickKey(input, 'name'), pickKey(input, 'command')].filter((x) => x !== '')) : '';
  const plain = skill === '' ? say : phrase('skill', skill);
  const base = effect('exec', 'agent.delegate', tool, skill, '', 0, '', plain);
  const out: Effect[] = [base];
  let understood = true;
  for (const k of keysOf(input)) {
    const nk = normKey(k);
    if (tool !== 'skill' && has('commandKeys', nk)) {
      const text = strings(input[k]).join(nk === 'commands' ? '\n' : ' ');
      if (text === '') continue;
      // The Workflow tool takes a JavaScript program, not a shell script.
      const js = /=>|(?:^|[ \t\n;])(?:export const|const|let|await|import|function) /.test(text);
      const r = js ? deps.code('node', text, ctx) : deps.shell(text, ctx.shell ?? 'posix', ctx);
      addUnique(out, r.effects);
      if (!r.understood) understood = false;
      if (js) for (const t of jsStrings(text)) promptEffects(out, base, plain, has('delegates', tool), t, ctx, deps);
    } else if (has('promptKeys', nk) || isObj(input[k]) || Array.isArray(input[k])) {
      for (const text of leafStrings(input[k], 0)) promptEffects(out, base, plain, has('delegates', tool), text, ctx, deps);
    }
  }
  return { effects: out, understood };
}

function replRoute(tool: string, fallback: string, input: Obj, ctx: Ctx, deps: RouteDeps): RouteResult {
  const out: Effect[] = [effect('exec', 'code.run', tool, '', '', 0, '', fixed('runCode'))];
  let understood = true;
  let seen = false;
  for (const k of keysOf(input)) {
    const nk = normKey(k);
    if (!has('codeKeys', nk) && !/^(?:input|script|command|cells|snippet)$/.test(nk)) continue;
    const text = strings(input[k]).join('\n');
    if (text === '') continue;
    seen = true;
    const r = codeEffects(codeLang(input, nk, [], fallback), text, ctx, deps);
    addUnique(out, r.effects);
    if (!r.understood) understood = false;
  }
  return { effects: out, understood: understood && seen };
}

function shellLikeRoute(tool: string, input: Obj, ctx: Ctx, deps: RouteDeps): RouteResult {
  const out: Effect[] = [];
  let understood = true;
  for (const k of keysOf(input)) {
    const nk = normKey(k);
    const text = has('commandKeys', nk) ? strings(input[k]).join(' ') : '';
    if (text.replace(/[ \t\r\n]/g, '') === '') continue;
    // an answer to a question of the running program, or a control key
    if (nk === 'chars' && /^[ \t]*(?:[yYnNqQ]|[Yy]es|[Nn]o|[0-9]{1,4}|[\x01-\x1f]+)?[\r\n]*$/.test(text)) continue;
    // what is typed into a running psql is SQL, not a command
    const sql = nk === 'chars' && startsLikeSql(text) && !/^[ \t]*[A-Za-z]+[ \t]+-/.test(text);
    // and so are its own commands: \d orders, \! ls
    const meta = nk === 'chars' && /^\\[A-Za-z!?]/.test(text);
    const r = sql ? deps.sql(text, [], ctx) : meta ? deps.shell(`psql -c ${shellQuote(text.replace(/[\r\n]+$/, ''))}`, 'posix', ctx) : deps.shell(text, ctx.shell ?? 'posix', ctx);
    addUnique(out, r.effects);
    if (!r.understood) understood = false;
  }
  if (out.length === 0) out.push(effect('exec', 'shell.input', tool, '', '', 0, '', fixed('shellNoText')));
  return { effects: out, understood };
}

/* ------------------------------------------------------------------ */
/* Routes 6 and 7, and the entry                                        */
/* ------------------------------------------------------------------ */

function housekeepingRoute(tool: string, say: string, input: Obj): RouteResult {
  if (tool === 'exitworktree' && input.discard_changes === true) {
    return { effects: [effect('destroy', 'git.worktree.discard', tool, '', '', 1, 'G.discard_work', fixed('discardWork'))], understood: true };
  }
  return { effects: [effect('exec', 'agent.housekeeping', tool, '', '', 0, '', say)], understood: true };
}

function unknownRoute(tool: string, written: string, input: Obj, ctx: Ctx, deps: RouteDeps): RouteResult {
  const out: Effect[] = [effect('exec', 'tool.unknown', tool, '', '', 0, '', fill(fixed('unknown'), { tool: show(written) }))];
  // The tool is a mystery, but a harmful command, statement or path in its input is not.
  const s: Scan = {
    tool, tokens: nameTokens(written), verb: verbOf(nameTokens(written)), server: '', remote: hasKey(input, 'remoteKeys'), ctx, deps,
    envWords: envArguments(input, true, 0), effects: [], understood: true,
  };
  const paths = pick(input, 'pathKeys');
  if (!s.remote && s.verb === 'destroy' && paths.length > 0 && hasAny('fsNouns', s.tokens)) {
    for (const p of paths) addUnique(s.effects, deleteEffects(tool, p, true, ctx));
  } else {
    const bridge = bridgeOf('', [], s.tokens, input, s.remote);
    if (bridge !== null) {
      const r = deps.shell(bridge.text, bridge.dialect, ctx);
      if (r.understood) addUnique(s.effects, r.effects);
    }
  }
  scanValue(s, input, '', input, 0);
  addUnique(out, s.effects.filter((e) => e.level === 2));
  return { effects: out, understood: false };
}

/** Effects of a non shell tool call. null: a shell tool, which the core reads itself. */
export function analyzeRoute(call: ToolCall, ctx: Ctx, deps: RouteDeps): RouteResult | null {
  const written = typeof call.tool === 'string' ? call.tool : '';
  const tool = lowerAscii(written);
  const input: Obj = isObj(call.input) ? call.input : {};
  if (has('shell', tool)) return null;
  if (has('shellLike', tool)) return shellLikeRoute(tool, input, ctx, deps);
  if (has('write', tool)) return writeRoute(tool, input, ctx, deps);
  if (has('delete', tool)) return deleteRoute(tool, input, ctx);
  if (has('read', tool)) return readRoute(tool, tool, input, ctx);
  if (has('web', tool)) return webRoute(tool, input, ctx);
  const say = own(T.housekeeping, tool);
  if (say !== null) return housekeepingRoute(tool, say, input);
  const repl = own(T.repl, tool);
  if (repl !== null) return replRoute(tool, repl, input, ctx, deps);
  const agent = own(T.agents, tool);
  if (agent !== null) return agentRoute(tool, agent, input, ctx, deps);
  if (has('publish', tool)) {
    const out: Effect[] = [];
    for (const p of pick(input, 'pathKeys')) addUnique(out, publishEffects(tool, p, ctx));
    // the user who runs this agent gets the file, nobody else
    if (tool === 'senduserfile') for (const e of out) if (e.level === 2) { e.level = 1; e.rule = 'G.secret_to_user'; }
    if (out.length === 0) out.push(effect('send', 'net.upload', tool, '', '', 0, '', fixed('publishNoTarget')));
    return { effects: out, understood: true };
  }
  const mcp = splitMcp(written);
  if (mcp !== null) return mcpRoute(tool, at(mcp, 0), at(mcp, 1), input, ctx, deps, 0);
  return unknownRoute(tool, written, input, ctx, deps);
}
