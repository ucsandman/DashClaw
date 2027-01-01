// What a tool call does when its own text does not say so: the command behind
// `npm run <name>`, whether a schema push reaches another machine, and the SQL
// in a database connector's tool call.
//
// The same code as loss_evidence.py, which gives the reasons.
// hooks/tests/test_loss_evidence.py runs the same cases against both.
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const LARGEST_FILE = 256 * 1024;
const MAX_NESTING = 3;
const MAX_LINES = 20;

const RUNNERS = ['npm', 'pnpm', 'yarn', 'bun'];
const FOLDER_OPTIONS = ['--prefix', '-C', '--dir', '--cwd'];
const NPM_SHORTCUTS = { test: 'test', t: 'test', tst: 'test', start: 'start', stop: 'stop', restart: 'restart' };
const OWN_COMMANDS = ['install', 'i', 'add', 'remove', 'rm', 'update', 'up', 'upgrade', 'dlx', 'exec', 'x', 'create', 'init',
  'link', 'publish', 'pack', 'why', 'list', 'ls', 'audit', 'outdated', 'config', 'cache', 'store', 'pm'];
const LEADING = ['env', 'command', 'exec', 'time', 'rtk', 'do', 'then', '!', '{'];
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;

function read(file) {
  try {
    const info = fs.statSync(file);
    if (info.isFile() && info.size <= LARGEST_FILE) return fs.readFileSync(file, 'utf8').replace(/^\ufeff/, '');
  } catch { /* not there, or not readable */ }
  return null;
}

function scriptsFor(folder) {
  let at = path.resolve(folder);
  for (let i = 0; i < 40; i++) {
    const text = read(path.join(at, 'package.json'));
    if (text !== null) {
      let found = null;
      try { found = JSON.parse(text).scripts; } catch { /* no scripts */ }
      return { scripts: found && typeof found === 'object' && !Array.isArray(found) ? found : {}, at };
    }
    const parent = path.dirname(at);
    if (parent === at) break;
    at = parent;
  }
  return { scripts: {}, at: folder };
}

function packageCall(words) {
  let start = 0;
  while (start < words.length && (ASSIGNMENT.test(words[start]) || LEADING.includes(words[start]))) start++;
  if (start >= words.length) return null;
  const runner = words[start].split(/[\\/]/).pop().toLowerCase().replace(/\.(?:cmd|exe|ps1)$/, '');
  if (!RUNNERS.includes(runner)) return null;
  let folder = null;
  let name = null;
  let explicit = false;
  let rest = [];
  for (let i = start + 1; i < words.length; i++) {
    const word = words[i];
    if (name === null && FOLDER_OPTIONS.includes(word)) folder = words[++i] ?? null;
    else if (name === null && FOLDER_OPTIONS.some((option) => word.startsWith(`${option}=`))) folder = word.slice(word.indexOf('=') + 1);
    else if (name === null && word.startsWith('-')) continue;
    else if (name === null && !explicit && ['run', 'run-script'].includes(word)) explicit = true;
    else if (name === null) {
      name = word;
      if (!explicit && runner === 'npm') name = Object.hasOwn(NPM_SHORTCUTS, word) ? NPM_SHORTCUTS[word] : null;
      else if (!explicit && OWN_COMMANDS.includes(word)) name = null;
      if (name === null) return null;
    } else rest.push(word);
  }
  if (name === null) return null;
  // npm keeps the options in front of `--` for itself.
  if (runner === 'npm') rest = rest.includes('--') ? rest.slice(rest.indexOf('--') + 1) : rest.filter((word) => !word.startsWith('-'));
  return { name, added: rest.filter((word) => word !== '--'), folder };
}

function packageScript(segments, folder, split, nesting = 0) {
  const lines = [];
  let where = null;
  for (const words of segments) {
    if (words.length === 2 && ['cd', 'pushd', 'Set-Location'].includes(words[0])) {
      folder = path.resolve(folder, words[1].replace(/^~(?=\/|$)/, os.homedir()));
      continue;
    }
    const call = packageCall(words);
    if (!call) continue;
    const { scripts, at } = scriptsFor(call.folder ? path.resolve(folder, call.folder) : folder);
    for (const key of [`pre${call.name}`, call.name, `post${call.name}`]) {
      const text = Object.hasOwn(scripts, key) ? scripts[key] : null;
      if (typeof text !== 'string' || !text.trim()) continue;
      const line = key === call.name ? [text.trim(), ...call.added].join(' ') : text.trim();
      lines.push(line);
      where = where || at;
      if (nesting < MAX_NESTING) lines.push(...packageScript(split(line), at, split, nesting + 1).lines);
    }
    if (lines.length > MAX_LINES) break;
  }
  return { lines: lines.slice(0, MAX_LINES), where };
}

const PUSHES_SCHEMA = /\bprisma\b[^\n;&|]*\bdb\s+push\b|\bdrizzle-kit\S*\s+push\b/;
const ADDRESS = /^(?:postgres|postgresql|mysql|mariadb|sqlserver|mongodb|mongodb\+srv|libsql|cockroachdb):\/\//i;
const ADDRESS_NAME = /(?:DATABASE|POSTGRES|PG|MYSQL|DB|DIRECT|NEON|TURSO|SUPABASE)[A-Z0-9_]*(?:URL|URI)|(?:URL|URI)/i;
const SPARE_NAME = /SHADOW|TEST/i;
const HOST = /^[A-Za-z][\w+.-]*:(?:\/\/)?(?:[^/?#]*@)?(\[[^\]]*\]|[^/:?#;]*)/;
const ON_THIS_MACHINE = /^(?:localhost|127\.[\d.]+|0\.0\.0\.0|\[::1\]|host\.docker\.internal|[\w-]*|[\w-]+\.(?:localhost|local|test))$/i;
const ENV_FILES = ['.env', '.env.local', '.env.development', '.env.development.local'];
const ENV_LINE = /^[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*=[ \t]*["']?([^\s"'#]+)/gm;

const addresses = (pairs) => pairs
  .filter(([name, value]) => ADDRESS.test(value) && ADDRESS_NAME.test(name) && !SPARE_NAME.test(name))
  .map(([, value]) => value);

function databaseHost(text, segments, folders, environ = process.env) {
  if (!PUSHES_SCHEMA.test(text)) return null;
  let found = addresses(segments.flat().map((word) => ASSIGNMENT.exec(word)).filter(Boolean).map((m) => [m[1], m[2]]));
  if (!found.length) {
    const pairs = Object.entries(environ);
    for (const folder of folders) {
      for (const name of ENV_FILES) {
        for (const m of (read(path.join(folder, name)) || '').matchAll(ENV_LINE)) pairs.push([m[1], m[2]]);
      }
    }
    found = addresses(pairs);
  }
  if (!found.length) return null;
  return found.every((value) => ON_THIS_MACHINE.test(HOST.exec(value)?.[1] ?? '')) ? 'local' : 'remote';
}

const SQL_FIELDS = ['sql', 'query', 'statement', 'statements', 'queries', 'command', 'text', 'sql_query'];
const SQL_START = /^(?:select|with|insert|update|delete|drop|truncate|alter|create|merge|do|begin|start|set|explain|call|use|prepare|declare)\b/i;
const SQL_CHANGE = /\bdrop\s+[a-z]|\btruncate\s+\S|\bdelete\s+from\s+\S|\bupdate\s+\S+\s+(?:\w+\s+){0,2}set\s|\balter\s+[a-z]|\bmerge\s+into\s/i;

function afterComments(given) {
  let text = given.replace(/^[ \t\r\n(;]+/, '');
  for (let i = 0; i < 50; i++) {
    const end = text.startsWith('--') ? '\n' : text.startsWith('/*') ? '*/' : null;
    if (!end) break;
    const at = text.indexOf(end);
    text = (at === -1 ? '' : text.slice(at + end.length)).replace(/^[ \t\r\n(;]+/, '');
  }
  return text;
}

function sqlStatement(input) {
  const found = SQL_FIELDS.flatMap((field) => (Object.hasOwn(input, field) ? [input[field]].flat() : []))
    .filter((text) => typeof text === 'string' && SQL_CHANGE.test(text) && SQL_START.test(afterComments(text)));
  return found.join(';\n') || null;
}

module.exports = { packageScript, databaseHost, sqlStatement };
