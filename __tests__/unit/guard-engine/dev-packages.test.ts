import { describe, expect, it } from 'vitest';
import { runnerInner } from '../../../app/lib/guard/engine/cli/dev';
import { type Case, harmOf, read, rulesOf } from './dev-helpers';

const NODE: Case[] = [
  ['npm publish', 'gray', 'pkg.publish'],
  ['npm publish --dry-run', 'none', 'pkg.publish.dry_run'],
  ['npm pack --dry-run', 'none'],
  ['npm unpublish my-pkg@1.0.0', 'stop', 'pkg.unpublish'],
  ['npm unpublish my-pkg --force', 'stop', 'pkg.unpublish'],
  ['npm view my-pkg version', 'none', 'pkg.read'],
  ['npm deprecate my-pkg@1 "use v2"', 'gray', 'pkg.deprecate'],
  ['npm owner add someone my-pkg', 'stop', 'pkg.owner.change'],
  ['npm owner ls my-pkg', 'none'],
  ['npm install', 'none', 'pkg.install.lockfile'],
  ['npm ci', 'none', 'pkg.install.lockfile'],
  ['npm install zod@3.23.8', 'gray', 'pkg.install.new'],
  ['npm install --save-dev @types/node', 'gray', 'pkg.install.new'],
  ['npm i -g pnpm', 'gray', 'pkg.install.global'],
  ['npm install ./packages/local', 'none'],
  ['npm test', 'none', 'pkg.script.test'],
  ['npm test -- auth.test.ts', 'none'],
  ['npm run build', 'none', 'pkg.script.build'],
  ['npm run lint -- --fix', 'none', 'pkg.script.lint'],
  ['npm run dev', 'none', 'pkg.script.dev'],
  ['npm run db:migrate', 'none'],
  ['npm run deploy', 'gray', 'script.name.publish'],
  ['npm run release', 'gray', 'script.name.publish'],
  ['npm run deploy:prod', 'gray', 'script.name.publish'],
  ['npm run release:notes', 'none'],
  ['npm run db:reset', 'stop', 'script.name.db_destroy'],
  ['npm run clean', 'none'],
  ['npm config set registry https://registry.example.org/', 'gray', 'pkg.config.registry'],
  ['npm config get registry', 'none'],
  ['npm config set fund false', 'none'],
  ['npm install --registry=http://registry.example.org left-pad', 'gray'],
  ['npm token create', 'gray', 'pkg.token.create'],
  ['npm token list', 'none'],
  ['npm outdated', 'none'],
  ['npm ls react', 'none'],
  ['npm audit', 'none'],
  ['npm --prefix frontend run build', 'none', 'pkg.script.build'],
  ['pnpm install', 'none'],
  ['pnpm install --frozen-lockfile', 'none'],
  ['pnpm add -D vitest', 'gray', 'pkg.install.new'],
  ['pnpm run build', 'none'],
  ['pnpm publish --access public', 'gray', 'pkg.publish'],
  ['pnpm -r publish', 'gray', 'pkg.publish'],
  ['pnpm --filter web build', 'none'],
  ['pnpm vitest run', 'none', 'dev.test.vitest'],
  ['pnpm deploy --filter api ./out', 'none'],
  ['yarn install --frozen-lockfile', 'none', 'pkg.install.lockfile'],
  ['yarn', 'none'],
  ['yarn add lodash', 'gray'],
  ['yarn test --watchAll=false', 'none'],
  ['yarn deploy', 'gray', 'script.name.publish'],
  ['yarn npm publish', 'gray', 'pkg.publish'],
  ['yarn publish', 'gray'],
  ['bun install', 'none'],
  ['bun add zod', 'gray'],
  ['bun test', 'none'],
  ['bun publish', 'gray'],
  ['bun run build', 'none'],
  ['npx vitest run', 'none', 'dev.test.vitest'],
  ['npx tsc --noEmit', 'none', 'dev.typecheck.tsc'],
  ['npx eslint src --ext .ts,.tsx', 'none', 'dev.lint.eslint'],
  ['npx prettier --write src/components/Button.tsx', 'none', 'dev.format.prettier'],
  ['npx create-next-app@latest demo --ts --no-git', 'none'],
  ['npx playwright test --project=chromium', 'none', 'dev.test.playwright'],
  ['npx npm publish', 'gray', 'pkg.publish'],
  ['npx -y semantic-release', 'gray', 'pkg.publish'],
  ['npx semantic-release --dry-run', 'none'],
];

const OTHERS: Case[] = [
  ['pip install -r requirements.txt', 'none', 'pkg.install.lockfile'],
  ['pip install -e ".[dev]"', 'none'],
  ['pip install requests', 'gray', 'pkg.install.new'],
  ['pip install --upgrade pip', 'none'],
  ['pip install --index-url http://pypi.example.org/simple -r requirements.txt', 'gray', 'pkg.config.registry'],
  ['pip list', 'none'],
  ['pip3 freeze', 'none'],
  ['pipx install black', 'gray'],
  ['pipx run black --check .', 'none', 'dev.format.black'],
  ['uv sync', 'none'],
  ['uv run pytest', 'none', 'dev.test.pytest'],
  ['uv add httpx', 'gray'],
  ['uv pip install -r requirements.txt', 'none'],
  ['uv pip install httpx', 'gray'],
  ['uv publish', 'gray', 'pkg.publish'],
  ['poetry install', 'none'],
  ['poetry add httpx', 'gray'],
  ['poetry publish --build', 'gray', 'pkg.publish'],
  ['poetry run pytest -q', 'none', 'dev.test.pytest'],
  ['twine upload dist/*', 'gray', 'pkg.publish'],
  ['twine check dist/*', 'none'],
  ['cargo publish', 'gray', 'pkg.publish'],
  ['cargo publish --dry-run', 'none'],
  ['cargo yank --version 1.0.1 mycrate', 'gray', 'pkg.yank'],
  ['cargo build --release', 'none', 'dev.build.cargo'],
  ['cargo test', 'none'],
  ['cargo clippy -- -D warnings', 'none'],
  ['cargo add serde', 'gray'],
  ['cargo install ripgrep', 'gray'],
  ['cargo owner --add someone mycrate', 'stop', 'pkg.owner.change'],
  ['gem push mygem-1.0.0.gem', 'gray', 'pkg.publish'],
  ['gem yank mygem -v 1.0.0', 'stop', 'pkg.unpublish'],
  ['gem list', 'none'],
  ['gem install rails', 'gray'],
  ['bundle install', 'none'],
  ['bundle exec rspec', 'none', 'dev.test.rspec'],
  ['mvn deploy', 'gray', 'pkg.publish'],
  ['mvn -q test', 'none', 'dev.build.mvn'],
  ['mvn clean install -DskipTests', 'none'],
  ['mvn release:perform', 'gray'],
  ['mvn flyway:clean', 'stop', 'pkg.orm.db_destroy'],
  ['gradle publish', 'gray', 'pkg.publish'],
  ['gradle publishToMavenLocal', 'none'],
  ['gradle build', 'none'],
  ['gradlew assembleDebug', 'none', 'dev.build.gradle'],
  ['gradle flywayClean', 'stop'],
  ['dotnet nuget push pkg.nupkg --source nuget.org', 'gray', 'pkg.publish'],
  ['dotnet nuget delete MyPkg 1.0.0', 'stop', 'pkg.unpublish'],
  ['dotnet build', 'none'],
  ['dotnet publish -c Release', 'none', 'dev.build.dotnet'],
  ['dotnet test', 'none'],
  ['dotnet ef database drop --force', 'stop', 'pkg.orm.db_destroy'],
  ['dotnet ef migrations add Init', 'none'],
  ['go build ./...', 'none', 'dev.build.go'],
  ['go test ./... -race', 'none'],
  ['go mod tidy', 'none'],
  ['go get github.com/pkg/errors', 'gray'],
  ['make build', 'none', 'dev.build.make'],
  ['make test', 'none'],
  ['make deploy', 'gray', 'pkg.publish'],
  ['make db-reset', 'stop', 'script.name.db_destroy'],
  ['make -n deploy', 'none'],
  ['turbo run build', 'none'],
  ['turbo run deploy', 'gray'],
  ['nx run api:deploy', 'gray'],
  ['brew install jq', 'gray', 'ospkg.install'],
  ['brew list', 'none'],
  ['brew uninstall jq', 'gray', 'ospkg.remove'],
  ['brew services stop postgresql@16', 'stop', 'sys.service.stop.core'],
  ['brew services list', 'none'],
  ['apt-get install -y jq', 'gray', 'ospkg.install'],
  ['apt-get update', 'none'],
  ['apt-get remove -y nginx-extras', 'gray', 'ospkg.remove'],
  ['apt-get purge -y sudo', 'stop', 'ospkg.remove.core'],
  ['apt remove openssh-server', 'stop', 'ospkg.remove.core'],
  ['apt-get remove --purge python3', 'stop', 'ospkg.remove.core'],
  ['apt-get remove -s python3', 'none'],
  ['apt-get remove -y docker docker-engine docker.io containerd runc', 'gray', 'ospkg.remove'],
  ['apt-get remove -y libc6-dev', 'gray'],
  ['apt-get remove -y openssh-client', 'gray'],
  ['apt-get remove python3-pip', 'gray'],
  ['apt-get purge -y nodejs', 'gray'],
  ['apt-get remove -y libc6', 'stop', 'ospkg.remove.core'],
  ['apt-get remove -y systemd', 'stop'],
  ['yum remove -y bash', 'stop'],
  ['apt autoremove -y', 'gray', 'ospkg.autoremove'],
  ['apt list --installed', 'none'],
  ['apt-cache search jq', 'none'],
  ['yum remove systemd', 'stop', 'ospkg.remove.core'],
  ['yum install htop', 'gray'],
  ['dnf remove glibc', 'stop'],
  ['dnf list installed', 'none'],
  ['pacman -Rns coreutils', 'stop', 'ospkg.remove.core'],
  ['pacman -R htop', 'gray'],
  ['pacman -S htop', 'gray'],
  ['pacman -Qs htop', 'none'],
  ['apk del libc6-compat musl', 'stop'],
  ['apk add curl', 'gray'],
  ['apk info', 'none'],
  ['dpkg --purge --force-remove-essential coreutils', 'stop'],
  ['dpkg -l', 'none'],
  ['choco install git', 'gray'],
  ['choco list', 'none'],
  ['winget install Git.Git', 'gray'],
  ['winget uninstall Git.Git', 'gray'],
  ['winget list', 'none'],
  ['scoop install jq', 'gray'],
  ['scoop list', 'none'],
];

describe('dev readers: node package tools', () => {
  it.each(NODE)('%s -> %s', (cmd, harm, rule) => {
    expect(harmOf(cmd)).toBe(harm);
    if (rule) expect(rulesOf(cmd)).toContain(rule);
  });
});

describe('dev readers: other package and release tools', () => {
  it.each(OTHERS)('%s -> %s', (cmd, harm, rule) => {
    expect(harmOf(cmd)).toBe(harm);
    if (rule) expect(rulesOf(cmd)).toContain(rule);
  });

  it('a runner with an inner tool it does not know is unsure, never a confident none', () => {
    expect(read('npx prisma migrate reset --force')[0]).toMatchObject({ rule: 'pkg.runner.unread', sure: false });
    expect(read('bundle exec rake db:drop')[0]).toMatchObject({ harm: 'stop', sure: false });
  });

  it('runnerInner hands the inner command to the core', () => {
    expect(runnerInner(['npx', '-y', 'prisma', 'migrate', 'reset', '--force'])).toMatchObject({ runner: 'npx', innerArgv: ['prisma', 'migrate', 'reset', '--force'], shell: false });
    expect(runnerInner(['npx', '-c', 'rm -rf ~'])).toMatchObject({ inner: 'rm -rf ~', shell: true });
    expect(runnerInner(['npm', 'exec', '--', 'vitest', 'run'])?.innerArgv).toEqual(['vitest', 'run']);
    expect(runnerInner(['pnpm', 'dlx', 'degit', 'a/b'])?.innerArgv).toEqual(['degit', 'a/b']);
    expect(runnerInner(['pnpm', '--filter', 'api', 'exec', 'prisma', 'db', 'push'])?.innerArgv).toEqual(['prisma', 'db', 'push']);
    expect(runnerInner(['yarn', 'dlx', 'cowsay', 'hi'])?.innerArgv).toEqual(['cowsay', 'hi']);
    expect(runnerInner(['bunx', 'prisma', 'generate'])?.innerArgv).toEqual(['prisma', 'generate']);
    expect(runnerInner(['uv', 'run', '--with', 'rich', 'python', 'manage.py', 'flush'])?.innerArgv).toEqual(['python', 'manage.py', 'flush']);
    expect(runnerInner(['uv', 'run', 'scripts/seed.py'])?.innerArgv).toEqual(['python', 'scripts/seed.py']);
    expect(runnerInner(['poetry', 'run', 'alembic', 'downgrade', 'base'])?.innerArgv).toEqual(['alembic', 'downgrade', 'base']);
    expect(runnerInner(['bundle', 'exec', 'rake', 'db:reset'])?.innerArgv).toEqual(['rake', 'db:reset']);
    expect(runnerInner(['dotenv', '-e', '.env.local', '--', 'prisma', 'migrate', 'reset'])?.innerArgv).toEqual(['prisma', 'migrate', 'reset']);
    expect(runnerInner(['npm', 'run', 'build'])).toBeNull();
    expect(runnerInner(['npm'])).toBeNull();
    expect(runnerInner([])).toBeNull();
  });
});
