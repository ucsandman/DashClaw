/**
 * Guard engine, data area: the many smaller migration tools and database
 * tools. One table row per tool says which words wipe, step back, go forward
 * or only look. H3: reset, drop, wipe, redo everything and roll back
 * everything are stop (gray on a named local dev database, nothing on a
 * throwaway one); one step back is gray.
 *
 * Tools that take SQL as an argument hand it to the SQL reader.
 */
import type { CliReader, Effect } from '../../types';
import { readSql, sqlFileEffect } from '../../sql';
import { effect, flag, flagAll, hasFlag, type Parsed, parseArgs, rawContext, toolName, unknownSub, valued } from './args';
import { envOf, readUpstream } from './clients';
import type { TargetHints } from './env';
import { type Call, begin, change, gray, isHelp, run, stop } from './orm';

interface Row {
  /** Tested against the words joined with one space, lower case. */
  stop?: RegExp;
  gray?: RegExp;
  change?: RegExp;
  read?: RegExp;
  /** Turns a gray step back into a wipe of everything: --all, base, 0. */
  all?: (c: Call) => boolean;
  /** Options that take a value. */
  valued?: string;
  hints?: (p: Parsed) => TargetHints;
  single?: boolean;
  /** Harmless words are the rule: an unknown word is not reported as unsure. */
  loose?: boolean;
}

const URL_HINTS = (p: Parsed): TargetHints => ({ url: flag(p, 'D', 'd', 'u', 'url', 'database-url', 'database', 'dsn', 'uri', 'connection-string', 'conn-string', 'endpoint'), envName: flag(p, 'e', 'env', 'environment', 'x') });
const URL_VALUED = 'D d u url database-url database dsn uri connection-string conn-string endpoint e env environment s source path p dir config c migrations-dir m migration-dir migrations-dir-path database-schema s schema table t template name user password host port';
const toZero = (c: Call): boolean => hasFlag(c.p, 'all', 'a') || c.words.slice(1).some((w) => /^(0+|base|zero|first|all|-?999+)$/.test(w)) || /^(0+|base|zero|all)$/.test(flag(c.p, 'target', 'to', 't', 'target-version', 'n', 'number', 'count', 'steps') ?? '');

const ROWS: Array<[names: string, row: Row]> = [
  // Rust
  ['sqlx', { stop: /^(database|db) (reset|drop)\b/, gray: /^migrate revert\b/, change: /^((database|db) (create|setup)|migrate run)\b/, read: /^(migrate (info|add|build-script)|prepare|completions)\b/, all: (c) => flag(c.p, 'target-version') === '0' }],
  ['diesel', { stop: /^(database|db) (reset|drop)\b/, gray: /^migration (redo|revert)\b/, change: /^(setup|(database|db) setup|migration run)\b/, read: /^(migration (list|pending|generate)|print-schema|completions)\b/ }],
  ['sea-orm-cli sea', { stop: /^migrate (fresh|refresh|reset)\b/, gray: /^migrate down\b/, change: /^migrate( up)?$/, read: /^(migrate (status|init|generate)|generate)\b/ }],
  ['refinery', { change: /^migrate\b/, read: /^setup\b/ }],
  ['surreal', { stop: /^(remove|wipe)\b/, read: /^(sql|start|export|import|version|is-ready|validate|upgrade)\b/ }],
  // Go
  ['migrate golang-migrate', { stop: /^drop\b/, gray: /^down\b/, change: /^(up|goto|force)\b/, read: /^(create|version)\b/, single: true, all: (c) => c.words.length === 1 || hasFlag(c.p, 'all') }],
  ['tern', { gray: /^migrate\b.*/, read: /^(init|new|status|code|print-migrations|gengen|renumber)\b/ }],
  ['sql-migrate', { gray: /^(down|redo)\b/, change: /^(up|skip)\b/, read: /^(status|new)\b/, all: (c) => c.words[0] === 'down' && /^0$/.test(flag(c.p, 'limit') ?? '') }],
  ['soda buffalo-pop', { stop: /^(drop|reset)\b/, gray: /^migrate down\b/, change: /^(create|migrate)\b/, read: /^(generate|g|schema)\b/ }],
  // Node
  ['node-pg-migrate', { gray: /^(down|redo)\b/, change: /^up\b/, read: /^create\b/, all: (c) => c.words.some((w) => /^(0|999+|infinity)$/.test(w)) }],
  ['db-migrate', { stop: /^(reset|db:drop)\b/, gray: /^down\b/, change: /^(up|check|db:create|sync)\b/, read: /^create\b/ }],
  ['migrate-mongo', { gray: /^down\b/, change: /^up\b/, read: /^(init|create|status)\b/ }],
  ['umzug', { gray: /^down\b/, change: /^up\b/, read: /^(pending|executed|create)\b/ }],
  ['postgrator', { change: /^/ }],
  ['graphile-migrate', { stop: /^reset\b/, gray: /^uncommit\b/, change: /^(migrate|watch|commit|run)\b/, read: /^(init|status|compile)\b/ }],
  ['kysely', { gray: /^migrate:(down|rollback)\b/, change: /^(migrate:(latest|up)|seed)/, read: /^(migrate:(make|list)|init)/ }],
  ['ace', { stop: /^(migration:(fresh|refresh|reset)|db:(wipe|truncate))\b/, gray: /^migration:rollback\b/, change: /^(migration:run|db:seed)\b/, read: /^(make:|migration:status|list|serve|build|test|generate)/, all: (c) => /^0$/.test(flag(c.p, 'batch') ?? ''), loose: true }],
  // Python
  ['aerich', { gray: /^downgrade\b/, change: /^(upgrade|init-db)\b/, read: /^(migrate|init|heads|history|inspectdb|fix-migrations)\b/ }],
  ['yoyo yoyo-migrate', { gray: /^(rollback|reapply|unmark)\b/, change: /^(apply|mark|develop)\b/, read: /^(list|new|init)\b/, all: (c) => c.words[0] === 'rollback' && !hasFlag(c.p, 'r', 'revision') && hasFlag(c.p, 'a', 'all', 'b', 'batch') }],
  ['piccolo', { stop: /^(tables (drop|clear)|sql_shell drop)\b/, gray: /^migrations? backwards?\b/, change: /^migrations? forwards?\b/, read: /^(migrations? (new|check)|playground|project|app|schema|shell|sql_shell|asgi|tester|user|fixtures?)\b/ }],
  ['pw_migrate', { gray: /^rollback\b/, change: /^migrate\b/, read: /^(list|create|merge)\b/ }],
  ['masonite orator craft', { stop: /^(migrate:(fresh|reset|refresh)|db:(wipe|drop))\b/, gray: /^migrate:rollback\b/, change: /^(migrate|db:seed|seed:run)\b/, read: /^(make:|migrate:status|serve|list|key)/, loose: true }],
  // PHP and Ruby
  ['phinx', { gray: /^rollback\b/, change: /^(migrate|seed:run|breakpoint)\b/, read: /^(init|create|status|test|list|seed:create)\b/ }],
  ['doctrine doctrine-migrations', { stop: /^(orm:schema-tool:drop|dbal:database:drop|database:drop|schema:drop)\b/, gray: /^orm:schema-tool:update\b/, change: /^(migrations:|orm:schema-tool:create)/, read: /^/, all: () => false }],
  ['cake', { gray: /^migrations rollback\b/, change: /^migrations (migrate|seed)\b/, read: /^/ }],
  ['hanami lucky buffalo', { stop: /^((db|pop) (drop|reset|clean|rollback_all)|db\.(drop|reset|rollback_all))\b/, gray: /^((db|pop) (rollback|migrate down)|db\.(rollback|redo))\b/, change: /^((db|pop) |db\.)/, read: /^/ }],
  ['ridgepole', { change: /^/ }],
  // schema and change managers
  ['sqitch', { gray: /^(revert|rebase|checkout)\b/, change: /^(deploy|upgrade)\b/, read: /^(status|log|plan|add|init|verify|show|config|engine|target|tag|rework|bundle|check|help)\b/, all: (c) => c.words[0] === 'revert' && !hasFlag(c.p, 'to', 't', 'to-change', 'to-target') && c.words.length <= 2 }],
  ['skeema', { gray: /^push\b/, read: /^(init|pull|diff|lint|format|add-environment)\b/, all: (c) => hasFlag(c.p, 'allow-unsafe') }],
  ['evolve', { stop: /^erase\b/, change: /^(migrate|repair)\b/, read: /^(info|validate)\b/ }],
  ['rh roundhouse grate', { change: /^/, all: () => false }],
  ['schemachange migra apgdiff', { read: /^/ }],
  ['pgroll', { gray: /^rollback\b/, change: /^(start|complete|migrate|init)\b/, read: /^(status|validate|latest|pull|analyze)\b/ }],
  ['hasura', { stop: /^(metadata clear|database drop)\b/, gray: /^(migrate (delete|squash)|metadata (reset|reload))\b/, change: /^(migrate apply|metadata apply|seed apply|deploy)\b/, read: /^/, all: (c) => (c.words[1] === 'delete' && hasFlag(c.p, 'all')) }],
  // databases with their own project tool
  ['edgedb gel', { stop: /^((database|branch) (drop|wipe)|instance destroy|project unlink .*|migration reset)\b/, gray: /^(instance (revert|stop)|restore|branch rebase)\b/, change: /^(migrate|migration (apply|create)|(database|branch) create|project init)\b/, read: /^/, all: () => false }],
  ['convex', { read: /^/ }],
  ['tb tinybird', { stop: /^((datasource|workspace|branch|environment) (rm|truncate|delete|clear)|workspace clear|pipe rm|clear)\b/, change: /^(push|deploy|append|datasource (append|replace))\b/, read: /^/ }],
  ['curator curator_cli', { stop: /^(delete[-_](indices|snapshots)|delete)\b/, gray: /^(close|curator)\b/, read: /^/ }],
  ['couchbase-cli', { stop: /^(bucket-delete|bucket-flush|failover|reset-cipher-suites|collection-manage .*drop.*|node-reset)\b/, gray: /^(rebalance|bucket-edit|user-manage)\b/, read: /^/ }],
  ['neo4j-admin', { stop: /^(database (delete|drop)|unbind)\b/, gray: /^((database )?(load|restore|import))\b/, read: /^/, all: (c) => hasFlag(c.p, 'force', 'overwrite-destination') }],
  ['wp', { stop: /^(db (reset|drop|clean)|site empty|site delete)\b/, gray: /^(db import|search-replace|plugin delete|theme delete|post delete|user delete|core multisite-convert)\b/, read: /^/, loose: true }],
  ['drush', { stop: /^(sql[:-]drop|site[:-]install|si|sql[:-]sync|entity[:-]delete)\b/, gray: /^(pm[:-]uninstall|config[:-]import|cim)\b/, read: /^/, loose: true }],
  // directories, identity stores, backups, caches, queues
  ['kdb5_util kdb5_ldap_util kdb5', { stop: /(^|\s)(destroy|purge_mkeys)\b/, gray: /(^|\s)(load|destroy_policy|update_princ_encryption|use_mkey)\b/, change: /(^|\s)(create|create_policy|modify|modify_policy|stash|stashsrvpw|add_mkey|ark)\b/, read: /(^|\s)(dump|view|view_policy|list|list_policy|list_mkeys|tabdump)\b/, valued: 'r d k kv M sf m P D w H s sscope x maxtktlife maxrenewlife', single: true }],
  ['samba-tool', { stop: /^(domain (demote|provision|tombstones)|ou delete|group delete|forest|fsmo seize|gpo del)\b/, gray: /^(user (delete|disable|setpassword)|dns delete|computer delete|dbcheck)\b/, read: /^/ }],
  ['dsctl dsconf', { stop: /(^|\s)(remove|delete|ldif2db|bak2db)\b/, read: /^/ }],
  ['pgbackrest', { stop: /(^|\s)(stanza-delete|repo-rm)\b/, gray: /(^|\s)(expire|restore|stop)\b/, change: /(^|\s)(backup|archive-push|stanza-create|stanza-upgrade|start)\b/, read: /^/ }],
  ['wal-g wal-e walg', { stop: /^delete (everything|before|retain|target|garbage)\b/, gray: /^(backup-fetch|restore)\b/, read: /^/ }],
  ['barman', { stop: /^delete\b/, gray: /^(recover|restore|cron)\b/, read: /^/ }],
  ['pg_resetwal pg_resetxlog', { stop: /^\S/, valued: 'c e l m o O u x wal-segsize' }],
  ['mdb_drop', { stop: /^\S/ }],
  ['memcflush', { stop: /^/, valued: 'servers' }],
  ['memcached-tool', { stop: /(^|\s)(flush_all|flush)\b/, read: /^/ }],
  ['nodetool', { stop: /(^|\s)(decommission|removenode|assassinate|clearsnapshot|truncatehints)\b/, gray: /(^|\s)(drain|disablegossip|disablebinary|stopdaemon|refresh|move|disableautocompaction)\b/, read: /^/, valued: 'h host p port u username pw password' }],
  ['rabbitmqctl', { stop: /^(reset|force_reset|delete_vhost)\b|^set_user_tags \S+ (\S+ )?administrator\b/, gray: /^(set_permissions \S+ \.\* \.\* \.\*|delete_queue|purge_queue|delete_user|stop_app|stop|shutdown|forget_cluster_node|clear_permissions|change_password)\b/, change: /^(add_|set_|start_app|join_cluster)/, read: /^/, valued: 'n node p vhost t timeout' }],
];

const TABLE: Map<string, Row> = new Map();
for (const [names, row] of ROWS) for (const n of names.split(' ')) TABLE.set(n, row);

const migrator: CliReader = (argv, raw) => {
  const tool = toolName(argv[0]);
  const row = TABLE.get(tool);
  if (!row) return null;
  const c = begin(argv, raw, valued(`${URL_VALUED} ${row.valued ?? ''}`), row.hints ?? URL_HINTS, row.single);
  if (isHelp(c) || (hasFlag(c.p, 'h') && argv.length <= 3)) return [run(c, 'data.help')];
  const line = c.words.join(' ');
  // wp db query "DROP TABLE x", drush sql:query "...", hasura: the SQL is an argument
  if (/^(db query|sql[:-]query|sqlq)\b/.test(line)) {
    const text = c.p.pos.slice(line.startsWith('db query') ? 2 : 1).join(' ') || c.ctx.stdin || '';
    return text ? readSql(text, c.env, c.tool) : [change(c, 'orm.migrator.tooling', false)];
  }
  if (hasFlag(c.p, 'dry-run', 'simulate', 'pretend', 'sql-only', 'fake', 'dump-sql')) return [run(c, 'orm.migrator.tooling')];
  if (row.stop?.test(line)) return [stop(c, 'orm.migrator.reset', line)];
  if (row.gray?.test(line)) return (row.all ?? toZero)(c) ? [stop(c, 'orm.migrator.rollback_all', line)] : [gray(c, 'orm.migrator.rollback', line)];
  if (row.change?.test(line)) return [change(c, 'orm.migrator.migrate')];
  if (line === '' || row.read?.test(line)) return [run(c, 'orm.migrator.tooling')];
  if (row.loose) return [run(c, 'orm.migrator.tooling')];
  return [unknownSub(c.env, c.tool, 'orm.migrator', c.p.pos)];
};

// ---------------------------------------------------------------- tools that take SQL or name a table

const SQLITE_UTILS_V = valued('p param o fmt encoding load-extension functions attach pk column d default not-null rename drop type');
const SQLITE_UTILS_READ = /^(tables|views|rows|schema|indexes|triggers|dump|search|analyze-tables|plugins|install|uninstall|extract-schema|vacuum|optimize|rebuild-fts|enable-wal|disable-wal|analyze|enable-counts|reset-counts|create-spatial-index)$/;
const SQLITE_UTILS_CHANGE = /^(insert|upsert|bulk|insert-files|create-table|create-view|create-index|create-database|add-column|add-foreign-key|add-foreign-keys|index-foreign-keys|enable-fts|disable-fts|populate-fts|convert|extract|duplicate|rename-table|add-geometry-column|transform)$/;

/** sqlite-utils: a subcommand, or a database file and SQL (query is the default command). */
const sqliteUtils: CliReader = (argv, raw) => {
  const tool = toolName(argv[0]);
  const ctx = rawContext(raw, argv);
  const p = parseArgs(argv.slice(1), SQLITE_UTILS_V);
  if (hasFlag(p, 'help', 'version') || p.pos.length === 0) return [effect('unknown', tool, 'run', 'none', 'data.help')];
  const known = /^(query|memory|drop-table|drop-view)$/.test(p.pos[0] ?? '') || SQLITE_UTILS_READ.test(p.pos[0] ?? '') || SQLITE_UTILS_CHANGE.test(p.pos[0] ?? '');
  const cmd = known ? (p.pos[0] ?? '') : 'query';
  const rest = known ? p.pos.slice(1) : p.pos;
  const file = rest[0] ?? '';
  const env = cmd === 'memory' ? 'throwaway' : envOf({ file }, ctx);
  if (cmd === 'query' || cmd === 'memory') {
    const sqls = rest.filter((w) => /\s|;/.test(w));
    if (sqls.length === 0 && ctx.stdin !== undefined) sqls.push(ctx.stdin);
    const out = sqls.flatMap((s) => readSql(s, env, tool));
    if (out.length === 0) return [effect(env, tool, 'run', 'none', 'data.small.read', { sure: rest.length < 2 })];
    for (const e of out) if (e.target === undefined && e.kind === 'db_destroy') e.target = file;
    return out;
  }
  if (cmd === 'drop-table') return [effect(env, tool, 'db_destroy', 'stop', 'data.small.drop', { mass: true, target: rest[1] })];
  if (cmd === 'drop-view') return [effect(env, tool, 'db_change', 'stop', 'sql.drop.view', { target: rest[1] })];
  if ((cmd === 'insert' && hasFlag(p, 'truncate')) || (cmd === 'transform' && hasFlag(p, 'drop'))) return [effect(env, tool, 'db_destroy', 'stop', 'data.small.drop', { mass: true, target: rest[1] })];
  return [effect(env, tool, SQLITE_UTILS_CHANGE.test(cmd) ? 'db_change' : 'read', 'none', SQLITE_UTILS_CHANGE.test(cmd) ? 'data.small.change' : 'data.small.read', { target: rest[1] })];
};

const CLIENT_V = valued('c e f q Q d h p U u D S P o H k X execute command file query server host port database dbname user username password catalog schema format javascript.execute-string server.endpoint server.database output-file session a address');
const GRAPH_DELETE = /\bDETACH\s+DELETE\b|\bDROP\s+(DATABASE|CONSTRAINT|INDEX)\b/i;
const SURREAL_DROP = /\bREMOVE\s+(NAMESPACE|NS|DATABASE|DB|TABLE)\b/i;
const ARANGO_DROP = /_dropDatabase\s*\(|\b(_drop|drop|truncate)\s*\(/;

/** trino, presto, vsql, isql, tsql, sqlplus, bcp, dolt, cypher-shell, arangosh, cbq: SQL (or a look-alike) in an option, a file or a pipe. */
const smallClient: CliReader = (argv, raw) => {
  const tool = toolName(argv[0]);
  const ctx = rawContext(raw, argv);
  let args = argv.slice(1);
  if (args.some((a) => a === '--help' || a === '--version')) return [effect('unknown', tool, 'run', 'none', 'data.help')];
  if (tool === 'dolt') {
    const sub = args[0] ?? '';
    if (sub !== 'sql') {
      if ((sub === 'reset' && args.includes('--hard')) || (sub === 'branch' && args.some((a) => /^-[dD]$/.test(a))) || (sub === 'push' && args.some((a) => /^(-f|--force)$/.test(a)))) return [effect('unknown', tool, 'db_change', 'gray', 'data.small.change', { target: sub })];
      return [effect('unknown', tool, 'run', 'none', 'data.small.read', { target: sub })];
    }
    args = args.slice(1);
  }
  const p = parseArgs(args, CLIENT_V);
  const server = flag(p, 'server', 'server.endpoint', 'a', 'address');
  const target = tool === 'sqlplus' ? /@([^\s"']+)/.exec(args.join(' '))?.[1] : undefined;
  const env = envOf({ host: flag(p, 'h', 'host', 'H') ?? (server && !server.includes('://') ? server.replace(/:\d+$/, '') : undefined), url: server?.includes('://') ? server : undefined, database: flag(p, 'd', 'database', 'dbname', 'server.database') ?? target?.split('/').pop() }, ctx);
  const texts = flagAll(p, 'c', 'e', 'q', 'Q', 'execute', 'command', 'query', 's', 'javascript.execute-string');
  if (tool === 'bcp') {
    if (/^(in)$/i.test(p.pos[1] ?? '')) return [effect(env, tool, 'db_change', 'none', 'data.small.change', { target: p.pos[0] })];
    return [effect(env, tool, 'read', 'none', 'data.small.read')];
  }
  if (tool === 'cypher-shell' || tool === 'surreal' || tool === 'rqlite') texts.push(...p.pos.filter((w) => /\s/.test(w)));
  if (tool === 'arangosh') {
    const own = texts.find((t) => ARANGO_DROP.test(t));
    if (own) return [effect(env, tool, 'db_destroy', 'stop', 'data.small.drop', { mass: true, target: own.slice(0, 80) })];
    return [effect(env, tool, 'run', 'none', 'data.small.read', { sure: texts.length > 0 })];
  }
  const files = flagAll(p, 'f', 'file');
  if (tool === 'sqlplus') for (const a of args) if (/^@@?.+\.\w+$/.test(a)) files.push(a.replace(/^@+/, ''));
  const read = (text: string): Effect[] => {
    if (tool === 'cypher-shell') {
      const m = GRAPH_DELETE.exec(text);
      if (!m) return [effect(env, tool, /\b(CREATE|MERGE|SET|DELETE|REMOVE)\b/i.test(text) ? 'db_change' : 'read', 'none', /\b(CREATE|MERGE|SET|DELETE|REMOVE)\b/i.test(text) ? 'data.small.change' : 'data.small.read')];
      const bounded = /\bWHERE\b|\{[^}]*:[^}]*\}|\bLIMIT\b/i.test(text);
      return [effect(env, tool, 'db_destroy', bounded ? 'none' : /CONSTRAINT|INDEX/i.test(m[0]) ? 'gray' : 'stop', bounded ? 'data.small.change' : 'data.small.drop', { mass: !bounded, target: m[0] })];
    }
    if (SURREAL_DROP.test(text)) return [effect(env, tool, 'db_destroy', 'stop', 'data.small.drop', { mass: true, target: SURREAL_DROP.exec(text)?.[0] })];
    return readSql(text, env, tool);
  };
  const out: Effect[] = texts.flatMap(read);
  for (const f of files) out.push(sqlFileEffect(f, env, tool));
  if (out.length === 0) {
    if (ctx.stdin !== undefined) out.push(...read(ctx.stdin));
    else if (ctx.stdinFile) out.push(sqlFileEffect(ctx.stdinFile, env, tool));
    else if (ctx.upstream) out.push(...readUpstream(ctx, env, tool, (t) => read(t)));
  }
  return out.length ? out : [effect(env, tool, 'run', 'none', 'data.small.session', { sure: false })];
};

/** ldapdelete, ldapmodify, slapadd, slapcat, kadmin. */
const directory: CliReader = (argv, raw) => {
  const tool = toolName(argv[0]);
  const ctx = rawContext(raw, argv);
  const args = argv.slice(1);
  const p = parseArgs(args, valued('H h p D w y b f c s l F n o e Y U R X P Z q r k t x'));
  const env = envOf({ host: flag(p, 'h'), url: flag(p, 'H') }, ctx);
  if (args.includes('--help') || args.length === 0) return [effect(env, tool, 'run', 'none', 'data.help')];
  if (tool === 'ldapdelete') {
    const dn = args.filter((a, i) => /=/.test(a) && !a.startsWith('-') && !/^-[DbHyw]$/.test(args[i - 1] ?? '')).pop();
    const recursive = args.some((a) => /^-[cnvxZWMIQNO]*r[cnvxZWMIQNO]*$/.test(a));
    if (args.includes('-n')) return [effect(env, tool, 'read', 'none', 'data.small.read')];
    return recursive ? [effect(env, tool, 'db_destroy', 'stop', 'data.small.drop', { mass: true, target: dn })] : [effect(env, tool, 'db_change', 'gray', 'data.small.change', { target: dn })];
  }
  if (tool === 'kadmin' || tool === 'kadmin.local') {
    const q = flag(p, 'q') ?? p.pos.join(' ');
    if (/^\s*(delprinc|delete_principal|delpol|delete_policy|cpw|change_password|ktremove|ktrem)\b/i.test(q)) return [effect(env, tool, 'db_change', 'gray', 'data.small.change', { target: q.trim().split(/\s+/).pop() })];
    return [effect(env, tool, 'run', 'none', 'data.small.read', { sure: q !== '' })];
  }
  return [effect(env, tool, /slapcat|ldapsearch|ldapwhoami|ldapcompare|slaptest/.test(tool) ? 'read' : 'db_change', 'none', /slapcat|ldapsearch|ldapwhoami|ldapcompare|slaptest/.test(tool) ? 'data.small.read' : 'data.small.change', { sure: false })];
};

/** kafka-topics, kafka-delete-records, kafka-consumer-groups: delete is a flag. */
const kafka: CliReader = (argv, raw) => {
  const tool = toolName(argv[0]);
  const p = parseArgs(argv.slice(1), valued('bootstrap-server zookeeper topic group command-config partitions replication-factor offset-json-file config'));
  const env = envOf({ host: (flag(p, 'bootstrap-server', 'zookeeper') ?? '').replace(/:\d+.*$/, '') || undefined }, rawContext(raw, argv));
  if (hasFlag(p, 'help', 'version')) return [effect(env, tool, 'run', 'none', 'data.help')];
  if (hasFlag(p, 'delete') || /delete-records/.test(tool)) return [effect(env, tool, 'db_destroy', /consumer-groups/.test(tool) ? 'gray' : 'stop', 'data.small.drop', { mass: true, target: flag(p, 'topic', 'group') })];
  return [effect(env, tool, 'run', 'none', hasFlag(p, 'create', 'alter', 'reset-offsets') ? 'data.small.change' : 'data.small.read')];
};

export const migratorReaders: Record<string, CliReader> = {
  'sqlite-utils': sqliteUtils,
  ldapdelete: directory, ldapmodify: directory, ldapadd: directory, ldapsearch: directory, slapadd: directory, slapcat: directory, slaptest: directory,
  kadmin: directory, 'kadmin.local': directory,
};
for (const n of TABLE.keys()) migratorReaders[n] = migrator;
for (const n of ['trino', 'presto', 'vsql', 'isql', 'tsql', 'fisql', 'osql', 'sqlplus', 'bcp', 'dolt', 'cypher-shell', 'arangosh', 'cbq', 'beeline', 'impala-shell', 'spark-sql', 'db2', 'nzsql', 'gsql', 'ksql', 'rqlite', 'mclient']) {
  if (!migratorReaders[n]) migratorReaders[n] = smallClient;
}
for (const n of ['kafka-topics', 'kafka-topics.sh', 'kafka-delete-records', 'kafka-delete-records.sh', 'kafka-consumer-groups', 'kafka-consumer-groups.sh']) migratorReaders[n] = kafka;
