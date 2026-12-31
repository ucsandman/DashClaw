import { namesThatRun, type RunningNames } from '../runs-by-name';
import { redactionMarker, scanSensitiveData } from '../security';

export const REDACTION_MARKER = /\[REDACTED(?::[^\]]*)?\]/i;
/** The end of a mark that can stand for a command, see redactionMarker. */
export const MAY_RUN_MARKER = /\[REDACTED:\w*_may_hide_a_command\]/i;
/** Shown when a request has such a mark. */
export const MASKED_COMMAND_WARNING = 'A masked part of this request may itself be a command that runs, or may hide one. Check it where the agent runs before you approve.';
// A key that was cut off has no END line. Then only lines that look like a key are hidden.
const PRIVATE_KEY = /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----(?:[\s\S]*?-----END (?:[A-Z]+ )*PRIVATE KEY-----|(?:(?:\s|\\[nr])+[A-Za-z0-9+/=]{20,})*)/g;
const SENSITIVE_KEY = /^(?:authorization|proxy[-_]authorization|cookie|set[-_]cookie|password|passwd|secret|token|access[-_]?token|(?:x[-_])?api[-_]?key|client[-_]?secret|private[-_]?key)$/i;
// A bare value ends at a shell operator and never starts on the next line, and a
// bare word given to a $variable is a PowerShell command, so what runs stays visible.
const INLINE_CREDENTIAL = /(\$[\w:.{[\]]*)?(?:\b(password|passwd|token|secret|api[_-]?key)(?:=|[ \t]+=[ \t]*)|--(?:password|passwd|token|secret|api[_-]?key|authorization)[ \t]+)(?:\[REDACTED(?::[^\]]*)?\]|"[^"\n]*"|'[^'\n]*'|([^\s&'"\];|<>()`$]+))/gi;
// What follows a name that is called: `wipe(disk)`, `wipe<Disk>(disk)`, `(token = wipe)()`,
// `list[0](disk)` and, with blanks around the `=` as in code, `token = wipe (disk)`.
// `password=abc (staging)` is a note next to a password. The same rule as the clients.
const CALLED = /(?:<[^()`\r\n]{0,200}>|[)\]]+)?([ \t]*)\(/y;
// `x=Bearer reboot` runs reboot: the same rule as the clients.
const BEARER = /(Authorization["']?[ \t]*:[ \t]*["']?)?Bearer[ \t]+(\[REDACTED(?::[^\]]*)?\]|"[^"\n]*"|'[^'\n]*'|[^\s&'"\];|<>()`$]+)/gi;
const STORED_BEARER = /(Authorization:[ \t]+)?\[REDACTED:bearer_token\]/gi;
const KEY_TEXT = /^-----BEGIN [A-Z ]+-----(?:(?:\s|\\[nr])+[A-Za-z0-9+/=]{20,})*(?:\s|\\[nr])*(?:-----END [A-Z ]+-----)?$/;
// These patterns hide the name together with the value.
const NAME_HIDDEN = /\[REDACTED:(api_key_generic|aws_secret_key)\]/gi;
const HIDDEN_NAMES: Record<string, RegExp> = { api_key_generic: /api_?key$/, aws_secret_key: /secret_?(?:access)?_?key$/ };
// A mark that a client or the server put behind a name: `token="[REDACTED]"`. An
// option such as `--token=` is no variable. "\nTOKEN" starts with an escape.
const NAMED_MARK = /((?:\\[A-Za-z]|(?<![\w-]))(\w+)[ \t]*=[ \t]*["'`]?)\[REDACTED(?::(\w+))?\]/gi;

function maskBearer(match: string, header: string | undefined, value: string): string {
  const plainHeader = /^Authorization:[ \t]+$/i.test(header ?? '');
  if (value.startsWith('[REDACTED:') || (plainHeader && value === '[REDACTED]')) return match;
  const token = header || value === '[REDACTED]' || (value.length >= 16 && /\d/.test(value));
  return token ? `${header ?? ''}${redactionMarker('credential', match, !plainHeader || undefined)}` : match;
}

/** `token = wipe(disk)` runs wipe, so a reviewer has to see it. `--token abc (x)` runs nothing. */
function isCall(match: string, bare: string | undefined, all: string, offset: number): boolean {
  CALLED.lastIndex = offset + match.length;
  const call = bare && !match.startsWith('--') && !match.endsWith('\\') ? CALLED.exec(all) : null;
  return call !== null && (call[1] === '' || /^\w+[ \t]/.test(match));
}

/**
 * Text with its secrets masked, the way every reviewer sees it. `X=…; $X` and
 * `alias X=…` run a value by its name, so the mark for such a value says that
 * it may hide a command, see runs-by-name.ts.
 */
export function maskSecrets(value: string): string {
  let found: RunningNames | undefined;
  const running = () => (found ??= namesThatRun(value));
  const isAlias = (all: string, offset: number) => /\balias[ \t][^;|&\r\n]*$/i.test(all.slice(Math.max(0, offset - 80), offset));
  const runsByName = (name: string, all: string, offset: number) => isAlias(all, offset) || running().has(name);
  return scanSensitiveData(value.replace(PRIVATE_KEY, (key) => redactionMarker('private_key', key, !KEY_TEXT.test(key))))
    .redacted.replace(BEARER, maskBearer).replace(STORED_BEARER, (match, header?: string) =>
      header ? match : '[REDACTED:bearer_token_may_hide_a_command]')
    .replace(INLINE_CREDENTIAL, (match, variable: string | undefined, name: string | undefined, bare: string | undefined, offset: number, all: string) => {
      if (REDACTION_MARKER.test(match) || (variable && bare)) return match;
      const mark = (hidden: string) =>
        redactionMarker('credential', hidden, (name && all[offset - 1] !== '-' && runsByName(name, all, offset)) || undefined);
      if (isCall(match, bare, all, offset)) {
        // In `f(token=abc,x=wipe())` the part before the comma is no call.
        const comma = match.lastIndexOf(',');
        return comma < 0 ? match : mark(match.slice(0, comma)) + match.slice(comma);
      }
      // The `$` of the variable itself runs nothing.
      return mark(match.slice(variable?.length ?? 0));
    })
    .replace(NAMED_MARK, (match, start: string, name: string, kind: string | undefined, offset: number, all: string) =>
      !kind?.endsWith('_may_hide_a_command') && runsByName(name, all, offset)
        ? start + redactionMarker(kind ?? 'credential', '', true) : match)
    .replace(NAME_HIDDEN, (match, kind: string, offset: number, all: string) =>
      isAlias(all, offset) || running().endsLike(HIDDEN_NAMES[kind.toLowerCase()] ?? /$^/) ? redactionMarker(kind, '', true) : match)
    .replace(/[\u202a-\u202e\u2066-\u2069]/g, '\ufffd');
}

/** Recorded data as JSON, with every secret in it masked. */
export function maskedJson(data: unknown): string | null {
  try {
    return JSON.stringify(data, (key, value: unknown) => {
      if (SENSITIVE_KEY.test(key)) return '[REDACTED:credential_field]';
      return typeof value === 'string' ? maskSecrets(value) : value;
    }, 2) ?? null;
  } catch { return null; }
}
