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
 * This is a reader, not a shell. A write that happens inside a program (a
 * script, `python -c`, `tar x`) is not visible here, so a path rule is one
 * layer and not a sandbox. A write it sees but cannot name (`xargs rm`, an
 * unknown variable) is reported in `unresolved`.
 *
 * The command is hostile input: every loop has a limit, and reaching one sets
 * `refused`, which the plugin treats as a block.
 */
import { existsSync, lstatSync, readdirSync, readlinkSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
const MAX_NAMES = 2000;
const MAX_COMMAND = 200_000;
const MAX_MS = 4000;
const MAX_DEPTH = 6;
const MAX_VALUE = 4096;
const MAX_LISTED = 500;
const MAX_DIRS = 4;
const TOO_SLOW = 'it takes too long to read';
// Folders a build recreates. Listing what is in them would drown the rest.
const SKIP_FOLDERS = new Set(['node_modules', '.git', '.next', 'dist', 'build', 'out', 'target', '__pycache__', '.venv', 'venv', 'coverage', '.turbo', '.cache']);
/** The command is larger than this reader is willing to follow. */
class TooMuch extends Error {
}
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash']);
const POWERSHELLS = new Set(['powershell', 'pwsh']);
const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{', '}', 'fi', 'done', 'esac']);
const FOLDER_COMMANDS = new Set(['cd', 'pushd', 'chdir', 'set-location', 'sl', 'push-location']);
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
    strace: ['-e', '-o', '-p', '-s'],
    rtk: [],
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
const CMDLET_SWITCHES = new Set(['force', 'recurse', 'append', 'nonewline', 'passthru', 'confirm', 'whatif', 'verbose', 'noclobber', 'notypeinformation']);
const ASSIGNMENT = /^([A-Za-z_]\w*)=([\s\S]*)$/;
const PS_ASSIGNMENT = /^\$([A-Za-z_]\w*)(?:=([\s\S]*))?$/;
const ANSI_C = /\$'((?:[^'\\]|\\[\s\S])*)'/y;
const ANSI_C_ESCAPE = /\\(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8})|([0-7]{1,3})|([\s\S]))/g;
const ANSI_C_LETTERS = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', f: '\f', v: '\v' };
const HEREDOC = /<<-?[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([^\s;&|<>()'"]+))/y;
const BRACES = /\{([^{}]*,[^{}]*)\}/;
const SLASH = /[\\/]/;
// Writing to these stores nothing, so they are not files a rule could protect.
const NOT_A_FILE = /^(?:\/dev\/(?:null|stdout|stderr|stdin|tty|fd\/.*)|nul|\$null|-|\d+-?)$/i;
const own = (table, key) => Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
/**
 * Index of the parenthesis that closes the one at `open`, or the text end.
 * Knows quotes and here documents: `$(cat <<'EOF' ... don't ... EOF)` is how
 * agents write a commit message, and the apostrophe is only text.
 */
function closingParen(text, open) {
    let depth = 0;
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
        else if (ch === '"' || ch === "'")
            quote = ch;
        else if (ch === '<' && text[i + 1] === '<') {
            if (text[i + 2] === '<') {
                i += 2;
                continue;
            }
            HEREDOC.lastIndex = i;
            const found = HEREDOC.exec(text);
            if (found) {
                markers.push(found[1] ?? found[2] ?? found[3] ?? '');
                i = HEREDOC.lastIndex - 1;
            }
        }
        else if (ch === '\n' && markers.length) {
            let at = i;
            for (const marker of markers)
                at = hereDocument(text, at, (line) => line.trim() === marker).end;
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
    const end = closingParen(near, 0);
    return near[end] === ')' && near[end - 1] === ')' ? open + end : -1;
}
function isFolder(path) {
    try {
        return statSync(path).isDirectory();
    }
    catch {
        return false;
    }
}
/** A shell pattern for one file name, as a regular expression. */
function patternOf(glob) {
    try {
        return new RegExp(`^${glob.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*+/g, '.*').replace(/\?/g, '.').replace(/\[!/g, '[^')}$`, 's');
    }
    catch {
        return /^$/;
    }
}
/** Files on disk that an absolute shell pattern matches, one more than the limit at most. */
function globMatches(pattern) {
    const root = parse(pattern).root;
    let found = [root];
    for (const part of pattern.slice(root.length).split(sep === '\\' ? /[\\/]+/ : /\/+/)) {
        if (!part)
            continue;
        if (!/[*?[]/.test(part)) {
            found = found.map((dir) => join(dir, part)).filter((path) => existsSync(path));
            continue;
        }
        const test = patternOf(part);
        const next = [];
        for (const dir of found) {
            if (next.length > MAX_LISTED)
                break;
            try {
                for (const name of readdirSync(dir)) {
                    if (test.test(name) && (part.startsWith('.') || !name.startsWith('.')))
                        next.push(join(dir, name));
                }
            }
            catch { /* not a folder, or not ours to read */ }
        }
        found = next;
    }
    return found.slice(0, MAX_LISTED + 1);
}
const plain = (text) => ({ text, quoted: false });
/** Operands of a command, and its flags with their values. */
function operandsOf(args, valueFlags = []) {
    const operands = [];
    const flags = new Map();
    for (let i = 0; i < args.length; i++) {
        const { text } = args[i];
        if (text === '--') {
            operands.push(...args.slice(i + 1));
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
    found = [];
    unresolved = [];
    seen = new Set();
    /** Folders the next command may run in. Empty or relative when that is not known. */
    dirs;
    previous = [];
    pushed = [];
    home = homedir();
    vars = new Map();
    loops = new Map();
    /** A shell ran on this line, so a here document on it may be commands. */
    shellOnLine = false;
    stopAt = Date.now() + MAX_MS;
    constructor(dirs) {
        this.dirs = dirs;
        this.vars.set('HOME', this.home);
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
    add(write) {
        const key = `${write.dir ?? ''}\0${write.path}`;
        if (this.seen.has(key))
            return;
        if (this.found.length >= MAX_NAMES)
            throw new TooMuch(`it writes more than ${MAX_NAMES} files`);
        this.checkTime();
        this.seen.add(key);
        this.found.push(write);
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
    expand(text) {
        let full = text;
        if (text.includes('$')) {
            full = text.replace(/\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g, (all, a, b) => this.vars.get(a ?? b) ?? all);
            if (full.length > MAX_VALUE * 4 && full.length > text.length)
                throw new TooMuch('a variable in it grows too long');
        }
        return /^~(?=$|[\\/])/.test(full) ? this.home + full.slice(1) : full;
    }
    /** The file names one word stands for, before the shell opens them. */
    names(word) {
        let words = [word.text];
        for (const [name, values] of this.loops) { // for f in a b; do echo x > $f
            if (!words.some((w) => w.includes(`$${name}`) || w.includes(`\${${name}}`)))
                continue;
            this.checkCount(words.length * values.length);
            words = words.flatMap((w) => values.map((v) => w.split(`\${${name}}`).join(v).split(`$${name}`).join(v)));
        }
        const names = words.map((w) => this.expand(w));
        if (word.quoted)
            return names;
        const finished = [];
        const waiting = names.reverse();
        while (waiting.length) {
            const name = waiting.pop();
            const match = BRACES.exec(name);
            if (!match) {
                finished.push(name);
                continue;
            }
            const parts = match[1].split(',');
            this.checkCount(finished.length + waiting.length + parts.length);
            this.checkTime();
            const after = name.slice(match.index + match[0].length);
            for (const part of parts.reverse())
                waiting.push(name.slice(0, match.index) + part + after);
        }
        return finished;
    }
    /** What a pattern stands for right now. Never the whole of a huge folder. */
    matches(write) {
        const pattern = write.dir ? join(write.dir, write.path) : write.path;
        if (!isAbsolute(pattern))
            return [];
        const found = globMatches(pattern);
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
        const top = root.replace(/(?<=.)[\\/]+$/, '');
        if (!isAbsolute(top) || SKIP_FOLDERS.has(top.split(SLASH).pop()))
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
        for (let folder = folders.shift(); folder; folder = folders.shift()) {
            let entries;
            try {
                entries = readdirSync(folder, { withFileTypes: true });
            }
            catch {
                continue;
            }
            for (const entry of entries) {
                if (entry.isDirectory()) {
                    if (SKIP_FOLDERS.has(entry.name))
                        continue;
                    folders.push(join(folder, entry.name));
                }
                seen++;
                if (!tests.length || tests.some((test) => test.test(entry.name)))
                    found.push(join(folder, entry.name));
            }
            if (seen > MAX_LISTED * 20 || found.length > MAX_LISTED || Date.now() > this.stopAt) {
                this.cannotName(`${root} holds more files than can be listed`);
                break;
            }
        }
        return found.slice(0, MAX_LISTED);
    }
    resolve(name) {
        if (isAbsolute(name) || /^[A-Za-z]:[\\/]/.test(name) || this.dirs.length === 0)
            return [{ path: name }];
        // Below an unknown folder only the rest of the path is known.
        return this.dirs.map((dir) => (isAbsolute(dir) ? { path: name, dir } : { path: dir + sep + name }));
    }
    /** Whether any file `name` may stand for passes a test. */
    onDisk(name, test) {
        return this.resolve(name).map(({ path, dir }) => (dir ? join(dir, path) : path)).some((path) => isAbsolute(path) && test(path));
    }
    // Text.
    /** Read a script that cannot move the folder of the commands around it. */
    nested(text, powershell, depth) {
        const saved = this.place();
        this.read(text, powershell, depth + 1);
        this.goBack(saved);
    }
    place() {
        return { dirs: this.dirs, pushed: [...this.pushed] };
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
    read(text, powershell, depth = 0) {
        if (!text)
            return;
        if (depth > MAX_DEPTH)
            throw new TooMuch('its commands are nested too deep');
        const escape = powershell ? '`' : '\\';
        const outside = [];
        const heredocs = [];
        let words = [];
        let word = '';
        let inWord = false;
        let quoted = false;
        // What the next word is: an argument, the file of a `>`, the file of a `<`,
        // or the end marker of a here document.
        let expect = 'arg';
        let stripTabs = false;
        let openQuote = false;
        // Only as the command itself: in `echo [[ > f` it is a plain argument.
        const comparing = () => words.find((w) => !KEYWORDS.has(w.text))?.text === '[[' && !words.some((w) => w.text === ']]');
        const endWord = () => {
            if (!inWord)
                return;
            const done = { text: word, quoted };
            const kind = expect;
            expect = 'arg';
            word = '';
            inWord = false;
            quoted = false;
            if (kind === 'arg')
                words.push(done);
            else if (kind === 'heredoc')
                heredocs.push({ delimiter: done.text, stripTabs, literal: done.quoted });
            // `[[ a > b ]]` compares. `2>&1` and `>&-` name a descriptor.
            else if (kind !== 'read' && !comparing() && !(kind === 'dup' && /^\d*-?$/.test(done.text)))
                this.write(done);
        };
        const endCommand = () => {
            endWord();
            expect = 'arg';
            const done = words;
            words = [];
            this.command(done, powershell, depth);
        };
        /** Read the bodies of the here documents opened on the line that ends at `i`. */
        const readHeredocs = (i) => {
            let at = i;
            for (const doc of heredocs.splice(0)) {
                const { body, end } = hereDocument(text, at, (line) => (doc.stripTabs ? line.replace(/^\t+/, '') : line).replace(/\r$/, '') === doc.delimiter);
                at = end;
                if (this.shellOnLine)
                    this.nested(body, false, depth);
                else if (!doc.literal)
                    this.substitutions(body, false, depth);
            }
            return at;
        };
        for (let i = 0; i < text.length; i++) {
            if ((i & 255) === 0)
                this.checkTime();
            const ch = text[i];
            const next = text[i + 1];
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
                ANSI_C.lastIndex = i;
                const found = ANSI_C.exec(text);
                openQuote ||= !found;
                const body = found ? found[1] : text.slice(i + 2);
                word += body.replace(ANSI_C_ESCAPE, (_all, x, u, U, octal, one) => {
                    const code = parseInt(x ?? u ?? U ?? octal, octal ? 8 : 16);
                    return one === undefined ? String.fromCodePoint(Math.min(code, 0x10ffff)) : ANSI_C_LETTERS[one] ?? one;
                });
                inWord = quoted = true;
                i += body.length + 2;
            }
            else if (ch === '$' && !powershell && next === '"') {
                // $"..." is a translated string; the dollar is not in the word.
            }
            else if ((ch === '$' || ch === '<' || ch === '>') && next === '(') {
                const end = this.substitution(text, i, powershell, depth);
                if (ch === '$')
                    word += text.slice(i, end + 1);
                else {
                    // A process substitution is a pipe, not a file of the command around it.
                    endWord();
                    word = '/dev/null';
                }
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
                endWord();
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
                endWord();
                if (next === '>') {
                    expect = 'write';
                    i++;
                }
                else if (next === '<' && text[i + 2] === '<') {
                    expect = 'read';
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
                    expect = 'read';
                    if (next === '&')
                        i++;
                }
            }
            else if (ch === '\n') {
                endCommand();
                i = readHeredocs(i);
                this.shellOnLine = false;
            }
            else if (ch === ';' || ch === '|' || ch === '&')
                endCommand();
            else if (ch === '(') {
                const sum = inWord ? -1 : arithmeticEnd(text, i);
                if (sum >= 0) { // (( a > b )) compares, it does not write
                    this.substitutions(text.slice(i + 2, sum - 1), powershell, depth);
                    i = sum;
                    continue;
                }
                endCommand();
                outside.push(this.place());
            }
            else if (ch === ')') {
                endCommand();
                const place = outside.pop();
                if (place)
                    this.goBack(place);
            }
            else if (/\s/.test(ch))
                endWord();
            else if (ch === '#' && !inWord) {
                const eol = text.indexOf('\n', i);
                i = eol < 0 ? text.length : eol - 1;
            }
            else {
                word += ch;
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
    // Commands.
    program(word) {
        return this.expand(word.text).split(SLASH).pop().toLowerCase().replace(/\.(?:exe|cmd)$/, '');
    }
    command(all, powershell, depth) {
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
            const name = this.program(all[at]);
            const valueFlags = own(WRAPPERS, name);
            if (!valueFlags) {
                this.run(name, rest().slice(1), powershell, depth);
                return;
            }
            at++;
            while (all[at] && (all[at].text.startsWith('-') || (name === 'env' && ASSIGNMENT.test(all[at].text)))) {
                at += valueFlags.includes(all[at].text) ? 2 : 1;
            }
            if (name === 'timeout')
                at++;
            if (name === 'xargs' && all[at]) {
                const before = this.found.length;
                const program = this.program(all[at]);
                this.run(program, rest().slice(1), powershell, depth);
                if (this.found.length > before || WRITERS.has(program))
                    this.cannotName(`the files xargs hands to ${program.slice(0, 40)}`);
                return;
            }
        }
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
                this.pushed.push(this.dirs);
            this.changeFolder(args.find(({ text }) => !(text.startsWith('-') && text.length > 1) && text.toLowerCase() !== '/d'));
        }
        else if (name === 'popd' || name === 'pop-location')
            this.dirs = this.pushed.pop() ?? this.dirs;
        else if (name === 'eval' || name === 'iex' || name === 'invoke-expression') {
            this.read(args.map((arg) => this.expand(arg.text)).join(' '), powershell, depth + 1);
        }
        else if (SHELLS.has(name)) {
            this.shellOnLine = true;
            const at = args.findIndex(({ text }) => /^-[a-z]*c[a-z]*$/.test(text));
            const script = at < 0 ? undefined : args.slice(at + 1).find(({ text }) => !text.startsWith('-'));
            if (script)
                this.nested(script.text, false, depth);
        }
        else if (POWERSHELLS.has(name)) {
            const at = args.findIndex(({ text }) => /^-c(?:ommand)?$/i.test(text));
            if (at >= 0)
                this.nested(args.slice(at + 1).map((arg) => arg.text).join(' '), true, depth);
        }
        else if (name === 'cmd') {
            const at = args.findIndex(({ text }) => /^\/{1,2}[ck]$/i.test(text));
            if (at >= 0)
                this.nested(args.slice(at + 1).map((arg) => arg.text).join(' '), false, depth);
        }
        else if (own(CMDLETS, cmdlet))
            this.cmdlet(cmdlet, args);
        else if (own(ALL_OPERANDS, name)) {
            const { operands, flags } = operandsOf(args, ALL_OPERANDS[name]);
            const whole = name === 'rmdir' || (name === 'rm' && [...flags.keys()].some((flag) => /^(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)$/.test(flag)));
            operands
                .filter(({ text }) => !((name === 'del' || name === 'erase') && /^\/[a-zA-Z]$/.test(text)))
                .forEach((operand) => this.write(operand, whole));
        }
        else if (own(TO_DESTINATION, name))
            this.toDestination(name, args);
        else if (name === 'sed' || name === 'perl')
            this.inPlace(name, args);
        else if (name === 'dd') {
            args.filter(({ text }) => text.startsWith('of=')).forEach(({ text }) => this.write(plain(text.slice(3))));
        }
        else if (name === 'find')
            this.find(args);
        else if (name === 'curl' || name === 'wget')
            this.download(name, args);
        else if (name === 'git')
            this.git(args);
    }
    /** find ROOTS [-name PATTERN] -delete | -exec COMMAND {} ; */
    find(args) {
        const first = args.findIndex(({ text }) => text.startsWith('-') || text === '(' || text === '!');
        const at = first < 0 ? args.length : first;
        const roots = at > 0 ? args.slice(0, at) : [plain('.')];
        const tests = args.slice(at).map((arg) => arg.text);
        const names = tests.slice(1).filter((_, i) => tests[i] === '-name' || tests[i] === '-iname');
        const action = tests.findIndex((text) => /^-(?:exec|ok)(?:dir)?$/.test(text));
        let program = null;
        if (!tests.includes('-delete')) {
            if (action < 0 || !tests[action + 1])
                return;
            program = this.program(plain(tests[action + 1]));
            if (!WRITERS.has(program) && !SHELLS.has(program))
                return;
            const inPlace = own(IN_PLACE, program);
            if (inPlace && !tests.slice(action + 2).some((text) => inPlace.test(text)))
                return;
        }
        for (const root of roots) {
            for (const name of this.names(root)) {
                for (const write of this.resolve(name)) {
                    const path = write.dir ? join(write.dir, write.path) : write.path;
                    const found = this.below(path, names);
                    if (found.length)
                        found.forEach((each) => this.add({ path: each }));
                    else
                        this.add({ path: names.length === 1 ? join(path, names[0]) : join(path, sep) });
                }
            }
        }
        if (program !== null)
            this.cannotName(`the files find hands to ${program.slice(0, 40)}`);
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
    }
    toDestination(name, args) {
        const folderFlags = TAKES_FOLDER_FLAG.has(name) ? ['-t', '--target-directory'] : [];
        const { operands, flags } = operandsOf(args, [...TO_DESTINATION[name], ...folderFlags]);
        const folder = flags.get('-t') || flags.get('--target-directory') || null;
        if (name === 'install' && (flags.has('-d') || flags.has('--directory')))
            return;
        if (!folder && operands.length === 1 && name === 'ln') {
            this.write(plain(this.expand(operands[0].text).replace(/[\\/]+$/, '').split(SLASH).pop()));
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
            this.write(plain(`${text.replace(/[\\/]+$/, '')}/`));
        for (const source of sources) {
            if (into) {
                for (const each of this.names(source))
                    this.write(plain(join(text, each.replace(/[\\/]+$/, '').split(SLASH).pop())));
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
            const glued = text === `-${letter}` || text.startsWith('--') ? null : new RegExp(`^-[A-Za-z]*?${letter}(.*)$`, 's').exec(text);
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
            const file = text.split(/[?#]/)[0].replace(/\/+$/, '').split('/').pop();
            if (file)
                save(plain(file));
        }
    }
    git(all) {
        const saved = this.dirs;
        let args = all;
        while (args[0]?.text.startsWith('-')) {
            if (args[0].text === '-C' && args[1])
                this.changeFolder(args[1]);
            args = args.slice(['-C', '-c', '--git-dir', '--work-tree'].includes(args[0].text) ? 2 : 1);
        }
        const rest = args.slice(1);
        const { operands, flags } = operandsOf(rest, ['-s', '--source', '-b', '-B', '--orphan']);
        const has = (...names) => names.some((name) => flags.has(name));
        const end = rest.findIndex(({ text }) => text === '--');
        let paths = [];
        switch (args[0]?.text) {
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
                const key = text.slice(1).replace(/:+$/, '').toLowerCase();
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
 * chain or pipe, including commands inside `$( )`, `bash -c "..."` and a here
 * document fed to a shell. `dirs` are the absolute folders it may start in.
 */
export function shellWrites(command, dirs, powershell = process.platform === 'win32') {
    const reader = new ShellReader(dirs);
    let refused = null;
    try {
        if (command.length > MAX_COMMAND)
            throw new TooMuch(`it is longer than ${MAX_COMMAND} characters`);
        reader.read(command, powershell);
    }
    catch (err) {
        // Anything else, a stack overflow included, also means "not checked".
        refused = err instanceof TooMuch ? err.message : 'it is too complex to read';
    }
    return { writes: reader.found, unresolved: reader.unresolved, refused };
}
// OpenClaw wants `*** Add File: `. Reading more spellings than the program
// accepts costs nothing; a header it takes and we miss is a write no policy saw.
const PATCH_HEADER = /^\*\*\*\s*(?:(?:Add|Update|Delete)\s+File|Move\s+to):\s*(\S.*)$/i;
const MOVE_FILE = /^\*\*\*\s*Move\s+File:\s*(\S.*?)\s*->\s*(\S.*)$/i;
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
            const match = PATCH_HEADER.exec(header) ?? MOVE_FILE.exec(header);
            if (match)
                paths.push(...match.slice(1));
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
function followLinks(path) {
    const splitter = sep === '\\' ? /[\\/]+/ : /\/+/;
    let at = parse(path).root;
    const todo = path.slice(at.length).split(splitter).reverse();
    let hops = 0;
    while (todo.length) {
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
        catch {
            at = here;
            continue;
        }
        if (++hops > 40)
            return here;
        if (isAbsolute(link)) {
            at = parse(link).root;
            link = link.slice(at.length);
        }
        todo.push(...link.split(splitter).reverse());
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
function linkTarget(named, base) {
    const real = followLinks(named);
    const full = resolve(named);
    const local = inside(full, base);
    const expected = local ? join(followLinks(resolve(base)), local) : full;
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
    for (const { path, dir } of writes) {
        // After a `cd` the word in the command is not a name in the workspace.
        if (dir === undefined)
            paths.add(path);
        const expanded = expandToolPath(path);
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
            const real = linkTarget(named, base);
            if (real) {
                paths.add(real);
                links.add(real);
            }
        }
    }
    return { paths: [...paths], links: [...links] };
}
