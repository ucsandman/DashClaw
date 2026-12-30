// Deploys nobody typed a command for. Vercel, Netlify, Render, Railway,
// Amplify and others watch the repository and ship the production branch when it
// moves; Argo CD and Flux do the same from inside the cluster. The only trace is
// a platform file, or a sentence in the documentation.

import type { DigestFile, Evidence } from '../types';
import type { CiUnit } from './ci';
import { asArray, asString, dig, isRecord, readJson, readToml, readYaml, readYamlAll } from './formats';
import type { Tier } from './labels';
import { leaning } from './prose';
import { evidence, normPath, type Scan } from './scan';

interface Platform {
  name: string;
  files: RegExp;
  /** Words in a pipeline that show the pipeline does the deploy instead. */
  pipeline: RegExp;
  /** Reads the file: which branch ships, or false when Git deploys are switched off. Undefined: not this platform's file. */
  branch: (file: DigestFile) => string | null | false | undefined;
}

const PLATFORMS: Platform[] = [
  {
    name: 'Vercel', files: /(?:^|\/)(?:vercel\.json|now\.json|vercel\.ts|\.vercel\/project\.json)$/, pipeline: /\bvercel\b/i,
    branch(file) {
      const doc = readJson(file.content);
      const enabled = dig(doc, 'git', 'deploymentEnabled');
      if (enabled === false || dig(doc, 'github', 'enabled') === false) return false;
      if (isRecord(enabled) && (enabled.main === false || enabled.master === false)) return false;
      return null;
    },
  },
  {
    name: 'Netlify', files: /(?:^|\/)netlify\.toml$/, pipeline: /\bnetlify\b/i,
    branch: (file) => (/^[ \t]*ignore\s*=\s*["'](?:exit 0|true)["']/m.test(file.content) ? false : null),
  },
  {
    name: 'Render', files: /(?:^|\/)render\.ya?ml$/, pipeline: /render\.com|\brender\s+deploys\b|RENDER_DEPLOY/i,
    branch(file) {
      const services = asArray(dig(readYaml(file.content), 'services')).filter(isRecord);
      if (services.length > 0 && services.every((s) => s.autoDeploy === false || s.autoDeployTrigger === 'off')) return false;
      return services.map((s) => asString(s.branch)).find(Boolean) ?? null;
    },
  },
  { name: 'Railway', files: /(?:^|\/)railway\.(?:json|toml)$/, pipeline: /\brailway\b/i, branch: () => null },
  { name: 'AWS Amplify', files: /(?:^|\/)amplify\.ya?ml$/, pipeline: /amplify|\bampx\b/i, branch: () => null },
  { name: 'Firebase App Hosting', files: /(?:^|\/)apphosting\.ya?ml$/, pipeline: /apphosting/i, branch: () => null },
  {
    name: 'DigitalOcean App Platform', files: /(?:^|\/)\.do\/app\.ya?ml$/, pipeline: /doctl|digitalocean\/app_action/i,
    branch(file) {
      const doc = readYaml(file.content);
      const parts = ['services', 'static_sites', 'workers', 'jobs', 'functions'].flatMap((k) => asArray(dig(doc, k))).filter(isRecord);
      const sources = parts.flatMap((p) => [p.github, p.gitlab, p.git]).filter(isRecord);
      if (sources.length > 0 && !sources.some((s) => s.deploy_on_push === true)) return false;
      return sources.map((s) => asString(s.branch)).find(Boolean) ?? null;
    },
  },
  { name: 'Zeabur', files: /(?:^|\/)zeabur\.(?:json|toml)$/, pipeline: /zeabur/i, branch: () => null },
  { name: 'Platform.sh', files: /(?:^|\/)(?:\.platform\.app\.ya?ml|\.upsun\/config\.ya?ml)$/, pipeline: /platformsh|upsun/i, branch: () => null },
  { name: 'Cloudflare Pages', files: /(?:^|\/)wrangler\.(?:toml|jsonc?)$/, pipeline: /wrangler|cloudflare\/(?:pages|wrangler)-action/i, branch: (file) => (/pages_build_output_dir/.test(file.content) ? null : undefined) },
  {
    name: 'Argo CD', files: /\.ya?ml$/, pipeline: /argocd\s+app\s+sync/,
    branch(file) {
      if (!/argoproj\.io\/v1alpha1/.test(file.content) || !/kind:\s*Application(?:Set)?\b/.test(file.content)) return undefined;
      if (!/^[ \t]*automated\s*:/m.test(file.content)) return false;
      for (const doc of readYamlAll(file.content)) {
        const rev = asString(dig(doc, 'spec', 'source', 'targetRevision')) ?? asString(dig(doc, 'spec', 'template', 'spec', 'source', 'targetRevision'));
        if (rev && rev !== 'HEAD' && !rev.includes('{{')) return /^[\w./-]+$/.test(rev) && !/^v?\d/.test(rev) ? rev : false;
      }
      return null;
    },
  },
  {
    name: 'Flux', files: /\.ya?ml$/, pipeline: /flux\s+reconcile/,
    branch(file) {
      if (!/source\.toolkit\.fluxcd\.io/.test(file.content) || !/kind:\s*GitRepository\b/.test(file.content)) return undefined;
      for (const doc of readYamlAll(file.content)) {
        const b = asString(dig(doc, 'spec', 'ref', 'branch'));
        if (b) return b;
      }
      return null;
    },
  },
];

const MOVE = String.raw`(?:merg\w*|push\w*|commit\w*|land(?:s|ed|ing)?)`;
const SHIPS = String.raw`(?:auto[- ]?)?(?:deploy(?:s|ed|ment)?|ships?|goes? live|go(?:es)? to production|releases?|publish(?:es|ed)?|rolls? out|roll out)`;
const SAYS_DEPLOY = [
  new RegExp(String.raw`\b${MOVE}\b[^.\n]{0,60}?(?:to|into|on|in)\s+(?:the\s+)?[\x60*"']*([\w./-]+)[\x60*"']*(?:\s+branch)?[^.\n]{0,90}?\b${SHIPS}\b`, 'i'),
  new RegExp(String.raw`[\x60*"']([\w./-]+)[\x60*"']*(?:\s+branch)?\s+(?:is\s+)?(?:auto(?:matically)?[- ]?)?(?:deployed|deploys|ships)\b`, 'i'),
  new RegExp(String.raw`\b(?:deploys?|ships?|releases?|deployed)\b[^.\n]{0,60}?\b(?:from|on|when|whenever|after)\b[^.\n]{0,40}?[\x60*"']*\b(main|master|trunk|production|release|live|stable)\b`, 'i'),
  // `Vercel deploys main to production`, `Render ships the default branch`
  /\b(?:deploys|ships|publishes|releases|rolls out|serves)\s+(?:the\s+)?[`*"']*(main|master|trunk|production|release|live|stable|default)\b[`*"']*(?=\s|[.,;]|$)/i,
];
const ON_PUSH = /\b(?:on|with|after|at|for)\s+(?:every|each|any|a)\s+(?:push|merge|commit)\b/i;
/** A line that says when, but not "deploy": "`main` goes to r1 on every push", "pipeline, on every push to `release` | customers". */
const SAYS_MOVES = [
  /[`*"']([\w./-]+)[`*"']*(?:\s+branch)?\s+(?:goes|gets|is|lands|rolls|runs|updates|feeds|reaches|becomes|ends up)\b[^.\n]{0,90}/i,
  /\b(?:push|merge|commit)(?:es|s)?\s+(?:to|into|on)\s+(?:the\s+)?[`*"']*([\w./-]+)[`*"']*/i,
];

const DENIES = /\b(?:not|never|no longer|doesn't|does not|don't|won't|without|disabled?|instead of|rather than)\b/i;
const NOT_PROD = /\b(?:staging|preview|sandbox|test(?:ing)? (?:env|site|server|cluster)|dev(?:elopment)? (?:env|site|server|cluster)|docs? site|storybook)\b/i;

export interface GitDeploy { branch: string; evidence: Evidence }

/** The side a line is about: by its words, else by the names in it. */
function sideOfLine(scan: Scan, line: string): Tier | null {
  const said = leaning(line);
  if (said) return said;
  const sides = new Set<Tier>();
  for (const m of line.matchAll(/[`*"']*([A-Za-z][\w.-]{1,80})[`*"']*/g)) {
    const word = (m[1] ?? '').toLowerCase().replace(/\.$/, '');
    const t = scan.said.get(word)?.tier ?? scan.labels.get(word) ?? null;
    if (t) sides.add(t);
  }
  return sides.size === 1 ? [...sides][0] ?? null : null;
}

/** Branches the documentation says ship when they move. */
function fromDocs(scan: Scan): GitDeploy[] {
  const known = new Set((scan.digest.git?.branches ?? []).map((b) => b.toLowerCase()));
  const def = scan.digest.git?.default_branch ?? null;
  if (def) known.add(def.toLowerCase());
  const out: GitDeploy[] = [];
  for (const file of scan.match(/(?:^|\/)[^/]*\.(?:md|rst|txt|mdx)$/i)) {
    if (/(?:^|\/)(?:CHANGELOG|HISTORY|LICENSE)/i.test(file.path)) continue;
    scan.lines(file).forEach((line, i) => {
      if (line.length > 500) return;
      for (const re of SAYS_DEPLOY) {
        const m = re.exec(line);
        const name = m?.[1]?.replace(/[.,]$/, '') ?? '';
        const branch = /^default$/i.test(name) && def ? def : name;
        if (!m || !(known.has(branch.toLowerCase()) || /^(?:main|master|trunk|production|release|live)$/.test(branch))) continue;
        if (DENIES.test(m[0]) || (NOT_PROD.test(line) && !/\bproduction|live\b/i.test(line))) continue;
        // `main` in a repository whose default branch is called something else.
        if (/^(?:main|master|trunk)$/.test(branch) && def && !known.has(branch)) continue;
        if (!out.some((o) => o.branch === branch)) out.push({ branch, evidence: evidence(normPath(file.path), `The documentation says a push to ${branch} ships.`, i + 1) });
      }
      if (!ON_PUSH.test(line) || DENIES.test(line) || sideOfLine(scan, line) !== 'prod') return;
      for (const re of SAYS_MOVES) {
        const branch = re.exec(line)?.[1]?.replace(/[.,]$/, '') ?? '';
        if (!known.has(branch.toLowerCase()) || out.some((o) => o.branch === branch)) continue;
        out.push({ branch, evidence: evidence(normPath(file.path), `The documentation says a push to ${branch} reaches production.`, i + 1) });
      }
    });
  }
  return out;
}

/**
 * Branches a push to which ships with no workflow in the repository doing it.
 * `shipping` holds the branches CI already ships.
 */
export function gitDeploys(scan: Scan, units: CiUnit[], shipping: ReadonlySet<string>): GitDeploy[] {
  const def = scan.digest.git?.default_branch ?? null;
  const out = fromDocs(scan).filter((d) => !shipping.has(d.branch));
  const text = units.map((u) => [...u.run, u.uses ?? '', ...Object.values(u.with)].join('\n')).join('\n');
  for (const platform of PLATFORMS) {
    if (platform.pipeline.test(text)) continue;
    for (const file of scan.match(platform.files)) {
      const says = platform.branch(file);
      if (says === undefined) continue;
      if (says === false) break;
      const branch = says ?? def;
      if (!branch || shipping.has(branch) || out.some((o) => o.branch === branch)) break;
      const path = normPath(file.path);
      out.push({ branch, evidence: evidence(path, `${platform.name} deploys this repository, and no workflow here does it, so a push to ${branch} ships.`) });
      if (!says) scan.ask(`${path} says this repository runs on ${platform.name}, and no workflow deploys it. A push to ${branch} is treated as a production deploy. Is that how it ships?`);
      break;
    }
  }
  return out;
}

// ── remotes that deploy ─────────────────────────────────────────────────────

const FORGE = /(?:^|[@/.])(?:github\.com|gitlab\.[\w.-]+|bitbucket\.org|codeberg\.org|dev\.azure\.com|ssh\.dev\.azure\.com|visualstudio\.com|sr\.ht|gitea\.[\w.-]+|git\.[\w.-]+|gerrit\.[\w.-]+|source\.developers\.google\.com|git-codecommit\.[\w.-]+|huggingface\.co|sourceforge\.net|savannah\.[\w.]+)(?=[/:]|$)/i;
const PUSH_TO_DEPLOY: Array<[RegExp, string]> = [
  [/git\.heroku\.com|heroku\.com:/, 'Heroku'], [/gigalixir\.com/, 'Gigalixir'], [/clever-cloud\.com/, 'Clever Cloud'], [/scalingo\.com/, 'Scalingo'],
  [/scm\.azurewebsites\.net/, 'Azure App Service'], [/platform\.sh|upsun\.com/, 'Platform.sh'], [/aptible\.in/, 'Aptible'], [/^dokku@/, 'Dokku'], [/wpengine\.com/, 'WP Engine'],
  [/pantheon\.io|drush\.in/, 'Pantheon'], [/acquia\.com/, 'Acquia'], [/kinsta/, 'Kinsta'],
];

/** Git remotes that run what is pushed to them. */
export function scanRemotes(scan: Scan, tierOf: (name: string) => 'prod' | 'staging' | 'dev' | null): void {
  for (const r of scan.digest.git?.remotes ?? []) {
    const url = r.url.replace(/^[a-z+]+:\/\//i, '');
    const platform = PUSH_TO_DEPLOY.find(([re]) => re.test(url))?.[1] ?? null;
    if (platform === 'Heroku') continue; // read with the Heroku app it names
    if (!platform) {
      // A server of one's own with a bare repository and a post-receive hook.
      if (FORGE.test(url) || /^(?:origin|upstream|fork|github|gitlab|mirror|backup)$/i.test(r.name) || !/^(?:[\w.-]+@)?[\w-]+(?:\.[\w-]+)+[:/]/.test(url) || !tierOf(r.name)) continue;
    }
    // `git.gigalixir.com/acme-try.git`: the app in the address, by what the documentation says of it.
    const app = /([\w.-]+?)(?:\.git)?\/?$/.exec(url)?.[1]?.toLowerCase() ?? '';
    const tier = tierOf(r.name) ?? scan.labelFor(r.name) ?? scan.said.get(app)?.tier ?? scan.tierInName(app) ?? 'prod';
    scan.note('remote', r.name, tier, '.git/config', `Pushing to ${r.name} deploys on ${platform ?? 'that server'}.`, { family: 'deploy-remote' });
  }
}
