// Sets of sibling files or folders that stand for environments:
// `envs/{dev,staging,live}`, `overlays/{kind,staging,east}`,
// `values-{stg,prod}.yaml`, `config/{local,dev,live}.yml`, `.env.{test,eu}`.
// A member nobody labelled is judged by its siblings and by what CI does with it.

import type { DigestFile } from '../types';
import type { CiUnit } from './ci';
import { isRecord, readHcl, readJson, readToml, readYaml } from './formats';
import { isLocalHost, isServiceHost, tierOfLabel, type Tier } from './labels';
import { baseName, dirName, normPath, type Scan } from './scan';
import { envFileKind } from './tree';

export interface EnvMember {
  /** The word that names the environment: `live`, `east`, `eu`. */
  label: string;
  tier: Tier | null;
  /** Folder or file that belongs to it. */
  path: string;
  dir: boolean;
  /** Why an unlabelled member was settled as production. */
  why?: string;
}

export interface EnvSet {
  /** Where the set lives, for families and messages: `envs/*`, `config/*.yml`. */
  key: string;
  members: EnvMember[];
}

const COMMON = new Set([
  'base', 'common', 'shared', 'default', 'defaults', 'global', 'globals', 'all', 'module', 'modules', 'component',
  'components', 'template', 'templates', 'example', 'examples', 'sample', 'lib', 'library', 'charts', 'crds', 'docs',
  'schema', 'schemas', 'values', 'group_vars', 'host_vars', 'roles', 'scripts', 'bootstrap', 'root', 'core', 'infra',
  'network', 'networking', 'app', 'apps', 'web', 'api', 'main', 'variables', 'outputs', 'versions', 'providers', 'backend',
  'terraform', 'initializers', 'locales', 'routes', 'database', 'webpack', 'keys', 'secrets', 'credentials', 'settings',
  'users', 'policies', 'compose', 'docker', 'dockerfile', 'monitoring', 'ingress', 'service', 'services', 'deployment', 'override', 'in', 'tpl', 'dist', 'package',
]);
const ENV_PARENT = /^(?:envs?|environments?|overlays?|stages?|stacks?|live|clusters?|inventor(?:y|ies)|accounts?|deployments?|targets?|tenants?|regions?|workspaces?)$/i;

const ALIKE = 0.5;

function overlap(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const k of a) if (b.has(k)) shared += 1;
  return shared / Math.min(a.size, b.size);
}

/** The keys a config file holds, two levels deep: enough to see that two files are the same kind of thing. */
function shapeOf(file: DigestFile): Set<string> {
  const p = file.path.toLowerCase();
  const keys = new Set<string>();
  try {
    if (/\.tfvars(?:\.json)?$|\.tf$|\.hcl$/.test(p)) for (const a of readHcl(file.content)) keys.add(a.key);
    else {
      const tree = /\.json$/.test(p) ? readJson(file.content) : /\.toml$/.test(p) ? readToml(file.content) : /\.ya?ml$/.test(p) ? readYaml(file.content) : null;
      if (isRecord(tree)) for (const [k, v] of Object.entries(tree)) {
        keys.add(k);
        if (isRecord(v)) for (const kk of Object.keys(v)) keys.add(`${k}.${kk}`);
      }
      if (!tree) for (const m of file.content.matchAll(/^[ \t]*([A-Za-z_][\w.-]*)\s*[:=]/gm)) keys.add(m[1] ?? '');
    }
  } catch {
    // Unreadable: no shape.
  }
  return keys;
}

const LABELISH = /^[a-z][a-z0-9-]{1,24}$/;

function folderSets(scan: Scan): EnvSet[] {
  const children = new Map<string, Set<string>>();
  const filesIn = new Map<string, Set<string>>();
  const addDir = (dir: string) => {
    const parts = normPath(dir).split('/').filter(Boolean);
    for (let i = 0; i < parts.length; i += 1) {
      const parent = parts.slice(0, i).join('/');
      const set = children.get(parent) ?? new Set<string>();
      set.add(parts[i] ?? '');
      children.set(parent, set);
    }
  };
  for (const d of scan.digest.tree?.tracked_dirs ?? []) addDir(d);
  const paths = [...scan.files.map((f) => normPath(f.path)), ...(scan.digest.env_files ?? []).map((f) => normPath(f.path))];
  for (const p of paths) {
    const dir = dirName(p);
    if (!dir) continue;
    addDir(dir);
    const set = filesIn.get(dir) ?? new Set<string>();
    set.add(baseName(p).toLowerCase());
    filesIn.set(dir, set);
  }
  const out: EnvSet[] = [];
  for (const [parent, names] of children) {
    if (!parent && names.size > 40) continue;
    if (/(?:^|\/)(?:node_modules|vendor|src|test|tests|__tests__|spec|docs|\.github|migrations)(?:\/|$)/.test(parent)) continue;
    const labelled = [...names].filter((n) => scan.tierOfWord(n, true) && (scan.labelFor(n) || !COMMON.has(n.toLowerCase())));
    const knownParent = ENV_PARENT.test(baseName(parent)) || ENV_PARENT.test(baseName(dirName(parent)));
    if (labelled.length === 0 || (labelled.length < 2 && !knownParent)) continue;
    // `app/lib/demo` beside `app/lib/hosted`: parts of a program, whatever they are called.
    if (!knownParent && /(?:^|\/)(?:libs?|pkg|internal|cmd|components|pages|routes|views|controllers|models|hooks|features|modules|api)$/.test(parent)) continue;
    // `src/test` beside `src/main`: folders of a code layout, not environments.
    if (!knownParent && !labelled.some((n) => scan.tierOfWord(n) === 'prod' || scan.tierOfWord(n) === 'staging')) continue;
    const members: EnvMember[] = labelled.map((n) => ({ label: n.toLowerCase(), tier: scan.tierOfWord(n, true), path: parent ? `${parent}/${n}` : n, dir: true }));
    for (const name of names) {
      const lower = name.toLowerCase();
      if (labelled.includes(name) || COMMON.has(lower) || !LABELISH.test(lower)) continue;
      const path = parent ? `${parent}/${name}` : name;
      const mine = filesIn.get(path);
      if (!mine) continue;
      // The same files as a labelled sibling: another environment of the same thing.
      const like = labelled.some((l) => overlap(mine, filesIn.get(parent ? `${parent}/${l}` : l) ?? new Set()) >= ALIKE);
      if (like) members.push({ label: lower, tier: null, path, dir: true });
    }
    out.push({ key: `${parent}/*`, members });
  }
  return out;
}

/** `config/values-prod.yaml` split so that one token can be the environment's name. */
function tokensOf(name: string): Array<{ skeleton: string; label: string }> {
  const out: Array<{ skeleton: string; label: string }> = [];
  const parts = name.split(/([._-])/);
  const words = parts.filter((_, i) => i % 2 === 0);
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i] ?? '';
    if (!word) continue;
    if (i === words.length - 1 && words.length > 1) continue; // the extension
    const copy = [...parts];
    copy[i * 2] = '*';
    out.push({ skeleton: copy.join(''), label: word.toLowerCase() });
  }
  return out;
}

const CONFIG_FILE = /\.(?:ya?ml|json|toml|tfvars|ini|cfg|conf|properties|py|rb|env)$|\.tfvars\.json$/i;

function fileSets(scan: Scan): EnvSet[] {
  const groups = new Map<string, Array<{ label: string; file: DigestFile }>>();
  for (const file of scan.files) {
    const path = normPath(file.path);
    const base = baseName(path);
    // In code only a settings folder names environments: `test-sdk-live.py` is a script about something live, not an environment.
    if (/\.(?:py|rb)$/i.test(base) && !/(?:^|\/)(?:settings|configs?|environments?|deploy)\/[^/]+$/i.test(path)) continue;
    if (!CONFIG_FILE.test(base) || /^\.env/.test(base) || /(?:^|\/)\.github\//.test(path) || /^(?:package|tsconfig|jsconfig)(?:\.|$)/.test(base)) continue;
    for (const { skeleton, label } of tokensOf(base)) {
      const key = `${dirName(path)}/${skeleton}`;
      const list = groups.get(key) ?? [];
      list.push({ label, file });
      groups.set(key, list);
    }
  }
  const out: EnvSet[] = [];
  for (const [key, list] of groups) {
    const labelled = list.filter((m) => scan.tierOfWord(m.label) && (scan.labelFor(m.label) || !COMMON.has(m.label)));
    if (labelled.length === 0) continue;
    const members: EnvMember[] = labelled.map((m) => ({ label: m.label, tier: scan.tierOfWord(m.label), path: normPath(m.file.path), dir: false }));
    const shapes = labelled.map((m) => shapeOf(m.file));
    for (const m of list) {
      if (labelled.includes(m) || COMMON.has(m.label) || !LABELISH.test(m.label)) continue;
      const shape = shapeOf(m.file);
      if (shape.size >= 2 && shapes.some((s) => overlap(shape, s) >= ALIKE)) members.push({ label: m.label, tier: null, path: normPath(m.file.path), dir: false });
    }
    out.push({ key: key.replace(/^\//, ''), members });
  }
  return out;
}

const RUNTIME_KEY = /^(?:NODE_ENV|RAILS_ENV|RACK_ENV|APP_ENV|APP_ENVIRONMENT|ENVIRONMENT|ENV|STAGE|DEPLOY_ENV|DJANGO_ENV|DJANGO_SETTINGS_MODULE|DJANGO_CONFIGURATION|FLASK_ENV|MIX_ENV|VERCEL_ENV|SENTRY_ENVIRONMENT|ASPNETCORE_ENVIRONMENT|SPRING_PROFILES_ACTIVE|NEXT_PUBLIC_APP_ENV|NEXT_PUBLIC_ENV)$/;

function envFileSet(scan: Scan): EnvSet | null {
  const members: EnvMember[] = [];
  const files = [...(scan.digest.env_files ?? [])].filter((f) => f && Array.isArray(f.vars)).sort((a, b) => a.path.localeCompare(b.path));
  for (const file of files) {
    const path = normPath(file.path);
    const base = baseName(path).toLowerCase();
    const kind = envFileKind(path);
    if (kind.template) continue;
    if (kind.tier) {
      members.push({ label: kind.label ?? '', tier: kind.tier, path, dir: false });
      continue;
    }
    const m = /^\.env[._-]([a-z][a-z0-9-]*)$/.exec(base) ?? /^([a-z][a-z0-9-]*)\.env$/.exec(base);
    const label = m?.[1] ?? '';
    if (!label || label === 'local') continue;
    const learned = scan.labelFor(label);
    if (learned) {
      members.push({ label, tier: learned, path, dir: false, ...(learned === 'prod' ? { why: `${path} holds the settings of ${label}, which the documentation describes as the real one.` } : {}) });
      continue;
    }
    if (COMMON.has(label)) continue;
    const remote = file.vars.some((v) => v.shape === 'url' && v.host && !isLocalHost(v.host) && !isServiceHost(v.host));
    const says = file.vars.find((v) => v.shape === 'plain' && RUNTIME_KEY.test(v.key.toUpperCase()) && v.value.toLowerCase().split(/[._-]/).some((w) => tierOfLabel(w) === 'prod'));
    const member: EnvMember = { label, tier: null, path, dir: false };
    if (remote && says) {
      member.tier = 'prod';
      member.why = `${says.key} in ${path} selects the production settings and its addresses are not local.`;
    }
    members.push(member);
  }
  return members.length > 0 ? { key: '.env.*', members } : null;
}

const mentions = (text: string, path: string) => {
  const at = text.indexOf(path);
  if (at < 0) return false;
  const next = text[at + path.length] ?? '';
  return !/[A-Za-z0-9_-]/.test(next);
};

function ciTouches(unit: CiUnit, member: EnvMember): boolean {
  const text = [...unit.run, ...Object.values(unit.with), unit.cwd ?? ''].join('\n');
  if (mentions(text, member.path)) return true;
  // `--stage east`, `STAGE=east`, `terraform workspace select east`
  return new RegExp(`(?:--?(?:stage|env|environment|target|profile|config-env|e|t|s|d)[ =]|=|select\\s+)["']?${member.label.replace(/[^\w-]/g, '')}["']?(?![\\w-])`).test(text);
}

/** Find the sets and settle the members nobody labelled. */
export function findEnvSets(scan: Scan, units: CiUnit[], unitTier: (unit: CiUnit) => Tier | null): EnvSet[] {
  const env = envFileSet(scan);
  const sets = [...folderSets(scan), ...fileSets(scan), ...(env ? [env] : [])];
  sets.sort((a, b) => a.key.localeCompare(b.key));
  for (const set of sets) {
    const open = set.members.filter((m) => m.tier == null);
    if (open.length === 0) continue;
    const hasProd = set.members.some((m) => m.tier === 'prod');
    for (const member of open) {
      const touched = units.filter((u) => ciTouches(u, member));
      const ships = touched.find((u) => unitTier(u) === 'prod' && (u.tags.length > 0 || u.branches.length > 0 || u.onRelease));
      if (ships) {
        member.tier = 'prod';
        const when = ships.tags.length > 0 ? `a push of tag ${ships.tags[0]}` : ships.branches.length > 0 ? `a push to ${ships.branches[0]}` : 'a published release';
        member.why = `${ships.file} ships ${member.path} on ${when}, and nothing marks it as staging or test.`;
      }
    }
    const still = set.members.filter((m) => m.tier == null);
    if (still.length === 0) continue;
    const others = set.members.filter((m) => m.tier && m.tier !== 'prod');
    if (!hasProd && !set.members.some((m) => m.tier === 'prod') && still.length === 1 && others.length >= 1) {
      const only = still[0];
      if (only) {
        only.tier = 'prod';
        only.why = `Its only siblings are ${others.map((o) => o.label).slice(0, 4).join(', ')}, so ${only.label} is the one that is not a test or staging copy.`;
        scan.ask(`${only.path} is not labelled. It is treated as production because its siblings are ${others.map((o) => o.label).slice(0, 4).join(', ')}.`);
      }
    } else if (!hasProd) {
      scan.ask(`${set.key.replace(/\/\*$/, '')} holds ${still.map((m) => m.label).slice(0, 6).join(', ')} and nothing says which of them is production.`);
    }
  }
  return sets;
}

/** The set member a path belongs to, the deepest first. */
export function memberOf(sets: EnvSet[], path: string): { set: EnvSet; member: EnvMember } | null {
  const p = normPath(path);
  let best: { set: EnvSet; member: EnvMember } | null = null;
  for (const set of sets) for (const member of set.members) {
    if (p !== member.path && !(member.dir && p.startsWith(`${member.path}/`))) continue;
    if (!best || member.path.length > best.member.path.length) best = { set, member };
  }
  return best;
}
