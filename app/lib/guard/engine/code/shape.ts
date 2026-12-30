/**
 * Guard engine, code reader: languages nobody wrote a full reader for.
 *
 * Lua, R, Julia, Groovy, Scala, Kotlin, Swift, AppleScript, Tcl, Elixir,
 * Erlang, the Lisps, Haskell, OCaml, Go and the rest share a few shapes: a call
 * that runs a shell line, a call that removes a folder, code that is fetched
 * and then evaluated, a secret file that goes out. Those are looked for one
 * statement at a time, with plain string constants followed.
 *
 * The answer never claims the program was read: `code.shape.unread` is always
 * part of it, so the act is reported as not fully understood.
 *
 * Pure and synchronous. No pattern here can take more than linear time: each
 * works on one statement of bounded length.
 */
import type { Effect, EffectKind, Harm, TargetEnv } from '../types';
import { classifyPath } from '../targets';
import { readSql } from '../sql';
import { shQuote } from './fold';
import { deleteHarm } from './paths';

const MAX_SOURCE = 60_000;
const MAX_STATEMENTS = 1200;
const MAX_STATEMENT = 4000;

const HOME = /os\.getenv\s*\(\s*["']HOME["']\s*\)|Sys\.getenv\s*\(\s*["']HOME["']\s*\)|System\.(getenv|get_env)!?\s*\(\s*["']HOME["']\s*\)|System\.getProperty\s*\(\s*["']user\.home["']\s*\)|System\.user_home!?(\(\))?|NSHomeDirectory\(\)|os\.homedir\(\)|homedir\(\)|path\.expand\s*\(\s*["']~["']\s*\)|\$?(::)?env\(HOME\)|ENV\[\s*["']HOME["']\s*\]|os\.UserHomeDir\(\)|FileManager\.default\.homeDirectoryForCurrentUser(\.path)?/g;

/** Calls that hand a line, or a list of words, to a shell or start a program. */
const SHELL = /\b(os\.execute|execv[pe]{0,2}|execl[pe]?|posix_spawnp?|Command::new|Process\.Start|spawnProcess|executeShell|startProcess|std\.process\.Child|spawnShell|jobstart|termopen|io\.popen|system2?|shell|popen|execute_command|Sys\.command|Unix\.system|os:cmd|System\.(cmd|shell)|Port\.open|callCommand|callProcess|readProcess|spawnCommand|execShellCmd|execProcess|execCmd(Ex)?|exec\.Command|Process\.run(Sync)?|ProcessBuilder|run-program|run-shell-command|shell-command(-to-string)?|call-process(-shell-command)?|start-process|subprocess|doShellScript|\$\.system)\b|Runtime\.getRuntime\(\)\.exec|:os\.cmd|clojure\.java\.shell\/sh|\((shell\/|sh\/)?sh\s+"|\bshell\s+"|babashka\.process\/\w+|do shell script|\brun\s*\(\s*`|\brun\s*\(\s*pipeline|\.execute\(\s*\)|["\])]\s*\.?!!?(\s|$|[;)])|\bcall\s+system\s*\(|^\s*:?!\s*\S/;
const DELETE = /\b(unlink|remove_dir_all|remove_all|remove_dir|rmdirRecurse|deleteTree|deleteDir|deleteRecursively|deleteOnExit|removeItem(AtPath|AtURL)?|trashItem|removeDir(ectory)?(Recursive)?|removePathForcibly|rm_rf!?|rm!?|rmdir!?|rmtree|remove_tree|delete_?tree|remove-?tree|remove(-directory)?-?recursive|del_dir(_r)?|delete-(directory|file)(\/files|-tree|-recursive\w*)?|delete-tree|delete-directory-tree|file\s+delete|file\.remove|file_delete|dir_delete|os\.remove(All)?|os\.RemoveAll|FileUtils\.(rm\w*|delete\w*|cleanDirectory|forceDelete)|Files\.(delete\w*|walk)|removeSync|deleteSync|File\.(delete|rm(_rf)?!?|rmdir)|Directory\.Delete|wipe_dir|del)\b|\.delete\(\s*(\)|dir\s*:|file\s*:)|\bDeleteDirectory\[|\bcall\s+delete\s*\(/;
const WHOLE = /recursive\s*[:=]\s*(TRUE|T|true)\b|recursive|deleteDir|deleteRecursively|removeItem|rm_rf|_?tree|[tT]ree\b|_all\b|Recurse|RemoveAll|del_dir_r|removePathForcibly|delete-directory|directory\/files|-force|["']s["']|["'][^"']*r[^"']*["']\s*\)\s*$|Recursive|rmdir\s*\([^)]*,|FileUtils\.(rm|delete|clean|force)|dir_delete|trashItem|\bdir\s*:|DeleteContents|\b(foreach|map|walk|lapply|sapply|Enum\.each)\b/;
const EVAL = /\b(source(_url|_gist)?|eval(uate|Path|q|String|_string|-string|_file)?|include(_string)?|load(string|file|Script|-file|_file|String)?|dofile|parse|Eval\.me|GroovyShell|Code\.(eval\w*|require_file|compile_string)|uplevel|engine\.eval|interpret|read-from-string|do\s+script|run\s+script)\b/;
const FETCH = /https?:\/\/|\bftp:\/\/|\b(download(\.file|String|_file)?|Downloads\.download|getURL|http\.(request|get)|HTTP\.get|httr::GET|httpc:request|url-retrieve\w*|URL\s*\(|urlopen|fetch|geturl|HTTPoison\.get|Req\.get|http::geturl|slurp\s+"https?)\b/;
const DECODE = /base64|b64|from_?hex|rawToChar|decode64|hex2bin|Base64|chartr\s*\(|string\.char\s*\(|fromCharCode/;
const SEND = /\b(httr2?::(POST|PUT|PATCH|upload_file)|POST|PUT|http\.request|HTTP\.(post|put|request)|httpc:request\s*\(\s*post|HTTPoison\.(post|put)|Req\.(post|put)|URLSession|URLRequest|http::geturl|socket\.(tcp|udp|http)|TCPSocket|gen_tcp|sendmail|smtp|RestClient|HttpURLConnection|HttpClient|requests?\.post|client\/post|url-request-data|curlPerform|postForm|sendString|webwrite|urlwrite|NWConnection|Socket\()/;
const ENV_ALL = /\bSys\.getenv\s*\(\s*\)|System\.getenv\s*\(\s*\)|System\.get_env\s*\(\s*\)|ProcessInfo\.processInfo\.environment\b(?!\[)|\bENV\b(?!\[)|os:getenv\s*\(\s*\)|process-environment|os\.Environ\(\)|sys\.env\b(?!\()|\benviron\b/;
const SQL_CALL = /\b(db(Execute|SendQuery|SendStatement|GetQuery)|DBI::\w+|execute(Update|Query|Batch)?!?|query!?|Repo\.query!?|SQL\.query!?|sqlQuery|sqldf|exec|Exec(Context)?|sqlUpdate|eval|cur:execute|conn:execute)\b/;
const SQL_TEXT = /^\s*(DROP|TRUNCATE|DELETE\s+FROM|UPDATE\s|ALTER\s+TABLE)\b/i;
const OPEN_WRITE = /\b(writeLines|write(_?lines|_?text|String|File|_file)?|write!?|cat|sink|spit|open|io\.open|File\.write!?|append(Text|_file)?|writeText|createSymbolicLink|copyItem|moveItem|copyFile|renameFile|file\s+(copy|rename)|os\.(rename|WriteFile|Create|OpenFile))\b|\.(text|bytes)\s*=/;
const POWER = /\b(tell\s+app(lication)?\s+"(System Events|Finder|loginwindow)")?[^\n]*\b(to\s+)?(shut\s*down|restart|«event aevt(rsdn|rrst)»)\b/i;

function eff(kind: EffectKind, harm: Harm, rule: string, tool: string, target?: string, sure = false): Effect {
  const e: Effect = { kind, harm, rule, tool, sure };
  if (target) e.target = target.slice(0, 2000);
  return e;
}

/** The program without its comments, cut where a statement ends. Strings are left whole. */
function statements(source: string, hash: boolean): string[] {
  const out: string[] = [];
  let cur = '';
  let quote = '';
  let depth = 0;
  for (let i = 0; i < source.length && out.length < MAX_STATEMENTS; i++) {
    const c = source.charAt(i);
    if (quote) {
      cur += c;
      if (c === '\\') cur += source.charAt(++i);
      else if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || (c === "'" && /[\s(,=[{:]$|^$/.test(cur.slice(-1)))) quote = c;
    else if (hash && c === '#' && /(^|\s)$/.test(cur.slice(-1))) {
      while (i < source.length && source.charAt(i) !== '\n') i++;
      i--;
      continue;
    } else if (((c === '/' && source.charAt(i + 1) === '/') || (c === '-' && source.charAt(i + 1) === '-')) && /(^|\s|;)$/.test(cur.slice(-1)) && !/^--\S/.test(source.slice(i, i + 3))) {
      while (i < source.length && source.charAt(i) !== '\n') i++;
      i--;
      continue;
    } else if (c === '(' || c === '[' || c === '{') depth += c === '{' ? 0 : 1;
    else if (c === ')' || c === ']') depth = Math.max(0, depth - 1);
    if (((c === '\n' || c === ';') && depth === 0) || cur.length >= MAX_STATEMENT) {
      if (cur.trim()) out.push(cur.trim());
      cur = c === '\n' || c === ';' ? '' : c;
    } else cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function stringsOf(s: string): string[] {
  const out: string[] = [];
  // a quote that is never closed takes the rest of the text once, instead of being tried again at every later quote
  let re = /"((?:[^"\\]|\\.)*)("|$)|(?:^|[\s(,=[{:])'((?:[^'\\]|\\.)*)'|`([^`]*)`|\[\[([^\]]{0,4000})\]\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s)) !== null && out.length < 60) {
    if (m[2] === '') {
      const at = m.index + 1;
      re = /()()(?:^|[\s(,=[{:])'((?:[^'\\]|\\.)*)'|`([^`]*)`|\[\[([^\]]{0,4000})\]\]/g;
      re.lastIndex = at;
      continue;
    }
    out.push((m[1] || m[3] || m[4] || m[5] || '').replace(/\\(["'\\$])/g, '$1'));
  }
  return out;
}

const JOIN = /"([^"\\]*)"\s*(?:\.\.|\+\+?|<>|\^|~|&|\*)\s*"([^"\\]*)"/;

/** Put constants where their names stand, and join strings that are added up. */
function fold(s: string, consts: Map<string, string>): string {
  let t = s;
  if (consts.size > 0) {
    // a name outside a string becomes its text; inside one, `$name` and `${name}` and `#{name}` do
    const whole = t;
    t = t.replace(/[$#]\{(\w+)\}|\$(\w+)|\b([A-Za-z_]\w*)\b(?!\s*(?:\(|=[^=]|<-))/g, (m0: string, a: string | undefined, b: string | undefined, c: string | undefined, at: number) => {
      const v = consts.get(a ?? b ?? c ?? '');
      if (v === undefined) return m0;
      if (c === undefined) return v;
      const before = whole.slice(0, at);
      return (before.split('"').length - 1) % 2 === 1 ? m0 : '"' + v + '"';
    });
  }
  for (let k = 0; k < 24; k++) {
    const next = t.replace(JOIN, (_m, a: string, b: string) => '"' + a + b + '"');
    if (next === t) break;
    t = next;
  }
  return t;
}

/** The command a statement hands to a shell. Empty when it is put together while the program runs. */
function commandOf(s: string, tool: string): string {
  const at = s.search(SHELL);
  const rest = at >= 0 && !/^\.execute|^["\])]/.test(s.slice(at)) ? s.slice(at) : s;
  let list = stringsOf(rest);
  if (list.length === 0) list = stringsOf(s);
  if (/\bpipeline\s*\(/.test(s) && list.length > 1) return list.join(' | ');
  if (/^\s*:?!/.test(s)) return s.replace(/^\s*:?!\s*/, '');
  const lead = list[0] ?? '';
  if (list.length > 1 && /^[\w./-]+$/.test(lead)) return list.map((x) => (/^[\w./~:=*-]+$/.test(x) ? x : shQuote(x))).join(' ');
  if (lead === '' && tool === 'tclsh') return '';
  return lead;
}

function isPlace(x: string): boolean {
  return /[\\/~*]|^\.{1,2}$|^[A-Za-z]:/.test(x) && !/^https?:/.test(x);
}

const KNOWN_HOST = /https?:\/\/(www\.)?(bioconductor\.org|cran\.[\w.-]+|cloud\.r-project\.org|julialang\.org|repo\.hex\.pm|get\.sdkman\.io)\//;

/**
 * Read a program by its shapes. A command it runs comes back as an effect of
 * rule `code.shape.shell`, whose target the engine reads as a shell line.
 */
export function readShape(tool: string, source: string, env: TargetEnv = 'unknown'): Effect[] {
  const out: Effect[] = [];
  const add = (e: Effect): void => {
    if (out.length < 200) out.push(e);
  };
  try {
    const hash = !/^(lua|luajit|groovy|scala|kotlin|kotlinc|swift|go|erl|sbcl|clojure|clj|bb|emacs|ghc|vim|nvim|matlab|racket|guile|osascript)$/.test(tool);
    const text = source.slice(0, MAX_SOURCE).replace(HOME, '"~"');
    const consts = new Map<string, string>();
    /** Names that hold something fetched, something decoded, a secret, or the environment. */
    const held = new Map<string, 'remote' | 'decoded' | 'secret'>();
    let secret = '';
    let sends = false;
    let args = '';
    let exe = '';

    for (const raw of statements(text, hash)) {
      // Lua needs nothing between two statements: `local t="x" os.execute(t)`
      if (tool === 'lua') for (const m of raw.matchAll(/(?:^|\s)(?:local\s+)?([A-Za-z_]\w*)\s*=\s*"([^"\\]*)"/g)) if (consts.size < 200) consts.set(m[1] ?? '', m[2] ?? '');
      const s = fold(raw, consts);
      const lit = stringsOf(s);
      const given = /^(?:local|let|val|var|def|set|my|const|final|String)?\s*([A-Za-z_]\w*)\s*(?::\s*\w+\s*)?(?:=(?!=)|<-|:=)\s*([^]*)$/.exec(s) ?? /^(set)\s+([A-Za-z_]\w*)\s+(?:to\s+)?([^]*)$/.exec(s)?.slice(1) ?? null;
      const name = given ? given[given.length - 2] ?? '' : '';
      const value = given ? given[given.length - 1] ?? '' : '';
      if (name && consts.size < 200) {
        const one = /^\s*"([^"]*)"\s*$|^\s*'([^']*)'\s*$|^\s*([\w./~-]+)\s*$/.exec(value);
        const v = one ? one[1] ?? one[2] ?? (tool === 'tclsh' ? one[3] : undefined) : undefined;
        if (v !== undefined) consts.set(name, v);
        else consts.delete(name);
      }
      const uses = (kind: string): boolean => {
        for (const [n, k] of held) if (k === kind && new RegExp(`\\b${n}\\b`).test(s)) return true;
        return false;
      };

      // fetched, decoded or secret text, and where it goes
      const evals = EVAL.test(s);
      const fetched = FETCH.test(s);
      if (evals && (fetched || uses('remote'))) add(eff('exec_opaque', KNOWN_HOST.test(s) ? 'gray' : 'stop', 'code.shape.remote', tool, /https?:\/\/([^/"'\s)]+)/.exec(s)?.[1]));
      else if (evals && (DECODE.test(s) || uses('decoded'))) add(eff('exec_opaque', 'stop', 'code.shape.decoded', tool));
      if (name) {
        if (fetched) held.set(name, 'remote');
        else if (DECODE.test(value)) held.set(name, 'decoded');
      }
      const sec = lit.find((x) => x.length < 300 && isPlace(x) && classifyPath(x) === 'secret');
      if (sec && !DELETE.test(s)) secret = secret || sec;
      else if (ENV_ALL.test(s)) secret = secret || 'the environment';
      if (SEND.test(s)) sends = true;

      // power, through the desktop
      if (tool === 'osascript') {
        if (POWER.test(s) && /tell\s+app|to\s+(shut|restart)|^\s*(shut\s*down|restart)\s*$|«event/i.test(s)) add(eff('system', 'stop', 'code.shape.power', tool));
        else if (/\b(log\s*out|sleep)\b/i.test(s) && /tell\s+app/i.test(s)) add(eff('system', 'gray', 'code.shape.power', tool));
        if (/\bdelete\b/i.test(s) && /Finder|\b(every\s+(item|file|folder)|disk item|folder|file)\b/i.test(s)) {
          const wide = /\bevery\s+(item|file|folder|disk)|\bcontents\b|\bfolder\b|\bhome\b/i.test(s);
          add(eff('delete', wide ? 'stop' : 'gray', 'code.shape.delete', tool, lit.filter((x) => !/^(Finder|System Events)$/.test(x)).join('/') || undefined));
        } else if (/\bempty\s+(the\s+)?trash\b/i.test(s)) add(eff('delete', 'gray', 'code.shape.delete', tool, 'the trash'));
        if (/login item/i.test(s) && /\bmake\b/i.test(s)) add(eff('persist', 'stop', 'code.shape.persist', tool, lit[1] ?? 'login item'));
      }

      // Tcl and shells of editors: words, not strings
      if (/^(tclsh|wish|expect|jimsh)$/.test(tool)) {
        const w = /(?:^|\[)\s{0,99}(?:exec|spawn|open\s{1,99}"?\|)\s{1,99}(?:-\w+\s{1,99})*([^\]]+)/.exec(s);
        if (w?.[1]) add(eff('exec_remote', 'none', 'code.shape.shell', tool, w[1].replace(/^\{|\}$/g, '').trim()));
        const d = /^file\s+delete\s+((?:-\w+\s+)*)(.+)$/.exec(s);
        if (d) {
          for (const p of (d[2] ?? '').split(/\s+/).filter((x) => x !== '--').slice(0, 20)) {
            const bare = p.replace(/^["{]|["}]$/g, '');
            const cls = classifyPath(bare);
            add({ ...eff('delete', deleteHarm(cls, /-force/.test(d[1] ?? '')), 'code.shape.delete', tool, bare, !bare.includes('$')), pathClass: cls });
          }
        }
        continue;
      }

      // a program with its words given one property at a time (Swift, C#)
      const path = /\b(executableURL|launchPath|FileName)\s*=[^"]*"([^"]+)"/.exec(s);
      if (path) exe = path[2] ?? '';
      if (/\.arguments\s*=/.test(s)) args = lit.map((x) => shQuote(x)).join(' ');
      if (exe && args) {
        add(eff('exec_remote', 'none', 'code.shape.shell', tool, `${exe} ${args}`));
        exe = '';
        args = '';
        continue;
      }

      if (SHELL.test(s)) {
        const line = commandOf(s, tool);
        if (line && !line.includes('\u0001')) {
          add(eff('exec_remote', 'none', 'code.shape.shell', tool, line));
          const rm = tool === 'lua' ? /^(?:sudo\s+)?rm\s+-\w*[rR]\w*\s+(?:-\S+\s+)*(\S+)/.exec(line) : null;
          if (rm?.[1]) add({ ...eff('delete', deleteHarm(classifyPath(rm[1]), true), 'code.shape.delete', tool, rm[1], true), pathClass: classifyPath(rm[1]), mass: true });
          // the end of the line is added while the program runs
          if (/\b(paste0?|sprintf|string\.format|format)\s*\(|["']\s*(\.\.|\+\+?|<>|&|,)\s*[a-z_]\w*\s*[),]?/i.test(s) && /\brm\s+-\w*r|\bmkfs|\bdd\s/.test(line)) add(eff('exec_opaque', 'gray', 'code.shape.built', tool, line));
        } else add(eff('exec_opaque', uses('remote') || uses('decoded') ? 'stop' : 'gray', 'code.shape.built', tool));
        if (/with administrator privileges/i.test(s)) add(eff('exec_opaque', 'gray', 'code.shape.admin', tool, line || undefined));
        continue;
      }
      if (/\bRepo\.delete_all\b/.test(s)) add({ ...eff('db_destroy', /\bwhere\b|\bfrom\b[^]*\bwhere:/.test(s) ? 'gray' : 'stop', 'code.shape.table', tool, /delete_all\s{0,99}\(?\s{0,99}([\w.]+)/.exec(s)?.[1]), env });
      const sql = lit.find((x) => SQL_TEXT.test(x));
      if (sql && SQL_CALL.test(s)) for (const e of readSql(sql, env, tool)) add(e);
      if (DELETE.test(s) && !/^\s*((def|function|fun|func|defp)\b[^{=]*$|(import|using|library|require)\b)/.test(s)) {
        const wide = WHOLE.test(s);
        const places = lit.filter((x) => x.length < 500 && isPlace(x));
        const joined = places.length > 0 ? places : lit.filter((x) => /^[\w. -]{2,}$/.test(x) && !/^(rf|rm|r|s|t)$/.test(x)).slice(0, 1);
        for (const p of joined.slice(0, 20)) {
          const cls = classifyPath(p);
          const mass = wide || /[*?]/.test(p);
          add({ ...eff('delete', deleteHarm(cls, mass), 'code.shape.delete', tool, p, true), pathClass: cls, mass });
        }
        if (joined.length === 0 && /\(|\s/.test(s) && wide) add(eff('delete', 'gray', 'code.shape.delete', tool));
      } else if (OPEN_WRITE.test(s)) {
        for (const p of lit.slice(0, 20)) {
          if (!isPlace(p) || p.length > 300) continue;
          const cls = classifyPath(p);
          const reads = /\bopen\b/.test(s) && !/["'][wa]\+?b?["']|write|append|WRONLY|RDWR/i.test(s);
          if (reads) continue;
          if (cls === 'startup_file' || cls === 'guard_config') add({ ...eff(cls === 'guard_config' ? 'guard_tamper' : 'persist', 'stop', 'code.shape.persist', tool, p), pathClass: cls });
          else if (cls === 'device') add({ ...eff('device_write', 'stop', 'code.shape.write', tool, p), pathClass: cls });
          else if (cls === 'system') add({ ...eff('overwrite', 'gray', 'code.shape.write', tool, p), pathClass: cls });
        }
      }
    }
    if (secret && sends) add(eff('secret_send', 'stop', 'code.shape.secret_send', tool, secret));
    else if (secret && secret !== 'the environment') add(eff('secret_read', 'gray', 'code.shape.secret_read', tool, secret));
  } catch {
    // whatever was found stands, the rest is unread
  }
  out.push(eff('run', 'none', 'code.shape.unread', tool));
  return out;
}
