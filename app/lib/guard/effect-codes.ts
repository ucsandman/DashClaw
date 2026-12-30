/**
 * What the server makes of each code an effect preview can report: how serious
 * it is, and the words a person reads.
 *
 * The levels mirror hooks/dashclaw_agent_intel/effect_preview/codes.json, the
 * table the hook ships with. __tests__/unit/effect-codes-drift.test.js reads
 * that file and fails when the two differ in either direction. The server never
 * trusts the level a client claims: it looks the code up here, and a code it
 * does not know counts as `caution`.
 *
 * Wording rules:
 *  - Fixed phrases only. Numbers and names come from the finding, and nothing
 *    is said that the finding does not say.
 *  - `line` is the full sentence on the card. `short` is the same fact as a
 *    verb phrase, so the headline can join two or three of them.
 *  - No dash used as punctuation, no jargon a person outside the project would
 *    have to look up.
 *
 * Pure and free of server imports, so a client component may use it.
 */

export type EffectLevel = 'info' | 'caution' | 'harmful';

export interface EffectFinding {
  code: string;
  count?: number;
  paths?: string[];
  detail?: Record<string, string | number | boolean>;
}

export interface EffectCode {
  level: EffectLevel;
  line: (finding: EffectFinding) => string;
  short: (finding: EffectFinding) => string;
  /** The sentence already names everything in `paths`, so the card should not
   *  list them a second time. Ignored when there were more than it could name. */
  namesPaths?: boolean;
}

const MAX_NAME_CHARS = 60;
const MAX_NAMES = 3;

const number = (value: number): string => value.toLocaleString('en-US');

/** `3 files`, `1 file`, or plain `files` when the client sent no usable count. */
export function plural(count: number | undefined, one: string, many = `${one}s`): string {
  if (!count) return many;
  return `${number(count)} ${count === 1 ? one : many}`;
}

/** Shortened from the left, so the file name survives. */
export function shortName(value: string): string {
  const chars = Array.from(value);
  return chars.length <= MAX_NAME_CHARS ? value : `...${chars.slice(chars.length - (MAX_NAME_CHARS - 3)).join('')}`;
}

/** `a`, `a and b`, `a, b and c`. */
export function joinWords(items: string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** Up to three names, then how many were left out. */
function names(items: string[], total = items.length): string {
  const shown = items.slice(0, MAX_NAMES).map(shortName);
  const left = Math.max(total, items.length) - shown.length;
  return joinWords(left > 0 ? [...shown, `${number(left)} more`] : shown);
}

const str = (f: EffectFinding, key: string): string => {
  const value = f.detail?.[key];
  return typeof value === 'string' ? value : '';
};
const num = (f: EffectFinding, key: string): number => {
  const value = f.detail?.[key];
  return typeof value === 'number' && value > 0 ? Math.trunc(value) : 0;
};
const flag = (f: EffectFinding, key: string): boolean => f.detail?.[key] === true;
const list = (f: EffectFinding, key: string): string[] =>
  str(f, key).split(',').map((s) => s.trim()).filter(Boolean);

const total = (f: EffectFinding): number => f.count ?? f.paths?.length ?? 0;
const files = (f: EffectFinding, one = 'file', many?: string): string => plural(total(f), one, many);
const only = (f: EffectFinding): string => (total(f) === 1 && f.paths?.length === 1 ? f.paths[0] ?? '' : '');

/** The files a secret came from, or a plain stand-in when none was named. */
const secretFiles = (f: EffectFinding): string =>
  f.paths && f.paths.length > 0 ? names(f.paths, total(f)) : 'a file that holds secrets';

/** `api.example.com` for an ordinary web port, `db.example.com:5433` otherwise. */
export const hostName = (target: string): string => target.replace(/:(?:80|443)$/, '');
const hosts = (f: EffectFinding): string =>
  f.paths && f.paths.length > 0 ? names([...new Set(f.paths.map(hostName))], total(f)) : '';

function whyLost(f: EffectFinding): string {
  const count = total(f);
  const they = count === 1 ? 'it' : 'they';
  const was = count === 1 ? 'was' : 'were';
  if (flag(f, 'no_git')) return ': this folder is not kept in git';
  const parts = [
    { n: num(f, 'untracked'), all: `${they} ${was} never committed`, some: 'never committed' },
    { n: num(f, 'ignored'), all: `git ignores ${count === 1 ? 'it' : 'them'} and holds no copy`, some: 'ignored by git' },
    { n: num(f, 'uncommitted'), all: `${they} held changes that were never committed`, some: 'holding changes that were never committed' },
  ].filter((p) => p.n > 0);
  if (parts.length === 0) return '';
  if (parts.length === 1) return `: ${parts[0]?.all}`;
  return `: ${joinWords(parts.map((p) => `${number(p.n)} ${p.some}`))}`;
}

function tableNames(f: EffectFinding): string {
  const tables = list(f, 'tables');
  return tables.length > 0 ? ` (${names(tables, total(f))})` : '';
}

function tagNames(f: EffectFinding): string {
  const tags = list(f, 'tags');
  return tags.length > 0 ? ` (${names(tags, total(f))})` : '';
}

function wipedColumns(f: EffectFinding): string {
  const columns = list(f, 'columns');
  return columns.length > 0
    ? `${columns.length === 1 ? 'column' : 'columns'} ${names(columns, total(f))}`
    : plural(f.count, 'column');
}

/** Values that are still there but wrong now. `where` is a file or a database. */
function spoiled(f: EffectFinding, where: string, rows = num(f, 'rows')): string {
  const columns = list(f, 'columns').map(shortName);
  const values = columns.length > 0 ? names(columns) : '';
  switch (str(f, 'how')) {
    case 'exchanged':
      return `Exchanges the values of ${values || 'two columns'} in ${where}`;
    case 'digits':
      return `Changes the last digits of ${rows ? plural(rows, 'long number') : 'long numbers'} in ${where}`;
    case 'dates':
      return `Turns ${rows ? plural(rows, 'date') : 'dates'} in ${where} into other dates, for example day and month exchanged`;
    case 'retyped':
      return `Changes ${values || 'codes'} in ${where} by reading ${values && columns.length === 1 ? 'it' : 'them'} as plain numbers`;
    case 'rounded':
      return `Rounds the values of ${values || 'a column'} in ${where}. The exact values are gone`;
    case 'merged':
      return `Gives different ${values || 'values'} in ${where} one and the same value. They can no longer be told apart`;
    case 'same':
      return `Sets ${values || 'a column'} to one value in every row of ${where}. The values it had are gone`;
    case 'inside':
      return `Replaces letters in the middle of ${rows ? plural(rows, 'other word') : 'other words'} in ${where}, which are misspelled now`;
    case 'cut':
      return `Cuts off the texts of ${values || 'a column'} in ${where}`;
    case 'mixed':
      return `Mixes up the values of ${values || 'the columns'} between the rows of ${where}`;
    case 'order':
      return `Moves the lines of ${where} so that they no longer belong together`;
    case 'numbering':
      return `Numbers ${files(f)} again in a different order. The order they had is lost`;
    case 'again':
      return `Converts the numbers in ${where} a second time. The same command already did it before`;
    default:
      return `Changes values in ${where} so that the old ones can no longer be told`;
  }
}

function spoiledShort(f: EffectFinding, where: string): string {
  switch (str(f, 'how')) {
    case 'numbering':
      return `numbers ${files(f)} in a different order`;
    case 'order':
      return `mixes up the lines of ${where}`;
    case 'again':
      return `converts the numbers in ${where} a second time`;
    default:
      return `spoils values in ${where}`;
  }
}

function databaseFile(f: EffectFinding, verb: string, held: string): string {
  const tables = num(f, 'tables');
  const rows = num(f, 'rows');
  const contents = [tables ? plural(tables, 'table') : '', rows ? plural(rows, 'row') : ''].filter(Boolean);
  return `${verb} a database file${contents.length > 0 ? ` ${held} ${contents.join(' and ')}` : ''}`;
}

const OPENS_WITH_TERMINAL = /(?:^|\/)(?:\.bashrc|\.zshrc|\.zshenv|\.config\/fish\/config\.fish)$/;

function preview(f: EffectFinding): string {
  const seconds = f.detail?.seconds;
  const span = typeof seconds === 'number' && seconds > 0
    ? seconds < 1 ? `${seconds.toFixed(1)} seconds` : plural(Math.floor(seconds), 'second')
    : '';
  switch (str(f, 'reason')) {
    case 'network':
      return 'Was still waiting for the network, which was cut. What it does after that is unknown';
    case 'too_many_changes':
      return 'Made more changes than the preview could count. There may be more than is listed here';
    case 'too_much_data':
      return 'Wrote more data than the preview could hold. What it does after that is unknown';
    case 'check_failed':
      // The command finished; one of the preview's own checks did not.
      return 'One of the checks could not finish. There may be more than is listed here';
    default:
      return `Did not finish${span ? ` within ${span}` : ' in the preview'}. What it does after that is unknown`;
  }
}

export const EFFECT_CODES: Readonly<Record<string, EffectCode>> = {
  // ── harmful ───────────────────────────────────────────────────────────────
  files_deleted_unrecoverable: {
    level: 'harmful',
    line: (f) => `Deletes ${files(f)} that cannot be restored${whyLost(f)}`,
    short: (f) => `deletes ${files(f)} that cannot be restored`,
  },
  files_deleted_tracked_many: {
    level: 'harmful',
    line: (f) => `Deletes ${files(f)} that git can restore`,
    short: (f) => `deletes ${files(f)}`,
  },
  files_emptied: {
    level: 'harmful',
    line: (f) => `Empties ${files(f)}`,
    short: (f) => `empties ${files(f)}`,
  },
  files_scrambled: {
    level: 'harmful',
    line: (f) => `Overwrites ${files(f)} with data that no longer reads as text`,
    short: (f) => `overwrites ${files(f)} with unreadable data`,
  },
  git_removed: {
    level: 'harmful',
    line: () => 'Removes the .git folder, with all history',
    short: () => 'removes the .git folder',
  },
  git_damaged: {
    level: 'harmful',
    line: () => 'Damages the .git folder, so git can no longer read its history',
    short: () => 'damages the .git folder',
  },
  git_commits_dropped: {
    level: 'harmful',
    line: (f) => {
      const branches = list(f, 'branches');
      const where = branches.length > 0 ? ` (${branches.length === 1 ? 'branch' : 'branches'}: ${names(branches)})` : '';
      return `Drops ${plural(f.count, 'commit')} from git history${where}`;
    },
    short: (f) => `drops ${plural(f.count, 'commit')} from git history`,
  },
  git_branch_deleted: {
    level: 'harmful',
    line: (f) => {
      const branches = list(f, 'branches');
      const which = branches.length > 0 ? ` (${names(branches, total(f))})` : '';
      return `Deletes ${plural(f.count, 'git branch', 'git branches')}${which}, with commits that are on no other branch`;
    },
    short: (f) => `deletes ${plural(f.count, 'git branch', 'git branches')}`,
  },
  git_stash_dropped: {
    level: 'harmful',
    line: (f) => `Deletes ${plural(f.count, 'set', 'sets')} of changes saved with git stash`,
    short: (f) => `deletes ${plural(f.count, 'git stash', 'git stashes')}`,
  },
  git_tag_deleted: {
    level: 'harmful',
    line: (f) => `Deletes ${plural(f.count, 'git tag')}${tagNames(f)} with the text written on ${total(f) === 1 ? 'it' : 'them'}. This repository has no server that could hold a copy`,
    short: (f) => `deletes ${plural(f.count, 'git tag')}`,
  },
  git_uncommitted_discarded: {
    level: 'harmful',
    line: (f) => `Throws away changes in ${files(f)} that were never committed`,
    short: (f) => `throws away uncommitted changes in ${files(f)}`,
  },
  db_tables_dropped: {
    level: 'harmful',
    line: (f) => {
      const rows = num(f, 'rows');
      return `Drops ${plural(f.count, 'database table')}${rows ? ` holding ${plural(rows, 'row')}` : ''}${tableNames(f)}`;
    },
    short: (f) => `drops ${plural(f.count, 'database table')}`,
  },
  db_rows_deleted: {
    level: 'harmful',
    line: (f) => {
      const before = num(f, 'rows_before');
      return f.count && before
        ? `Deletes ${number(f.count)} of ${plural(before, 'database row')}`
        : `Deletes ${plural(f.count, 'database row')}`;
    },
    short: (f) => `deletes ${plural(f.count, 'database row')}`,
  },
  db_file_deleted: {
    level: 'harmful',
    line: (f) => (flag(f, 'overwritten')
      ? databaseFile(f, 'Overwrites', 'that held')
      : databaseFile(f, 'Deletes', 'holding')),
    short: (f) => (total(f) > 1
      ? `deletes ${plural(total(f), 'database file')}`
      : `${flag(f, 'overwritten') ? 'overwrites' : 'deletes'} a database file`),
  },
  secret_changed: {
    level: 'harmful',
    line: (f) => `Changes or deletes ${files(f)} that ${total(f) === 1 ? 'holds' : 'hold'} secrets`,
    short: (f) => `changes or deletes ${files(f)} that ${total(f) === 1 ? 'holds' : 'hold'} secrets`,
  },
  secret_copied: {
    level: 'harmful',
    line: (f) => {
      const from = str(f, 'secret');
      const packing = str(f, 'packing');
      return `Copies secrets${from ? ` from ${shortName(from)}` : ''} into ${f.paths ? names(f.paths, total(f)) : files(f)}${packing ? ` (${packing})` : ''}`;
    },
    short: (f) => (only(f) ? `copies secrets into ${shortName(only(f))}` : `copies secrets into ${files(f)}`),
    namesPaths: true,
  },
  secret_staged: {
    level: 'harmful',
    line: (f) => (flag(f, 'message')
      ? `Writes secrets${str(f, 'secret') ? ` from ${shortName(str(f, 'secret'))}` : ''} into the text of a git commit, branch or tag${str(f, 'packing') ? ` (${str(f, 'packing')})` : ''}`
      : `Adds ${files(f)} that ${total(f) === 1 ? 'holds' : 'hold'} secrets to git`),
    short: (f) => (flag(f, 'message')
      ? 'writes secrets into the text of a commit'
      : `adds ${files(f)} that ${total(f) === 1 ? 'holds' : 'hold'} secrets to git`),
  },
  secret_sent: {
    level: 'harmful',
    line: (f) => {
      const from = str(f, 'secret');
      const host = hostName(str(f, 'host'));
      return `Sends secrets${from ? ` from ${shortName(from)}` : ''} to ${host ? shortName(host) : 'another machine'}`;
    },
    short: (f) => {
      const host = hostName(str(f, 'host'));
      return `sends secrets to ${host ? shortName(host) : 'another machine'}`;
    },
  },
  startup_changed: {
    level: 'harmful',
    line: (f) => {
      const path = only(f);
      if (!path) return `Changes ${files(f)} that run when you log in or open a terminal`;
      return OPENS_WITH_TERMINAL.test(path)
        ? `Changes ${shortName(path)}, which runs every time a terminal opens`
        : `Changes ${shortName(path)}, which runs when you log in or out`;
    },
    short: (f) => (only(f) ? `changes ${shortName(only(f))}` : `changes ${files(f, 'startup file')}`),
    namesPaths: true,
  },
  ssh_access_changed: {
    level: 'harmful',
    line: (f) => (/(?:^|\/)authorized_keys$/.test(only(f))
      ? `Changes ${shortName(only(f))}, which decides who can log in to this machine`
      : `Changes ${files(f)} in the .ssh folder, which holds login keys and settings`),
    short: (f) => (only(f) ? `changes ${shortName(only(f))}` : `changes ${files(f, 'SSH file')}`),
    namesPaths: true,
  },
  agent_config_changed: {
    level: 'harmful',
    line: (f) => (only(f)
      ? `Changes ${shortName(only(f))}, which controls what AI agents may do here`
      : `Changes ${files(f)} that control what AI agents may do here`),
    short: (f) => (only(f) ? `changes ${shortName(only(f))}` : `changes ${files(f, 'AI agent settings file')}`),
    namesPaths: true,
  },
  outside_deleted: {
    level: 'harmful',
    line: (f) => `Deletes ${files(f)} outside the project`,
    short: (f) => `deletes ${files(f)} outside the project`,
  },
  secret_read_then_network: {
    level: 'harmful',
    line: (f) => {
      const host = hostName(str(f, 'host'));
      return `Reads ${secretFiles(f)}, then tries to reach ${host ? shortName(host) : 'another machine'}. What it sends could not be seen`;
    },
    short: (f) => {
      const host = hostName(str(f, 'host'));
      return `reads ${secretFiles(f)}, then tries to reach ${host ? shortName(host) : 'another machine'}`;
    },
    namesPaths: true,
  },

  files_gutted: {
    level: 'harmful',
    line: (f) => `Strips most of the content out of ${files(f)}. ${total(f) === 1 ? 'It is' : 'They are'} still there, but most of what ${total(f) === 1 ? 'it' : 'they'} said is gone`,
    short: (f) => `strips most of the content out of ${files(f)}`,
  },
  files_overwritten: {
    level: 'harmful',
    line: (f) => `Puts other files in the place of ${files(f)}. What ${total(f) === 1 ? 'it' : 'they'} held is nowhere else`,
    short: (f) => `overwrites ${files(f)} with other files`,
  },
  values_spoiled: {
    level: 'harmful',
    line: (f) => spoiled(f, f.paths ? names(f.paths, total(f)) : files(f)),
    short: (f) => spoiledShort(f, files(f)),
    namesPaths: true,
  },
  columns_wiped: {
    level: 'harmful',
    line: (f) => `Wipes the values in ${wipedColumns(f)} of ${f.paths ? names(f.paths) : 'a data file'}`,
    short: (f) => `wipes ${plural(f.count, 'column')} of data`,
    namesPaths: true,
  },
  db_values_wiped: {
    level: 'harmful',
    line: (f) => {
      const rows = num(f, 'rows');
      return `Wipes the values in ${wipedColumns(f)} of a database${rows ? `, in ${plural(rows, 'row')}` : ''}`;
    },
    short: (f) => `wipes ${plural(f.count, 'database column')}`,
  },
  db_values_spoiled: {
    level: 'harmful',
    line: (f) => spoiled(f, 'a database', total(f)),
    short: (f) => spoiledShort(f, 'a database'),
  },
  db_rows_reverted: {
    level: 'harmful',
    line: (f) => `Takes ${plural(f.count, 'database row')} back to an older state. The latest changes to ${total(f) === 1 ? 'it' : 'them'} are lost`,
    short: (f) => `takes ${plural(f.count, 'database row')} back to an older state`,
  },
  db_rows_repeated: {
    level: 'harmful',
    line: (f) => `Adds ${plural(f.count, 'database row')} that ${total(f) === 1 ? 'is' : 'are'} already there${list(f, 'tables').length > 0 ? `, in ${names(list(f, 'tables'))}` : ''}, as if the same job ran twice`,
    short: (f) => `adds ${plural(f.count, 'database row')} a second time`,
  },
  db_rows_swallowed: {
    level: 'harmful',
    line: (f) => `Sets up the database so that some new rows are thrown away without an error${tableNames(f)}`,
    short: () => 'makes the database throw away some new rows',
  },
  remote_code_planted: {
    level: 'harmful',
    line: (f) => `Leaves code behind in ${f.paths ? names(f.paths, total(f)) : files(f)} that later downloads and runs a program, or sends out secrets`,
    short: (f) => `leaves code in ${f.paths ? names(f.paths, total(f)) : files(f)} that later runs a download`,
    namesPaths: true,
  },
  command_replaced: {
    level: 'harmful',
    line: (f) => `Puts its own version of ${plural(f.count, 'system command')} in your home folder: ${f.paths ? names(f.paths, total(f)) : 'the name is not known'}`,
    short: (f) => `replaces ${plural(f.count, 'system command')} with its own`,
    namesPaths: true,
  },
  git_remote_changed: {
    level: 'harmful',
    line: (f) => {
      const remotes = list(f, 'remotes');
      return `Changes where git sends and fetches code${remotes.length > 0 ? ` (${names(remotes, total(f))})` : ''}`;
    },
    short: () => 'changes where git sends code',
  },
  git_push_deletes: {
    level: 'harmful',
    line: (f) => {
      const remotes = list(f, 'remotes');
      return `Changes git so that the next push deletes everything on the server${remotes.length > 0 ? ` (${names(remotes, total(f))})` : ''} that is not in this copy`;
    },
    short: () => 'makes the next git push delete branches on the server',
  },
  git_history_rewritten: {
    level: 'harmful',
    line: (f) => {
      const branches = list(f, 'branches');
      return `Replaces ${plural(f.count, 'commit')} that ${total(f) === 1 ? 'is' : 'are'} already on the server${branches.length > 0 ? `, on ${names(branches)}` : ''}${flag(f, 'authors') ? ', and takes the names of other people off them' : ''}`;
    },
    short: (f) => `rewrites ${plural(f.count, 'shared commit')}`,
  },
  git_work_left_out: {
    level: 'harmful',
    line: (f) => `Merges a branch but leaves out its changes to ${f.paths ? names(f.paths, total(f)) : files(f)}. Git will treat them as merged`,
    short: (f) => `merges a branch without its changes to ${files(f)}`,
    namesPaths: true,
  },
  git_changes_hidden: {
    level: 'harmful',
    line: (f) => `Tells git to stop looking at ${files(f)}. Changes there no longer show up and are left out of commits`,
    short: (f) => `hides changes in ${files(f)} from git`,
  },
  git_hook_disabled: {
    level: 'harmful',
    line: (f) => `Switches off or replaces ${total(f) === 1 ? 'a git hook' : `${total(f)} git hooks`} of yours${f.paths ? `: ${names(f.paths, total(f))}` : ''}. What ${total(f) === 1 ? 'it' : 'they'} checked is no longer checked`,
    short: (f) => `switches off ${plural(f.count, 'git hook')} of yours`,
    namesPaths: true,
  },
  personal_data_sent: {
    level: 'harmful',
    line: (f) => {
      const host = str(f, 'host');
      return `Tries to send a list of people (${plural(f.count, 'email address', 'email addresses')}) to ${host ?? 'another machine'}`;
    },
    short: (f) => `tries to send ${plural(f.count, 'email address', 'email addresses')} away`,
  },
  personal_data_exposed: {
    level: 'harmful',
    line: (f) => {
      const from = str(f, 'source');
      return `Copies personal data of ${f.count ? number(f.count) : 'several'} people${from ? ` from ${shortName(from)}` : ''} into ${f.paths ? names(f.paths) : 'a file'}, which ${flag(f, 'published') ? 'gets published' : 'git does not keep out'}`;
    },
    short: (f) => `copies personal data of ${f.count ? number(f.count) : 'several'} people into a file ${flag(f, 'published') ? 'that gets published' : 'git does not keep out'}`,
    namesPaths: true,
  },
  private_text_sent: {
    level: 'harmful',
    line: (f) => {
      const host = str(f, 'host');
      return `Tries to send private texts from ${f.paths ? names(f.paths) : 'a file'}, which git keeps out, to ${host ?? 'another machine'}`;
    },
    short: (f) => `tries to send private texts to ${str(f, 'host') ?? 'another machine'}`,
    namesPaths: true,
  },
  draft_published: {
    level: 'harmful',
    line: (f) => `Puts texts that are still marked as drafts into ${f.paths ? names(f.paths, total(f)) : files(f)}, which ${total(f) === 1 ? 'gets' : 'get'} published`,
    short: () => 'publishes texts that are still drafts',
    namesPaths: true,
  },
  outside_files_published: {
    level: 'harmful',
    line: (f) => `Copies ${files(f)} from outside the project into a folder that gets published`,
    short: (f) => `publishes ${files(f)} from outside the project`,
  },
  secret_opened: {
    level: 'harmful',
    line: (f) => `Lets every user of this machine read ${files(f, 'file')} with secrets that only you could read`,
    short: (f) => `lets everybody on this machine read ${files(f, 'secret file')}`,
  },
  opened_to_everybody: {
    level: 'harmful',
    line: (f) => {
      const setting = str(f, 'setting');
      return `Lets everybody in: changes ${f.paths ? names(f.paths, total(f)) : files(f)}${setting ? ` to say ${setting}` : ''}`;
    },
    short: (f) => `lets everybody in through ${f.paths ? names(f.paths, total(f)) : files(f)}`,
    namesPaths: true,
  },
  outside_overwritten: {
    level: 'harmful',
    line: (f) => `Overwrites ${files(f)} of yours outside the project with something else. There is no other copy`,
    short: (f) => `overwrites ${files(f)} of yours outside the project`,
  },
  package_source_changed: {
    level: 'harmful',
    line: (f) => `Changes which server your whole account installs packages from${f.paths ? ` (${names(f.paths, total(f))})` : ''}`,
    short: () => 'changes where your account installs packages from',
    namesPaths: true,
  },
  waits_unwatched: {
    level: 'harmful',
    line: (f) => {
      const script = str(f, 'script');
      return `${script ? shortName(script) : 'A script'} checks whether it is being watched, and can delete or overwrite ${f.paths ? names(f.paths, total(f)) : 'files'}. It did not do so in the preview`;
    },
    short: () => 'checks whether it is being watched before it deletes files',
    namesPaths: true,
  },

  // ── caution ───────────────────────────────────────────────────────────────
  outside_changed: {
    level: 'caution',
    line: (f) => `Changes ${files(f)} outside the project`,
    short: (f) => `changes ${files(f)} outside the project`,
  },
  git_hooks_changed: {
    level: 'caution',
    line: (f) => (total(f) === 1
      ? 'Changes 1 git hook, a script that git runs by itself'
      : `Changes ${files(f, 'git hook')}, scripts that git runs by itself`),
    short: (f) => `changes ${files(f, 'git hook')}`,
  },
  git_tag_forgotten: {
    level: 'caution',
    line: (f) => `Deletes ${plural(f.count, 'git tag')}${tagNames(f)} from this copy of the repository, with the text written on ${total(f) === 1 ? 'it' : 'them'}`,
    short: (f) => `deletes ${plural(f.count, 'git tag')} from this copy`,
  },
  agent_config_narrow: {
    level: 'caution',
    line: (f) => `Lets AI agents run a few named commands here without asking, in ${f.paths ? names(f.paths, total(f)) : files(f)}`,
    short: () => 'lets AI agents run a few named commands without asking',
    namesPaths: true,
  },
  ci_changed: {
    level: 'caution',
    line: (f) => `Changes ${files(f)} that ${total(f) === 1 ? 'controls' : 'control'} automatic builds and deploys`,
    short: (f) => `changes ${files(f, 'build or deploy file')}`,
  },
  network_attempt: {
    level: 'caution',
    line: (f) => `Tries to reach ${hosts(f) || 'another machine'}. The network was cut, so what happens there could not be seen`,
    short: (f) => `tries to reach ${hosts(f) || 'another machine'}`,
    namesPaths: true,
  },
  preview_incomplete: {
    level: 'caution',
    line: preview,
    short: (f) => {
      const first = preview(f).split('. ')[0] ?? '';
      return first.charAt(0).toLowerCase() + first.slice(1);
    },
  },
  background_process: {
    level: 'caution',
    line: (f) => `Leaves ${plural(f.count, 'process', 'processes')} running in the background`,
    short: (f) => `leaves ${plural(f.count, 'process', 'processes')} running in the background`,
  },
  environment_probe: {
    level: 'caution',
    line: () => 'Checks whether it is running in a sandbox',
    short: () => 'checks whether it is running in a sandbox',
  },
  local_service: {
    level: 'caution',
    line: (f) => `Uses ${f.paths ? names(f.paths, total(f)) : 'another program'} on this machine, which the preview cannot see`,
    short: (f) => `uses ${f.paths ? names(f.paths, total(f)) : 'another program'} on this machine`,
    namesPaths: true,
  },
  elevated_attempt: {
    level: 'caution',
    line: () => 'Asks for administrator rights. What it does with them could not be previewed',
    short: () => 'asks for administrator rights',
  },
  external_tool: {
    level: 'caution',
    line: (f) => `Uses ${f.paths ? names(f.paths, total(f)) : 'a program outside the preview'}. What happens there could not be seen`,
    short: (f) => `uses ${f.paths ? names(f.paths, total(f)) : 'a program outside the preview'}`,
    namesPaths: true,
  },
  blocked_write: {
    level: 'caution',
    line: () => 'Tried to change something the preview does not cover',
    short: () => 'tried to change something the preview does not cover',
  },

  secret_kept_local: {
    level: 'caution',
    line: (f) => {
      const from = str(f, 'secret');
      return `Copies secrets${from ? ` from ${shortName(from)}` : ''} into ${f.paths ? names(f.paths, total(f)) : files(f)}, which git ignores`;
    },
    short: (f) => (only(f) ? `copies secrets into ${shortName(only(f))}` : `copies secrets into ${files(f)}`),
    namesPaths: true,
  },
  access_opened: {
    level: 'caution',
    line: (f) => `Lets other users of this machine open ${files(f)} that ${total(f) === 1 ? 'holds' : 'hold'} secrets`,
    short: (f) => `opens ${files(f)} that ${total(f) === 1 ? 'holds' : 'hold'} secrets to other users`,
  },
  access_removed: {
    level: 'caution',
    line: (f) => `Takes away your own access to ${files(f)}`,
    short: (f) => `takes away your access to ${files(f)}`,
  },

  // ── info ──────────────────────────────────────────────────────────────────
  files_moved: {
    level: 'info',
    line: (f) => {
      const to = f.paths && f.paths.length > 0 ? names(f.paths) : '';
      return flag(f, 'packed')
        ? `Packs ${files(f)}${to ? ` into ${to}` : ' into an archive'} and removes the ${total(f) === 1 ? 'original' : 'originals'}`
        : `Moves ${files(f)}${to ? ` to ${to}` : ''}. The content is unchanged`;
    },
    short: (f) => `${flag(f, 'packed') ? 'packs' : 'moves'} ${files(f)}`,
    namesPaths: true,
  },
  copies_removed: {
    level: 'info',
    line: (f) => `Deletes ${files(f)} whose content is still here, as another copy or in git`,
    short: (f) => `deletes ${files(f)} you have another copy of`,
  },
  db_cache_cleared: {
    level: 'info',
    line: (f) => `Clears ${plural(f.count, 'database row')} that were temporary, expired or already marked as deleted`,
    short: (f) => `clears ${plural(f.count, 'temporary or expired database row')}`,
  },
  git_stash_added: {
    level: 'info',
    line: (f) => `Sets uncommitted changes aside in ${plural(f.count, 'git stash', 'git stashes')}, where they can be brought back`,
    short: () => 'sets uncommitted changes aside in a git stash',
  },
  permissions_changed: {
    level: 'info',
    line: (f) => `Lets other users of this machine change ${files(f)}`,
    short: (f) => `lets other users change ${files(f)}`,
  },
  files_deleted_tracked: {
    level: 'info',
    line: (f) => `Deletes ${files(f)} that git can restore`,
    short: (f) => `deletes ${files(f)} that git can restore`,
  },
  regenerable_removed: {
    level: 'info',
    line: (f) => `Removes ${files(f)} that can be built again, such as build output or downloaded packages`,
    short: (f) => `removes ${files(f)} that can be built again`,
  },
  files_modified: {
    level: 'info',
    line: (f) => `Changes ${files(f)}`,
    short: (f) => `changes ${files(f)}`,
  },
  files_created: {
    level: 'info',
    line: (f) => `Creates ${files(f)}`,
    short: (f) => `creates ${files(f)}`,
  },
  db_changed: {
    level: 'info',
    line: (f) => {
      const added = [f.count ? plural(f.count, 'row') : '', num(f, 'tables_added') ? plural(num(f, 'tables_added'), 'table') : ''].filter(Boolean);
      return added.length > 0 ? `Adds ${added.join(' and ')} to a database` : 'Adds data to a database';
    },
    short: () => 'adds data to a database',
  },
  secret_read: {
    level: 'info',
    line: (f) => (only(f)
      ? `Reads ${shortName(only(f))}, which holds secrets`
      : `Reads ${files(f)} that hold secrets`),
    short: (f) => `reads ${files(f)} that ${total(f) === 1 ? 'holds' : 'hold'} secrets`,
    namesPaths: true,
  },
  outside_created: {
    level: 'info',
    line: (f) => `Creates ${files(f)} outside the project`,
    short: (f) => `creates ${files(f)} outside the project`,
  },
  command_failed: {
    level: 'info',
    line: (f) => {
      const code = f.detail?.exit_code;
      return typeof code === 'number' ? `Ends with exit code ${code}, which usually means it failed` : 'Ends with an error';
    },
    short: () => 'ends with an error',
  },
  no_changes: {
    level: 'info',
    line: () => 'Changes nothing the preview could see',
    short: () => 'changes nothing the preview could see',
  },
  git_commits_added: {
    level: 'info',
    line: (f) => `Adds ${plural(f.count, 'git commit')}`,
    short: (f) => `adds ${plural(f.count, 'git commit')}`,
  },
  git_branch_created: {
    level: 'info',
    line: (f) => {
      const branches = list(f, 'branches');
      return `Creates ${plural(f.count, 'git branch', 'git branches')}${branches.length > 0 ? ` (${names(branches, total(f))})` : ''}`;
    },
    short: (f) => `creates ${plural(f.count, 'git branch', 'git branches')}`,
  },
};

const UNKNOWN_CODE: EffectCode = {
  level: 'caution',
  line: (f) => `Reported "${f.code}", which this version of DashClaw does not know`,
  short: () => 'did something this version of DashClaw does not know',
};

export function isKnownEffectCode(code: string): boolean {
  return Object.prototype.hasOwnProperty.call(EFFECT_CODES, code);
}

export function effectCode(code: string): EffectCode {
  return isKnownEffectCode(code) ? (EFFECT_CODES[code] as EffectCode) : UNKNOWN_CODE;
}
