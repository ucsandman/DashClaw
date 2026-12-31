/**
 * Guard engine, data area: readers for ORM and migration tools.
 *
 * These tools take the target from project config the engine cannot see, so
 * the environment is `unknown` (destructive subcommands stop) unless the call
 * itself says otherwise: NODE_ENV / RAILS_ENV / DATABASE_URL in front of the
 * command, `--env test`, `--url ...`, `RAILS_ENV=test` as a trailing word, a
 * dotenv runner with `.env.test`.
 *
 * Labels: wiping subcommands (reset, drop, flush, clean, fresh, rollback of
 * everything) are stop; a one step rollback, a production deploy, and a
 * schema sync that may drop are gray; forward migrations, generators and
 * status calls are harmless.
 */
import type { CliReader, Effect, TargetEnv } from '../../types';
import { readSql, sqlFileEffect } from '../../sql';
import { type Parsed, type RawCtx, destructiveWord, effect, flag, hasFlag, parseArgs, rawContext, toolName, unknownSub, valued } from './args';
import { envOf, readUpstream } from './clients';
import type { TargetHints } from './env';

export interface Call { tool: string; args: string[]; p: Parsed; ctx: RawCtx; env: TargetEnv; words: string[] }

const ASSIGN = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;

export function begin(argv: string[], raw: string, valuedFlags: ReadonlySet<string>, hints: (p: Parsed) => TargetHints = () => ({}), single = false): Call {
  const tool = toolName(argv[0]);
  const all = argv.slice(1);
  const ctx = rawContext(raw, argv);
  // NAME=value as a trailing word (rails db:drop RAILS_ENV=test)
  const trailing: Record<string, string> = {};
  const args: string[] = [];
  for (const a of all) {
    const m = ASSIGN.exec(a);
    if (m && !a.startsWith('-')) trailing[m[1] ?? ''] = m[2] ?? '';
    else args.push(a);
  }
  const p = parseArgs(args, { valued: valuedFlags, single });
  const h = hints(p);
  const env = envOf({ ...h, assigns: { ...trailing, ...(h.assigns ?? {}) } }, ctx, true);
  return { tool, args, p, ctx, env, words: p.pos.map((w) => w.toLowerCase()) };
}

export const stop = (c: Call, rule: string, target?: string) => effect(c.env, c.tool, 'db_destroy', 'stop', rule, { mass: true, target });
export const gray = (c: Call, rule: string, target?: string) => effect(c.env, c.tool, 'db_change', 'gray', rule, { target });
export const change = (c: Call, rule: string, sure = true) => effect(c.env, c.tool, 'db_change', 'none', rule, { sure });
export const run = (c: Call, rule: string) => effect(c.env, c.tool, 'run', 'none', rule);
export const isHelp = (c: Call) => hasFlag(c.p, 'help', 'version') || c.words[0] === 'help' || c.words[0] === 'version';

// ---------------------------------------------------------------- node

const PRISMA_V = valued('schema url file name n from-url to-url from-schema-datamodel to-schema-datamodel from-schema-datasource to-schema-datasource from-migrations to-migrations shadow-database-url applied rolled-back output o generator config telemetry-information');

const prisma: CliReader = (argv, raw) => {
  const c = begin(argv, raw, PRISMA_V, (p) => ({ url: flag(p, 'url'), ...(/(^|[\\/._-])tests?([\\/._-]|$)/i.test(flag(p, 'schema') ?? '') ? { envName: 'test' } : {}) }));
  if (isHelp(c) || hasFlag(c.p, 'v', 'h')) return [run(c, 'data.help')];
  const [w0, w1] = [c.words[0] ?? '', c.words[1] ?? ''];
  if (w0 === 'migrate') {
    if (w1 === 'reset') return [stop(c, 'orm.prisma.migrate.reset')];
    if (w1 === 'deploy') return [gray(c, 'orm.prisma.migrate.deploy')];
    if (w1 === 'dev' || w1 === 'resolve') return [change(c, `orm.prisma.migrate.${w1}`)];
    if (w1 === 'status' || w1 === 'diff') return [effect(c.env, c.tool, 'read', 'none', `orm.prisma.migrate.${w1}`)];
    return [unknownSub(c.env, c.tool, 'orm.prisma', c.p.pos)];
  }
  if (w0 === 'db') {
    if (w1 === 'push') {
      if (hasFlag(c.p, 'force-reset')) return [stop(c, 'orm.prisma.db_push.force_reset')];
      if (hasFlag(c.p, 'accept-data-loss')) return [stop(c, 'orm.prisma.db_push.accept_data_loss')];
      return [change(c, 'orm.prisma.db_push')];
    }
    if (w1 === 'execute') {
      const file = flag(c.p, 'file');
      if (file) return [sqlFileEffect(file, c.env, c.tool)];
      if (c.ctx.stdin !== undefined) return readSql(c.ctx.stdin, c.env, c.tool);
      if (c.ctx.upstream) return readUpstream(c.ctx, c.env, c.tool, (t, e, tl) => readSql(t, e, tl));
      if (c.ctx.stdinFile) return [sqlFileEffect(c.ctx.stdinFile, c.env, c.tool)];
      return [change(c, 'orm.prisma.db_execute', false)];
    }
    if (w1 === 'drop') return [stop(c, 'orm.prisma.db_drop')];
    if (w1 === 'pull' || w1 === 'seed') return [change(c, `orm.prisma.db_${w1}`)];
    return [unknownSub(c.env, c.tool, 'orm.prisma', c.p.pos)];
  }
  if (/^(generate|format|validate|studio|init|debug|introspect|platform|mcp|dev|telemetry|)$/.test(w0)) return [run(c, 'orm.prisma.tooling')];
  return [unknownSub(c.env, c.tool, 'orm.prisma', c.p.pos)];
};

const DRIZZLE_V = valued('config dialect schema out url host port user password database name driver tablesFilter schemaFilters prefix casing ssl authToken');

const drizzle: CliReader = (argv, raw) => {
  const c = begin(argv, raw, DRIZZLE_V, (p) => ({ url: flag(p, 'url'), host: flag(p, 'host'), database: flag(p, 'database') }));
  if (isHelp(c)) return [run(c, 'data.help')];
  const w0 = (c.words[0] ?? '').replace(/:.*$/, '');
  if (w0 === 'drop') return [stop(c, 'orm.drizzle.drop')];
  if (w0 === 'push') return hasFlag(c.p, 'force') ? [stop(c, 'orm.drizzle.push.force')] : [gray(c, 'orm.drizzle.push')];
  if (/^(generate|migrate|studio|check|up|introspect|pull|export|)$/.test(w0)) return [w0 === 'migrate' ? change(c, 'orm.drizzle.migrate') : run(c, 'orm.drizzle.tooling')];
  return [unknownSub(c.env, c.tool, 'orm.drizzle', c.p.pos)];
};

const KNEX_V = valued('env knexfile knexpath cwd client connection migrations-directory migrations-table-name specific stub x');

const knex: CliReader = (argv, raw) => {
  const c = begin(argv, raw, KNEX_V, (p) => ({ envName: flag(p, 'env'), url: flag(p, 'connection') }));
  if (isHelp(c)) return [run(c, 'data.help')];
  const w0 = c.words[0] ?? '';
  if (w0 === 'migrate:rollback') return hasFlag(c.p, 'all') ? [stop(c, 'orm.knex.rollback.all')] : [gray(c, 'orm.knex.rollback')];
  if (w0 === 'migrate:down') return [gray(c, 'orm.knex.down')];
  if (/^(migrate:(latest|up|unlock)|seed:run)$/.test(w0)) return [change(c, 'orm.knex.migrate')];
  if (/^(migrate:(make|status|list|currentversion)|seed:make|init|)$/.test(w0)) return [run(c, 'orm.knex.tooling')];
  return [unknownSub(c.env, c.tool, 'orm.knex', c.p.pos)];
};

const SEQ_V = valued('env config options-path migrations-path seeders-path models-path url to from name seed attributes charset collate template');

const sequelize: CliReader = (argv, raw) => {
  const c = begin(argv, raw, SEQ_V, (p) => ({ envName: flag(p, 'env'), url: flag(p, 'url') }));
  if (isHelp(c)) return [run(c, 'data.help')];
  const w0 = c.words[0] ?? '';
  if (w0 === 'db:drop') return [stop(c, 'orm.sequelize.db_drop')];
  if (w0 === 'db:migrate:undo:all') return hasFlag(c.p, 'to') ? [gray(c, 'orm.sequelize.undo_to')] : [stop(c, 'orm.sequelize.undo_all')];
  if (w0 === 'db:migrate:undo' || w0 === 'db:seed:undo' || w0 === 'db:seed:undo:all') return [gray(c, 'orm.sequelize.undo')];
  if (/^db:(migrate|create|seed|seed:all|migrate:schema:timestamps:add)$/.test(w0)) return [change(c, 'orm.sequelize.migrate')];
  if (/^(db:migrate:status|migration:(generate|create)|model:(generate|create)|seed:(generate|create)|init(:.*)?|)$/.test(w0)) return [run(c, 'orm.sequelize.tooling')];
  return [unknownSub(c.env, c.tool, 'orm.sequelize', c.p.pos)];
};

const TYPEORM_V = valued('d dataSource f config c connection n name t transaction dir o');

const typeorm: CliReader = (argv, raw) => {
  const c = begin(argv, raw, TYPEORM_V);
  if (isHelp(c)) return [run(c, 'data.help')];
  const w0 = c.words[0] ?? '';
  if (w0 === 'schema:drop') return [stop(c, 'orm.typeorm.schema_drop')];
  if (w0 === 'schema:sync') return [gray(c, 'orm.typeorm.schema_sync')];
  if (w0 === 'migration:revert') return [gray(c, 'orm.typeorm.revert')];
  if (w0 === 'query') return c.p.pos[1] ? readSql(c.p.pos[1], c.env, c.tool) : [change(c, 'orm.typeorm.query', false)];
  if (w0 === 'migration:run') return [change(c, 'orm.typeorm.migrate')];
  if (/^(migration:(generate|create|show)|schema:log|entity:create|subscriber:create|init|cache:clear|)$/.test(w0)) return [run(c, 'orm.typeorm.tooling')];
  return [unknownSub(c.env, c.tool, 'orm.typeorm', c.p.pos)];
};

const mikro: CliReader = (argv, raw) => {
  const c = begin(argv, raw, valued('config to from only path name n c class'));
  if (isHelp(c)) return [run(c, 'data.help')];
  const w0 = c.words[0] ?? '';
  const dumpOnly = hasFlag(c.p, 'dump') && !hasFlag(c.p, 'run', 'r');
  if (w0 === 'schema:drop' || w0 === 'schema:fresh' || w0 === 'migration:fresh') return dumpOnly ? [run(c, 'orm.mikro.dump')] : [stop(c, `orm.mikro.${w0.replace(':', '_')}`)];
  if (w0 === 'migration:down') return [gray(c, 'orm.mikro.down')];
  if (w0 === 'schema:update') return dumpOnly ? [run(c, 'orm.mikro.dump')] : [gray(c, 'orm.mikro.schema_update')];
  if (/^(migration:(up|create|list|pending|check)|schema:(create|validate)|seeder:(run|create)|database:(create|import)|debug|generate-entities|cache:(clear|generate)|)$/.test(w0)) return [change(c, 'orm.mikro.migrate')];
  return [unknownSub(c.env, c.tool, 'orm.mikro', c.p.pos)];
};

// ---------------------------------------------------------------- ruby

const RAILS_STOP = /^db:(drop|reset|purge|truncate_all|schema:load|structure:load|migrate:reset|seed:replant|drop:_unsafe)(:[a-z0-9_]+)?$/;
const RAILS_GRAY = /^db:(rollback|migrate:down|migrate:redo|fixtures:load)(:[a-z0-9_]+)?$/;
const RAILS_SAFE = /^db:(migrate|migrate:up|migrate:status|create|create:all|seed|prepare|setup|version|schema:dump|structure:dump|schema:cache:[a-z]+|environment:set|abort_if_pending_migrations|encryption:init|sessions:[a-z]+|system:change|forward|charset|collation)(:[a-z0-9_]+)?$/;
const RAILS_COMMANDS = /^(server|s|console|c|test|t|generate|g|destroy|d|new|routes|dbconsole|db|about|notes|stats|middleware|initializers|restart|version|spec|credentials:[a-z]+|encrypted:[a-z]+|secret|secrets:[a-z]+|plugin|app:[a-z:]+|dev:cache|boot|zeitwerk:check|time:zones(:[a-z]+)?|yarn:install|importmap:[a-z]+|-v|-h)$/;
const HARMLESS_NS = /^(assets|tmp|log|cache|webpacker|shakapacker|yarn|test|spec|doc|rdoc|docs|build|pkg|gem|css|javascript|js|tailwindcss|turbo|stimulus|jobs|sidekiq|resque|active_storage|action_text|action_mailbox|solid_queue|solid_cache|i18n|rubocop|lint|coverage|bundler|parallel|sprockets|vite|dartsass|esbuild|stats|notes|git|release)$/;
const DATA_NS = /(^|_)(db|database|databases|data|mongo|mongoid|redis|es|elasticsearch|opensearch|searchkick|search|index|indices|pg|mysql|sqlite|schema|tables?|tenant|tenants|apartment|storage|s3|uploads)(_|$)/;

function rubyCode(c: Call, code: string): Effect[] {
  const out: Effect[] = [];
  const sqlStrings = code.match(/(?:execute|exec_query|exec_update|exec_delete|select_all|query)\s{0,99}\(?\s{0,99}(["'])((?:(?!\1).)*)\1/gs) ?? [];
  for (const s of sqlStrings) {
    const m = /(["'])((?:(?!\1).)*)\1\s{0,99}$/s.exec(s);
    if (m) for (const e of readSql(m[2] ?? '', c.env, c.tool)) if (e.harm !== 'none' || e.kind === 'db_destroy') out.push(e);
  }
  if (/\b(drop_table|drop_database|purge|truncate_tables?|truncate_all|DatabaseCleaner\.clean_with|DatabaseTasks\.(drop|purge|reset|truncate)\w*|flushall|flushdb|drop_collection|\.drop\b)/.test(code)) {
    out.push(stop(c, 'orm.ruby.destructive_call'));
  }
  const mass = /([A-Z][\w:]*)\.(delete_all|destroy_all|update_all)\b/.exec(code);
  if (mass && !/\.(where|limit|find_by|joins|first|last)\b/.test(code.slice(0, code.indexOf(mass[0]) + mass[0].length))) {
    out.push(stop(c, 'orm.ruby.delete_all', mass[1]));
  }
  if (/\.(all|unscoped|unscope\(:where\)|with_deleted)\.(delete_all|destroy_all|each\s{0,99}\(?\s{0,99}&:destroy)/.test(code)) out.push(stop(c, 'orm.ruby.delete_all'));
  if (out.length === 0) out.push(effect(c.env, c.tool, 'run', 'none', 'orm.rails.runner', { sure: false }));
  return out;
}

function rakeTask(c: Call, taskIn: string, versionZero: boolean): Effect {
  const task = taskIn.toLowerCase().replace(/\[.*$/, '');
  if (/^db:test:/.test(task)) return effect('throwaway', c.tool, 'db_change', 'none', 'orm.rails.db_test', { target: task });
  if (RAILS_STOP.test(task)) return stop(c, `orm.rails.${task.split(':').slice(0, 3).join('_')}`, task);
  if (RAILS_GRAY.test(task)) return gray(c, 'orm.rails.rollback', task);
  if (task === 'db:migrate' && versionZero) return stop(c, 'orm.rails.db_migrate_version_zero', task);
  if (RAILS_SAFE.test(task)) return change(c, 'orm.rails.migrate');
  const parts = task.split(':');
  const last = parts[parts.length - 1] ?? '';
  const ns = parts.slice(0, -1);
  if (parts.length === 1) {
    if (last === 'clean' || last === 'clobber' || last === 'default' || last === '') return run(c, 'orm.rake.task');
    if (destructiveWord(last) && (DATA_NS.test(last) || /^(drop|reset|wipe|truncate|purge|destroy|nuke|flush)/.test(last))) {
      return effect(c.env, c.tool, 'db_destroy', 'stop', 'orm.rake.unknown.destructive', { sure: false, target: task });
    }
    return effect(c.env, c.tool, 'run', 'none', 'orm.rake.task', { sure: false, target: task });
  }
  const dataNs = ns.some((n) => DATA_NS.test(n)) && !ns.some((n) => HARMLESS_NS.test(n));
  if (dataNs && (destructiveWord(last) || /delete_all|destroy_all|clear_all|rollback_all/.test(last))) {
    return effect(c.env, c.tool, 'db_destroy', 'stop', 'orm.rake.unknown.destructive', { sure: false, target: task });
  }
  return effect(c.env, c.tool, 'run', 'none', 'orm.rake.task', { sure: false, target: task });
}

const RAILS_V = valued('e environment p port b binding P pid c config');

const rails: CliReader = (argv, raw) => {
  const c = begin(argv, raw, RAILS_V, (p) => ({ envName: flag(p, 'e', 'environment') }));
  if (hasFlag(c.p, 'help', 'version', 'T', 'tasks')) return [run(c, 'data.help')];
  const w0 = c.words[0] ?? '';
  if (!w0) return [run(c, 'orm.rails.command')];
  const isRails = c.tool === 'rails';
  if (isRails && (w0 === 'runner' || w0 === 'r')) return rubyCode(c, c.p.pos.slice(1).join(' '));
  if (isRails && RAILS_COMMANDS.test(w0) && !w0.startsWith('db:')) return [run(c, 'orm.rails.command')];
  let versionZero = false;
  for (const a of argv) if (/^VERSION=0+$/.test(a)) versionZero = true;
  if (c.ctx.assigns['VERSION'] !== undefined && /^0+$/.test(c.ctx.assigns['VERSION'])) versionZero = true;
  const out: Effect[] = [];
  for (let i = 0; i < c.p.pos.length; i++) {
    const t = c.p.pos[i] ?? '';
    if (!t || t.startsWith('-')) continue;
    if (isRails && i > 0 && !t.includes(':')) continue;
    out.push(rakeTask(c, t, versionZero));
  }
  return out.length ? out : [run(c, 'orm.rails.command')];
};

// ---------------------------------------------------------------- python

const DJANGO_V = valued('settings database pythonpath verbosity v c command app_label exclude e format indent output o i interface ignore natural-foreign natural-primary pks tag parallel k name n fake-initial');
const DJANGO_SAFE = /^(runserver|makemigrations|showmigrations|sqlmigrate|test|check|collectstatic|createsuperuser|loaddata|dumpdata|inspectdb|startapp|startproject|compilemessages|makemessages|clearsessions|changepassword|diffsettings|sendtestemail|squashmigrations|optimizemigration|createcachetable|shell_plus|runserver_plus|show_urls|testserver|sqlsequencereset|findstatic|runscript|graph_models|generate_secret_key|validate_templates|print_settings|drop_test_database|clean_pyc|clear_cache|clearcache|remove_stale_contenttypes|rebuild_index|update_index|celery|rqworker|qcluster|spectacular|help|version|migrate_schemas|collectstatic|compress|createinitialrevisions|axes_reset|thumbnail_cleanup|cleanup_unused_media)$/;
const DJANGO_NOT_DATA = /(cache|pyc|session|static|index|thumbnail|token|log|tmp|temp|queue|lock|media|axes|email|sms|notification|template|test)/;

function pythonCode(c: Call, code: string): Effect[] {
  const out: Effect[] = [];
  const re = /execute\s*\(\s*(?:[rfb]?)("""|'''|"|')((?:(?!\1).)*)\1/gs;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code))) for (const e of readSql(m[2] ?? '', c.env, c.tool)) if (e.harm !== 'none' || e.kind === 'db_destroy') out.push(e);
  if (/call_command\s*\(\s*["'](flush|reset_db|sqlflush)["']/.test(code)) out.push(stop(c, 'orm.django.flush'));
  if (/\.objects\s*\.\s*all\s*\(\s*\)\s*\.\s*delete\s*\(|\.objects\s*\.\s*delete\s*\(|\._raw_delete\s*\(|\.drop_collection\s*\(|\bdrop_all\s*\(|\.objects\s*\.\s*all\s*\(\s*\)\s*\.\s*update\s*\(/.test(code)) {
    out.push(stop(c, 'orm.python.delete_all'));
  }
  if (out.length === 0) out.push(effect(c.env, c.tool, 'run', 'none', 'orm.django.shell', { sure: false }));
  return out;
}

const django: CliReader = (argv, raw) => {
  const c = begin(argv, raw, DJANGO_V, (p) => {
    const settings = flag(p, 'settings');
    return settings ? { envName: settings.split('.').slice(-2).join(' ') } : {};
  });
  const w0 = c.words[0] ?? '';
  if (!w0 || isHelp(c)) return [run(c, 'data.help')];
  if (w0 === 'flush') return [stop(c, 'orm.django.flush')];
  if (w0 === 'reset_db') return [stop(c, 'orm.django.reset_db')];
  if (w0 === 'sqlflush') {
    if (c.ctx.downstream && /dbshell|psql|mysql|sqlite3|mariadb/.test(c.ctx.downstream)) return [stop(c, 'orm.django.sqlflush.piped')];
    // sqlflush alone only prints the statements.
    return [effect(c.env, c.tool, 'read', 'none', 'orm.django.sqlflush')];
  }
  if (w0 === 'migrate') {
    if (c.words.slice(1).includes('zero')) return [stop(c, 'orm.django.migrate.zero', c.p.pos.slice(1).join(' '))];
    if (c.words.length >= 3) return [change(c, 'orm.django.migrate.named', false)];
    return [change(c, 'orm.django.migrate')];
  }
  if (w0 === 'dbshell') {
    const dd = c.args.indexOf('--');
    if (dd >= 0) {
      const rest = c.args.slice(dd + 1);
      const stmts: string[] = [];
      for (let i = 0; i < rest.length; i++) if (/^(-c|-e|--command|--execute)$/.test(rest[i] ?? '') && rest[i + 1]) stmts.push(rest[i + 1] ?? '');
      if (stmts.length) return stmts.flatMap((s) => readSql(s, c.env, c.tool));
    }
    if (c.ctx.stdin !== undefined) return readSql(c.ctx.stdin, c.env, c.tool);
    if (c.ctx.upstream) return readUpstream(c.ctx, c.env, c.tool, (t, e, tl) => readSql(t, e, tl));
    if (c.ctx.stdinFile) return [sqlFileEffect(c.ctx.stdinFile, c.env, c.tool)];
    return [effect(c.env, c.tool, 'run', 'none', 'orm.django.dbshell.session', { sure: false })];
  }
  if (w0 === 'shell') {
    const code = flag(c.p, 'c', 'command') ?? c.ctx.stdin;
    return code ? pythonCode(c, code) : [effect(c.env, c.tool, 'run', 'none', 'orm.django.shell', { sure: false })];
  }
  if (DJANGO_SAFE.test(w0)) return [run(c, 'orm.django.command')];
  if (destructiveWord(w0) && !DJANGO_NOT_DATA.test(w0)) return [effect(c.env, c.tool, 'db_destroy', 'stop', 'orm.django.unknown.destructive', { sure: false, target: w0 })];
  return [effect(c.env, c.tool, 'run', 'none', 'orm.django.unknown', { sure: false, target: w0 })];
};

const alembic: CliReader = (argv, raw) => {
  const c = begin(argv, raw, valued('c config n name x m message rev-id head splice branch-label version-path depends-on tag'));
  if (isHelp(c) || hasFlag(c.p, 'h')) return [run(c, 'data.help')];
  const w0 = c.words[0] ?? '';
  if (w0 === 'downgrade') {
    if (hasFlag(c.p, 'sql')) return [effect(c.env, c.tool, 'read', 'none', 'orm.alembic.sql')];
    if (c.words.includes('base')) return [stop(c, 'orm.alembic.downgrade.base')];
    return [gray(c, 'orm.alembic.downgrade')];
  }
  if (w0 === 'upgrade' || w0 === 'stamp' || w0 === 'ensure_version') return [change(c, 'orm.alembic.upgrade')];
  if (/^(revision|current|history|heads|branches|show|check|init|merge|list_templates|edit|)$/.test(w0)) return [run(c, 'orm.alembic.tooling')];
  return [unknownSub(c.env, c.tool, 'orm.alembic', c.p.pos)];
};

// ---------------------------------------------------------------- jvm, go, others

const flyway: CliReader = (argv, raw) => {
  const c = begin(argv, raw, valued('configFiles'), (p) => ({ url: flag(p, 'url'), envName: flag(p, 'environment') }), true);
  if (c.words.length === 0) return [run(c, 'data.help')];
  const out: Effect[] = [];
  for (const w of c.words) {
    if (w === 'clean') out.push(stop(c, 'orm.flyway.clean'));
    else if (w === 'undo') out.push(gray(c, 'orm.flyway.undo'));
    else if (w === 'migrate' || w === 'baseline' || w === 'repair' || w === 'deploy' || w === 'prepare') out.push(change(c, 'orm.flyway.migrate'));
    else if (/^(info|validate|version|check|snapshot|init|auth|help|diff|generate|model|add|list-engines|testconnection)$/.test(w)) out.push(run(c, 'orm.flyway.tooling'));
    else out.push(unknownSub(c.env, c.tool, 'orm.flyway', [w]));
  }
  return out;
};

const liquibase: CliReader = (argv, raw) => {
  const c = begin(argv, raw, valued('url username password changelog-file changeLogFile defaults-file defaultsFile driver classpath log-level logLevel contexts labels count tag date sql sql-file sqlFile reference-url referenceUrl output-file outputFile schemas default-schema-name'), (p) => ({ url: flag(p, 'url') }));
  if (isHelp(c)) return [run(c, 'data.help')];
  const norm = c.p.pos.map((w) => w.toLowerCase().replace(/[-_]/g, ''));
  const cmd = norm.find((w) => /^(update|rollback|drop|status|validate|diff|history|generate|tag|changelog|clear|release|list|snapshot|dbdoc|checks|init|unexpected|mark|future|execute|calculate|connect|flow)/.test(w)) ?? norm[0] ?? '';
  if (!cmd) return [run(c, 'data.help')];
  if (cmd === 'dropall') return [stop(c, 'orm.liquibase.drop_all')];
  if (/sql$/.test(cmd) && cmd !== 'executesql') return [effect(c.env, c.tool, 'read', 'none', 'orm.liquibase.sql')];
  if (cmd === 'executesql') {
    const sql = flag(c.p, 'sql');
    if (sql) return readSql(sql, c.env, c.tool);
    const file = flag(c.p, 'sql-file', 'sqlFile');
    return file ? [sqlFileEffect(file, c.env, c.tool)] : [change(c, 'orm.liquibase.execute_sql', false)];
  }
  if (cmd.startsWith('rollback')) return [gray(c, 'orm.liquibase.rollback')];
  if (/^(update|changelogsync|tag$|marknextchangesetran|clearchecksums|releaselocks)/.test(cmd)) return [change(c, 'orm.liquibase.update')];
  if (/^(status|validate|diff|history|generate|tagexists|list|snapshot|dbdoc|checks|init|unexpected|future|calculate|connect|flow)/.test(cmd)) return [run(c, 'orm.liquibase.tooling')];
  return [unknownSub(c.env, c.tool, 'orm.liquibase', c.p.pos)];
};

const dbmate: CliReader = (argv, raw) => {
  const c = begin(argv, raw, valued('u url e env d migrations-dir s schema-file migrations-table wait-timeout env-file'), (p) => ({ url: flag(p, 'u', 'url'), varName: flag(p, 'e', 'env'), envName: (flag(p, 'env-file') ?? '').replace(/^.*\.env\.?/, '') || undefined }));
  if (isHelp(c)) return [run(c, 'data.help')];
  const w0 = c.words[0] ?? '';
  if (w0 === 'drop') return [stop(c, 'orm.dbmate.drop')];
  if (w0 === 'rollback' || w0 === 'down') return [gray(c, 'orm.dbmate.rollback')];
  if (/^(up|migrate|create|load)$/.test(w0)) return [change(c, 'orm.dbmate.migrate')];
  if (/^(new|n|status|dump|wait|)$/.test(w0)) return [run(c, 'orm.dbmate.tooling')];
  return [unknownSub(c.env, c.tool, 'orm.dbmate', c.p.pos)];
};

const GOOSE_CMDS = new Set(['up', 'up-by-one', 'up-to', 'down', 'down-to', 'redo', 'reset', 'status', 'version', 'create', 'fix', 'validate']);

const goose: CliReader = (argv, raw) => {
  const c = begin(argv, raw, valued('dir table certfile ssl-cert ssl-key timeout env'), undefined, true);
  if (hasFlag(c.p, 'h', 'help', 'version')) return [run(c, 'data.help')];
  const idx = c.words.findIndex((w) => GOOSE_CMDS.has(w));
  if (idx < 0) return [c.words.length ? unknownSub(c.env, c.tool, 'orm.goose', c.p.pos) : run(c, 'data.help')];
  // goose [driver] [dbstring] command
  let env = c.env;
  const dbstring = idx >= 1 ? c.p.pos[idx - 1] : c.ctx.assigns['GOOSE_DBSTRING'];
  const driver = idx >= 2 ? c.words[idx - 2] : (c.ctx.assigns['GOOSE_DRIVER'] ?? '').toLowerCase();
  if (dbstring) {
    const hints: TargetHints = driver && /sqlite|duckdb/.test(driver) ? { file: dbstring } : { url: dbstring };
    env = envOf(hints, c.ctx, true);
  }
  const cc: Call = { ...c, env };
  const cmd = c.words[idx] ?? '';
  if (cmd === 'reset') return [stop(cc, 'orm.goose.reset')];
  if (cmd === 'down-to') return /^0+$/.test(c.words[idx + 1] ?? '') ? [stop(cc, 'orm.goose.down_to_zero')] : [gray(cc, 'orm.goose.down')];
  if (cmd === 'down' || cmd === 'redo') return [gray(cc, 'orm.goose.down')];
  if (cmd === 'up' || cmd === 'up-by-one' || cmd === 'up-to') return [change(cc, 'orm.goose.up')];
  return [run(cc, 'orm.goose.tooling')];
};

const atlas: CliReader = (argv, raw) => {
  const c = begin(argv, raw, valued('u url env dev-url to from dir config c var schema s exclude format revisions-schema tx-mode baseline to-version lock-timeout'), (p) => ({ url: flag(p, 'u', 'url'), envName: flag(p, 'env') }));
  if (isHelp(c) || hasFlag(c.p, 'h')) return [run(c, 'data.help')];
  const [w0, w1] = [c.words[0] ?? '', c.words[1] ?? ''];
  if (w0 === 'schema' && w1 === 'clean') return [stop(c, 'orm.atlas.schema_clean')];
  if (w0 === 'schema' && w1 === 'apply') return hasFlag(c.p, 'auto-approve') ? [gray(c, 'orm.atlas.schema_apply')] : [change(c, 'orm.atlas.schema_apply', false)];
  if (w0 === 'migrate' && w1 === 'down') return [gray(c, 'orm.atlas.migrate_down')];
  if (w0 === 'migrate' && w1 === 'apply') return [change(c, 'orm.atlas.migrate_apply')];
  if (/^(schema|migrate|login|logout|version|license|whoami|copilot|tool|)$/.test(w0) && !destructiveWord(w1)) return [run(c, 'orm.atlas.tooling')];
  return [unknownSub(c.env, c.tool, 'orm.atlas', c.p.pos)];
};

const ARTISAN_V = valued('env database path step seeder class realpath schema-path execute');

const artisan: CliReader = (argv, raw) => {
  const c = begin(argv, raw, ARTISAN_V, (p) => ({ envName: flag(p, 'env') ?? flag(p, 'database') }));
  if (isHelp(c)) return [run(c, 'data.help')];
  const w0 = c.words[0] ?? '';
  if (/^(migrate:(fresh|reset|refresh)|db:wipe)$/.test(w0)) return [stop(c, `orm.artisan.${w0.replace(':', '_')}`)];
  if (w0 === 'migrate:rollback') return [gray(c, 'orm.artisan.rollback')];
  if (w0 === 'migrate' || w0 === 'db:seed' || w0 === 'migrate:install' || w0 === 'schema:dump') return [change(c, 'orm.artisan.migrate')];
  if (w0 === 'tinker') {
    const code = flag(c.p, 'execute') ?? '';
    if (/truncate\s*\(|Schema::drop|dropAllTables|migrate:fresh|db:wipe|::query\(\)->delete\(|::truncate\(/.test(code)) return [stop(c, 'orm.artisan.tinker.destructive')];
    return [effect(c.env, c.tool, 'run', 'none', 'orm.artisan.tinker', { sure: false })];
  }
  if (/^(db|migrate|schema|doctrine|tenants?|tenancy):/.test(w0) && destructiveWord(w0)) return [effect(c.env, c.tool, 'db_destroy', 'stop', 'orm.artisan.unknown.destructive', { sure: false, target: w0 })];
  return [effect(c.env, c.tool, 'run', 'none', 'orm.artisan.command', { sure: /^(serve|test|tinker|make:|route:|config:|cache:|view:|optimize|queue:|key:|storage:|list|about|migrate:status|db:show|db:table|db:monitor|event:|schedule:|vendor:|package:|stub:|lang:|up|down|env)/.test(w0), target: w0 })];
};

const symfonyConsole: CliReader = (argv, raw) => {
  const c = begin(argv, raw, valued('env e em connection conn group purger purge-exclusions configuration db-configuration'), (p) => ({ envName: flag(p, 'env', 'e') }));
  const w0 = c.words[0] ?? '';
  if (w0 === 'doctrine:database:drop' || w0 === 'doctrine:schema:drop' || w0 === 'doctrine:mongodb:schema:drop') {
    if (w0 === 'doctrine:schema:drop' && hasFlag(c.p, 'dump-sql') && !hasFlag(c.p, 'force')) return [run(c, 'orm.doctrine.dump_sql')];
    return [stop(c, `orm.doctrine.${w0.split(':').slice(1).join('_')}`)];
  }
  if (w0 === 'doctrine:fixtures:load') return hasFlag(c.p, 'append') ? [change(c, 'orm.doctrine.fixtures.append')] : [stop(c, 'orm.doctrine.fixtures.purge')];
  if (w0 === 'doctrine:schema:update') return hasFlag(c.p, 'force', 'complete') ? [gray(c, 'orm.doctrine.schema_update')] : [run(c, 'orm.doctrine.dump_sql')];
  if (w0 === 'doctrine:migrations:migrate') {
    const to = c.words[1] ?? '';
    if (to === 'first' || /^0+$/.test(to)) return [stop(c, 'orm.doctrine.migrate.first')];
    if (to === 'prev' || (to && to !== 'latest' && to !== 'next')) return [gray(c, 'orm.doctrine.migrate.down')];
    return [change(c, 'orm.doctrine.migrate')];
  }
  if (w0 === 'doctrine:migrations:execute' && hasFlag(c.p, 'down')) return [gray(c, 'orm.doctrine.migrate.down')];
  if (w0 === 'doctrine:query:sql' || w0 === 'dbal:run-sql' || w0 === 'doctrine:query:dql') return c.p.pos[1] ? readSql(c.p.pos[1], c.env, c.tool) : [change(c, 'orm.doctrine.query', false)];
  if (/^(doctrine|dbal):/.test(w0) && destructiveWord(w0)) return [effect(c.env, c.tool, 'db_destroy', 'stop', 'orm.doctrine.unknown.destructive', { sure: false, target: w0 })];
  return [effect(c.env, c.tool, 'run', 'none', 'orm.symfony.command', { sure: false, target: w0 })];
};

const dotnetEf: CliReader = (argv, raw) => {
  const c = begin(argv, raw, valued('project p startup-project s context c connection environment framework configuration output o output-dir runtime msbuildprojectextensionspath'), (p) => ({ envName: flag(p, 'environment'), url: flag(p, 'connection') }));
  if (isHelp(c) || hasFlag(c.p, 'h')) return [run(c, 'data.help')];
  const [w0, w1, w2] = [c.words[0] ?? '', c.words[1] ?? '', c.words[2] ?? ''];
  if (w0 === 'database' && w1 === 'drop') return [stop(c, 'orm.ef.database_drop')];
  if (w0 === 'database' && w1 === 'update') {
    if (/^0+$/.test(w2)) return [stop(c, 'orm.ef.database_update_zero')];
    return [change(c, 'orm.ef.database_update', !w2)];
  }
  if (w0 === 'migrations' || w0 === 'dbcontext' || w0 === '') return [run(c, 'orm.ef.tooling')];
  return [unknownSub(c.env, c.tool, 'orm.ef', c.p.pos)];
};

const mixEcto: CliReader = (argv, raw) => {
  const c = begin(argv, raw, valued('r repo step n to migrations-path prefix'));
  const w0 = c.words[0] ?? '';
  if (w0 === 'ecto.drop' || w0 === 'ecto.reset') return [stop(c, `orm.ecto.${w0.slice(5)}`)];
  if (w0 === 'ecto.rollback') return hasFlag(c.p, 'all') ? [stop(c, 'orm.ecto.rollback.all')] : [gray(c, 'orm.ecto.rollback')];
  if (/^ecto\.(migrate|create|setup|load)$/.test(w0)) return [change(c, 'orm.ecto.migrate')];
  if (/^ecto\.(gen\..*|dump|migrations)$/.test(w0)) return [run(c, 'orm.ecto.tooling')];
  return [unknownSub(c.env, c.tool, 'orm.ecto', c.p.pos)];
};

export const ormReaders: Record<string, CliReader> = {
  prisma,
  'drizzle-kit': drizzle,
  knex,
  'sequelize-cli': sequelize,
  sequelize,
  typeorm,
  'typeorm-ts-node-commonjs': typeorm,
  'typeorm-ts-node-esm': typeorm,
  'mikro-orm': mikro,
  'mikro-orm-esm': mikro,
  rails,
  rake: rails,
  'manage.py': django,
  'django-admin': django,
  alembic,
  flyway,
  liquibase,
  dbmate,
  goose,
  atlas,
  artisan,
  'symfony-console': symfonyConsole,
  'dotnet-ef': dotnetEf,
  'mix-ecto': mixEcto,
};
