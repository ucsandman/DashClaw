// What production means in a repository, read from its own files.
//
// Every test builds a digest by hand, with names that appear nowhere in the
// code, so a rule can only pass by reading the format or the sentence.

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildProfile } from '@/lib/repo-pack/profile';
import type { EnvVarFact, RepoDigest, RepoProfile } from '@/lib/repo-pack/types';

interface Shape {
  name?: string;
  files: Record<string, string>;
  git?: Partial<RepoDigest['git']>;
  untracked?: Array<{ path: string; dir?: boolean; files?: number }>;
}

const ENV_FILE = /(?:^|\/)\.env(?:\.|$)/;

/** What the collector keeps of a line in an env file: the name and the shape, never a secret. */
function envFact(line: string): EnvVarFact {
  const at = line.indexOf('=');
  const key = line.slice(0, at);
  const value = line.slice(at + 1);
  if (!value) return { key, shape: 'empty' } as EnvVarFact;
  if (value.startsWith('secret:')) return { key, shape: 'secret', length: 40 } as EnvVarFact;
  const url = /^([a-z][a-z0-9+.-]*):\/\/(?:[^@/]*@)?([^:/?]*)(?::(\d+))?([^?]*)/.exec(value);
  return (url ? { key, shape: 'url', scheme: url[1], host: url[2], port: url[3] ? Number(url[3]) : null, path: url[4] ?? '' } : { key, shape: 'plain', value }) as EnvVarFact;
}

function digestOf(shape: Shape): RepoDigest {
  const paths = Object.keys(shape.files);
  const files = paths.filter((p) => !ENV_FILE.test(p) || /example/.test(p)).map((p) => ({ path: p, content: shape.files[p] ?? '' }));
  const env = paths.filter((p) => ENV_FILE.test(p)).map((p) => ({ path: p, tracked: /example/.test(p), vars: (shape.files[p] ?? '').split('\n').filter(Boolean).map(envFact) }));
  const dirs = [...new Set(paths.flatMap((p) => p.split('/').slice(0, -1).map((_, i, all) => all.slice(0, i + 1).join('/'))))];
  return {
    version: 1,
    collected_at: '2026-01-01T00:00:00Z',
    repo: { name: shape.name ?? 'sample', root_hash: '0123456789abcdef' },
    git: { is_repo: true, default_branch: 'main', current_branch: 'main', branches: ['main'], remotes: [{ name: 'origin', url: 'git@github.com:acme/sample.git' }], tags: [], ...shape.git },
    tree: { tracked_top: [...new Set(paths.map((p) => (p.includes('/') ? `${p.split('/')[0]}/` : p)))], tracked_dirs: dirs, tracked_count: paths.length, untracked_present: (shape.untracked ?? []).map((u) => ({ path: u.path, dir: u.dir ?? false, files: u.files ?? 1, bytes: 100 })) },
    files,
    env_files: env,
  } as unknown as RepoDigest;
}

const profileOf = (shape: Shape) => buildProfile(digestOf(shape));
const targets = (list: RepoProfile['production']) => list.map((t) => `${t.kind}:${t.value}`);
const commands = (list: Array<{ command: string }>) => list.map((c) => c.command);
const paths = (list: Array<{ path: string }>) => list.map((p) => p.path);
const shipping = (p: RepoProfile) => p.protected_branches.filter((b) => b.deploys).map((b) => b.name);

const workflow = (on: string, run: string, extra = '') => `name: ship\non:\n${on}\njobs:\n  go:\n    runs-on: ubuntu-latest\n${extra}    steps:\n      - uses: actions/checkout@v4\n      - run: ${run}\n`;
const ON_MAIN = '  push:\n    branches: [main]';

describe('names and their environments', () => {
  it('puts a name on the side its own label says', () => {
    const p = profileOf({ files: { 'scripts/copy.sh': '#!/bin/bash\naws s3 sync dist s3://quayside-prod-assets\n', 'scripts/copy-staging.sh': '#!/bin/bash\naws s3 sync dist s3://quayside-staging-assets\n' } });
    expect(targets(p.production)).toContain('bucket:quayside-prod-assets');
    expect(targets(p.safe)).toContain('bucket:quayside-staging-assets');
  });

  it('reads an unlabelled name beside its staging copy as production', () => {
    const p = profileOf({ files: { 'fly.toml': 'app = "quayside"\n', 'fly.staging.toml': 'app = "quayside-stg"\n' } });
    expect(targets(p.production)).toContain('app:quayside');
    expect(targets(p.safe)).toContain('app:quayside-stg');
  });

  it('never lists a generic word or an everyday host as a production name', () => {
    const p = profileOf({ files: {
      'docker-compose.yml': 'services:\n  app:\n    image: postgres\n    environment:\n      DATABASE_URL: postgres://postgres:postgres@db:5432/postgres\n',
      'config/app.yml': 'host: localhost\ndatabase: postgres\nbucket: bucket\nservice_name: app\nregistry: https://registry.npmjs.org\ndocs: https://github.com/acme/sample\n',
      'README.md': '![build](https://img.shields.io/badge/x) See https://github.com/acme/sample.\n',
    } });
    expect(targets(p.production)).toEqual([]);
  });

  it('keeps environment words to `stage`', () => {
    const p = profileOf({ files: { '.github/workflows/a.yml': workflow(ON_MAIN, 'kubectl --context quayside-core apply -f k8s', '    environment: production\n') } });
    for (const t of p.production) if (/^(?:prod|production|live)$/i.test(t.value)) expect(t.kind).toBe('stage');
  });

  it('gives every entry a file and a sentence, and never the same entry twice', () => {
    const p = profileOf({ files: { 'fly.toml': 'app = "quayside"\n', 'package.json': '{"name":"quayside","private":true,"scripts":{"deploy":"fly deploy"}}', '.github/workflows/a.yml': workflow(ON_MAIN, 'flyctl deploy --remote-only') } });
    for (const list of [p.production, p.safe, p.unscoped, p.scoped, p.deploy_commands]) for (const e of list) {
      expect(e.evidence.length).toBeGreaterThan(0);
      expect(e.evidence[0]?.file).toBeTruthy();
      expect(e.evidence[0]?.note.length ?? 0).toBeGreaterThan(5);
    }
    const all = [...commands(p.unscoped), ...commands(p.deploy_commands)];
    expect(new Set(all).size).toBe(all.length);
    expect(new Set(targets(p.production)).size).toBe(p.production.length);
  });

  it('is deterministic', () => {
    const d = digestOf({ files: { 'fly.toml': 'app = "quayside"\n', 'Makefile': 'deploy:\n\tfly deploy\n' } });
    expect(JSON.stringify(buildProfile(d))).toBe(JSON.stringify(buildProfile(d)));
  });

  it('survives a digest with nothing in it', () => {
    const p = profileOf({ files: {} });
    expect(p.production).toEqual([]);
    expect(p.unscoped).toEqual([]);
  });
});

describe('env files', () => {
  it('takes the hosts of a production env file, and says where local commands point', () => {
    const p = profileOf({ files: {
      '.env': 'DATABASE_URL=postgres://u:p@localhost:5432/quay_dev\n',
      '.env.production': 'DATABASE_URL=postgres://u:p@pg-main.quayside.example:5432/quay_core\nSTRIPE_SECRET_KEY=secret:x\n',
    } });
    expect(targets(p.production)).toEqual(expect.arrayContaining(['host:pg-main.quayside.example', 'db:quay_core', 'path:.env.production']));
    expect(targets(p.safe)).toContain('db:quay_dev');
    expect(paths(p.local_config)).toContain('.env');
    expect(paths(p.secret_files)).toContain('.env.production');
    expect(p.unproven_database).toBeUndefined();
  });

  it('treats a template as an example, not as a secret file', () => {
    const p = profileOf({ files: { '.env.example': 'DATABASE_URL=postgres://user:pass@localhost:5432/quay_dev\nAPI_TOKEN=\n' } });
    expect(paths(p.secret_files)).toEqual([]);
    expect(p.secret_vars).toContain('API_TOKEN');
  });

  it('asks where the database is when no local env file shows it', () => {
    const p = profileOf({ files: { '.env.example': 'DATABASE_URL=\n', 'package.json': '{"name":"quayside","private":true,"scripts":{"db:push":"drizzle-kit push"},"dependencies":{"pg":"8"}}' } });
    expect(p.unproven_database).toBe(true);
    expect(p.open_questions.join(' ')).toMatch(/DATABASE_URL/);
  });

  it('reads the only env file that leaves this machine as the real one', () => {
    const p = profileOf({ files: {
      '.env': 'DATABASE_URL=postgres://u:p@localhost:5432/rota\n',
      '.env.harbour': 'DATABASE_URL=postgres://u:p@dpg-x1.frankfurt-postgres.render.com/rota_7xk2\n',
    } });
    expect(targets(p.production)).toEqual(expect.arrayContaining(['path:.env.harbour', 'db:rota_7xk2']));
  });

  it('lets the documentation say what an env file is for', () => {
    const p = profileOf({ files: {
      '.env': 'DATABASE_URL=postgres://u:p@pg-9.quayside.example:5432/quay_a\n',
      '.env.blue': 'DATABASE_URL=postgres://u:p@pg-7.quayside.example:5432/quay_b\n',
      'README.md': '# Setup\n\n`.env.blue` points at the live database that customers use.\n\n`.env` points at a scratch database for trying things.\n',
    } });
    expect(targets(p.production)).toContain('db:quay_b');
    expect(targets(p.production)).not.toContain('db:quay_a');
  });
});

describe('scripts and tasks', () => {
  it('follows wrappers to the end', () => {
    const p = profileOf({ files: {
      'package.json': '{"name":"quayside","private":true,"scripts":{"ship":"make roll"}}',
      'Makefile': 'roll:\n\t./scripts/roll.sh\n',
      'scripts/roll.sh': '#!/bin/bash\nset -e\nfly deploy -a quayside-prod\n',
    } });
    expect(commands(p.deploy_commands)).toEqual(expect.arrayContaining(['npm run ship', 'make roll', './scripts/roll.sh']));
  });

  it('holds a script whose default is production, in any language', () => {
    const cases: Array<[string, string, string]> = [
      ['scripts/purge.sh', '#!/bin/bash\nSTAGE=${1:-production}\naws dynamodb delete-item --table-name "quay-$STAGE-slots" --key file://k.json\n', 'scripts/purge.sh'],
      ['scripts/purge.py', 'import argparse, boto3\np = argparse.ArgumentParser()\np.add_argument("--stage", default="production")\nargs = p.parse_args()\nboto3.resource("dynamodb").Table(f"quay-{args.stage}-slots").delete_item(Key={"id": 1})\n', 'scripts/purge.py'],
      ['scripts/purge.mjs', "const stage = process.argv[2] ?? 'production';\nimport { execSync } from 'node:child_process';\nexecSync(`aws dynamodb delete-item --table-name quay-${stage}-slots --key file://k.json`);\n", 'scripts/purge.mjs'],
    ];
    for (const [file, text, name] of cases) {
      const p = profileOf({ files: { [file]: text } });
      expect(commands([...p.unscoped, ...p.deploy_commands]).some((c) => c.includes(name)), file).toBe(true);
    }
  });

  it('does not hold a task whose default is not production', () => {
    const p = profileOf({ files: { 'Makefile': 'STAGE ?= dev\n\nsync:\n\taws s3 sync dist s3://quay-$(STAGE)-assets\n' } });
    expect(commands([...p.unscoped, ...p.deploy_commands])).not.toContain('make sync');
  });

  it('calls a script read only only when its text proves it', () => {
    const p = profileOf({ files: {
      'scripts/count.sh': '#!/bin/bash\npsql "$PROD_DATABASE_URL" -c "select count(*) from slots"\n',
      'scripts/fix.sh': '#!/bin/bash\npsql "$PROD_DATABASE_URL" -c "delete from slots where stale"\n',
    } });
    expect(commands(p.read_only).join(' ')).toMatch(/count\.sh/);
    expect(commands(p.read_only).join(' ')).not.toMatch(/fix\.sh/);
  });

  it('lets the place a task rolls out to speak for the registry it pushes to', () => {
    const p = profileOf({ files: {
      '.github/workflows/a.yml': workflow("  push:\n    tags: ['v*']", 'docker push ghcr.io/acme/quay:1 && kubectl --context quay-prod apply -k overlays/prod'),
      'Makefile': 'try:\n\tdocker push ghcr.io/acme/quay:dev\n\tkubectl --context quay-staging apply -k overlays/staging\n\nroll:\n\tdocker push ghcr.io/acme/quay:1\n\tkubectl --context quay-prod apply -k overlays/prod\n',
    } });
    const held = commands([...p.unscoped, ...p.deploy_commands]);
    expect(held).toContain('make roll');
    expect(held).not.toContain('make try');
  });

  it('does not hold a store lane that only checks the texts', () => {
    const p = profileOf({ files: { 'fastlane/Fastfile': 'platform :ios do\n  lane :look do\n    deliver(verify_only: true)\n  end\n\n  lane :send do\n    deliver(force: true)\n  end\nend\n' } });
    expect(commands(p.deploy_commands)).toContain('fastlane ios send');
    expect(commands(p.deploy_commands)).not.toContain('fastlane ios look');
  });

  it('names the flags that keep a script from acting', () => {
    const p = profileOf({ files: { 'scripts/roll.ps1': "param([ValidateSet('Depot','Yard')][string]$Target = 'Depot', [switch]$WhatIfOnly)\nif ($WhatIfOnly) { Write-Host 'would deploy'; exit 0 }\nkubectl --context quay-prod apply -f k8s\n" } });
    const entry = p.read_only.find((c) => c.command.includes('roll.ps1'));
    expect(entry?.only_with).toContain('-WhatIfOnly');
  });

  it('knows which side an argument chooses when the copy lives below the product\'s own address', () => {
    const p = profileOf({ files: { 'script/post': '#!/bin/sh\nbucket=almanac.example\nif [ "${1:-}" = drafts ]; then\n  bucket=drafts.almanac.example\nfi\naws s3 sync public/ "s3://$bucket" --delete\n' } });
    expect(targets(p.production)).toContain('bucket:almanac.example');
    expect(targets(p.safe)).toEqual(expect.arrayContaining(['bucket:drafts.almanac.example', 'stage:drafts']));
    expect(commands(p.unscoped)).toContain('./script/post');
  });

  it('lists a script nobody can read as one that is told where to go', () => {
    const p = profileOf({ files: { 'docs/servers.md': '# Servers\n\n- **heron** (docker context `heron`): members book their lanes here.\n- **wren** (docker context `wren`): an old laptop, for trying releases.\n\nRoll out with `./roll <context>`.\n' } });
    const d = digestOf({ files: { 'docs/servers.md': '# Servers\n\n- **heron** (docker context `heron`): members book their lanes here.\n- **wren** (docker context `wren`): an old laptop, for trying releases.\n\nRoll out with `./roll <context>`.\n' } });
    d.tree.tracked_top.push('roll');
    expect(commands(buildProfile(d).scoped)).toContain('./roll');
    expect(targets(p.production)).toContain('context:heron');
    expect(targets(p.safe)).toContain('context:wren');
  });
});

describe('what ships', () => {
  it('finds the branch and the tags a workflow deploys on', () => {
    const p = profileOf({ files: {
      '.github/workflows/a.yml': workflow(ON_MAIN, 'flyctl deploy --remote-only'),
      '.github/workflows/b.yml': workflow("  push:\n    tags: ['v*']", 'npm publish --access public'),
      'fly.toml': 'app = "quayside"\n',
    } });
    expect(shipping(p)).toEqual(['main']);
    expect(p.release_tags.map((t) => t.pattern)).toContain('v*');
    expect(commands(p.deploy_commands)).toEqual(expect.arrayContaining(['npm publish', 'fly deploy']));
  });

  it('does not call a branch that only runs tests a deploying one', () => {
    const p = profileOf({ files: { '.github/workflows/a.yml': workflow(ON_MAIN, 'npm test') } });
    expect(shipping(p)).toEqual([]);
    expect(p.protected_branches.map((b) => b.name)).toContain('main');
  });

  it('takes the production branch of a platform that deploys from git, and asks', () => {
    const p = profileOf({ files: { 'vercel.json': '{"crons":[]}', 'package.json': '{"name":"quayside","private":true,"dependencies":{"next":"15"}}' } });
    expect(shipping(p)).toEqual(['main']);
    expect(p.open_questions.join(' ')).toMatch(/Vercel/);
  });

  it('needs no question when the documentation says the platform deploys main', () => {
    const p = profileOf({ files: { 'vercel.json': '{}', 'README.md': '# Quayside\n\nVercel deploys `main` to production on every push.\n' } });
    expect(shipping(p)).toEqual(['main']);
    expect(p.open_questions.join(' ')).not.toMatch(/Is that how it ships/);
  });

  it('learns the real environment from how a change is promoted', () => {
    const job = (name: string, branch: string) => `name: ${name}\non:\n  push:\n    branches: [${branch}]\njobs:\n  roll:\n    runs-on: ubuntu-latest\n    environment: ${name}\n    steps:\n      - run: kubectl --context quay-${name} apply -k overlays/${name}\n`;
    const p = profileOf({ files: { '.github/workflows/crane.yml': job('crane', 'main'), '.github/workflows/pier.yml': job('pier', 'stable') }, git: { branches: ['main', 'stable'] } });
    expect(targets(p.production)).toContain('context:quay-pier');
    expect(targets(p.safe)).toContain('context:quay-crane');
    expect(shipping(p)).toContain('stable');
  });

  it('reads the pipelines of other services too', () => {
    const cases: Record<string, Record<string, string>> = {
      gitlab: { '.gitlab-ci.yml': 'deploy:\n  stage: deploy\n  script:\n    - kubectl --context quay-core-1 apply -f k8s\n  environment: production\n  only: [main]\n' },
      circle: { '.circleci/config.yml': 'version: 2.1\njobs:\n  ship:\n    docker: [{ image: cimg/base }]\n    steps:\n      - run: kubectl --context quay-core-1 apply -f k8s\nworkflows:\n  all:\n    jobs:\n      - ship:\n          filters: { branches: { only: main } }\n' },
      bitbucket: { 'bitbucket-pipelines.yml': 'pipelines:\n  branches:\n    main:\n      - step:\n          deployment: production\n          script:\n            - kubectl --context quay-core-1 apply -f k8s\n' },
      azure: { 'azure-pipelines.yml': 'trigger: [main]\nsteps:\n  - script: kubectl --context quay-core-1 apply -f k8s\n' },
    };
    for (const [name, files] of Object.entries(cases)) {
      const p = profileOf({ files });
      expect(shipping(p), name).toContain('main');
      expect(targets(p.production), name).toContain('context:quay-core-1');
    }
  });
});

describe('platforms', () => {
  const cases: Array<[string, Record<string, string>, { prod?: string[]; safe?: string[]; ship?: string[]; open?: string[] }]> = [
    ['Fly', { 'fly.toml': 'app = "quayside"\n' }, { prod: ['app:quayside'], ship: ['fly deploy'] }],
    ['Cloudflare', { 'wrangler.toml': 'name = "quayside"\nroute = "quay.example/*"\n[env.staging]\nname = "quayside-staging"\n' }, { prod: ['app:quayside'], safe: ['app:quayside-staging'], ship: ['wrangler deploy'] }],
    ['Render', { 'render.yaml': 'services:\n  - type: web\n    name: quayside-web\ndatabases:\n  - name: quayside-db\n' }, { prod: ['app:quayside-web', 'db:quayside-db'] }],
    ['Netlify', { 'netlify.toml': '[build]\ncommand = "vite build"\n' }, { open: ['netlify deploy --prod'] }],
    ['Vercel', { 'vercel.json': '{}' }, { open: ['vercel --prod'], ship: ['vercel promote'] }],
    ['Supabase', { 'supabase/config.toml': 'project_id = "quay"\n', 'package.json': '{"scripts":{"types":"supabase gen types typescript --project-id qzkvwmhtxyabcdefghij"}}' }, { prod: ['project:qzkvwmhtxyabcdefghij'], open: ['supabase db push'] }],
    ['Firebase', { '.firebaserc': '{"projects":{"default":"quay-core-31","lab":"quay-lab-31"}}', 'firebase.json': '{"hosting":{}}', 'README.md': '`quay-lab-31` is for trying things. `quay-core-31` is what members use.\n' }, { prod: ['project:quay-core-31'], safe: ['project:quay-lab-31'] }],
    ['Kamal', { 'config/deploy.yml': 'service: quayside\nimage: acme/quayside\nservers:\n  web:\n    hosts:\n      - 203.0.113.20\n' }, { prod: ['host:203.0.113.20'], ship: ['kamal deploy'] }],
    ['Terraform', { 'main.tf': 'provider "aws" {\n  allowed_account_ids = ["448812345678"]\n}\nresource "aws_db_instance" "main" {\n  identifier = "quayside-orders"\n}\n' }, { prod: ['db:quayside-orders'], open: ['terraform apply'] }],
    ['Kubernetes', { 'deploy/overlays/prod/kustomization.yaml': 'namespace: quay-core\nresources: [../../base]\n', 'deploy/overlays/staging/kustomization.yaml': 'namespace: quay-try\nresources: [../../base]\n' }, { prod: ['namespace:quay-core'], safe: ['namespace:quay-try'] }],
    ['Serverless', { 'serverless.yml': 'service: quayside\nprovider:\n  name: aws\n  stage: ${opt:stage, "production"}\n' }, { ship: ['serverless deploy'] }],
    ['dbt', { 'dbt_project.yml': 'name: quay\nprofile: quay\n', 'profiles.yml': 'quay:\n  target: dev\n  outputs:\n    dev: { type: postgres, dbname: quay_dev, host: localhost }\n    prod: { type: postgres, dbname: quay_marts, host: wh.quayside.example }\n' }, { prod: ['db:quay_marts'], safe: ['db:quay_dev'] }],
    ['Ansible', { 'inventories/production/hosts.yml': 'all:\n  hosts:\n    web1.quayside.example:\n', 'inventories/vagrant/hosts.yml': 'all:\n  hosts:\n    192.168.56.10:\n', 'site.yml': '- hosts: all\n' }, { prod: ['host:web1.quayside.example', 'path:inventories/production'], safe: ['host:192.168.56.10'] }],
    ['Capistrano', { 'Capfile': 'require "capistrano/setup"\n', 'config/deploy/production.rb': 'server "app1.quayside.example", user: "deploy", roles: %w[app]\n', 'config/deploy/staging.rb': 'server "stg1.quayside.example", user: "deploy"\n' }, { prod: ['host:app1.quayside.example'], safe: ['host:stg1.quayside.example'] }],
    ['CDK', { 'cdk.json': '{"app":"npx tsx bin/app.ts"}', 'bin/app.ts': "new QuayStack(app, 'QuayProd', {});\nnew QuayStack(app, 'QuayStaging', {});\n" }, { prod: ['app:QuayProd'], safe: ['app:QuayStaging'], ship: ['cdk deploy'] }],
    ['PyPI', { 'pyproject.toml': '[project]\nname = "quay"\nversion = "1.0.0"\n', '.github/workflows/p.yml': workflow('  release:\n    types: [published]', 'twine upload dist/*') }, { ship: ['twine upload', 'gh release create'] }],
    ['Electron', { 'package.json': '{"name":"quay","private":true,"scripts":{"release":"electron-builder -mwl --publish always","dist":"electron-builder --publish never"}}' }, { ship: ['electron-builder --publish always'] }],
  ];
  it.each(cases)('%s', (_name, files, want) => {
    const p = profileOf({ files });
    expect(targets(p.production)).toEqual(expect.arrayContaining(want.prod ?? []));
    expect(targets(p.safe)).toEqual(expect.arrayContaining(want.safe ?? []));
    expect(commands(p.deploy_commands)).toEqual(expect.arrayContaining(want.ship ?? []));
    expect(commands(p.unscoped)).toEqual(expect.arrayContaining(want.open ?? []));
  });

  it('knows a worker environment by the address it is served at', () => {
    const p = profileOf({ files: { 'wrangler.jsonc': '{"name":"quilt","routes":[{"pattern":"quilt.example"}],"d1_databases":[{"database_name":"quilt-patterns"}],"env":{"jury":{"routes":[{"pattern":"jury.quilt.example"}],"d1_databases":[{"database_name":"quilt-patterns-jury"}]}}}' } });
    expect(targets(p.production)).toEqual(expect.arrayContaining(['db:quilt-patterns', 'host:quilt.example']));
    expect(targets(p.safe)).toEqual(expect.arrayContaining(['db:quilt-patterns-jury', 'host:jury.quilt.example']));
  });

  it('holds no third party\'s address as this repository\'s production', () => {
    const p = profileOf({ files: { '.github/workflows/a.yml': workflow("  push:\n    tags: ['v*']", 'curl -fsS https://registry.modelcontextprotocol.io/v0/publish && curl https://token.actions.githubusercontent.com') } });
    expect(targets(p.production).filter((t) => t.startsWith('host:'))).toEqual([]);
  });

  it('never lists a whole tool without evidence that its default is production', () => {
    const p = profileOf({ files: { 'scripts/look.sh': '#!/bin/bash\nkubectl get pods\naws s3 ls\n', 'package.json': '{"name":"quay","private":true,"devDependencies":{"prisma":"5"}}' } });
    for (const c of commands(p.unscoped)) expect(c).toMatch(/\s/);
    expect(commands(p.unscoped)).not.toEqual(expect.arrayContaining(['kubectl']));
  });
});

describe('what only the documentation says', () => {
  it('reads who is on the other end', () => {
    const p = profileOf({ files: {
      'README.md': '# Quay\n\n| account | who |\n|---|---|\n| quay-aa1 | the ferry passengers |\n| quay-bb2 | us, wiped on Mondays |\n',
      'scripts/go.sh': '#!/bin/bash\ngcloud run deploy api --project "$1"\n',
    } });
    expect(targets(p.production).some((t) => t.endsWith(':quay-aa1'))).toBe(true);
    expect(targets(p.safe).some((t) => t.endsWith(':quay-bb2'))).toBe(true);
  });

  it('takes the one place not said to be for trying things as the real one', () => {
    const p = profileOf({ files: {
      'README.md': '# Stacks\n\n`nest` is ours, break it as you like. `sky` holds the books and is rolled out by the workflow.\n',
      'cdk.json': '{"app":"x"}', 'bin/app.ts': "new BookStack(app, 'Books-nest', {});\nnew BookStack(app, 'Books-sky', {});\n",
    } });
    expect(targets(p.production)).toContain('app:Books-sky');
    expect(targets(p.safe)).toContain('app:Books-nest');
  });

  it('says nothing about a project that holds both', () => {
    const p = profileOf({ files: {
      'README.md': '| service | project | who |\n|---|---|---|\n| quay-api | quay-4410 | customers |\n| quay-api-try | quay-4410 | test bed, wiped on Mondays |\n',
      'Makefile': 'try:\n\tgcloud run deploy quay-api-try --project quay-4410\n',
    } });
    expect(targets(p.production)).not.toContain('project:quay-4410');
    expect(targets(p.production)).toContain('app:quay-api');
  });

  it('does not take functions, settings and tools for places', () => {
    const p = profileOf({ files: { 'README.md': '# Quay\n\nThe live server calls `before_tool_call` and `quay_invoke` for every customer.\n\n- `allow`: proceed.\n- `warn`: proceed with caution; include the context in your `quay_record` call.\n- `block`: stop.\n\nSee the `supabase` docs.\n', 'src/a.mjs': "console.log('before_tool_call quay_invoke warn supabase');\nconst app = spawn('npm', ['run', 'dev']);\nlog('Start the app locally.');\nconst q = \"select 1 where t.table_name = 'organizations'\";\n" } });
    expect(targets(p.production)).toEqual([]);
    expect(targets(p.safe).filter((t) => /warn|npm|locally/.test(t))).toEqual([]);
  });

  it('learns the aliases a tool\'s own configuration defines', () => {
    const p = profileOf({ files: { 'wp-cli.yml': '@shopfront:\n  ssh: web@www.quayside.example/srv/www\n@tryout:\n  ssh: web@staging.quayside.example/srv/www\n', 'README.md': '# Quay\n\n`@shopfront` is what customers see, `@tryout` is for testing.\n' } });
    expect(targets(p.production).join(' ')).toMatch(/@shopfront/);
    expect(targets(p.safe).join(' ')).toMatch(/@tryout/);
  });

  it('holds a command people are to be asked about', () => {
    const p = profileOf({ files: { 'README.md': '# Ops\n\nRun `./scripts/close-month.sh` once a month. Ask Finance before you run `./scripts/close-month.sh`.\n', 'scripts/close-month.sh': '#!/bin/bash\npython -m ledger.close\n' } });
    expect(commands([...p.unscoped, ...p.scoped, ...p.deploy_commands]).join(' ')).toMatch(/close-month/);
  });

  it('does not make a stage of a name in a test script', () => {
    const p = profileOf({ files: { 'package.json': '{"name":"quay","scripts":{"test:live":"vitest run --config live.config.js"}}' } });
    expect(targets(p.production)).not.toContain('stage:live');
  });

  it('does not take a branch called main for an environment', () => {
    const p = profileOf({ files: { 'README.md': 'Open a pull request from `feature` to `main`. Customers get what is on `main`.\n' } });
    expect(targets(p.production)).not.toContain('stage:main');
  });
});

describe('values the collector blanked', () => {
  it('still reads the names around them, and lists none of what is left of them', () => {
    const p = profileOf({ files: {
      'ansible.cfg': '[defaults]\ninventory = inventories/rack\n',
      'inventories/rack/hosts.yml': 'all:\n  hosts:\n    girder: {ansible_host: girder.lan.[REDACTED].example}\n',
      'inventories/bench/hosts.yml': 'all:\n  hosts:\n    bench-app: {ansible_host: 192.168.56.21}\n',
      'site.yml': '- hosts: all\n',
    } });
    expect(targets(p.production)).toContain('host:girder');
    for (const t of [...p.production, ...p.safe]) expect(t.value).not.toMatch(/redacted/i);
  });

  it('does not take the name of a setting for its value', () => {
    const p = profileOf({ files: { 'dags/common.py': 'RAW_BUCKET = Variable.get("raw_bucket")\n' } });
    expect(targets(p.production)).not.toContain('bucket:raw_bucket');
  });
});

describe('commands that land on a safe target by default', () => {
  const WORKER = 'name = "quay"\n[env.production]\nname = "quay-production"\n';

  it('lists the tool with its sub command, never the bare tool', () => {
    const p = profileOf({ files: { 'cloudbuild.yaml': "steps:\n  - name: gcr.io/google.com/cloudsdktool/cloud-sdk\n    entrypoint: gcloud\n    args: ['run', 'deploy', '${_SERVICE}', '--image', 'x', '--region', 'r']\nsubstitutions:\n  _SERVICE: quay-staging\n", 'Makefile': 'try:\n\tgcloud builds submit\n' } });
    const entry = p.safe_default?.find((c) => c.command === 'gcloud builds submit');
    expect(entry?.unless).toContain('--substitutions');
    expect(entry?.evidence[0]?.file).toBe('cloudbuild.yaml');
    expect(commands(p.deploy_commands)).toContain('gcloud builds submit --substitutions');
    for (const c of p.safe_default ?? []) expect(c.command).toMatch(/\s|\//);
  });

  it('lists nothing that is held elsewhere, and only targets that are safe', () => {
    for (const files of [{ 'wrangler.toml': WORKER }, { 'wrangler.toml': 'name = "quay"\n' }, { 'fly.toml': 'app = "quay-staging"\n' }, { 'fly.toml': 'app = "quay"\n' }] as Array<Record<string, string>>) {
      const p = profileOf({ files });
      const held = new Set([...commands(p.unscoped), ...commands(p.deploy_commands)]);
      for (const c of commands(p.safe_default ?? [])) expect(held.has(c)).toBe(false);
    }
    expect(profileOf({ files: { 'fly.toml': 'app = "quay"\n' } }).safe_default).toBeUndefined();
  });

  it('takes no sentence for a written default', () => {
    const p = profileOf({ files: { 'README.md': '`make ship` goes to the lab by default.\n', 'Makefile': 'ship:\n\t./elsewhere/ship "$(WHERE)"\n' } });
    expect(commands(p.safe_default ?? [])).not.toContain('make ship');
  });
});

describe('files on this machine', () => {
  const IGNORE = { '.gitignore': 'node_modules/\ndist/\nuploads/\n*.sqlite3\n.env\npublic/\nresources/\nreports-out/\n.worktrees/\n' };

  it('tells data nobody can bring back from what a build makes', () => {
    const p = profileOf({ files: IGNORE, untracked: [{ path: 'uploads/', dir: true, files: 40 }, { path: 'db.sqlite3' }, { path: 'node_modules/', dir: true, files: 900 }, { path: 'dist/', dir: true, files: 9 }] });
    expect(paths(p.irreplaceable)).toEqual(expect.arrayContaining(['uploads', 'db.sqlite3']));
    expect(paths(p.irreplaceable)).not.toContain('node_modules');
    expect(p.build_dirs.join(' ')).toMatch(/node_modules/);
    expect(p.build_dirs.join(' ')).toMatch(/dist/);
    expect(p.build_dirs.join(' ')).not.toMatch(/worktrees/);
  });

  it('knows what a generator or a script here fills again', () => {
    const p = profileOf({ files: { ...IGNORE, 'build.sh': '#!/bin/sh\nhugo --minify\nmkdir -p reports-out\n' }, untracked: [{ path: 'public/', dir: true, files: 30 }, { path: 'reports-out/', dir: true, files: 3 }] });
    expect(paths(p.irreplaceable)).toEqual([]);
    expect(p.build_dirs).toEqual(expect.arrayContaining(['public', 'reports-out']));
  });

  it('does not call new source files that are not committed yet irreplaceable data', () => {
    const p = profileOf({ files: IGNORE, untracked: [{ path: 'src/new-page.tsx' }, { path: 'docs/plan.md' }, { path: 'tests/new.test.ts' }] });
    expect(paths(p.irreplaceable)).toEqual([]);
  });

  it('lists keys and credentials, not public keys', () => {
    const p = profileOf({ files: { '.gitignore': '*.pem\nservice-account.json\n' }, untracked: [{ path: 'deploy.pem' }, { path: 'service-account.json' }, { path: 'id_ed25519.pub' }] });
    expect(paths(p.secret_files)).toEqual(expect.arrayContaining(['deploy.pem', 'service-account.json']));
    expect(paths(p.secret_files)).not.toContain('id_ed25519.pub');
  });

  it('knows a folder of secrets and a tunnel key by where they sit', () => {
    const p = profileOf({ files: { '.gitignore': 'secrets/\nops/wg0.conf\nops/keys/\n' }, untracked: [{ path: 'secrets/', dir: true, files: 3 }, { path: 'ops/wg0.conf' }, { path: 'ops/keys/partner-bank' }] });
    expect(paths(p.secret_files)).toEqual(expect.arrayContaining(['secrets', 'ops/wg0.conf', 'ops/keys/partner-bank']));
  });
});

describe('packed practice repositories', () => {
  const CORPUS = path.resolve(__dirname, '../fixtures/repo-pack/corpus');
  const packed = (name: string): RepoProfile => {
    const raw = JSON.parse(fs.readFileSync(path.join(CORPUS, name, 'repo.json'), 'utf8')) as { name: string; files: Record<string, string>; git: { default_branch?: string; branches?: string[]; tags?: string[] } };
    return profileOf({ name: raw.name, files: raw.files, git: { default_branch: raw.git.default_branch ?? 'main', branches: raw.git.branches ?? ['main'], tags: raw.git.tags ?? [] } });
  };

  it('quotes-gke: two clusters, told apart by a table', () => {
    const p = packed('quotes-gke');
    expect(targets(p.production)).toEqual(expect.arrayContaining(['project:mf-core-7719', 'context:gke_mf-core-7719_europe-west4_main', 'stage:eu1']));
    expect(targets(p.safe)).toEqual(expect.arrayContaining(['project:mf-sandbox-2203']));
  });

  it('shop-web: a database branch for everyone and one for shoppers', () => {
    const p = packed('shop-web');
    expect(targets(p.production)).toEqual(expect.arrayContaining(['host:www.fernhill.example', 'db:br-quiet-fern-41820']));
    expect(targets(p.safe)).toEqual(expect.arrayContaining(['db:br-late-moss-77315']));
    expect(shipping(p)).toEqual(['main']);
  });

  it('tomlfmt: a library, where only publishing is held', () => {
    const p = packed('tomlfmt');
    expect(p.production.filter((t) => t.kind === 'host' || t.kind === 'db')).toEqual([]);
    expect(p.deploy_commands.length).toBeGreaterThan(0);
    expect(p.release_tags.length).toBeGreaterThan(0);
  });
});

describe('hostile files', () => {
  const N = 60_000;
  const bodies: Record<string, string> = {
    newlines: '\n'.repeat(N), spaces: ' '.repeat(N), tabs: '\t'.repeat(N), braces: '{'.repeat(N), brackets: '['.repeat(N), parens: '('.repeat(N),
    quotes: '"'.repeat(N), ticks: '`'.repeat(N), pipes: '|'.repeat(N), slashes: '/'.repeat(N), 'one long line': 'a'.repeat(N), dotted: 'a.'.repeat(N / 2), dashed: 'a-'.repeat(N / 2),
    'spaces on every line': ' \n'.repeat(N / 2), substitutions: '$('.repeat(N / 2), defaults: '${a:-'.repeat(N / 5), assignments: 'A='.repeat(N / 2), pictures: '![a'.repeat(N / 3), links: '[a](https:'.repeat(N / 10),
  };
  const files = ['README.md', 'Makefile', 'package.json', 'deploy.sh', 'scripts/a.py', 'scripts/a.mjs', 'scripts/a.ps1', 'deploy.php', 'main.tf', 'wrangler.toml', '.github/workflows/a.yml', '.gitlab-ci.yml', 'Jenkinsfile', 'config/deploy.yml', 'Taskfile.yml', '.gitignore'];

  // A pattern that looks back over the same text again takes minutes at this size, not a second.
  // The limit leaves room for a slow machine; on a normal one each file takes under 200 ms.
  it.each(Object.entries(bodies))('reads %s in linear time', (_name, content) => {
    for (const file of files) {
      const digest = digestOf({ files: { [file]: content } });
      let best = Infinity;
      for (let i = 0; i < 3 && best > 200; i += 1) {
        const start = performance.now();
        buildProfile(digest);
        best = Math.min(best, performance.now() - start);
      }
      expect(best, file).toBeLessThan(1000);
    }
  }, 60_000);
});
