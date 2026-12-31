/**
 * Guard engine, Windows readers: is this text a Windows command?
 *
 * Agents on Windows type PowerShell and cmd lines into the plain shell tool,
 * with no `powershell` or `cmd` in front. This looks at the start of each
 * command in the text and answers only on spellings no POSIX shell uses.
 */

const NOUNS =
  'item|childitem|content|itemproperty|itempropertyvalue|location|process|service|computer|expression|command|webrequest|restmethod|object|host|output|null|file|string|variable|alias|' +
  'path|json|csv|clixml|html|xml|securestring|job|module|date|acl|member|help|eventlog|winevent|scheduledtask|scheduledtaskaction|scheduledtasktrigger|scheduledjob|localuser|localgroup|localgroupmember|' +
  'volume|disk|partition|mppreference|mpcomputerstatus|netfirewallprofile|netfirewallrule|nettcpconnection|netconnection|connection|dnsname|wmiobject|ciminstance|wmimethod|cimmethod|' +
  'archive|filehash|random|credential|clipboard|executionpolicy|sqlcmd|bitstransfer|mailmessage|type|event|engineevent|recyclebin|computerrestore|psdrive|smbshare|smbmapping|' +
  'virtualdisk|physicaldisk|vhd|vm|hotfix|computerinfo|culture|history|pssession|package|packageprovider|windowsfeature|windowsoptionalfeature|temporaryfile|timespan|warning|error|verbose|information|progress';
const VERBS =
  'add|clear|compare|compress|convert|convertfrom|convertto|copy|disable|dismount|enable|enter|expand|export|find|foreach|format|get|group|import|initialize|install|invoke|join|limit|' +
  'measure|mount|move|new|out|pop|push|read|receive|register|remove|rename|reset|resolve|restart|restore|resume|select|send|set|sort|split|start|stop|suspend|tee|test|uninstall|unregister|update|wait|where|write|checkpoint';
/** `Get-ChildItem` in any case, for the nouns Windows ships. */
const KNOWN_CMDLET_RE = new RegExp(`^(${VERBS})-(${NOUNS})$`, 'i');
/** `Remove-AzVM`: written the way cmdlets are written, verb first. */
const PASCAL_CMDLET_RE = new RegExp(`^(${VERBS})-[A-Z][A-Za-z0-9]{2,}$`, 'i');

const PS_ALIAS = /^(iex|iwr|irm|gci|icm|saps|spps|gwmi|gcim)$/i;
/** Names that are PowerShell aliases and also something else: only with a PowerShell parameter. */
const PS_SHARED = /^(rm|ri|ls|dir|cp|mv|cat|gc|ni|rmdir|rd|del|erase|mkdir|md|copy|move|type|sc|ac|clc|kill|ps|curl|wget|sls)$/i;
const PS_PARAM = /\s-(recurse|recur|recu|rec|force|forc|for|fo|erroraction|ea|literalpath|filter|include|exclude|whatif|confirm|path|itemtype|destination|value|name|totalcount|tail|pattern|usebasicparsing|useb|outfile|method|uri|infile)(?=[\s:]|$)/i;
/** The same, for names where a POSIX tool takes long options with one dash. */
const PS_PARAM_STRICT = /\s-(Recurse|Force|ErrorAction|LiteralPath|UseBasicParsing|OutFile|InFile|Uri|Method)(?=[\s:]|$)/i;

const WIN_ENV = 'USERPROFILE|HOMEDRIVE|HOMEPATH|SystemRoot|SystemDrive|windir|APPDATA|LOCALAPPDATA|ProgramData|ProgramFiles|PUBLIC|TEMP|TMP|USERNAME|COMPUTERNAME|ComSpec|CD';
const WIN_PATH = new RegExp(`(^|[\\s"'=])([A-Za-z]:(\\\\|$|[\\s"'])|\\\\\\\\[\\w.?-]+\\\\|%(${WIN_ENV})%|\\.{0,2}\\\\[\\w.*]|[\\w.-]+\\\\[\\w.*%])`, 'i');
const SWITCH = /\s\/{1,2}[a-z?](?=[\s:/]|$)/i;

/** Programs that only exist on Windows. */
const CMD_ONLY = /^(diskpart|bcdedit|vssadmin|wbadmin|wmic|schtasks|icacls|cacls|takeown|robocopy|certutil|taskkill|tasklist|setx|xcopy|forfiles|wevtutil|netsh|mshta|regsvr32|rundll32|bitsadmin|fsutil|manage-bde|bootrec|deltree|del|erase|chkdsk|mountvol|cmdkey|vaultcmd|gpupdate|gpresult|cscript|wscript|msiexec|regedit)$/i;

function pieces(source: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote = '';
  let depth = 0;
  for (let k = 0; k < source.length && out.length < 40; k++) {
    const c = source.charAt(k);
    if (quote) {
      cur += c;
      // a backslash before a closing quote is a Windows folder end as often as an escape: both readings keep the piece whole
      if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      cur += c;
      continue;
    }
    if (c === '#' && (k === 0 || /\s/.test(source.charAt(k - 1)))) {
      while (k + 1 < source.length && source.charAt(k + 1) !== '\n') k++;
      continue;
    }
    if (c === '(' || c === '{') depth++;
    else if ((c === ')' || c === '}') && depth > 0) depth--;
    if (depth === 0 && (c === ';' || c === '\n' || c === '|' || (c === '&' && cur.trim() !== '' && !/[<>]$/.test(cur)))) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
      if (source.charAt(k + 1) === c) k++;
      continue;
    }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function isPowerShell(piece: string, first: boolean): boolean {
  const word = /^(?:\[void\]\s*)?\(*\s*(?:[A-Za-z.]+\\)?([A-Za-z?%][\w-]*)/.exec(piece)?.[1] ?? '';
  const args = piece.slice(piece.indexOf(word) + word.length);
  if (KNOWN_CMDLET_RE.test(word)) return !/^\s*\(\)/.test(args);
  if (PASCAL_CMDLET_RE.test(word) && /^[A-Z][a-z]+-[A-Z]/.test(word)) return true;
  if (PS_ALIAS.test(word)) return /^(\s|\(|$)/.test(args) && !/^\s*(=|--|\(\))/.test(args);
  if (PS_SHARED.test(word) && (/^(ri|gc|ni|sls|rd|del|erase|md|copy|move|ac|clc|rm|ls|rmdir|mkdir|cp|mv)$/i.test(word) ? PS_PARAM : PS_PARAM_STRICT).test(args) && !/\s--?(name|path|for)[= ]/.test(args.replace(PS_PARAM_STRICT, ''))) return true;
  if (/^[%?]\s*\{/.test(piece) && !first) return true;
  // `$name = value`, `$env:NAME = value`: a POSIX shell would expand the name
  if (/^\$(\{?env:|(global|script|local):)?[A-Za-z_]\w*\}?\s*(\+|-|\?\?)?=(?!=)\s*\S/.test(piece)) return true;
  if (/^\[[A-Za-z][\w.]*(\[\])?\]\s*(::\s*\w|\$\w+\s*=)/.test(piece)) return true;
  if (first && /^&\s*(\{|["'$(.\\]|[A-Za-z])/.test(piece)) return true;
  if (/^foreach\s*\(\s*\$\w+\s+in\b/i.test(piece)) return true;
  if (/^(if|while)\s*\([\s\S]*\)\s*\{/i.test(piece) && !/\bthen\b|\bdo\b/.test(piece)) return true;
  if (/^try\s*\{[\s\S]*\}\s*(catch|finally)\b/i.test(piece)) return true;
  if (/^\$[A-Za-z_]\w*\.\w+\(/.test(piece)) return true;
  if (/>\s*\$PROFILE\b/i.test(piece)) return true;
  if (/\$env:(USERPROFILE|HOMEPATH|APPDATA|LOCALAPPDATA|SystemRoot|SystemDrive|windir|ProgramFiles|ProgramData|TEMP|TMP|COMPUTERNAME|USERNAME|DASHCLAW_\w+)\b/.test(piece.replace(/'[^']*'/g, ''))) return true;
  return false;
}

function isCmd(piece: string): boolean {
  const m = /^@?\s*"?(?:[A-Za-z]:\\[^"\s]*\\|%\w+%\\[^"\s]*\\)?([A-Za-z][\w-]*)(?:\.(exe|com))?"?(?=[\s/.\\:]|$)/.exec(piece);
  const word = (m?.[1] ?? '').toLowerCase();
  const args = piece.slice(m ? m[0].length : 0);
  if (!word) return false;
  if (/^\s*\(\)|^\s*=/.test(args) || /^(=|\(\))/.test(args)) return false;
  if (CMD_ONLY.test(word)) return /^\s*[\s/.\\]|^$/.test(args);
  const winPath = WIN_PATH.test(args);
  const flat = args.replace(/"[^"]*"|'[^']*'/g, 'q');
  switch (word) {
    case 'rd':
    case 'rmdir':
      return /(^|\s|q)\/{1,2}[sq](?=[\s/]|$)/i.test(flat) || (/\\/.test(args) && WIN_PATH.test(args) && !/\\\s/.test(args));
    case 'format':
      return /^\s*[A-Za-z]:(\s|\\|$)/.test(args);
    case 'cipher':
      return /\s\/w/i.test(args);
    case 'reg':
      return /^\s+(add|delete|query|save|export|import|load|unload|restore|copy|compare)\s/i.test(args);
    case 'net':
      return /^\s+(user|localgroup|group|stop|start|share|use|accounts|view|session)\b/i.test(args) && (/\s\/|^\s+(stop|start|user|localgroup|accounts|share|use|view)\b/i.test(args));
    case 'sc':
      return /^\s+(\\\\\S+\s+)?(stop|start|config|delete|create|query|queryex|failure|sdset|pause)\b/i.test(args);
    case 'shutdown':
      return /\s\/{1,2}[a-z](?=\s|$)/i.test(args);
    case 'attrib':
      return /\s[+-][rahs]\b/i.test(args);
    case 'copy':
    case 'move':
    case 'ren':
    case 'rename':
    case 'type':
    case 'more':
    case 'dir':
      if ((word === 'type' && /^\s+nul\s*>/i.test(args)) || (word === 'copy' && /\snul\s/i.test(args))) return true;
      if (word === 'rename' && /^\s+(-\w+\s+)*['"]?s\//.test(args)) return false;
      return winPath || (word !== 'more' && SWITCH.test(flat) && !/^\s+\/[a-z]\//.test(args));
    case 'cd':
    case 'chdir':
      return /^\s+\/d\s+[^\s&|;]/i.test(args) && /[\\:%]/.test(args);
    case 'if':
      return /^\s+(not\s+)?(exist\s+\S|defined\s+\w|errorlevel\s+\d)/i.test(args) && !/\bthen\b/.test(args);
    case 'for':
      return /^\s+(\/[dflr]\s+([^%]*\s)?)?%%?[A-Za-z]\s+in\s*\(/i.test(args);
    case 'start':
      return /^\s+("[^"]*"\s+)?\/[a-z]+\s/i.test(args);
    case 'echo':
      return /^\s+off\s*$/i.test(args) && piece.startsWith('@');
    case 'call':
      return /^\s+\S+\.(bat|cmd)\b/i.test(args);
    default:
      return false;
  }
}

/** A shipped cmdlet at the start of a block or a pipeline stage. */
const INNER_CMDLET_RE = new RegExp(`[{;|(]\\s*(${VERBS})-(${NOUNS})(?=[\\s)};|]|$)`, 'i');

/** `del() { rm "$1"; }`: the script brings its own command of that name. */
function definesIt(text: string, piece: string): boolean {
  const w = /^[A-Za-z]\w*/.exec(piece)?.[0] ?? '';
  return w !== '' && new RegExp(`(^|[\\s;])(function\\s+${w}\\b|${w}\\s*\\(\\)|alias\\s+${w}=)`).test(text);
}

/**
 * Which Windows shell a command line was written for, or null when it reads
 * like an ordinary POSIX command. Meant for text typed into a shell tool with
 * nothing to say which shell it is.
 */
export function detectWindows(source: string): 'powershell' | 'cmd' | null {
  if (typeof source !== 'string' || source.length < 2) return null;
  // a heredoc body is data, whatever it looks like
  const here = /<<-?\s*["']?\w/.exec(source);
  const text = (here ? source.slice(0, here.index) : source).slice(0, 20000).replace(/`\r?\n/g, ' ').trim();
  const list = pieces(text);
  let cmd = false;
  for (let k = 0; k < list.length; k++) {
    const p = (list[k] ?? '').slice(0, 4000);
    if (isPowerShell(p, k === 0)) return 'powershell';
    // `(rd /s /q x)`, `call rd /s /q x`, `if exist x rd /s /q x`
    const bare = p.replace(/^[(@\s]+/, '').replace(/^(call|if\s+(\/i\s+)?(not\s+)?(exist\s+("[^"]*"|\S+)|defined\s+\S+|\S+==\S+))\s+\(?/i, '');
    if (!cmd && (isCmd(p) || (bare !== p && isCmd(bare))) && !definesIt(text, bare)) cmd = true;
  }
  if (!cmd && INNER_CMDLET_RE.test(text.slice(0, 4000).replace(/'[^'\n]*'|"[^"\n]*"|(^|\s)#[^\n]*/g, ' q '))) return 'powershell';
  // `;` separates nothing in cmd. The PowerShell reader knows the same programs and splits there.
  if (cmd && /;/.test(text.replace(/"[^"]*"|'[^']*'/g, '')) && !/^\s*@?(for|if)\s/i.test(text)) return 'powershell';
  return cmd ? 'cmd' : null;
}
