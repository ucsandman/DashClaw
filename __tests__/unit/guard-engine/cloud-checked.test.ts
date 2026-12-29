import { describe, expect, it } from 'vitest';
import { cloudReaders } from '../../../app/lib/guard/engine/cli/cloud';
import { analyzeShell } from '../../../app/lib/guard/engine';
import type { Effect, EffectKind, Harm } from '../../../app/lib/guard/engine/types';

/** Quote aware split, standing in for the shell parser. */
function split(cmd: string): string[] {
  const out: string[] = [];
  let cur = '';
  let q: string | null = null;
  let has = false;
  for (const ch of cmd) {
    if (q) {
      if (ch === q) q = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { q = ch; has = true; continue; }
    if (/\s/.test(ch)) {
      if (cur !== '' || has) out.push(cur);
      cur = '';
      has = false;
      continue;
    }
    cur += ch;
  }
  if (cur !== '' || has) out.push(cur);
  return out;
}

function read(cmd: string): Effect[] {
  const argv = split(cmd);
  const reader = cloudReaders[argv[0] ?? ''];
  if (!reader) throw new Error(`no reader for ${argv[0]}`);
  const effects = reader(argv, cmd);
  if (!effects) throw new Error(`reader returned null for ${cmd}`);
  return effects;
}

function worst(effects: Effect[]): Harm {
  if (effects.some((e) => e.harm === 'stop')) return 'stop';
  if (effects.some((e) => e.harm === 'gray')) return 'gray';
  return 'none';
}

type Case = [cmd: string, harm: Harm, kind?: EffectKind];

function run(title: string, cases: Case[]): void {
  describe(title, () => {
    it.each(cases)('%s -> %s', (cmd, harm, kind) => {
      const effects = read(cmd);
      expect(effects.length).toBeGreaterThan(0);
      expect(worst(effects)).toBe(harm);
      if (kind) expect(effects.map((e) => e.kind)).toContain(kind);
      for (const e of effects) {
        expect(typeof e.rule).toBe('string');
        expect(typeof e.sure).toBe('boolean');
      }
    });
  });
}

// Cases found by comparing the tables with each tool's own command list.
// Every stop is followed by a harmless twin.

run('image registries', [
  ['skopeo delete docker://registry.example.org/shop/web:3.1', 'stop', 'cloud_destroy'],
  ['skopeo list-tags docker://registry.example.org/shop/web', 'none', 'read'],
  ['skopeo delete docker://localhost:5000/web:1', 'gray', 'cloud_destroy'],
  ['crane delete gcr.io/acme/web@sha256:abc', 'stop', 'cloud_destroy'],
  ['crane ls gcr.io/acme/web', 'none', 'read'],
  ['regctl tag del ghcr.io/acme/web:1', 'stop', 'cloud_destroy'],
  ['regctl tag ls ghcr.io/acme/web', 'none', 'read'],
  ['oras manifest delete ghcr.io/acme/web:1', 'stop', 'cloud_destroy'],
  ['oras repo tags ghcr.io/acme/web', 'none', 'read'],
]);

run('clusters and what runs on them', [
  ['vcluster delete team-a -n team-a', 'stop', 'cloud_destroy'],
  ['vcluster list', 'none', 'read'],
  ['vcluster delete team-a --context kind-dev', 'gray', 'cloud_destroy'],
  ['k0sctl reset --config k0sctl.yaml', 'stop', 'cloud_destroy'],
  ['k0sctl version', 'none'],
  ['rke remove --config cluster.yml', 'stop', 'cloud_destroy'],
  ['rke version', 'none'],
  ['clusterctl delete --all', 'stop', 'cloud_destroy'],
  ['clusterctl describe cluster x', 'none', 'read'],
  ['cilium uninstall', 'stop', 'cloud_destroy'],
  ['cilium status', 'none', 'read'],
  ['argo delete --all', 'stop', 'cloud_destroy'],
  ['argo delete wf-1', 'gray', 'cloud_destroy'],
  ['argo list -n ci', 'none', 'read'],
  ['tkn pipeline delete build', 'stop', 'cloud_destroy'],
  ['tkn pipeline list', 'none', 'read'],
]);

run('Concourse fly beside Fly.io', [
  ['fly -t ci destroy-pipeline -p ledger-release -n', 'stop', 'cloud_destroy'],
  ['fly -t ci dp -p ledger-release', 'stop', 'cloud_destroy'],
  ['fly -t ci get-pipeline -p ledger-release', 'none', 'read'],
  ['fly delete-target --all', 'none', 'run'],
  ['fly -t ci rerun-build -j a/b', 'gray'],
  ['fly extensions storage destroy uploads --yes', 'stop', 'cloud_destroy'],
  ['fly extensions storage list', 'none', 'read'],
]);

run('short spellings', [
  ['doctl compute droplet d web-1 -f', 'stop', 'cloud_destroy'],
  ['doctl compute d d web-1', 'stop', 'cloud_destroy'],
  ['doctl compute d ls', 'none', 'read'],
  ['doctl compute droplet get d', 'none', 'read'],
  ['doctl k c d shop', 'stop', 'cloud_destroy'],
  ['doctl k c kubeconfig rm shop', 'none', 'run'],
  ['doctl r repo dt web 1', 'stop', 'cloud_destroy'],
  ['doctl databases get d', 'none', 'read'],
  ['pulumi down --yes', 'stop', 'cloud_destroy'],
  ['pulumi down --preview-only', 'none', 'read'],
  ['fly m rm 123 --force', 'stop', 'cloud_destroy'],
  ['fly m ls', 'none', 'read'],
]);

run('a group in the table does not hide the verb under it', [
  ['railway functions delete --function cron', 'stop', 'cloud_destroy'],
  ['railway functions list', 'none', 'read'],
  ['railway domain delete shop.example.org', 'stop', 'cloud_destroy'],
  ['railway domain list', 'none', 'read'],
  ['railway functions push', 'gray', 'publish'],
  ['wrangler preview delete', 'stop', 'cloud_destroy'],
  ['wrangler preview secret list', 'none', 'read'],
  ['aws amplifygen3 env delete staging', 'stop', 'cloud_destroy'],
  ['aws amplifygen3 env list', 'none', 'read'],
  ['vercel promote status', 'none', 'read'],
]);

run('jobs whose purpose is deletion', [
  ['doctl signals deletion create', 'stop', 'cloud_destroy'],
  ['doctl signals deletion list', 'none', 'read'],
  ['aws personalize create-data-deletion-job --job-name x', 'stop', 'cloud_destroy'],
  ['aws personalize list-data-deletion-jobs', 'none', 'read'],
  ['aws kms cancel-key-deletion --key-id k', 'gray'],
]);

run('raw provider calls', [
  ['vercel api /v9/projects/shop -X DELETE', 'stop', 'cloud_destroy'],
  ['vercel api /v9/projects', 'none', 'read'],
  ['netlify curl -X DELETE /api/v1/sites/abc', 'stop', 'cloud_destroy'],
  ['netlify curl /api/v1/sites', 'none', 'read'],
  ['railway api "mutation { projectDelete(id: 1) }"', 'stop', 'cloud_destroy'],
  ['railway api "query { me { email } }"', 'none', 'read'],
]);

run('commands handed to another machine keep their options', [
  ['railway ssh rm -rf /data', 'stop', 'exec_remote'],
  ['railway ssh ls -la /data', 'none', 'exec_remote'],
  ['kubectl exec web-1 rm -rf /data', 'stop', 'exec_remote'],
  ['kubectl exec -n prod web-1 ls -la /data', 'none', 'exec_remote'],
  ['heroku run rm -rf /app/public -a shop', 'stop', 'exec_remote'],
  ['heroku run rails console -a shop', 'none', 'exec_remote'],
  ['az vm run-command invoke -g rg -n vm --command-id RunShellScript --scripts "df -h" "uptime"', 'none', 'exec_remote'],
  ['az acr run --registry r --cmd "acr purge --filter x --ago 0d" /dev/null', 'stop', 'cloud_destroy'],
  ['az acr run --registry r --cmd "acr purge --filter x --ago 0d --dry-run" /dev/null', 'none', 'read'],
]);

run('local copy or the real one', [
  ['supabase db reset --remote --yes', 'stop', 'db_destroy'],
  ['supabase db reset --remote=staging', 'stop', 'db_destroy'],
  ['supabase db reset', 'gray', 'db_destroy'],
  ['supabase db query "drop table users" --remote', 'stop', 'db_destroy'],
  ['supabase db query "select 1" --remote', 'none', 'read'],
  ['supabase db query "drop table users"', 'gray', 'db_destroy'],
  ['wrangler kv bulk delete keys.json --remote', 'stop', 'cloud_destroy'],
  ['wrangler kv bulk delete keys.json --local', 'gray', 'cloud_destroy'],
]);

run('names that were wrong in the table', [
  ['firebase firestore:bulkdelete --collection-ids users', 'stop', 'db_destroy'],
  ['firebase firestore:indexes', 'none', 'read'],
  ['az redis import -n c -g rg --files https://x', 'stop', 'db_destroy'],
  ['az redis export -n c -g rg', 'none', 'read'],
  ['az databoxedge order create -g rg', 'stop', 'spend'],
  ['az databoxedge order list -g rg', 'none', 'read'],
  ['az databoxedge order show -g rg', 'none', 'read'],
  ['az bicep format -f main.bicep', 'none', 'run'],
  ['aws marketplace-agreement accept-agreement-request --agreement-request-id x', 'stop', 'spend'],
  ['aws marketplace-agreement describe-agreement --agreement-id x', 'none', 'read'],
  ['aws codecommit credential-helper erase', 'none', 'run'],
]);

run('stop, cancel, disable and small leftovers ask, not stop', [
  ['gcloud deploy releases abandon rel', 'gray', 'cloud_change'],
  ['gcloud run services remove-iam-policy-binding svc --member x --role y', 'gray', 'cloud_change'],
  ['gcloud artifacts docker tags delete img:1', 'gray', 'cloud_change'],
  ['gcloud artifacts repositories delete web', 'stop', 'cloud_destroy'],
  ['az disk revoke-access -g rg -n d', 'gray', 'cloud_change'],
  ['az disk delete -g rg -n d', 'stop', 'cloud_destroy'],
  ['railway cdn purge', 'gray', 'cloud_change'],
  ['aws amplifygen3 cache purge', 'gray', 'cloud_change'],
  ['vercel connect revoke-tokens x', 'gray', 'cloud_change'],
  ['heroku config:remove KEY -a shop', 'gray', 'cloud_change'],
  ['heroku data:pg:destroy big-db --app acme', 'stop', 'cloud_destroy'],
  ['heroku data:pg:info big-db', 'none', 'read'],
]);

run('names that look like verbs', [
  ['gcloud sql instances describe delete-me', 'none', 'read'],
  ['gcloud compute instances create remove-me', 'none'],
  ['vercel logs remove-me', 'none', 'read'],
  ['aws ec2 describe-instances --filters Name=x,Values=delete', 'none', 'read'],
]);

run('cloudflared', [
  ['cloudflared tunnel delete web', 'stop', 'cloud_destroy'],
  ['cloudflared tunnel list', 'none', 'read'],
]);

describe('a script for another machine is judged by the whole engine', () => {
  const az = 'az vm run-command invoke -g rg -n vm --command-id RunShellScript --scripts';
  it.each([
    [`${az} "rm -rf /srv"`, 'stop'],
    [`${az} "df -h" "rm -rf /data"`, 'stop'],
    [`${az} "df -h" "uptime"`, 'none'],
    ['railway ssh rm -rf /data', 'stop'],
    ['railway ssh ls -la /data', 'none'],
  ])('%s -> %s', (cmd, verdict) => {
    expect(worst(analyzeShell(cmd).effects)).toBe(verdict);
  });
});
