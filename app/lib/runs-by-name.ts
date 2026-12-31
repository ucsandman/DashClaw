/**
 * Which variables of a command may run as a command of their own, as in
 * `token="reboot"; $token`. The approval screen uses it to warn about a value
 * that it hides. A use counts as harmless only in the exact forms below, such as
 * a header or `--token $x`. Everything else counts as running: a bare argument
 * (`kubectl $x`) decides what a program does as well. One pass over the text,
 * and a bounded way back at each use, so long hostile text stays cheap.
 */
export interface RunningNames {
  /** Whether the value behind this name may run. */
  has(name: string): boolean;
  /** Whether a name that ends like this may run. For a mark that hid the name with the value. */
  endsLike(pattern: RegExp): boolean;
}

const raw = String.raw;
const LOOK_BACK = 400;
const SCOPE = '(?:(?:env|global|script|local|private):)?';
// What ends one simple command, or a use of a variable: `$x`, `${x}`, `$env:x`, `%x%`, `!x!`.
const TOKENS = new RegExp(raw`(\\[nr]|[;|&\r\n(){}\x60])|\$\{[!#]?${SCOPE}(\w+)[^}\n]{0,80}\}|\$${SCOPE}(\w+)|%(\w+)(?::[^%\n]{0,80})?%|!(\w+)!`, 'gi');
// The text itself is handed to something that runs text.
const PIPED_TO = raw`\|[^|;&\n]{0,200}?\b`;
const RUNS_TEXT = new RegExp([
  raw`\b(?:eval|iex|invoke-expression|scriptblock|printenv|runpy)\b`,
  raw`${PIPED_TO}(?:(?:ba|z|da|k|c|fi|s)?sh|crontab|parallel)\b`,
  raw`${PIPED_TO}(?:cmd|powershell|pwsh|python[\d.]{0,5}|node|perl|ruby)(?:\.exe)?\s{0,8}-?\s{0,8}(?:$|[;|&)\n])`,
  raw`(?:\bsource|\.|sh)\s{1,8}<\(`,
  raw`\b(?:exec\w*|\w*system|popen\w*|spawn\w*|(?<!\b(?:asyncio|uvicorn)\.)run|call|check_output|check_call|getoutput|\w*subprocess\w*|shell_exec|passthru|runIn\w*Context|FunctionType)\s{0,8}\(`,
  raw`\b(?:system|exec)\s{1,8}\$?ENV\b`,
  // A name that stands for another name.
  raw`\$\{!|\b(?:declare|local|typeset)\s{1,8}-n\b`,
].join('|'), 'i');
// JavaScript's `Function(text)`. `function (` is in every script.
const FUNCTION_FROM_TEXT = /\bFunction\s{0,8}\(/;
// Before the first word of a simple command: keywords, `A=b`, and `bash -c "`.
const PREFIXES = /^\s*(?:(?:(?:if|then|do|else|elif|while|until|!|time|export|set|local|declare|readonly|\$?[\w:.]+\+?=(?:"[^"]*"|'[^']*'|[^\s"']*))\s+|(?:[\w./-]*\/)?(?:ba|z|da|k)?sh(?:\.exe)?\s+-\w*c\s+)["']?)*/;

// The exact forms in which a program only reads the value.
const VALUE_SO_FAR = raw`(?:[^\s"']*|"[^"]*|'[^']*)$`;
const ASSIGNED = new RegExp(raw`^(?:(?:\$${SCOPE})?(\w+)\+?=|\$${SCOPE}(\w+)\s{1,8}=\s{1,8})${VALUE_SO_FAR}`, 'i');
// Only for containers: `perl -e x=$x` runs it.
const CONTAINER = /^(?:sudo\s{1,8})?(?:docker|docker-compose|podman|nerdctl|buildah|kubectl)\s/;
const ENV_OPTION = /\s(?:-e|--env|--build-arg)[ =]["']?(\w+)=[^\s"']*$/;
const SCHEME = raw`(?:(?:Bearer|Basic|token)\s{1,8})?`;
const HEADER = new RegExp(raw`\s(?:-H|--header)[\s=]{0,8}\\?["'][\w-]+:\s{0,8}${SCHEME}$`, 'i');
const JSON_FIELD = /\\?["']([\w-]+)\\?["']\s{0,8}:\s{0,8}\\?["']$/;
const GIVEN_TO = new RegExp(raw`([\w-]+)["']?(?:=|\s{1,8}=\s{1,8}|:)\\?["']?${SCHEME}$`, 'i');
const GIVEN_TO_IN_QUOTES = new RegExp(raw`([\w-]+)\\?["']?:\s{1,8}\\?["']?${SCHEME}$`, 'i');
const SECRET_OPTION = /\s--?[\w-]{0,40}(?:token|password|passwd|pass|pwd|secret|key|auth)\s{1,8}\\?["']?$/i;
const LOGIN_OPTION = /\s(?:-u|--user)[\s=]{0,8}\\?["']?[^\s"':]{0,80}:$/;
const IN_ADDRESS = /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s"']*$/i;
// A JavaScript text such as `Bearer ${x}`, after a character that no command stands behind.
const BEFORE_TEMPLATE = /(?:[(,:=[?+]|\breturn)\s{0,8}`$/;
const TEMPLATE = new RegExp(raw`^(?:(?:Bearer|Basic|token)\s|([\w-]+):\s{0,8}${SCHEME}|(https?:\/\/[^\s"']*))$`, 'i');
const TESTED = /^(?:\[\[?|test|-not)\s/;
const LOGIN = /^(?:(?:docker|podman|helm)\s+(?:registry\s+)?login\s|mysql\w*\s(?:[^"']*\s)?-p["']?$)/;
const PRINTED = /^(?:echo|printf|write-output|write-host)\s/i;
const PIPED_TO_LOGIN = /^\\?["']?\s{0,8}\|\s{0,8}(?:sudo\s{1,8})?(?:docker|podman|buildah|skopeo|crane|helm|gh|npm|az)\s{1,8}(?!exec\b|run\b)(?:[\w-]+\s{1,8}){0,2}login\b[^|;&\n]*(?:$|[;&\n])/;
// Text that is written or passed on can run later. `>&2` and `>/dev/null` do not keep it.
const PASSES_TEXT_ON = /(?<!\|)\|(?!\|)|(?<![-=<])>(?!&[\d-]|=|\s{0,8}\/dev\/(?:null|stdout|stderr|tty)\b)/;

const SECRET_NAME = /token|pass|pwd|secret|key|auth|bearer|credential|cookie|session/i;
// Settings whose value a program runs: `git -c core.pager=$x`, `PAGER=$x`.
const RUNS_ITS_VALUE = /alias|askpass|command|cmd|editor|browser|entrypoint|exec|helper|hook|options?$|opts?$|pager|path|preload|program|proxy|rsh|script|shell|startup|action|env$/i;

function hasOpenQuote(text: string): boolean {
  return (text.split('"').length - 1) % 2 === 1 || (text.split("'").length - 1) % 2 === 1;
}

/** `null` when this use may run the value. Otherwise the variable that gets the value, or an empty text. */
function harmlessUse(before: string, head: string, after: string, inSubstitution: boolean, passesTextOn: () => boolean): string | null {
  const command = head.replace(PREFIXES, '').trimStart();
  const near = head.slice(-100);
  const secret = (name: string | undefined) => name !== undefined && SECRET_NAME.test(name) && !RUNS_ITS_VALUE.test(name);
  if (secret(JSON_FIELD.exec(near)?.[1])) return '';
  const assigned = ASSIGNED.exec(command);
  const variable = assigned?.[1] ?? assigned?.[2];
  if (variable) return RUNS_ITS_VALUE.test(variable) ? null : variable.toLowerCase();
  const template = BEFORE_TEMPLATE.test(before) ? TEMPLATE.exec(head) : null;
  if (template && (template[1] ? secret(template[1]) : !RUNS_ITS_VALUE.test(template[2] ?? ''))) return '';
  // The first word of the command.
  if (!/\s/.test(command) || /(?:^|\s)alias\b/i.test(command)) return null;
  const given = CONTAINER.test(command) ? ENV_OPTION.exec(near)?.[1] : undefined;
  if (given) return RUNS_ITS_VALUE.test(given) ? null : given.toLowerCase();
  if (HEADER.test(near) || SECRET_OPTION.test(near) || LOGIN_OPTION.test(near) || TESTED.test(command) || LOGIN.test(command)) return '';
  if (secret(GIVEN_TO.exec(near)?.[1]) || (hasOpenQuote(head) && secret(GIVEN_TO_IN_QUOTES.exec(near)?.[1]))) return '';
  const address = IN_ADDRESS.exec(near)?.[0];
  if (address && !RUNS_ITS_VALUE.test(address)) return '';
  return PRINTED.test(command) && !inSubstitution && (PIPED_TO_LOGIN.test(after) || !passesTextOn()) ? '' : null;
}

export function namesThatRun(text: string): RunningNames {
  const lower = text.toLowerCase();
  const assigned = new Set<string>();
  const used = new Set<string>();
  const running = new Set<string>();
  const givenTo = new Map<string, string[]>();
  let passesOn: boolean | undefined;
  const passesTextOn = () => (passesOn ??= PASSES_TEXT_ON.test(text));
  let start = 0;
  let depth = 0;
  let inBackticks = false;
  for (const token of text.matchAll(TOKENS)) {
    const end = token.index + token[0].length;
    if (token[1]) {
      start = end;
      if (token[1] === '(') depth += 1;
      if (token[1] === ')') depth = Math.max(0, depth - 1);
      if (token[1] === '`') inBackticks = !inBackticks;
      continue;
    }
    const name = (token[2] ?? token[3] ?? token[4] ?? token[5] ?? '').toLowerCase();
    const after = text.slice(end, end + 200);
    // PowerShell sets a variable this way: `$env:token = "..."`, or without `env:`. But
    // after `token=reboot` bash runs `$token = x`.
    if (token[3] && token[0].includes(':') && /^\s*=(?!=)/.test(after)) continue;
    if (token[3] && !used.has(name) && /^\s*=(?!=)/.test(after)) {
      const first = lower.indexOf(token[0].toLowerCase()) + token[0].length - name.length;
      if (assigned.has(name) || lower.indexOf(name) === first) { assigned.add(name); continue; }
    }
    used.add(name);
    if (running.has(name)) continue;
    const receiver = token.index - start > LOOK_BACK ? null
      : harmlessUse(text.slice(Math.max(0, start - 20), start), text.slice(start, token.index), after, depth > 0 || inBackticks, passesTextOn);
    if (receiver === null) running.add(name);
    else if (receiver && receiver !== name) {
      const sources = givenTo.get(receiver);
      if (sources) sources.push(name); else givenTo.set(receiver, [name]);
    }
  }
  // `x=$token; $x` runs the token as well. A Set also visits what is added on the way.
  for (const name of running) for (const source of givenTo.get(name) ?? []) running.add(source);
  const runsText = RUNS_TEXT.test(text) || FUNCTION_FROM_TEXT.test(text);
  let words: Map<string, number> | undefined;
  const count = (name: string) => {
    if (!words) {
      words = new Map();
      for (const [word] of lower.matchAll(/\\?\w+/g)) {
        // After a backslash the first letter can belong to an escape: "\nTOKEN".
        for (const read of word.startsWith('\\') ? [word.slice(1), word.slice(2)] : [word]) words.set(read, (words.get(read) ?? 0) + 1);
      }
    }
    return words.get(name) ?? 0;
  };
  return {
    has: (name) => running.has(name.toLowerCase()) || (runsText && count(name.toLowerCase()) > 1),
    endsLike: (pattern) => [...(runsText ? used : running)].some((name) => pattern.test(name)),
  };
}
