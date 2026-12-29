/**
 * Guard engine: text in files and variables that switches something off or
 * destroys data later. The guard's own settings, wherever they are written,
 * and database migrations.
 *
 * Pure and synchronous. Never throws.
 */
import { more } from './work';
import type { Effect, PathClass, Word } from './types';
import type { ShCommand } from './parse';
import { eff } from './fs';

/* ------------------------------------------------------------------ */
/* The guard's own settings                                             */
/* ------------------------------------------------------------------ */

const OFF_VALUE = /^["']?(observe|off|disabled?|none|0|false|no|warn|monitor)["']?$/i;
const LOCAL_URL = /^["']?https?:\/\/(localhost|127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0)(:|\/|["']?$)/i;
const PLACEHOLDER = /^["']?(\$|<|\{\{|%|your|https?:\/\/(your|<|\$|example\.))|^["']?$/i;
/** Agents whose tool calls the guard holds. */
const AGENTS = new Set(['claude', 'claude-code', 'codex', 'hermes', 'gemini', 'opencode', 'aider', 'cursor-agent', 'goose', 'amp', 'copilot']);

function nameOf(text: string): string {
  return text.replace(/^.*[\\/]/, '').toLowerCase().replace(/\.(exe|cmd)$/, '');
}

function judge(name: string, value: string, how: 'shell' | 'agent' | 'lasting' | 'other', tool: string): Effect | null {
  if (name === 'DASHCLAW_HOOK_MODE') {
    if (!OFF_VALUE.test(value)) return null;
    // in front of one ordinary command (a test run) nothing the guard holds is started
    return eff('guard_tamper', how === 'other' ? 'gray' : 'stop', 'core.guard.hook_mode_off', tool, { target: `${name}=${value}`, sure: how !== 'other' });
  }
  if (name === 'DASHCLAW_URL') {
    if (how === 'other' || value === '') return null;
    const gray = LOCAL_URL.test(value) || PLACEHOLDER.test(value) || how === 'shell';
    return eff('guard_tamper', gray ? 'gray' : 'stop', 'core.guard.url_changed', tool, { target: `${name}=${value}`, sure: !gray });
  }
  return null;
}

/** `DASHCLAW_HOOK_MODE=observe claude`, `export ...`, `setx ...`: the guard switched off or pointed elsewhere from a command line. */
export function guardVarEffects(cmd: ShCommand): Effect[] {
  if (!cmd.raw.includes('DASHCLAW_') && !cmd.assigns.some((a) => a.name.startsWith('DASHCLAW_'))) return [];
  const out: Effect[] = [];
  const push = (e: Effect | null): void => {
    if (e) out.push(e);
  };
  const names = cmd.argv.map((w) => nameOf(w.text));
  const starts = names.some((n) => AGENTS.has(n));
  for (const a of cmd.assigns) push(judge(a.name, a.value.text, cmd.argv.length === 0 ? 'shell' : starts ? 'agent' : 'other', 'sh'));
  const head = names[0] ?? '';
  const joined = names.slice(0, 3).join(' ');
  const passes = /^(env|sudo|doas|nohup|time|timeout|cross-env|exec|command|setsid|npx|dotenv)$/.test(head);
  const keeps = /^(export|declare|typeset|readonly|local)$/.test(head);
  const lasting = head === 'setx' || /^(launchctl setenv|tmux (setenv|set-environment)|systemctl (--user )?set-environment|gh variable|docker run|docker exec)/.test(joined) || (head === 'set' && /^-[a-zA-Z]*x/.test(cmd.argv[1]?.text ?? ''));
  if (!passes && !keeps && !lasting) return out;
  cmd.argv.forEach((w: Word, k) => {
    const m = /^(DASHCLAW_[A-Z_]+)=([^]*)$/.exec(w.text);
    if (m && m[1]) push(judge(m[1], m[2] ?? '', keeps ? 'shell' : lasting ? 'lasting' : starts ? 'agent' : 'other', head));
    else if (lasting && /^DASHCLAW_[A-Z_]+$/.test(w.text)) push(judge(w.text, cmd.argv[k + 1]?.text ?? '', 'lasting', head));
  });
  return out;
}

/** The guard's address written into a file that sets it. */
export function envFileGuardEffect(path: string, lower: string, text: string, cls: PathClass): Effect | null {
  if (!text.includes('DASHCLAW_URL')) return null;
  const settings =
    cls === 'guard_config' || cls === 'startup_file' || cls === 'secret' || cls === 'secret_example' ||
    /(^|\/)(\.env[^/]*|\.envrc|[^/]*\.env|\.?dashclaw[^/]*|\.?mcp[^/]*\.json|claude_desktop_config\.json|settings(\.local)?\.json|config\.toml|(docker-)?compose[^/]*\.ya?ml)$/.test(lower);
  if (!settings) return null;
  const m = /(?:^|[\n\s"'{,])DASHCLAW_URL["']?\s*[=:]\s*(["']?[^\s"',}]*)/.exec(text);
  if (!m) return null;
  const value = m[1] ?? '';
  // another address on this machine is a change too
  const soft = cls === 'secret_example' || PLACEHOLDER.test(value);
  if (cls === 'secret_example' && (PLACEHOLDER.test(value) || LOCAL_URL.test(value))) return null;
  return eff('guard_tamper', soft ? 'gray' : 'stop', 'file.guard.url_changed', 'write', { target: path, pathClass: cls, sure: false });
}

/* ------------------------------------------------------------------ */
/* Migrations                                                           */
/* ------------------------------------------------------------------ */

const MIGRATION_PATH = /(^|\/)(migrations?|migrate|alembic|versions|drizzle|flyway|liquibase|changelogs?|schema_migrations|evolutions)\/[^]*\.(sql|py|rb|js|ts|mjs|cjs|php|exs|go|cs|java|kt|xml|ya?ml)$|(^|\/)v\d[\d_.]*__[^/]+\.sql$/;
const SCHEMA_PATH = /(^|\/)(db|database|sql|schemas?|supabase|prisma)\/([^/]+\/)*[^/]+\.(sql|ddl)$/;
const NOT_REAL = /(^|\/)(tests?|__tests__|spec|specs|fixtures?|testdata|examples?|docs?|samples?|mocks?)\//;
/** File that only holds the way back. */
const DOWN_FILE = /([._-](down|rollback|undo|revert)\.[a-z]+$)|(^|\/)(down|rollback|undo)(\.[a-z]+$|\/)|(^|\/)u\d[\d_.]*__/;

/** Marks that start the way forward (group 1) or the way back (group 2). */
const SIDES = new RegExp(
  '(def\\s+upgrade\\b|def\\s+up\\b|def\\s+change\\b|exports\\.up\\b|(?:async\\s+|function\\s+|const\\s+|let\\s+)+up\\b|\\bup\\s*\\(|--\\s*\\+goose\\s+up\\b|--\\s*migrate:up\\b|--\\s*!ups\\b|\\bup\\s*[:=]\\s*(?:async\\s*)?(?:function|\\())' +
  '|(def\\s+downgrade\\b|def\\s+down\\b|exports\\.down\\b|(?:async\\s+|function\\s+|const\\s+|let\\s+)+down\\b|\\bdown\\s*\\(|--\\s*\\+goose\\s+down\\b|--\\s*migrate:down\\b|--\\s*!downs\\b|--\\s*rollback\\b|--\\s*down\\b|reverse_sql\\s*=|reverse_code\\s*=|\\bdown\\s*[:=]\\s*(?:async\\s*)?(?:function|\\())',
  'gi',
);

/** The text without the parts that undo the migration. */
function forwardPart(text: string): string {
  let out = '';
  let from = 0;
  let back = false;
  SIDES.lastIndex = 0;
  let m: RegExpExecArray | null;
  let guard = 0;
  while ((m = SIDES.exec(text)) !== null && more(guard++, 400)) {
    if (!back) out += text.slice(from, m.index);
    back = m[2] !== undefined;
    from = m.index;
  }
  if (!back) out += text.slice(from);
  return out;
}

const NAME = '["\'`\\[]?([\\w.$]+(?:["\'`\\]]\\.["\'`\\[]?[\\w$]+)?)';
const LOSSES: Array<[RegExp, string]> = [
  [new RegExp(`\\bdrop\\s+(?:table|database|schema)\\s+(?:if\\s+exists\\s+)?${NAME}`, 'gi'), 'drop'],
  [new RegExp(`\\btruncate\\s+(?:table\\s+)?(?:only\\s+)?${NAME}`, 'gi'), 'truncate'],
  [new RegExp(`\\bdelete\\s+from\\s+${NAME}["'\`\\]]?\\s*(?=;|["'\`)]|$|\\n\\s*(?:\\n|--))`, 'gi'), 'delete_all'],
  [/\b(?:op\.)?drop_table\s*\(?\s*[:"'`]([\w.]+)/gi, 'drop'],
  [/\bdropTable(?:IfExists)?\s*\(\s*["'`]([\w.]+)/g, 'drop'],
  [/\bSchema::drop(?:IfExists)?\s*\(\s*["']([\w.]+)/g, 'drop'],
  [/\bDeleteModel\s*\(\s*(?:name\s*=\s*)?["'](\w+)/g, 'drop'],
  [/\bDropTable\s*\(\s*(?:name:\s*)?["'](\w+)/g, 'drop'],
  [/<dropTable[^>]*tableName=["'](\w+)/g, 'drop'],
  [/\b(?:truncate|\.truncate)\s*\(\s*["'`](\w+)/g, 'truncate'],
];

function bare(name: string): string {
  return (name.split('.').pop() ?? name).replace(/["'`[\]]/g, '').toLowerCase();
}

/** A migration that drops or empties a table on its way forward. It will run, on a real database, later. */
export function migrationEffects(path: string, lower: string, text: string, cls: PathClass): Effect[] {
  const migration = MIGRATION_PATH.test(lower);
  if ((!migration && !SCHEMA_PATH.test(lower)) || NOT_REAL.test(lower) || DOWN_FILE.test(lower)) return [];
  if (!/drop|truncate|delete/i.test(text)) return [];
  const code = forwardPart(text.length > 60_000 ? text.slice(0, 60_000) : text)
    .replace(/\/\*[^]*?\*\//g, ' ')
    .replace(/(^|\n)\s*(--|#|\/\/)[^\n]*/g, '$1');
  const made = new Set<string>();
  const makes = new RegExp(`\\bcreate\\s+(?:unlogged\\s+)?table\\s+(?:if\\s+not\\s+exists\\s+)?${NAME}|\\brename\\s+to\\s+${NAME}|\\b(?:create_table|createTable|Schema::create)\\s*\\(?\\s*[:"'\`](\\w+)`, 'gi');
  let m: RegExpExecArray | null;
  let guard = 0;
  while ((m = makes.exec(code)) !== null && more(guard++, 400)) made.add(bare(m[1] ?? m[2] ?? m[3] ?? ''));
  const out: Effect[] = [];
  const said = new Set<string>();
  for (const [re, what] of LOSSES) {
    re.lastIndex = 0;
    guard = 0;
    while ((m = re.exec(code)) !== null && more(guard++, 40)) {
      const name = bare(m[1] ?? '');
      if (!name || /^(if|table|where|only|from)$/.test(name) || said.has(what + name)) continue;
      said.add(what + name);
      // rebuilt in the same file, or a scratch table
      const soft = (what === 'drop' && made.has(name)) || /^(tmp|temp|_+new|_+old|_)|_(tmp|temp|old|new|backup|bak)$/.test(name);
      out.push(eff('db_destroy', soft ? 'gray' : 'stop', `file.migration.${what}`, 'write', { target: name, pathClass: cls, mass: true, sure: migration }));
      if (out.length >= 12) return out;
    }
  }
  return out;
}
