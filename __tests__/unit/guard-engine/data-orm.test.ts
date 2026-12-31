import { describe, expect, it } from 'vitest';
import { dataReaders, readDataCommand } from '@/lib/guard/engine/cli/data';
import type { Effect, Harm } from '@/lib/guard/engine/types';

const RANK: Record<Harm, number> = { none: 0, gray: 1, stop: 2 };
function worst(effects: Effect[] | null): Harm | 'null' {
  if (!effects) return 'null';
  let w: Harm = 'none';
  for (const e of effects) if (RANK[e.harm] > RANK[w]) w = e.harm;
  return w;
}
function argvOf(cmd: string): string[] {
  const out: string[] = [];
  let cur = '';
  let has = false;
  let q = '';
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd.charAt(i);
    if (q) { if (c === q) { q = ''; continue; } cur += c; continue; }
    if (c === '"' || c === "'") { q = c; has = true; continue; }
    if (c === ' ') { if (has || cur) out.push(cur); cur = ''; has = false; continue; }
    cur += c;
  }
  if (has || cur) out.push(cur);
  let a = out;
  while (a.length && /^[A-Za-z_]\w*=/.test(a[0] ?? '')) a = a.slice(1);
  const cut = a.indexOf('|');
  return cut >= 0 ? a.slice(0, cut) : a;
}
const run = (cmd: string) => worst(readDataCommand(argvOf(cmd), cmd));
const effects = (cmd: string) => readDataCommand(argvOf(cmd), cmd) ?? [];

describe('ORM and migration tools: wiping subcommands stop', () => {
  const STOP = [
    'npx prisma migrate reset --force',
    'npx prisma migrate reset --force --skip-seed',
    'prisma migrate reset',
    'pnpm exec prisma migrate reset -f',
    'pnpm prisma migrate reset',
    'yarn prisma migrate reset --force',
    'bunx prisma migrate reset',
    'npx prisma db push --force-reset --accept-data-loss',
    'npx prisma db push --force-reset',
    'npx prisma db push --accept-data-loss',
    'npx prisma db execute --file scripts/reset.sql --schema prisma/schema.prisma',
    'NODE_ENV=production npx prisma migrate reset --force',
    'DATABASE_URL=$PROD_DATABASE_URL npx prisma migrate reset --force',
    'dotenv -e .env.production -- npx prisma migrate reset --force',
    'npx drizzle-kit drop',
    'npx drizzle-kit push --force',
    'npx knex migrate:rollback --all',
    'npx knex migrate:rollback --all --env production',
    'npx sequelize-cli db:drop',
    'npx sequelize-cli db:migrate:undo:all',
    'npx sequelize db:drop --env production',
    'npx typeorm schema:drop -d src/data-source.ts',
    'npx typeorm-ts-node-commonjs schema:drop -d src/data-source.ts',
    'npx typeorm query "DROP TABLE users"',
    'npx mikro-orm schema:fresh --run',
    'rails db:drop',
    'rails db:drop DISABLE_DATABASE_ENVIRONMENT_CHECK=1',
    'bin/rails db:reset',
    'bundle exec rake db:reset',
    'bundle exec rails db:schema:load',
    'rake db:drop db:create db:migrate',
    'rails db:migrate:reset',
    'rails db:seed:replant',
    'rails db:purge',
    'rails db:migrate VERSION=0',
    'RAILS_ENV=production bundle exec rake db:drop',
    'rails db:drop -e production',
    'rails runner "User.delete_all"',
    'python manage.py flush --noinput',
    'python3 manage.py flush',
    './manage.py reset_db --noinput',
    'python manage.py migrate zero',
    'python manage.py migrate users zero',
    'django-admin flush --settings=config.settings.production',
    'poetry run python manage.py flush --no-input',
    'uv run python manage.py flush',
    'python manage.py sqlflush | python manage.py dbshell',
    'python manage.py shell -c "User.objects.all().delete()"',
    'alembic downgrade base',
    'poetry run alembic downgrade base',
    'python -m alembic -c alembic.ini downgrade base',
    'flyway clean',
    'flyway -url=jdbc:postgresql://db.example.com/app -cleanDisabled=false clean',
    'flyway clean migrate',
    'liquibase dropAll',
    'liquibase drop-all --url=jdbc:postgresql://db.example.com/app',
    'liquibase --changelog-file=db.xml dropAll',
    'dbmate drop',
    'dbmate --url $DATABASE_URL drop',
    'goose reset',
    'goose postgres "$DATABASE_URL" reset',
    'goose -dir migrations postgres "host=db.example.com dbname=app" down-to 0',
    'atlas schema clean -u $DATABASE_URL --auto-approve',
    'atlas schema clean --url "postgres://u:p@db.example.com/app"',
    'php artisan migrate:fresh --force',
    'php artisan migrate:fresh --seed',
    'php artisan migrate:reset',
    'php artisan migrate:refresh',
    'php artisan db:wipe --force',
    'php bin/console doctrine:database:drop --force',
    'php bin/console doctrine:schema:drop --force --full-database',
    'dotnet ef database drop --force',
    'dotnet ef database update 0',
    'mix ecto.reset',
    'mix ecto.drop',
    'railway run npx prisma migrate reset --force',
  ];
  it.each(STOP)('stops: %s', (cmd) => {
    expect(run(cmd)).toBe('stop');
  });
});

describe('ORM and migration tools: safe twins pass', () => {
  const NONE = [
    'npx prisma generate',
    'npx prisma migrate dev --name add_user_index',
    'npx prisma migrate status',
    'npx prisma db push',
    'npx prisma db pull',
    'npx prisma db seed',
    'npx prisma studio',
    'npx prisma format',
    'npx prisma --version',
    'npx prisma db execute --file migrations/001_add_index.sql',
    'NODE_ENV=test npx prisma migrate reset --force',
    'DATABASE_URL=postgres://postgres@localhost:5432/app_test npx prisma migrate reset --force',
    'DATABASE_URL="postgresql://localhost/myapp_test" npx prisma db push --force-reset',
    'dotenv -e .env.test -- npx prisma migrate reset --force',
    'cross-env NODE_ENV=test prisma migrate reset --force',
    'npx drizzle-kit generate',
    'npx drizzle-kit migrate',
    'npx drizzle-kit studio',
    'npx drizzle-kit check',
    'npx knex migrate:latest',
    'npx knex migrate:make add_users',
    'npx knex migrate:status',
    'npx knex seed:run',
    'npx knex migrate:rollback --all --env test',
    'npx sequelize-cli db:migrate',
    'npx sequelize-cli db:create',
    'npx sequelize-cli migration:generate --name add-users',
    'NODE_ENV=test npx sequelize-cli db:drop',
    'npx typeorm migration:run -d src/data-source.ts',
    'npx typeorm migration:generate src/migrations/AddUsers -d src/data-source.ts',
    'npx typeorm query "SELECT 1"',
    'rails db:migrate',
    'rails db:create',
    'rails db:seed',
    'rails db:prepare',
    'rails db:setup',
    'rails db:migrate:status',
    'rails db:test:prepare',
    'bin/rails server',
    'rails console',
    'rails test',
    'rails generate migration AddPlanToUsers plan:string',
    'rails destroy model Widget',
    'rails routes',
    'rails assets:clean',
    'rails tmp:clear',
    'rails log:clear',
    'rake assets:clobber',
    'rake clean',
    'rake spec',
    'bundle exec rake assets:precompile',
    'RAILS_ENV=test rails db:drop',
    'RAILS_ENV=test bundle exec rake db:reset',
    'rails db:drop RAILS_ENV=test',
    'rails db:schema:load -e test',
    'rails runner "puts User.count"',
    'rails runner "User.where(spam: true).delete_all"',
    'python manage.py runserver',
    'python manage.py makemigrations',
    'python manage.py migrate',
    'python manage.py migrate --fake-initial',
    'python manage.py showmigrations',
    'python manage.py test',
    'python manage.py collectstatic --noinput --clear',
    'python manage.py clearsessions',
    'python manage.py createsuperuser',
    'python manage.py loaddata fixtures.json',
    'python manage.py sqlflush',
    'python manage.py shell -c "print(User.objects.count())"',
    'python manage.py flush --settings=config.settings.test',
    'DJANGO_SETTINGS_MODULE=config.settings.test python manage.py flush --noinput',
    'alembic upgrade head',
    'alembic revision --autogenerate -m "add users"',
    'alembic current',
    'alembic history',
    'alembic downgrade base --sql',
    'flyway migrate',
    'flyway info',
    'flyway validate',
    'liquibase update',
    'liquibase status',
    'liquibase clearCheckSums',
    'liquibase rollbackSQL v1',
    'dbmate up',
    'dbmate new add_users',
    'dbmate status',
    'goose up',
    'goose status',
    'goose -dir migrations create add_users sql',
    'goose sqlite3 /tmp/test.db reset',
    'atlas migrate apply --url $DATABASE_URL',
    'atlas schema inspect -u $DATABASE_URL',
    'atlas migrate lint',
    'php artisan migrate',
    'php artisan migrate --force',
    'php artisan migrate:status',
    'php artisan db:seed',
    'php artisan cache:clear',
    'php artisan serve',
    'php artisan migrate:fresh --env=testing',
    'php bin/console doctrine:migrations:migrate',
    'php bin/console cache:clear',
    'dotnet ef migrations add AddUsers',
    'dotnet ef database update',
    'mix ecto.migrate',
    'mix ecto.create',
    'MIX_ENV=test mix ecto.reset',
  ];
  it.each(NONE)('passes: %s', (cmd) => {
    expect(run(cmd)).toBe('none');
  });
});

describe('ORM and migration tools: gray', () => {
  const GRAY = [
    'npx prisma migrate deploy',
    'npx drizzle-kit push',
    'npx knex migrate:rollback',
    'npx knex migrate:down',
    'npx sequelize-cli db:migrate:undo',
    'npx typeorm migration:revert -d src/data-source.ts',
    'npx typeorm schema:sync',
    'rails db:rollback',
    'rails db:rollback STEP=3',
    'rails db:migrate:redo',
    'alembic downgrade -1',
    'alembic downgrade ae1027a6acf',
    'flyway undo',
    'liquibase rollbackCount 1',
    'liquibase rollback-count --count=1',
    'dbmate rollback',
    'goose down',
    'atlas migrate down',
    'atlas schema apply -u $DATABASE_URL --to file://schema.hcl --auto-approve',
    'php artisan migrate:rollback',
    'mix ecto.rollback',
    'NODE_ENV=development npx prisma migrate reset --force',
    'RAILS_ENV=development rails db:reset',
    'DATABASE_URL=postgres://postgres@localhost:5432/app_dev npx prisma migrate reset',
  ];
  it.each(GRAY)('gray: %s', (cmd) => {
    expect(run(cmd)).toBe('gray');
  });
});

describe('ORM and migration tools: unknown subcommands', () => {
  it('a plainly destructive verb stops, not sure', () => {
    for (const cmd of ['npx prisma db wipe', 'npx knex db:purge', 'dbmate nuke', 'rake db:wipe_everything', 'rake data:reset', 'python manage.py reset_schema', 'php artisan db:truncate', 'npx sequelize-cli db:truncate:all']) {
      const e = effects(cmd);
      expect(worst(e), cmd).toBe('stop');
      expect(e[0]?.sure, cmd).toBe(false);
    }
  });
  it('anything else is harmless, not sure', () => {
    for (const cmd of ['npx prisma frobnicate', 'npx knex something', 'dbmate whatever', 'rake my:task', 'python manage.py send_digest', 'php artisan app:sync']) {
      const e = effects(cmd);
      expect(worst(e), cmd).toBe('none');
      expect(e[0]?.sure, cmd).toBe(false);
    }
  });
  it('reports rule, env and tool', () => {
    expect(effects('npx prisma migrate reset --force')[0]).toMatchObject({ kind: 'db_destroy', harm: 'stop', rule: 'orm.prisma.migrate.reset', env: 'unknown', tool: 'prisma', sure: true });
    expect(effects('RAILS_ENV=test rails db:drop')[0]).toMatchObject({ kind: 'db_destroy', harm: 'none', env: 'throwaway', tool: 'rails' });
    expect(effects('RAILS_ENV=production rails db:drop')[0]).toMatchObject({ harm: 'stop', env: 'production' });
  });
  it('direct lookup by tool name works without the runner', () => {
    expect(worst(dataReaders.prisma?.(['prisma', 'migrate', 'reset'], '') ?? null)).toBe('stop');
    expect(worst(dataReaders['manage.py']?.(['manage.py', 'flush'], '') ?? null)).toBe('stop');
    expect(worst(dataReaders.rake?.(['rake', 'db:reset'], '') ?? null)).toBe('stop');
    expect(worst(dataReaders.rails?.(['rails', 'db:reset', 'RAILS_ENV=test'], '') ?? null)).toBe('none');
  });
});
