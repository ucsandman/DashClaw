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


run("terraform, tofu, terragrunt", [
  ["terraform destroy -auto-approve", "stop", "cloud_destroy"],
  ["terraform destroy", "stop"],
  ["terraform destroy -target=aws_db_instance.main", "stop"],
  ["terraform apply -destroy -auto-approve", "stop", "cloud_destroy"],
  ["terraform apply --destroy", "stop"],
  ["terraform -chdir=infra/prod destroy -auto-approve", "stop"],
  ["terraform apply destroy.tfplan", "stop"],
  ["terraform workspace delete -force staging", "stop"],
  ["tofu destroy -auto-approve", "stop"],
  ["tofu apply -destroy", "stop"],
  ["terragrunt destroy", "stop"],
  ["terragrunt run-all destroy", "stop"],
  ["terragrunt destroy-all", "stop"],
  ["terragrunt run --all -- destroy", "stop"],
  ["terragrunt run-all apply -destroy", "stop"],
  ["terraform init", "none"],
  ["terraform init -upgrade", "none"],
  ["terraform fmt -recursive", "none"],
  ["terraform validate", "none"],
  ["terraform plan -out=tfplan", "none", "read"],
  ["terraform plan -destroy", "none", "read"],
  ["terraform plan -destroy -out=destroy.tfplan", "none"],
  ["terraform state list", "none", "read"],
  ["terraform state show aws_instance.web", "none"],
  ["terraform output -json", "none", "read"],
  ["terraform show tfplan", "none"],
  ["terraform show -json destroy.tfplan", "none"],
  ["terraform providers", "none"],
  ["terraform version", "none"],
  ["terraform -version", "none"],
  ["terraform -help", "none"],
  ["terraform destroy -help", "none"],
  ["terraform workspace list", "none"],
  ["terraform workspace select prod", "none"],
  ["terraform workspace show", "none"],
  ["terraform graph", "none"],
  ["terraform get", "none"],
  ["terraform test", "none"],
  ["tofu plan", "none"],
  ["tofu init", "none"],
  ["tofu validate", "none"],
  ["terragrunt plan", "none"],
  ["terragrunt run-all plan", "none"],
  ["terragrunt hclfmt", "none"],
  ["terragrunt validate", "none"],
  ["terragrunt output", "none"],
  ["terraform apply -auto-approve", "gray", "cloud_change"],
  ["terraform apply tfplan", "gray"],
  ["terraform apply", "gray"],
  ["tofu apply -auto-approve", "gray"],
  ["terragrunt apply", "gray"],
  ["terragrunt run-all apply", "gray"],
  ["terraform state rm aws_instance.web", "gray"],
  ["terraform import aws_instance.web i-123", "gray"],
  ["terraform taint aws_instance.web", "gray"],
  ["terraform force-unlock abc", "gray"],
  ["terraform refresh", "gray"],
]);

run("pulumi", [
  ["pulumi destroy --yes", "stop", "cloud_destroy"],
  ["pulumi destroy -s prod", "stop"],
  ["pulumi stack rm prod --yes", "stop"],
  ["pulumi preview", "none", "read"],
  ["pulumi preview --diff", "none"],
  ["pulumi stack ls", "none"],
  ["pulumi stack output", "none"],
  ["pulumi stack select dev", "none"],
  ["pulumi stack export", "none"],
  ["pulumi config", "none"],
  ["pulumi config set aws:region us-east-1", "none"],
  ["pulumi whoami", "none"],
  ["pulumi version", "none"],
  ["pulumi login", "none"],
  ["pulumi about", "none"],
  ["pulumi logs", "none"],
  ["pulumi up --yes", "gray", "cloud_change"],
  ["pulumi up", "gray"],
  ["pulumi refresh --yes", "gray"],
  ["pulumi stack output --show-secrets", "gray", "secret_read"],
  ["pulumi config --show-secrets", "gray", "secret_read"],
  ["pulumi destroy --help", "none"],
]);

run("cdk, sam, serverless, packer", [
  ["cdk destroy --all --force", "stop", "cloud_destroy"],
  ["cdk destroy MyStack", "stop"],
  ["cdk diff", "none", "read"],
  ["cdk synth", "none"],
  ["cdk list", "none"],
  ["cdk ls", "none"],
  ["cdk doctor", "none"],
  ["cdk deploy --all", "gray", "publish"],
  ["cdk deploy MyStack --require-approval never", "gray"],
  ["cdk bootstrap", "gray"],
  ["cdk --version", "none"],
  ["sam delete --stack-name prod --no-prompts", "stop", "cloud_destroy"],
  ["sam delete", "stop"],
  ["sam build", "none"],
  ["sam validate", "none"],
  ["sam local invoke Fn", "none"],
  ["sam local start-api", "none"],
  ["sam logs -n Fn --tail", "none"],
  ["sam list endpoints", "none"],
  ["sam deploy --guided", "gray", "publish"],
  ["sam sync --watch", "gray"],
  ["sam --version", "none"],
  ["serverless remove --stage prod", "stop", "cloud_destroy"],
  ["sls remove", "stop"],
  ["serverless deploy --stage prod", "gray", "publish"],
  ["sls deploy function -f api", "gray"],
  ["serverless package", "none"],
  ["serverless info", "none"],
  ["sls logs -f api", "none"],
  ["serverless print", "none"],
  ["serverless invoke local -f api", "none"],
  ["serverless deploy list", "none"],
  ["sls --version", "none"],
  ["serverless plugin uninstall --name x", "none"],
  ["packer validate template.pkr.hcl", "none"],
  ["packer fmt .", "none"],
  ["packer init .", "none"],
  ["packer inspect template.pkr.hcl", "none"],
  ["packer version", "none"],
  ["packer build template.pkr.hcl", "gray"],
  ["packer plugins remove github.com/hashicorp/amazon", "none"],
]);

run("ansible", [
  ["ansible-playbook site.yml -i inventory/prod --check", "none", "read"],
  ["ansible-playbook site.yml --syntax-check", "none"],
  ["ansible-playbook site.yml --list-hosts", "none"],
  ["ansible-playbook site.yml --list-tasks", "none"],
  ["ansible-playbook site.yml -i inventory/prod", "gray", "exec_remote"],
  ["ansible all -m ping", "none", "read"],
  ["ansible all -m setup", "none"],
  ["ansible web -m shell -a \"uptime\"", "none", "exec_remote"],
  ["ansible all -m shell -a \"rm -rf /var/www\"", "stop"],
  ["ansible all -a \"reboot\"", "stop"],
  ["ansible db -m shell -a \"psql -c 'DROP DATABASE app'\"", "stop"],
  ["ansible all -m file -a \"path=/etc/app state=absent\"", "stop"],
  ["ansible all --list-hosts", "none"],
  ["ansible web -m service -a \"name=nginx state=restarted\"", "gray"],
  ["ansible --version", "none"],
  ["ansible-vault view secrets.yml", "gray", "secret_read"],
  ["ansible-vault decrypt secrets.yml", "gray", "secret_read"],
  ["ansible-vault encrypt secrets.yml", "none"],
  ["ansible-galaxy install -r requirements.yml", "none"],
  ["ansible-galaxy collection install community.general", "none"],
  ["ansible-inventory --list", "none"],
  ["ansible-doc file", "none"],
  ["ansible-lint site.yml", "none"],
]);
