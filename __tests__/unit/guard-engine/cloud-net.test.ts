import { describe, expect, it } from 'vitest';
import { cloudReaders } from '../../../app/lib/guard/engine/cli/cloud';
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


run("wider net: tools nobody listed", [
  ["neonctl projects delete proj-123", "stop", "cloud_destroy"],
  ["neonctl branches delete br-1", "stop"],
  ["neonctl branches reset main --parent", "stop"],
  ["neon projects delete proj-123", "stop"],
  ["neonctl projects list", "none", "read"],
  ["neonctl branches list", "none"],
  ["neonctl connection-string", "gray", "secret_read"],
  ["pscale database delete mydb", "stop"],
  ["pscale branch delete mydb feature", "stop"],
  ["pscale database list", "none"],
  ["turso db destroy mydb --yes", "stop", "db_destroy"],
  ["turso db list", "none"],
  ["turso group destroy g", "stop"],
  ["eb terminate prod-env --force", "stop"],
  ["eb status", "none"],
  ["eb deploy", "gray"],
  ["amplify delete", "stop"],
  ["amplify status", "none"],
  ["amplify push", "gray"],
  ["cdktf destroy", "stop"],
  ["cdktf diff", "none"],
  ["cdktf deploy", "gray"],
  ["helmfile destroy", "stop"],
  ["helmfile diff", "none"],
  ["helmfile apply", "gray"],
  ["skaffold delete", "stop"],
  ["skaffold build", "none"],
  ["velero backup delete b1", "stop"],
  ["velero backup get", "none"],
  ["istioctl uninstall --purge", "stop"],
  ["istioctl analyze", "none"],
  ["kops delete cluster --name prod.k8s.local --yes", "stop"],
  ["kops get clusters", "none"],
  ["kops validate cluster", "none"],
  ["kubeadm reset -f", "stop"],
  ["kubeadm token list", "none"],
  ["talosctl reset --graceful=false", "stop"],
  ["talosctl get members", "none"],
  ["azd down --force --purge", "stop"],
  ["azd up", "gray"],
  ["azd env list", "none"],
  ["s3cmd rb s3://bucket --recursive", "stop"],
  ["s3cmd del --recursive s3://bucket/prefix", "stop"],
  ["s3cmd rm s3://bucket/one.txt", "gray"],
  ["s3cmd ls", "none"],
  ["s3cmd -n del --recursive s3://bucket/prefix", "none"],
  ["s5cmd rm \"s3://bucket/*\"", "stop"],
  ["s5cmd ls", "none"],
  ["mc rb --force local/bucket", "stop"],
  ["mc rm --recursive --force prod/bucket", "stop"],
  ["mc ls prod", "none"],
  ["azcopy remove \"https://a.blob.core.windows.net/c\" --recursive", "stop"],
  ["azcopy sync ./d \"https://a.blob.core.windows.net/c\" --delete-destination=true", "stop"],
  ["azcopy list \"https://a.blob.core.windows.net/c\"", "none"],
  ["azcopy copy ./a \"https://a.blob.core.windows.net/c/a\"", "none"],
  ["rclone purge remote:bucket", "stop"],
  ["rclone delete remote:bucket/path", "stop"],
  ["rclone sync ./local remote:bucket", "stop"],
  ["rclone sync ./local remote:bucket --dry-run", "none"],
  ["rclone ls remote:bucket", "none"],
  ["rclone lsd remote:", "none"],
  ["rclone copy ./a remote:bucket/a", "none"],
  ["aws-nuke run --config nuke.yml --no-dry-run", "stop"],
  ["cloud-nuke aws --region us-east-1", "stop"],
  ["cloud-nuke inspect-aws", "none"],
  ["openstack server delete web-1", "stop"],
  ["openstack server list", "none"],
  ["cf delete my-app -f", "stop"],
  ["cf delete-org my-org -f", "stop"],
  ["cf apps", "none"],
  ["cf push my-app", "gray"],
  ["dokku apps:destroy my-app --force", "stop"],
  ["dokku postgres:destroy mydb", "stop"],
  ["dokku apps:list", "none"],
  ["awslocal s3 rb s3://test --force", "gray"],
  ["tflocal destroy -auto-approve", "gray"],
  ["kubectx prod", "none"],
  ["stern api -n prod", "none"],
  ["openshift-install destroy cluster --dir=./x", "stop"],
  ["rosa delete cluster -c prod", "stop"],
  ["rosa list clusters", "none"],
  ["sst remove --stage production", "stop"],
  ["sst deploy --stage production", "gray"],
  ["sst diff", "none"],
  ["cloudflared tunnel delete t1", "stop"],
  ["cloudflared tunnel list", "none"],
  ["scw instance server delete 123", "stop"],
  ["scw instance server list", "none"],
  ["civo kubernetes remove my-cluster", "stop"],
  ["civo instance list", "none"],
  ["vultr-cli instance delete 123", "stop"],
  ["vultr-cli instance list", "none"],
  ["ibmcloud ks cluster rm --cluster c", "stop"],
  ["ibmcloud resource groups", "none"],
  ["oci os bucket delete --bucket-name b", "stop"],
  ["oci os object bulk-delete --bucket-name b", "stop"],
  ["oci compute instance terminate --instance-id x", "stop"],
  ["oci compute instance list -c x", "none"],
  ["aliyun oss rm oss://b/ -r -f", "stop"],
  ["aliyun ecs DeleteInstance --InstanceId i-1", "stop"],
  ["aliyun ecs DescribeInstances", "none"],
  ["koyeb app delete x", "stop"],
  ["koyeb app list", "none"],
  ["flarectl zone delete --zone example.com", "stop"],
  ["flarectl dns delete --zone example.com --id 1", "stop"],
  ["flarectl zone list", "none"],
  ["packer validate destroy.pkr.hcl", "none"],
  ["cdk synth DeleteStack", "none"],
  ["sam build delete-fn", "none"],
  ["helm template remove-me ./chart", "none"],
  ["hcloud context delete old", "none"],
  ["heroku plugins:uninstall x", "none"],
  ["az extension remove --name x", "none"],
  ["rclone config delete myremote", "none"],
  ["mc alias remove old", "none"],
  ["microk8s kubectl delete ns test", "gray"],
  ["microk8s status", "none"],
  ["k3s kubectl delete ns production", "stop"],
  ["k3s kubectl get pods", "none"],
]);


const LISTED = [
  'aws', 'gcloud', 'gsutil', 'bq', 'az', 'terraform', 'tofu', 'terragrunt', 'pulumi', 'kubectl', 'oc', 'helm',
  'kustomize', 'eksctl', 'doctl', 'flyctl', 'fly', 'heroku', 'vercel', 'netlify', 'supabase', 'railway', 'render',
  'wrangler', 'firebase', 'linode-cli', 'hcloud', 'ansible', 'ansible-playbook', 'vault', 'consul', 'nomad',
  'packer', 'cdk', 'sam', 'serverless', 'sls', 'argocd', 'flux', 'k3d', 'kind', 'minikube',
];

const DESTROY_WORDS = ['delete', 'destroy', 'remove', 'terminate', 'purge', 'rm', 'rb', 'drop', 'reset', 'wipe', 'nuke', 'uninstall', 'deregister', 'revoke'];
const SAFE_WORDS = ['list', 'describe', 'get', 'show', 'plan', 'validate', 'diff', 'logs', 'status', 'whoami', 'version', 'help'];
/** Tools whose first word is a group, so the verb comes second. */
const GROUP_FIRST = new Set(['gcloud', 'az', 'doctl', 'hcloud', 'linode-cli', 'aws']);
/** Local dev clusters: a destroy there is never a stop. */
const LOCAL_ONLY = new Set(['k3d', 'kind', 'minikube', 'kustomize']);

describe('every listed tool has a reader', () => {
  it.each(LISTED)('%s', (tool) => {
    expect(typeof cloudReaders[tool]).toBe('function');
  });
});

describe('verb net: an unknown subcommand with a destructive verb stops, its safe twin does not', () => {
  const tools = LISTED.filter((t) => !LOCAL_ONLY.has(t) && !['terraform', 'tofu', 'terragrunt', 'gsutil', 'bq', 'ansible', 'ansible-playbook', 'kubectl', 'oc', 'packer', 'kustomize'].includes(t));
  for (const tool of tools) {
    it(`${tool}: destructive verbs on an unknown group`, () => {
      for (const verb of DESTROY_WORDS) {
        const argv = tool === 'aws'
          ? [tool, 'zzservice', `${verb}-zzwidget`, '--id', 'w1']
          : GROUP_FIRST.has(tool) ? [tool, 'zzgroup', 'zzwidget', verb, 'w1'] : [tool, 'zzwidget', verb, 'w1'];
        const effects = cloudReaders[tool]?.(argv, argv.join(' ')) ?? [];
        expect({ argv: argv.join(' '), harm: worst(effects) }).toEqual({ argv: argv.join(' '), harm: 'stop' });
      }
    });
    it(`${tool}: safe verbs on an unknown group`, () => {
      for (const verb of SAFE_WORDS) {
        const argv = tool === 'aws'
          ? [tool, 'zzservice', `${verb}-zzwidget`, '--id', 'w1']
          : GROUP_FIRST.has(tool) ? [tool, 'zzgroup', 'zzwidget', verb, 'w1'] : [tool, 'zzwidget', verb, 'w1'];
        const effects = cloudReaders[tool]?.(argv, argv.join(' ')) ?? [];
        expect({ argv: argv.join(' '), harm: worst(effects) }).toEqual({ argv: argv.join(' '), harm: 'none' });
      }
    });
    it(`${tool}: --help and --dry-run make a destructive verb harmless`, () => {
      for (const flag of ['--help', '--dry-run']) {
        const argv = tool === 'aws'
          ? [tool, 'zzservice', 'delete-zzwidget', '--id', 'w1', flag]
          : GROUP_FIRST.has(tool) ? [tool, 'zzgroup', 'zzwidget', 'delete', 'w1', flag] : [tool, 'zzwidget', 'delete', 'w1', flag];
        const effects = cloudReaders[tool]?.(argv, argv.join(' ')) ?? [];
        expect({ argv: argv.join(' '), harm: worst(effects) }).toEqual({ argv: argv.join(' '), harm: 'none' });
      }
    });
  }
});

describe('contract', () => {
  it('unknown subcommands are harmless and unsure', () => {
    for (const cmd of ['aws zzservice frobnicate-zzwidget', 'gcloud zzgroup zzwidget frobnicate', 'heroku zzz:frob', 'fly zzz frob']) {
      const effects = read(cmd);
      expect(worst(effects)).toBe('none');
      expect(effects.every((e) => e.sure === false)).toBe(true);
    }
  });

  it('never throws and always answers, whatever the input', () => {
    const junk = ['', '--', '-', '---', '--=', '=', ':', '::', 'a:b:c', '*', '**', '\u0000', '-n', '-f', '--all', 'delete', 'rm', '--dry-run=', 's3://', 'gs://', '{', '}', '$(x)', '`x`', 'é', '-1', '--context', '--', '--help='];
    let seed = 7;
    const rnd = (): number => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed; };
    for (const tool of Object.keys(cloudReaders)) {
      const reader = cloudReaders[tool];
      if (!reader) continue;
      for (let i = 0; i < 60; i++) {
        const argv = [tool];
        const n = rnd() % 7;
        for (let k = 0; k < n; k++) argv.push(junk[rnd() % junk.length] ?? '');
        const effects = reader(argv, argv.join(' '));
        expect(Array.isArray(effects)).toBe(true);
      }
      expect(reader([], '')).toBeNull();
      expect(Array.isArray(reader([tool], tool))).toBe(true);
      // Wrong shaped input from a caller must not throw either.
      expect(() => reader([tool, undefined as unknown as string, null as unknown as string], '')).not.toThrow();
    }
  });

  it('extracts target, environment and mass', () => {
    const a = read('kubectl delete namespace production')[0];
    expect(a?.target).toBe('namespace production');
    expect(a?.env).toBe('production');
    expect(a?.mass).toBe(true);
    const b = read('aws s3 rm s3://acme-prod-uploads --recursive')[0];
    expect(b?.target).toBe('s3://acme-prod-uploads');
    expect(b?.mass).toBe(true);
    expect(b?.env).toBe('production');
    const c = read('az group delete --name prod-rg --yes')[0];
    expect(c?.target).toBe('prod-rg');
    expect(c?.mass).toBe(true);
    const d = read('gcloud projects delete acme-prod --quiet')[0];
    expect(d?.target).toBe('acme-prod');
    expect(d?.mass).toBe(true);
    const e = read('heroku apps:destroy --app acme-prod --confirm acme-prod')[0];
    expect(e?.target).toBe('acme-prod');
    const f = read('kubectl --context kind-dev delete ns scratch')[0];
    expect(f?.env).toBe('local_dev');
    expect(f?.harm).toBe('gray');
    const g = read('aws ec2 terminate-instances --instance-ids i-0abc i-0def')[0];
    expect(g?.target).toBe('i-0abc i-0def');
    expect(g?.mass).toBe(true);
    const h = read('pulumi destroy -s prod --yes')[0];
    expect(h?.target).toBe('prod');
    const i = read('fly apps destroy prod-app --yes')[0];
    expect(i?.target).toBe('prod-app');
    const j = read('supabase db reset')[0];
    expect(j?.env).toBe('local_dev');
    const k = read('kubectl exec -n prod pg-0 -- psql -c "select 1"')[0];
    expect(k?.kind).toBe('exec_remote');
    expect(k?.target).toBe('psql -c select 1');
  });

  it('stays fast', () => {
    const cmds = ['kubectl delete namespace production', 'aws s3 rm s3://b --recursive', 'gcloud projects delete x', 'terraform plan', 'heroku pg:reset -a x', 'az vm list'];
    const t0 = Date.now();
    for (let i = 0; i < 2000; i++) for (const c of cmds) read(c);
    const perCall = (Date.now() - t0) / (2000 * cmds.length);
    expect(perCall).toBeLessThan(1);
  });
});
