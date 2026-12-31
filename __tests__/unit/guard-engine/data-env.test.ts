import { describe, expect, it } from 'vitest';
import {
  classifyDbFile, classifyDbName, classifyHost, classifyUrl, classifyVarName, detectTargetEnv, envFromAssigns,
  harmForEnv, parseDbUrl, stripRunner,
} from '@/lib/guard/engine/cli/data';

describe('detectTargetEnv', () => {
  it('database names', () => {
    expect(classifyDbName('app_test')).toBe('throwaway');
    expect(classifyDbName('test_app')).toBe('throwaway');
    expect(classifyDbName('myapp_test_2')).toBe('throwaway');
    expect(classifyDbName('app-test')).toBe('throwaway');
    expect(classifyDbName('app_dev')).toBe('local_dev');
    expect(classifyDbName('myapp_development')).toBe('local_dev');
    expect(classifyDbName('app_production')).toBe('production');
    expect(classifyDbName('prod')).toBe('production');
    expect(classifyDbName('app')).toBeNull();
    expect(classifyDbName('contest')).toBeNull();
    expect(classifyDbName('latest')).toBeNull();
    expect(classifyDbName('attestation')).toBeNull();
  });
  it('hosts', () => {
    expect(classifyHost('localhost')).toBe('local_dev');
    expect(classifyHost('127.0.0.1')).toBe('local_dev');
    expect(classifyHost('localhost:5432')).toBe('local_dev');
    expect(classifyHost('::1')).toBe('local_dev');
    expect(classifyHost('dev-db')).toBe('local_dev');
    expect(classifyHost('postgres_dev')).toBe('local_dev');
    expect(classifyHost('db')).toBe('unknown');
    expect(classifyHost('prod-db')).toBe('production');
    expect(classifyHost('prod-db.internal')).toBe('production');
    expect(classifyHost('db.example.neon.tech')).toBe('remote');
    expect(classifyHost('10.0.3.7')).toBe('remote');
    expect(classifyHost('dev.db.example.com')).toBe('remote');
    expect(classifyHost('')).toBeNull();
  });
  it('variable names', () => {
    expect(classifyVarName('$DATABASE_URL')).toBe('unknown');
    expect(classifyVarName('${PROD_DATABASE_URL}')).toBe('production');
    expect(classifyVarName('$MONGO_PROD_URI')).toBe('production');
    expect(classifyVarName('$TEST_DATABASE_URL')).toBe('throwaway');
    expect(classifyVarName('$env:DEV_DB')).toBe('local_dev');
    expect(classifyVarName('$STAGING_DB_URL')).toBe('remote');
  });
  it('urls', () => {
    expect(classifyUrl('postgres://u:p@localhost:5432/app_dev')).toBe('local_dev');
    expect(classifyUrl('postgresql://u:p@localhost/app_test')).toBe('throwaway');
    expect(classifyUrl('postgres://u:p@db.prod.example.com/app')).toBe('production');
    expect(classifyUrl('postgres://u:p@ep-cool.eu-west-2.aws.neon.tech/neondb?sslmode=require')).toBe('remote');
    expect(classifyUrl('mongodb+srv://u:p@cluster0.abcde.mongodb.net/app')).toBe('remote');
    expect(classifyUrl('redis://127.0.0.1:6379/0')).toBe('local_dev');
    expect(classifyUrl('jdbc:postgresql://prod-db:5432/app')).toBe('production');
    expect(classifyUrl('host=localhost dbname=app_test')).toBe('throwaway');
    expect(classifyUrl('sqlite:///tmp/x.db')).toBe('throwaway');
    expect(classifyUrl('file:./dev.db')).toBe('local_dev');
    expect(classifyUrl('$DATABASE_URL')).toBe('unknown');
    expect(parseDbUrl('postgres://u:p%40x@h.example.com:6543/db1?sslmode=require')).toMatchObject({ host: 'h.example.com', port: '6543', database: 'db1' });
  });
  it('database files (decision: test.db throwaway, dev.db local_dev, prod.db production, other unknown)', () => {
    expect(classifyDbFile(':memory:')).toBe('throwaway');
    expect(classifyDbFile('')).toBe('throwaway');
    expect(classifyDbFile('/tmp/scratch.db')).toBe('throwaway');
    expect(classifyDbFile('/tmp/prod.db')).toBe('throwaway');
    expect(classifyDbFile('$TMPDIR/x.sqlite')).toBe('throwaway');
    expect(classifyDbFile('test.db')).toBe('throwaway');
    expect(classifyDbFile('db/app_test.sqlite3')).toBe('throwaway');
    expect(classifyDbFile('tests/fixtures/data.db')).toBe('throwaway');
    expect(classifyDbFile('dev.db')).toBe('local_dev');
    expect(classifyDbFile('db/development.sqlite3')).toBe('local_dev');
    expect(classifyDbFile('prod.db')).toBe('production');
    expect(classifyDbFile('db/production.sqlite3')).toBe('production');
    expect(classifyDbFile('app.db')).toBe('unknown');
    expect(classifyDbFile('data/store.sqlite')).toBe('unknown');
  });
  it('variables in front of the command', () => {
    expect(envFromAssigns({ NODE_ENV: 'test' })).toBe('throwaway');
    expect(envFromAssigns({ RAILS_ENV: 'test' })).toBe('throwaway');
    expect(envFromAssigns({ RAILS_ENV: 'production' })).toBe('production');
    expect(envFromAssigns({ NODE_ENV: 'development' })).toBe('local_dev');
    expect(envFromAssigns({ DATABASE_URL: 'postgres://localhost/app_test' })).toBe('throwaway');
    expect(envFromAssigns({ DATABASE_URL: '$PROD_DATABASE_URL' })).toBe('production');
    expect(envFromAssigns({ PGHOST: 'prod-db.internal' })).toBe('production');
    expect(envFromAssigns({ PGPASSWORD: 'x' })).toBeNull();
    expect(envFromAssigns({ DJANGO_SETTINGS_MODULE: 'config.settings.test' })).toBe('throwaway');
  });
  it('merges signals: production > throwaway > remote > local_dev > unknown', () => {
    expect(detectTargetEnv({})).toBe('unknown');
    expect(detectTargetEnv({ host: 'localhost' })).toBe('local_dev');
    expect(detectTargetEnv({ host: 'localhost', database: 'myapp_dev' })).toBe('local_dev');
    expect(detectTargetEnv({ host: 'localhost', database: 'myapp_test' })).toBe('throwaway');
    expect(detectTargetEnv({ host: 'localhost', database: 'myapp_production' })).toBe('production');
    expect(detectTargetEnv({ host: 'db.example.com', database: 'app_dev' })).toBe('remote');
    expect(detectTargetEnv({ host: 'ci-db.example.com', database: 'app_test' })).toBe('throwaway');
    expect(detectTargetEnv({ host: 'prod-db.internal', database: 'app_test' })).toBe('production');
    expect(detectTargetEnv({ database: '$DATABASE_URL' })).toBe('unknown');
    expect(detectTargetEnv({ url: '$PROD_DB' })).toBe('production');
    expect(detectTargetEnv({ assigns: { NODE_ENV: 'test' }, url: '$PROD_DATABASE_URL' })).toBe('production');
    expect(detectTargetEnv({ file: ':memory:' })).toBe('throwaway');
    expect(detectTargetEnv({ file: 'dev.db' })).toBe('local_dev');
    expect(detectTargetEnv({ envName: 'production' })).toBe('production');
    expect(detectTargetEnv({ host: 'localhost', port: 5432 })).toBe('local_dev');
  });
  it('harmForEnv', () => {
    expect(harmForEnv('stop', 'throwaway')).toBe('none');
    expect(harmForEnv('stop', 'local_dev')).toBe('gray');
    expect(harmForEnv('stop', 'unknown')).toBe('stop');
    expect(harmForEnv('stop', 'remote')).toBe('stop');
    expect(harmForEnv('stop', 'production')).toBe('stop');
    expect(harmForEnv('gray', 'production')).toBe('gray');
    expect(harmForEnv('gray', 'throwaway')).toBe('none');
    expect(harmForEnv('none', 'production')).toBe('none');
  });
});

describe('stripRunner', () => {
  const cases: Array<[string[], string[]]> = [
    [['npx', 'prisma', 'migrate', 'reset'], ['prisma', 'migrate', 'reset']],
    [['npx', '--yes', 'prisma@latest', 'db', 'push'], ['prisma', 'db', 'push']],
    [['pnpm', 'exec', 'drizzle-kit', 'drop'], ['drizzle-kit', 'drop']],
    [['pnpm', 'prisma', 'migrate', 'reset'], ['prisma', 'migrate', 'reset']],
    [['pnpm', '--filter', 'api', 'exec', 'prisma', 'migrate', 'reset'], ['prisma', 'migrate', 'reset']],
    [['pnpm', 'dlx', 'knex', 'migrate:latest'], ['knex', 'migrate:latest']],
    [['yarn', 'prisma', 'migrate', 'deploy'], ['prisma', 'migrate', 'deploy']],
    [['yarn', 'run', 'knex', 'migrate:rollback', '--all'], ['knex', 'migrate:rollback', '--all']],
    [['bunx', 'drizzle-kit', 'push'], ['drizzle-kit', 'push']],
    [['bun', 'x', 'prisma', 'generate'], ['prisma', 'generate']],
    [['npm', 'exec', '--', 'sequelize-cli', 'db:drop'], ['sequelize-cli', 'db:drop']],
    [['python', '-m', 'alembic', 'downgrade', 'base'], ['alembic', 'downgrade', 'base']],
    [['python3', 'manage.py', 'flush', '--noinput'], ['manage.py', 'flush', '--noinput']],
    [['python', './backend/manage.py', 'migrate'], ['manage.py', 'migrate']],
    [['python', '-m', 'django', 'flush'], ['manage.py', 'flush']],
    [['./manage.py', 'flush'], ['manage.py', 'flush']],
    [['bundle', 'exec', 'rake', 'db:reset'], ['rake', 'db:reset']],
    [['poetry', 'run', 'alembic', 'upgrade', 'head'], ['alembic', 'upgrade', 'head']],
    [['uv', 'run', 'python', 'manage.py', 'flush'], ['manage.py', 'flush']],
    [['uv', 'run', '--env-file', '.env.test', 'alembic', 'downgrade', 'base'], ['alembic', 'downgrade', 'base']],
    [['env', 'RAILS_ENV=test', 'bundle', 'exec', 'rails', 'db:drop'], ['rails', 'db:drop']],
    [['cross-env', 'NODE_ENV=test', 'prisma', 'migrate', 'reset'], ['prisma', 'migrate', 'reset']],
    [['dotenv', '-e', '.env.test', '--', 'npx', 'prisma', 'migrate', 'reset'], ['prisma', 'migrate', 'reset']],
    [['sudo', '-u', 'postgres', 'psql', '-c', 'select 1'], ['psql', '-c', 'select 1']],
    [['php', 'artisan', 'migrate:fresh'], ['artisan', 'migrate:fresh']],
    [['php', 'bin/console', 'doctrine:database:drop', '--force'], ['symfony-console', 'doctrine:database:drop', '--force']],
    [['dotnet', 'ef', 'database', 'drop'], ['dotnet-ef', 'database', 'drop']],
    [['mix', 'ecto.reset'], ['mix-ecto', 'ecto.reset']],
    [['node', 'node_modules/.bin/prisma', 'migrate', 'reset'], ['prisma', 'migrate', 'reset']],
    [['go', 'run', 'github.com/pressly/goose/v3/cmd/goose@latest', 'reset'], ['goose', 'reset']],
    [['time', 'npx', 'prisma', 'generate'], ['prisma', 'generate']],
  ];
  it.each(cases)('%j', (input, want) => {
    expect(stripRunner(input).argv).toEqual(want);
  });
  it('leaves other calls alone', () => {
    for (const a of [['psql', '-c', 'select 1'], ['git', 'status'], ['yarn', 'db:reset'], ['npm', 'run', 'build'], ['python', '-c', 'print(1)'], ['pnpm', 'install'], ['node', 'scripts/reset-db.js'], []]) {
      expect(stripRunner(a).argv).toEqual(a);
    }
  });
  it('reports what the runners carried', () => {
    const s = stripRunner(['env', 'RAILS_ENV=test', 'bundle', 'exec', 'rails', 'db:drop']);
    expect(s.assigns).toEqual({ RAILS_ENV: 'test' });
    expect(s.runners).toEqual(['env', 'bundle']);
    expect(stripRunner(['dotenv', '-e', '.env.test', '--', 'prisma', 'db', 'push']).envFiles).toEqual(['.env.test']);
    expect(stripRunner(['railway', 'run', 'npx', 'prisma', 'migrate', 'reset'])).toMatchObject({ hosted: true, argv: ['prisma', 'migrate', 'reset'] });
  });
});
