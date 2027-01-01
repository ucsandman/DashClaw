/**
 * Finds commands that take away a whole database, server setup, disk or mailbox
 * in one go, by what they run and not by how the line looks. It reads the
 * command the way the shell does (shell-reader.ts), so `echo "terraform
 * destroy"`, a commit message and a heredoc written to a file stay text.
 *
 * Every pattern here comes from a loss that was reported in public. The list is
 * narrow on purpose: a plan, a preview, a single mail, one named folder or a
 * database whose name says it is a throwaway one does not count.
 *
 * Pure and synchronous. evidence.ts folds the result into the grade of the act,
 * and the default policy pack holds on the flags.
 */
import { isProtectedRoot, resolveTarget } from './delete-targets';
import { readShellCommands, type ShellCommand } from './shell-reader';
import { readSqlStatements } from './sql-reader';

export type LossFlag = 'infra_destroy' | 'db_destroy' | 'bulk_delete' | 'protected_target';

export interface DataLoss {
  flag: LossFlag;
  /** Shown to the person who decides. */
  reason: string;
  /** The action type it stands for when the command had none of its own. */
  action: string;
  base: number;
  /** Added to `base`, for rules that also ask for a minimum score. */
  delta: number;
}

export interface LossReport {
  losses: DataLoss[];
  /** SQL inside a program given on the command line, for the SQL grader. */
  sql: string[];
}

// `bash -c "cmd /c '…'"`: deeper than this is not followed.
const MAX_NESTING = 3;
const MAX_INLINE_SQL = 20;

// ── finding the program ─────────────────────────────────────────────────────

const WRAPPERS = new Set(['sudo', 'doas', 'env', 'nohup', 'nice', 'ionice', 'time', 'timeout', 'stdbuf', 'setsid', 'command', 'builtin', 'exec', 'xargs', 'parallel', 'rtk', 'winpty', 'start', 'call', '&']);
const PACKAGE_RUNNERS = new Set(['npx', 'bunx', 'pnpx', 'pnpm', 'yarn', 'npm', 'bun', 'uvx']);
const PACKAGE_RUNNER_WORDS = new Set(['dlx', 'exec', 'run', 'x']);
// Programs that run another one somewhere in their own arguments.
const HOSTS = new Set(['docker', 'docker-compose', 'podman', 'kubectl', 'doppler', 'dotenv', 'dotenvx', 'op', 'aws-vault', 'infisical', 'railway', 'heroku', 'fly', 'flyctl', 'nx', 'turbo', 'mise', 'asdf', 'poetry', 'pipenv', 'uv']);

/** The program a word names: no folder, no `.exe`, no pinned version. */
function programName(word: string): string {
  return word.replace(/^.*[/\\]/, '').replace(/\.(?:exe|cmd|bat)$/i, '').replace(/(?<=.)@[\w.^~-]+$/, '').toLowerCase();
}

/** The words from the program on, past `FOO=1`, `sudo -E`, `timeout 5m`, `npx -y`. */
function fromProgram(words: string[]): string[] {
  let i = 0;
  while (i < words.length) {
    const word = words[i] as string;
    const name = programName(word);
    if (/^[a-z_]\w*=/i.test(word)) i++;
    else if (WRAPPERS.has(name) || PACKAGE_RUNNERS.has(name)) {
      const inner = PACKAGE_RUNNERS.has(name) ? PACKAGE_RUNNER_WORDS : null;
      i++;
      while (i < words.length && (/^-|^\d+(?:\.\d+)?[smhd]?$|^[a-z_]\w*=/i.test(words[i] as string) || inner?.has(words[i] as string))) i++;
    } else break;
  }
  return words.slice(i);
}

/** Every place in a simple command where a program can start. */
function invocations(words: string[]): { name: string; args: string[] }[] {
  const starts = [fromProgram(words)];
  const host = programName(starts[0]?.[0] ?? '');
  const option = words.slice(0, words.length - (starts[0]?.length ?? 0));
  // `sudo -u deploy terraform …`, `xargs -I {} gog …`: the option's value came first.
  if (HOSTS.has(host) || option.some((w) => w.startsWith('-'))) {
    for (let i = 1; i < (starts[0]?.length ?? 0) && i < 40; i++) starts.push((starts[0] as string[]).slice(i));
  }
  return starts.filter((s) => s.length > 0).map(([program, ...args]) => ({ name: programName(program as string), args }));
}

const plain = (args: string[]): string[] => args.filter((a) => !a.startsWith('-'));
const has = (args: string[], flag: RegExp): boolean => args.some((a) => flag.test(a));
const asksForHelp = (args: string[]): boolean => has(args, /^(?:-h|-help|--help)$/i);

// ── whole setups: Terraform and its relatives ───────────────────────────────

function infrastructureLoss(name: string, args: string[]): DataLoss | null {
  const loss = (what: string): DataLoss => ({ flag: 'infra_destroy', reason: what, action: 'deploy', base: 75, delta: 20 });
  const [first = '', ...rest] = plain(args);
  if (['terraform', 'tofu', 'terragrunt'].includes(name)) {
    const verb = first === 'run-all' || first === 'run' ? rest[0] ?? '' : first;
    if (verb === 'destroy' || (verb === 'apply' && has(args, /^--?destroy(?:=true)?$/))) return loss(`${name} deletes everything it manages`);
  }
  if (name === 'pulumi' && ['destroy', 'down', 'dn'].includes(first) && !has(args, /^--preview-only$/)) return loss('pulumi deletes everything in the stack');
  if (name === 'cdk' && first === 'destroy') return loss('cdk deletes the whole stack');
  return null;
}

// ── databases behind a schema tool ──────────────────────────────────────────

const THROWAWAY_WORD_RE = /(?:^|[^a-z])(?:shadow|test|tests|testing|tmp|temp|scratch|ci)(?:[^a-z]|$)/i;
const LOCAL_HOST_RE = /^(?:localhost|127\.[\d.]+|0\.0\.0\.0|\[?::1\]?|host\.docker\.internal|[\w-]+\.(?:localhost|local|test))$/i;

/** Is this database address on this machine, or named as one nobody keeps? */
function isThrowawayDatabase(address: string): boolean {
  const parsed = /^[a-z][\w+.-]*:\/\/(?:.*@)?(\[[^\]]*\]|[^/:?#]*)(?::\d+)?(?:\/([^?#]*))?/i.exec(address);
  if (!parsed) return THROWAWAY_WORD_RE.test(address); // `$SHADOW_DATABASE_URL`
  const host = parsed[1] ?? '';
  // A name without a dot is a neighbour container (`db`, `postgres`).
  return LOCAL_HOST_RE.test(host) || (host !== '' && !host.includes('.')) || THROWAWAY_WORD_RE.test(parsed[2] ?? '') || THROWAWAY_WORD_RE.test(host);
}

/** The value of `--name value` or `--name=value`. */
function optionValue(args: string[], name: string): string | null {
  const at = args.findIndex((a) => a === name || a.startsWith(`${name}=`));
  if (at === -1) return null;
  return (args[at] as string).includes('=') ? (args[at] as string).slice(name.length + 1) : args[at + 1] ?? '';
}

function schemaToolLoss(name: string, args: string[], words: string[], databaseHost: unknown): DataLoss | null {
  const loss = (reason: string): DataLoss => ({ flag: 'db_destroy', reason, action: 'migrate', base: 75, delta: 10 });
  const command = plain(args).join(' ');
  let empties: string | null = null;
  let pushes = false;
  if (name === 'prisma') {
    if (/\bmigrate reset\b/.test(command)) empties = 'prisma migrate reset drops the database and builds it again empty';
    else if (/\bdb push\b/.test(command)) {
      if (has(args, /^--force-reset(?:=true)?$/)) empties = 'prisma db push --force-reset drops the database and builds it again empty';
      pushes = true;
    } else if (/\bmigrate (?:diff|dev)\b/.test(command)) {
      // The shadow database is emptied before the migrations are replayed in it.
      const shadow = optionValue(args, '--shadow-database-url');
      if (shadow !== null && !isThrowawayDatabase(shadow)) return loss('Prisma empties the database it is given as shadow database');
    }
  } else if (name === 'drizzle-kit' && /^push\b/.test(command)) {
    if (has(args, /^--force(?:=true)?$/)) empties = 'drizzle-kit push --force accepts every loss of data without asking';
    pushes = true;
  } else if (name === 'supabase' && /^db reset\b/.test(command)) {
    const address = optionValue(args, '--db-url');
    if (has(args, /^--linked$/) || (address !== null && !isThrowawayDatabase(address))) empties = 'supabase db reset empties the hosted database';
  }
  if (!empties && !(pushes && databaseHost === 'remote')) return null;
  // `DATABASE_URL=postgres://localhost/app_test npx prisma migrate reset`
  const given = words.map((w) => /^\w*(?:URL|URI)=(.+)$/.exec(w)?.[1]).filter((v): v is string => v !== undefined);
  if (given.length > 0 && given.every((v) => /:\/\//.test(v) && THROWAWAY_WORD_RE.test(v.replace(/^.*\//, '')))) return null;
  return loss(empties ?? `${name} changes the tables of a database on another machine, and may drop what the schema no longer has`);
}

// ── deletes through a hosting or cloud API ──────────────────────────────────

const KEPT_THING = '(?:volume|database|project|service|environment|bucket|cluster|instance|server|backup|snapshot|disk)';
const DELETE_MUTATION_RE = new RegExp(
  `\\b(?:(?:delete|destroy|remove|purge|wipe)${KEPT_THING}s?(?:V\\d+|ById)?|${KEPT_THING}(?:Instance)?(?:Backup|Snapshot)?(?:Delete|Destroy|Remove|Purge|Wipe)(?:V\\d+|ById)?)\\s*[({]`, 'i');
const KEPT_COLLECTION_RE = /\/(?:volumes|databases|projects|services|environments|buckets|clusters|instances|servers|droplets|apps|backups|snapshots|disks)\/[^/]+\/?$|\/repos\/[^/]+\/[^/]+\/?$/i;

function apiLoss(method: string, url: string, body: string): DataLoss | null {
  const address = /^(?:[a-z][\w+.-]*:\/\/)?(?:[^/@]*@)?(\[[^\]]*\]|[^/:?#]*)(?::\d+)?([^?#]*)/i.exec(url);
  if (!address || LOCAL_HOST_RE.test(address[1] ?? '')) return null;
  const loss = (reason: string): DataLoss => ({ flag: 'infra_destroy', reason, action: 'api', base: 75, delta: 20 });
  if (/\bmutation\b/i.test(body) && DELETE_MUTATION_RE.test(body)) return loss('asks a hosting API to delete a volume, database or project');
  if (method.toUpperCase() === 'DELETE' && KEPT_COLLECTION_RE.test(address[2] ?? '')) return loss('asks an API to delete a volume, database, server or project');
  return null;
}

/** The loss in an http act. */
export function findHttpLoss(method: string, url: string, body: string): DataLoss | null {
  return apiLoss(method, url, body);
}

const HTTP_CLIENTS = new Set(['curl', 'wget', 'http', 'https', 'xh', 'httpie', 'invoke-restmethod', 'invoke-webrequest', 'irm', 'iwr']);

function httpClientLoss(name: string, args: string[], stdin: string | null): DataLoss | null {
  if (!HTTP_CLIENTS.has(name)) return null;
  let method = '';
  for (const [i, arg] of args.entries()) {
    const joined = /^(?:-X|--request=|--method=)([a-z]+)$/i.exec(arg)?.[1];
    if (joined) method = joined;
    else if (/^(?:-X|--request|--method|-method)$/i.test(arg)) method = args[i + 1] ?? '';
    else if (i === 0 && /^[A-Z]+$/.test(arg)) method = arg; // httpie: `http DELETE url`
  }
  const body = [...args, stdin ?? ''].join('\n');
  const urls = args.filter((a) => /^https?:\/\//i.test(a) || /^\$\{?\w+\}?\//.test(a) || /^[\w-]+(?:\.[\w-]+)+\//.test(a));
  for (const url of urls) {
    const loss = apiLoss(method, url, body);
    if (loss) return loss;
  }
  return null;
}

// ── Windows deletes ─────────────────────────────────────────────────────────

/** The commands in a line for cmd.exe, which knows only double quotes. */
function cmdCommands(line: string): string[][] {
  return line.split(/&&?|\|\|?/).map((part) => [...part.matchAll(/"([^"]*)"?|[^\s"]+"?/g)].map((m) => m[1] ?? m[0])).filter((words) => words.length > 0);
}

const WINDOWS_ROOT_RE = /^%(?:userprofile|homepath|homedrive|systemdrive|systemroot|windir|programfiles(?:\(x86\))?|onedrive)%(?:%homepath%)?$/i;

function windowsDeleteLoss(words: string[]): DataLoss | null {
  const name = programName(words[0] ?? '');
  const args = words.slice(1);
  if (!['rmdir', 'rd', 'del', 'erase'].includes(name) || !has(args, /^(?:\/[a-z])*\/s(?:\/[a-z])*$/i)) return null;
  const hit = args.filter((a) => a !== '' && !/^(?:\/[a-z]+(?::[\w-]+)?)+$/i.test(a)).some((target) =>
    WINDOWS_ROOT_RE.test(target.replace(/[\\/"'*.]+$/, '')) || isProtectedRoot(resolveTarget(target)));
  return hit ? { flag: 'protected_target', reason: 'protected root/home/system delete target', action: 'security', base: 80, delta: 20 } : null;
}

// ── mail ────────────────────────────────────────────────────────────────────

const MAIL_API_ONE_RE = /\/gmail\/v\d+\/users\/[^/\s]+\/(?:messages|threads)\/[^/\s]+\/trash\b/i;
// More ids than this in one line is a clear-out, not a cleanup of a few.
const MANY_MAILS = 10;

/** Does this line run a command once for each item of a list? */
function repeats(line: string): boolean {
  return /(?:^|[\s;&|(])(?:xargs|parallel)\s|\bforeach(?:-object)?\b|\|\s?%\s?\{/i.test(line)
    || (/(?:^|[\s;&|(])(?:for|while|until)\s/.test(line) && /[\s;]do\s/.test(line));
}

/** How many mails this command deletes: 0, a number, or Infinity for a batch. */
function mailsDeleted(name: string, args: string[]): number {
  const words = args.map((a) => a.toLowerCase());
  const everything = args.join(' ');
  if (HTTP_CLIENTS.has(name)) {
    if (/\/messages\/batchdelete\b/i.test(everything) || (/\/messages\/batchmodify\b/i.test(everything) && /\bTRASH\b/.test(everything))) return Infinity;
    return MAIL_API_ONE_RE.test(everything) ? 1 : 0;
  }
  const isMailTool = (['gog', 'gws', 'gam'].includes(name) && words.some((w) => /^(?:gmail|mail|messages?|threads?)$/.test(w)))
    || ['himalaya', 'gmailctl', 'mailctl'].includes(name);
  if (!isMailTool) return 0;
  const verb = words.findIndex((w) => /^(?:delete|trash|purge|expunge|batch-?delete|batch-?trash)$/.test(w));
  const moves = /(?:--add(?:-labels?)?|--labels?-add)[\s=]\S*\bTRASH\b/i.test(everything) || (name === 'himalaya' && /\bmove\b.*\btrash\b/i.test(everything));
  if (verb === -1 && !moves) return 0;
  if (words.some((w) => /^batch/.test(w)) || (name === 'gam' && words.includes('query'))) return Infinity;
  return Math.max(1, verb === -1 ? 1 : plain(args.slice(verb + 1)).length);
}

// ── programs given on the command line ──────────────────────────────────────

const INTERPRETER_RE = /^(?:python[\d.]*|py|node|nodejs|ruby|php|perl|deno|bun|tsx|ts-node)$/;
const INLINE_FLAG_RE = /^(?:-c|-e|-p|-pe|-r|--eval|--print|eval)$/;
const RUNS_SQL_RE = /(?:query|execute|exec|run|raw|unsafe|prepare|sql|multi|batch|cursor)\w*/i;
const SQL_START_RE = /^(?:drop|truncate|delete|update|begin|with|select|alter|set|do)\b/;

const SQL_CHANGE_RE = /\b(?:drop\s+\w|truncate\s+\w|delete\s+from\s|update\s+\S+\s+(?:\w+\s+){0,2}set\s)/i;

/** The SQL in the quoted strings of a short program. */
function inlineSql(name: string, args: string[], stdin: string | null): string[] {
  if (!INTERPRETER_RE.test(name)) return [];
  const at = args.findIndex((a) => INLINE_FLAG_RE.test(a));
  const code = at !== -1 ? args[at + 1] ?? '' : plain(args).length === 0 ? stdin ?? '' : '';
  if (!code || !RUNS_SQL_RE.test(code)) return [];
  const found: string[] = [];
  for (const m of code.matchAll(/"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|`((?:[^`\\]|\\.)*)`/g)) {
    const text = m[1] ?? m[2] ?? m[3] ?? '';
    if (SQL_CHANGE_RE.test(text) && SQL_START_RE.test(readSqlStatements(text)[0]?.code ?? '')) found.push(text);
    if (found.length >= MAX_INLINE_SQL) break;
  }
  return found;
}

// ── putting it together ─────────────────────────────────────────────────────

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);

/** A command line that this one hands to another shell. */
function innerLine(name: string, args: string[], stdin: string | null): string | null {
  if (SHELLS.has(name)) {
    const at = args.findIndex((a) => /^-[a-z]*c$/i.test(a));
    return at !== -1 ? args[at + 1] ?? null : plain(args).length === 0 ? stdin : null;
  }
  if (name === 'powershell' || name === 'pwsh') {
    const at = args.findIndex((a) => /^-c(?:o(?:m(?:m(?:a(?:nd?)?)?)?)?)?$/i.test(a));
    return at !== -1 ? args.slice(at + 1).join(' ') : null;
  }
  if (name === 'eval') return args.join(' ');
  // `ssh host "terraform destroy"`: the last words are the command.
  if (name === 'ssh') return plain(args).slice(1).join(' ') || null;
  return null;
}

/** `databaseHost`: 'remote' when the hook saw that the project's database is on another machine. */
export function findDataLosses(text: string, databaseHost?: unknown): LossReport {
  const losses: DataLoss[] = [];
  const sql: string[] = [];
  const add = (loss: DataLoss | null) => { if (loss && !losses.some((l) => l.reason === loss.reason)) losses.push(loss); };

  const readLine = (line: string, depth: number) => {
    let mails = 0;
    for (const command of readShellCommands(line)) {
      mails += readCommand(command, depth);
    }
    if (mails > MANY_MAILS || (mails > 0 && repeats(line))) {
      add({ flag: 'bulk_delete', reason: 'deletes many emails in one go', action: 'security', base: 75, delta: 10 });
    }
  };

  const readCommand = ({ words, stdin }: ShellCommand, depth: number): number => {
    let mails = 0;
    for (const { name, args } of invocations(words)) {
      if (!asksForHelp(args)) {
        add(infrastructureLoss(name, args));
        add(schemaToolLoss(name, args, words, databaseHost));
      }
      add(httpClientLoss(name, args, stdin));
      add(windowsDeleteLoss([name, ...args]));
      mails = Math.max(mails, mailsDeleted(name, args));
      sql.push(...inlineSql(name, args, stdin));
      if (depth >= MAX_NESTING) continue;
      if (name === 'cmd') {
        const at = args.findIndex((a) => /^\/?(?:\/[a-z])*\/[ck]$/i.test(a));
        const rest = at === -1 ? [] : args.slice(at + 1);
        for (const inner of rest.length === 1 ? cmdCommands(rest[0] as string) : [rest]) {
          if (inner.length > 0) mails = Math.max(mails, readCommand({ words: inner, stdin: null, stdinUnseen: false }, depth + 1));
        }
      }
      const inner = innerLine(name, args, stdin);
      if (inner) readLine(inner, depth + 1);
    }
    return mails;
  };

  readLine(text, 0);
  return { losses, sql };
}
