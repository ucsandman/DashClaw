// DashClaw guard for a machine without Python.
//
// run_hook.cjs loads this file only when no usable Python exists. It asks the
// same server the same question as dashclaw_pretool.py and obeys the answer the
// same way: allow, warn, block, or wait for an approval. Node built ins only.
//
// The one real difference: dashclaw_pretool.py grades a shell command itself
// and sends its own score. This file sends the command, and the server grades
// it (app/lib/guard/evidence.ts). hooks/README.md lists the other differences.
//
// It lives in dashclaw_agent_intel/ because every installer copies that folder
// whole, so the file reaches a user's machine by every route.
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const { maskCommand, maskEditValues, maskFileValues, maskText, maskValues } = require('./command_mask.cjs');
const files = require('./settings_files.cjs');
const { databaseHost, packageScript, sqlStatement } = require('./loss_evidence.cjs');

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function log(message) {
  try { fs.writeSync(2, `${message}\n`); } catch { /* nobody is reading stderr */ }
}

// ---------------------------------------------------------------------------
// Settings: same variables, same files and same precedence as the Python hook
// ---------------------------------------------------------------------------

function readSettings(hooksDir, argv) {
  const env = process.env;
  const baseExplicit = Boolean(env.DASHCLAW_BASE_URL);
  const urlExplicit = Boolean(env.DASHCLAW_URL);
  const { ignored, unread } = files.load(hooksDir);
  const base = env.DASHCLAW_BASE_URL || '';
  const url = env.DASHCLAW_URL || '';
  // An exported DASHCLAW_URL beats a DASHCLAW_BASE_URL that only a .env file set.
  const chosen = !baseExplicit && urlExplicit ? url : base || url;
  const seconds = (name, fallback) => {
    const value = env[name] ? files.toNumber(env[name]) : fallback;
    if (value >= 0) return Math.min(value, 86400);
    log(`[DashClaw] ${name} is not a number of seconds; using ${fallback}.`);
    return fallback;
  };
  let agentArg = '';
  argv.forEach((arg, i) => {
    if (agentArg) return;
    if (arg === '--agent-id') agentArg = (argv[i + 1] || '').trim();
    else if (arg.startsWith('--agent-id=')) agentArg = arg.slice('--agent-id='.length).trim();
  });
  return {
    ignored,
    unread,
    hooksDir,
    baseUrl: chosen.replace(/\/+$/, ''),
    apiKey: env.DASHCLAW_API_KEY || '',
    agentId: agentArg || env.DASHCLAW_AGENT_ID || 'claude-code',
    mode: env.DASHCLAW_HOOK_MODE || 'enforce',
    workspace: path.resolve(env.DASHCLAW_WORKSPACE || process.cwd()),
    permissionMode: env.DASHCLAW_PERMISSION_MODE || 'danger',
    guardTimeout: seconds('DASHCLAW_GUARD_TIMEOUT', 5),
    connectTimeout: seconds('DASHCLAW_GUARD_CONNECT_TIMEOUT', 2),
    guardRetries: /^\s*\+?\d+\s*$/.test(env.DASHCLAW_GUARD_RETRIES || '') ? Number(env.DASHCLAW_GUARD_RETRIES) : 0,
    approvalTimeout: seconds('DASHCLAW_APPROVAL_TIMEOUT', 30),
    unavailablePolicy: (env.DASHCLAW_GUARD_UNAVAILABLE_POLICY || 'block').toLowerCase(),
    claimPolicy: (env.DASHCLAW_EXECUTION_CLAIM_POLICY || 'proceed').toLowerCase(),
    subagentIdentity: (env.DASHCLAW_SUBAGENT_IDENTITY || 'distinct').toLowerCase(),
  };
}

// ---------------------------------------------------------------------------
// HTTP: a request to this machine never uses a proxy; for any other host the
// environment decides, read the way Python's urllib reads it
// ---------------------------------------------------------------------------

const bareHost = (hostname) => hostname.replace(/^\[|\]$/g, '').toLowerCase();

function isLoopback(hostname) {
  const host = bareHost(hostname);
  return host === 'localhost' || host === '::1' || /^127(\.\d{1,3}){3}$/.test(host);
}

function proxyFor(url, env = process.env) {
  if (isLoopback(url.hostname)) return null;
  // Lower case wins, and lower case set to nothing switches the proxy off.
  const read = (name) => env[name] ?? env[name.toUpperCase()] ?? '';
  const proxy = read(`${url.protocol.slice(0, -1)}_proxy`);
  if (!proxy) return null;
  const host = bareHost(url.hostname);
  const skipped = read('no_proxy').split(',').map((entry) => entry.trim().replace(/^\.+/, '').toLowerCase())
    .some((entry) => entry === '*' || (entry && [host, url.host.toLowerCase()].some((h) => h === entry || h.endsWith(`.${entry}`))));
  return skipped ? null : new URL(proxy.includes('://') ? proxy : `http://${proxy}`);
}

/** One HTTP exchange. Resolves { status, text }; rejects when no answer came. */
function send(settings, method, url, payload, timeoutSeconds) {
  return new Promise((resolve, reject) => {
    let request = null;
    let timers = [];
    const settle = (finish, value) => {
      timers.forEach(clearTimeout);
      timers = [];
      finish(value);
    };
    const fail = (error) => {
      settle(reject, error instanceof Error ? error : new Error(error));
      if (request) request.destroy();
    };
    const headers = { 'content-type': 'application/json', 'x-api-key': settings.apiKey, host: url.host };
    if (payload !== undefined) headers['content-length'] = Buffer.byteLength(payload);
    const start = (library, options) => {
      request = library.request(options, (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('error', fail);
        response.on('end', () => settle(resolve, {
          status: response.statusCode, text: Buffer.concat(chunks).toString('utf8'),
        }));
      });
      request.on('error', fail);
      return request;
    };
    const target = url.pathname + url.search;
    const secure = url.protocol === 'https:';
    const proxy = proxyFor(url);
    timers.push(setTimeout(() => fail('no answer in time'), timeoutSeconds * 1000));
    if (!proxy) {
      const direct = start(secure ? https : http, {
        method, headers, hostname: bareHost(url.hostname), port: url.port || (secure ? 443 : 80),
        path: target, agent: false, autoSelectFamily: true, rejectUnauthorized: true,
      });
      const connecting = setTimeout(() => fail('no connection in time'), settings.connectTimeout * 1000);
      timers.push(connecting);
      direct.on('socket', (socket) => socket.once('connect', () => clearTimeout(connecting)));
      direct.end(payload);
      return;
    }
    const via = proxy.protocol === 'https:' ? https : http;
    const hop = { hostname: bareHost(proxy.hostname), port: proxy.port || (via === https ? 443 : 80), agent: false, rejectUnauthorized: true };
    const credentials = proxy.username
      ? { 'proxy-authorization': `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}` }
      : {};
    if (!secure) {
      start(via, { ...hop, method, path: url.href, headers: { ...headers, ...credentials } }).end(payload);
      return;
    }
    const authority = `${url.hostname}:${url.port || 443}`;
    const tunnel = start(via, { ...hop, method: 'CONNECT', path: authority, headers: { host: authority, ...credentials } });
    tunnel.on('connect', (answer, socket) => {
      if (answer.statusCode !== 200) {
        socket.destroy();
        fail(`the proxy answered HTTP ${answer.statusCode}`);
        return;
      }
      const host = bareHost(url.hostname);
      start(https, {
        method, headers, host, path: target,
        createConnection: () => tls.connect({ socket, host, servername: net.isIP(host) ? '' : host, rejectUnauthorized: true }),
      }).end(payload);
    });
    tunnel.end();
  });
}

// Postgres stores neither a NUL nor half of a surrogate pair, and one of them
// anywhere in the body makes the server's insert fail.
const UNSTORABLE_RE = /\0|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const encode = (body) => JSON.stringify(body, (_key, value) => (
  typeof value === 'string' ? value.replace(UNSTORABLE_RE, '') : value
));

/** { status, json, transient }. `transient` means the server gave no verdict. */
async function api(settings, method, route, body, { timeout = settings.guardTimeout, retries = 2 } = {}) {
  const payload = body === undefined ? undefined : encode(body);
  for (let attempt = 0; ; attempt++) {
    let status = 0;
    let json = null;
    try {
      const url = new URL(settings.baseUrl + route);
      const answer = await send(settings, method, url, payload, timeout);
      status = answer.status;
      try { json = JSON.parse(answer.text); } catch { /* not JSON */ }
    } catch { /* status stays 0: nothing answered */ }
    const noVerdict = status === 0 || status >= 500 || status === 408 || status === 429;
    if (!noVerdict || attempt >= retries) {
      return { status, json, transient: noVerdict || (status < 300 && json === null) };
    }
    await sleep(400 * 2 ** attempt);
  }
}

// ---------------------------------------------------------------------------
// What the tool call is
// ---------------------------------------------------------------------------

// [category, required permission, base risk by tool]. A copy of TOOL_CATALOG in
// tool_recognizer.py. hooks/tests/test_node_fallback.py fails when they differ.
const CATALOG = [
  ['execution', 'danger', { Bash: 70, REPL: 65, PowerShell: 70 }],
  ['file_io', 'workspace_write', { Write: 40, Edit: 35, MultiEdit: 40, NotebookEdit: 35, TodoWrite: 20 }],
  ['search', 'readonly', {
    Read: 5, Glob: 5, Grep: 5, WebSearch: 10, WebFetch: 15, ToolSearch: 5, LSP: 5, TaskGet: 5,
    TaskList: 5, TaskOutput: 5, CronList: 5, NotebookRead: 5,
  }],
  ['orchestration', 'danger', {
    Agent: 75, Task: 75, Workflow: 75, Skill: 60, RemoteTrigger: 70, CronCreate: 55, CronDelete: 50,
    TeamCreate: 65, TeamDelete: 60, EnterWorktree: 45, ExitWorktree: 30,
  }],
  ['orchestration', 'workspace_write', { TaskCreate: 25, TaskStop: 30, TaskUpdate: 25 }],
  ['system', 'allow', { EnterPlanMode: 0, ExitPlanMode: 0, Config: 5, Sleep: 0, StructuredOutput: 0 }],
  ['interactive', 'prompt', { AskUserQuestion: 10, SendUserMessage: 10, SendMessage: 10 }],
];
const ACTION_BY_CATEGORY = { execution: 'security', orchestration: 'orchestration', file_io: 'apply', mcp: 'api' };
const SYSTEMS_BY_CATEGORY = { execution: ['shell'], file_io: ['filesystem'] };

const SHELL_TOOLS = ['Bash', 'PowerShell'];
const FILE_TOOLS = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'];
// What Hermes, OpenClaw and Codex call the same tools. A copy of TOOL_ALIASES in
// tool_recognizer.py, with the reasons; the same test compares them.
const TOOL_ALIASES = {
  terminal: 'Bash', exec: 'Bash', bash: 'Bash', Shell: 'Bash',
  write_file: 'Write', write: 'Write', edit: 'Edit', patch: 'Edit', apply_patch: 'Edit',
};
const PATCH_FIELDS = { patch: ['patch'], apply_patch: ['input', 'command', 'patch'] };
const EDIT_FIELDS = new Set(['oldText', 'newText', 'old_string', 'new_string', 'replace_all', 'replaceAll']);
const canonicalName = (name) => (Object.hasOwn(TOOL_ALIASES, name) ? TOOL_ALIASES[name] : name);

function lookupTool(reportedName) {
  const name = canonicalName(reportedName);
  for (const [category, permission, tools] of CATALOG) {
    if (Object.hasOwn(tools, name)) return { category, permission, baseRisk: tools[name] };
  }
  return { category: name.startsWith('mcp__') ? 'mcp' : 'unknown', permission: 'workspace_write', baseRisk: 30 };
}

function governance(category) {
  const list = (process.env.DASHCLAW_GOVERNED_CATEGORIES || '').trim();
  if (list.toLowerCase() === 'all') return { governed: true, ungoverned: [] };
  if (!list) return { governed: category === 'unknown' || files.DEFAULT_CATEGORIES.includes(category), ungoverned: [] };
  const chosen = list.split(',').map((entry) => entry.trim());
  return { governed: chosen.includes(category), ungoverned: files.DEFAULT_CATEGORIES.filter((c) => !chosen.includes(c)) };
}

// Writing to one of these changes nothing on the machine. "-" is standard output.
const NO_FILE = /^(?:-|&.*|\/dev\/(?:null|stdout|stderr|tty)|nul|\$null)$/is;
const COPIES_DESCRIPTOR = /&[ \t]*(?:[0-9]+|-)(?=$|[ \t\r\n;|&()])/y;
const HERE_DOCUMENT = /<<(-?)[ \t]*((?:[^ \t\n'"\\<>|;&()]|'[^'\n]*'|"[^"\n]*"|\\[^\n])+)/y;
const MARK_QUOTES = /'([^']*)'|"([^"]*)"|\\(.)/gs;
const MAX_NESTING = 3;
const MAX_OPEN_DOCUMENTS = 20; // looking for ends that are not there must not take long
const matchAt = (pattern, text, at) => {
  pattern.lastIndex = at;
  return pattern.exec(text);
};

// The entries of the stack below. closer: the character that ends the bracket or
// quote. around: the command that goes on after it, if any. literal: the text is a
// word, not commands. double: a double quote is open, so ' is no quote. quoted:
// somewhere in a double quote.
const GROUND = { closer: null, around: null, literal: false, double: false, quoted: false, arithmetic: false, start: 0 };
const PLAIN_TEXT = /[A-Za-z0-9_./,:=+%@~-]+/y;
const ESCAPED_QUOTE = /'([^'\\]*(?:\\.[^'\\]*)*)'/sy; // the part of $'it\'s' after the $

// Words and written files of each simple command in a shell line. Enough to name
// the file being written or the script being run. It is not a shell parser. Text
// it takes for a comment or a here document is read as commands too, on its own:
// a shell may run it, or this reader may be wrong, and a name too many is better
// than a hidden write. Only inside double quotes it is not, because that is how
// agents write commit messages.
// _shell_segments of written_paths_ledger.py is the same code.
function shellSegments(command, powershell = false, nesting = 0) {
  const escape = powershell ? '`' : '\\';
  const segments = [];
  const aside = [];
  let current = { words: [], writes: [] };
  let word = null;
  let redirect = null; // '>' when the next word is a file to write, '<' when it is one to read
  let documents = []; // the here documents that start after this line
  let top = GROUND;
  const stack = [];
  const unclosed = new Set();
  let openDocuments = 0;
  let i = 0;
  const endWord = () => {
    if (word === null) return;
    if (!redirect) current.words.push(word);
    else if (redirect === '>' && !NO_FILE.test(word)) current.writes.push(word);
    redirect = null;
    word = null;
  };
  const endSegment = () => {
    endWord();
    redirect = null;
    if (current.words.length || current.writes.length) segments.push(current);
    current = { words: [], writes: [] };
  };
  const openCommands = (closer, around, arithmetic = false) => {
    if (around) {
      current = { words: [], writes: [] };
      word = null;
      redirect = null;
    } else endSegment();
    stack.push(top);
    top = { closer, around, literal: false, double: false, quoted: top.quoted, arithmetic, start: i };
  };
  const openText = (closer, double) => {
    stack.push(top);
    top = { closer, around: null, literal: true, double, quoted: double || top.quoted, arithmetic: false, start: i };
  };
  const has = (chars, ch) => ch !== undefined && chars.includes(ch);
  for (; i < command.length; i++) {
    const plain = matchAt(PLAIN_TEXT, command, i);
    if (plain) {
      word = (word ?? '') + plain[0];
      i += plain[0].length - 1;
      continue;
    }
    const ch = command[i];
    const before = command[i - 1];
    const after = command[i + 1];
    if (ch === escape) {
      if (top.double && !powershell && !has('"\\$`\n', after)) word = (word ?? '') + ch;
      else {
        i++;
        if (after !== '\n') word = (word ?? '') + (after ?? '');
      }
    } else if (ch === top.closer) {
      if (top.literal) word = (word ?? '') + (ch === '"' ? '' : ch);
      else {
        endSegment();
        if (top.around) ({ current, word, redirect } = top.around);
      }
      top = stack.pop();
    } else if ((ch === "'" && !top.double) || (ch === '"' && powershell && before === '@')) {
      const quoted = unclosed.has(ch) ? null : quotedText(command, i, powershell);
      if (!quoted) unclosed.add(ch); // an apostrophe, not a quote: it must not hide what follows
      word = (word ?? '') + (quoted?.text ?? '');
      i = quoted?.end ?? i;
    } else if (ch === '"') {
      word = word ?? '';
      if (nesting < MAX_NESTING) openText('"', true);
    } else if (ch === '$' && after === '(') {
      i++;
      openCommands(')', { current, word: `${word ?? ''}$`, redirect }, command[i + 1] === '(');
    } else if (ch === '$' && nesting < MAX_NESTING && (after === '{' || (after === '[' && !powershell))) {
      i++;
      word = (word ?? '') + ch + after;
      openText(after === '{' ? '}' : ']', top.double);
    } else if (ch === '`' && !powershell) {
      openCommands('`', { current, word: `${word ?? ''}$`, redirect });
    } else if (top.literal) {
      word = (word ?? '') + ch;
    } else if (ch === '(') {
      // The command around <( ) and >( ) goes on after it.
      openCommands(')', has('<>', before) ? { current, word: null, redirect: null } : null, before === '(' || after === '(');
    } else if (ch === '#' && word === null && !top.arithmetic && nesting < MAX_NESTING
      && (i === 0 || has(' \t\n;&|()`', before) || (powershell && has('{}', before)))) {
      const next = command.indexOf('\n', i);
      const end = next < 0 ? command.length : next;
      if (!top.quoted) aside.push(command.slice(i + 1, end));
      i = end - 1;
    } else if (powershell && ch === '<' && after === '#' && nesting < MAX_NESTING && !unclosed.has('<#')) {
      const end = command.indexOf('#>', i);
      if (end < 0) unclosed.add('<#');
      else {
        aside.push(command.slice(i + 2, end));
        i = end + 1;
      }
    } else if (ch === '>' && nesting && has('-=', before) && has(' \t\n(', after)) {
      word = (word ?? '') + ch; // an arrow in the text of a script or a note
    } else if (ch === '>') {
      if (/^(?:[0-9]+|\*)$/.test(word ?? '')) word = null; // the 2 in 2>file is a descriptor
      endWord();
      while (command[i + 1] === '>' || command[i + 1] === '|') i++;
      if (command[i + 1] === '&' && !matchAt(COPIES_DESCRIPTOR, command, i + 1)) i++; // `>& file` writes the file
      redirect = '>';
    } else if (ch === '<') {
      const text = command.startsWith('<<<', i);
      const here = powershell || text || top.arithmetic ? null : matchAt(HERE_DOCUMENT, command, i);
      endWord();
      if (here) {
        documents.push({ mark: here[2].replace(MARK_QUOTES, (_all, a, b, c) => a || b || c || ''), tabs: here[1] === '-' });
        i += here[0].length - 1;
      } else {
        if (text) i += 2;
        redirect = '<';
      }
    } else if (ch === '&' && after === '>') {
      endWord();
    } else if (ch === '&' && redirect && word === null) {
      word = '&'; // >&1 copies a descriptor, it writes no file
    } else if (';|&\n)'.includes(ch) || (powershell && '{}'.includes(ch))) {
      endSegment();
      if (ch === '\n' && documents.length) {
        if (nesting < MAX_NESTING && openDocuments < MAX_OPEN_DOCUMENTS) {
          const { end, missing } = afterHereDocuments(command, i, documents, MAX_OPEN_DOCUMENTS - openDocuments);
          openDocuments += missing;
          if (!top.quoted) aside.push(command.slice(i + 1, end));
          i = end;
        }
        documents = [];
      }
    } else if (' \t\r\f\v'.includes(ch)) {
      endWord();
    } else {
      word = (word ?? '') + ch;
    }
  }
  stack.push(top);
  // What never closed was no quote or bracket, so what follows it is read again as commands.
  const open = stack.find(({ literal }) => literal);
  if (open) aside.push(command.slice(open.start + 1));
  endSegment();
  for (const { around } of stack.reverse().filter((entry) => entry.around)) {
    ({ current, word, redirect } = around);
    endSegment();
  }
  return [...segments, ...aside.flatMap((text) => shellSegments(text, powershell, nesting + 1))];
}

/** The single quoted text or PowerShell here string that starts at `start` and where it ends. Null when nothing closes it. */
function quotedText(command, start, powershell) {
  const quote = command[start];
  if (powershell && command[start - 1] === '@' && /^[ \t\r]*\n/.test(command.slice(start + 1, start + 9))) {
    const end = command.indexOf(`\n${quote}@`, start);
    return end > 0 ? { text: command.slice(start + 1, end), end: end + 2 } : null;
  }
  if (!powershell && command[start - 1] === '$') {
    const text = matchAt(ESCAPED_QUOTE, command, start);
    return text && { text: text[1], end: start + text[0].length - 1 };
  }
  const end = command.indexOf(quote, start + 1);
  return end > 0 ? { text: command.slice(start + 1, end), end } : null;
}

/**
 * The newline after the last here document, and how many have no end. One without
 * an end is most likely none, and is passed over, up to `allowed` times.
 */
function afterHereDocuments(command, newline, documents, allowed) {
  let at = newline;
  let missing = 0;
  for (const { mark, tabs } of documents) {
    if (missing === allowed) break;
    let line = null;
    let end = at;
    while (line !== mark && end < command.length) {
      const start = end + 1;
      const next = command.indexOf('\n', start);
      end = next < 0 ? command.length : next;
      line = command.slice(start, end);
      if (tabs) line = line.replace(/^\t+/, '');
    }
    if (line === mark) at = end;
    else missing++;
  }
  return { end: at, missing };
}

const NAME = /(?:[\w./~$@%+=:,-]+|"[\w./~$@%+=:, -]+"|'[^'\n]+')/.source;
const NOTE = new RegExp(`^[ \\t]*(?:(?:cd|mkdir(?:[ \\t]+-p)?)[ \\t]+${NAME}[ \\t]*&&[ \\t]*)*cat[ \\t]*(?:>>?[ \\t]*${NAME}[ \\t]*<<[ \\t]*(['"])(\\w+)\\1`
  + `|<<[ \\t]*(['"])(\\w+)\\3[ \\t]*>>?[ \\t]*${NAME})[ \\t]*\\n`);

/**
 * The command without the text of `cat > file <<'EOF'`, when that is all there is.
 * Nothing can run that text, so a file it mentions is not written. Any other form
 * keeps its text.
 */
function withoutNote(command) {
  const head = NOTE.exec(command);
  if (!head) return command;
  const lines = command.slice(head[0].length).split('\n');
  const at = lines.indexOf(head[2] || head[4]);
  return at >= 0 && /^[ \t]*$/.test(lines.slice(at + 1).join('')) ? head[0] : command;
}

/** The files a shell line writes, as in written_paths of written_paths_ledger.py. */
function writtenPaths(command, powershell = false) {
  const segments = shellSegments(powershell ? command : withoutNote(command), powershell);
  return [...segments.flatMap((segment) => segment.writes), ...outputFiles(segments)];
}

const INLINE_CODE_FLAGS = {
  bash: ['-c'], sh: ['-c'], zsh: ['-c'], dash: ['-c'], ksh: ['-c'], source: [], '.': [],
  python: ['-c', '-m'], python2: ['-c', '-m'], python3: ['-c', '-m'],
  node: ['-e', '--eval', '-p', '--print'], ruby: ['-e'], perl: ['-e', '-E'],
};
const SCRIPT_MAX_BYTES = 64 * 1024;

const WRAPPERS = new Set(['sudo', 'env', 'nohup', 'nice', 'ionice', 'strace', 'time', 'timeout', 'rtk']);
// The word lists of bash_classifier.py, worst first, under the action type the
// Python hook gives them. The same test fails when these differ.
const wordSet = (text) => new Set(text.trim().split(/\s+/));
const ACTION_BY_PROGRAM = {
  deploy: wordSet(`systemctl service journalctl useradd userdel usermod groupadd groupdel iptables ip6tables ufw
    firewall-cmd mount umount reboot shutdown poweroff halt init modprobe insmod rmmod sysctl ldconfig`),
  security: wordSet('kill killall pkill nohup bg fg crontab disown wait jobs'),
  api: wordSet('curl wget ssh scp rsync ping traceroute dig nslookup host nc netcat telnet ftp sftp'),
  apply: wordSet('cp mv mkdir touch chmod chown chgrp ln tee install patch rename'),
  build: wordSet(`npm yarn pnpm pip pip3 pipx cargo go gem bundle brew apt apt-get dnf yum pacman snap flatpak composer
    dotnet nuget node nodejs python python2 python3 ruby perl php deno bun tsx ts-node npx`),
  review: wordSet(`cat head tail less more wc file stat du df ls tree find locate which whereis type grep rg awk cut sort
    uniq diff comm echo printf date uname whoami pwd hostname ps top htop free uptime env printenv man help info
    sha256sum md5sum sha1sum cksum b2sum base64 od xxd hexdump id groups lsof readlink realpath basename dirname
    test [ true false seq yes tee xargs tr column fold expand unexpand sed cd`),
};
// The server reads the flags of these itself, so they are sent without a type.
const GRADED_BY_SERVER = wordSet('rm rmdir shred mkfs fdisk dd truncate');
const GIT_READS = wordSet(`status log diff show branch tag remote stash describe rev-parse rev-list blame ls-files ls-tree
  config reflog shortlog whatchanged name-rev verify-commit verify-tag`);

/** The program each simple command runs, looking past `sudo -E`, `timeout 5`, `FOO=1` and the like. */
function programs(segments, prefixes = WRAPPERS) {
  return segments.map(({ words }) => {
    let i = 0;
    while (i < words.length && (prefixes.has(words[i]) || /^\w+=/.test(words[i]) || (i > 0 && /^-|^\d+[smhd]?$/.test(words[i])))) i++;
    const [program = '', ...args] = words.slice(i);
    const name = program.split(/[\\/]/).pop().toLowerCase().replace(/\.exe$/, '');
    return { program, name, args, sudo: words.slice(0, i).includes('sudo') };
  }).filter(({ program }) => program);
}

/**
 * The action type a policy can name, such as "hold every deploy", for each
 * command in the line, the worst first. `graded`: the server knows this command
 * better than a word list does. `unknown`: nobody knows it, so it must not pass
 * as harmless.
 */
function shellKinds(running) {
  const kinds = running.map(({ name, args, sudo }) => {
    if (name === 'git') return args.includes('push') ? 'apply' : args.some((arg) => GIT_READS.has(arg)) ? 'review' : 'graded';
    if (GRADED_BY_SERVER.has(name.split('.')[0])) return 'graded';
    const type = Object.keys(ACTION_BY_PROGRAM).find((key) => ACTION_BY_PROGRAM[key].has(name));
    return sudo && (!type || type === 'build') ? 'deploy' : type || 'unknown';
  });
  return ['deploy', 'security', 'api', 'apply', 'build', 'graded', 'unknown', 'review']
    .filter((kind) => kinds.includes(kind));
}

// PowerShell verbs that only read or shape text, as in bash_classifier.py.
const POWERSHELL_READS = /^(?:get|select|measure|test|compare|format(?!-volume$)|sort|group|resolve|convertto|convertfrom|split|join|where|show|find|search)-|^start-sleep$|^invoke-(?:webrequest|restmethod)$/;

// Commands that hide what they run, and deletes inside a search or a database client. As in bash_classifier.py.
const HIDDEN_OR_DELETING = [
  /(?:base64\s+(?:-d|-D|--decode)|xxd\s+-r|openssl\s+enc\b[^|]*?-d)\b[^|]*\|\s*(?:sh|bash|zsh|dash|ksh|eval|python\d?|perl|ruby|node)\b/i,
  /\|\s*(?:sh|bash|zsh|dash|ksh)\b(?!(?:\s+-[A-Za-z]+)*\s+[^\s|;&]*\.[A-Za-z])/i,
  /\b(?:sh|bash|zsh|dash|ksh)\s+(?:-[A-Za-z]*c[A-Za-z]*|--command)\b/i,
  /DROP\s+TABLE/i,
];
const FIND_DELETE = /\s-delete\b|\s-exec\s+\S*(?:rm|shred)\b/i;

/** Whether DASHCLAW_PERMISSION_MODE=readonly forbids the line: it writes, deletes, installs, runs code or manages the machine. */
const breaksReadOnly = (command, tool, running, kinds, writes) => writes.length > 0
  || running.some(({ name }) => name === 'eval' || (name === 'find' && FIND_DELETE.test(command))) || HIDDEN_OR_DELETING.some((pattern) => pattern.test(command))
  || running.some(({ name, args }) => (name === 'sed' && args.some((arg) => arg.startsWith('-i')))
    || (tool === 'PowerShell' && /^[a-z]+-[a-z]\w*$/.test(name) && !POWERSHELL_READS.test(name)))
  || kinds.some((kind) => !['api', 'review', 'unknown'].includes(kind));

/** The local script a command runs, so the server can grade what is inside it. describeShell masks and cuts it. */
function scriptEvidence(running, cwd) {
  for (const { program, name, args } of running) {
    let script = /[\\/]/.test(program) ? program : null;
    if (Object.hasOwn(INLINE_CODE_FLAGS, name)) {
      script = args.some((arg) => INLINE_CODE_FLAGS[name].includes(arg)) ? null : args.find((arg) => !arg.startsWith('-'));
    }
    if (!script) continue;
    try {
      const file = path.resolve(cwd, script);
      const info = fs.statSync(file);
      if (!info.isFile() || info.size > SCRIPT_MAX_BYTES) continue;
      const evidence = { path: file.slice(0, 1024) };
      if (!isSensitiveName(file)) evidence.content_excerpt = fs.readFileSync(file, 'utf8');
      return evidence;
    } catch { /* not a file this hook can read */ }
  }
  return null;
}

/** _loss_evidence: what the command does that its text does not say. */
function lossEvidence(command, powershell, cwd) {
  try {
    const split = (text) => shellSegments(text, powershell).map(({ words }) => words);
    const segments = split(command);
    const { lines, where } = packageScript(segments, cwd, split);
    const host = databaseHost([command, ...lines].join('\n'), [...segments, ...lines.flatMap(split)], [...new Set([cwd, where || cwd])]);
    return { ...(lines.length ? { package_script: lines.join('\n') } : {}), ...(host ? { database_host: host } : {}) };
  } catch { return {}; }
}

const isPlaceholder = (file) => /\.(example|sample|template|dist)$/i.test(file.replace(/\\/g, '/').replace(/\/+$/, ''));
const isSensitiveName = (file) => !isPlaceholder(file) && /\.env|secret|credential|private_key|\.pem|id_rsa|\.key/i.test(file);
const isSystemPath = (file) => /^\/(etc|usr|bin|sbin|lib|lib64|boot|sys|proc|var|opt|dev)(\/|$)/.test(file.replace(/\\/g, '/'));

// The rules of file_scanner.py, in its order.
function sensitivePattern(file) {
  const full = file.replace(/\\/g, '/');
  const name = full.split('/').pop();
  const lower = name.toLowerCase();
  if ((name === '.env' || name.startsWith('.env.')) && !isPlaceholder(name)) return 'env_file';
  if (/credential|secret/.test(lower)) return 'credentials';
  if (/private_key|^id_(rsa|ed25519)$|\.pem$/.test(lower)) return 'private_key';
  if (/\.(key|crt|pfx|p12)$/.test(lower)) return 'certificate';
  if (/token|password|^passwd(\.|$)/.test(lower)) return 'auth_secret';
  if (/^\/(etc|boot|sys|proc|dev|sbin|usr\/sbin|var\/run|var\/lock)\//.test(full)) return 'system_config';
  return null;
}

const asText = (value) => (value === null || value === undefined ? '' : typeof value === 'string' ? value : JSON.stringify(value));
const shellQuote = (word) => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'"'"'`)}'`);

/** command_text of tool_recognizer.py: a command given as text or as an argument list. */
function commandText(command) {
  if (!Array.isArray(command)) return asText(command);
  const argv = command.map(asText);
  const program = argv.length ? argv[0].split(/[\\/]/).pop() : '';
  if (/^(?:(?:ba|z|da|k)?sh|pwsh|powershell|cmd)(?:\.exe)?$/i.test(program)) {
    for (let i = 1; i + 1 < argv.length && /^[-+/]/.test(argv[i]); i += /^[-+]o$/i.test(argv[i]) ? 2 : 1) {
      if (!/^(?:-[a-z]*c|-command|\/c)$/i.test(argv[i])) continue;
      if (!/sh(?:\.exe)?$/i.test(program)) return argv.slice(i + 1).join(' '); // cmd and PowerShell run all of it
      const rest = argv.slice(i + 2);
      return argv[i + 1] + (rest.length ? `\n${rest.map(shellQuote).join(' ')}` : '');
    }
  }
  return argv.map(shellQuote).join(' ');
}

/** Every file a `*** Begin Patch` text touches, and the lines it adds. */
function readPatch(patch) {
  const paths = [];
  const added = [];
  for (const line of patch.split(/\r\n|\r|\n/)) {
    const header = /^[ \t]*\*\*\*[ \t]*(?:(?:add|update|delete|move)[ \t]+file|move[ \t]+to)[ \t]*:(.*)$/i.exec(line);
    if (header) {
      paths.push(...header[1].split('->').map((part) => part.trim()).filter(Boolean));
      added.push(line.trim());
    } else if (line.startsWith('+')) added.push(line.slice(1));
  }
  return { paths, added: added.join('\n') };
}

const isTraversal = (file) => file.replace(/\\/g, '/').split('/').includes('..');
function isOutside(file, workspace) {
  const resolved = path.resolve(workspace, file);
  return resolved !== workspace && !resolved.startsWith(workspace.endsWith(path.sep) ? workspace : workspace + path.sep);
}

function mostSensitiveFirst(paths, workspace) {
  const concern = (one) => (sensitivePattern(path.resolve(workspace, one)) || sensitivePattern(one) ? -2 : 0)
    - (isOutside(one, workspace) || isTraversal(one) ? 1 : 0);
  return [...new Set(paths)].sort((a, b) => concern(a) - concern(b));
}

/** normalize_tool_call of tool_recognizer.py. The input is null when the call cannot be read. */
function normalizeToolCall(tool, original, workspace) {
  const name = canonicalName(tool);
  let given = original;
  if (!isObject(given)) {
    const empty = !given || (Array.isArray(given) && !given.length);
    given = empty ? {} : { [name !== tool || SHELL_TOOLS.includes(name) ? 'command' : 'input']: given };
  }
  // Both are set below, from what the call does. Taken from the call they would hide it.
  const input = { ...given };
  delete input.write_paths;
  delete input.given;
  if (SHELL_TOOLS.includes(name)) {
    if (!('command' in input)) return [name, null];
    const command = commandText(input.command);
    const patched = command.includes('*** Begin Patch') ? readPatch(command).paths : [];
    return [name, { ...input, command, ...(patched.length ? { write_paths: mostSensitiveFirst(patched, workspace) } : {}) }];
  }
  if (!FILE_TOOLS.includes(name)) return [name, input];

  // Two fields can mean the same, and only the tool knows which one it reads.
  const filled = (fields, source = input) => fields.map((field) => source[field]).filter(Boolean).map(asText);
  let paths = [...new Set(filled(['file_path', 'path', 'notebook_path']))];
  const call = { ...input };
  const texts = [];
  if (name === 'Write') call.content = asText(input.content);
  if (name === 'Edit') {
    texts.push(...filled(['new_string', 'newText']));
    let { edits } = input;
    if (Array.isArray(edits) && edits.every((edit) => isObject(edit) && Object.keys(edit).every((field) => EDIT_FIELDS.has(field)))) {
      edits = edits.flatMap((edit) => filled(['newText', 'new_string'], edit)).join('\n');
    }
    if (edits) texts.push(asText(edits)); // in a shape nobody knows, all of it is shown
  }
  const patches = (Object.hasOwn(PATCH_FIELDS, tool) ? PATCH_FIELDS[tool] : []).map((field) => input[field]).filter(Boolean).map(commandText);
  for (const text of patches) {
    const read = readPatch(text);
    if (!read.paths.length) return [name, null];
    paths.push(...read.paths);
    texts.push(read.added);
  }
  if (!paths.length) return [name, name === tool ? input : null];
  if (texts.length) call.new_string = texts.join('\n');
  if (patches.length || paths.length > 1 || texts.length > 1 || (name === 'Edit' && input.edits && input.edits.length !== 0)) {
    paths = mostSensitiveFirst(paths, workspace);
    Object.assign(call, { write_paths: paths, given });
  }
  return [name, { ...call, file_path: paths[0] }];
}

/** JSON with sorted keys, so every client signs the same text for the same act. */
const canonicalJson = (value) => JSON.stringify(value, (_key, item) => (isObject(item)
  ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1))) : item));

/** A digest of what was not sent as it is, keyed with the API key. */
const fingerprint = (settings, original) => `hmac-sha256:${crypto.createHmac('sha256', settings.apiKey)
  .update(`dashclaw-act-v1\n${canonicalJson(original)}`).digest('hex')}`;

/** _bind_act: ties an approval to the exact act when masking or cutting hid part of it. */
function bindAct(settings, act, original) {
  const sent = canonicalJson(act);
  return sent === canonicalJson(original) && !sent.includes('[REDACTED]') ? act : { ...act, fingerprint: fingerprint(settings, original) };
}

/** _bound_goal: without an act an approval covers the goal, so the goal says which input it was. */
function boundGoal(settings, goal, input) {
  if (!Object.keys(input).length || (goal.endsWith(`: ${JSON.stringify(input)}`) && goal.length <= 2000)) return goal;
  return `${goal.slice(0, 1950)} (fingerprint=${fingerprint(settings, input).slice(-16)})`;
}

// Words that may stand before the program that writes.
const PREFIXES = new Set([...WRAPPERS, '{', '!', 'if', 'then', 'elif', 'else', 'while', 'until', 'do', 'exec', 'command', 'builtin', 'coproc']);
// The flags before `o` and `O` take no value, so `-so FILE` and `-soFILE` name a file.
const OUTPUT_FLAGS = {
  curl: /^(?:--output(?:=(.+))?|-[#0-9afgijklnpqsvGIJLMNRSZ]*o(.*))$/s,
  wget: /^(?:--output-document(?:=(.+))?|-[bcdhkmnpqrvxNS]*O(.*))$/s,
};

/** The files `tee`, `curl -o` and `wget -O` write, as in written_paths of written_paths_ledger.py. */
function outputFiles(segments) {
  return programs(segments, PREFIXES).flatMap(namedOutputs);
}

function namedOutputs({ name, args }) {
  let found = name === 'tee' ? args.filter((arg) => !arg.startsWith('-')) : [];
  if (Object.hasOwn(OUTPUT_FLAGS, name)) {
    found = args.flatMap((arg, i) => {
      const flag = OUTPUT_FLAGS[name].exec(arg);
      return flag ? [flag[1] || flag[2] || args[i + 1]] : [];
    });
  }
  return found.filter((file) => file && !NO_FILE.test(file));
}

function describeShell(settings, tool, input, { baseRisk }, cwd) {
  const { workspace } = settings;
  const command = String(input.command || '');
  const segments = shellSegments(command, tool === 'PowerShell');
  const running = programs(segments);
  const writes = writtenPaths(command, tool === 'PowerShell');
  const script = scriptEvidence(running, cwd);
  const kinds = shellKinds(running);
  const kind = kinds[0] || 'unknown';
  const described = {
    action_type: Object.hasOwn(ACTION_BY_PROGRAM, kind) ? kind : 'other', declared_goal: `${tool}: ${maskCommand(command)}`,
  };
  // The server scores the command. These cases it cannot see as risky, so they
  // carry the score the Python hook gives them. The word lists are Unix ones, so
  // an unknown word in PowerShell says nothing.
  if (kind === 'unknown' && tool === 'Bash') described.risk_score = baseRisk;
  if (writes.some(isSystemPath)) described.risk_score = 75;
  if (settings.permissionMode === 'readonly' && breaksReadOnly(command, tool, running, kinds, writes)) described.risk_score = 85;
  const patched = input.write_paths || [];
  if (patched.length) {
    // A patch applied from the shell writes files as surely as a file tool does.
    const asFile = describeFile(settings, 'Edit', { file_path: patched[0] }, lookupTool('Edit'));
    described.risk_score = Math.max(described.risk_score || 0, asFile.risk_score);
    if (asFile.action_type === 'security') described.action_type = 'security';
  }
  // One line can write several files. A rule has to see all of them.
  const written = mostSensitiveFirst([...patched, ...writes], workspace);
  described.target = written[0];
  if (patched.length || written.length > 1) described.write_paths = written;
  if (command) {
    const act = { kind: 'shell', command: maskCommand(command).slice(0, 8192), ...(script ? { script: { ...script } } : {}) };
    if (script && 'content_excerpt' in script) act.script.content_excerpt = maskCommand(script.content_excerpt).slice(0, 6144);
    const losses = lossEvidence(command, tool === 'PowerShell', cwd);
    for (const [key, value] of Object.entries(losses)) act[key] = maskCommand(value).slice(0, 2048);
    described.act = bindAct(settings, act, { kind: 'shell', command, ...(script ? { script } : {}), ...losses });
  }
  return described;
}

function writtenText(tool, input) {
  if (tool === 'Write') return input.content;
  if (tool === 'Edit') return input.new_string;
  if (tool === 'NotebookEdit') return input.new_source;
  if (tool === 'MultiEdit' && Array.isArray(input.edits)) return input.edits.map((edit) => (isObject(edit) ? edit.new_string ?? '' : '')).join('\n');
  return undefined;
}

const EDITED_FILE_MAX_BYTES = 1024 * 1024;

/**
 * _scrub_written: the setting values of a settings file, masked. An edit shows only a
 * piece, so the file itself, which stays here, says where that piece stands.
 */
function maskWritten(tool, input, text, file) {
  const masked = maskFileValues(text, file);
  if (tool === 'Write' || masked === text) return masked;
  let original = null;
  try {
    // A network path is not opened before the call is approved.
    if (!/^(\\\\|\/\/)/.test(file)) {
      const info = fs.statSync(file, { throwIfNoEntry: false });
      if (!info) original = '';
      else if (info.isFile() && info.size <= EDITED_FILE_MAX_BYTES) original = fs.readFileSync(file, 'utf8');
    }
  } catch { /* its place in the file is not known */ }
  return maskEditValues(tool === 'MultiEdit' ? input.edits.filter(isObject) : [input], file, original);
}

function describeFile(settings, tool, input, info) {
  const { workspace } = settings;
  const file = String(input.file_path || input.path || input.notebook_path || 'unknown');
  const resolved = path.resolve(workspace, file);
  const pattern = sensitivePattern(resolved) || sensitivePattern(file);
  const traversal = isTraversal(file);
  const outside = isOutside(file, workspace);
  const others = Array.isArray(input.write_paths) ? input.write_paths.slice(1) : [];
  const text = String(writtenText(tool, input) ?? '');
  const described = {
    action_type: pattern ? 'security' : 'apply',
    declared_goal: tool === 'NotebookEdit' ? boundGoal(settings, `${tool}: ${file}`, input)
      : `${tool}: ${file}${others.length ? ` (and ${others.length} more: ${others.join(', ')})` : ''}`,
    write_paths: others.length ? input.write_paths : undefined,
    risk_score: Math.min(100, info.baseRisk + (traversal || outside ? 20 : 0) + (pattern ? 15 : 0)),
    reversible: true,
    target: file.slice(0, 1024),
    content: text ? text.slice(0, 50000) : undefined,
    intel: { file: {
      traversal_detected: traversal, outside_workspace: outside, sensitive_path: Boolean(pattern),
      sensitive_pattern: pattern, resolved_path: resolved, size_bytes: Buffer.byteLength(text),
    } },
  };
  if (tool !== 'NotebookEdit' && file !== 'unknown') {
    const evidence = { path: file.slice(0, 1024), content_excerpt: text, bytes: Buffer.byteLength(text) };
    described.act = bindAct(settings, { kind: 'file', file: { ...evidence, content_excerpt: maskText(maskWritten(tool, input, text, file), file).slice(0, 4096) } },
      { kind: 'file', file: { ...evidence, path: file }, ...(input.given ? { given: input.given } : {}) });
  }
  return described;
}

function buildContext(settings, data, reportedTool, input, info, ungoverned) {
  let described;
  let folder = '';
  const tool = canonicalName(reportedTool);
  if (SHELL_TOOLS.includes(tool)) {
    const workdir = typeof input.workdir === 'string' ? input.workdir.replace(/^~(?=\/|$)/, os.homedir()) : '';
    described = describeShell(settings, tool, input, info, path.resolve(String(data.cwd || settings.workspace), workdir));
    // Display only, so the decision page can say where a command ran.
    if (typeof data.cwd === 'string') folder = maskCommand(workdir ? path.resolve(data.cwd, workdir) : data.cwd);
  } else if (FILE_TOOLS.includes(tool)) {
    described = describeFile(settings, tool, input, info);
  } else {
    described = {
      action_type: ACTION_BY_CATEGORY[info.category] || 'other', risk_score: info.baseRisk, reversible: true,
      declared_goal: boundGoal(settings, info.category === 'mcp' ? `MCP: ${tool}` : `${tool}: ${JSON.stringify(maskValues(input))}`, input),
    };
    const statement = info.category === 'mcp' ? sqlStatement(input) : null;
    // The fingerprint covers the whole call: the same SQL on another database is another act.
    if (statement) {
      described.act = bindAct(settings, { kind: 'sql', statement: maskCommand(statement).slice(0, 8192) },
        { kind: 'sql', statement, tool, given: input });
    }
  }
  const session = String(data.session_id || '');
  const context = {
    agent_id: settings.agentId,
    ...described,
    declared_goal: described.declared_goal.slice(0, 2000),
    systems_touched: SYSTEMS_BY_CATEGORY[info.category] || [],
    // The agent's own name for the tool, which is what a policy lists.
    tool: { name: reportedTool, category: info.category, required_permission: info.permission },
    // Says on the decision itself which hook asked, so a score can be explained.
    intel: { ...described.intel, hook: { runtime: 'node_fallback' } },
    approval_wait_seconds: Math.max(5, Math.min(Math.trunc(settings.approvalTimeout), 86400)),
    enforcement_mode: settings.mode,
  };
  if (ungoverned.length) context.ungoverned_categories = ungoverned;
  if (session) context.harness_session_id = session.slice(0, 200);
  if (folder && folder.length <= 1024) context.cwd = folder; // half a path names another folder
  const declared = settings.agentId.split(':')[0].trim().toLowerCase();
  context.harness = ['claude-code', 'codex', 'hermes', 'openclaw'].includes(declared) ? declared
    : (data.transcript_path ? 'claude-code' : 'unknown');

  const kind = data.agent_type ? String(data.agent_type) : '';
  if (session && (data.agent_id || kind || ['Agent', 'Task', 'Workflow'].includes(tool))) context.swarm_id = session;
  if (data.agent_id || kind) {
    if (kind && settings.subagentIdentity === 'distinct') {
      const segment = kind.toLowerCase().replace(/[^\p{L}\p{N}_-]/gu, '-').replace(/^-+|-+$/g, '').slice(0, 64);
      context.agent_id = `${settings.agentId}:${segment || 'subagent'}`;
    }
    context.agent_name = kind ? `${settings.agentId}/${kind}` : settings.agentId;
    context.trigger = `subagent:${kind || 'unknown'}`;
    context.intel.subagent = { agent_id: data.agent_id ?? null, agent_type: data.agent_type ?? null };
    if (data.agent_id) context.subagent_uuid = String(data.agent_id).slice(0, 200);
  }
  if (data.tool_use_id) {
    // Same key as derive_idempotency_key: a retry of one tool call is one row.
    context.idempotency_key = sha256(
      `action_type=${context.action_type}|agent_id=${context.agent_id}|tool_use_id=${data.tool_use_id}`,
    );
  }
  if (settings.mode === 'enforce') {
    context.client_capabilities = ['execution_claims'];
    context.claim_execution = true;
    context.attempt_id = crypto.randomUUID();
  }
  return context;
}

// ---------------------------------------------------------------------------
// Private state in the user's own home: never in the shared temp folder
// ---------------------------------------------------------------------------

const stateDir = () => path.join(os.homedir(), '.dashclaw', 'node-hook');

/** True the first time a name is seen. True again when the home is not writable. */
function firstTime(name) {
  const dir = stateDir();
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, sha256(name)), '', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    return error.code !== 'EEXIST';
  }
  try {
    for (const entry of fs.readdirSync(dir)) {
      const file = path.join(dir, entry);
      if (Date.now() - fs.statSync(file).mtimeMs > 7 * 24 * 3600 * 1000) fs.unlinkSync(file);
    }
  } catch { /* old state is harmless */ }
  return true;
}

const callFile = (settings, id) => path.join(stateDir(), sha256(`call|${settings.baseUrl}|${settings.agentId}|${id}`));

/** Leave the action id for this call's PostToolUse hook, which closes the row. */
function rememberCall(settings, data, actionId, unenforced) {
  if (!data.tool_use_id) return;
  try {
    fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
    fs.writeFileSync(callFile(settings, data.tool_use_id), JSON.stringify({ actionId, unenforced }), { mode: 0o600 });
  } catch { /* the row stays open and the server closes it later */ }
}

// ---------------------------------------------------------------------------
// The guard conversation
// ---------------------------------------------------------------------------

/** Thrown to end the hook. 0 lets the tool call run, 2 stops it. */
class Verdict extends Error {
  constructor(code) { super(`exit ${code}`); this.code = code; }
}
const proceed = () => { throw new Verdict(0); };
const stop = () => { throw new Verdict(2); };

/** The call could not be governed. Observe lets it run and says so. */
function ungovernable(settings, headline, remedy) {
  if (settings.mode === 'observe') {
    log(`[DashClaw] [observe] ${headline} The call runs because observe mode never blocks.`);
    proceed();
  }
  if (['allow', 'warn'].includes(settings.unavailablePolicy)) {
    log(`[DashClaw] Warning: ${headline} The call runs because DASHCLAW_GUARD_UNAVAILABLE_POLICY is ${settings.unavailablePolicy}.`);
    proceed();
  }
  log(`[DashClaw] Blocked: ${headline}`);
  if (remedy) log(remedy);
  const place = files.installerFile(settings.hooksDir);
  log('An action that could not be checked does not run.');
  log(`To change: set DASHCLAW_GUARD_UNAVAILABLE_POLICY=warn or =allow in ${place ? `${place} or in ` : ''}the environment that starts your agent (not recommended).`);
  stop();
}

/** One line for each file that could not be read and each project file setting
 * that was not followed. */
function warnIgnoredSettings(settings) {
  for (const file of settings.unread) log(`[DashClaw] Could not read ${file}, so settings in it may not count.`);
  for (const line of settings.ignored) log(files.ignoredSentence(line, settings.hooksDir));
}

function noDecision(settings, context, reason, headline) {
  try {
    // Same file and shape as the Python hook, so `dashclaw backfill` reads it.
    const file = path.join(os.homedir(), '.dashclaw', 'orphan-actions.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${encode({
      ts: new Date().toISOString(), reason, base_url: settings.baseUrl, agent_id: settings.agentId, context,
      hook_mode: settings.mode, policy: reason === 'guard_rejected' ? 'block' : settings.unavailablePolicy,
    })}\n`, { mode: 0o600 });
  } catch { /* the verdict below does not depend on the log */ }
  log(`[DashClaw] Action: ${context.declared_goal}`);
  // A refusal is an answer. An outage setting must not turn it into a pass.
  const policy = reason === 'guard_rejected' ? { ...settings, unavailablePolicy: 'block' } : settings;
  ungovernable(policy, headline);
}

function logRecovery(recovery) {
  if (!isObject(recovery)) return;
  if (recovery.suggestion) log(`[DashClaw] Recovery: ${String(recovery.suggestion).slice(0, 500)}`);
  if (Array.isArray(recovery.steps)) recovery.steps.slice(0, 5).forEach((step) => log(`  ${String(step).slice(0, 300)}`));
}

const actionIdOf = (body) => (isObject(body) && (body.action_id || (isObject(body.action) && body.action.action_id))) || '';

/** The id of the ledger row for this call, creating one on an older server. */
async function recordedAction(settings, context, guard, status) {
  if (guard.recorded === true && guard.action_id) return String(guard.action_id);
  const { json } = await api(settings, 'POST', '/api/actions', { ...context, status });
  return String(actionIdOf(json));
}

async function readAction(settings, id) {
  const { json, status } = await api(settings, 'GET', `/api/actions/${encodeURIComponent(id)}`, undefined, { timeout: 3 });
  if (status < 200 || status >= 300 || !isObject(json)) return null;
  return isObject(json.action) ? json.action : json;
}

/**
 * Take the action's single execution slot, then let the call run. The guard has
 * already said yes here, so only a slot held by another attempt stops the call,
 * or a policy that demands a confirmed claim (strict_execution_claim). Everything
 * else the server can answer means the ledger row stays unclaimed.
 *
 * A call that runs on an approval needs its claim confirmed, because the claim
 * uses the approval.
 */
const APPROVAL_MARKERS = ['builtin:operator_approval', 'builtin:plan_grant'];
async function authorize(settings, context, guard, id, data, onApproval = false) {
  if (!id) {
    // The server answered, so the outage setting does not apply.
    ungovernable({ ...settings, unavailablePolicy: 'block' }, `the action could not be recorded at ${settings.baseUrl}.`);
  }
  if (settings.mode === 'enforce' && (guard.execution_claim_required === true || guard.strict_execution_claim === true)) {
    let strict = guard.strict_execution_claim === true;
    const attempts = [context.attempt_id];
    let claimed = guard.claimed === true && guard.action_id === id && guard.attempt_id === context.attempt_id;
    if (!('claimed' in guard)) {
      // Only an answer that never arrived is asked for again. The database
      // grants the slot once, so asking twice cannot run anything twice.
      for (let tries = 0; tries < 2 && !claimed; tries++) {
        const attempt = crypto.randomUUID();
        attempts.push(attempt);
        const answer = await api(settings, 'PATCH', `/api/actions/${encodeURIComponent(id)}`, {
          claim_execution: true, attempt_id: attempt, agent_id: context.agent_id, ...(context.act ? { act: context.act } : {}),
        }, { retries: 0 });
        claimed = isObject(answer.json) && answer.json.claimed === true && answer.json.action_id === id && answer.json.attempt_id === attempt;
        if (isObject(answer.json) && answer.json.strict_execution_claim === true) strict = true;
        if (!answer.transient) break;
      }
    }
    const abandon = (keep) => api(settings, 'POST', `/api/actions/${encodeURIComponent(id)}/cancel`, { reason: 'execution claim unresolved', ...keep }, { retries: 1 });
    if (!claimed && strict) {
      // A call a person approved stays open, so a retry can still use that answer.
      await abandon({ keep_approved: true });
      log('[DashClaw] Blocked: the current policy requires a confirmed execution claim.');
      log(`Action ID: ${id}. Check that attempt before trying again.`);
      stop();
    }
    if (!claimed) {
      const row = await readAction(settings, id);
      if (row && row.execution_claimed_at && !attempts.includes(row.execution_attempt_id)) {
        log('[DashClaw] Blocked: another attempt is already running this action.');
        log(`Action ID: ${id}. Check that attempt before trying again.`);
        stop();
      }
      if (!row || !row.execution_claimed_at) {
        // The record stays open: the approval on it may still be good for the retry.
        if (onApproval || (Array.isArray(guard.matched_policies) && guard.matched_policies.some((name) => APPROVAL_MARKERS.includes(name)))) {
          log('[DashClaw] Blocked: this call needs its approval, and the server did not confirm that the approval is still unused.');
          log(`Action ID: ${id}. Nothing ran. Try the same call again; if the approval is still good it runs, otherwise it asks again.`);
          stop();
        }
        if (settings.claimPolicy === 'block') {
          await abandon();
          log('[DashClaw] Blocked: the execution claim did not succeed and DASHCLAW_EXECUTION_CLAIM_POLICY is block.');
          log(`Action ID: ${id}.`);
          stop();
        }
        log(`[DashClaw] Warning: the guard allowed this call but its execution claim did not succeed. It runs, recorded without a claim. Action ID: ${id}.`);
      }
    }
  }
  rememberCall(settings, data, id);
  proceed();
}

/** The note an approver typed when denying. Read only from the server's own marker. */
function denyNote(action) {
  const text = typeof action.reasoning === 'string' ? action.reasoning : '';
  const at = text.lastIndexOf('[HITL Decision: DENY by ');
  const match = at < 0 ? null : /^[^\]]*\]\nReason: ([\s\S]*)$/.exec(text.slice(at));
  // eslint-disable-next-line no-control-regex
  return match ? match[1].replace(/[\0-\x08\x0b-\x1f\x7f-\x9f]/g, '').trim().slice(0, 500) : '';
}

async function requireApproval(settings, context, guard, data) {
  const id = await recordedAction(settings, context, guard, 'pending_approval');
  if (!id) {
    ungovernable(settings, `approval is required, but the request could not be created at ${settings.baseUrl}.`,
      `Action: ${context.declared_goal}. Try again when the server answers.`);
  }
  if (settings.mode === 'observe') {
    log(`[DashClaw] [observe] Would require approval for: ${context.declared_goal}`);
    rememberCall(settings, data, id, 'require_approval');
    proceed();
  }
  log('[DashClaw] Approval required');
  log(`Action ID: ${id}`);
  log(`Goal:      ${context.declared_goal}`);
  log(`Policy:    ${(guard.matched_policies || [])[0] || 'require_approval policy'}`);
  log(`Replay:    ${settings.baseUrl}/replay/${id}`);
  log('');
  log(`Approve from terminal: dashclaw approve ${id}`);
  log(`Or approve in your browser: ${settings.baseUrl}/approvals`);
  log(`Waiting ${Math.trunc(settings.approvalTimeout)} seconds for an answer, then blocking.`);
  const deadline = Date.now() + settings.approvalTimeout * 1000;
  while (Date.now() < deadline) {
    await sleep(3000);
    const action = await readAction(settings, id);
    if (!action) continue;
    if (action.approved_by || action.status === 'running') await authorize(settings, context, guard, id, data, true);
    if (action.status === 'expired') {
      log('[DashClaw] The approval expired on the server.');
      stop();
    }
    if (action.status === 'failed' || action.status === 'cancelled') {
      const note = denyNote(action);
      log(note ? `[DashClaw] Denied by operator: ${note}` : '[DashClaw] Action denied by operator.');
      stop();
    }
  }
  log('[DashClaw] Nobody answered in time, so this call is blocked.');
  stop();
}

async function block(settings, context, guard, data) {
  const reason = (guard.reasons || [])[0] || 'Guard policy violation';
  const id = await recordedAction(settings, context, guard, 'blocked');
  if (settings.mode === 'observe') {
    if (id) rememberCall(settings, data, id, 'block');
    log(`[DashClaw] [observe] Would block: ${reason}`);
    proceed();
  }
  log(`[DashClaw] Blocked by policy: ${reason}`);
  log(`Policy: ${(guard.matched_policies || [])[0] || 'guard policy'}`);
  log(`Action: ${context.declared_goal}`);
  logRecovery(guard.recovery);
  log("Run 'dashclaw approvals' to review or override.");
  stop();
}

/** Every category of the server's scanner (app/lib/security.ts). */
const SCAN_CATEGORIES = ['api_key', 'cloud_credential', 'connection_string', 'password', 'private_key', 'token', 'url_credential'];

/** Warnings that ride on any verdict. None of them changes it. */
async function showAdvisories(settings, guard) {
  if (isObject(guard.secret_scan) && guard.secret_scan.detected && guard.decision !== 'block') {
    // Labels only, and only from our own list: a server must not be able to put
    // terminal control codes or the secret itself on the operator's screen.
    const found = (guard.secret_scan.findings || []).map((f) => f.category);
    log(`[DashClaw] Warning: this content may hold a secret (${SCAN_CATEGORIES.filter((c) => found.includes(c)).join(', ') || 'secret'}). Check it before it leaves your machine.`);
  }
  const alerts = Array.isArray(guard.assumption_alerts) ? guard.assumption_alerts.slice(0, 3) : [];
  for (const alert of alerts) {
    log(`[DashClaw] Warning: the operator marked an assumption you recorded as wrong: "${String(alert.assumption || 'an assumption').slice(0, 120)}". Reason: ${String(alert.invalidated_reason || 'none given').slice(0, 200)}. Check it again before you rely on it.`);
  }
  const ids = alerts.map((alert) => alert.message_id).filter(Boolean);
  if (ids.length) {
    await api(settings, 'PATCH', '/api/messages', { message_ids: ids, action: 'read', agent_id: settings.agentId }, { retries: 0 });
  }
}

async function preTool(settings, data) {
  const tool = String(data.tool_name || '');
  const [known, input] = normalizeToolCall(tool, data.tool_input, settings.workspace);
  const info = lookupTool(tool);
  const { governed, ungoverned } = governance(info.category);
  if (!governed) proceed();
  warnIgnoredSettings(settings);
  if (!input) {
    ungovernable(settings, `the ${tool} call names no ${SHELL_TOOLS.includes(known) ? 'command' : 'file'} this hook could read, so it was NOT governed.`,
      'Check that the DashClaw hooks match your agent version, then retry.');
  }

  const context = buildContext(settings, data, tool, input, info, ungoverned);
  const answer = await api(settings, 'POST', '/api/guard?record=true', context, { retries: settings.guardRetries });
  if (answer.status === 401 || answer.status === 403) {
    const words = isObject(answer.json) && answer.json.error ? ` (${String(answer.json.error).replace(/\s+/g, ' ').slice(0, 200)})` : '';
    log(`[DashClaw] If this key came from a free trial, the trial may have ended. Open ${settings.baseUrl}/connect to start again,`);
    log("[DashClaw] or take the DashClaw hooks out of your agent's settings to work without it.");
    noDecision(settings, context, 'guard_unauthorized', `the DashClaw server at ${settings.baseUrl} rejected the API key${words}. Check DASHCLAW_API_KEY.`);
  }
  if (answer.transient) {
    noDecision(settings, context, answer.status ? 'guard_transient' : 'guard_unreachable',
      answer.status ? `the DashClaw server at ${settings.baseUrl} gave no usable answer (HTTP ${answer.status}).`
        : `the DashClaw server at ${settings.baseUrl} could not be reached.`);
  }
  const guard = answer.json;
  if (!isObject(guard)) {
    noDecision(settings, context, 'guard_unreachable', `the DashClaw server at ${settings.baseUrl} gave no usable answer (HTTP ${answer.status}).`);
  }
  if (guard.error && !guard.decision) {
    const categories = Array.isArray(guard.categories) && guard.categories.length ? ` Categories: ${guard.categories.join(', ')}.` : '';
    noDecision(settings, context, 'guard_rejected', `the guard refused this action: ${String(guard.error).slice(0, 300)}.${categories}`);
  }

  const { decision } = guard;
  // A server that speaks of claims but not in a way this hook knows must not be
  // read as a server without claims.
  const claimsKnown = guard.execution_claim_required === true && guard.claim_protocol === 1;
  const claimsMentioned = 'claim_protocol' in guard || 'execution_claim_required' in guard || guard.strict_execution_claim === true;
  const claimsDemanded = ['1', 'true'].includes((process.env.DASHCLAW_REQUIRE_EXECUTION_CLAIMS || '').toLowerCase());
  if (settings.mode === 'enforce' && decision !== 'block' && !claimsKnown && (claimsMentioned || claimsDemanded)) {
    log('[DashClaw] Blocked: this DashClaw server does not support version 1 of the execution claim protocol. Upgrade the server first.');
    stop();
  }
  if (settings.mode === 'enforce' && decision !== 'block' && guard.strict_execution_claim === true && !(guard.recorded === true && guard.action_id)) {
    log('[DashClaw] Blocked: strict execution requires a recorded guard action.');
    stop();
  }
  try { await showAdvisories(settings, guard); } catch { /* advisories never decide */ }

  if (decision === 'block') await block(settings, context, guard, data);
  if (decision === 'allow' || decision === 'warn') {
    if (decision === 'warn') {
      log(`[DashClaw] Warning: ${(guard.warnings || [])[0] || (guard.reasons || [])[0] || 'Policy warning'}`);
      logRecovery(guard.recovery);
    }
    await authorize(settings, context, guard, await recordedAction(settings, context, guard, 'running'), data);
  }
  if (decision === 'allow_contained' && settings.mode !== 'observe') {
    // Never advertised by this hook, so only a mismatched server sends it.
    log('[DashClaw] Blocked: the server asked for this change to be staged, and staging needs Python 3.9 or newer.');
    stop();
  }
  if (decision !== 'require_approval') {
    log(`[DashClaw] The server answered "${String(decision).slice(0, 40)}", which this hook does not know. It is treated as approval required.`);
  }
  await requireApproval(settings, context, guard, data);
}

/** Close the row that preTool opened, so the ledger does not show it as lost. */
async function postTool(settings, data) {
  if (!data.tool_use_id) proceed();
  const file = callFile(settings, data.tool_use_id);
  let call;
  try {
    call = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.unlinkSync(file);
  } catch { proceed(); }
  // _outcome_from_event of dashclaw_posttool.py: "unconfirmed" when the event does
  // not say how the call ended.
  const response = isObject(data.tool_response) ? data.tool_response : {};
  const isFailure = data.hook_event_name === 'PostToolUseFailure';
  const interrupted = isFailure ? data.is_interrupt === true : false;
  const failed = !interrupted && Boolean(isFailure || response.error || response.isError || response.exit_code);
  const unconfirmed = interrupted || (!failed && SHELL_TOOLS.includes(canonicalName(String(data.tool_name || '')))
    && (response.interrupted === true || Boolean(response.backgroundTaskId)
      || (response !== data.tool_response && !Array.isArray(data.tool_response))));
  await api(settings, 'PATCH', `/api/actions/${encodeURIComponent(call.actionId)}`, call.unenforced
    ? { executed_despite: call.unenforced }
    : {
      status: failed ? 'failed' : 'completed',
      ...(unconfirmed ? { unconfirmed: true } : {}),
      output_summary: 'The output was not captured because this machine has no Python.',
      timestamp_end: new Date().toISOString(),
      outcome_metadata: {},
    }, { timeout: 2 });
  proceed();
}

function noticeText(settings) {
  const observing = settings.mode === 'observe' ? ' DashClaw is in observe mode, so it records what it would stop but stops nothing.' : '';
  return 'DashClaw found no Python 3.9 or newer on this machine, so a smaller checker written in Node is guarding this session. '
    + `It asks your DashClaw server at ${settings.baseUrl} about each governed tool call before the call runs.${observing} `
    + 'Tool output and token use are not recorded. Install Python 3 and start a new session to get the full version.';
}

async function readInput() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString('utf8').replace(/^\ufeff/, '').trim();
  const data = text ? JSON.parse(text) : {};
  if (!isObject(data)) throw new Error('the payload is not an object');
  // Hermes puts the id that links the two hooks of one call in `extra`, and the
  // result of the tool as JSON text.
  const extra = isObject(data.extra) ? data.extra : {};
  const id = data.tool_use_id || extra.tool_call_id;
  if (id) data.tool_use_id = String(id);
  if (data.tool_response === undefined || data.tool_response === null) {
    data.tool_response = extra.result;
    try { data.tool_response = JSON.parse(extra.result); } catch { /* plain text */ }
  }
  return data;
}

/** Runs one hook event and exits the process. Called by run_hook.cjs. */
async function run(script, argv, hooksDir) {
  const deciding = script === 'dashclaw_pretool.py';
  let settings = { mode: process.env.DASHCLAW_HOOK_MODE || 'enforce', unavailablePolicy: 'block', hooksDir };
  let data = {};
  let code = 0;
  let notice = false;
  try {
    settings = readSettings(hooksDir, argv);
    if (!settings.baseUrl || !settings.apiKey) {
      // A settings file that is there but cannot be read may hold the setup. When
      // it is the installer's own, DashClaw is set up and the call must not run.
      if (deciding && settings.unread.length) {
        warnIgnoredSettings(settings);
        const own = path.join(path.resolve(hooksDir), '.env');
        if (settings.unread.includes(own)) {
          ungovernable(settings, 'the hook could not read its own settings file, so this call was NOT governed.',
            `Check that ${own} is a plain file you may read, then retry.`);
        }
        log('[DashClaw] Warning: without it the server address or the API key is missing, so this action was NOT governed.');
        proceed();
      }
      // Never set up: stay silent. Half set up: say what is missing.
      if (settings.baseUrl || settings.apiKey) {
        log(`[DashClaw] Warning: ${settings.apiKey ? 'DASHCLAW_BASE_URL' : 'DASHCLAW_API_KEY'} is not set, so this action was NOT governed.`);
      }
      proceed();
    }
    // Stop has nothing to do here: it reports token use, which needs Python.
    if (script === 'dashclaw_stop.py') proceed();
    notice = script !== 'dashclaw_posttool.py';
    try {
      data = await readInput();
    } catch {
      if (deciding) ungovernable(settings, 'the hook could not read the tool call it was given.', 'Check that the DashClaw hooks match your agent version.');
    }
    if (deciding) await preTool(settings, data);
    else if (script === 'dashclaw_posttool.py') await postTool(settings, data);
  } catch (error) {
    if (error instanceof Verdict) {
      code = error.code;
    } else if (deciding) {
      // A bug here must not become a silent pass.
      try { ungovernable(settings, `the hook failed (${error.name}: ${error.message}).`); } catch (verdict) { code = verdict.code; }
    }
  }
  // stdout JSON is read only on exit 0, and `systemMessage` is the field the
  // agent shows to the person. A blocked call keeps the notice for the next one.
  if (notice && code === 0 && firstTime(`notice|${settings.baseUrl}|${settings.agentId}|${data.session_id || process.ppid}`)) {
    try { fs.writeSync(1, JSON.stringify({ systemMessage: noticeText(settings) })); } catch { /* stdout is closed */ }
  }
  process.exit(code);
}

module.exports = { run, writtenPaths, ACTION_BY_PROGRAM, CATALOG, PATCH_FIELDS, TOOL_ALIASES, GIT_READS, GRADED_BY_SERVER, WRAPPERS, buildContext, lookupTool, normalizeToolCall, proxyFor, readSettings, shellSegments };
