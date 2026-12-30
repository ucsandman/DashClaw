/**
 * Which files a tool call writes, moves or deletes.
 *
 * The server matches a protected path rule against the `target` and
 * `write_paths` it is sent. It does not read paths out of a shell command or a
 * patch, so the client has to. For Claude Code that is
 * hooks/dashclaw_agent_intel/shell_write_paths.py, and ShellReader below reads
 * the same forms in the same way. Change both together:
 * __tests__/fixtures/shell-write-targets.json runs against the two of them.
 *
 * This is a reader, not a shell. It covers the ways an agent normally writes a
 * file from the command line, also through a script the agent wrote itself and
 * through a short program (`python -c "open(...)"`, `awk`, `sed w`). Of such a
 * program it reads the names that are spelled out. It cannot see a name that is
 * worked out while a program runs, nor a write inside a program that was there
 * before (a build script, `tar x`), so a path rule is one layer and not a
 * sandbox. A write it sees but cannot name (`ls | xargs rm`, an unknown
 * variable) is reported in `unresolved`.
 *
 * The command is hostile input: every loop has a limit, and reaching one sets
 * `refused`, which the plugin treats as a block.
 */
import { existsSync, lstatSync, opendirSync, readlinkSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, normalize, parse, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AWK_PROGRAMS, awkWrites, character, codeLanguage, codeWrites, inlineFlag, interpreterLanguage, sedWrites, takesValue } from './code-write-paths.js';
import { readArguments, shellQuote } from './tool-arguments.js';
const MAX_NAMES = 2000;
const MAX_COMMAND = 200_000;
const MAX_MS = 4000;
const MAX_DEPTH = 6;
const MAX_VALUE = 4096;
const MAX_LISTED = 500;
const MAX_DIRS = 4;
const MAX_HEREDOCS = 50; // that one line opens
const MAX_MADE = 20_000_000; // characters of text that variables, loops and pipes make
const TEXT_SIZE = 20; // what a text takes besides its characters
const MAX_PATH = 4096; // no system call takes a longer name
const TOO_SLOW = 'it takes too long to read';
const TOO_MANY_HEREDOCS = 'it opens too many here documents';
const TOO_LONG = `it is longer than ${MAX_COMMAND} characters`;
// Folders a build recreates. Listing what is in them would drown the rest.
const SKIP_FOLDERS = new Set(['node_modules', '.git', '.next', 'dist', 'build', 'out', 'target', '__pycache__', '.venv', 'venv', 'coverage', '.turbo', '.cache']);
/** The command is larger than this reader is willing to follow. */
class TooMuch extends Error {
}
/** It opens a program that takes what somebody types. */
class Waits extends TooMuch {
}
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'mksh', 'rbash', 'fish', 'csh', 'tcsh']);
const POWERSHELLS = new Set(['powershell', 'pwsh']);
const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{', '}', 'fi', 'done', 'esac', 'coproc']);
// Words that begin and end a group which a pipe can feed.
const OPENS = new Set(['{', 'while', 'until', 'for', 'if']);
const CLOSES = new Set(['}', 'done', 'fi', 'esac']);
const FOLDER_COMMANDS = new Set(['cd', 'pushd', 'chdir', 'set-location', 'sl', 'push-location']);
/** `uv run python x.py`: programs that run another one, and their flags for `run` that take a value. */
const PROJECT_RUNNERS = new Set(['uv', 'poetry', 'pipenv', 'pdm', 'rye', 'hatch']);
const RUNNER_FLAGS = new Set(['--with', '--python', '-p', '--directory', '--project', '--extra', '--group', '-e']);
const PACKERS = new Set(['gzip', 'gunzip', 'bzip2', 'bunzip2', 'xz', 'unxz']);
const TARS = new Set(['tar', 'bsdtar', 'gtar']);
/** Programs that run another program, with their flags that take a value. */
const WRAPPERS = {
    sudo: ['-u', '-g', '-h', '-p', '-C', '-T', '-U', '--user', '--group'],
    doas: ['-u', '-C'],
    env: ['-u', '--unset', '-C', '--chdir'],
    nohup: [],
    time: ['-f', '-o'],
    nice: ['-n'],
    ionice: ['-c', '-n', '-p'],
    timeout: ['-s', '-k', '--signal', '--kill-after'],
    command: [],
    builtin: [],
    exec: ['-a'],
    stdbuf: ['-i', '-o', '-e'],
    xargs: ['-n', '-I', '-P', '-L', '-d', '-a', '-s', '-E'],
    setsid: [],
    busybox: [],
    toybox: [],
    strace: ['-o', '-e', '-p', '-s', '-E', '-u', '-a', '-O', '-S'],
    ltrace: ['-o', '-e', '-p', '-s', '-u', '-a', '-l', '-n'],
    rtk: [],
    npx: ['-p', '--package'],
    bunx: [],
    shx: [],
    watch: ['-n', '--interval'],
    gosu: [],
    'su-exec': [],
    unbuffer: [],
    runuser: ['-u', '-g', '-G'],
    flock: ['-w', '--timeout', '-E', '--conflict-exit-code'],
    chronic: [],
    caffeinate: ['-t', '-w'],
    winpty: [],
};
/** Wrappers whose first operand is not the command. */
const SKIPS_OPERAND = new Set(['timeout', 'flock', 'gosu', 'su-exec']);
/** `npm exec`, `yarn dlx`: these run a program the way npx does. */
const RUNNERS = {
    npm: ['exec', 'x'], pnpm: ['exec', 'dlx'], yarn: ['exec', 'dlx'], bun: ['x'], conda: ['run'], mamba: ['run'],
};
/** Programs that write or remove every operand. */
const ALL_OPERANDS = {
    tee: [],
    touch: ['-d', '-r', '-t', '--date', '--reference'],
    rm: [],
    rmdir: [],
    unlink: [],
    shred: ['-n', '-s', '--iterations', '--size'],
    truncate: ['-s', '-r', '--size', '--reference'],
    del: [],
    erase: [],
    rimraf: [],
    trash: [],
    'trash-put': [],
    sponge: [],
    ed: ['-p'],
    ex: ['-c', '-S'],
    vi: ['-c', '-S'],
    vim: ['-c', '-S', '-u', '-s'],
    nvim: ['-c', '-S', '-u', '-l', '-s'],
    nano: [],
    gzip: ['-S', '--suffix'],
    gunzip: ['-S', '--suffix'],
    bzip2: [],
    bunzip2: [],
    xz: [],
    unxz: [],
};
/** Programs that write their last operand, or the folder given with `-t`. */
const TO_DESTINATION = {
    cp: ['-S', '--suffix'],
    mv: ['-S', '--suffix'],
    ln: ['-S', '--suffix'],
    install: ['-m', '-o', '-g', '-S', '--mode', '--owner', '--group'],
    rsync: ['-e', '--rsh', '--exclude', '--include', '--filter', '-f'],
    scp: ['-P', '-i', '-o', '-F', '-c', '-l', '-J'],
    copy: [],
    move: [],
    ren: [],
    rename: [],
};
const TAKES_FOLDER_FLAG = new Set(['cp', 'mv', 'ln', 'install']);
const REMOVES_SOURCE = new Set(['mv', 'move', 'ren', 'rename']);
/** PowerShell: parameters that name a written path, and how many leading positional arguments are paths. */
const CMDLETS = {
    'set-content': [['path', 'literalpath'], 1],
    'add-content': [['path', 'literalpath'], 1],
    'clear-content': [['path', 'literalpath'], 1],
    'out-file': [['filepath', 'literalpath'], 1],
    'tee-object': [['filepath', 'literalpath'], 1],
    'export-csv': [['path', 'literalpath'], 1],
    'new-item': [['path', 'name'], 1],
    'remove-item': [['path', 'literalpath'], 1],
    'copy-item': [['destination'], 2],
    'move-item': [['path', 'literalpath', 'destination'], 2],
    'rename-item': [['path', 'literalpath', 'newname'], 2],
};
const CMDLET_ALIASES = {
    sc: 'set-content', ac: 'add-content', clc: 'clear-content', ni: 'new-item', ri: 'remove-item',
    cpi: 'copy-item', mi: 'move-item', rni: 'rename-item',
};
/** These names are other programs outside PowerShell. */
const POWERSHELL_ALIASES = {
    rm: 'remove-item', del: 'remove-item', erase: 'remove-item', cp: 'copy-item', copy: 'copy-item',
    mv: 'move-item', move: 'move-item',
};
/** Programs that change the files they are given, for xargs and find -exec. */
const WRITERS = new Set([...Object.keys(ALL_OPERANDS), ...Object.keys(TO_DESTINATION), 'sed', 'perl', 'dd']);
const IN_PLACE = {
    sed: /^(?:-[nErsuz]*i[\s\S]*|--in-place[\s\S]*)$/,
    perl: /^-[pnlaw0-9]*i[\s\S]*$/,
};
const TMUX_RUNS = new Set(['send-keys', 'send', 'new-session', 'new', 'new-window', 'neww', 'split-window', 'splitw', 'respawn-pane', 'run-shell', 'run']);
const TMUX_KEY = /^(?:Enter|Escape|Space|Tab|BSpace|(?:[CMS]-)+\w+)$/;
/** Programs that look at a script, or keep it, without running it. */
const ONLY_LOOKS = new Set(['cat', 'bat', 'less', 'more', 'head', 'tail', 'ls', 'stat', 'file', 'wc', 'nl', 'od', 'xxd', 'hexdump', 'strings', 'grep', 'egrep', 'fgrep',
    'rg', 'ag', 'ack', 'diff', 'cmp', 'comm', 'cut', 'tr', 'uniq', 'jq', 'md5sum', 'sha1sum', 'sha256sum', 'shasum', 'cksum', 'echo', 'printf',
    'test', '[', '[[', 'chmod', 'chown', 'chgrp', 'chattr', 'realpath', 'readlink', 'basename', 'dirname', 'which', 'type', 'whereis', 'ps', 'kill',
    'mkdir', 'tsc', 'mypy', 'pyright', 'pylint', 'flake8', 'shellcheck', 'gh', 'code', 'cursor', 'open', 'export', 'set', 'unset', 'alias',
    'get-content', 'gc', 'select-string', 'get-item', 'get-childitem', 'test-path', 'write-output', 'write-host', 'ssh', 'exit', 'return']);
const FORMATTERS = new Set(['prettier', 'eslint', 'stylelint', 'biome', 'ruff', 'black', 'isort', 'gofmt', 'goimports', 'shfmt', 'yq', 'clang-format', 'autopep8',
    'standard', 'oxlint']);
/** Programs whose -o is no file they write. */
const OTHER_O = new Set(['ssh', 'sftp', 'mosh', 'mount', 'kubectl', 'oc', 'helm', 'journalctl', 'systemctl', 'docker', 'podman', 'lsof', 'pytest', 'useradd', 'npm',
    'az', 'gcloud', 'column', 'pgrep', 'aws', 'zpool', 'zfs', 'sshfs', 'ulimit', 'shopt']);
const OUTPUT_FLAG = /^(?:-o|--(?:output|out|outfile|out-file|output-file|keyout|dest))$/;
const GLUED_OUTPUT = /^--(?:output|out|outfile|out-file|output-file|keyout|dest)=([\s\S]+)$/;
const IS_SCRIPT = /\.(?:sh|bash|zsh|fish|ps1|py|js|mjs|cjs|ts|mts|cts|tsx|jsx|rb|pl|php|lua)$/i;
const CMDLET_SWITCHES = new Set(['force', 'recurse', 'append', 'nonewline', 'passthru', 'confirm', 'whatif', 'verbose', 'noclobber', 'notypeinformation']);
const ASSIGNMENT = /^([A-Za-z_]\w*)=([\s\S]*)$/;
/** `NAME=` before a list: `NAME=( a b )`. */
const LIST = /^([A-Za-z_]\w*)(\+?)=$/;
const ALL_OF_LIST = /^\$\{([A-Za-z_]\w*)\[[@*]\]\}$/;
const DECLARES = new Set(['declare', 'local', 'export', 'readonly', 'typeset']);
const PS_ASSIGNMENT = /^\$([A-Za-z_]\w*)(?:=([\s\S]*))?$/;
const ANSI_C_ESCAPE = /\\(?:(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8}))|([0-7]{1,3})|c([\s\S])|([\s\S]))/g;
const ANSI_C_LETTERS = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', v: '\v' };
const HEREDOC = /<<-?[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([^\s;&|<>()'"]+))/y;
const BRACES = /\{([^{}]*)\}/g;
const VARIABLE = /\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g;
/** `-ofile` of curl and `-Ofile` of wget, also behind other letters. */
const GLUED_NAME = { curl: /^-[A-Za-z]*?o([\s\S]*)$/, wget: /^-[A-Za-z]*?O([\s\S]*)$/ };
const SLASH = /[\\/]/;
/** A line that ends, and does not go on behind a backslash. */
const LINE_BREAK = /(?<!\\)\n/;
const WHICH = /^(?:\$\(|`)\s*(?:which|command\s+-v|type\s+-p)\s+([\w./\\-]+)\s*(?:\)|`)$/;
const SCRIPT_ENDING = /\.(?:sh|bash|zsh|ps1|py|js|mjs|cjs|ts|rb|pl)$/;
/** A text that another command prints, as in `bash -c "$(cat a.sh)"`, and the file when that is all it prints. */
const PRINTED = /^\s*(?:\$\(|`)\s*(?:(?:cat|<)\s*([^\s;|&<>$`()'"]+)\s*(?:\)|`)\s*$)?/;
/** The flags of powershell that take a value, however short they are written. */
const POWERSHELL_VALUES = /^-(?:ex[a-z]*|ep|if|w[a-z]*|inp[a-z]*|o[a-z]*|config[a-z]*|ps[a-z]*|settings[a-z]*|custom[a-z]*)$/;
/** The input of a command when the line does not show it. */
const UNKNOWN = '\0';
/** The input is a here document, whose text comes after the line. */
const LATER = '\0\0';
// Writing to these stores nothing, so they are not files a rule could protect.
const NOT_A_FILE = /^(?:\/dev\/(?:null|stdout|stderr|stdin|tty|fd\/.*)|nul|\$null|-|\d+-?)$/i;
const own = (table, key) => Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
/**
 * `-rf` has the letter r. A pattern for "any letters, r, any letters" would
 * take time that grows with the square of the length, and nothing can stop a
 * pattern that runs.
 */
const hasFlag = (arg, letters) => /^-[a-zA-Z0-9]+$/.test(arg) && [...letters].some((letter) => arg.includes(letter));
/** `text` without these letters at its end. Not `[\\/]+$`, for the same reason. */
function withoutEnd(text, letters = '\\/') {
    let end = text.length;
    while (end > 0 && letters.includes(text[end - 1]))
        end--;
    return text.slice(0, end);
}
const lastPart = (path) => path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
/** `\x2eenv` as the shell reads it between `$'` and `'`. It stops at a NUL. */
const ansiText = (text) => text.replace(ANSI_C_ESCAPE, (_all, x, u, U, octal, control, one) => {
    if (one !== undefined)
        return own(ANSI_C_LETTERS, one) ?? one;
    if (control !== undefined)
        return String.fromCharCode(control.charCodeAt(0) & 0x1f);
    return octal === undefined ? character(parseInt(x ?? u ?? U, 16)) : String.fromCharCode(parseInt(octal, 8) & 0xff);
}).split('\0', 1)[0];
/** Index of the quote that closes the `$'` just before `at`, or the text end. */
function ansiEnd(text, at) {
    let end = at;
    while (end < text.length && text[end] !== "'")
        end += text[end] === '\\' ? 2 : 1;
    return Math.min(end, text.length);
}
/**
 * Index of the parenthesis that closes the one at `open`, or the text end.
 * Knows quotes and here documents: `$(cat <<'EOF' ... don't ... EOF)` is how
 * agents write a commit message, and the apostrophe is only text.
 */
function closingParen(text, open, arithmetic = false) {
    let depth = 0;
    let tries = 0;
    let quote = '';
    let markers = [];
    for (let i = open; i < text.length; i++) {
        const ch = text[i];
        if (ch === '\\' && quote !== "'")
            i++;
        else if (quote) {
            if (ch === quote)
                quote = '';
        }
        else if (ch === '$' && text[i + 1] === "'")
            i = ansiEnd(text, i + 2);
        else if (ch === '"' || ch === "'")
            quote = ch;
        else if (ch === '(' && i > open && !arithmetic && tries < 200 && text[i + 1] === '(') {
            tries++; // the << in $((1<<3)) opens no here document
            const sum = arithmeticEnd(text, i);
            if (sum >= 0)
                i = sum;
            else
                depth++;
        }
        else if (ch === '<' && text[i + 1] === '<') {
            if (text[i + 2] === '<') {
                i += 2;
                continue;
            }
            if (arithmetic)
                continue;
            HEREDOC.lastIndex = i;
            const found = HEREDOC.exec(text);
            if (found) {
                markers.push(found[1] ?? found[2] ?? found[3] ?? '');
                if (markers.length > MAX_HEREDOCS)
                    throw new TooMuch(TOO_MANY_HEREDOCS);
                i = HEREDOC.lastIndex - 1;
            }
        }
        else if (ch === '\n' && markers.length) {
            let at = i;
            for (const marker of markers) {
                let closed = -1; // where the marker ends in `EOF)`, which bash takes as the end too
                const { end } = hereDocument(text, at, (line) => {
                    const from = line.length - line.replace(/^[ \t]+/, '').length;
                    if (line.startsWith(marker, from) && /^[ \t]*\)/.test(line.slice(from + marker.length)))
                        closed = from + marker.length;
                    return closed >= 0 || line.trim() === marker;
                });
                at = closed < 0 ? end : text.lastIndexOf('\n', end - 1) + 1 + closed;
            }
            markers = [];
            i = at < text.length ? at - 1 : at;
        }
        else if (ch === '(')
            depth++;
        else if (ch === ')' && --depth === 0)
            return i;
    }
    return text.length;
}
/** The body of a here document whose first line starts after `at`, and the index of the newline after it. */
function hereDocument(text, at, isEnd) {
    const body = [];
    let end = at;
    while (end < text.length) {
        const eol = text.indexOf('\n', end + 1);
        const line = text.slice(end + 1, eol < 0 ? text.length : eol);
        end = eol < 0 ? text.length : eol;
        if (isEnd(line))
            break;
        body.push(line);
    }
    return { body: body.join('\n'), end };
}
/** Index of the last parenthesis of the `((...))` at `open`, or -1 when it is no arithmetic. */
function arithmeticEnd(text, open) {
    if (text[open + 1] !== '(')
        return -1;
    const near = text.slice(open, open + 400).split('\n', 1)[0];
    if (!near.includes('))'))
        return -1;
    const end = closingParen(near, 0, true);
    return near[end] === ')' && near[end - 1] === ')' ? open + end : -1;
}
/** Index of what stands after the spaces at `at`, and with `lines` also after line breaks and comments. */
function tokenAt(text, at, lines) {
    let i = at;
    for (; i < text.length; i++) {
        if (text[i] === '\\' && text[i + 1] === '\n')
            i++; // a continued line
        else if (lines && text[i] === '#') {
            const eol = text.indexOf('\n', i);
            i = eol < 0 ? text.length : eol;
        }
        else if (!/\s/.test(text[i]) || (text[i] === '\n' && !lines))
            break;
    }
    return Math.min(i, text.length);
}
/**
 * Whether the `(` at `at` goes on a pattern, as in `x@(a|b)`. `alone`: only one
 * letter stands before it and a command begins there, so `!(rm x)` runs rm.
 */
const isSpread = (text, at, alone) => !(alone && text[at - 1] === '!') && at > 0 && '@!?*+'.includes(text[at - 1]) && text[at - 2] !== '\\' && text[at + 1] !== ')';
/** Index after the word at `at`, or `at` itself when none stands there. `first`: a command may begin with it. */
function wordEnd(text, at, first) {
    let i = at;
    while (i < text.length) {
        const ch = text[i];
        if (ch === '\\')
            i += 2;
        else if (ch === "'" || ch === '`')
            i = (text.indexOf(ch, i + 1) + 1) || text.length;
        else if (ch === '$' && text[i + 1] === "'")
            i = ansiEnd(text, i + 2) + 1;
        else if ('$<>'.includes(ch) && text[i + 1] === '(')
            i = closingParen(text, i + 1) + 1;
        else if (ch === '"') {
            for (i++; i < text.length && text[i] !== '"';) {
                if (text[i] === '$' && text[i + 1] === '(')
                    i = closingParen(text, i + 1) + 1;
                else
                    i += text[i] === '\\' ? 2 : 1;
            }
            i++;
        }
        else if (ch === '(' && i > at && isSpread(text, i, first && i - at === 1))
            i = closingParen(text, i) + 1;
        else if (/[\s|&;()<>]/.test(ch))
            break;
        else
            i++;
    }
    return Math.min(i, text.length);
}
/**
 * Index after the pattern of a `case` at `from`: `bash | zsh)` runs nothing.
 * `from` itself when no pattern stands there. `lines`: it may begin on a later line.
 */
function afterPattern(text, from, lines, begins) {
    let at = tokenAt(text, from, lines);
    let first = begins || LINE_BREAK.test(text.slice(from, at));
    if (text[at] === '(') {
        at = tokenAt(text, at + 1, false);
        first = true;
    }
    else if (text.slice(at, wordEnd(text, at, first)) === 'esac')
        return from;
    for (;;) {
        const end = wordEnd(text, at, first);
        if (end === at)
            return from;
        first = true;
        at = tokenAt(text, end, false);
        if (text[at] === ')')
            return at + 1;
        if (text[at] !== '|' || text[at + 1] === '|' || text[at + 1] === '&')
            return from;
        at = tokenAt(text, at + 1, false);
    }
}
/** Whether nothing but words stands between `from` and the next `)`, as in `NAME=( ... )`. */
function isList(text, from) {
    for (let at = tokenAt(text, from, true); text[at] !== ')';) {
        const end = wordEnd(text, at, false);
        if (end === at)
            return false;
        at = tokenAt(text, end, true);
    }
    return true;
}
function isFolder(path) {
    try {
        return statSync(path).isDirectory();
    }
    catch {
        return false;
    }
}
/** The entries of a folder, one at a time: a list of a huge one takes too much memory. */
function* entriesOf(folder) {
    let open;
    try {
        open = opendirSync(folder);
    }
    catch {
        return; // not a folder, or not ours to read
    }
    try {
        for (let entry = open.readSync(); entry; entry = open.readSync())
            yield entry;
    }
    catch {
        // it went away while it was read
    }
    finally {
        open.closeSync();
    }
}
/** Whether a letter is in the `a-z_` of a shell pattern `[a-z_]`. */
function inClass(set, ch) {
    for (let i = 0; i < set.length; i++) {
        if (set[i + 1] === '-' && i + 2 < set.length) {
            if (set[i] <= ch && ch <= set[i + 2])
                return true;
            i += 2;
        }
        else if (set[i] === ch)
            return true;
    }
    return false;
}
/**
 * A shell pattern for one file name, as a test. Not as a regular expression:
 * `*a*a*a*a*a*a*b` would keep that busy for years on a name of many a.
 */
function patternOf(glob) {
    const parts = []; // one letter, or `**`, `??` and `[!abc` or `[=abc` for the signs * ? [ ]
    const last = glob.lastIndexOf(']');
    for (let i = 0; i < glob.length; i++) {
        const ch = glob[i];
        const not = glob[i + 1] === '!' || glob[i + 1] === '^';
        const from = i + (not ? 2 : 1);
        const close = ch === '[' && from + 1 <= last ? glob.indexOf(']', from + 1) : -1;
        if (close > 0) {
            parts.push(`[${not ? '!' : '='}${glob.slice(from, close)}`);
            i = close;
        }
        else if (ch !== '*')
            parts.push(ch === '?' ? '??' : ch);
        else if (parts[parts.length - 1] !== '**')
            parts.push('**');
    }
    const fits = (part, ch) => (part.length === 1 ? part === ch : part === '??' || inClass(part.slice(2), ch) === (part[1] === '='));
    return (name) => {
        let at = 0;
        let part = 0;
        let star = -1;
        let from = 0; // the letter that follows what the last * stands for
        while (at < name.length) {
            if (parts[part] === '**') {
                star = part++;
                from = at;
            }
            else if (part < parts.length && fits(parts[part], name[at])) {
                at++;
                part++;
            }
            else if (star < 0)
                return false;
            else {
                part = star + 1;
                at = ++from;
            }
        }
        if (parts[part] === '**')
            part++;
        return part === parts.length;
    };
}
/** Files on disk that an absolute shell pattern matches, one more than the limit at most. `tick` may throw to end the search. */
function globMatches(pattern, tick) {
    const root = parse(pattern).root;
    let found = [root];
    for (const part of pattern.slice(root.length).split(sep === '\\' ? /[\\/]+/ : /\/+/)) {
        if (!part)
            continue;
        const next = [];
        const test = /[*?[]/.test(part) ? patternOf(part) : null;
        for (const dir of found) {
            tick();
            if (!test) {
                const path = join(dir, part);
                if (existsSync(path))
                    next.push(path);
                continue;
            }
            for (const { name } of entriesOf(dir)) {
                tick();
                if (next.length > MAX_LISTED)
                    break;
                if (test(name) && (part.startsWith('.') || !name.startsWith('.')))
                    next.push(join(dir, name));
            }
        }
        found = next;
    }
    return found;
}
const plain = (text) => ({ text, quoted: false });
/** Index of the first word behind the keywords. A quoted keyword is the name of a program. */
function commandAt(words) {
    const at = words.findIndex(({ text, quoted }) => quoted || text === 'esac' || !KEYWORDS.has(text));
    return at < 0 ? words.length : at;
}
/** Whether `in` after these words begins the patterns of a `case`. */
function opensCase(words) {
    const word = words[words.length - 2];
    return word?.text === 'case' && !word.quoted && commandAt(words) === words.length - 2;
}
/** Operands of a command, and its flags with their values. */
function operandsOf(args, valueFlags = []) {
    const operands = [];
    const flags = new Map();
    for (let i = 0; i < args.length; i++) {
        const { text } = args[i];
        if (text === '--') {
            for (const rest of args.slice(i + 1))
                operands.push(rest);
            break;
        }
        if (!text.startsWith('-') || text.length < 2)
            operands.push(args[i]);
        else if (text.startsWith('--') && text.includes('=')) {
            const at = text.indexOf('=');
            flags.set(text.slice(0, at), plain(text.slice(at + 1)));
        }
        else if (valueFlags.includes(text) && args[i + 1])
            flags.set(text, args[++i]);
        else
            flags.set(text, null);
    }
    return { operands, flags };
}
class ShellReader {
    scriptText;
    found = [];
    unresolved = [];
    seen = new Set();
    /** Folders the next command may run in. Empty or relative when that is not known. */
    dirs;
    previous = [];
    pushed = null;
    home = homedir();
    vars = new Map();
    loops = new Map();
    /** The items of `NAME=( ... )`. */
    lists = new Map();
    textMade = 0;
    /** What a pipe or `<<<` hands to the command being read. */
    input = null;
    /** Its input does not come from whoever types. */
    fed = false;
    /** A program starts it, so nobody types there. */
    inProgram = false;
    /** The words stand between [[ and ]] and name no command. */
    compares = false;
    reads = null;
    /** Files these commands write themselves, with their text, or null when that is not known. */
    made = new Map();
    /** Every file found so far, as a plain path. */
    written = new Set();
    /** Scripts that are being read. */
    running = new Set();
    stopAt = Date.now() + MAX_MS;
    constructor(dirs, scriptText) {
        this.scriptText = scriptText;
        this.dirs = dirs;
        this.vars.set('HOME', this.home);
        this.vars.set('SHELL', 'sh');
        if (dirs[0])
            this.vars.set('PWD', dirs[0]);
    }
    // Limits.
    checkTime() {
        if (Date.now() > this.stopAt)
            throw new TooMuch(TOO_SLOW);
    }
    checkCount(count) {
        if (count > MAX_NAMES)
            throw new TooMuch(`it names more than ${MAX_NAMES} files`);
    }
    checkLength(text) {
        if (text.length > MAX_COMMAND * 2)
            throw new TooMuch(TOO_LONG);
    }
    /**
     * Text that is about to be made. Doubling it a few times over would take all
     * the memory there is, and with it the gateway, so this has to come first.
     */
    makes(size, texts = 1) {
        this.textMade += size + texts * TEXT_SIZE;
        if (this.textMade > MAX_MADE)
            throw new TooMuch('the text it puts together grows too long');
    }
    add(write) {
        const key = `${write.dir ?? ''}\0${write.path}`;
        if (this.seen.has(key))
            return;
        if (this.found.length >= MAX_NAMES)
            throw new TooMuch(`it writes more than ${MAX_NAMES} files`);
        this.checkTime();
        this.makes(3 * key.length, 3); // it is kept under several names
        this.seen.add(key);
        this.found.push(write);
        this.written.add(this.tidy(write));
    }
    cannotName(what) {
        if (this.unresolved.length < 5 && !this.unresolved.includes(what))
            this.unresolved.push(what);
    }
    // Names.
    set(name, value) {
        if (value.length <= MAX_VALUE)
            this.vars.set(name, value);
        else
            this.vars.delete(name);
    }
    /** `text` with another text in place of a mark. */
    swap(text, mark, other) {
        let times = 0;
        for (let at = text.indexOf(mark); at >= 0; at = text.indexOf(mark, at + mark.length))
            times++;
        if (!times)
            return text;
        this.makes(text.length + times * other.length);
        return text.replaceAll(mark, () => other);
    }
    expand(text) {
        let full = text;
        if (text.includes('$')) {
            full = text.replace(VARIABLE, (all, a, b) => {
                const known = this.vars.get(a ?? b) ?? all;
                this.makes(known.length);
                return known;
            });
            if (full.length > text.length + MAX_VALUE * 4)
                throw new TooMuch('a variable in it grows too long');
        }
        return /^~(?=$|[\\/])/.test(full) ? this.home + full.slice(1) : full;
    }
    /** The file names one word stands for, before the shell opens them. */
    names(word) {
        let words = [word.text];
        if (word.text.includes('$'))
            for (const [name, values] of this.loops) { // for f in a b; do echo x > $f
                const spelled = [`\${${name}}`, `$${name}`];
                if (!words.some((w) => spelled.some((each) => w.includes(each))))
                    continue;
                this.checkCount(words.length * values.length);
                this.checkTime();
                words = words.flatMap((w) => values.map((v) => this.swap(this.swap(w, spelled[0], v), spelled[1], v)));
            }
        const names = words.map((w) => this.expand(w));
        if (word.quoted)
            return names;
        const finished = [];
        const waiting = names.reverse();
        while (waiting.length) {
            const name = waiting.pop();
            let braces = null;
            if (name.includes('{'))
                for (const each of name.matchAll(BRACES))
                    if (each[1].includes(',')) {
                        braces = each;
                        break;
                    }
            if (!braces) {
                finished.push(name);
                continue;
            }
            const parts = braces[1].split(',');
            this.checkCount(finished.length + waiting.length + parts.length);
            this.checkTime();
            this.makes(parts.length * name.length, parts.length);
            const after = name.slice(braces.index + braces[0].length);
            for (const part of parts.reverse())
                waiting.push(name.slice(0, braces.index) + part + after);
        }
        return finished;
    }
    /** What a pattern stands for right now. Never the whole of a huge folder. */
    matches(write) {
        const pattern = write.dir ? join(write.dir, write.path) : write.path;
        if (!isAbsolute(pattern))
            return [];
        const found = globMatches(pattern, () => this.checkTime());
        for (const path of found)
            this.makes(path.length);
        if (found.length > MAX_LISTED)
            this.cannotName(`${write.path} matches more than ${MAX_LISTED} files`);
        return found.slice(0, MAX_LISTED);
    }
    /** `folder`: everything below it changes too (rm -r, mv). */
    write(word, folder = false) {
        for (const name of this.names(word)) {
            if (!name || NOT_A_FILE.test(name) || name.startsWith('&'))
                continue;
            if (/[$`]/.test(name))
                this.cannotName(name.slice(0, 80));
            if (name.length > MAX_VALUE * 4)
                throw new TooMuch('the name of a file in it is too long');
            for (const write of this.resolve(name)) {
                const each = [write];
                if (!word.quoted && /[*?[]/.test(name))
                    each.push(...this.matches(write).map((path) => ({ path })));
                for (const one of each) {
                    this.add(one);
                    const full = one.dir ? join(one.dir, one.path) : one.path;
                    if (!folder || (!isFolder(full) && existsSync(full)))
                        continue;
                    // A rule for "secrets/**" has to see "secrets/".
                    if (!/[\\/]$/.test(one.path))
                        this.add({ ...one, path: `${one.path}/` });
                    this.below(full).forEach((path) => this.add({ path }));
                }
            }
        }
    }
    /** What lies under `root`, of those `names` (find -name) when given. */
    below(root, names = []) {
        const top = withoutEnd(root) || root.slice(0, 1);
        if (!isAbsolute(top) || SKIP_FOLDERS.has(lastPart(top)))
            return [];
        try {
            if (!lstatSync(top).isDirectory())
                return [];
        }
        catch {
            return [];
        }
        const tests = names.map(patternOf);
        const found = [];
        const folders = [top];
        let seen = 0;
        for (const folder of folders) { // it grows while it is read
            for (const entry of entriesOf(folder)) {
                if (entry.isDirectory()) {
                    if (SKIP_FOLDERS.has(entry.name))
                        continue;
                    folders.push(join(folder, entry.name));
                }
                if (!tests.length || tests.some((test) => test(entry.name)))
                    found.push(join(folder, entry.name));
                if (++seen > MAX_LISTED * 20 || found.length > MAX_LISTED || Date.now() > this.stopAt) {
                    this.cannotName(`${root} holds more files than can be listed`);
                    return found.slice(0, MAX_LISTED);
                }
            }
        }
        return found;
    }
    resolve(name) {
        if (isAbsolute(name) || /^[A-Za-z]:[\\/]/.test(name) || this.dirs.length === 0)
            return [{ path: name }];
        // Below an unknown folder only the rest of the path is known.
        return this.dirs.map((dir) => (isAbsolute(dir) ? { path: name, dir } : { path: dir + sep + name }));
    }
    /** The one spelling under which a file is remembered here. */
    tidy({ path, dir }) {
        this.makes(path.length + (dir?.length ?? 0));
        const full = normalize(dir ? join(dir, path) : path);
        return withoutEnd(full) || full;
    }
    fullPaths(name) {
        return this.resolve(name).map((write) => this.tidy(write));
    }
    /** Whether any file `name` may stand for passes a test. */
    onDisk(name, test) {
        return this.resolve(name).map(({ path, dir }) => (dir ? join(dir, path) : path)).some((path) => isAbsolute(path) && test(path));
    }
    // Text.
    /** Read a script that cannot move the folder of the commands around it. */
    nested(text, powershell, depth, handed = null) {
        const saved = this.place();
        const { input, fed, reads } = this;
        this.read(text, powershell, depth + 1, handed);
        this.goBack(saved);
        this.input = input;
        this.fed = fed;
        this.reads = reads;
    }
    place() {
        return { dirs: this.dirs, pushed: this.pushed };
    }
    goBack({ dirs, pushed }) {
        this.dirs = dirs;
        this.pushed = pushed;
    }
    /** Handles the `$(` at `at`. Returns the index of its last character. */
    substitution(text, at, powershell, depth) {
        const sum = arithmeticEnd(text, at + 1);
        if (sum >= 0) {
            this.substitutions(text.slice(at + 3, sum - 1), powershell, depth);
            return sum;
        }
        const end = closingParen(text, at + 1);
        this.nested(text.slice(at + 2, end), powershell, depth);
        return end;
    }
    /** Commands substituted inside double quotes or an unquoted here document. */
    substitutions(text, powershell, depth) {
        for (let i = 0; i < text.length; i++) {
            if (text[i] === (powershell ? '`' : '\\'))
                i++;
            else if (text[i] === '$' && text[i + 1] === '(')
                i = this.substitution(text, i, powershell, depth);
            else if (text[i] === '`') {
                const end = text.indexOf('`', i + 1);
                this.nested(text.slice(i + 1, end < 0 ? text.length : end), powershell, depth);
                i = end < 0 ? text.length : end;
            }
        }
    }
    /** The files, commands and programs that the arguments of a tool name. */
    follow(said) {
        if (said.tooMuch)
            throw new TooMuch(said.tooMuch);
        for (const path of said.paths)
            this.write({ text: path, quoted: true }, said.goesAway);
        if (said.folder)
            this.dirs = this.fullPaths(this.expand(said.folder)).slice(0, MAX_DIRS);
        for (const each of [...said.commands.map(({ command }) => command), ...said.programs.map(({ text }) => text)]) {
            const size = typeof each === 'string' ? each.length : each.reduce((sum, word) => sum + word.length, each.length);
            if (size > MAX_COMMAND)
                throw new TooMuch(TOO_LONG);
        }
        said.unsure.forEach((what) => this.cannotName(what));
        for (const { command, typed } of said.commands) {
            this.fed = typed !== null;
            const before = this.place();
            try {
                if (typeof command === 'string')
                    this.nested(command, false, 0, typed);
                else {
                    this.input = typed;
                    this.command(command.map(plain), false, 1);
                }
            }
            catch (err) {
                if (said.runsHere || !(err instanceof Waits))
                    throw err;
                this.goBack(before);
                this.cannotName('what the command does');
            }
        }
        for (const { text, language } of said.programs)
            this.code(text, language, 0);
    }
    /** `handed` is what a pipe or a caller hands to all of it. */
    read(text, powershell, depth = 0, handed = null) {
        if (!text)
            return;
        if (depth > MAX_DEPTH)
            throw new TooMuch('its commands are nested too deep');
        this.checkLength(text);
        const escape = powershell ? '`' : '\\';
        const outside = [];
        const heredocs = [];
        let words = [];
        let targets = [];
        let given = handed;
        let piped = handed; // what a pipe hands to the group or loop being read
        let fed = false;
        let pipe = [{ reads: null }];
        let pipeOpen = false; // nothing stands after the last `|` yet
        let word = '';
        let inWord = false;
        let quoted = false;
        let spreads = false; // a * ? [ or { stands outside the quotes
        let begins = true; // a command begins here
        let testing = false; // between [[ and ]]
        let compares = false; // the same for the commands: `[[ a && b ]]` is read as two
        let last = ''; // the word or operator before this one
        let lastIsWord = false;
        // What the next word is: an argument, the file of a `>`, the file of a `<`,
        // the descriptor of a `<&`, the text of a `<<<`, or the end marker of a here document.
        let expect = 'arg';
        let stripTabs = false;
        let openQuote = false;
        let cases = 0; // how many `case` are open
        let list = null; // the `NAME=( ... )` being read
        let declared = null; // the words before the last list, which need no second look
        let steps = 0;
        // Only as the command itself: in `echo [[ > f` it is a plain argument.
        const comparing = (some = words) => some.find((w) => !KEYWORDS.has(w.text))?.text === '[[' && !some.some((w) => w.text === ']]');
        const endWord = () => {
            if (!inWord)
                return;
            const done = { text: word, quoted: quoted && !spreads };
            const literal = quoted;
            const kind = expect;
            if (!quoted && (word === ']]' || (word === '[[' && begins)))
                testing = word === '[[';
            begins &&= !quoted && KEYWORDS.has(word);
            last = word;
            lastIsWord = true;
            expect = 'arg';
            word = '';
            inWord = false;
            quoted = false;
            spreads = false;
            if (kind === 'arg')
                words.push(done);
            else if (kind === 'heredoc') {
                if (heredocs.length >= MAX_HEREDOCS)
                    throw new TooMuch(TOO_MANY_HEREDOCS);
                heredocs.push({ delimiter: done.text, stripTabs, literal, to: pipe[pipe.length - 1] });
            }
            else if (kind === 'text')
                given = this.expand(done.text);
            else if (kind === 'read') { // `bash < x.sh`, when this session wrote x.sh
                const texts = this.fullPaths(this.expand(done.text)).map((path) => this.textOf(path)).filter((each) => each !== null);
                if (texts.length)
                    given = texts[0] || UNKNOWN;
            }
            // `[[ $a > $b ]]` compares, but sh knows no [[ and writes. `2>&1` and `>&-` name a descriptor.
            else if (kind !== 'dupread' && !(/[$`]/.test(done.text) && (compares || comparing())) && !(kind === 'dup' && /^\d*-?$/.test(done.text))) {
                this.write(done);
                targets.push(done);
            }
        };
        /** An operator ends the word before it. */
        const operator = (op) => {
            endWord();
            if ([';', '&', '|'].includes(op) || (op === '\n' && (lastIsWord || !['&&', '||', '(', '\n'].includes(last))))
                testing = false;
            begins = op !== '<' && op !== '>' && !(op === '(' && lastIsWord && LIST.test(last)) && !(op === '\n' && list); // files=(!(a|b))
            last = op;
            lastIsWord = false;
        };
        /** Read the command in `words`, with the input it is given. A `(` or `)` ends it too, but not the pipe it is in. */
        const endCommand = (by = 'separator') => {
            endWord();
            expect = 'arg';
            const [done, files] = [words, targets];
            pipeOpen = by === 'pipe' || (pipeOpen && by === 'separator' && !done.length && !files.length);
            const output = by === 'pipe' ? this.output(done, given, heredocs.some(({ to }) => to === pipe[pipe.length - 1])) : null;
            this.input = given;
            this.fed = fed || given !== null;
            this.reads = null;
            words = [];
            targets = [];
            fed = false;
            const ends = done[commandAt(done)];
            if (ends?.text === 'esac' && !ends.quoted)
                cases = Math.max(0, cases - 1);
            this.compares = compares;
            compares = comparing(done) || (compares && !done.some(({ text: each }) => each === ']]'));
            this.command(done, powershell, depth);
            this.compares = false;
            if (by === 'separator')
                compares &&= last === '&&' || last === '||' || (last === '\n' && !done.length);
            this.keep(done, files);
            if (this.reads)
                for (const each of pipe)
                    each.reads ??= this.reads; // so is what stands before it in the pipe
            if (by === 'bracket' || (by === 'separator' && pipeOpen))
                return; // a pipe goes on after a line break
            const first = done[0]?.text ?? '';
            if (CLOSES.has(first))
                piped = null;
            else if (by === 'separator' && given !== null && OPENS.has(first))
                piped = given === LATER ? UNKNOWN : given;
            given = by === 'pipe' ? output : piped;
            if (by === 'pipe')
                pipe.push({ reads: null });
            else
                pipe = [{ reads: null }];
        };
        /** Read the bodies of the here documents opened on the line that ends at `i`. */
        const readHeredocs = (i) => {
            let at = i;
            for (const doc of heredocs.splice(0)) {
                const { body, end } = hereDocument(text, at, (line) => (doc.stripTabs ? line.replace(/^\t+/, '') : line).replace(/\r$/, '') === doc.delimiter);
                at = end;
                if (!doc.literal)
                    this.substitutions(body, false, depth);
                doc.to.reads?.(body);
                if (pipeOpen && given === LATER)
                    given = body;
            }
            return at;
        };
        /** Index of the last letter of the `case` pattern at `from`, or the one before `from` when none stands there. */
        const pastPattern = (from) => {
            const end = afterPattern(text, from, heredocs.length === 0, begins);
            this.substitutions(text.slice(from, end), powershell, depth);
            if (end > from)
                operator(')');
            return end - 1;
        };
        for (let i = 0; i < text.length; i++) {
            if ((steps++ & 255) === 0)
                this.checkTime();
            const ch = text[i];
            const next = text[i + 1];
            if (inWord && word === 'in' && !quoted && !powershell && !list && expect === 'arg' && /[\s|&;()<>]/.test(ch) && opensCase(words)) {
                cases++;
                words = [];
                word = '';
                inWord = false;
                begins = false;
                last = 'in';
                lastIsWord = true;
                i = pastPattern(i);
                continue;
            }
            if (ch === escape && next !== undefined) {
                i++;
                if (next === '\n')
                    continue;
                word += next;
                inWord = quoted = true;
            }
            else if (ch === "'") {
                const end = text.indexOf("'", i + 1);
                word += text.slice(i + 1, end < 0 ? text.length : end);
                openQuote ||= end < 0;
                inWord = quoted = true;
                i = end < 0 ? text.length : end;
            }
            else if (ch === '"') {
                let end = i + 1;
                while (end < text.length && text[end] !== '"') {
                    if (text[end] === '$' && text[end + 1] === '(') {
                        // Quotes inside $( ) are their own; they do not end this string.
                        const sum = arithmeticEnd(text, end + 1);
                        const close = sum >= 0 ? sum : closingParen(text, end + 1);
                        word += text.slice(end, close + 1);
                        end = close + 1;
                        continue;
                    }
                    // Inside double quotes a backslash only escapes these.
                    if (text[end] === escape && (powershell || '$`"\\\n'.includes(text[end + 1] ?? ' ')))
                        end++;
                    word += text[end] ?? '';
                    end++;
                }
                openQuote ||= end >= text.length;
                this.substitutions(text.slice(i + 1, end), powershell, depth);
                inWord = quoted = true;
                i = end;
            }
            else if (ch === '$' && !powershell && next === "'") {
                // Backslashes count in $'...', so $'\x2eenv' is .env.
                const end = ansiEnd(text, i + 2);
                openQuote ||= end >= text.length;
                word += ansiText(text.slice(i + 2, end));
                inWord = quoted = true;
                i = end;
            }
            else if (ch === '$' && !powershell && next === '"') {
                // $"..." is a translated string; the dollar is not in the word.
            }
            else if ((ch === '$' || ch === '<' || ch === '>') && next === '(') {
                const end = this.substitution(text, i, powershell, depth);
                // A process substitution is a pipe, not a file of the command around it.
                word += ch === '$' ? text.slice(i, end + 1) : '/dev/fd/63';
                inWord = true;
                i = end;
            }
            else if (ch === '`' && !powershell) {
                const end = text.indexOf('`', i + 1);
                this.nested(text.slice(i + 1, end < 0 ? text.length : end), false, depth);
                word += text.slice(i, end < 0 ? text.length : end + 1);
                inWord = true;
                i = end < 0 ? text.length : end;
            }
            else if (ch === '>' || (ch === '&' && next === '>')) {
                // A number glued to the operator is a descriptor, not an argument.
                if (ch === '>' && /^\d+$/.test(word) && !quoted) {
                    word = '';
                    inWord = false;
                }
                operator('>');
                if (ch === '&')
                    i++;
                if (text[i + 1] === '>' || text[i + 1] === '|')
                    i++;
                expect = 'write';
                if (text[i + 1] === '&') {
                    expect = 'dup';
                    i++;
                }
            }
            else if (ch === '<') {
                if (/^\d+$/.test(word) && !quoted) {
                    word = '';
                    inWord = false;
                }
                operator('<');
                fed ||= next !== '>';
                if (next === '>') {
                    expect = 'write';
                    i++;
                }
                else if (next === '<' && text[i + 2] === '<') {
                    expect = 'text';
                    i += 2;
                }
                else if (next === '<') {
                    expect = 'heredoc';
                    i++;
                    stripTabs = text[i + 1] === '-';
                    if (stripTabs)
                        i++;
                }
                else {
                    expect = next === '&' ? 'dupread' : 'read';
                    if (next === '&')
                        i++;
                }
            }
            else if (ch === '\n') {
                operator(ch);
                if (list)
                    continue;
                endCommand();
                i = readHeredocs(i);
            }
            else if (ch === '|' && next !== '|') {
                operator(ch);
                endCommand('pipe');
                if (next === '&')
                    i++;
            }
            else if (ch === ';' || ch === '|' || ch === '&') {
                operator(ch !== ';' && next === ch ? ch + ch : ch);
                endCommand();
                if (next === ch)
                    i++;
                if (!cases || ch !== ';')
                    continue;
                const goesOn = text[i + 1] === '&' && text[i + 2] !== '&'; // ;& and ;;&
                if (goesOn)
                    i++;
                if (goesOn || next === ';')
                    i = pastPattern(i + 1);
            }
            else if (ch === '(') {
                const sum = inWord ? -1 : arithmeticEnd(text, i);
                if (sum >= 0) { // (( a > b )) compares, it does not write
                    this.substitutions(text.slice(i + 2, sum - 1), powershell, depth);
                    i = sum;
                    continue;
                }
                const spread = inWord && isSpread(text, i, begins && word.length === 1);
                if (!powershell && (spread || (testing && (inWord || (lastIsWord && last !== '[[' && last !== '!'))))) { // [[ x =~ (a|b) ]]
                    const close = closingParen(text, i);
                    const within = text.slice(i + 1, close);
                    if (/\s/.test(within))
                        this.nested(within, powershell, depth); // fish runs it
                    else
                        this.substitutions(within, powershell, depth);
                    word = spread ? `${word.slice(0, -1)}*` : word + text.slice(i, close + 1);
                    spreads ||= spread;
                    inWord = true;
                    i = close;
                    continue;
                }
                operator(ch);
                const end = powershell || !words.length ? -1 : tokenAt(text, i + 1, false);
                if (text[end] === ')' && commandAt(words) === words.length - 1) { // python() { ...; } gives a name, it runs nothing
                    words = [];
                    i = end;
                    operator(')');
                    continue;
                }
                const named = end < 0 ? null : LIST.exec(words[words.length - 1].text);
                if (named && isList(text, i + 1)
                    && words.slice(declared?.words === words ? declared.count : commandAt(words), -1).every((each) => ASSIGNMENT.test(each.text) || DECLARES.has(each.text) || each.text.startsWith('-'))) {
                    list = { name: named[1], items: (named[2] && this.lists.get(named[1])) || [], outer: words };
                    words.pop();
                    declared = { words, count: words.length };
                    words = [];
                    continue;
                }
                endCommand('bracket');
                outside.push({ ...this.place(), piped });
                given ??= piped;
                piped = given === LATER ? UNKNOWN : given; // the first command in it may get the here document
            }
            else if (ch === ')' && list) {
                operator(ch);
                const items = [...list.items, ...words];
                this.checkCount(items.length);
                this.lists.set(list.name, items);
                this.set(list.name, items[0] ? this.expand(items[0].text) : '');
                words = list.outer;
                list = null;
            }
            else if (ch === ')') {
                operator(ch);
                endCommand('bracket');
                const place = outside.pop();
                if (place) {
                    this.goBack(place);
                    piped = place.piped;
                    given = null;
                }
            }
            else if (/\s/.test(ch))
                endWord();
            else if (ch === '#' && !inWord) {
                const eol = text.indexOf('\n', i);
                i = eol < 0 ? text.length : eol - 1;
            }
            else {
                word += ch;
                spreads ||= '*?[{'.includes(ch);
                inWord = true;
            }
        }
        endCommand();
        if (openQuote) {
            // The quotes do not pair up, so the reading above may have swallowed an
            // operator. Take every redirect in sight.
            for (const match of text.matchAll(/>{1,2}[|&]?\s*(["']?)([^\s;|&()<>"']+)\1/g))
                this.write(plain(match[2]));
        }
    }
    /** What a command prints into a pipe, if the line itself says so. `document`: a here document is its input. */
    output(all, given, document = false) {
        const words = all.filter(({ text }) => !KEYWORDS.has(text));
        const name = words[0] ? this.program(words[0]) : '';
        let args = words.slice(1).map(({ text }) => this.expand(text));
        if (name === 'echo') {
            const found = args.findIndex((arg) => !/^-[neE]+$/.test(arg));
            const first = found < 0 ? args.length : found;
            const text = args.slice(first).join(' ');
            // sh reads fewer escapes than echo -e
            return ansiText(args.slice(0, first).some((arg) => arg.includes('e')) ? text
                : text.replace(/\\([\s\S]?)/g, (all, one) => (/[abcfnrtv0-7\\]/.test(one) ? all : `\\${all}`)));
        }
        if (name === 'printf' && args.length) {
            const text = ansiText(args[0].replace(/\\0(?![0-7])/g, '\\n')); // for xargs -0
            args = args.slice(1);
            let used = 0;
            return [text.replace(/%[a-z]/g, (mark) => (used < args.length ? args[used++] : mark)), ...args.slice(used)].join(' ');
        }
        if (name === 'cat' && !args.length)
            return given ?? (document ? LATER : UNKNOWN);
        if (name === 'cat' && args.length === 1) {
            const text = this.fullPaths(args[0]).map((path) => this.textOf(path)).find(Boolean);
            if (text)
                return text;
        }
        return UNKNOWN;
    }
    // Scripts.
    /** Remember the text this command puts in a file: the line may run it next. */
    keep(all, targets) {
        const words = all.filter(({ text }) => !KEYWORDS.has(text));
        const name = words[0] ? this.program(words[0]) : '';
        if (!targets.length && name !== 'tee')
            return;
        const { operands } = operandsOf(words.slice(1));
        const paths = [...targets, ...(name === 'tee' ? operands : [])].flatMap((word) => this.names(word)).flatMap((each) => this.fullPaths(each));
        const store = (text) => {
            for (const path of paths) {
                const before = this.made.get(path);
                this.makes(text.length + (before?.length ?? 0));
                this.made.set(path, before ? `${before}\n${text}` : text);
            }
        };
        if (name === 'echo' || name === 'printf')
            store(this.output(all, null));
        else if (name === 'tee' || (name === 'cat' && !operands.length)) {
            if (this.input !== null && this.input !== UNKNOWN && this.input !== LATER)
                store(this.input);
            else
                this.reads ??= store;
        }
        for (const path of paths)
            if (!this.made.has(path))
                this.made.set(path, null);
    }
    /** The text of a script this session wrote: see ScriptText. */
    textOf(path) {
        if (this.made.has(path))
            return this.made.get(path) || false;
        if (this.written.has(path))
            return false; // these commands write it, in a way that does not show the text
        return this.scriptText?.(path) ?? null;
    }
    /** A script file is run. `language`: '' for the one the file says. `here`: in this very shell. */
    runFile(word, language, depth, here = false) {
        for (const name of this.names(word)) {
            if (name.startsWith('/dev/fd/'))
                this.cannotName('what the script from <( ) does');
            for (const path of this.fullPaths(name)) {
                this.checkTime();
                const text = this.textOf(path);
                if (text === false)
                    this.cannotName(`what ${name.slice(-60)} does`);
                if (!text || this.running.has(path))
                    continue;
                this.running.add(path);
                const spoken = language || codeLanguage(path, text);
                if (spoken !== 'sh' && spoken !== 'powershell')
                    this.code(text, spoken, depth);
                else if (here)
                    this.read(text, spoken === 'powershell', depth + 1);
                else
                    this.nested(text, spoken === 'powershell', depth);
                this.running.delete(path);
            }
        }
    }
    /**
     * A program that is not a shell script. It is read, not run, so what it
     * writes is every name spelled out in it that is not plainly only read.
     */
    code(text, language, depth) {
        this.checkLength(text);
        const { names, commands, writes } = codeWrites(text, language, () => this.checkTime());
        for (const name of names)
            this.write({ text: name, quoted: true });
        const before = this.inProgram;
        this.inProgram = true;
        for (const command of commands) {
            if (command.length === 1)
                this.nested(command[0], false, depth);
            else
                this.command(command.map(plain), false, depth + 1);
        }
        this.inProgram = before;
        if (writes)
            this.cannotName(`every file the ${language} program changes`);
    }
    /** `bash -c "$(cat a.sh)"`: what runs is what another command prints. */
    textFrom(script, depth) {
        const printed = PRINTED.exec(script);
        if (!printed)
            return;
        const file = printed[1];
        if (file && this.fullPaths(this.expand(file)).some((path) => this.textOf(path)))
            this.runFile(plain(file), 'sh', depth);
        else
            this.cannotName('what the text from $( ) does');
    }
    /** The command does what it is told on its input. */
    takesOrders(name, reads) {
        this.reads = reads;
        if (this.input === LATER)
            return; // it is read after this line
        if (this.input === UNKNOWN)
            this.cannotName(`what ${name} reads from the pipe`);
        else if (this.input)
            reads(this.input);
        else if (this.inProgram)
            this.cannotName(`what ${name} is told by the program that starts it`);
        else if (!this.fed) {
            // An agent can type into a program that is still running, and not every
            // way to do that passes here. So the last moment to check is before it opens.
            throw new Waits(`it opens ${name} and waits for typed commands, which no rule can see (hand them over with the call instead)`);
        }
    }
    // Commands.
    program(word) {
        const text = this.expand(word.text);
        return lastPart(WHICH.exec(text)?.[1] ?? text).toLowerCase().replace(/\.(?:exe|cmd)$/, ''); // $(which rm) x
    }
    /** Everything but wrappers and assignments is off: run what is left. */
    start(words, powershell, depth) {
        const [first, ...args] = words;
        if (SLASH.test(first.text) || SCRIPT_ENDING.test(first.text))
            this.runFile(first, '', depth);
        const name = this.program(first);
        if ((args.length || name.includes('[')) && name.startsWith('$') && !powershell && !this.compares)
            this.cannotName(`the files ${name.slice(0, 40)} changes`);
        this.run(name, args, powershell, depth);
    }
    command(given, powershell, depth) {
        if (depth > MAX_DEPTH * 4)
            throw new TooMuch('its commands are nested too deep'); // xargs xargs xargs ...
        this.checkTime();
        const all = [];
        let size = 0;
        for (const word of given) {
            const name = ALL_OF_LIST.exec(word.text)?.[1]; // "${NAME[@]}" is every item of NAME
            for (const each of (name && this.lists.get(name)) || [word]) {
                all.push(each);
                size += each.text.length;
                // No command line can be this long, so this one was put together here.
                if (size > MAX_COMMAND * 2 || all.length > MAX_COMMAND)
                    throw new TooMuch(TOO_LONG);
            }
        }
        let at = 0; // each round takes off a keyword, an assignment or a wrapper
        const rest = () => all.slice(at);
        for (; at < all.length;) {
            if ((at & 255) === 0)
                this.checkTime();
            const { text } = all[at];
            if (KEYWORDS.has(text) || (powershell && (text === '&' || text === '.'))) {
                at++;
                continue;
            }
            if (text === 'function' && !powershell) { // function name { ...; }
                at += 2;
                continue;
            }
            const assigned = (powershell ? PS_ASSIGNMENT : ASSIGNMENT).exec(text);
            if (assigned && powershell) {
                const value = assigned[2] !== undefined ? [assigned[2]] : all[at + 1]?.text === '=' ? [] : null;
                if (value) {
                    const words = all.slice(at + (assigned[2] !== undefined ? 1 : 2)).map((word) => word.text);
                    this.set(assigned[1], this.expand([...value, ...words].join(' ')));
                    return;
                }
            }
            else if (assigned) {
                // `F=.env` on its own sets it for later commands.
                if (all.length - at === 1)
                    this.set(assigned[1], this.expand(assigned[2]));
                at++;
                continue;
            }
            let name = this.program(all[at]);
            const second = all[at + 1]?.text;
            if (second !== undefined && own(RUNNERS, name)?.includes(second)) {
                name = 'npx';
                at++;
            }
            const valueFlags = own(WRAPPERS, name);
            if (!valueFlags) {
                this.start(rest(), powershell, depth);
                return;
            }
            const root = name === 'sudo' || name === 'doas';
            const first = ++at;
            while (all[at] && (all[at].text.startsWith('-') || (name === 'env' && ASSIGNMENT.test(all[at].text)))) {
                const flag = all[at].text;
                const line = name === 'env' ? /^(?:-[a-z0]*S|--split-string)=?([\s\S]*)$/.exec(flag) : null; // env -S "..."
                if (line) { // what stands behind it goes on the command
                    const words = all.slice(at + 1).map((word) => word.text);
                    const start = line[1] || (words.shift() ?? '');
                    this.nested(this.expand([start, ...words.map(shellQuote)].join(' ')), false, depth);
                    return;
                }
                if ((name === 'npx' || name === 'flock') && ['-c', '--call', '--command'].includes(flag) && all[at + 1]) {
                    this.nested(this.expand(all[at + 1].text), false, depth);
                    return;
                }
                at += valueFlags.includes(flag) || (root && /^-[a-zA-Z]+[ugpCTU]$/.test(flag)) ? 2 : 1;
            }
            const flags = all.slice(first, at).map((word) => word.text);
            if (SKIPS_OPERAND.has(name))
                at++;
            if (name === 'watch' || (name === 'flock' && ['-c', '--command'].includes(all[at]?.text ?? ''))) {
                // They hand the words to a shell as one text.
                this.nested(all.slice(name === 'watch' ? at : at + 1).map((word) => this.expand(word.text)).join(' '), false, depth);
                return;
            }
            if (name === 'command' && flags.some((flag) => /^-[pvV]*[vV]/.test(flag)))
                return; // it only says where a program is
            if (name === 'strace' || name === 'ltrace' || name === 'time') {
                const log = all.slice(first, at).findIndex((word) => word.text === '-o');
                if (log >= 0 && all[first + log + 1])
                    this.write(all[first + log + 1]);
            }
            if (root && !all[at] && flags.some((flag) => hasFlag(flag, 'is') || flag === '--login' || flag === '--shell')) {
                this.takesOrders('a shell', (text) => this.nested(text, false, depth));
            }
            if (name === 'xargs' && all[at]) {
                this.xargs(flags, rest(), powershell, depth);
                return;
            }
        }
    }
    /** `... | xargs COMMAND`: the input becomes arguments. */
    xargs(flags, words, powershell, depth) {
        const programs = words.filter((_, i) => i === 0 || own(WRAPPERS, this.program(words[0]))).map((word) => this.program(word));
        const valueOf = (letters) => {
            const at = flags.findIndex((flag) => letters.test(flag));
            return at < 0 ? undefined : flags[at].slice(2) || flags[at + 1] || '';
        };
        const mark = flags.some((flag) => flag.startsWith('-I')) ? valueOf(/^-I/) || '{}' : null;
        const split = ansiText(valueOf(/^-d/) ?? '');
        const size = Number(/^\d+$/.exec(valueOf(/^-[nL]/) ?? '')?.[0] ?? 0);
        const handOver = (text) => {
            this.checkLength(text);
            const items = mark !== null || split
                ? text.split(split || '\n').map((item) => item.trim()).filter(Boolean)
                : text.split(/[\s\0]+/).filter(Boolean).map((item) => withoutEnd(item.replace(/^['"]+/, ''), '\'"'));
            this.checkCount(items.length);
            const step = mark !== null ? 1 : size || items.length || 1;
            for (let at = 0; at < items.length; at += step) {
                const some = items.slice(at, at + step).map(plain);
                this.fed = true;
                this.input = null;
                this.command(mark === null ? [...words, ...some]
                    : words.map((word) => (word.text.includes(mark) ? plain(this.swap(word.text, mark, some[0].text)) : word)), powershell, depth + 1);
            }
            this.fed = true;
            this.input = null;
        };
        if (this.input !== null && this.input !== UNKNOWN && this.input !== LATER) {
            handOver(this.input);
            return;
        }
        const before = this.found.length;
        this.fed = true;
        this.input = null;
        this.command(words, powershell, depth + 1);
        this.reads = handOver;
        if (this.found.length > before || programs.some((name) => WRITERS.has(name)))
            this.cannotName(`the files xargs hands to ${words[0].text.slice(0, 40)}`);
    }
    run(name, args, powershell, depth) {
        const cmdlet = own(CMDLET_ALIASES, name) ?? (powershell ? own(POWERSHELL_ALIASES, name) : undefined) ?? name;
        if (name === 'for' && args[1]?.text === 'in' && args.length > 2) {
            const values = [];
            for (const value of args.slice(2)) {
                for (const each of this.names(value)) {
                    values.push(each);
                    if (!value.quoted && /[*?[]/.test(each))
                        values.push(...this.resolve(each).flatMap((write) => this.matches(write)));
                }
                this.checkCount(values.length);
            }
            this.loops.set(args[0].text, values);
        }
        else if (['export', 'declare', 'local', 'readonly'].includes(name)) {
            for (const arg of args) {
                const assigned = ASSIGNMENT.exec(arg.text);
                if (assigned)
                    this.set(assigned[1], this.expand(assigned[2]));
            }
        }
        else if (FOLDER_COMMANDS.has(name)) {
            if (name === 'pushd' || name === 'push-location')
                this.pushed = { dirs: this.dirs, rest: this.pushed };
            this.changeFolder(args.find(({ text }) => !(text.startsWith('-') && text.length > 1) && text.toLowerCase() !== '/d'));
        }
        else if (name === 'popd' || name === 'pop-location') {
            const last = this.pushed;
            if (last) {
                this.dirs = last.dirs;
                this.pushed = last.rest;
            }
        }
        else if (name === 'eval' || name === 'iex' || name === 'invoke-expression') {
            const script = args.map((arg) => this.expand(arg.text)).join(' ');
            if (!powershell && /\$\(|`/.test(script))
                this.cannotName('what eval runs');
            this.read(script, powershell, depth + 1);
        }
        else if (name === 'trap' && args[0])
            this.nested(this.expand(args[0].text), false, depth);
        else if ((name === 'source' || name === '.') && args[0])
            this.runFile(args[0], powershell ? 'powershell' : 'sh', depth, true);
        else if (SHELLS.has(name))
            this.shell(name, args, depth);
        else if (POWERSHELLS.has(name))
            this.powershell(name, args, depth);
        else if (name === 'cmd') {
            const at = args.findIndex(({ text }) => /^\/{1,2}[ck]$/i.test(text));
            if (at >= 0)
                this.nested(args.slice(at + 1).map((arg) => arg.text).join(' '), false, depth);
            if ((at < 0 || /k$/i.test(args[at].text)) && !args.some(({ text }) => text === '/?')) {
                this.takesOrders(name, (text) => this.nested(text, false, depth));
            }
        }
        else if (name === 'su' || name === 'script')
            this.session(name, args, depth);
        else if (PROJECT_RUNNERS.has(name) && args[0]?.text === 'run') {
            let at = 1;
            while (args[at]?.text.startsWith('-'))
                at += RUNNER_FLAGS.has(args[at].text) ? 2 : 1;
            this.command(args.slice(at), powershell, depth + 1);
        }
        else if (interpreterLanguage(name))
            this.interpreter(name, interpreterLanguage(name), args, depth);
        else if (AWK_PROGRAMS.has(name))
            this.awk(args, depth);
        else if (own(CMDLETS, cmdlet))
            this.cmdlet(cmdlet, args);
        else if (own(ALL_OPERANDS, name))
            this.allOperands(name, args);
        else if (own(TO_DESTINATION, name))
            this.toDestination(name, args);
        else if (name === 'sed') {
            this.inPlace(name, args);
            const { operands } = operandsOf(args, ['-e', '-f', '--expression', '--file']);
            const scripts = args.flatMap(({ text }, i) => {
                if (text === '-e' || text === '--expression')
                    return args[i + 1] ? [args[i + 1].text] : [];
                const glued = /^(?:-e|--expression=)([\s\S]+)$/.exec(text);
                return glued ? [glued[1]] : [];
            });
            for (const script of scripts.length ? scripts : operands.slice(0, 1).map(({ text }) => text)) {
                sedWrites(script).forEach((file) => this.write(plain(file)));
            }
        }
        else if (name === 'dd') {
            args.filter(({ text }) => text.startsWith('of=')).forEach(({ text }) => this.write(plain(text.slice(3))));
        }
        else if (name === 'find')
            this.find(args, powershell, depth);
        else if (name === 'curl' || name === 'wget')
            this.download(name, args);
        else if (name === 'git')
            this.git(args);
        else if (name === 'sort') {
            const { flags } = operandsOf(args, ['-o', '--output', '-k', '-t', '-T', '-S']);
            const glued = args.filter(({ text }) => /^-o./.test(text)).map(({ text }) => plain(text.slice(2)));
            for (const word of [flags.get('-o'), flags.get('--output'), ...glued])
                if (word)
                    this.write(word);
        }
        else if (TARS.has(name))
            this.tar(args);
        else if (name === 'unzip' || name === 'patch' || name === 'cpio') {
            if (!args.some(({ text }) => /^(?:-[lptvZ]+|--dry-run|--list)$/.test(text)))
                this.cannotName(`the files ${name} writes`);
        }
        else if (name === 'tmux' || name === 'screen')
            this.typesInto(name, args, depth);
        else
            this.other(name, args, depth);
    }
    /** A program without a rule here: what its flags say it writes, and the scripts of this session it is handed. */
    other(name, args, depth) {
        if (ONLY_LOOKS.has(name) || name.startsWith('$'))
            return;
        const flags = args.slice(0, 200).map(({ text }) => (name === 'openssl' ? text.replace(/^-(?=(?:out|keyout)$)/, '--') : text));
        flags.forEach((flag, i) => {
            const glued = GLUED_OUTPUT.exec(flag);
            const next = args[i + 1];
            if (glued)
                this.write(plain(glued[1]));
            else if (next && !next.text.startsWith('-') && ((OUTPUT_FLAG.test(flag) && !(flag === '-o' && OTHER_O.has(name))) || (flag === '-f' && name === 'ssh-keygen'))) {
                this.write(next);
            }
        });
        const { operands } = operandsOf(args);
        const last = operands[operands.length - 1];
        if (name === 'zip' || name === '7z') {
            const archive = operands[name === '7z' ? 1 : 0];
            if (archive)
                this.write(archive.text.includes('.') ? archive : plain(`${archive.text}.zip`));
        }
        else if (['docker', 'podman', 'kubectl'].includes(name) && operands.slice(0, 2).some(({ text }) => text === 'cp')) {
            if (last && !last.text.includes(':'))
                this.write(last);
        }
        else if (this.formats(name, flags)) {
            operands.filter(({ text }) => /[./]/.test(text) && !/[=\s]/.test(text)).forEach((operand) => this.write(operand));
            return;
        }
        else if (FORMATTERS.has(name))
            return;
        for (const operand of operands.slice(0, 50))
            if (IS_SCRIPT.test(operand.text))
                this.runFile(operand, '', depth);
    }
    /** Whether a formatter changes the files it is given. */
    formats(name, flags) {
        if ((name === 'black' || name === 'isort') && !flags.includes('--check') && !flags.includes('--diff'))
            return true;
        if ((name === 'ruff' || name === 'biome') && flags[0] === 'format')
            return true;
        return flags.some((flag) => ['--write', '--fix', '--in-place', '--inplace'].includes(flag)
            || (flag === '-w' && ['gofmt', 'goimports', 'shfmt', 'prettier'].includes(name))
            || (['yq', 'clang-format', 'autopep8'].includes(name) && /^-[a-zA-Z]*i/.test(flag)));
    }
    /** `tmux send-keys "..." Enter`: a hand on another terminal. */
    typesInto(name, args, depth) {
        const texts = args.map(({ text }) => text);
        if (name === 'screen') {
            const stuff = texts.indexOf('stuff');
            if (stuff >= 0) {
                this.nested(texts.slice(stuff + 1).join(' '), false, depth, UNKNOWN);
                return;
            }
            let from = 0; // screen -dmS NAME, then the command as it is
            while (texts[from]?.startsWith('-'))
                from += /^-[a-zA-Z]*[ScehpsTt]$/.test(texts[from]) ? 2 : 1;
            this.input = UNKNOWN; // who types there does it with `screen -X stuff`
            this.command(args.slice(from), false, depth + 1);
            return;
        }
        const at = texts.findIndex((text) => TMUX_RUNS.has(text));
        if (at < 0)
            return;
        const { operands } = operandsOf(args.slice(at + 1), ['-t', '-s', '-n', '-c', '-e', '-x', '-y', '-F', '-l', '-p', '-N']);
        this.nested(operands.filter(({ text }) => !TMUX_KEY.test(text)).map(({ text }) => this.expand(text)).join(' '), false, depth, UNKNOWN);
    }
    /** sh, bash ...: with a text (-c), a script file, or commands on its input. */
    shell(name, args, depth) {
        for (let i = 0; i < args.length; i++) {
            const { text } = args[i];
            if (/^--?(?:version|help)$/.test(text))
                return;
            if (hasFlag(text, 'c')) {
                const script = args.slice(i + 1).find((arg) => !arg.text.startsWith('-'));
                if (script) {
                    this.textFrom(script.text, depth);
                    this.nested(script.text, false, depth);
                }
                return;
            }
            if (text === '-' || hasFlag(text, 's'))
                break;
            if (!/^[-+]./.test(text)) {
                this.runFile(args[i], 'sh', depth);
                return;
            }
            if (/^[-+][a-zA-Z]*[oO]$|^--(?:rcfile|init-file)$/.test(text))
                i++;
        }
        this.takesOrders(name, (text) => this.nested(text, false, depth));
    }
    powershell(name, args, depth) {
        const orders = (text) => this.nested(text, true, depth);
        const flags = args.map(({ text }) => text.toLowerCase().replace(/^\/(?=[a-z]+$)/, '-'));
        const rest = (at) => args.slice(at).map((arg) => arg.text).join(' ');
        let told = false;
        for (let i = 0; i < args.length && !told; i++) {
            const flag = flags[i];
            told = true;
            if (/^-c(?:ommand)?$/.test(flag) && args[i + 1] && args[i + 1].text !== '-')
                this.nested(rest(i + 1), true, depth);
            else if (/^-f(?:ile)?$/.test(flag) && args[i + 1])
                this.runFile(args[i + 1], 'powershell', depth);
            else if (/^-e(?:c|nc|ncodedcommand)?$/.test(flag))
                this.cannotName('what the encoded command does');
            else if (/^(?:-version|-v|-help|-\?|-h|--version|--help)$/.test(flag))
                break;
            else if (!flag.startsWith('-')) { // a script file, or the command itself
                if (flag.endsWith('.ps1'))
                    this.runFile(args[i], 'powershell', depth);
                else
                    this.nested(rest(i), true, depth);
            }
            else {
                told = false;
                if (POWERSHELL_VALUES.test(flag))
                    i++;
            }
        }
        if (!told || (flags.includes('-noexit') && !this.fed))
            this.takesOrders(name, orders);
    }
    /** su -c COMMAND, script -c COMMAND FILE, and script FILE COMMAND on a Mac. */
    session(name, args, depth) {
        const { operands: all, flags } = operandsOf(args, ['-c', '--command', '-s', '--shell', '-g', '-G', '-T', '-E', '-I', '-O', '-B', '-m']);
        const at = args.findIndex(({ text }, i) => i < args.length - 1 && /^-[a-z]*c$/.test(text));
        const text = at >= 0 ? args[at + 1] : flags.get('--command');
        const operands = all.filter((operand) => operand !== text);
        const file = name === 'script' ? operands[0] : undefined;
        if (file)
            this.write(file);
        if (text)
            this.nested(text.text, false, depth);
        else if (file && operands.length > 1)
            this.command(args.slice(args.indexOf(file) + 1), false, depth + 1);
        else if (!args.some((arg) => ['--version', '--help', '-V', '-h'].includes(arg.text))) {
            this.takesOrders(name, (typed) => this.nested(typed, false, depth));
        }
    }
    /** python, node, perl, ruby ... with a program, a file or neither. */
    interpreter(name, language, all, depth) {
        const project = name === 'deno' || name === 'bun';
        if (project && all[0]?.text === 'test') { // without a file it runs the tests of the project
            for (const word of operandsOf(all.slice(1)).operands)
                this.runFile(word, language, depth);
            return;
        }
        if (name === 'bun' && !all.length)
            return; // it explains itself
        let args = project && ['run', 'repl'].includes(all[0]?.text ?? '') ? all.slice(1) : all;
        const texts = [];
        let script = null;
        let at = 0;
        if (name === 'deno' && args[0]?.text === 'eval') {
            texts.push(args.slice(1).map(({ text }) => text).filter((text) => !text.startsWith('-')).join(' '));
            args = [];
        }
        while (at < args.length) {
            const { text } = args[at];
            const inline = inlineFlag(language).exec(text);
            if (inline) {
                texts.push(inline[1] || (args[at + 1]?.text ?? ''));
                at += inline[1] ? 1 : 2;
                if (language === 'python')
                    break;
            }
            else if (!text.startsWith('-') || text === '-') {
                script = args[at];
                break;
            }
            else {
                if (language === 'python' && text.startsWith('-m')) {
                    const started = text.slice(2) || (args[at + 1]?.text ?? '');
                    const file = started.split('.').join('/');
                    for (const path of [`${file}.py`, `${file}/__main__.py`])
                        this.runFile(plain(path), language, depth);
                    this.other(started, args.slice(at + 1), depth); // `python -m pytest a_test.py` runs what it is given
                    return;
                }
                if (language === 'node' && ['--test', '--v8-options', '--completion-bash'].includes(text)) {
                    args.slice(at + 1).forEach((word) => this.runFile(word, language, depth));
                    return;
                }
                at += takesValue(language, text) ? 2 : 1;
            }
        }
        const orders = (text) => this.code(text, language, depth);
        if (name === 'perl')
            this.inPlace(name, args);
        if (texts.length)
            this.code(texts.join('\n'), language, depth);
        else if (script && script.text !== '-')
            this.runFile(script, language, depth);
        const says = (pattern) => args.some(({ text }) => pattern.test(text));
        if (says(language === 'php' ? /^(?:--?version|--?help|-h|-V)$/ : /^(?:--?version|--?help(?:-[a-z]+)*|-h|-VV?)$/) || (language !== 'python' && says(/^-v$/))
            || (language === 'php' && says(/^(?:-m|-i|--ini)$/)))
            return;
        if (!texts.length && (!script || script.text === '-'))
            this.takesOrders(name, orders);
        else if (!this.fed && (language === 'python' || language === 'node')
            && args.slice(0, at).some(({ text }) => hasFlag(text, 'i') || text === '--interactive'))
            this.takesOrders(name, orders);
    }
    /** awk 'PROGRAM' files. `print > "x"` writes, `print | "cmd"` runs cmd. */
    awk(args, depth) {
        const { operands, flags } = operandsOf(args, ['-F', '-v', '-f', '-i', '--field-separator', '--assign', '--file', '--include']);
        const values = new Map();
        args.forEach(({ text }, i) => {
            const glued = /^(?:-v|--assign=)([\s\S]+)$/.exec(text)?.[1];
            const assigned = ASSIGNMENT.exec(glued ?? (text === '-v' || text === '--assign' ? args[i + 1]?.text ?? '' : ''));
            if (assigned)
                values.set(assigned[1], assigned[2]);
        });
        const script = flags.get('-f') || flags.get('--file');
        const texts = script ? this.fullPaths(this.expand(script.text)).map((path) => this.textOf(path)) : operands.slice(0, 1).map(({ text }) => text);
        for (const text of texts) {
            if (!text)
                continue;
            this.checkLength(text);
            const { names, commands, unsure } = awkWrites(text, values);
            names.forEach((name) => this.write(plain(name)));
            commands.forEach((command) => this.nested(command, false, depth));
            if (unsure)
                this.cannotName('every file the awk program writes');
        }
        if (flags.get('-i')?.text === 'inplace' || flags.get('--include')?.text === 'inplace') {
            operands.slice(script ? 0 : 1).forEach((operand) => this.write(operand));
        }
    }
    allOperands(name, args) {
        const { operands, flags } = operandsOf(args, ALL_OPERANDS[name]);
        const has = (letters, ...long) => [...flags.keys()].some((flag) => hasFlag(flag, letters) || long.includes(flag));
        if (PACKERS.has(name) && has('clt', '--stdout', '--list', '--test'))
            return;
        const keeps = PACKERS.has(name) && has('k', '--keep');
        const whole = name === 'rmdir' || name === 'rimraf' || (name === 'rm' && has('rR', '--recursive'));
        for (const operand of operands) {
            if (!keeps && !((name === 'del' || name === 'erase') && /^\/[a-zA-Z]$/.test(operand.text)))
                this.write(operand, whole);
            if (!PACKERS.has(name))
                continue;
            const unpacked = operand.text.replace(/\.(?:gz|bz2|xz)$/, ''); // gunzip x.gz writes x
            this.write(plain(unpacked !== operand.text ? unpacked : `${operand.text}.gz`));
        }
    }
    /** tar -cf OUT files, tar czf OUT files. What x unpacks has no name here. */
    tar(args) {
        const letters = args.map(({ text }, i) => ((i === 0 && !text.startsWith('--')) || /^-[a-zA-Z]+$/.test(text) ? text.replace(/^-+/, '') : '')).join('');
        const has = (...flags) => args.some(({ text }) => flags.includes(text));
        if (args.length && (letters.includes('x') || has('--extract', '--get')))
            this.cannotName('the files tar unpacks');
        else if (/[cru]/.test(letters) || has('--create', '--append', '--update')) {
            args.forEach(({ text }, i) => {
                const glued = /^--file=([\s\S]+)$/.exec(text);
                if (glued)
                    this.write(plain(glued[1]));
                else if (args[i + 1] && (text === '--file' || /^-[a-zA-Z]*f$/.test(text) || (i === 0 && text.includes('f') && /^[a-zA-Z]+$/.test(text))))
                    this.write(args[i + 1]);
            });
        }
    }
    /** find ROOTS [-name PATTERN] -delete | -exec COMMAND {} ; */
    find(args, powershell, depth) {
        const first = args.findIndex(({ text }) => text.startsWith('-') || text === '(' || text === '!');
        const at = first < 0 ? args.length : first;
        const roots = at > 0 ? args.slice(0, at) : [plain('.')];
        const tests = args.slice(at);
        const after = (...flags) => tests.slice(1).filter((_, i) => flags.includes(tests[i].text));
        after('-fprint', '-fprint0', '-fprintf', '-fls').forEach((word) => this.write(word));
        const names = after('-name', '-iname').map((word) => word.text);
        const spelled = after('-path', '-wholename', '-ipath');
        const action = tests.findIndex(({ text }) => /^-(?:exec|ok)(?:dir)?$/.test(text));
        let command = null;
        if (!tests.some(({ text }) => text === '-delete')) {
            if (action < 0)
                return;
            command = tests.slice(action + 1);
            const end = command.findIndex(({ text }) => text === ';' || text === '+');
            if (end >= 0)
                command = command.slice(0, end);
            const program = command[0] ? this.program(command[0]) : '';
            if (command[0]?.text.includes('/'))
                this.runFile(command[0], '', depth);
            // Any other program only reads: no need to look for the files.
            if (!(WRITERS.has(program) || SHELLS.has(program) || own(WRAPPERS, program) || AWK_PROGRAMS.has(program) || interpreterLanguage(program)))
                return;
        }
        const found = [];
        for (const root of roots) {
            for (const name of this.names(root)) {
                for (const write of this.resolve(name)) {
                    const path = write.dir ? join(write.dir, write.path) : write.path;
                    const below = this.below(path, names);
                    for (const each of below.length ? below : [join(path, names.length === 1 ? names[0] : sep)]) {
                        this.makes(each.length);
                        found.push(each);
                    }
                    this.checkTime();
                }
            }
        }
        if (!command) {
            spelled.forEach((word) => this.write(word));
            found.forEach((path) => this.add({ path }));
            return;
        }
        // One call with every file it finds now, in place of one call each.
        const before = this.found.length;
        const shell = SHELLS.has(this.program(command[0]));
        const files = [...spelled, ...found.map(plain)];
        let named = 0;
        const handed = command.slice(1).flatMap((word) => {
            if (word.text === '{}') {
                named += files.length;
                if (named > MAX_NAMES * 10)
                    throw new TooMuch(`it names more than ${MAX_NAMES * 10} files`);
                this.makes(0, files.length);
                return files;
            }
            return word.text.includes('{}') && !shell ? found.map((each) => plain(this.swap(word.text, '{}', each))) : [word];
        });
        this.fed = true;
        this.input = null;
        this.command([command[0], ...handed], powershell, depth + 1);
        if (this.found.length > before || shell)
            this.cannotName(`the files find hands to ${command[0].text.slice(0, 40)}`);
    }
    changeFolder(to) {
        const target = to ? this.expand(to.text) : this.home;
        const here = this.dirs;
        if (target === '-') {
            this.dirs = this.previous;
            this.previous = here;
            return;
        }
        this.previous = here;
        if (/[$`]/.test(target)) {
            // Unknown folder: later relative names stand on their own.
            this.cannotName(`the folder ${target.slice(0, 60)}`);
            this.dirs = [];
            return;
        }
        const moved = this.resolve(target).map(({ path, dir }) => (dir ? dir + sep + path : path));
        // A `cd` that fails leaves the shell where it was, so keep both places
        // unless the folder is there now.
        const stay = moved.every((path) => isAbsolute(path) && isFolder(path)) ? [] : here;
        this.dirs = [...new Set([...moved, ...stay])].slice(0, MAX_DIRS);
        if (this.dirs.some((dir) => dir.length > MAX_VALUE * 4))
            throw new TooMuch('the name of its folder grows too long');
    }
    toDestination(name, args) {
        const folderFlags = TAKES_FOLDER_FLAG.has(name) ? ['-t', '--target-directory'] : [];
        const { operands, flags } = operandsOf(args, [...TO_DESTINATION[name], ...folderFlags]);
        const folder = flags.get('-t') || flags.get('--target-directory') || null;
        if (name === 'install' && (flags.has('-d') || flags.has('--directory')))
            return;
        if (!folder && operands.length === 1 && name === 'ln') {
            this.write(plain(lastPart(withoutEnd(this.expand(operands[0].text)))));
            return;
        }
        if (!folder && operands.length < 2)
            return;
        const sources = folder ? operands : operands.slice(0, -1);
        const destination = folder ?? operands[operands.length - 1];
        if ((name === 'rsync' || name === 'scp') && /^[^/\\]{2,}:/.test(destination.text))
            return; // another machine
        this.write(destination);
        const text = this.expand(destination.text);
        const into = folder || sources.length > 1 || /[\\/]$/.test(text) || this.onDisk(text, isFolder);
        if (into)
            this.write(plain(`${withoutEnd(text)}/`));
        for (const source of sources) {
            if (into) {
                for (const each of this.names(source))
                    this.write(plain(join(text, lastPart(withoutEnd(each)))));
            }
            if (REMOVES_SOURCE.has(name))
                this.write(source, true);
        }
    }
    inPlace(name, args) {
        if (!args.some(({ text }) => IN_PLACE[name].test(text)))
            return;
        const parsed = operandsOf(args, name === 'perl' ? ['-e', '-f', '-E'] : ['-e', '-f', '--expression', '--file']);
        const operands = parsed.operands.filter(({ text }) => text); // BSD: sed -i '' script file
        // `perl -pie code file` is a backup suffix, not a script flag.
        const hasScript = [...parsed.flags.keys()].some((flag) => (name === 'perl' ? /^-[eE]$/ : /^(?:-e|-f|--expression|--file)$/).test(flag));
        (hasScript ? operands : operands.slice(1)).forEach((operand) => this.write(operand));
    }
    /** curl -o FILE, curl -O URL, wget -O FILE, wget URL, glued or not. */
    download(name, args) {
        const curl = name === 'curl';
        const letter = curl ? 'o' : 'O';
        const { operands, flags } = operandsOf(args, curl
            ? ['-o', '--output', '--output-dir', '-H', '-d', '--data', '-X', '-u', '-A', '-e', '-b', '-F', '-T']
            : ['-O', '--output-document', '-P', '--directory-prefix', '--header', '--post-data']);
        const named = [`-${letter}`, '--output', '--output-document'].map((flag) => flags.get(flag)).filter((word) => Boolean(word));
        args.forEach(({ text }, i) => {
            const glued = text === `-${letter}` || text.startsWith('--') ? null : GLUED_NAME[name].exec(text);
            if (glued)
                named.push(plain(glued[1] || args[i + 1]?.text || ''));
        });
        const folder = (curl ? flags.get('--output-dir') : flags.get('-P') || flags.get('--directory-prefix')) || null;
        const save = (word) => this.write(folder && word.text !== '-' ? plain(join(this.expand(folder.text), word.text)) : word);
        named.forEach(save);
        const byUrl = curl ? args.some(({ text }) => /^-[A-Za-z]*O|^--remote-name/.test(text)) : named.length === 0;
        if (!byUrl || args.some(({ text }) => text === '--spider'))
            return;
        for (const { text } of operands) {
            const file = withoutEnd(text.split(/[?#]/, 1)[0], '/').split('/').pop();
            if (file)
                save(plain(file));
        }
    }
    git(all) {
        const saved = this.dirs;
        let at = 0;
        for (; all[at]?.text.startsWith('-'); at++) {
            const flag = all[at].text;
            if (flag === '-C' && all[at + 1])
                this.changeFolder(all[at + 1]);
            if (['-C', '-c', '--git-dir', '--work-tree'].includes(flag))
                at++;
        }
        const rest = all.slice(at + 1);
        const { operands, flags } = operandsOf(rest, ['-s', '--source', '-b', '-B', '--orphan']);
        const has = (...names) => names.some((name) => flags.has(name));
        const end = rest.findIndex(({ text }) => text === '--');
        let paths = [];
        switch (all[at]?.text) {
            case 'rm':
                if (!has('--cached'))
                    operands.forEach((operand) => this.write(operand, true));
                break;
            case 'restore':
                if (!has('--staged', '-S') || has('--worktree', '-W'))
                    paths = operands;
                break;
            case 'mv':
                this.toDestination('mv', rest);
                break;
            case 'checkout':
                if (has('-b', '-B', '--orphan'))
                    break;
                if (end >= 0)
                    paths = rest.slice(end + 1);
                else if (operands.length > 1)
                    paths = operands.slice(1); // git checkout HEAD~1 file
                // One word is a branch, unless a file has that name.
                else
                    paths = operands.filter(({ text }) => this.onDisk(this.expand(text), (path) => existsSync(path) && !isFolder(path)));
                break;
            case 'clean':
                if (!has('-n', '--dry-run'))
                    this.cannotName('the untracked files git clean deletes');
                break;
            case 'reset':
                if (has('--hard'))
                    this.cannotName('the files git reset changes');
                break;
            case 'apply':
                this.cannotName('the files git apply changes');
        }
        paths.forEach((path) => this.write(path));
        this.dirs = saved;
    }
    cmdlet(name, args) {
        const [parameters, positional] = CMDLETS[name];
        const operands = [];
        const named = new Map();
        for (let i = 0; i < args.length; i++) {
            const { text } = args[i];
            if (!text.startsWith('-') || text.length < 2)
                operands.push(args[i]);
            else {
                const key = withoutEnd(text.slice(1), ':').toLowerCase();
                if (!CMDLET_SWITCHES.has(key) && args[i + 1])
                    named.set(key, args[++i]);
            }
        }
        // PowerShell accepts any unambiguous start of a parameter name.
        let chosen = [...named].filter(([key]) => parameters.some((p) => p.startsWith(key))).map(([, word]) => word);
        if (name === 'new-item' && named.has('path') && named.has('name')) {
            chosen = [plain(join(named.get('path').text, named.get('name').text))];
        }
        // The first positional argument of a copy is read, unless -Path named it.
        const from = name === 'copy-item' && !named.has('path') && !named.has('literalpath') ? 1 : 0;
        const whole = name === 'remove-item' || name === 'move-item';
        for (const word of [...chosen, ...operands.slice(from, positional)]) {
            if (word.text.includes(','))
                word.text.split(',').forEach((part) => this.write(plain(part.trim()), whole));
            else
                this.write(word, whole);
        }
    }
}
/**
 * Every file a shell command writes, moves or deletes, in every part of a
 * chain or pipe, including commands inside `$( )`, `bash -c "..."`, a here
 * document fed to a shell or an interpreter, and a script that the session
 * wrote. `dirs` are the absolute folders it may start in.
 */
export function shellWrites(command, dirs, powershell = process.platform === 'win32', scriptText) {
    return collect(dirs, scriptText, (reader) => {
        if (command.length > MAX_COMMAND)
            throw new TooMuch(TOO_LONG);
        reader.read(command, powershell);
    });
}
/** The same for a tool that only has names for its arguments: see tool-arguments.ts. */
export function argumentWrites(toolName, params, dirs, scriptText) {
    return collect(dirs, scriptText, (reader) => reader.follow(readArguments(toolName, params)));
}
function collect(dirs, scriptText, read) {
    const reader = new ShellReader(dirs, scriptText);
    let refused = null;
    try {
        read(reader);
    }
    catch (err) {
        // Anything else, a stack overflow included, also means "not checked".
        refused = err instanceof TooMuch ? err.message : 'it is too complex to read';
    }
    return { writes: reader.found, unresolved: reader.unresolved, refused };
}
// OpenClaw wants `*** Add File: `. Reading more spellings than the program
// accepts costs nothing; a header it takes and we miss is a write no policy saw.
const PATCH_HEADER = /^\*\*\*\s*(?:(?:Add|Update|Delete)\s+File|Move\s+to):\s*(\S[\s\S]*)$/i;
const MOVE_FILE = /^\*\*\*\s*Move\s+File:\s*(\S[\s\S]*)$/i;
/**
 * Every file an `apply_patch` call touches: added, updated, deleted, and the
 * new name of a moved file. A line of patch content starts with `+` or `-`, so
 * it is never read as a header. A context line that quotes a header is, which
 * can only make the check stricter.
 */
export function patchPaths(params) {
    const paths = [];
    for (const value of Object.values(params ?? {})) {
        if (typeof value !== 'string')
            continue;
        for (const line of value.split(/\r?\n/)) {
            const header = line.trim();
            const named = PATCH_HEADER.exec(header)?.[1];
            if (named)
                paths.push(named);
            const moved = MOVE_FILE.exec(header)?.[1];
            const arrow = moved?.indexOf('->', 1) ?? -1;
            if (moved && arrow > 0 && arrow + 2 < moved.length)
                paths.push(moved.slice(0, arrow).trim(), moved.slice(arrow + 2).trim());
        }
    }
    return paths;
}
function expandHome(path) {
    const match = /^(?:~|\$HOME|\$\{HOME\})(?=$|[\\/])/.exec(path);
    return match ? homedir() + path.slice(match[0].length) : path;
}
/** The path forms OpenClaw's file tools accept, reduced to a plain path. */
function expandToolPath(path) {
    const plain = path.replace(/<\/arg_value>>*$/, '').replace(/^@/, '');
    if (!plain.startsWith('file://'))
        return expandHome(plain);
    try {
        return fileURLToPath(plain);
    }
    catch {
        return plain;
    }
}
/**
 * Follow every symbolic link in an absolute path. Unlike realpath this also
 * answers for a file that does not exist yet, which is the usual case for a
 * write, and for a link whose target does not exist yet.
 */
export function followLinks(path, known = new Map()) {
    const { root } = parse(path);
    const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf(sep)) + 1;
    if (cut <= root.length)
        return follow(root, path.slice(root.length));
    // Many files of one call lie in the same folder.
    const folder = path.slice(0, cut);
    const real = known.get(folder) ?? follow(root, folder.slice(root.length));
    known.set(folder, real);
    return follow(real, path.slice(cut));
}
function follow(start, path) {
    const splitter = sep === '\\' ? /[\\/]+/ : /\/+/;
    let at = start;
    const todo = path.split(splitter).reverse();
    let climbs = todo.includes('..');
    let hops = 0;
    while (todo.length) {
        // No system call takes a longer name, so no link is found from here on.
        if (at.length > MAX_PATH)
            return join(at, todo.reverse().join(sep));
        const part = todo.pop();
        if (!part || part === '.')
            continue;
        if (part === '..') {
            at = dirname(at);
            continue;
        }
        const here = join(at, part);
        let link;
        try {
            link = readlinkSync(here).replace(/^\\\\\?\\/, '');
        }
        catch (err) {
            at = here;
            // What does not exist holds no links.
            if (!climbs && err.code === 'ENOENT')
                return join(at, todo.reverse().join(sep));
            continue;
        }
        if (++hops > 40)
            return here;
        if (isAbsolute(link)) {
            at = parse(link).root;
            link = link.slice(at.length);
        }
        const parts = link.split(splitter);
        climbs ||= parts.includes('..');
        for (const each of parts.reverse())
            todo.push(each);
    }
    return at;
}
const sameFile = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
/**
 * Where a write really lands when the path goes through a symbolic link, or
 * null when it lands where it says. Same rule as `link_target` in
 * hooks/adapters/dashclaw_seam.py: a link above the working folder (macOS
 * `/tmp`) is not a detour by the agent.
 */
function linkTarget(named, base, known) {
    const real = followLinks(named, known);
    const full = resolve(named);
    const local = inside(full, base);
    const expected = local ? join(followLinks(resolve(base), known), local) : full;
    return sameFile(real, expected) ? null : real;
}
/** `path` seen from `base` when it lies inside it, else null. */
function inside(path, base) {
    const from = relative(resolve(base), path);
    return from && !/^\.\.(?:$|[\\/])/.test(from) && !isAbsolute(from) ? from : null;
}
/**
 * All the names under which a policy has to see the files of one call: as the
 * agent wrote them, relative to the working folder, as the plain absolute
 * path, and as the file a symbolic link leads to. `bases` are the folders a
 * relative path may start from.
 */
export function namesForPolicy(writes, bases) {
    const paths = new Set();
    const links = new Set();
    const known = new Map();
    const stopAt = Date.now() + MAX_MS;
    for (const { path, dir } of writes) {
        if (Date.now() > stopAt)
            return { paths: [...paths], links: [...links], refused: TOO_SLOW };
        // After a `cd` the word in the command is not a name in the workspace.
        if (dir === undefined)
            paths.add(path);
        // The reader has already opened up a name that comes from a command.
        const expanded = dir === undefined ? expandToolPath(path) : path;
        for (const base of isAbsolute(expanded) || dir ? bases.slice(0, 1) : bases) {
            // Joined as text, not normalized: after a link, ".." means the parent of
            // the link's target.
            const named = isAbsolute(expanded) ? expanded : (dir ?? base) + sep + expanded;
            const full = resolve(named);
            const local = inside(full, base);
            // A folder is listed as "x" and "x/": rules are written both ways.
            const end = /[\\/]$/.test(path) && !/[\\/]$/.test(full) ? sep : '';
            if (local)
                paths.add(local);
            paths.add(full);
            if (end && local)
                paths.add(local + end);
            if (end)
                paths.add(full + end);
            if (/[*?]/.test(expanded))
                continue;
            const real = linkTarget(named, base, known);
            if (real) {
                paths.add(real);
                links.add(real);
            }
        }
    }
    return { paths: [...paths], links: [...links] };
}
