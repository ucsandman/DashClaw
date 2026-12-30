// The text of a stopped call is kept in the proposal and shown to every member
// of the org, so it goes through a stricter scrub than the one request the
// guard reads and forgets. scanSensitiveData (app/lib/security.ts) knows what a
// token LOOKS like. A password looks like nothing, so this file goes by where
// it stands: `DB_PASSWORD=x`, `--password x`, `mysql -px`, `curl -u name:x`.
//
// Best effort, like every scrub, and it errs towards blanking: a blanked port
// costs the owner a second look, a kept password costs a rotation.

import { scanSensitiveData } from '../security';

const BLANK = '[REDACTED]';

/** Words that make a name secret wherever they stand in it: DB_PASSWORD, authToken, PGPASSWORD. */
const STRONG = /pass(?:word|wd|phrase|code)|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|encryption[_-]?key|signing[_-]?key|credential|webhook/i;
/** Words that do so only as a part of their own: MYSQL_PWD, APP_KEY, SESSION_COOKIE. */
const WEAK = new Set(['pass', 'pwd', 'pw', 'key', 'keys', 'auth', 'cred', 'creds', 'sig', 'signature', 'cookie', 'salt', 'pin', 'otp', 'dsn', 'jwt', 'pat']);
/** A last part that says the value only points at a secret: --token-file, SECRET_NAME, --password-stdin. */
const POINTER = new Set(['file', 'path', 'dir', 'name', 'stdin', 'arn', 'env', 'ttl', 'type', 'length', 'version', 'prompt']);

const partsOf = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

function namesSecret(name: string): boolean {
  const parts = partsOf(name);
  const last = parts[parts.length - 1];
  if (!last || POINTER.has(last)) return false;
  // `--secret-id prod/db` names a secret in a vault; `--key x` and `Key=x` name an object.
  if (name.startsWith('-') && last === 'id') return false;
  if (parts.length === 1 && last === 'key' && !/^KEY$/.test(name)) return false;
  return STRONG.test(name) || parts.some((part) => WEAK.has(part));
}

/** `$DB_PASSWORD` says where the secret comes from and gives nothing away. In single quotes it is the text itself. */
const isReference = (value: string) => /^"?\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\})"?$/.test(value);

/** One shell word: quoted, with escapes, or up to the next space or separator. */
const WORD = String.raw`(?:\\"[^"\\]*\\"|"(?:\\.|[^"\\])*"|'[^']*'|\$\([^()]*\)|(?:\\.|[^\s"'\x60;|&<>(){},\\])+)+`;

// The lookbehinds pin a match to the start of a name and every name is bounded,
// so a long line of name characters costs one pass, not one per character.
const ASSIGNED = /(?<![\w.-])(-{0,2}[A-Za-z_][\w.-]{0,80})(\\?["']?\s?[=:]\s?)/g;
const FLAG = /(?<![\w.-])(--?[A-Za-z][\w-]{1,80})(\s+)(?!-)/g;
const VALUE = new RegExp(WORD, 'y');
const AUTH_HEADER = /(authorization\s*[:=]\s*(?:(?:basic|bearer|token|digest|apikey|negotiate)\s+)?)(?!(?:basic|bearer|token|digest|apikey|negotiate)\s)[^\s"'`]+/gi;
const SQL_PASSWORD = /(\b(?:password|identified(?:\s+with\s+\w+)?\s+(?:by|as))\s+)(?:'[^']*'|"[^"]*")/gi;
const OPENSSL_PASS = /(\bpass:)[^\s"'`]+/g;
const LOGIN = new RegExp(String.raw`(?<![\w.-])(-[uU]\s*|--(?:proxy-)?user(?:=|\s+))(${WORD})`, 'g');
const SHORT_P = new RegExp(String.raw`(?<![\w.-])(-[pPwa])(\s*)(${WORD})`, 'g');

/** Programs (and `login`) whose -p, -P, -w or -a is a password. */
const PASSWORD_FLAG: Record<string, RegExp> = {
  '-p': /^(?:mysql\w*|mariadb[\w-]*|sshpass|login|mongo\w*|cqlsh|influx|rabbitmqadmin|clickhouse(?:-client)?|ftp|lftp|smbclient|htpasswd|sqlplus)$/,
  '-P': /^(?:sqlcmd|bcp|unzip|zip)$/,
  '-w': /^ldap\w+$/,
  '-a': /^(?:redis-cli|valkey-cli)$/,
};
/** Programs whose -p is a folder, a port, a project or a switch. */
const OTHER_P = /^(?:mkdir|cp|mv|install|touch|tar|rsync|ssh|scp|sftp|nc|nmap|lsof|ps|kill|test|read|bash|sh|zsh|git|gh|grep|tsc|npx|node|python3?|pytest|cargo|make|mvn|gradle|dotnet|docker|podman|compose|psql|pg_\w+|createdb|dropdb|terraform|nx|turbo|claude|codex|time|patch|diff|column|fly|flyctl)$/;
const PORT = /^["']?(?:[\d.]+:)*\d{1,5}(?:-\d{1,5})?(?::\d{1,5}(?:-\d{1,5})?)?(?:\/(?:tcp|udp))?["']?$/;

/** The words of the command `at` stands in, up to it, last one first, without their folders. */
function wordsBefore(text: string, at: number): string[] {
  const command = text.slice(Math.max(0, at - 600), at).split(/[;|&\n]/).pop() ?? '';
  return command.split(/\s+/).filter(Boolean).reverse().map((word) => word.replace(/^["'(]+|["')]+$/g, '').split('/').pop() ?? '');
}

/** Is the value of this short flag a password, going by the program nearest to it? */
function isPasswordFlag(flag: string, glued: boolean, value: string, before: string[]): boolean {
  const takes = PASSWORD_FLAG[flag]!;
  for (const word of before) {
    if (takes.test(word)) return true;
    if (flag === '-p' && OTHER_P.test(word)) return false;
  }
  // A program nobody listed: `-p x` is blanked unless it reads as a port.
  return flag === '-p' && !glued && !PORT.test(value);
}

/**
 * Blank the word after every name that says it is secret. A name that does not
 * is stepped over alone, not with its value: the value can hold the next name
 * (`{"env":"{\"DB_PASSWORD\":...`).
 */
function blankAfter(names: RegExp, text: string, isSecret: (name: string, sign: string) => boolean): string {
  let out = '';
  let from = 0;
  for (const match of text.matchAll(names)) {
    if (match.index < from || !isSecret(match[1]!, match[2]!)) continue;
    const start = match.index + match[0].length;
    VALUE.lastIndex = start;
    const value = VALUE.exec(text)?.[0];
    // After a colon (JSON, a header) no shell reads the value, so `$x` is not a variable there.
    if (!value || (isReference(value) && !match[2]!.includes(':'))) continue;
    out += text.slice(from, start) + BLANK;
    from = start + value.length;
  }
  return out + text.slice(from);
}

/** The secret half of `name:secret`, blanked; numeric pairs (`-u 1000:1000`) are a user and a group id. */
function blankLogin(flag: string, word: string): string {
  const quote = /^["']/.test(word) ? word[0]! : '';
  const inner = quote ? word.slice(1, word.endsWith(quote) ? -1 : undefined) : word;
  const cut = inner.indexOf(':');
  if (cut < 0 || cut === inner.length - 1 || /^\d+:\d+$/.test(inner) || isReference(inner.slice(cut + 1))) return `${flag}${word}`;
  return `${flag}${quote}${inner.slice(0, cut + 1)}${BLANK}${quote}`;
}

/** A recorded command, or a sentence that quotes one, without the values that sit where a secret sits. */
export function scrubCommandText(text: string): string {
  if (!text) return '';
  let out = (scanSensitiveData(text).redacted || '').replace(AUTH_HEADER, `$1${BLANK}`);
  // `Token: x` in a sentence or a header needs a strong word; `auth:8080` is a host and a port.
  out = blankAfter(ASSIGNED, out, (name, sign) => namesSecret(name) && (/[="']/.test(sign) || STRONG.test(name)));
  out = blankAfter(FLAG, out, namesSecret);
  return out
    .replace(SQL_PASSWORD, `$1${BLANK}`)
    .replace(OPENSSL_PASS, `$1${BLANK}`)
    .replace(LOGIN, (_whole: string, flag: string, word: string) => blankLogin(flag, word))
    .replace(SHORT_P, (whole: string, flag: string, gap: string, value: string, at: number, all: string) =>
      (!isReference(value) && isPasswordFlag(flag, gap === '', value, wordsBefore(all, at)) ? `${flag}${gap}${BLANK}` : whole));
}
