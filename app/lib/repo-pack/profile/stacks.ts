// What the platforms themselves are known to do, whichever repository uses
// them: the files that show a stack is in use and the commands that ship with
// it. That a stack is in use says nothing about which environment its tools
// land on when a command names none; context.ts holds what proves that.

import type { DigestFile, Evidence, ProfileCommand } from '../types';
import { asString, dig, isRecord, readJson, readToml } from './formats';
import { baseName, evidence, normPath, type Scan } from './scan';

export interface Stack {
  /** Plain name, for the evidence sentence. */
  name: string;
  /** Files whose presence shows the stack is in use. */
  path?: RegExp;
  /** What such a file, or any manifest, script or pipeline, says about it. With `path`, both must hold. */
  text?: RegExp;
  /** Programs whose use in a script, a pipeline or a runbook shows it too. */
  tools?: string[];
  /** Commands that ship, whatever they name. */
  ships?: string[];
  /** Commands that say production themselves (`convex run --prod`). Never a bare tool: see context.ts for what proves a default. */
  open?: string[];
}

const PIPELINE = /(?:^|\/)(?:\.github\/|\.gitlab-ci|\.gitlab\/|\.circleci\/|\.buildkite\/|\.woodpecker|\.drone|\.travis|azure-pipelines|bitbucket-pipelines|cloudbuild|buildspec|jenkinsfile)/i;

export const STACKS: Stack[] = [
  // ── application platforms ──
  { name: 'Fly.io', path: /(?:^|\/)fly(?:[._-][\w-]+)*\.toml$/, tools: ['fly'], ships: ['fly deploy'] },
  { name: 'Heroku', path: /(?:^|\/)(?:heroku\.yml|app\.json)$/, text: /"(?:formation|addons|buildpacks|dynos)"|^[ \t]*(?:build|run|release)\s*:/m, tools: ['heroku'], ships: ['heroku pipelines:promote', 'heroku releases:rollback', 'heroku container:release'] },
  { name: 'Render', path: /(?:^|\/)render\.ya?ml$/, tools: ['render'], ships: ['render deploys create'] },
  { name: 'Railway', path: /(?:^|\/)railway\.(?:json|toml)$/, tools: ['railway'], ships: ['railway up', 'railway redeploy'] },
  { name: 'Google App Engine', path: /(?:^|\/)app\.ya?ml$/, text: /^[ \t]*runtime\s*:/m, ships: ['gcloud app deploy', 'gcloud app services set-traffic'] },
  { name: 'Google Cloud Run', text: /\bgcloud\s+(?:beta\s+)?run\s+deploy\b|google-github-actions\/deploy-cloudrun|\.run\.app\b|google_cloud_run(?:_v2)?_service|serving\.knative\.dev/, ships: ['gcloud run deploy', 'gcloud run services update-traffic'] },
  { name: 'Google Cloud Functions', text: /\bgcloud\s+(?:beta\s+)?functions\s+deploy\b|google_cloudfunctions|deploy-cloud-functions/, ships: ['gcloud functions deploy'] },
  { name: 'Google Cloud Build', path: /(?:^|\/)cloudbuild(?:[._-][\w-]+)*\.(?:ya?ml|json)$/, ships: ['gcloud builds submit', 'gcloud builds triggers run'] },
  { name: 'Firebase', path: /(?:^|\/)(?:firebase\.json|\.firebaserc|apphosting\.ya?ml)$/, tools: ['firebase'], ships: ['firebase deploy', 'firebase hosting:channel:deploy live', 'firebase hosting:clone'] },
  { name: 'Azure', path: /(?:^|\/)(?:azure\.ya?ml|azure-pipelines[\w.-]*\.ya?ml|host\.json|staticwebapp\.config\.json)$|\.bicep(?:param)?$/, tools: ['az', 'azd', 'func', 'swa'], ships: ['az webapp deploy', 'az webapp up', 'az webapp deployment', 'az functionapp deployment', 'az functionapp deploy', 'az containerapp update', 'az containerapp up', 'func azure functionapp publish', 'azd deploy', 'azd up', 'swa deploy'] },
  { name: 'Azure', text: /azure\/(?:login|webapps-deploy|functions-action|container-apps-deploy|k8s-deploy|static-web-apps-deploy)|\bazurerm\b|\.azurewebsites\.net|\.azurecr\.io|\.azurecontainerapps\.io/i, ships: ['az webapp deploy', 'az functionapp deployment', 'az containerapp update', 'azd deploy', 'azd up'] },
  { name: 'DigitalOcean', path: /(?:^|\/)\.do\/(?:app|deploy\.template)\.ya?ml$/, ships: ['doctl apps create-deployment', 'doctl apps update'] },
  { name: 'DigitalOcean', text: /digitalocean\/(?:action-doctl|app_action)|provider\s+"digitalocean"|digitalocean\/digitalocean|\.ondigitalocean\.(?:app|com)/, tools: ['doctl'] },
  { name: 'Cloudflare', path: /(?:^|\/)wrangler\.(?:toml|jsonc?)$/, tools: ['wrangler'], ships: ['wrangler deploy', 'wrangler publish', 'wrangler pages deploy', 'wrangler rollback', 'wrangler versions deploy'] },
  { name: 'Gigalixir', text: /\bgigalixir\b/, tools: ['gigalixir'], ships: ['git push gigalixir'] },
  { name: 'Dokku', text: /\bdokku\b/, tools: ['dokku'], ships: ['git push dokku'] },
  { name: 'Scalingo', path: /(?:^|\/)scalingo\.json$/, tools: ['scalingo'], ships: ['scalingo deploy'] },
  { name: 'Clever Cloud', path: /(?:^|\/)(?:\.clever\.json|clevercloud\/)/, tools: ['clever'], ships: ['clever deploy', 'clever restart'] },
  { name: 'Koyeb', path: /(?:^|\/)koyeb\.ya?ml$/, tools: ['koyeb'], ships: ['koyeb services redeploy', 'koyeb deploy'] },
  { name: 'Northflank', tools: ['northflank'] },
  { name: 'Convox', path: /(?:^|\/)convox\.yml$/, tools: ['convox'], ships: ['convox deploy', 'convox releases promote'] },
  { name: 'Porter', path: /(?:^|\/)porter\.ya?ml$/, tools: ['porter'], ships: ['porter apply', 'porter app update'] },
  { name: 'Platform.sh', path: /(?:^|\/)(?:\.platform\.app\.ya?ml|\.platform\/|\.upsun\/)/, tools: ['platform', 'upsun'], ships: ['platform push', 'platform deploy', 'upsun push', 'upsun deploy'] },
  { name: 'Aptible', tools: ['aptible'], ships: ['aptible deploy'] },
  { name: 'Deno Deploy', text: /\bdeployctl\b|denoland\/deployctl|\bdeno\s+deploy\b/, ships: ['deployctl deploy', 'deno deploy'] },
  { name: 'Modal', text: /\bmodal\s+deploy\b|^[ \t]*modal[>=~ ]|^[ \t]*import modal\b/m, ships: ['modal deploy'] },
  { name: 'Shuttle', path: /(?:^|\/)Shuttle\.toml$/i, tools: ['shuttle'], ships: ['shuttle deploy', 'cargo shuttle deploy'] },

  // ── AWS ──
  { name: 'AWS', text: /aws-actions\/|provider\s+"aws"|hashicorp\/aws|\.dkr\.ecr\.|arn:aws[\w-]*:|\bAWS::[A-Z]\w+::|\.amazonaws\.com|@aws-sdk\/|"aws-sdk"|\bboto3\b|circleci\/aws-|\baws-(?:ecs|eks|ecr|s3|lambda)\/|aws-sdk-(?:go|s3|core|rails)|software\.amazon\.awssdk|AWSSDK\./, tools: ['aws'] },
  { name: 'Elastic Beanstalk', path: /(?:^|\/)(?:\.elasticbeanstalk\/|\.ebextensions\/|dockerrun\.aws\.json$)/i, tools: ['eb'], ships: ['eb deploy', 'eb swap', 'eb terminate'] },
  { name: 'AWS Copilot', path: /(?:^|\/)copilot\/(?:\.workspace$|[^/]+\/manifest\.ya?ml$|environments\/)/, tools: ['copilot'], ships: ['copilot deploy', 'copilot svc deploy', 'copilot job deploy', 'copilot env deploy'] },
  { name: 'AWS CDK', path: /(?:^|\/)cdk\.json$/, tools: ['cdk'], ships: ['cdk deploy', 'cdk destroy'] },
  { name: 'AWS SAM', path: /(?:^|\/)samconfig\.(?:toml|ya?ml)$/, tools: ['sam'], ships: ['sam deploy', 'sam sync', 'sam delete'] },
  { name: 'AWS SAM', path: /(?:^|\/)template\.ya?ml$/, text: /AWS::Serverless/, ships: ['sam deploy', 'sam sync', 'sam delete'] },
  { name: 'Serverless Framework', path: /(?:^|\/)serverless(?:[._-][\w-]+)*\.(?:ya?ml|json|ts|js)$/, tools: ['serverless'], ships: ['serverless deploy', 'serverless remove', 'serverless rollback'] },
  { name: 'SST', path: /(?:^|\/)sst\.config\.(?:ts|js|mjs)$/, tools: ['sst'], ships: ['sst deploy', 'sst remove'] },
  { name: 'Chalice', path: /(?:^|\/)\.chalice\/config\.json$/, tools: ['chalice'], ships: ['chalice deploy', 'chalice delete'] },
  { name: 'Zappa', path: /(?:^|\/)zappa_settings\.(?:json|toml|ya?ml)$/, tools: ['zappa'], ships: ['zappa deploy', 'zappa update', 'zappa undeploy', 'zappa rollback'] },
  { name: 'AWS Amplify', path: /(?:^|\/)(?:amplify\.ya?ml$|amplify\/(?:backend|team-provider-info))/, tools: ['amplify', 'ampx'], ships: ['amplify push', 'amplify publish', 'amplify delete', 'ampx pipeline-deploy'] },
  { name: 'AWS CodeDeploy', path: /(?:^|\/)(?:appspec|buildspec)(?:[._-][\w-]+)*\.ya?ml$/, ships: ['aws deploy create-deployment', 'aws codepipeline start-pipeline-execution', 'aws codebuild start-build'] },
  { name: 'Laravel Vapor', path: /(?:^|\/)vapor\.ya?ml$/, tools: ['vapor'], ships: ['vapor deploy', 'vapor redeploy', 'vapor rollback'] },

  // ── servers ──
  { name: 'Kamal', path: /(?:^|\/)config\/deploy(?:\.[\w-]+)?\.ya?ml$/, text: /^[ \t]*(?:service|servers|image)\s*:/m, tools: ['kamal'], ships: ['kamal deploy', 'kamal redeploy', 'kamal rollback', 'kamal setup', 'kamal remove'] },
  { name: 'Capistrano', path: /(?:^|\/)(?:capfile|config\/deploy\.rb)$/i, tools: ['cap'], ships: ['cap deploy', 'cap production deploy'] },
  { name: 'Mina', path: /(?:^|\/)config\/deploy\.rb$/, text: /mina\//, ships: ['mina deploy'] },
  { name: 'Deployer', path: /(?:^|\/)deploy\.(?:php|ya?ml)$/, text: /deployer|namespace Deployer|recipe\//i, ships: ['dep deploy', 'dep rollback'] },
  { name: 'Laravel Envoy', path: /(?:^|\/)Envoy\.blade\.php$/i, ships: ['envoy run'] },
  { name: 'Laravel Forge', text: /forge\.laravel\.com|laravel\/forge|\bforge\s+(?:deploy|command)\b/i, ships: ['forge deploy'] },
  { name: 'Ansible', path: /(?:^|\/)(?:ansible\.cfg|inventor(?:y|ies)(?:\/|\.|$)|playbooks?\/|site\.ya?ml$)/, tools: ['ansible'] },
  { name: 'Docker Swarm', text: /\bdocker\s+stack\s+deploy\b/, ships: ['docker stack deploy'] },
  { name: 'Nomad', path: /\.nomad(?:\.hcl)?$/, tools: ['nomad'], ships: ['nomad job run', 'nomad run'] },

  // ── Kubernetes ──
  { name: 'Kubernetes', path: /\.ya?ml$/, text: /^apiVersion:\s*(?:apps|batch|networking\.k8s\.io|autoscaling|argoproj\.io|kustomize\.|helm\.|v1\s*$)/m, tools: ['kubectl', 'helm', 'kustomize', 'helmfile'] },
  { name: 'Helm', path: /(?:^|\/)(?:chart\.ya?ml|helmfile(?:\.d\/|\.ya?ml))/i },
  { name: 'Argo CD', text: /argoproj\.io\/v1alpha1/, tools: ['argocd'], ships: ['argocd app sync', 'argocd app rollback'] },
  { name: 'Argo Rollouts', text: /kind:\s*Rollout\b/, ships: ['kubectl argo rollouts promote'] },
  { name: 'Flux', text: /toolkit\.fluxcd\.io/, tools: ['flux'] },
  { name: 'Skaffold', path: /(?:^|\/)skaffold\.ya?ml$/, ships: ['skaffold run', 'skaffold deploy', 'skaffold delete'] },

  // ── infrastructure as code ──
  { name: 'Terraform', path: /\.(?:tf|tofu)$/, tools: ['terraform'] },
  { name: 'Terragrunt', path: /(?:^|\/)terragrunt\.hcl$/ },
  { name: 'Pulumi', path: /(?:^|\/)Pulumi(?:\.[\w-]+)?\.ya?ml$/i, tools: ['pulumi'] },

  // ── hosted databases and back ends ──
  { name: 'Neon', text: /@neondatabase\/|\.neon\.tech\b/, tools: ['neonctl', 'neon'] },
  { name: 'PlanetScale', text: /@planetscale\/database|\.psdb\.cloud\b/, tools: ['pscale'] },
  { name: 'Turso', text: /@libsql\/client|\.turso\.io\b/, tools: ['turso'] },
  { name: 'MongoDB Atlas', text: /mongodb\+srv:\/\/|\.mongodb\.net\b/, tools: ['atlas'] },
  { name: 'Convex', path: /(?:^|\/)(?:convex\.json$|convex\/)/, ships: ['convex deploy'], open: ['convex import --prod', 'convex env set --prod', 'convex env remove --prod', 'convex run --prod'] },
  { name: 'Convex', text: /"convex"\s*:/, ships: ['convex deploy'], open: ['convex import --prod', 'convex env set --prod', 'convex env remove --prod', 'convex run --prod'] },
  { name: 'Hasura', path: /(?:^|\/)hasura\/config\.ya?ml$/, tools: ['hasura'] },
  { name: 'Sanity', path: /(?:^|\/)sanity\.(?:cli|config)\.(?:ts|js|mjs)$/, ships: ['sanity deploy', 'sanity undeploy'] },
  { name: 'Snowflake', path: /(?:^|\/)snowflake\.ya?ml$/, tools: ['snow', 'snowsql'] },
  { name: 'Databricks', path: /(?:^|\/)databricks\.ya?ml$/, tools: ['databricks'], ships: ['databricks bundle deploy'] },
  { name: 'Prefect', path: /(?:^|\/)prefect\.ya?ml$/, tools: ['prefect'], ships: ['prefect deploy'] },
  { name: 'Astronomer', path: /(?:^|\/)\.astro\/config\.ya?ml$/, tools: ['astro'], ships: ['astro deploy'] },
  { name: 'Dagster Cloud', path: /(?:^|\/)dagster_cloud\.ya?ml$/, tools: ['dagster-cloud'], ships: ['dagster-cloud serverless deploy', 'dagster-cloud deployment'] },
  { name: 'BigQuery', text: /google-cloud-bigquery|@google-cloud\/bigquery|google_bigquery_|\btype:\s*bigquery\b/, tools: ['bq'] },
  { name: 'Google Cloud Storage', text: /google-cloud-storage|@google-cloud\/storage|google_storage_bucket|\bgs:\/\//, tools: ['gsutil'] },
  { name: 'Google Cloud', text: /google-github-actions\/|provider\s+"google(?:-beta)?"|hashicorp\/google|\bpkg\.dev\/|\bgcr\.io\/|\.iam\.gserviceaccount\.com/, tools: ['gcloud'] },
  { name: 'HashiCorp Vault', text: /provider\s+"vault"|hashicorp\/vault-action/, tools: ['vault'] },

  // ── mobile and desktop stores ──
  { name: 'Expo EAS', path: /(?:^|\/)eas\.json$/, ships: ['eas submit', 'eas update', 'eas build --auto-submit', 'expo publish'] },
  { name: 'fastlane', path: /(?:^|\/)fastlane\/|(?:^|\/)(?:fastfile|appfile|deliverfile)$/i, tools: ['fastlane'], ships: ['fastlane deliver', 'fastlane supply', 'fastlane pilot', 'fastlane upload_to_app_store', 'fastlane upload_to_play_store', 'fastlane upload_to_testflight', 'fastlane release', 'fastlane deploy', 'fastlane beta', 'fastlane ios release', 'fastlane android release', 'fastlane ios deploy', 'fastlane android deploy', 'xcrun altool'] },
  { name: 'Shorebird', path: /(?:^|\/)shorebird\.ya?ml$/, ships: ['shorebird release', 'shorebird patch'] },
  { name: 'CodePush', text: /react-native-code-push|appcenter\s+codepush/, ships: ['appcenter codepush release', 'appcenter codepush release-react', 'appcenter codepush promote'] },
  { name: 'Shopify', path: /(?:^|\/)shopify\.(?:app|theme|web)(?:\.[\w-]+)?\.toml$/, tools: ['shopify'], ships: ['shopify app deploy', 'shopify app release', 'shopify theme push', 'shopify theme publish', 'shopify hydrogen deploy'] },
  { name: 'Browser extension store', text: /"manifest_version"\s*:|chrome-webstore-upload|\bweb-ext\b/, ships: ['web-ext sign', 'chrome-webstore-upload', 'chrome-webstore-upload upload'] },

  // ── sites ──
  { name: 'GitHub Pages', text: /"gh-pages"\s*:|\bgh-pages\s+-d\b|\bmkdocs\s+gh-deploy\b|\bmike\s+deploy\b/, ships: ['gh-pages', 'mkdocs gh-deploy', 'mike deploy'] },
  { name: 'Surge', text: /(?:^|["'\s])surge\s+(?:\.?\/|--|[\w-]+\/)/m, ships: ['surge'] },
];

export interface Used { stack: Stack; evidence: Evidence }

const DOC = /\.(?:md|rst|txt|mdx)$/i;

/** The stacks this repository uses, each with the file that shows it. */
export function usedStacks(scan: Scan): Used[] {
  const out: Used[] = [];
  const envPaths = [...(scan.digest.tree?.tracked_dirs ?? []).map((d) => `${normPath(d)}/`)];
  for (const stack of STACKS) {
    let ev: Evidence | null = null;
    if (stack.path) {
      const file = scan.files.find((f) => stack.path?.test(normPath(f.path)) && (!stack.text || stack.text.test(f.content)));
      if (file) ev = evidence(normPath(file.path), `This repository uses ${stack.name}.`, stack.text ? lineOfMatch(file, stack.text) : undefined);
      else if (!stack.text) {
        const dir = envPaths.find((d) => stack.path?.test(d));
        if (dir) ev = evidence(dir.replace(/\/$/, ''), `This repository uses ${stack.name}.`);
      }
    } else if (stack.text) {
      const re = stack.text;
      const file = scan.files.find((f) => !DOC.test(f.path) && re.test(f.content));
      if (file) ev = evidence(normPath(file.path), `This repository uses ${stack.name}.`, lineOfMatch(file, re));
    }
    if (!ev) for (const tool of stack.tools ?? []) {
      const used = scan.tools.get(tool);
      if (used) { ev = used; break; }
    }
    if (ev) out.push({ stack, evidence: ev });
  }
  return out;
}

function lineOfMatch(file: DigestFile, re: RegExp): number | undefined {
  const m = re.exec(file.content);
  return m ? file.content.slice(0, m.index).split('\n').length : undefined;
}

export function shipCommands(used: Used[], scan: Scan): ProfileCommand[] {
  const out: ProfileCommand[] = [];
  // With the Fastfile at hand its lanes are read one by one, and the usual names need no guessing.
  const lanes = scan.match(/(?:^|\/)Fastfile$/i).length > 0;
  for (const u of used) for (const command of u.stack.ships ?? []) {
    if (out.some((c) => c.command === command)) continue;
    if (lanes && /^fastlane (?:(?:ios|android) )?(?:release|deploy|beta)$/.test(command)) continue;
    out.push({ command, evidence: [{ ...u.evidence, note: `${u.evidence.note} \`${command}\` ships with it.` }] });
  }
  return out;
}

/** Commands that say production themselves, for the stacks in use. */
export function sayProduction(used: Used[]): Array<{ signature: string; evidence: Evidence }> {
  const out: Array<{ signature: string; evidence: Evidence }> = [];
  for (const u of used) for (const signature of u.stack.open ?? []) {
    if (!out.some((o) => o.signature === signature)) out.push({ signature, evidence: { ...u.evidence, note: `${u.evidence.note} \`${signature}\` says production itself.` } });
  }
  return out;
}

// ── packages ────────────────────────────────────────────────────────────────

interface Registry { name: string; commands: string[] }

/** Can this manifest be published, and with what? Null when it says it is private. */
function registryOf(file: DigestFile): Registry | null {
  const path = normPath(file.path);
  const base = baseName(path).toLowerCase();
  const text = file.content;
  if (/(?:^|\/)(?:examples?|samples?|fixtures|tests?|demo|playground|docs|website|benchmarks?|e2e)\//i.test(path)) return null;
  if (base === 'package.json') {
    const pkg = readJson(text);
    if (!isRecord(pkg) || pkg.private === true) return null;
    if (dig(pkg, 'engines', 'vscode')) return { name: 'the VS Code marketplace', commands: ['vsce publish', 'ovsx publish'] };
    const exported = ['main', 'module', 'exports', 'bin', 'types'].some((k) => pkg[k] != null);
    // An application has a start or dev script and exports nothing.
    if (!asString(pkg.name) || !asString(pkg.version) || !(exported && (pkg.files != null || pkg.publishConfig != null || pkg.repository != null || pkg.keywords != null))) return null;
    return { name: 'npm', commands: ['npm publish', 'npm unpublish', 'npm deprecate', 'npm dist-tag'] };
  }
  if (base === 'pyproject.toml') {
    const doc = readToml(text);
    const project = dig(doc, 'project') ?? dig(doc, 'tool', 'poetry');
    if (!isRecord(project) || !asString(project.name)) return null;
    if (/Private\s*::/.test(text) || dig(doc, 'tool', 'poetry', 'package-mode') === false) return null;
    if (!/classifiers|\[build-system\]/.test(text) || !/classifiers|\blicense\b|\[project\.urls\]|keywords|repository/.test(text)) return null;
    const own = /poetry/.test(text) ? ['poetry publish'] : /hatchling/.test(text) ? ['hatch publish'] : /flit/.test(text) ? ['flit publish'] : /\bmaturin\b/.test(text) ? ['maturin publish', 'maturin upload'] : /\bpdm\b/.test(text) ? ['pdm publish'] : [];
    return { name: 'PyPI', commands: [...own, 'twine upload', 'uv publish'] };
  }
  if (base === 'setup.py' || base === 'setup.cfg') return /classifiers|long_description/.test(text) ? { name: 'PyPI', commands: ['twine upload', 'python setup.py upload'] } : null;
  if (base === 'cargo.toml') {
    if (!/^[ \t]*\[package\]/m.test(text) || /^[ \t]*publish\s*=\s*(?:false|\[\s*\])/m.test(text) || !/^[ \t]*(?:license|description)/m.test(text)) return null;
    return { name: 'crates.io', commands: ['cargo publish', 'cargo yank', 'cargo release'] };
  }
  if (/\.gemspec$/.test(base)) return { name: 'RubyGems', commands: ['gem push', 'gem yank', 'rake release'] };
  if (base === 'mix.exs') return /\bpackage:\s|defp?\s+package\b/.test(text) ? { name: 'Hex', commands: ['mix hex.publish', 'mix hex.retire'] } : null;
  if (base === 'pubspec.yaml') return /publish_to:\s*['"]?none/.test(text) || !/^homepage:|^repository:/m.test(text) ? null : { name: 'pub.dev', commands: ['dart pub publish', 'flutter pub publish'] };
  if (/\.podspec$/.test(base)) return { name: 'CocoaPods', commands: ['pod trunk push'] };
  if (base === 'pom.xml') return /<distributionManagement>|central-publishing|nexus-staging/.test(text) ? { name: 'a Maven repository', commands: ['mvn deploy', 'mvn release:perform'] } : null;
  if (/^build\.gradle(?:\.kts)?$/.test(base)) return /maven-publish|com\.vanniktech\.maven\.publish|io\.github\.gradle-nexus|com\.gradle\.plugin-publish/.test(text) ? { name: 'a Maven repository', commands: ['gradle publish', 'gradle publishToMavenCentral', 'gradle publishAllPublicationsToMavenCentralRepository', 'gradle publishPlugins'] } : null;
  if (/\.csproj$/.test(base)) return /<PackageId>|<IsPackable>\s*true|<GeneratePackageOnBuild>/i.test(text) ? { name: 'NuGet', commands: ['dotnet nuget push', 'dotnet nuget delete', 'nuget push'] } : null;
  if (base === 'jsr.json' || (/^deno\.jsonc?$/.test(base) && /"exports"\s*:/.test(text) && /"version"\s*:/.test(text))) return { name: 'JSR', commands: ['deno publish', 'jsr publish'] };
  if (base === 'chart.yaml') return /^type:\s*library|^sources:|^home:|^maintainers:/m.test(text) ? { name: 'a Helm repository', commands: ['helm push', 'helm cm-push', 'cr upload', 'cr index'] } : null;
  if (/\.cabal$/.test(base)) return { name: 'Hackage', commands: ['cabal upload', 'stack upload'] };
  if (/\.rockspec$/.test(base)) return { name: 'LuaRocks', commands: ['luarocks upload'] };
  if (base === 'galaxy.yml') return { name: 'Ansible Galaxy', commands: ['ansible-galaxy collection publish', 'ansible-galaxy role import'] };
  return null;
}

/** Registry commands for every package here that is not marked private. */
export function packageCommands(scan: Scan): ProfileCommand[] {
  const out: ProfileCommand[] = [];
  const files = [...scan.files].sort((a, b) => a.path.split('/').length - b.path.split('/').length || a.path.localeCompare(b.path));
  for (const file of files) {
    let hit: Registry | null = null;
    try {
      hit = registryOf(file);
    } catch {
      hit = null;
    }
    if (!hit) continue;
    for (const command of hit.commands) {
      if (out.some((c) => c.command === command)) continue;
      out.push({ command, evidence: [{ file: normPath(file.path), note: `This package is not marked private, so \`${command}\` acts on ${hit.name}.` }] });
    }
  }
  return out;
}

/** Commands other pipelines publish with, by what the pipeline says. */
const PIPELINE_PUBLISH: Array<[RegExp, string, string[]]> = [
  [/\bdotnet\s+nuget\s+push\b/, 'NuGet', ['dotnet nuget push', 'dotnet nuget delete']],
  [/\bmvn\b[^\n]*\bdeploy\b/, 'a Maven repository', ['mvn deploy']],
  [/\bgradlew?\b[^\n]*\bpublish/, 'a Maven repository', ['gradle publish', 'gradle publishToMavenCentral']],
  [/\bsbt\b[^\n]*publish(?:Signed)?\b|sbt-ci-release/, 'a Maven repository', ['sbt publishSigned', 'sbt ci-release', 'sbt publish']],
  [/\bhex\.publish\b/, 'Hex', ['mix hex.publish']],
  [/\bpod\s+trunk\s+push\b/, 'CocoaPods', ['pod trunk push']],
  [/\b(?:dart|flutter)\s+pub\s+publish\b/, 'pub.dev', ['dart pub publish', 'flutter pub publish']],
  [/\bvsce\s+publish\b|publish-vscode-extension/, 'the VS Code marketplace', ['vsce publish', 'ovsx publish']],
  [/\bhelm\s+push\b|chart-releaser/, 'a Helm repository', ['helm push', 'cr upload']],
  [/\b(?:deno|jsr)\s+publish\b/, 'JSR', ['deno publish', 'jsr publish']],
  [/\bmaturin\s+(?:publish|upload)\b|PyO3\/maturin-action/, 'PyPI', ['maturin publish', 'twine upload']],
  [/\bcabal\s+upload\b/, 'Hackage', ['cabal upload']],
  [/\blerna\s+publish\b/, 'npm', ['lerna publish', 'npm publish']],
  [/\bnx\s+release\b/, 'npm', ['nx release', 'npm publish']],
  [/\brelease-it\b/, 'a public registry', ['release-it', 'npm publish']],
  [/\bchangeset\s+publish\b/, 'npm', ['changeset publish', 'npm publish']],
  [/\bdocker\/build-push-action\b[\s\S]{0,400}?push:\s*(?:true|\$)|\bdocker\s+(?:image\s+)?push\b|\bbuildx\b[^\n]*--push\b/, 'an image registry', ['docker push', 'docker image push', 'docker buildx build --push']],
];

export function pipelinePublishes(scan: Scan): ProfileCommand[] {
  const out: ProfileCommand[] = [];
  for (const file of scan.files) {
    const path = normPath(file.path);
    if (DOC.test(path)) continue;
    for (const [re, where, commands] of PIPELINE_PUBLISH) {
      // Images are pushed in many harmless places; a pipeline that does it is what makes the image one people pull.
      if (where === 'an image registry' && !PIPELINE.test(path)) continue;
      const m = re.exec(file.content);
      if (!m) continue;
      const line = file.content.slice(0, m.index).split('\n').length;
      if (/--dry-run/.test(scan.lines(file)[line - 1] ?? '')) continue;
      for (const command of commands) {
        if (!out.some((c) => c.command === command)) out.push({ command, evidence: [{ file: path, line, note: `Releases go to ${where} from here; \`${command}\` does the same by hand.` }] });
      }
    }
  }
  return out;
}
