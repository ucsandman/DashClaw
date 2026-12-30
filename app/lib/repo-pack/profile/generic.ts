// Every configuration file no platform reader claims. A setting's key says what
// kind of thing it names; the section, the file name or the block around it says
// which environment. What carries no environment word at all is still recorded:
// a repository with one environment never writes "production" next to it.

import type { DigestFile } from '../types';
import { languageOf, settingsIn, tierOfBlocks } from './assign';
import { memberOf, type EnvSet } from './environments';
import { leaves, readJson, readToml, readYamlAll } from './formats';
import { labelInName, tierOfLabel, type Tier } from './labels';
import { baseName, normPath, type Scan } from './scan';
import { typedNames, type Typed } from './typing';

const SKIP = /(?:^|\/)(?:\.github|\.circleci|\.buildkite|node_modules|vendor|docs?|examples?|samples?|fixtures?|__tests__|tests?|spec|testdata|locales?|i18n|migrations?|charts?\/[^/]+\/templates)\/|(?:^|\/)(?:package(?:-lock)?\.json|tsconfig[\w.-]*\.json|jsconfig\.json|composer\.json|\.gitlab-ci\.ya?ml|azure-pipelines[\w.-]*\.ya?ml|bitbucket-pipelines\.ya?ml|cloudbuild[\w.-]*\.(?:ya?ml|json)|buildspec[\w.-]*\.ya?ml|\.travis\.yml|\.drone\.yml|\.woodpecker[\w.-]*\.ya?ml|(?:docker-)?compose[\w.-]*\.ya?ml|chart\.ya?ml|pyproject\.toml|cargo\.toml|setup\.cfg|tox\.ini|turbo\.json|nx\.json|lerna\.json|pnpm-workspace\.yaml|renovate\.json|dependabot\.ya?ml|openapi[\w.-]*|\.pre-commit-config\.yaml|mkdocs\.ya?ml|jenkinsfile[\w.-]*|go\.mod|readme[\w.-]*)$/i;
// Read by their own platform reader, which knows more than a key name says.
const CLAIMED = /(?:^|\/)(?:fly[\w.-]*\.toml|vercel\.json|netlify\.toml|wrangler\.(?:toml|jsonc?)|render\.ya?ml|\.firebaserc|firebase\.json|serverless[\w.-]*\.(?:ya?ml|json)|samconfig\.(?:toml|ya?ml)|eas\.json|kustomization\.ya?ml|dbt_project\.yml|profiles\.ya?ml|taskfile[\w.-]*\.ya?ml|supabase\/config\.toml|pulumi[\w.-]*\.ya?ml)$|(?:^|\/)config\/(?:deploy[\w.-]*|database|mongoid|cable|redis)\.ya?ml$/i;
const EXAMPLE = /(?:^|[._/-])(?:examples?|samples?|template|tpl|dist|schema)(?:$|[._/-])/i;

/** Environment a file is for, by the set it belongs to or a word in its name. */
export function tierOfFile(scan: Scan, sets: EnvSet[], path: string): Tier | null {
  const hit = memberOf(sets, path);
  if (hit) return hit.member.tier;
  const base = baseName(path).toLowerCase().replace(/\.[a-z0-9]+$/, '');
  for (const word of base.split(/[._-]+/).reverse()) {
    const t = tierOfLabel(word) ?? scan.labelFor(word);
    if (t) return t;
  }
  for (const dir of path.toLowerCase().split('/').slice(0, -1).reverse()) {
    const t = tierOfLabel(dir) ?? scan.labelFor(dir);
    if (t) return t;
  }
  return null;
}

/** Tier the sections above a leaf give it: `environments.prod.host`, `production: { db }`. */
function tierOfPath(scan: Scan, path: string[]): Tier | null {
  for (const raw of [...path].reverse()) {
    const key = raw.toLowerCase();
    const t = tierOfLabel(key) ?? scan.labelFor(key) ?? labelInName(key)?.tier ?? null;
    if (t) return t;
  }
  return null;
}

const RUNS_ELSEWHERE = /(?:^|[/._-])(?:stack|swarm|k8s|kube|kubernetes|manifests?|deploy(?:ment)?|nomad|charts?|helm|infra|ops)(?:[/._-]|$)/i;

// Keys whose address is as likely a partner's as one's own.
const ANY_SERVICE = /url|endpoint|origin|address|base/i;

function note(scan: Scan, typed: Typed[], key: string, tier: Tier | null, path: string, line: number | undefined, ships: boolean): void {
  for (const t of typed) {
    // `mongodb://mongo/lanes` in a stack file is the database beside the app, wherever the stack runs.
    const own = t.local && !(t.service && RUNS_ELSEWHERE.test(path)) ? 'dev' as const : tier;
    scan.note(t.kind, t.value, own, path, `${key} in ${baseName(path)}.`, {
      line, family: `cfg:${path}:${t.kind}`, ships: ships && own == null,
      ...(t.kind === 'host' && ANY_SERVICE.test(key) && !t.data ? { guest: true } : {}),
    });
  }
}

function iniLeaves(text: string): Array<{ path: string[]; key: string; value: string }> {
  const out: Array<{ path: string[]; key: string; value: string }> = [];
  let section: string[] = [];
  for (const raw of text.split(/\r?\n/).slice(0, 3000)) {
    const line = raw.trim();
    if (!line || /^[#;!]/.test(line)) continue;
    const head = /^\[([^\]]+)\]$/.exec(line);
    if (head) { section = (head[1] ?? '').split(/[.:\s"]+/).filter(Boolean); continue; }
    const m = /^([\w.\-/ ]+?)\s*[=:]\s*(.+)$/.exec(line);
    if (m) {
      const parts = (m[1] ?? '').trim().split('.');
      out.push({ path: [...section, ...parts.slice(0, -1)], key: (m[1] ?? '').trim(), value: (m[2] ?? '').trim().replace(/^["']|["']$/g, '') });
    }
  }
  return out;
}

function readData(scan: Scan, sets: EnvSet[], file: DigestFile, path: string): void {
  const fileTier = tierOfFile(scan, sets, path);
  const plain = /\.(?:ini|cfg|conf|properties)$/i.test(path);
  const found = plain
    ? iniLeaves(file.content)
    : (/\.jsonc?$/i.test(path) ? [readJson(file.content)] : /\.toml$/i.test(path) ? [readToml(file.content)] : readYamlAll(file.content))
      .flatMap((doc) => leaves(doc).map((l) => ({ path: l.path.map(String).slice(0, -1), key: l.key, value: l.value })));
  for (const leaf of found.slice(0, 2000)) {
    // `ConnectionStrings: { Default: "Host=…" }`: the section says what the value is.
    const typed = typedNames(leaf.key, leaf.value);
    if (typed.length === 0) continue;
    note(scan, typed, leaf.key, tierOfPath(scan, leaf.path) ?? fileTier, path, scan.lineOf(file, leaf.key.split('.').pop() ?? '', leaf.value), true);
  }
}

function readCode(scan: Scan, sets: EnvSet[], file: DigestFile, path: string, lang: 'py' | 'end' | 'brace'): void {
  const fileTier = tierOfFile(scan, sets, path);
  for (const s of settingsIn(file.content, lang)) {
    const typed = typedNames(s.key, s.value);
    if (typed.length === 0) continue;
    note(scan, typed, s.key, tierOfBlocks(s.blocks, (w) => scan.labelFor(w)) ?? fileTier, path, s.line, true);
  }
}

/** Read every file that no other reader knows the format of. */
export function scanGeneric(scan: Scan, sets: EnvSet[]): void {
  for (const file of scan.files) {
    const path = normPath(file.path);
    if (SKIP.test(path) || CLAIMED.test(path) || EXAMPLE.test(path) || file.content.length > 400_000) continue;
    try {
      const lang = languageOf(path);
      if (lang) readCode(scan, sets, file, path, lang);
      else if (/\.(?:ya?ml|jsonc?|toml|ini|cfg|conf|properties)$/i.test(path)) {
        // Kubernetes and Terraform files are read with their own rules.
        if (/^[ \t]*apiVersion\s*:/m.test(file.content) && /^[ \t]*kind\s*:/m.test(file.content)) continue;
        readData(scan, sets, file, path);
      }
    } catch {
      // One unreadable file must not cost the rest of the profile.
    }
  }
}
