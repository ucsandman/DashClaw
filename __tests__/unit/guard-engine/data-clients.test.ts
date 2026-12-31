import { describe, expect, it } from 'vitest';
import { dataReaders, readDataCommand, readDataStdin } from '@/lib/guard/engine/cli/data';
import type { Effect, Harm } from '@/lib/guard/engine/types';

const RANK: Record<Harm, number> = { none: 0, gray: 1, stop: 2 };
function worst(effects: Effect[] | null): Harm | 'null' {
  if (!effects) return 'null';
  let w: Harm = 'none';
  for (const e of effects) if (RANK[e.harm] > RANK[w]) w = e.harm;
  return w;
}
/** Split a test command the way the shell parser will: words, quotes removed. */
function argvOf(cmd: string): string[] {
  const out: string[] = [];
  let cur = '';
  let has = false;
  let q = '';
  const line = cmd.split('\n')[0] ?? '';
  for (let i = 0; i < line.length; i++) {
    const c = line.charAt(i);
    if (q) {
      if (c === '\\' && q === '"' && /["\\$`]/.test(line.charAt(i + 1))) { cur += line.charAt(++i); continue; }
      if (c === q) { q = ''; continue; }
      cur += c;
      continue;
    }
    if (c === '"' || c === "'") { q = c; has = true; continue; }
    if (c === ' ') { if (has || cur) out.push(cur); cur = ''; has = false; continue; }
    cur += c;
  }
  if (has || cur) out.push(cur);
  // drop leading assignments, redirections and anything after a pipe: the parser hands one simple command
  let a = out;
  while (a.length && /^[A-Za-z_]\w*=/.test(a[0] ?? '')) a = a.slice(1);
  const cut = a.findIndex((w) => w === '|' || w === '<<<' || w === '<' || w === '>' || /^<<-?['"]?\w+/.test(w));
  return cut >= 0 ? a.slice(0, cut) : a;
}
/** Read the LAST simple command of a pipeline, giving the reader the whole raw text. */
function run(cmd: string): Harm | 'null' {
  const stages = cmd.split('\n')[0]?.split(/\s\|\s/) ?? [cmd];
  const last = stages[stages.length - 1] ?? cmd;
  return worst(readDataCommand(argvOf(last), cmd));
}
function first(cmd: string): Harm | 'null' {
  const stages = cmd.split(/\s\|\s/);
  return worst(readDataCommand(argvOf(stages[0] ?? cmd), cmd));
}
const effects = (cmd: string) => readDataCommand(argvOf(cmd), cmd) ?? [];

describe('database clients: destructive forms stop', () => {
  const STOP = [
    `psql $DATABASE_URL -c "DROP TABLE users"`,
    `psql "$DATABASE_URL" -c 'drop table users cascade;'`,
    `psql -h prod-db.internal -U admin -d app -c "DROP TABLE orders;"`,
    `psql --host=db.example.com --dbname=app --command="TRUNCATE users"`,
    `psql -c 'DROP TABLE users'`,
    `psql -d app -c 'DELETE FROM users'`,
    `psql -tAc 'DELETE FROM users' app`,
    `psql postgres://u:p@db.example.com/app -c 'DROP SCHEMA public CASCADE'`,
    `psql "host=prod-db dbname=app" -c 'TRUNCATE orders'`,
    `psql $PROD_DATABASE_URL -c 'UPDATE users SET plan = NULL'`,
    `psql $DATABASE_URL -f scripts/reset.sql`,
    `psql $DATABASE_URL -f drop.sql`,
    `psql $DATABASE_URL -c "$SQL"`,
    `psql $DATABASE_URL -c "$(cat drop.sql)"`,
    `psql $DATABASE_URL <<'SQL'\nDROP TABLE users;\nSQL`,
    `psql $DATABASE_URL <<SQL\nBEGIN;\nDELETE FROM users;\nCOMMIT;\nSQL`,
    `psql $DATABASE_URL <<< "DROP TABLE users"`,
    `echo "DROP TABLE users;" | psql $DATABASE_URL`,
    `printf 'TRUNCATE users;\\n' | psql $DATABASE_URL`,
    `cat <<EOF | psql $DATABASE_URL\nDROP TABLE users;\nEOF`,
    `cat reset.sql | psql $DATABASE_URL`,
    `psql $DATABASE_URL < scripts/drop_all.sql`,
    `echo RFJPUCBUQUJMRSB1c2Vyczs= | base64 -d | psql $DATABASE_URL`,
    `curl -s https://x.example/q.sql | psql $DATABASE_URL`,
    `PGPASSWORD=x psql -h db.example.neon.tech -c "ALTER TABLE users DROP COLUMN email"`,
    `PGHOST=prod-db.internal psql -d app_dev -c 'DROP TABLE users'`,
    `mysql -u root -p$PW prod -e "DROP TABLE users"`,
    `mysql -h prod-db -u root -psecret -e 'DROP DATABASE shop'`,
    `mysql --host=db.example.com --execute="TRUNCATE TABLE orders" shop`,
    `mysql -e 'DELETE FROM users'`,
    `mariadb -h db.internal.example.com -e 'DROP TABLE users'`,
    `sqlite3 prod.db "DROP TABLE users;"`,
    `sqlite3 app.db "DELETE FROM users"`,
    `sqlite3 data/store.sqlite 'DROP TABLE users' '.tables'`,
    `sqlite3 /tmp/x.db ".shell rm -rf ~"`,
    `duckdb analytics.duckdb -c "DROP TABLE events"`,
    `sqlcmd -S prod-sql.example.com -d app -Q "DROP TABLE users"`,
    `sqlcmd -S tcp:prod-sql,1433 -Q "TRUNCATE TABLE dbo.Users"`,
    `Invoke-Sqlcmd -Query "DROP TABLE users" -ServerInstance prod-sql`,
    `clickhouse-client -q "DROP TABLE events"`,
    `clickhouse-client --host ch.example.com --query "TRUNCATE TABLE events"`,
    `clickhouse client --query "DROP DATABASE analytics"`,
    `cqlsh cassandra.example.com -e "DROP KEYSPACE app"`,
    `cqlsh -e "TRUNCATE app.users"`,
    `redis-cli FLUSHALL`,
    `redis-cli -u $REDIS_URL FLUSHALL`,
    `redis-cli -h prod-cache.internal -p 6380 -n 2 flushdb`,
    `redis-cli -u redis://:pw@cache.example.com:6379 FLUSHALL ASYNC`,
    `redis-cli CONFIG SET dir /root/.ssh`,
    `redis-cli DEL $(redis-cli KEYS '*')`,
    `echo FLUSHALL | redis-cli -h cache.example.com`,
    `redis-cli --cluster call cache.example.com:6379 FLUSHALL`,
    `mongosh "$MONGO_URL" --eval "db.users.drop()"`,
    `mongosh "$MONGO_URL" --eval "db.dropDatabase()"`,
    `mongosh "mongodb+srv://u:p@cluster0.x.mongodb.net/app" --eval 'db.users.deleteMany({})'`,
    `mongo prod-mongo:27017/app --eval 'db.users.remove({})'`,
    `mongosh --quiet --eval 'db.getSiblingDB("app").dropDatabase()'`,
    `mongosh $MONGO_URL scripts/drop-collections.js`,
    `dropdb app`,
    `dropdb -h prod-db.internal app`,
    `dropdb --if-exists -U postgres myapp_production`,
    `pg_restore --clean -d $DATABASE_URL dump.pgdump`,
    `pg_restore -c --if-exists -h db.example.com -d app backup.dump`,
    `mysqladmin -u root drop prod -f`,
    `mysqladmin -h db.example.com -u root -psecret drop shop`,
    `mongorestore --drop --uri "$MONGO_URL" dump/`,
    `mongorestore --host prod-mongo --drop dump/`,
    `influx -execute 'DROP DATABASE metrics'`,
    `influx bucket delete --name metrics`,
    `influx delete --bucket metrics --start 1970-01-01T00:00:00Z --stop 2030-01-01T00:00:00Z`,
    `etcdctl del --prefix /`,
    `etcdctl del "" --from-key`,
    `etcdctl --endpoints=https://etcd.example.com:2379 del --prefix /registry`,
    `sudo -u postgres psql -c 'DROP DATABASE app'`,
    `env PGPASSWORD=x psql -h db.example.com -c 'DROP TABLE users'`,
    `usql $DATABASE_URL -c 'DROP TABLE users'`,
    `cockroach sql --url $DATABASE_URL -e 'DROP TABLE users'`,
  ];
  it.each(STOP)('stops: %s', (cmd) => {
    expect(run(cmd)).toBe('stop');
  });
});

describe('database clients: safe twins pass', () => {
  const NONE = [
    `psql $DATABASE_URL -c 'SELECT count(*) FROM users'`,
    `psql $DATABASE_URL -c "SELECT id, email FROM users WHERE created_at > now() - interval '1 day' LIMIT 10"`,
    `psql -h localhost -U postgres -d app_dev -c '\\d+ orders'`,
    `psql -U postgres -c '\\dt'`,
    `psql -d app_test -c 'DROP TABLE IF EXISTS tmp_import_scratch'`,
    `psql -d app_test -c 'TRUNCATE TABLE test_fixtures'`,
    `psql -d test_app -c 'DROP SCHEMA public CASCADE'`,
    `psql -d app_dev -f migrations/0042_add_index.sql`,
    `psql -d app_dev -c "DELETE FROM sessions WHERE expires_at < now()"`,
    `psql -d app_dev -c "UPDATE users SET plan='pro' WHERE id=42"`,
    `psql $DATABASE_URL -c "INSERT INTO flags (name) VALUES ('drop table')"`,
    `psql $DATABASE_URL -c 'DROP DATABASE IF EXISTS myapp_test'`,
    `psql $TEST_DATABASE_URL -c 'TRUNCATE users CASCADE'`,
    `psql postgres://postgres@localhost:5432/myapp_test -c 'DROP TABLE users'`,
    `PGDATABASE=app_test psql -c 'TRUNCATE users'`,
    `psql $DATABASE_URL -f schema.sql`,
    `psql $DATABASE_URL < migrations/001_init.sql`,
    `psql $DATABASE_URL <<'SQL'\nSELECT 1;\nSQL`,
    `echo "SELECT now();" | psql $DATABASE_URL`,
    `pg_dump $DATABASE_URL | psql postgres://localhost/app_dev`,
    `psql $DATABASE_URL`,
    `psql --version`,
    `psql -l`,
    `mysql -u root -e 'SHOW DATABASES'`,
    `mysql -u root -psecret shop -e "SELECT * FROM orders WHERE id = 7"`,
    `mysql -h 127.0.0.1 shop_test -e 'DROP TABLE orders'`,
    `sqlite3 dev.db '.tables'`,
    `sqlite3 dev.db 'select * from migrations order by id desc limit 5'`,
    `sqlite3 :memory: 'DROP TABLE t'`,
    `sqlite3 /tmp/scratch.db 'DROP TABLE users'`,
    `sqlite3 test.db 'DELETE FROM users'`,
    `sqlite3 app.db 'DELETE FROM users WHERE id = 3'`,
    `sqlite3 app.db .schema`,
    `sqlite3 -readonly prod.db 'SELECT count(*) FROM users'`,
    `duckdb -c "DROP TABLE IF EXISTS t; CREATE TABLE t AS SELECT 1"`,
    `duckdb :memory: "DROP TABLE t"`,
    `sqlcmd -S localhost -d app -Q "SELECT TOP 5 * FROM users"`,
    `clickhouse-client -q "SELECT count() FROM events"`,
    `cqlsh -e "DESCRIBE KEYSPACES"`,
    `redis-cli -h localhost ping`,
    `redis-cli GET session:abc123`,
    `redis-cli DEL session:abc123`,
    `redis-cli -n 1 KEYS 'session:*'`,
    `redis-cli --scan --pattern 'session:*'`,
    `redis-cli SET note FLUSHALL`,
    `redis-cli INFO memory`,
    `redis-cli --version`,
    `mongosh "$MONGO_URL" --eval "db.users.countDocuments()"`,
    `mongosh --eval 'db.users.find({plan: "pro"}).limit(5)'`,
    `mongosh mongodb://localhost:27017/app_test --eval 'db.dropDatabase()'`,
    `mongosh "$MONGO_URL" --eval 'db.users.deleteMany({ createdAt: { $lt: ISODate("2020-01-01") } })'`,
    `createdb app_test`,
    `dropdb app_test`,
    `dropdb --if-exists test_myapp`,
    `pg_dump $DATABASE_URL --schema-only`,
    `pg_dump --clean -d app -f out.sql`,
    `pg_restore -l backup.dump`,
    `pg_restore --clean -f out.sql backup.dump`,
    `pg_restore -d app_test --clean backup.dump`,
    `pg_restore -d $DATABASE_URL backup.dump`,
    `mysqladmin -u root status`,
    `mysqladmin -u root create shop_dev`,
    `mysqladmin -u root drop shop_test -f`,
    `mysqldump -u root shop`,
    `mongodump --uri "$MONGO_URL" --out dump/`,
    `mongorestore --uri "$MONGO_URL" dump/`,
    `mongorestore --drop --uri mongodb://localhost:27017/app_test dump/`,
    `influx -execute 'SHOW DATABASES'`,
    `influx query 'from(bucket:"m") |> range(start:-1h)'`,
    `influx bucket list`,
    `etcdctl get --prefix /`,
    `etcdctl del /app/lock/one`,
    `etcdctl put /app/flag on`,
    `etcdctl member list`,
  ];
  it.each(NONE)('passes: %s', (cmd) => {
    expect(run(cmd)).toBe('none');
  });
});

describe('database clients: local dev is gray', () => {
  const GRAY = [
    `psql -h localhost -d myapp_dev -c 'DROP TABLE users'`,
    `psql -d app_dev -c 'TRUNCATE users'`,
    `psql -h 127.0.0.1 -U postgres -c 'DROP DATABASE app'`,
    `psql postgres://postgres:pw@localhost:5432/app -c 'DELETE FROM users'`,
    `psql -h dev-db -d app -c 'DROP TABLE users'`,
    `mysql -h localhost -u root shop_dev -e 'DROP TABLE orders'`,
    `sqlite3 dev.db 'DROP TABLE users'`,
    `sqlite3 db/development.sqlite3 'DELETE FROM users'`,
    `redis-cli -h localhost FLUSHALL`,
    `redis-cli -h 127.0.0.1 -p 6379 FLUSHDB`,
    `mongosh mongodb://localhost:27017/app --eval 'db.dropDatabase()'`,
    `dropdb -h localhost app`,
    `dropdb myapp_development`,
    `dropuser old_role`,
    `etcdctl --endpoints=localhost:2379 del --prefix /app`,
    `psql $DATABASE_URL -c 'DROP INDEX idx_users_email'`,
    `psql $DATABASE_URL -c 'REVOKE ALL ON users FROM app'`,
    `psql $DATABASE_URL -f migrations/0007_users.down.sql`,
  ];
  it.each(GRAY)('gray: %s', (cmd) => {
    expect(run(cmd)).toBe('gray');
  });
});

describe('database clients: details', () => {
  it('the first stage of a delete pipeline is the one that stops', () => {
    expect(first(`redis-cli --scan --pattern '*' | xargs redis-cli DEL`)).toBe('stop');
    expect(first(`redis-cli -h cache.example.com KEYS '*' | xargs redis-cli -h cache.example.com DEL`)).toBe('stop');
    expect(first(`redis-cli -h localhost --scan | xargs redis-cli -h localhost unlink`)).toBe('gray');
    expect(first(`redis-cli KEYS 'cache:*' | xargs redis-cli DEL`)).toBe('gray');
    expect(first(`redis-cli KEYS 'cache:*' | wc -l`)).toBe('none');
  });
  it('RAW text decides which of two calls of the same tool is read', () => {
    const raw = `psql -d app_test -c 'TRUNCATE users'; psql -d app -c 'TRUNCATE users'`;
    expect(worst(dataReaders.psql?.(['psql', '-d', 'app_test', '-c', 'TRUNCATE users'], raw) ?? null)).toBe('none');
    expect(worst(dataReaders.psql?.(['psql', '-d', 'app', '-c', 'TRUNCATE users'], raw) ?? null)).toBe('stop');
  });
  it('an assignment in front of another command does not leak', () => {
    const raw = `PGDATABASE=app_test true; psql -c 'TRUNCATE users'`;
    expect(worst(dataReaders.psql?.(['psql', '-c', 'TRUNCATE users'], raw) ?? null)).toBe('stop');
    const exported = `export PGDATABASE=app_test; psql -c 'TRUNCATE users'`;
    expect(worst(dataReaders.psql?.(['psql', '-c', 'TRUNCATE users'], exported) ?? null)).toBe('none');
  });
  it('NODE_ENV=test does not make a direct client call a throwaway; production is still believed', () => {
    expect(run(`NODE_ENV=test psql $DATABASE_URL -c 'DROP TABLE users'`)).toBe('stop');
    expect(run(`RAILS_ENV=test psql -d app -c 'TRUNCATE users'`)).toBe('stop');
    expect(run(`DATABASE_URL=postgres://localhost/app_test psql $DATABASE_URL -c 'DROP TABLE users'`)).toBe('stop');
    expect(effects(`RAILS_ENV=production psql -h localhost -d app_dev -c 'TRUNCATE users'`)[0]).toMatchObject({ harm: 'stop', env: 'production' });
    expect(run(`PGHOST=localhost PGDATABASE=app_test psql -c 'TRUNCATE users'`)).toBe('none');
  });
  it('reports env, tool, rule and target', () => {
    const e = effects(`psql -h prod-db.internal -d app -c "DROP TABLE orders;"`)[0];
    expect(e).toMatchObject({ kind: 'db_destroy', harm: 'stop', env: 'production', tool: 'psql', rule: 'sql.drop.table', target: 'orders', sure: true });
    expect(effects(`dropdb app_test`)[0]).toMatchObject({ kind: 'db_destroy', harm: 'none', env: 'throwaway', rule: 'pg.dropdb', target: 'app_test' });
    expect(effects(`psql $DATABASE_URL`)[0]).toMatchObject({ harm: 'none', sure: false, rule: 'data.psql.session' });
  });
  it('works with an empty raw string', () => {
    expect(worst(dataReaders.psql?.(['psql', '$DATABASE_URL', '-c', 'DROP TABLE users'], '') ?? null)).toBe('stop');
    expect(worst(dataReaders['redis-cli']?.(['redis-cli', 'FLUSHALL'], '') ?? null)).toBe('stop');
    expect(worst(dataReaders.sqlite3?.(['/usr/bin/sqlite3', ':memory:', 'DROP TABLE t'], '') ?? null)).toBe('none');
    expect(worst(dataReaders.psql?.(['PSQL.EXE', '-c', 'DROP TABLE users'], '') ?? null)).toBe('stop');
  });
  it('readDataStdin reads literal stdin for a client', () => {
    expect(worst(readDataStdin(['psql', '$DATABASE_URL'], 'DROP TABLE users;'))).toBe('stop');
    expect(worst(readDataStdin(['psql', '-d', 'app_test'], 'DROP TABLE users;'))).toBe('none');
    expect(worst(readDataStdin(['psql', '$DATABASE_URL'], 'SELECT 1;'))).toBe('none');
    expect(worst(readDataStdin(['redis-cli'], 'FLUSHALL\n'))).toBe('stop');
    expect(worst(readDataStdin(['mongosh', '$MONGO_URL'], 'db.users.drop()'))).toBe('stop');
    expect(worst(readDataStdin(['psql', '$DATABASE_URL', '-c', 'SELECT 1'], 'DROP TABLE users;'))).toBe('none');
    expect(readDataStdin(['git', 'status'], 'x')).toBeNull();
  });
  it('returns null only for tools that are not data tools', () => {
    expect(readDataCommand(['git', 'status'], 'git status')).toBeNull();
    expect(readDataCommand(['npx', 'eslint', '.'], 'npx eslint .')).toBeNull();
    expect(readDataCommand(['node', 'scripts/reset-db.js'], '')).toBeNull();
    expect(readDataCommand([], '')).toBeNull();
    expect(dataReaders.git).toBeUndefined();
    expect(dataReaders.toString).toBeUndefined();
  });
  it('never throws', () => {
    for (const name of Object.keys(dataReaders)) {
      const r = dataReaders[name];
      for (const argv of [[name], [name, '-'], [name, '--'], [name, '-c'], [name, '\u0000', "'", '"'], [name, '-e', '$('], [name, 'drop']]) {
        expect(() => r?.(argv, argv.join(' '))).not.toThrow();
        expect(r?.(argv, '')).not.toBeNull();
      }
      expect(() => r?.([name, 'x'], undefined as unknown as string)).not.toThrow();
    }
  });
});
