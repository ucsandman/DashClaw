// Platform and infrastructure files, each read with knowledge of its format:
// which app, project, cluster or database it names, for which environment, and
// what the tool does when a command names no target.

import type { DigestFile, Evidence, TargetKind } from '../types';
import { memberOf, type EnvSet } from './environments';
import { asArray, asString, dig, isRecord, leaves, readHcl, readJson, readToml, readYaml, readYamlAll, type HclAssign } from './formats';
import { labelInName, tierOfLabel, tierOfName, type Tier } from './labels';
import { baseName, dirName, evidence, normPath, type Scan } from './scan';
import { accountsIn, typedNames, type Typed } from './typing';

interface Ctx { scan: Scan; sets: EnvSet[] }

const tierWord = (t: Tier | null) => (t === 'prod' ? 'production' : t === 'staging' ? 'staging' : t === 'dev' ? 'development' : '');

function noteTyped(ctx: Ctx, typed: Typed[], tier: Tier | null, file: string, note: string, line: number | undefined, family: string): void {
  for (const t of typed) ctx.scan.note(t.kind, t.value, tier, file, note, { line, family: `${family}:${t.kind}` });
}

/** Tier of a file by the environment set it belongs to, then by labelled folders in its path. */
function tierOfPath(ctx: Ctx, path: string): { tier: Tier | null; label: string | null } {
  const hit = memberOf(ctx.sets, path);
  if (hit) return { tier: hit.member.tier, label: hit.member.label };
  const base = baseName(path).toLowerCase().split(/[._-]+/);
  for (const word of base) {
    const t = tierOfLabel(word);
    if (t) return { tier: t, label: word };
  }
  return { tier: null, label: null };
}

// ── environment sets themselves ─────────────────────────────────────────────

function fromSets(ctx: Ctx): void {
  const { scan } = ctx;
  for (const set of ctx.sets) {
    for (const m of set.members) {
      if (!m.tier) continue;
      const why = m.why ?? `${m.path} is the ${m.label} environment.`;
      scan.note('path', m.path, m.tier, m.path, why, { family: `set:${set.key}` });
      const known = tierOfLabel(m.label, true);
      // A word only this repository uses for an environment (`east`, `eu`):
      // short region codes are too common to match on their own.
      if (known || m.label.length >= 4) scan.note('stage', m.label, m.tier, m.path, why, { family: 'stage' });
      if (!scan.labels.has(m.label)) scan.labels.set(m.label, m.tier);
    }
  }
}

/** Every typed value in the files of an environment set. */
function fromMemberFiles(ctx: Ctx): void {
  const { scan } = ctx;
  for (const file of scan.files) {
    const path = normPath(file.path);
    if (/\.(?:tf|hcl|sh|md|rb|py|ts|js|mjs|cjs)$/i.test(path) || /(?:^|\/)\.github\//.test(path)) continue;
    const hit = memberOf(ctx.sets, path);
    if (!hit) continue;
    const { tier, label } = { tier: hit.member.tier, label: hit.member.label };
    const family = `set:${hit.set.key}`;
    if (/\.tfvars$/i.test(path)) {
      for (const a of readHcl(file.content)) noteTyped(ctx, typedNames(a.key, a.value), tier, path, `${a.key} of the ${label} environment.`, a.line, family);
      continue;
    }
    const docs = /\.json$/i.test(path) ? [readJson(file.content)] : /\.toml$/i.test(path) ? [readToml(file.content)] : /\.ya?ml$/i.test(path) ? readYamlAll(file.content) : [];
    for (const doc of docs) for (const leaf of leaves(doc)) {
      const typed = typedNames(leaf.key, leaf.value);
      if (typed.length > 0) noteTyped(ctx, typed, tier, path, `${leaf.key} of the ${label} environment.`, scan.lineOf(file, leaf.key, leaf.value), family);
    }
  }
}

// ── tool defaults ───────────────────────────────────────────────────────────

function addDefault(ctx: Ctx, tool: string, signature: string, ev: Evidence, opts: { target?: { kind: TargetKind; value: string }; tier?: Tier | null }): void {
  if (ctx.scan.defaults.some((d) => d.signature === signature)) return;
  ctx.scan.defaults.push({ tool, signature, evidence: ev, ...opts });
}

// ── PaaS ────────────────────────────────────────────────────────────────────

function fromFly(ctx: Ctx): void {
  const { scan } = ctx;
  const files = scan.match(/(?:^|\/)fly(?:[._-][\w-]+)*\.toml$/);
  const apps: Array<{ app: string; file: DigestFile; tier: Tier | null; plain: boolean }> = [];
  for (const file of files) {
    const app = asString(dig(readToml(file.content), 'app'));
    if (!app) continue;
    const path = normPath(file.path);
    const { tier } = tierOfPath(ctx, path);
    apps.push({ app, file, tier: tier ?? tierOfName(app), plain: baseName(path) === 'fly.toml' });
  }
  for (const a of apps) {
    let tier = a.tier;
    let note = tier ? `The Fly app of the ${tierWord(tier)} environment.` : 'The Fly app this repository deploys.';
    const siblings = apps.filter((o) => o !== a);
    if (!tier && a.plain && siblings.length > 0 && siblings.every((o) => o.tier && o.tier !== 'prod')) {
      tier = 'prod';
      note = `fly.toml has no environment in its name; ${siblings.map((s) => baseName(s.file.path)).join(', ')} are the others.`;
    } else if (!tier && siblings.length === 0) {
      tier = 'prod';
      note = 'The only Fly app this repository configures.';
    }
    scan.note('app', a.app, tier, normPath(a.file.path), note, { line: scan.lineOf(a.file, 'app', a.app), family: 'fly-app' });
    if (a.plain) addDefault(ctx, 'fly', 'fly', evidence(normPath(a.file.path), `fly commands with no app named act on ${a.app}.`, scan.lineOf(a.file, a.app)), { target: { kind: 'app', value: a.app }, tier });
  }
  if (apps.length > 1 && apps.every((a) => !a.tier) && !apps.some((a) => a.plain)) {
    scan.ask(`${apps.length} Fly apps are configured and none is marked production: ${apps.map((a) => a.app).join(', ')}.`);
  }
}

const usesTool = (scan: Scan, ...tools: string[]) => tools.map((t) => scan.tools.get(t)).find(Boolean);

function fromVercelNetlify(ctx: Ctx): void {
  const { scan } = ctx;
  const vercel = scan.file('vercel.json') ?? scan.file('.vercel/project.json') ?? scan.file('vercel.ts');
  const vercelDir = (scan.digest.tree?.untracked_present ?? []).some((u) => /(?:^|\/)\.vercel\/?$/.test(u.path));
  const used = usesTool(scan, 'vercel');
  if (vercel || vercelDir || used) {
    const ev = vercel ? evidence(normPath(vercel.path), 'This repository deploys on Vercel.') : used ?? evidence('.vercel', 'This checkout is linked to a Vercel project.');
    for (const signature of ['vercel --prod', 'vercel promote', 'vercel rollback', 'vercel redeploy', 'vercel alias', 'vercel domains', 'vercel dns']) {
      addDefault(ctx, 'vercel', signature, { ...ev, note: `${ev.note} \`${signature}\` acts on the live site.` }, { tier: 'prod' });
    }
    scan.note('stage', 'production', 'prod', ev.file, 'Vercel names its live environment production.', { family: 'stage' });
  }
  for (const file of scan.match(/(?:^|\/)\.vercel\/project\.json$/)) {
    const name = asString(dig(readJson(file.content), 'projectName'));
    if (name) scan.note('app', name, null, normPath(file.path), 'The Vercel project this checkout is linked to.', { family: 'vercel-project' });
  }
  const netlify = scan.match(/(?:^|\/)netlify\.toml$/)[0];
  const netlifyUsed = usesTool(scan, 'netlify', 'ntl');
  if (netlify || netlifyUsed) {
    const ev = netlify ? evidence(normPath(netlify.path), 'This repository deploys on Netlify.') : netlifyUsed ?? evidence('netlify.toml', 'This repository deploys on Netlify.');
    for (const signature of ['netlify deploy --prod', 'netlify deploy -p', 'netlify env:set', 'netlify env:unset', 'netlify env:import']) addDefault(ctx, 'netlify', signature, ev, { tier: 'prod' });
  }
}

function fromWrangler(ctx: Ctx): void {
  const { scan } = ctx;
  for (const file of scan.match(/(?:^|\/)wrangler\.(?:toml|jsonc?)$/)) {
    const path = normPath(file.path);
    const doc = /\.toml$/.test(path) ? readToml(file.content) : readJson(file.content);
    if (!isRecord(doc)) continue;
    const name = asString(doc.name);
    const envs = isRecord(doc.env) ? Object.keys(doc.env) : [];
    const prodEnv = envs.find((e) => tierOfLabel(e, true) === 'prod');
    const topTier: Tier | null = prodEnv ? (name ? tierOfName(name) : null) ?? 'dev' : (name ? tierOfName(name) : null) ?? 'prod';
    const topNote = prodEnv ? `The top level of ${baseName(path)}; production is [env.${prodEnv}].` : `The top level of ${baseName(path)} is what \`wrangler deploy\` ships with no --env.`;
    if (name) scan.note('app', name, topTier, path, topNote, { line: scan.lineOf(file, 'name', name), family: 'worker' });
    const bindings = (tree: unknown, tier: Tier | null, label: string) => {
      if (!isRecord(tree)) return;
      for (const [key, field, kind] of [['d1_databases', 'database_name', 'db'], ['r2_buckets', 'bucket_name', 'bucket'], ['queues', 'queue', 'app']] as Array<[string, string, TargetKind]>) {
        const items = key === 'queues' && isRecord(tree[key]) ? Object.values(tree[key] as Record<string, unknown>).flatMap(asArray) : asArray(tree[key]);
        for (const item of items) {
          const v = asString(dig(item, field));
          if (v) scan.note(kind, v, tier, path, `Bound to the ${label} worker.`, { line: scan.lineOf(file, field, v), family: `worker-${kind}` });
        }
      }
      for (const route of [...asArray(tree.routes), ...asArray(tree.route)]) {
        const r = asString(route) ?? asString(dig(route, 'pattern'));
        const host = r ? r.replace(/^https?:\/\//, '').split('/')[0]?.replace(/^\*\.?/, '') : null;
        if (host && host.includes('.')) scan.note('host', host, tier, path, `A route of the ${label} worker.`, { line: scan.lineOf(file, host), family: 'worker-host' });
      }
    };
    bindings(doc, topTier, topTier === 'prod' ? 'production' : 'default');
    if (isRecord(doc.env)) {
      for (const [env, body] of Object.entries(doc.env)) {
        const tier = tierOfLabel(env, true) ?? scan.labelFor(env);
        const own = asString(dig(body, 'name')) ?? (name ? `${name}-${env}` : null);
        if (own) scan.note('app', own, tier, path, `The ${env} environment of the worker.`, { line: scan.lineOf(file, `env.${env}`), family: 'worker' });
        if (tier) scan.note('stage', env, tier, path, `Wrangler environment ${env}.`, { family: 'stage' });
        bindings(body, tier, env);
      }
    }
    if (topTier === 'prod') {
      addDefault(ctx, 'wrangler', 'wrangler', evidence(path, topNote, scan.lineOf(file, 'name')), { tier: 'prod' });
    }
  }
}

function fromHeroku(ctx: Ctx): void {
  const { scan } = ctx;
  const remotes = scan.digest.git?.remotes ?? [];
  const herokuRemotes = remotes.map((r) => ({ name: r.name, app: /(?:git\.heroku\.com[/:]|heroku\.com:)([a-z0-9-]+?)(?:\.git)?$/i.exec(r.url)?.[1] ?? null })).filter((r) => r.app);
  for (const r of herokuRemotes) {
    const app = r.app ?? '';
    scan.note('app', app, tierOfName(app) ?? tierOfLabel(r.name, true), '.git/config', `The git remote ${r.name} pushes to this Heroku app.`, { family: 'heroku-app' });
  }
  const used = usesTool(scan, 'heroku') ?? (scan.file('Procfile') && (scan.file('app.json') || scan.match(/^\.github\/workflows\//).some((f) => /heroku/i.test(f.content))) ? evidence('Procfile', 'This repository runs on Heroku.') : undefined);
  if (!used && herokuRemotes.length === 0) return;
  const ev = used ?? evidence('.git/config', 'This checkout pushes to Heroku.');
  // With one app remote, `heroku` with no -a acts on that app.
  if (herokuRemotes.length === 1 && herokuRemotes[0]?.app) addDefault(ctx, 'heroku', 'heroku', ev, { target: { kind: 'app', value: herokuRemotes[0].app } });
  for (const r of herokuRemotes) {
    const t = tierOfLabel(r.name, true) ?? tierOfName(r.app ?? '');
    if (t) scan.note('remote', r.name, t, '.git/config', `Pushing to ${r.name} deploys ${r.app}.`, { family: 'heroku-remote' });
    else scan.note('remote', r.name, herokuRemotes.length === 1 ? 'prod' : null, '.git/config', `Pushing to ${r.name} deploys ${r.app}.`, { family: 'heroku-remote' });
  }
  for (const r of scan.remotes) {
    scan.pairs.push({ from: { kind: 'app', value: r.app }, to: { kind: 'remote', value: r.remote }, evidence: evidence(r.file, `Pushing to the git remote ${r.remote} deploys ${r.app}.`, r.line) });
  }
  // The Heroku CLI calls the remote of the app it created `heroku`.
  if (herokuRemotes.length === 0 && !scan.remotes.some((r) => r.remote === 'heroku')) scan.note('remote', 'heroku', 'prod', ev.file, 'A push to the heroku remote deploys the app.', { line: ev.line, family: 'heroku-remote' });
  const pipelines = scan.files.find((f) => /heroku\s+pipelines:promote/.test(f.content));
  if (pipelines) addDefault(ctx, 'heroku', 'heroku pipelines:promote', evidence(normPath(pipelines.path), 'Promotes the staging build to production.', scan.lineOf(pipelines, 'pipelines:promote')), { tier: 'prod' });
}

function fromRender(ctx: Ctx): void {
  const { scan } = ctx;
  for (const file of scan.match(/(?:^|\/)render\.ya?ml$/)) {
    const path = normPath(file.path);
    const doc = readYaml(file.content);
    const services = [...asArray(dig(doc, 'services')), ...asArray(dig(doc, 'databases'))].filter(isRecord);
    const plain = services.map((s) => asString(s.name)).filter((n): n is string => !!n);
    for (const s of services) {
      const name = asString(s.name);
      if (!name) continue;
      const tier = tierOfName(name) ?? (plain.some((o) => o !== name && labelInName(o)?.base === name.toLowerCase()) ? 'prod' : 'prod');
      scan.note(s.databaseName != null || asArray(dig(doc, 'databases')).includes(s) ? 'db' : 'app', name, tier, path, 'A service Render runs from this blueprint.', { line: scan.lineOf(file, 'name', name), family: 'render' });
      const db = asString(s.databaseName);
      if (db) scan.note('db', db, tier, path, 'The database Render runs from this blueprint.', { line: scan.lineOf(file, db), family: 'render-db' });
    }
  }
}

function fromRailway(ctx: Ctx): void {
  const { scan } = ctx;
  const file = scan.match(/(?:^|\/)railway\.(?:json|toml)$/)[0];
  const used = usesTool(scan, 'railway');
  if (!file && !used) return;
  const ev = file ? evidence(normPath(file.path), 'This repository deploys on Railway.') : used ?? evidence('railway.json', 'This repository deploys on Railway.');
  scan.note('stage', 'production', 'prod', ev.file, 'Railway names its default environment production.', { family: 'stage' });
  // One environment is what Railway starts with; a second one makes it the caller's choice.
  const second = scan.files.find((f) => /\brailway\b[^\n]{0,200}(?:-e|--environment)[= ]+["']?(?!prod)[\w-]+|\brailway\s+environment\s+(?!prod)[\w-]+/i.test(f.content))
    ?? (file && isRecord(dig(/\.toml$/.test(file.path) ? readToml(file.content) : readJson(file.content), 'environments'))
      && Object.keys(dig(/\.toml$/.test(file.path) ? readToml(file.content) : readJson(file.content), 'environments') as object).some((n) => tierOfLabel(n, true) !== 'prod') ? file : null);
  if (!second) addDefault(ctx, 'railway', 'railway', { ...ev, note: 'Railway acts on the linked environment, and nothing here names one besides production.' }, { tier: 'prod' });
}

function fromFirebase(ctx: Ctx): void {
  const { scan } = ctx;
  const rc = scan.match(/(?:^|\/)\.firebaserc$/)[0];
  if (!rc) return;
  const path = normPath(rc.path);
  const projects = dig(readJson(rc.content), 'projects');
  if (!isRecord(projects)) return;
  const entries = Object.entries(projects).map(([alias, v]) => ({ alias, id: asString(v) ?? '' })).filter((e) => e.id);
  const tierOf = (e: { alias: string; id: string }): Tier | null => (e.alias === 'default' ? null : tierOfLabel(e.alias, true)) ?? tierOfName(e.id);
  for (const e of entries) {
    let tier = tierOf(e);
    if (!tier) tier = entries.filter((o) => o.id === e.id).map(tierOf).find(Boolean) ?? null;
    let note = `Firebase project alias ${e.alias}.`;
    if (!tier && entries.filter((o) => o.id !== e.id).every((o) => tierOf(o) && tierOf(o) !== 'prod')) {
      tier = 'prod';
      note = entries.length === 1 ? 'The only Firebase project this repository uses.' : 'The other Firebase aliases are staging or development.';
    }
    scan.note('project', e.id, tier, path, note, { line: scan.lineOf(rc, e.id), family: 'firebase-project' });
    if (e.alias !== 'default' && tier) scan.note('stage', e.alias, tier, path, note, { line: scan.lineOf(rc, e.alias), family: 'stage' });
    if (e.alias === 'default') {
      addDefault(ctx, 'firebase', 'firebase', evidence(path, `firebase commands with no -P act on ${e.id}.`, scan.lineOf(rc, 'default')), { target: { kind: 'project', value: e.id }, tier });
    }
  }
}

function fromSupabase(ctx: Ctx): void {
  const { scan } = ctx;
  const config = scan.match(/(?:^|\/)supabase\/config\.toml$/)[0];
  const used = usesTool(scan, 'supabase');
  if (!config && !used) return;
  const ev = config ? evidence(normPath(config.path), 'The Supabase CLI acts on the linked project.') : used ?? evidence('supabase/config.toml', 'The Supabase CLI acts on the linked project.');
  const remotes = config ? dig(readToml(config.content), 'remotes') : null;
  if (isRecord(remotes)) {
    for (const [name, body] of Object.entries(remotes)) {
      const ref = asString(dig(body, 'project_id'));
      const tier = tierOfLabel(name, true);
      if (ref) scan.note('project', ref, tier, ev.file, `The ${name} Supabase project.`, { family: 'supabase-project' });
    }
  }
  // Two project references in the scripts and pipelines: the link can be either.
  const refs = new Set(scan.files.flatMap((f) => [...f.content.matchAll(/\bsupabase\s+link\b[^\n]*--project-ref[= ]+["']?([^\s"']+)/g)].map((m) => m[1] ?? '')));
  for (const f of scan.files) for (const m of f.content.matchAll(/(?:https:\/\/([a-z]{20})\.supabase\.(?:co|in)\b|--project-(?:ref|id)[= ]+["']?([a-z]{20})\b)/g)) refs.add(m[1] ?? m[2] ?? '');
  for (const f of scan.digest.env_files ?? []) for (const v of f.vars ?? []) { const m = v.shape === 'url' ? /^([a-z]{20})\.supabase\.(?:co|in)$/.exec(v.host) : null; if (m?.[1]) refs.add(m[1]); }
  const [only] = [...refs];
  // Development runs on this machine, so the one hosted project is the real one.
  if (refs.size === 1 && only && /^[a-z]{20}$/.test(only) && !(isRecord(remotes) && Object.keys(remotes).length > 0)) scan.note('project', only, scan.said.get(only)?.tier ?? null, ev.file, 'The only hosted Supabase project this repository names.', { family: 'supabase-project', ships: true });
  const several = refs.size > 1 || (isRecord(remotes) && Object.keys(remotes).length > 1);
  if (several) return;
  const linkedNote = 'Acts on the linked Supabase project, the only hosted one this repository names.';
  for (const signature of ['supabase db push', 'supabase functions deploy', 'supabase functions delete', 'supabase secrets set', 'supabase secrets unset', 'supabase config push', 'supabase db reset --linked', 'supabase migration up --linked', 'supabase migration repair', 'supabase projects delete', 'supabase branches']) {
    addDefault(ctx, 'supabase', signature, { ...ev, note: linkedNote }, { tier: 'prod' });
  }
}

/** `new ApiStack(app, 'OriolesApi', { env: { account } })`: the names `cdk deploy` takes. */
function fromCdk(ctx: Ctx): void {
  const { scan } = ctx;
  if (scan.match(/(?:^|\/)cdk\.json$/).length === 0) return;
  const stacks = new Set<string>();
  for (const f of scan.match(/\.(?:[cm]?[jt]s|py|java|cs|go)$/)) {
    for (const m of f.content.matchAll(/(?:\bnew\s+)?\b\w*Stack\w*\(\s*(?:app|this|scope|self|App)\s*,\s*['"`]([A-Za-z][\w-]{2,100})['"`]/g)) {
      const id = m[1] ?? '';
      const label = /^(?:.*[a-z0-9])?(Prod|Production|Live|Staging|Stage|Beta|Dev|Development|Test|Sandbox|Qa|Uat|Preview)$/.exec(id)?.[1] ?? null;
      scan.note('app', id, tierOfName(id) ?? (label ? tierOfLabel(label, false) : null) ?? scan.labelFor(id.toLowerCase()), normPath(f.path), 'A CDK stack.', { line: scan.lineOf(f, id), family: 'cdk-stack', ships: true });
      stacks.add(id);
    }
  }
  // `tableName: \`${id}-entries\``: each stack makes a table under its own name.
  if (stacks.size === 0 || stacks.size > 12) return;
  for (const f of scan.match(/\.(?:[cm]?[jt]s|py)$/)) {
    for (const m of f.content.matchAll(/\b(tableName|bucketName|databaseName|queueName|topicName|functionName|clusterName|table_name|bucket_name|function_name)\s*[:=]\s*f?[`"']([\w.-]{0,40})\$?\{\s*(?:id|this\.stackName|self\.stack_name|construct_id|props\.stackName)(\.toLowerCase\(\)|\.lower\(\))?\s*\}([\w.-]{0,60})[`"']/g)) {
      const key = (m[1] ?? '').replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();
      const kind: TargetKind = key.startsWith('bucket') ? 'bucket' : /^(?:table|database)/.test(key) ? 'db' : key.startsWith('cluster') ? 'context' : 'app';
      for (const id of stacks) {
        const name = `${m[2] ?? ''}${m[3] ? id.toLowerCase() : id}${m[4] ?? ''}`;
        scan.note(kind, name, tierOfName(id) ?? scan.tierInName(id), normPath(f.path), `The stack ${id} makes it.`, { line: scan.lineOf(f, m[1] ?? ''), family: `cdk-${kind}`, ships: true });
      }
    }
  }
}

function resolveVar(text: string, doc: unknown, depth = 0): string {
  if (depth > 6 || !text.includes('${')) return text;
  const out = text.replace(/\$\{(self:|opt:|sls:|param:|env:)?([A-Za-z0-9_.-]+)(?:\s*,\s*([^{}]*))?\}/g, (whole, source: string | undefined, path: string, fallback: string | undefined) => {
    const clean = fallback != null ? fallback.trim().replace(/^['"]|['"]$/g, '') : null;
    if (source === 'self:' || (!source && /^self/.test(path))) {
      const hit = asString(dig(doc, ...path.split('.')));
      return hit != null && hit !== text ? resolveVar(hit, doc, depth + 1) : clean ?? whole;
    }
    if (source === 'sls:' && path === 'stage') {
      const hit = asString(dig(doc, 'provider', 'stage'));
      return hit != null && hit !== text ? resolveVar(hit, doc, depth + 1) : clean ?? 'dev';
    }
    return clean != null ? clean.replace(/^(?:self|opt|sls|env):[\w.]+$/, '') || whole : whole;
  });
  return out !== text ? resolveVar(out, doc, depth + 1) : out;
}

function fromServerless(ctx: Ctx): void {
  const { scan } = ctx;
  for (const file of scan.match(/(?:^|\/)serverless(?:[._-][\w-]+)?\.(?:ya?ml|json)$/)) {
    const path = normPath(file.path);
    const doc = /\.json$/.test(path) ? readJson(file.content) : readYaml(file.content);
    if (!isRecord(doc)) continue;
    const service = asString(doc.service) ?? asString(dig(doc, 'service', 'name'));
    const raw = asString(dig(doc, 'provider', 'stage')) ?? 'dev';
    const stage = resolveVar(raw, doc).toLowerCase();
    const line = scan.lineOf(file, 'stage');
    if (/^[a-z][a-z0-9-]*$/.test(stage)) {
      const tier = tierOfLabel(stage, true) ?? scan.labelFor(stage);
      scan.note('stage', stage, tier, path, `Serverless uses stage ${stage} when none is given.`, { line, family: 'stage' });
      addDefault(ctx, 'serverless', 'serverless', evidence(path, `serverless with no --stage acts on ${stage}.`, line), { target: { kind: 'stage', value: stage }, tier });
    }
    // CloudFormation stacks and functions are named service-stage[-function].
    if (service && /^[A-Za-z0-9-]+$/.test(service)) {
      const functions = isRecord(doc.functions) ? Object.keys(doc.functions).slice(0, 10) : [];
      for (const [label, tier] of stagesOf(ctx)) {
        scan.note('app', `${service}-${label}`, tier, path, `The CloudFormation stack Serverless deploys for stage ${label}.`, { line: scan.lineOf(file, 'service'), family: 'sls-stack' });
        if (tier === 'prod') for (const fn of functions) {
          scan.note('app', `${service}-${label}-${fn}`, tier, path, `Function ${fn} of stage ${label}.`, { line: scan.lineOf(file, `${fn}:`), family: 'sls-function' });
        }
      }
    }
  }
}

/** Every stage word this repository settled so far. */
function stagesOf(ctx: Ctx): Array<[string, Tier]> {
  const out = new Map<string, Tier>();
  for (const f of ctx.scan.facts) if (f.kind === 'stage' && f.tier && !f.weak && !out.has(f.value.toLowerCase())) out.set(f.value.toLowerCase(), f.tier);
  for (const [label, tier] of ctx.scan.labels) if (!out.has(label)) out.set(label, tier);
  return [...out].slice(0, 8);
}

function fromSam(ctx: Ctx): void {
  const { scan } = ctx;
  for (const file of scan.match(/(?:^|\/)samconfig\.(?:toml|ya?ml)$/)) {
    const path = normPath(file.path);
    const doc = /\.toml$/.test(path) ? readToml(file.content) : readYaml(file.content);
    if (!isRecord(doc)) continue;
    const envs = Object.entries(doc).filter(([k, v]) => k !== 'version' && isRecord(v));
    for (const [env, body] of envs) {
      const params = [dig(body, 'deploy', 'parameters'), dig(body, 'global', 'parameters')].filter(isRecord);
      const stack = params.map((p) => asString(p.stack_name)).find(Boolean) ?? null;
      let tier = env === 'default' ? (stack ? tierOfName(stack) : null) : tierOfLabel(env, true) ?? (stack ? tierOfName(stack) : null);
      if (!tier && env === 'default' && envs.length === 1) tier = 'prod';
      if (stack) scan.note('app', stack, tier, path, `The stack \`sam deploy\` updates for ${env}.`, { line: scan.lineOf(file, stack), family: 'sam-stack' });
      if (env !== 'default' && tier) scan.note('stage', env, tier, path, `SAM environment ${env}.`, { line: scan.lineOf(file, env), family: 'stage' });
      if (env === 'default') addDefault(ctx, 'sam', 'sam', evidence(path, `sam with no --config-env acts on ${stack ?? 'the default stack'}.`, scan.lineOf(file, 'default')), stack ? { target: { kind: 'app', value: stack }, tier } : { tier });
      for (const p of params) {
        const bucket = asString(p.s3_bucket);
        if (bucket) scan.note('bucket', bucket, tier, path, `Holds the ${env} deployment packages.`, { family: 'sam-bucket' });
        const profile = asString(p.profile);
        if (profile) scan.note('project', profile, tier, path, `The AWS profile of ${env}.`, { family: 'aws-profile' });
      }
    }
  }
}

function fromEas(ctx: Ctx): void {
  const { scan } = ctx;
  const file = scan.match(/(?:^|\/)eas\.json$/)[0];
  if (!file) return;
  const path = normPath(file.path);
  const doc = readJson(file.content);
  const build = dig(doc, 'build');
  if (isRecord(build)) {
    for (const [name, body] of Object.entries(build)) {
      const tier = tierOfLabel(name, true) ?? (asString(dig(body, 'channel')) ? tierOfLabel(asString(dig(body, 'channel')) ?? '', true) : null);
      if (tier) scan.note('stage', name, tier, path, `EAS build profile ${name}.`, { line: scan.lineOf(file, `"${name}"`), family: 'stage' });
    }
  }
  addDefault(ctx, 'eas', 'eas submit', evidence(path, 'Sends a build to the app stores.', scan.lineOf(file, 'submit')), { tier: 'prod' });
}

// ── servers: Kamal, Capistrano, Ansible ─────────────────────────────────────

const hostLike = (s: string) => /^(?:[a-z0-9_-]+\.)+[a-z][a-z0-9-]+$/i.test(s) || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(s);

function fromKamal(ctx: Ctx): void {
  const { scan } = ctx;
  const files = scan.match(/(?:^|\/)config\/deploy(?:\.[\w-]+)?\.ya?ml$/).filter((f) => /^[ \t]*(?:service|servers|image|proxy|accessories)\s*:/m.test(f.content));
  const plain = files.find((f) => /deploy\.ya?ml$/.test(f.path));
  const destinations = files.filter((f) => f !== plain).map((f) => ({ file: f, name: /deploy\.([\w-]+)\.ya?ml$/.exec(f.path)?.[1] ?? '' }));
  for (const file of files) {
    const path = normPath(file.path);
    const doc = readYaml(file.content);
    if (!isRecord(doc)) continue;
    const dest = destinations.find((d) => d.file === file)?.name ?? null;
    let tier: Tier | null = dest ? tierOfLabel(dest, true) ?? scan.labelFor(dest) : null;
    let note = dest ? `Kamal destination ${dest}.` : 'What kamal acts on with no destination.';
    if (!dest) {
      const tiers = destinations.map((d) => tierOfLabel(d.name, true));
      if (tiers.includes('prod')) note = 'Settings every Kamal destination shares.';
      else {
        tier = 'prod';
        note = destinations.length > 0
          ? `Kamal with no destination acts on these servers; ${destinations.map((d) => d.name).join(', ')} is a separate destination.`
          : 'The only servers Kamal deploys to.';
      }
    } else if (tier) scan.note('stage', dest, tier, path, note, { family: 'stage' });
    const seen = new Set<string>();
    const host = (value: string, key: string) => {
      const h = value.toLowerCase().replace(/:\d+$/, '');
      if (!hostLike(h) || seen.has(h)) return;
      seen.add(h);
      scan.note('host', h, tier, path, `${note} (${key})`, { line: scan.lineOf(file, value), family: 'kamal-host' });
    };
    const servers = doc.servers;
    for (const leaf of leaves({ servers })) if (!/cmd|options|labels|volume|port/.test(leaf.path.join('.'))) host(leaf.value, 'servers');
    for (const role of isRecord(servers) ? Object.values(servers) : [servers]) for (const h of asArray(isRecord(role) ? role.hosts : role)) {
      const s = asString(h) ?? (isRecord(h) ? Object.keys(h)[0] ?? '' : '');
      if (s) host(s, 'servers');
    }
    for (const part of ['proxy', 'accessories', 'env'] as const) {
      for (const leaf of leaves({ [part]: doc[part] })) {
        if (leaf.path.includes('healthcheck') || leaf.path.includes('secret')) continue;
        for (const t of typedNames(leaf.key, leaf.value)) {
          if (t.kind === 'host') host(t.value, leaf.key);
          else scan.note(t.kind, t.value, tier, path, `${leaf.key} of ${dest ?? 'the default destination'}.`, { line: scan.lineOf(file, leaf.key, leaf.value), family: `kamal-${t.kind}` });
        }
      }
    }
    if (!dest && doc.require_destination !== true) {
      addDefault(ctx, 'kamal', 'kamal', evidence(path, note, scan.lineOf(file, 'service')), { tier });
    }
  }
}

function fromCapistrano(ctx: Ctx): void {
  const { scan } = ctx;
  for (const file of scan.match(/(?:^|\/)config\/deploy\/[\w-]+\.rb$/)) {
    const path = normPath(file.path);
    const stage = baseName(path).replace(/\.rb$/, '').toLowerCase();
    const tier = tierOfLabel(stage, true) ?? scan.labelFor(stage);
    if (tier) scan.note('stage', stage, tier, path, `Capistrano stage ${stage}.`, { family: 'stage' });
    scan.lines(file).forEach((line, i) => {
      if (/^\s*#/.test(line)) return;
      for (const m of line.matchAll(/["'](?:[a-z_][\w-]*@)?((?:[a-z0-9_-]+\.)+[a-z][a-z0-9-]+|\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?["']/gi)) {
        if (/\b(?:server|role|hosts?)\b/.test(line)) scan.note('host', (m[1] ?? '').toLowerCase(), tier, path, `A server of the ${stage} stage.`, { line: i + 1, family: 'cap-host' });
      }
    });
  }
}

function fromAnsible(ctx: Ctx): void {
  const { scan } = ctx;
  for (const file of scan.match(/(?:^|\/)(?:inventor(?:y|ies)|hosts)(?:\/|\.|$)/)) {
    const path = normPath(file.path);
    if (/\.(?:sh|md|rb|js|ts)$/.test(path)) continue;
    const { tier: fileTier } = tierOfPath(ctx, path);
    let group: string | null = null;
    scan.lines(file).forEach((line, i) => {
      const section = /^\s*\[([\w:.-]+)\]/.exec(line);
      if (section) group = (section[1] ?? '').split(':')[0] ?? null;
      const m = /^\s*(?:-\s+)?((?:[a-z0-9_-]+\.)+[a-z][a-z0-9-]+|\d{1,3}(?:\.\d{1,3}){3})(?:[\s:].*)?$/i.exec(line);
      const hosts = [m?.[1], /ansible_host[=:]\s*["']?([\w.-]+)/.exec(line)?.[1]].filter((h): h is string => !!h && hostLike(h));
      const tier = fileTier ?? (group ? tierOfName(group) : null);
      for (const h of hosts) scan.note('host', h.toLowerCase(), tier, path, `A server in the ${group ?? baseName(path)} inventory.`, { line: i + 1, family: 'ansible-host' });
      if (group && tier && section) scan.note('stage', group, tier, path, `Ansible group ${group}.`, { line: i + 1, family: 'stage' });
    });
  }
}

/** A playbook that goes to a practice group unless told otherwise is no way to production by itself. */
function fromPlaybooks(ctx: Ctx): void {
  const { scan } = ctx;
  for (const f of scan.match(/\.ya?ml$/)) {
    if (!/^[ \t]*-?[ \t]*hosts[ \t]*:/m.test(f.content)) continue;
    const plays = [...f.content.matchAll(/^[ \t]*-?[ \t]*hosts[ \t]*:[ \t]*["']?([^\n"#]{1,200})/gm)].map((m) => (m[1] ?? '').trim().replace(/["']$/, ''));
    const sides = plays.map((h) => {
      const word = /default\(\s*["']([\w.-]+)["']/.exec(h)?.[1] ?? (/^[\w.-]+$/.test(h) ? h : null);
      return word === 'localhost' ? 'dev' : word ? tierOfLabel(word.toLowerCase(), false) ?? scan.labelFor(word.toLowerCase()) ?? tierOfName(word) : null;
    });
    if (sides.length > 0 && sides.every((t) => t && t !== 'prod')) scan.note('path', normPath(f.path), 'staging', normPath(f.path), 'Its hosts are a test group unless another one is given.', { line: scan.lineOf(f, 'hosts'), family: 'playbook' });
  }
}

// ── Kubernetes ──────────────────────────────────────────────────────────────

function fromKubernetes(ctx: Ctx): void {
  const { scan } = ctx;
  for (const file of scan.match(/\.ya?ml$/)) {
    const path = normPath(file.path);
    if (/(?:^|\/)\.github\/|docker-compose|^\.gitlab-ci|^\.circleci/.test(path)) continue;
    const kustom = /(?:^|\/)kustomization\.ya?ml$/.test(path);
    if (!kustom && !/^[ \t]*(?:apiVersion|releases|environments)\s*:/m.test(file.content)) continue;
    const { tier } = tierOfPath(ctx, path);
    for (const doc of readYamlAll(file.content)) {
      if (!isRecord(doc)) continue;
      const kind = asString(doc.kind);
      const ns = asString(dig(doc, 'namespace')) ?? asString(dig(doc, 'metadata', 'namespace')) ?? asString(dig(doc, 'spec', 'destination', 'namespace'));
      if (ns && /^[a-z0-9-]+$/.test(ns)) {
        scan.note('namespace', ns, tier ?? tierOfName(ns), path, tier ? `The namespace of the ${tierWord(tier)} manifests.` : 'A namespace the manifests use.', { line: scan.lineOf(file, 'namespace', ns), family: 'k8s-namespace' });
      }
      // Where Argo CD puts it, as opposed to the namespace Argo CD itself lives in.
      const lands = kind === 'Application' ? asString(dig(doc, 'spec', 'destination', 'namespace')) : null;
      if (lands && lands !== ns && /^[a-z0-9-]+$/.test(lands)) {
        scan.note('namespace', lands, tier ?? tierOfName(lands), path, 'The namespace Argo CD deploys this to.', { line: scan.lineOf(file, 'namespace', lands), family: 'k8s-namespace', ships: true });
      }
      if (kind === 'Namespace') {
        const name = asString(dig(doc, 'metadata', 'name'));
        if (name) scan.note('namespace', name, tier ?? tierOfName(name), path, 'A namespace this repository creates.', { line: scan.lineOf(file, name), family: 'k8s-namespace' });
      }
      if (kind === 'Ingress' || kind === 'HTTPRoute' || kind === 'Certificate') {
        for (const leaf of leaves(doc.spec)) if (/^host(?:names?|s)?$|^dnsNames$/.test(leaf.key) && hostLike(leaf.value)) scan.note('host', leaf.value.toLowerCase(), tier ?? (ns ? tierOfName(ns) : null), path, 'A public address of these manifests.', { line: scan.lineOf(file, leaf.value), family: 'k8s-host' });
      }
      const server = asString(dig(doc, 'spec', 'destination', 'name'));
      if (kind === 'Application' && server && !/in-cluster/.test(server)) scan.note('context', server, tier ?? tierOfName(server), path, 'The cluster Argo CD deploys this to.', { family: 'k8s-context' });
    }
  }
}

// ── Terraform, OpenTofu, Pulumi ─────────────────────────────────────────────

const RESOURCE_KIND: Array<[RegExp, string, TargetKind]> = [
  [/^aws_s3_bucket$|^google_storage_bucket$|^cloudflare_r2_bucket$|^digitalocean_spaces_bucket$/, 'bucket', 'bucket'],
  [/^aws_s3_bucket$|^google_storage_bucket$|^cloudflare_r2_bucket$|^digitalocean_spaces_bucket$/, 'name', 'bucket'],
  [/^aws_db_instance$/, 'identifier', 'db'],
  [/^aws_rds_cluster$/, 'cluster_identifier', 'db'],
  [/^google_sql_database_instance$|^digitalocean_database_cluster$|^aws_dynamodb_table$|^azurerm_postgresql_/, 'name', 'db'],
  [/^aws_ecs_cluster$|^aws_eks_cluster$|^google_container_cluster$|^azurerm_kubernetes_cluster$|^digitalocean_kubernetes_cluster$/, 'name', 'context'],
  [/^aws_lambda_function$/, 'function_name', 'app'],
  [/^aws_ecs_service$|^google_cloud_run(?:_v2)?_service$|^aws_sqs_queue$|^aws_sns_topic$|^google_pubsub_topic$|^heroku_app$|^fly_app$|^google_cloudfunctions/, 'name', 'app'],
  [/^google_bigquery_dataset$/, 'dataset_id', 'dataset'],
  [/^heroku_app$/, 'name', 'app'],
];

function fillHcl(value: string, vars: Map<string, string>): string {
  return value.replace(/\$\{\s*(?:var|local)\.([A-Za-z_][\w-]*)\s*\}/g, (w, n: string) => vars.get(n) ?? w);
}

export interface TerraformRoot { dir: string; tier: Tier | null; local: boolean; evidence: Evidence }

/** Folders `terraform apply` runs in, with what they reach. */
function terraformRoots(ctx: Ctx): TerraformRoot[] {
  const { scan } = ctx;
  const byDir = new Map<string, DigestFile[]>();
  for (const file of scan.match(/\.(?:tf|tfvars|tofu)$|\.tfvars\.json$/)) {
    const dir = dirName(file.path);
    byDir.set(dir, [...(byDir.get(dir) ?? []), file]);
  }
  const roots: TerraformRoot[] = [];
  for (const [dir, files] of [...byDir].sort((a, b) => a[0].localeCompare(b[0]))) {
    const main = files.filter((f) => /\.(?:tf|tofu)$/.test(f.path));
    const assigns: Array<HclAssign & { file: DigestFile }> = main.flatMap((f) => readHcl(f.content).map((a) => ({ ...a, file: f })));
    const isRoot = main.some((f) => /^[ \t]*(?:provider\s+"|backend\s+"|cloud\s*\{)/m.test(f.content)) && !/(?:^|\/)modules?(?:\/|$)/.test(dir);
    if (!isRoot) continue;
    const hit = dir ? memberOf(ctx.sets, dir) : null;
    const tier = hit?.member.tier ?? null;
    const text = main.map((f) => f.content).join('\n');
    const local = /localhost:4566|skip_requesting_account_id|backend\s+"local"/.test(text) && /localhost/.test(text);
    // Variable defaults, then *.tfvars, fill `${var.x}`.
    const vars = new Map<string, string>();
    const perPlace: Array<{ name: string; value: string; side: Tier }> = [];
    for (const a of assigns) if (a.block[0] === 'variable' && a.key === 'default' && a.block[1]) vars.set(a.block[1], a.value);
    for (const a of assigns) if (a.block[0] === 'locals') vars.set(a.key, fillHcl(a.value, vars));
    // `{ skyline = "wx-7710", hangar = "wx-3021" }[terraform.workspace]`: one value per environment.
    for (const f of main) scan.lines(f).forEach((line, i) => {
      if (!/\{[^}]*=[^}]*\}/.test(line) && !/^\s*[\w-]+\s*=\s*"[^"]+"\s*,?\s*$/.test(line)) return;
      const owner = /^\s*([\w-]+)\s*=\s*(?:lookup\(\s*)?\{/.exec(line)?.[1] ?? null;
      const pairs = [...line.matchAll(/["']?([A-Za-z][\w-]*)["']?\s*[=:]\s*"([^"${}]{2,120})"/g)];
      // On a line of its own, the map it belongs to is the nearest open one above.
      const above = owner ?? scan.lines(f).slice(Math.max(0, i - 12), i).reverse().map((l) => /^\s*([\w-]+)\s*=\s*(?:lookup\(\s*)?\{\s*$/.exec(l)?.[1]).find(Boolean) ?? null;
      if (!above) return;
      for (const m of pairs) {
        const side = tierOfLabel(m[1] ?? '', true) ?? scan.labelFor((m[1] ?? '').toLowerCase());
        if (!side) continue;
        for (const t of typedNames(above, m[2] ?? '')) scan.note(t.kind, t.value, side, normPath(f.path), `${above} for ${m[1]}.`, { line: i + 1, family: `tf-${t.kind}` });
        perPlace.push({ name: above, value: m[2] ?? '', side });
      }
    });
    const perEnvVars = files.filter((f) => /\.tfvars$/.test(f.path));
    const autoVars = perEnvVars.filter((f) => /(?:^|\/)(?:terraform|[\w.-]*\.auto)\.tfvars$/.test(f.path));
    for (const f of autoVars) for (const a of readHcl(f.content)) if (!a.value.includes('REDACTED')) vars.set(a.key, a.value);
    const effective: Tier | null = local ? 'dev' : tier;
    const label = dir || 'the repository root';
    const note = (kind: TargetKind, value: string, a: HclAssign & { file: DigestFile }, what: string, sticky = false) => {
      const v = fillHcl(value, vars);
      // `${local.project}-raw` is one bucket per environment.
      if (/\$\{\s*(?:var|local)\./.test(v)) for (const p of perPlace) {
        const each = fillHcl(v, new Map([[p.name, p.value]]));
        if (each !== v && !/[${}\s/]/.test(each)) scan.note(kind, each, local ? 'dev' : p.side, normPath(a.file.path), what, { line: a.line, family: `tf-${kind}` });
      }
      if (!v || /[${}\s/]/.test(v)) return;
      scan.note(kind, v, sticky && !local ? 'prod' : effective, normPath(a.file.path), what, { line: a.line, family: `tf-${kind}`, sticky: sticky && !local });
    };
    for (const a of assigns) {
      const [block, type] = a.block;
      if (block === 'backend') {
        // Every environment keeps its state here: losing it takes production with it.
        const shared = effective !== 'dev' || ctx.sets.some((s) => s.members.some((m) => m.tier === 'prod' && m.dir && scan.match(/\.tf$/).some((f) => normPath(f.path).startsWith(`${m.path}/`) && f.content.includes(a.value))));
        if (a.key === 'bucket' || a.key === 'storage_account_name') note('bucket', a.value, a, 'Holds the Terraform state production depends on.', shared);
        if (a.key === 'dynamodb_table') note('db', a.value, a, 'Locks the Terraform state production depends on.', shared);
      } else if (block === 'provider') {
        if (a.key === 'project' || a.key === 'profile' || a.key === 'subscription_id') note('project', a.value, a, `The account ${label} applies to.`);
        if (a.key === 'allowed_account_ids') note('project', a.value, a, `The account ${label} applies to.`);
      } else if (block === 'module' || block === 'resource') {
        const rules = block === 'resource' ? RESOURCE_KIND.filter(([re, key]) => re.test(type ?? '') && key === a.key) : [];
        if (rules[0]) note(rules[0][2], a.value, a, `${type} in ${label}.`);
        else if (block === 'module') {
          const filled = fillHcl(a.value, vars);
          for (const t of typedNames(a.key, filled)) note(t.kind, t.value, a, `${a.key} in ${label}.`);
        }
      }
      for (const account of accountsIn(a.value)) scan.note('project', account, effective, normPath(a.file.path), `The account ${label} applies to.`, { line: a.line, family: 'tf-project' });
    }
    for (const f of main) scan.lines(f).forEach((line, i) => {
      const m = /allowed_account_ids\s*=\s*\[([^\]]*)\]/.exec(line);
      if (m) for (const id of (m[1] ?? '').matchAll(/"(\d{12})"/g)) if (!/^0+$/.test(id[1] ?? '')) scan.note('project', id[1] ?? '', effective, normPath(f.path), `The AWS account ${label} applies to.`, { line: i + 1, family: 'tf-project' });
    });
    roots.push({ dir, tier: effective, local, evidence: evidence(normPath(main[0]?.path ?? dir), tier ? `Terraform here applies to the ${tierWord(tier)} environment.` : 'Terraform is applied from here.') });
  }
  return roots;
}

function fromTerraform(ctx: Ctx): void {
  const { scan } = ctx;
  const roots = terraformRoots(ctx);
  const real = roots.filter((r) => !r.local);
  const anyLabelled = real.some((r) => r.tier === 'prod') || real.some((r) => r.tier && r.tier !== 'prod');
  for (const root of real) {
    if (root.tier) continue;
    if (!root.dir) continue;
    // A root nobody labelled holds infrastructure the environments share.
    scan.note('path', root.dir, 'prod', root.evidence.file, anyLabelled
      ? `Terraform is applied from ${root.dir}, outside the staging and development folders, so what it holds is shared with production.`
      : `The Terraform this repository applies lives in ${root.dir}.`, { family: 'tf-root' });
    for (const f of scan.facts) if (f.family.startsWith('tf-') && f.tier == null && dirName(f.evidence.file) === root.dir) f.tier = 'prod';
  }
  for (const f of scan.facts) if (f.family.startsWith('tf-') && f.tier == null && dirName(f.evidence.file) === '' && real.length === 1) f.tier = 'prod';
  if (real.length > 0 && real.every((r) => !r.tier || r.tier === 'prod')) {
    const tfvars = scan.match(/\.tfvars$/).filter((f) => { const t = tierOfPath(ctx, normPath(f.path)).tier; return t && t !== 'prod'; });
    const first = real[0];
    if (first && tfvars.length === 0) addDefault(ctx, 'terraform', 'terraform', { ...first.evidence, note: 'No Terraform folder here is a staging or test one, so an apply changes production.' }, { tier: 'prod' });
  }
  for (const file of scan.match(/(?:^|\/)Pulumi\.[\w-]+\.ya?ml$/)) {
    const path = normPath(file.path);
    const stack = /Pulumi\.([\w-]+)\.ya?ml$/.exec(path)?.[1] ?? '';
    const tier = tierOfPath(ctx, path).tier ?? tierOfName(stack);
    if (tier) scan.note('stage', stack, tier, path, `Pulumi stack ${stack}.`, { family: 'stage' });
    for (const leaf of leaves(readYaml(file.content))) noteTyped(ctx, typedNames(leaf.key.split(':').pop() ?? leaf.key, leaf.value), tier, path, `${leaf.key} of stack ${stack}.`, scan.lineOf(file, leaf.key), 'pulumi');
  }
}

// ── data tools ──────────────────────────────────────────────────────────────

function fromDbt(ctx: Ctx): void {
  const { scan } = ctx;
  for (const file of scan.match(/(?:^|\/)profiles\.ya?ml$/)) {
    const path = normPath(file.path);
    const doc = readYaml(file.content);
    if (!isRecord(doc)) continue;
    for (const [profile, body] of Object.entries(doc)) {
      const outputs = dig(body, 'outputs');
      if (!isRecord(outputs)) continue;
      const names = Object.keys(outputs);
      const tiers = new Map(names.map((n) => [n, tierOfLabel(n, true)] as const));
      const open = names.filter((n) => !tiers.get(n));
      const hasProd = names.some((n) => tiers.get(n) === 'prod');
      const why = new Map<string, string>();
      if (!hasProd && open.length === 1 && names.length > 1 && open[0]) {
        tiers.set(open[0], 'prod');
        why.set(open[0], `dbt target ${open[0]}: the only target of ${profile} that is not ${names.filter((n) => n !== open[0]).join(' or ')}.`);
      } else if (!hasProd && open.length > 1) scan.ask(`${path} has targets ${open.join(', ')} and nothing says which of them is production.`);
      const def = asString(dig(body, 'target')) ?? 'default';
      for (const name of names) {
        const tier = tiers.get(name) ?? null;
        const line = scan.lineOf(file, `${name}:`);
        const note = why.get(name) ?? `dbt target ${name}.`;
        if (tier) {
          scan.note('stage', name, tier, path, note, { line, family: 'stage' });
          if (!scan.labels.has(name)) scan.labels.set(name, tier);
        }
        const out = outputs[name];
        for (const [key, kind] of [['project', 'project'], ['database', 'db'], ['dbname', 'db'], ['dataset', 'dataset'], ['schema', 'dataset'], ['host', 'host'], ['account', 'project']] as Array<[string, TargetKind]>) {
          const v = asString(dig(out, key));
          if (v && !/[{}\s]/.test(v)) scan.note(kind, v, tier, path, `${key} of ${note}`, { line: scan.lineOf(file, key, v), family: `dbt-${kind}` });
        }
      }
      const first = names.includes(def) ? def : null;
      if (first) addDefault(ctx, 'dbt', 'dbt', evidence(path, `dbt with no --target uses ${first}.`, scan.lineOf(file, 'target:')), { tier: tiers.get(first) ?? null, target: { kind: 'stage', value: first } });
    }
  }
}

function fromDatabaseYml(ctx: Ctx): void {
  const { scan } = ctx;
  for (const file of scan.match(/(?:^|\/)config\/(?:database|mongoid|cable|redis)\.ya?ml$/)) {
    const path = normPath(file.path);
    const doc = readYaml(file.content);
    if (!isRecord(doc)) continue;
    for (const [env, body] of Object.entries(doc)) {
      const tier = tierOfLabel(env, true);
      if (!tier || !isRecord(body)) continue;
      for (const leaf of leaves(body)) {
        for (const t of typedNames(leaf.key, leaf.value)) scan.note(t.kind, t.value, tier, path, `${leaf.key} of the ${env} section.`, { line: scan.lineOf(file, leaf.value), family: `db-yml-${t.kind}` });
      }
    }
  }
}

function fromCompose(ctx: Ctx): void {
  const { scan } = ctx;
  for (const file of scan.match(/(?:^|\/)(?:docker-)?compose(?:[._-][\w-]+)*\.ya?ml$/)) {
    const path = normPath(file.path);
    const { tier } = tierOfPath(ctx, path);
    if (tier === 'prod') continue; // read with the other files of its environment set
    for (const leaf of leaves(readYaml(file.content))) {
      const published = leaf.path.includes('ports') ? /^(?:[\d.]+:)?(?:\$\{\w+:-)?(\d{2,5})\}?:\d+/.exec(leaf.value)?.[1] ?? (leaf.key === 'published' ? leaf.value : null) : null;
      if (published) scan.localPorts.add(published);
      const key = leaf.value.includes('=') && leaf.key === 'environment' ? leaf.value.split('=')[0] ?? '' : leaf.key;
      const value = key !== leaf.key ? leaf.value.slice(key.length + 1) : leaf.value;
      if (/^(?:POSTGRES_DB|MYSQL_DATABASE|MARIADB_DATABASE|MONGO_INITDB_DATABASE)$/.test(key) && /^[\w-]+$/.test(value)) {
        scan.note('db', value, 'dev', path, 'A database Docker Compose runs on this machine.', { line: scan.lineOf(file, key), family: 'compose-db' });
      }
      for (const t of typedNames(key, value)) if (t.kind === 'project' || t.kind === 'bucket') scan.note(t.kind, t.value, 'dev', path, 'Used by the local Docker Compose services.', { line: scan.lineOf(file, value), family: `compose-${t.kind}` });
    }
  }
}

function fromExplicitFlags(ctx: Ctx): void {
  const { scan } = ctx;
  const stripe = scan.files.find((f) => baseName(f.path) === 'package.json' ? /"stripe"\s*:/.test(f.content) : /(?:^|\s)stripe\s+(?:listen|trigger|products|prices|refunds|customers)\b/.test(f.content))
    ?? scan.files.find((f) => /^(?:Gemfile|requirements[\w-]*\.txt|pyproject\.toml|go\.mod|composer\.json)$/.test(baseName(f.path)) && /\bstripe\b/i.test(f.content));
  if (stripe) addDefault(ctx, 'stripe', 'stripe --live', evidence(normPath(stripe.path), 'This repository takes payments with Stripe; --live moves real money.', scan.lineOf(stripe, 'stripe')), { tier: 'prod' });
}

/** Commands of a branching database that work on the default branch, or on all of them. That branch is production. */
function fromBranchedDatabases(ctx: Ctx): void {
  const NEON = 'With no --branch this works on the default branch, which is production.';
  const PSCALE = 'This changes a production branch.';
  const ON_DEFAULT: Array<[string, string, string[]]> = [
    ['neonctl', NEON, ['neonctl databases', 'neonctl roles', 'neonctl projects delete', 'neonctl branches set-default']],
    ['neon', NEON, ['neonctl databases', 'neonctl roles', 'neonctl projects delete', 'neonctl branches set-default']],
    ['pscale', PSCALE, ['pscale deploy-request deploy', 'pscale branch promote', 'pscale database delete', 'pscale branch safe-migrations']],
  ];
  for (const [tool, note, commands] of ON_DEFAULT) {
    const used = ctx.scan.tools.get(tool);
    if (used) for (const c of commands) addDefault(ctx, tool, c, { ...used, note }, { tier: 'prod' });
  }
}

/** Files that define environment words of the repository's own. Read these before any command. */
export function scanLabels(scan: Scan, sets: EnvSet[]): void {
  run({ scan, sets }, [fromSets, fromDbt]);
}

/** Read every platform file. Call once names from commands have been gathered. */
export function scanPlatforms(scan: Scan, sets: EnvSet[]): void {
  run({ scan, sets }, [
    fromMemberFiles, fromFly, fromVercelNetlify, fromWrangler, fromHeroku, fromRender, fromRailway, fromFirebase,
    fromSupabase, fromCdk, fromServerless, fromSam, fromEas, fromKamal, fromCapistrano, fromAnsible, fromPlaybooks, fromKubernetes, fromTerraform,
    fromDatabaseYml, fromCompose, fromExplicitFlags, fromBranchedDatabases,
  ]);
}

function run(ctx: Ctx, readers: Array<(ctx: Ctx) => void>): void {
  for (const read of readers) {
    try {
      read(ctx);
    } catch {
      // One unreadable file must not cost the rest of the profile.
    }
  }
}
