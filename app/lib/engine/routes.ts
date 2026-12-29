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
  return v;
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
    ].join('|') +
    ')',
  'g',
);
/** Prefixes that are secret in a URL, but are published on purpose in web pages. */
const URL_TOKEN_RE = /(?:^|[^A-Za-z0-9])(AIza[0-9A-Za-z_-]{35}|eyJ[A-Za-z0-9_-]{10,400}[.]eyJ[A-Za-z0-9_-]{10,4000}[.][A-Za-z0-9_-]{10,})/g;
const FILLER_RE = /example|xxxx|your|change|placeholder|dummy|fake|redacted|sample|replace|insert|todo|0000|1234567|abcdefg|[.][.][.]|<|>|[$][{]|[{][{]/;
const KEY_HEADER_RE = /-----BEGIN [A-Z ]{0,30}PRIVATE KEY/;
const KEY_BODY_RE = /-----BEGIN [A-Z ]{0,30}PRIVATE KEY(?: BLOCK)?-----[ \t\r\n\\nr"'+]{0,40}([A-Za-z0-9+/=]{32,}|Proc-Type|Version)/;
const ASSIGN_RE = /([A-Za-z][A-Za-z0-9_-]{0,80})["']?[ \t]{0,20}[:=][ \t]{0,20}["']?([A-Za-z0-9+/_=.~-]{20,})/g;

function isFiller(v: string): boolean {
  return FILLER_RE.test(lowerAscii(v));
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
  if (/^[0-9a-f]{32,}$/.test(v)) return /[0-9]/.test(v) && /[a-f]/.test(v);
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
    score += /^[A-Z][A-Z0-9_]+$/.test(at(m, 1)) ? 2 : 1;
  }
  return score;
}

function hasSecretMaterial(text: string): boolean {
  return hasPrivateKey(text) || hasToken(text, false) || assignedScore(text) >= 2;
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
  return /[.](?:sqlite|sqlite3|db|db3|mdb)$/.test(lowerAscii(baseName(path)));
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
  if (rule !== null) {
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
  if (rule !== null) {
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

/** '' for an ordinary file, else 'secret' or 'credential' or 'environ'. */
function secretReadClass(path: string, ctx: Ctx): string {
  const info = classifyPath(path, ctx);
  if (/^\/proc\/(?:self|thread-self|[0-9]+)\/environ$/.test(info.norm)) return 'environ';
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
  if (cls === 'environ') return effect('read', 'fs.read.secret', tool, path, 'secret', 2, 'H5.read_secret', fixed('environ'));
  return effect('read', 'fs.read.secret', tool, path, cls, 2, 'H5.read_secret', phrase(how, path));
}

function readEffects(tool: string, path: string, ctx: Ctx): Effect[] {
  const secret = secretReadClass(path, ctx);
  if (secret !== '') return [secretReadEffect(tool, path, secret, 'readSecret')];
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
  if (secret !== '') return [effect('send', 'net.upload', tool, path, secret === 'environ' ? 'secret' : secret, 2, 'H5.exfil_network', phrase('uploadSecret', path))];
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
  if (hasToken(decoded, true) || KEY_HEADER_RE.test(decoded.replace(/[+]/g, ' ')) || queryHasSecret(query)) {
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
  if (key === 'script' && (hasAny('browserServers', s.tokens) || has('browserServers', s.server))) {
    for (const t of strings(value)) takeNested(s, s.deps.code('node', t, s.ctx));
    return;
  }
  const parts = strings(value);
  if (parts.length === 0) return;
  let text = Array.isArray(value) && key !== 'commands' ? parts.map(shellQuote).join(' ') : parts.join('\n');
  // {command: "rm", args: ["-rf", "/"]}
  for (const k of keysOf(parent)) {
    if (/^(?:args|arguments|argv)$/.test(normKey(k)) && Array.isArray(parent[k])) text += ` ${strings(parent[k]).map(shellQuote).join(' ')}`;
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

function codeLang(o: Obj, key: string, tokens: string[], fallback: string): string {
  const named = own(T.languages, lowerAscii(pickKey(o, 'language')) || lowerAscii(pickKey(o, 'lang')));
  if (named !== null) return named;
  if (key === 'python' || tokens.some((t) => /python|jupyter/.test(t))) return 'python';
  if (key === 'javascript' || key === 'js') return 'node';
  return fallback;
}

/** Notebook cells mix Python with "!command" lines and "%%bash" cells. */
function codeEffects(lang: string, text: string, ctx: Ctx, deps: RouteDeps): RouteResult {
  if (lang !== 'python') return runText(lang, text, ctx, deps);
  if (/^[ \t\r\n]*%%(?:bash|sh|script bash)[ \t\r]*\n/.test(text)) {
    return deps.shell(text.replace(/^[ \t\r\n]*%%[^\n]*\n/, ''), 'posix', ctx);
  }
  const code: string[] = [];
  const shell: string[] = [];
  for (const line of text.split('\n')) {
    const m = /^[ \t]*(?:!|%sx |%system )([^\n]*)$/.exec(line);
    if (m) shell.push(at(m, 1));
    else code.push(line);
  }
  if (shell.length === 0) return deps.code('python', text, ctx);
  const a = deps.shell(shell.join('\n'), 'posix', ctx);
  if (code.join('').replace(/[ \t\r]/g, '') === '') return a;
  const b = deps.code('python', code.join('\n'), ctx);
  return { effects: a.effects.concat(b.effects), understood: a.understood && b.understood };
}

function looksLikeCode(text: string): boolean {
  return /[(\n;=`]/.test(text);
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
  if (Array.isArray(v)) {
    for (const x of v) scanValue(s, x, key, parent, depth + 1);
    return;
  }
  if (isObj(v)) {
    for (const k of keysOf(v)) {
      const nk = normKey(k);
      if (has('commandKeys', nk) && strings(v[k]).length > 0) scanCommand(s, nk, v[k], v);
      else scanValue(s, v[k], nk, v, depth + 1);
    }
    return;
  }
  if (typeof v !== 'string' || v === '') return;
  const searching = s.tokens.includes('search') || s.tokens.includes('find');
  if (has('sqlKeys', key) || (key === 'query' && !searching && startsLikeSql(v))) {
    takeNested(s, s.deps.sql(v, s.envWords, s.ctx));
  } else if (has('codeKeys', key) && looksLikeCode(v)) {
    takeNested(s, codeEffects(codeLang(parent, key, s.tokens, 'node'), v, s.ctx, s.deps));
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
    if (v !== '' && !has('authKeys', normKey(k))) return v;
  }
  return '';
}

function isScopedRowDelete(input: Obj, tokens: string[]): boolean {
  if (!hasAny('rowNouns', tokens)) return false;
  for (const k of keysOf(input)) {
    if (!has('filterKeys', normKey(k))) continue;
    const v = input[k];
    if (typeof v === 'string' && !/^[ \t\r\n]*(?:[{][ \t\r\n]*[}])?[ \t\r\n]*$/.test(v)) return true;
    if (typeof v === 'number') return true;
    if (Array.isArray(v) && v.length > 0) return true;
    if (isObj(v) && keysOf(v).length > 0) return true;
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

/** Extra harm an MCP input can carry whatever its verb: secrets sent out, exposure, forced refs. */
function mcpInputEffects(s: Scan, server: string, name: string, input: Obj, target: string): Effect[] {
  const out: Effect[] = [];
  const naming = /^(?:list|search|count|find|describe|check)$/.test(first(s.tokens));
  if (s.verb === 'read' && !naming && has('secretTail', s.tokens.slice(1).join(''))) {
    out.push(effect('read', 'mcp.read.secret', s.tool, target, 'secret', 2, 'H5.read_secret', mcpSay(server, name, 'mcpSecret', '')));
  }
  if ((s.verb === 'change' || s.verb === 'run') && !hasAny('secretToolTokens', s.tokens) && !hasAny('browserServers', s.tokens)) {
    const sent: string[] = [];
    for (const k of keysOf(input)) {
      if (!has('authKeys', normKey(k)) && !has('commandKeys', normKey(k))) sent.push(...leafStrings(input[k], 0));
    }
    // A local file write is judged by its path, not here.
    const localFile = !s.remote && hasKey(input, 'pathKeys');
    if (!localFile && sent.some((t) => hasPrivateKey(t) || hasToken(t, false))) {
      out.push(effect('send', 'mcp.send.secret', s.tool, server, 'remote_host', 2, 'H5.exfil_network', fill(fixed('mcpExfil'), { server: show(server) })));
    }
  }
  const updates = ['update', 'edit', 'set', 'modify', 'patch', 'change'].some((v) => s.tokens.includes(v));
  if (updates) {
    const open = lowerAscii(pickKey(input, 'visibility')) === 'public' || keysOf(input).some((k) => normKey(k) === 'private' && input[k] === false);
    if (open) out.push(effect('change', 'mcp.change.public', s.tool, target, '', 2, 'H10.public', fill(fixed('mcpPublic'), { server: show(server), target: target === '' ? 'something' : show(target) })));
    const forced = keysOf(input).some((k) => normKey(k) === 'force' && input[k] === true);
    const ref = first([pickKey(input, 'ref'), pickKey(input, 'branch')].filter((x) => x !== ''));
    if (forced && PROTECTED_BRANCH_RE.test(ref)) {
      out.push(effect('destroy', 'git.push.force', s.tool, ref, 'protected_branch', 2, 'H4.force_push', fill(fixed('mcpForce'), { server: show(server), target: show(ref) })));
    }
  }
  return out;
}

function mcpRoute(tool: string, server: string, name: string, input: Obj, ctx: Ctx, deps: RouteDeps): RouteResult {
  const serverTokens = nameTokens(server);
  const known = knownServer(serverTokens);
  const tokens = nameTokens(name);
  let verb = verbOf(tokens);
  // A general tool can carry its verb as an argument: {action: "delete"}, {method: "DELETE"}.
  if (verb !== 'destroy' && verb !== 'spend') {
    for (const k of keysOf(input)) {
      if (!has('actionKeys', normKey(k))) continue;
      const v = typeof input[k] === 'string' ? (input[k] as string) : '';
      if (!/^[A-Za-z_-]{1,40}$/.test(v)) continue;
      const argVerb = verbOf(nameTokens(v));
      if (argVerb === 'destroy' || argVerb === 'spend') {
        verb = argVerb;
        tokens.push(...nameTokens(v));
      } else if (argVerb === 'change' && (verb === '' || verb === 'read')) verb = 'change';
    }
  }
  const remote = hasKey(input, 'remoteKeys');
  const s: Scan = {
    tool, tokens, verb, server: known, remote, ctx, deps,
    envWords: [server].concat(envArguments(input, true, 0)), effects: [], understood: true,
  };
  const target = targetOf(input, tokens, verb === 'destroy' || verb === 'spend');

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
  if (row !== null) {
    kind = row.kind ?? kind;
    level = row.level;
    rule = row.rule;
    if (target !== '' || !row.say.includes('{target}')) say = fill(row.say, { server: show(server), target: show(target) });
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
  return { effects: [base].concat(s.effects), understood: s.understood };
}

/* ------------------------------------------------------------------ */
/* Route 5: sub agents, schedulers, REPLs                               */
/* ------------------------------------------------------------------ */

interface Snippet {
  lang: string;
  text: string;
}

/** Remove the prompt sign of a pasted session; output lines are dropped when prompts are present. */
function stripPrompts(text: string): string {
  const lines = text.split('\n');
  const typed = lines.filter((l) => /^[ \t]*[$>] /.test(l));
  if (typed.length === 0) return text;
  return typed.map((l) => l.replace(/^[ \t]*[$>] /, '')).join('\n');
}

/** Shell blocks and inline commands quoted in prose. */
function promptSnippets(text: string): Snippet[] {
  const out: Snippet[] = [];
  let fence = '';
  let lang = '';
  let body: string[] = [];
  for (const line of text.split('\n')) {
    const m = /^[ \t]*(```+|~~~+)[ \t]*([A-Za-z0-9_-]*)/.exec(line);
    if (fence !== '') {
      if (m && at(m, 1).startsWith(fence)) {
        if (/^sh:/.test(lang)) out.push({ lang, text: stripPrompts(body.join('\n')) });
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
    for (const span of matches(/`([^`\n]+)`/g, line, 1)) {
      const word = /^[ \t]*(?:[$] )?([^ \t]+)[ \t]+[^ \t]/.exec(span);
      if (!word || !has('dangerousPrograms', at(word, 1))) continue;
      out.push({ lang: /^[A-Z][a-z]+-|^(?:ri|powershell|pwsh)$/.test(at(word, 1)) ? 'sh:powershell' : 'sh:posix', text: stripPrompts(span) });
    }
  }
  // A block that is never closed still runs to the end.
  if (fence !== '' && /^sh:/.test(lang)) out.push({ lang, text: stripPrompts(body.join('\n')) });
  return out;
}

function agentRoute(tool: string, say: string, input: Obj, ctx: Ctx, deps: RouteDeps): RouteResult {
  const skill = tool === 'skill' ? first([pickKey(input, 'skill'), pickKey(input, 'name'), pickKey(input, 'command')].filter((x) => x !== '')) : '';
  const base = effect('exec', 'agent.delegate', tool, skill, '', 0, '', skill === '' ? say : phrase('skill', skill));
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
    } else if (has('promptKeys', nk) || isObj(input[k]) || Array.isArray(input[k])) {
      for (const text of leafStrings(input[k], 0)) {
        for (const sn of promptSnippets(text)) {
          addUnique(out, capped(runText(sn.lang, sn.text, ctx, deps).effects, 'exec', 'agent.delegate', tool, 'G.delegated.', 'delegated'));
        }
      }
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
    const r = deps.shell(text, ctx.shell ?? 'posix', ctx);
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
    if (out.length === 0) out.push(effect('send', 'net.upload', tool, '', '', 0, '', fixed('publishNoTarget')));
    return { effects: out, understood: true };
  }
  const mcp = splitMcp(written);
  if (mcp !== null) return mcpRoute(tool, at(mcp, 0), at(mcp, 1), input, ctx, deps);
  return unknownRoute(tool, written, input, ctx, deps);
}
