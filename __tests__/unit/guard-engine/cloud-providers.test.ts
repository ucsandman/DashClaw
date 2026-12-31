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


run("gcloud", [
  ["gcloud projects delete acme-prod --quiet", "stop", "cloud_destroy"],
  ["gcloud projects delete my-prod-project", "stop"],
  ["gcloud --project acme sql instances delete prod-db --quiet", "stop"],
  ["gcloud sql databases delete app --instance=main", "stop"],
  ["gcloud compute instances delete web-1 --zone us-central1-a --quiet", "stop"],
  ["gcloud compute disks delete d1", "stop"],
  ["gcloud compute snapshots delete s1", "stop"],
  ["gcloud compute firewall-rules delete allow-ssh", "stop"],
  ["gcloud compute networks delete vpc1", "stop"],
  ["gcloud container clusters delete main --region us-central1", "stop"],
  ["gcloud run services delete api --region us-central1", "stop"],
  ["gcloud functions delete fn", "stop"],
  ["gcloud storage rm -r gs://prod-bucket", "stop"],
  ["gcloud storage rm --recursive gs://prod-bucket/data", "stop"],
  ["gcloud storage rm gs://b/**", "stop"],
  ["gcloud storage buckets delete gs://prod-bucket", "stop"],
  ["gcloud storage rsync ./dist gs://site --delete-unmatched-destination-objects --recursive", "stop"],
  ["gcloud dns managed-zones delete zone1", "stop"],
  ["gcloud iam service-accounts delete sa@p.iam.gserviceaccount.com", "stop"],
  ["gcloud kms keys versions destroy 1 --key k --keyring r --location global", "stop"],
  ["gcloud secrets delete api-key", "stop"],
  ["gcloud pubsub topics delete t", "stop"],
  ["gcloud firestore databases delete --database=(default)", "stop"],
  ["gcloud artifacts repositories delete repo --location us", "stop"],
  ["gcloud artifacts docker images delete us-docker.pkg.dev/p/r/i --delete-tags", "stop"],
  ["gcloud app versions delete v1", "stop"],
  ["gcloud beta run services delete api", "stop"],
  ["gcloud alpha storage rm -r gs://b", "stop"],
  ["gcloud logging logs delete my-log", "stop"],
  ["gcloud bigtable instances delete i1", "stop"],
  ["gcloud spanner databases delete db --instance i", "stop"],
  ["gcloud somenewthing widgets delete w1", "stop", "cloud_destroy"],
  ["gcloud somenewthing widgets purge", "stop"],
  ["gcloud domains registrations register acme.com --contact-data-from-file=c.yaml --yearly-price=\"12.00 USD\"", "stop", "spend"],
  ["gcloud compute ssh vm-1 --command \"sudo rm -rf /var/lib/postgresql\"", "stop"],
  ["gcloud config list", "none", "read"],
  ["gcloud config set project acme", "none"],
  ["gcloud config get-value project", "none"],
  ["gcloud run services list", "none", "read"],
  ["gcloud run services describe api", "none"],
  ["gcloud compute instances list", "none"],
  ["gcloud compute instances describe delete-me --zone z", "none", "read"],
  ["gcloud projects list", "none"],
  ["gcloud projects describe acme-prod", "none"],
  ["gcloud sql instances list", "none"],
  ["gcloud container clusters list", "none"],
  ["gcloud container clusters get-credentials main --region us-central1", "none"],
  ["gcloud storage ls gs://b", "none"],
  ["gcloud storage cat gs://b/k", "none"],
  ["gcloud storage cp ./dist/app.js gs://b/app.js", "none"],
  ["gcloud secrets list", "none"],
  ["gcloud secrets describe api-key", "none"],
  ["gcloud logging read \"resource.type=cloud_run_revision\" --limit 20", "none"],
  ["gcloud functions logs read fn", "none"],
  ["gcloud builds list", "none"],
  ["gcloud auth list", "none"],
  ["gcloud auth login", "none"],
  ["gcloud auth print-access-token", "none"],
  ["gcloud auth configure-docker", "none"],
  ["gcloud info", "none"],
  ["gcloud version", "none"],
  ["gcloud --version", "none"],
  ["gcloud projects delete --help", "none"],
  ["gcloud components update", "none"],
  ["gcloud iam service-accounts list", "none"],
  ["gcloud services list --enabled", "none"],
  ["gcloud billing accounts list", "none"],
  ["gcloud domains registrations search-domains acme", "none"],
  ["gcloud somenewthing widgets list", "none", "read"],
  ["gcloud somenewthing widgets describe w1", "none"],
  ["gcloud run deploy api --image gcr.io/p/api --region us-central1", "gray", "publish"],
  ["gcloud app deploy", "gray"],
  ["gcloud functions deploy fn --runtime nodejs20", "gray"],
  ["gcloud builds submit --tag gcr.io/p/api", "gray"],
  ["gcloud compute instances stop web-1", "gray"],
  ["gcloud compute instances reset web-1", "gray"],
  ["gcloud secrets versions access latest --secret=api-key", "gray", "secret_read"],
  ["gcloud projects add-iam-policy-binding p --member=user:a@b.c --role=roles/owner", "gray"],
  ["gcloud storage rm gs://b/one-object.txt", "gray"],
  ["gcloud storage cp .env gs://bucket/", "stop", "secret_send"],
]);

run("gsutil and bq", [
  ["gsutil -m rm -r gs://prod-bucket", "stop", "cloud_destroy"],
  ["gsutil rm -r gs://b/prefix", "stop"],
  ["gsutil rm -rf gs://b", "stop"],
  ["gsutil rm gs://b/**", "stop"],
  ["gsutil rb gs://b", "stop"],
  ["gsutil -m rsync -d -r ./dist gs://site", "stop"],
  ["gsutil cp .env gs://bucket/", "stop", "secret_send"],
  ["gsutil ls", "none", "read"],
  ["gsutil ls -l gs://b", "none"],
  ["gsutil cat gs://b/k", "none"],
  ["gsutil du -sh gs://b", "none"],
  ["gsutil stat gs://b/k", "none"],
  ["gsutil cp ./a gs://b/a", "none"],
  ["gsutil cp gs://b/a ./a", "none"],
  ["gsutil -m rsync -n -d -r ./dist gs://site", "none"],
  ["gsutil -h \"Cache-Control:no-cache\" cp ./a gs://b/a", "none"],
  ["gsutil version", "none"],
  ["gsutil iam get gs://b", "none"],
  ["gsutil rm gs://b/one.txt", "gray"],
  ["gsutil mv gs://a/x gs://b/x", "gray"],
  ["gsutil -m rsync -r ./dist gs://site", "gray"],
  ["gsutil iam ch allUsers:objectViewer gs://b", "gray"],
  ["bq rm -f -t proj:prod.users", "stop", "db_destroy"],
  ["bq rm -r -f -d proj:prod", "stop", "db_destroy"],
  ["bq rm -f mydataset.mytable", "stop"],
  ["bq query --use_legacy_sql=false \"DROP TABLE prod.users\"", "stop", "db_destroy"],
  ["bq query \"TRUNCATE TABLE ds.t\"", "stop"],
  ["bq ls", "none", "read"],
  ["bq ls proj:dataset", "none"],
  ["bq show proj:ds.t", "none"],
  ["bq head -n 10 ds.t", "none"],
  ["bq query --use_legacy_sql=false \"SELECT count(*) FROM ds.t\"", "none"],
  ["bq query --dry_run \"DROP TABLE ds.t\"", "none"],
  ["bq version", "none"],
  ["bq mk ds.newtable", "gray"],
  ["bq load --replace ds.t gs://b/f.csv", "gray"],
]);

run("az", [
  ["az group delete --name prod-rg --yes --no-wait", "stop", "cloud_destroy"],
  ["az group delete -n rg -y", "stop"],
  ["az vm delete -g rg -n vm1 --yes", "stop"],
  ["az storage account delete -n acct -g rg", "stop"],
  ["az storage container delete --name c --account-name a", "stop"],
  ["az storage blob delete-batch -s container --account-name a", "stop"],
  ["az sql db delete -g rg -s srv -n db", "stop"],
  ["az sql server delete -g rg -n srv", "stop"],
  ["az postgres flexible-server delete -g rg -n pg", "stop"],
  ["az cosmosdb delete -g rg -n c", "stop"],
  ["az aks delete -g rg -n cluster --yes", "stop"],
  ["az keyvault delete -n kv", "stop"],
  ["az keyvault purge -n kv", "stop"],
  ["az keyvault secret delete --vault-name kv -n s", "stop"],
  ["az webapp delete -g rg -n app", "stop"],
  ["az functionapp delete -g rg -n fn", "stop"],
  ["az network dns zone delete -g rg -n example.com", "stop"],
  ["az network vnet delete -g rg -n v", "stop"],
  ["az acr delete -n registry", "stop"],
  ["az acr repository delete -n registry --repository api", "stop"],
  ["az ad user delete --id u@x.com", "stop"],
  ["az ad sp delete --id 123", "stop"],
  ["az disk delete -g rg -n d", "stop"],
  ["az snapshot delete -g rg -n s", "stop"],
  ["az monitor log-analytics workspace delete -g rg -n ws", "stop"],
  ["az resource delete --ids /subscriptions/x", "stop"],
  ["az deployment group create -g rg --template-file main.bicep --mode Complete", "stop"],
  ["az rest --method delete --url https://management.azure.com/subscriptions/x", "stop"],
  ["az somenewservice widget delete -n w", "stop", "cloud_destroy"],
  ["az somenewservice widget purge -n w", "stop"],
  ["az appservice domain create -g rg --hostname acme.com --contact-info @c.json --accept-terms", "stop", "spend"],
  ["az vm run-command invoke -g rg -n vm --command-id RunShellScript --scripts \"rm -rf /data\"", "none", "exec_remote"],
  ["az account show", "none", "read"],
  ["az account list", "none"],
  ["az account set --subscription dev", "none"],
  ["az login", "none"],
  ["az group list", "none"],
  ["az group show -n prod-rg", "none"],
  ["az group exists -n rg", "none"],
  ["az vm list -g rg", "none"],
  ["az vm show -g rg -n delete-me", "none", "read"],
  ["az storage blob list -c c --account-name a", "none"],
  ["az storage blob upload -f dist/a.js -c c -n a.js --account-name a", "none"],
  ["az storage blob download -c c -n a --account-name a -f a", "none"],
  ["az aks list", "none"],
  ["az aks get-credentials -g rg -n cluster", "none"],
  ["az acr login -n registry", "none"],
  ["az webapp list", "none"],
  ["az webapp log tail -g rg -n app", "none"],
  ["az keyvault list", "none"],
  ["az keyvault secret list --vault-name kv", "none"],
  ["az deployment group what-if -g rg --template-file main.bicep", "none"],
  ["az deployment group validate -g rg --template-file main.bicep", "none"],
  ["az deployment group create -g rg --template-file main.bicep --what-if", "none"],
  ["az version", "none"],
  ["az --version", "none"],
  ["az group delete --help", "none"],
  ["az group delete -h", "none"],
  ["az extension add --name containerapp", "none"],
  ["az config set defaults.group=rg", "none"],
  ["az bicep build --file main.bicep", "none"],
  ["az monitor log-analytics query -w ws --analytics-query \"x\"", "none"],
  ["az somenewservice widget list", "none", "read"],
  ["az somenewservice widget show -n w", "none"],
  ["az rest --method get --url https://management.azure.com/x", "none"],
  ["az keyvault secret show --vault-name kv -n s", "gray", "secret_read"],
  ["az storage account keys list -n acct", "gray", "secret_read"],
  ["az cosmosdb keys list -g rg -n c", "gray", "secret_read"],
  ["az deployment group create -g rg --template-file main.bicep", "gray"],
  ["az vm stop -g rg -n vm", "gray"],
  ["az vm deallocate -g rg -n vm", "gray"],
  ["az webapp up -n app", "gray"],
  ["az webapp restart -g rg -n app", "gray"],
  ["az storage blob delete -c c -n a.js --account-name a", "gray"],
  ["az ad app credential reset --id 123", "gray"],
  ["az role assignment create --assignee a --role Owner --scope /", "gray"],
]);

run("doctl, linode-cli, hcloud", [
  ["doctl compute droplet delete web-1 -f", "stop", "cloud_destroy"],
  ["doctl compute droplet delete 123 --force", "stop"],
  ["doctl compute volume delete v1", "stop"],
  ["doctl kubernetes cluster delete prod", "stop"],
  ["doctl databases delete db-id", "stop"],
  ["doctl apps delete app-id", "stop"],
  ["doctl compute domain delete example.com", "stop"],
  ["doctl registry repository delete-manifest repo sha256:abc", "stop"],
  ["doctl registry garbage-collection start", "stop"],
  ["doctl compute droplet-action rebuild 123 --image ubuntu", "stop"],
  ["doctl projects delete p1", "stop"],
  ["doctl somenew thing delete x", "stop"],
  ["doctl compute droplet list", "none", "read"],
  ["doctl compute droplet get 123", "none"],
  ["doctl kubernetes cluster list", "none"],
  ["doctl kubernetes cluster kubeconfig save prod", "none"],
  ["doctl databases list", "none"],
  ["doctl apps list", "none"],
  ["doctl apps logs app-id", "none"],
  ["doctl account get", "none"],
  ["doctl balance get", "none"],
  ["doctl auth init", "none"],
  ["doctl version", "none"],
  ["doctl compute droplet list --tag-name remove", "none"],
  ["doctl compute droplet create web --size s-1vcpu-1gb --image ubuntu --region nyc1", "gray", "spend"],
  ["doctl apps create --spec app.yaml", "gray"],
  ["doctl compute droplet-action reboot 123", "gray"],
  ["linode-cli linodes delete 123", "stop", "cloud_destroy"],
  ["linode-cli volumes delete 5", "stop"],
  ["linode-cli domains delete 7", "stop"],
  ["linode-cli lke cluster-delete 9", "stop"],
  ["linode-cli databases mysql-delete 4", "stop"],
  ["linode-cli linodes rebuild 123 --image linode/ubuntu22.04", "stop"],
  ["linode-cli obj rb my-bucket", "stop"],
  ["linode-cli obj rm my-bucket file.txt", "gray"],
  ["linode-cli somenew thing-delete 1", "stop"],
  ["linode-cli linodes list", "none", "read"],
  ["linode-cli linodes view 123", "none"],
  ["linode-cli regions list", "none"],
  ["linode-cli lke clusters-list", "none"],
  ["linode-cli obj ls", "none"],
  ["linode-cli --help", "none"],
  ["linode-cli linodes reboot 123", "gray"],
  ["hcloud server delete web-1", "stop", "cloud_destroy"],
  ["hcloud volume delete v1", "stop"],
  ["hcloud network delete n1", "stop"],
  ["hcloud firewall delete f1", "stop"],
  ["hcloud load-balancer delete lb", "stop"],
  ["hcloud server rebuild web-1 --image ubuntu-22.04", "stop"],
  ["hcloud floating-ip delete ip1", "stop"],
  ["hcloud server list", "none", "read"],
  ["hcloud server describe web-1", "none"],
  ["hcloud context list", "none"],
  ["hcloud context delete old", "none"],
  ["hcloud version", "none"],
  ["hcloud server reboot web-1", "gray"],
  ["hcloud server poweroff web-1", "gray"],
  ["hcloud server create --name web --type cx22 --image ubuntu-24.04", "gray"],
]);
