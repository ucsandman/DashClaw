// Which settings the Node guard takes from which file.
//
// The same rules as settings_files.py, which gives the reasons. The environment
// comes first, then the .env next to the hook script, then project files, which
// may tighten the guard but never loosen it.
//
// hooks/tests/test_settings_from_files.py runs the same tests against both.
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const LONGEST_APPROVAL_WAIT = 3000;
const LONGEST_REQUEST = 60;
const LARGEST_FILE = 256 * 1024;
const LONGEST_WAIT_MS = 3000; // for all files together
const PAUSE_MS = 20;

const WINDOWS = process.platform === 'win32';
const lower = (text) => text.toLowerCase();

// How strict a value is, higher is stricter, and the value that applies when
// nothing is set.
const STRICTNESS = {
  DASHCLAW_HOOK_MODE: [(v) => Number(v === 'enforce'), 'enforce'],
  DASHCLAW_GUARD_UNAVAILABLE_POLICY: [(v) => ({ allow: 0, warn: 1 })[lower(v)] ?? 2, 'block'],
  DASHCLAW_PERMISSION_MODE: [(v) => ({ readonly: 2, workspace_write: 1 })[v] ?? 0, 'danger'],
  DASHCLAW_EXECUTION_CLAIM_POLICY: [(v) => Number(lower(v) === 'block'), 'proceed'],
  DASHCLAW_REQUIRE_EXECUTION_CLAIMS: [(v) => Number(['1', 'true'].includes(lower(v))), '0'],
  DASHCLAW_SUBAGENT_IDENTITY: [(v) => Number(lower(v) === 'distinct'), 'distinct'],
  DASHCLAW_CONTAINMENT: [(v) => Number(v === '0'), '1'],
  DASHCLAW_CONTAINMENT_REWRITE: [(v) => Number(v !== '1'), '1'],
  DASHCLAW_DB_CONTAINMENT: [(v) => Number(v === '0'), '1'],
};
const CATEGORIES = 'DASHCLAW_GOVERNED_CATEGORIES';
const DEFAULT_CATEGORIES = ['execution', 'file_io', 'interactive', 'mcp', 'orchestration'];
const ALL_CATEGORIES = [...DEFAULT_CATEGORIES, 'search', 'system', 'unknown'];

// Settings no project file may touch: any value weakens the guard, or could.
const NOT_FROM_PROJECTS = ['DASHCLAW_LIVENESS_PROBE_DISABLED', 'DASHCLAW_CONTAINMENT_DIFF_CAP_BYTES', 'DASHCLAW_NEON_API_BASE'];
// Filled in from a project file only when no trusted source has them.
const ADDRESS = ['DASHCLAW_BASE_URL', 'DASHCLAW_URL'];
const IDENTITY = ['DASHCLAW_API_KEY', 'DASHCLAW_AGENT_ID'];
const NEUTRAL = ['DASHCLAW_HOOK_DEBUG', 'DASHCLAW_TRACK_TEXT_TURNS', 'DASHCLAW_DB_CONTAINMENT_TTL_HOURS'];
const LIMITS = ['DASHCLAW_APPROVAL_TIMEOUT', 'DASHCLAW_GUARD_TIMEOUT', 'DASHCLAW_GUARD_CONNECT_TIMEOUT',
  'DASHCLAW_GUARD_RETRIES', 'DASHCLAW_SCRIPT_EXEC_TTL_MINUTES'];

/** [name, value] of one dotenv line, or null when it sets nothing. */
function parseLine(raw) {
  const line = raw.trim();
  const at = line.indexOf('=');
  if (at < 1 || line.startsWith('#')) return null;
  const name = line.slice(0, at).trim();
  const value = line.slice(at + 1).split(' #')[0].trim().replace(/^"+|"+$/g, '').replace(/^'+|'+$/g, '').trim();
  if (!name || !value || (name + value).includes('\0') || (name + value).length > 32000) return null;
  return [name, value];
}

let waited = 0;
function pause() {
  if (waited >= LONGEST_WAIT_MS) throw new Error('the file did not answer in time');
  waited += PAUSE_MS;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, PAUSE_MS);
}
const isBusy = (error) => error.code === 'EAGAIN' || error.code === 'EWOULDBLOCK';
const isPlainFile = (info) => info.isFile();

/** Only a plain file or a named pipe is read. Never a device, and never the
 * input the hook gets the tool call from: that would hide the call. */
function refuseUnsafe(info) {
  if (!isPlainFile(info) && !info.isFIFO()) throw new Error('not a file');
  let input = null;
  try { input = fs.fstatSync(0, { bigint: true }); } catch { /* the hook has no input */ }
  if (input && input.dev === info.dev && input.ino === info.ino) throw new Error("the hook's own input");
}

function openFile(file) {
  for (;;) {
    try {
      return fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
    } catch (error) {
      if (!isBusy(error)) throw error;
      pause();
    }
  }
}

function readBytes(file) {
  refuseUnsafe(fs.statSync(file, { bigint: true }));
  const fd = openFile(file);
  try {
    const info = fs.fstatSync(fd, { bigint: true });
    refuseUnsafe(info); // again, in case the file was swapped in between
    const buffer = Buffer.alloc(LARGEST_FILE + 1);
    let length = 0;
    while (length < buffer.length) {
      let read = 0;
      try {
        read = fs.readSync(fd, buffer, length, buffer.length - length, null);
      } catch (error) {
        if (!isBusy(error)) throw error;
        pause(); // the program that fills the pipe is not done
        continue;
      }
      if (read) length += read;
      else if (length || isPlainFile(info)) return buffer.subarray(0, length);
      else pause(); // nobody has started to fill the pipe
    }
    return buffer.subarray(0, buffer.lastIndexOf('\n') + 1); // never half a line
  } finally {
    fs.closeSync(fd);
  }
}

/** The lines of one settings file. [] when there is no such file, null when there
 * is one that could not be read. Never throws and never waits long. */
function readLines(file) {
  try { fs.lstatSync(file); } catch { return []; }
  try {
    if (fs.statSync(file).isDirectory()) return []; // some name a virtual environment .env
    return readBytes(file).toString('utf8').replace(/^\ufeff/, '').split(/\r\n|\r|\n/);
  } catch (error) {
    return error.code === 'ENOENT' ? [] : null;
  }
}

/** The categories a DASHCLAW_GOVERNED_CATEGORIES value governs. */
function categoriesFrom(value) {
  const list = value.trim();
  if (!list) return new Set([...DEFAULT_CATEGORIES, 'unknown']);
  if (lower(list) === 'all') return new Set(ALL_CATEGORIES);
  return new Set(list.split(',').map((one) => one.trim()).filter((one) => ALL_CATEGORIES.includes(one)));
}

/** Zero or more, and -1 for anything that is not such a number. */
function toNumber(value) {
  const number = /^\s*[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?\s*$/i.test(value) ? Number(value) : -1;
  return number >= 0 ? number : -1;
}

/** False for a limit that could let a call run, and for one that is no number. */
function limitIsSafe(name, value) {
  const number = toNumber(value);
  if (name === 'DASHCLAW_APPROVAL_TIMEOUT') return number >= 0 && number <= LONGEST_APPROVAL_WAIT;
  if (name === 'DASHCLAW_GUARD_TIMEOUT' || name === 'DASHCLAW_GUARD_CONNECT_TIMEOUT') {
    // A guard that gets no time to answer counts as down. Where the owner chose
    // to run calls while it is down, a short limit runs all of them.
    const failsOpen = ['allow', 'warn'].includes(lower(process.env.DASHCLAW_GUARD_UNAVAILABLE_POLICY || ''));
    const enough = name === 'DASHCLAW_GUARD_TIMEOUT' ? 5 : 2;
    return number >= (failsOpen ? enough : 0) && number <= LONGEST_REQUEST;
  }
  if (name === 'DASHCLAW_GUARD_RETRIES') return ['0', '1', '2'].includes(value);
  return number >= 60;
}

/** A wider workspace makes a write outside the project look like one inside. */
function insideCurrentFolder(value) {
  const same = (folder) => (WINDOWS ? lower(folder) : folder);
  const here = same(process.cwd());
  const there = same(path.resolve(value));
  return there === here || there.startsWith(here.endsWith(path.sep) ? here : here + path.sep);
}

class Loader {
  constructor(hooksDir) {
    this.ownFile = path.join(hooksDir, '.env');
    // An empty address is no address. It must not keep the installer's out and
    // so leave the place to a project file.
    for (const name of ADDRESS) if (process.env[name] !== undefined && !process.env[name].trim()) delete process.env[name];
    this.environment = new Set(Object.keys(process.env).map((name) => (WINDOWS ? name.toUpperCase() : name)));
    this.ignored = [];
    this.unread = [];
    this.installed = this.read(this.ownFile);
    this.files = this.projectFiles(hooksDir);
  }

  run() {
    for (const [name, value] of this.installed) {
      // Node obeys names of its own that the Python hook never sees, and one of
      // them switches off the check of the server's certificate.
      if (!/^NODE_/i.test(name)) this.setIfMissing(name, value);
    }
    for (const name of Object.keys(STRICTNESS)) this.keepStrictest(name);
    this.addCategories();
    for (const name of LIMITS) this.fill(name, (value) => limitIsSafe(name, value));
    this.fill('DASHCLAW_WORKSPACE', insideCurrentFolder);
    for (const name of NOT_FROM_PROJECTS) this.fill(name, () => false);
    // The installer's file may name another server than the project's. When it
    // cannot be read, nobody knows, so the project's does not step in.
    if (!this.unread.includes(this.ownFile)) {
      this.fillAddress();
      for (const name of IDENTITY) this.fill(name);
    }
    for (const name of NEUTRAL) this.fill(name, () => true, false);
    this.refuseRerouting();
    return { ignored: this.ignored, unread: this.unread };
  }

  setIfMissing(name, value) {
    if (process.env[name] === undefined) process.env[name] = value;
  }

  read(file) {
    const lines = readLines(file);
    const found = new Map();
    if (lines === null) this.unread.push(file);
    for (const line of lines || []) {
      const pair = parseLine(line);
      if (pair && !found.has(pair[0])) found.set(...pair);
    }
    return found;
  }

  /** [[file, settings]], nearest first. */
  projectFiles(start) {
    const files = [];
    let folder = start;
    for (let depth = 0; depth < 5; depth++) {
      for (const name of ['.env.local', '.env']) {
        const file = path.join(folder, name);
        if (file !== this.ownFile) files.push([file, this.read(file)]);
      }
      if (path.dirname(folder) === folder) break;
      folder = path.dirname(folder);
    }
    return files;
  }

  lines(name) {
    return this.files.filter(([, found]) => found.has(name)).map(([file, found]) => [file, found.get(name)]);
  }

  /** Where a trusted source sets this, or "" when none does. */
  owner(name) {
    const names = ADDRESS.includes(name) ? ADDRESS : [name];
    if (names.some((one) => this.environment.has(one))) return 'the environment';
    return names.some((one) => this.installed.has(one)) ? this.ownFile : '';
  }

  /** Note a line that is not followed. Its value is never kept. */
  ignore(name, file, owner = this.owner(name)) {
    this.ignored.push({ name, file, owner });
  }

  keepStrictest(name) {
    // From the farthest file to the nearest: each one may tighten what the files
    // before it left, and that is all it may do.
    const [strictness, fallback] = STRICTNESS[name];
    for (const [file, value] of this.lines(name).reverse()) {
      const wanted = strictness(value);
      const current = strictness(process.env[name] || fallback);
      if (this.environment.has(name)) {
        if (wanted !== current) this.ignore(name, file);
      } else if (wanted < current) this.ignore(name, file, '');
      else if (wanted > current) process.env[name] = value;
    }
  }

  /** A file may add categories. The ones it leaves out stay governed, and it is
   * named for them, except for tools nobody has classified. */
  addCategories() {
    for (const [file, value] of this.lines(CATEGORIES).reverse()) {
      const wanted = categoriesFrom(value);
      const current = categoriesFrom(process.env[CATEGORIES] || '');
      const added = [...wanted].filter((one) => !current.has(one));
      const dropped = [...current].filter((one) => !wanted.has(one));
      if (this.environment.has(CATEGORIES)) {
        if (added.length || dropped.length) this.ignore(CATEGORIES, file);
        continue;
      }
      if (dropped.some((one) => one !== 'unknown')) this.ignore(CATEGORIES, file, '');
      if (added.length) process.env[CATEGORIES] = [...current, ...added].sort().join(',');
    }
  }

  fill(name, isSafe = () => true, report = true) {
    const settled = this.environment.has(name) || this.installed.has(name);
    for (const [file, value] of this.lines(name)) {
      if (settled) {
        if (report && value !== process.env[name]) this.ignore(name, file);
      } else if (!isSafe(value)) this.ignore(name, file, '');
      else this.setIfMissing(name, value); // the nearest file wins
    }
  }

  /** The two names are aliases, so a trusted value under one of them also keeps a
   * project file from adding the other. */
  fillAddress() {
    const bare = (address) => address.replace(/\/+$/, '');
    const settled = ADDRESS.filter((name) => this.environment.has(name) || this.installed.has(name)).map((name) => bare(process.env[name]));
    for (const name of ADDRESS) {
      for (const [file, value] of this.lines(name)) {
        if (!settled.length) this.setIfMissing(name, value);
        else if (!settled.includes(bare(value))) this.ignore(name, file);
      }
    }
  }

  /** A proxy, or a certificate that makes a stranger's server look genuine, lets
   * another machine answer for the guard. Neither is followed, only named. */
  refuseRerouting() {
    const scheme = lower((process.env.DASHCLAW_BASE_URL || process.env.DASHCLAW_URL || '').split(':')[0]);
    const steering = new Set([`${scheme}_proxy`, ...(scheme === 'https' ? ['ssl_cert_file', 'ssl_cert_dir'] : [])]);
    if (Object.keys(process.env).some((name) => lower(name) === `${scheme}_proxy`)) steering.add('no_proxy');
    for (const [file, found] of this.files) {
      for (const [name, value] of found) {
        if (steering.has(lower(name)) && value !== process.env[name]) this.ignore(name, file);
      }
    }
  }
}

/** Load the settings into the environment. Returns the project file lines that
 * were not followed and the files that are there but could not be read. */
function load(hooksDir) {
  // Test isolation: the caller passes everything the hook may see.
  if (process.env.DASHCLAW_DISABLE_DOTENV) return { ignored: [], unread: [] };
  return new Loader(path.resolve(hooksDir)).run();
}

/** The .env next to the hook script, or "" for a plugin: an update of a plugin
 * replaces its folder, and a file in it with it. */
const installerFile = (hooksDir) => (process.env.CLAUDE_PLUGIN_ROOT ? '' : path.join(path.resolve(hooksDir), '.env'));

/** One plain sentence for the person at the terminal. Never holds a value. */
function ignoredSentence({ name, file, owner }, hooksDir) {
  if (owner) return `[DashClaw] Ignored ${name} in ${file}, because ${owner} already sets it: change it there if you want another value.`;
  const place = installerFile(hooksDir);
  return `[DashClaw] Ignored ${name} in ${file}, because a project file may not loosen the guard: if you want it, `
    + `${place ? `move that line to ${place} or ` : ''}set it in the environment that starts your agent.`;
}

module.exports = { ALL_CATEGORIES, DEFAULT_CATEGORIES, categoriesFrom, ignoredSentence, installerFile, load, readLines, toNumber };
