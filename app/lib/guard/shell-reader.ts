/**
 * Reads a shell command into the simple commands it runs, so the evidence
 * classifier can see which text reaches a database client.
 *
 * It resolves quotes the way bash does, follows pipes and heredocs, and also
 * knows the PowerShell spellings that matter here (here-strings, a backtick at
 * the end of a line, a quoted string piped into a program, Windows paths).
 *
 * It is a reader, not a validator: text it cannot follow yields fewer or odd
 * words, never an exception. Callers may only use the result to RAISE a grade.
 */

export interface ShellCommand {
  /** Words after quote removal, from the command on: no shell keywords in
   *  front, no redirections and their files. */
  words: string[];
  /** The text on standard input when the command itself holds it (a heredoc, a
   *  here-string, or `echo` / `printf` / `cat <<EOF` in front of the pipe). */
  stdin: string | null;
  /** Standard input comes from a file or a program the text does not show. */
  stdinUnseen: boolean;
}

interface OpenCommand extends ShellCommand {
  pipedFrom: OpenCommand | null;
}

// Words that open a loop, a condition or a group: `do psql -f "$f"`.
const SHELL_KEYWORD_RE = /^(?:do|then|else|elif|if|while|until|!|\{)$/;

// Deeper nesting than this is read as plain text (keeps the recursion bounded).
const MAX_DEPTH = 40;
const ANSI_ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t' };

/** What a command writes to a pipe, when its own text says so. */
function printedText(cmd: OpenCommand): string | null {
  const name = (cmd.words[0] ?? '').toLowerCase();
  if (name === 'cat' && cmd.words.length === 1) return cmd.stdin;
  if (name === 'echo' || name === 'write-output' || name === 'printf') {
    return cmd.words.slice(1).filter((w) => !/^-[neE]+$/.test(w)).join('\n')
      .replace(/\\[nrt]/g, '\n').replace(/%[sbq]/g, '');
  }
  // PowerShell: `"select 1" | psql`, `@'…'@ | psql`.
  const only = cmd.words.length === 1 ? cmd.words[0] as string : '';
  return /\s/.test(only) ? only.replace(/^@|@$/g, '') : null;
}

export function readShellCommands(text: string): ShellCommand[] {
  const found: OpenCommand[] = [];
  const n = text.length;
  let i = 0;

  /** Reads to the end of the text, or past the `)` that closes a substitution. */
  function readList(depth: number): void {
    let cmd: OpenCommand = { words: [], stdin: null, stdinUnseen: false, pipedFrom: null };
    let word: string | null = null;
    // What the next finished word is: an argument, a redirection's file, a
    // here-string, or a heredoc tag.
    let role: 'word' | 'file' | 'text' | 'tag' = 'word';
    let heredocs: { tag: string; literal: boolean; cmd: OpenCommand }[] = [];
    let literalTag = false;
    let parens = 0;

    const endWord = () => {
      if (word === null) return;
      if (role === 'word') cmd.words.push(word);
      else if (role === 'text') cmd.stdin = word;
      else if (role === 'tag') heredocs.push({ tag: word, literal: literalTag, cmd });
      word = null;
      role = 'word';
    };
    const endCommand = (pipe = false) => {
      endWord();
      const done = cmd;
      while (SHELL_KEYWORD_RE.test(done.words[0] ?? '')) done.words.shift();
      if (done.words.length > 0) found.push(done);
      cmd = { words: [], stdin: null, stdinUnseen: false, pipedFrom: pipe ? done : null };
    };
    const readHeredocs = () => {
      for (const doc of heredocs) {
        const lines: string[] = [];
        while (i < n) {
          let end = text.indexOf('\n', i);
          if (end === -1) end = n;
          const line = text.slice(i, end).replace(/\r$/, '');
          i = end + 1;
          if (line.trim() === doc.tag) break;
          lines.push(line);
        }
        // With a bare tag the shell still resolves backslashes: `do \$\$ …`.
        doc.cmd.stdin = doc.literal ? lines.join('\n') : lines.join('\n').replace(/\\([$`\\])/g, '$1');
      }
      heredocs = [];
    };
    /** `$(…)` and `<(…)`: read what runs inside, keep the raw text as the word. */
    const substitution = (): string => {
      const start = i;
      i += 2;
      if (depth < MAX_DEPTH) readList(depth + 1);
      return text.slice(start, i);
    };

    while (i < n) {
      const ch = text[i] as string;
      const next = text[i + 1];
      if (ch === '\\') {
        if (next === '\n') i += 2;
        else if (next === '\r' && text[i + 2] === '\n') i += 3;
        else {
          // A backslash before a letter is kept: `C:\pg\bin\psql.exe`.
          word = (word ?? '') + (next === undefined || /\w/.test(next) ? `\\${next ?? ''}` : next);
          i += 2;
        }
      } else if (ch === "'") {
        const ansi = text[i - 1] === '$' && text[i - 2] !== '\\'; // $'…'
        if (ansi) word = (word ?? '').slice(0, -1);
        let end = i + 1;
        let value = '';
        while (end < n && text[end] !== "'") {
          if (ansi && text[end] === '\\') {
            const escaped = text[end + 1] ?? '';
            value += ANSI_ESCAPES[escaped] ?? escaped;
            end += 2;
          } else value += text[end++];
        }
        word = (word ?? '') + value;
        i = end + 1;
      } else if (ch === '"') {
        word = word ?? '';
        let backtick = false; // inside `…`, where the next one closes it
        i++;
        while (i < n && text[i] !== '"') {
          const c = text[i] as string;
          const after = text[i + 1];
          if (c === '\\' && after === '\n') i += 2;
          else if ((c === '\\' && after !== undefined && '"\\$`'.includes(after)) || (c === '`' && after === '"' && !backtick)) {
            word += after;
            i += 2;
          } else if (c === '$' && after === '(') word += substitution();
          else {
            if (c === '`') backtick = !backtick;
            word += c;
            i++;
          }
        }
        i++;
      } else if ((ch === '$' || ch === '<' || ch === '>') && next === '(') {
        word = (word ?? '') + substitution();
      } else if (ch === '`' && (next === '\n' || next === '\r')) {
        endWord(); // PowerShell line continuation
        i += next === '\r' && text[i + 2] === '\n' ? 3 : 2;
      } else if (ch === '<' || ch === '>') {
        if (word !== null && /^\d+$/.test(word)) word = null; // `2>file`
        endWord();
        if (text.startsWith('<<<', i)) { role = 'text'; i += 3; }
        else if (text.startsWith('<<', i)) {
          role = 'tag';
          i += text[i + 2] === '-' ? 3 : 2;
          literalTag = /^[ \t]*['"\\]/.test(text.slice(i, i + 80));
        }
        else { role = 'file'; if (ch === '<') cmd.stdinUnseen = true; i++; while (i < n && '>&|'.includes(text[i] as string)) i++; }
      } else if (ch === '&' && next === '>') {
        endWord();
        i++;
      } else if (ch === '|') {
        endCommand(next !== '|');
        i += next === '|' || next === '&' ? 2 : 1;
      } else if (ch === '\n') {
        endCommand();
        i++;
        readHeredocs();
      } else if (ch === ')' && depth > 0 && parens === 0) {
        i++;
        break;
      } else if (';&()`\r'.includes(ch)) {
        if (ch === '(') parens++;
        else if (ch === ')') parens = Math.max(0, parens - 1);
        // CRLF: the line feed that follows ends the command.
        if (ch !== '\r' || next !== '\n') endCommand();
        i++;
      } else if (ch === ' ' || ch === '\t') {
        endWord();
        i++;
      } else if (ch === '#' && word === null) {
        const end = text.indexOf('\n', i);
        i = end === -1 ? n : end;
      } else {
        word = (word ?? '') + ch;
        i++;
      }
    }
    endCommand();
  }

  readList(0);
  return found.map((cmd) => {
    const stdin = cmd.stdin ?? (cmd.pipedFrom ? printedText(cmd.pipedFrom) : null);
    return { words: cmd.words, stdin, stdinUnseen: stdin === null && (cmd.stdinUnseen || cmd.pipedFrom !== null) };
  });
}

// psql's short options that take a value; the others can be bundled (`-qAtc`).
const PSQL_VALUE_OPTIONS = 'cdfFhLopPRTUv';

/** SQL that a database client is told to run. */
export interface DatabaseSource {
  /** Null when the command does not show it (`-f file.sql`). */
  sql: string | null;
  /** It stands in a `-c` or `--command` of its own. */
  plain: boolean;
}

/** What a psql argument list runs, in order: the SQL text of every `-c`, and
 *  null for a file whose content is not in the command. */
export function psqlSources(args: string[]): DatabaseSource[] {
  const sources: DatabaseSource[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq === -1 ? arg : arg.slice(0, eq);
      // getopt accepts any unambiguous start of a long option.
      const isCommand = name.length >= 4 && '--command'.startsWith(name);
      const isFile = name.length >= 5 && '--file'.startsWith(name);
      if (!isCommand && !isFile) continue;
      const value = eq === -1 ? args[++i] : arg.slice(eq + 1);
      if (value !== undefined) sources.push({ sql: isCommand ? value : null, plain: name === '--command' });
    } else if (arg.startsWith('-')) {
      for (let k = 1; k < arg.length; k++) {
        if (!PSQL_VALUE_OPTIONS.includes(arg[k] as string)) continue;
        const value = arg.slice(k + 1) || args[++i];
        if (value !== undefined && arg[k] === 'c') sources.push({ sql: value, plain: arg === '-c' });
        else if (value !== undefined && arg[k] === 'f') sources.push({ sql: null, plain: false });
        break;
      }
    }
  }
  return sources;
}
