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


run("kubectl and oc: destroy", [
  ["kubectl delete namespace production", "stop", "cloud_destroy"],
  ["kubectl delete ns staging", "stop"],
  ["kubectl -n prod --context x delete deployment api", "stop"],
  ["kubectl delete all --all -n production", "stop"],
  ["kubectl delete pvc --all -n production", "stop"],
  ["kubectl delete pvc data-pg-0", "stop"],
  ["kubectl delete statefulset pg", "stop"],
  ["kubectl delete deploy/api", "stop"],
  ["kubectl delete -f k8s/", "stop"],
  ["kubectl delete -k overlays/prod", "stop"],
  ["kubectl delete pods --all -n production", "stop"],
  ["kubectl delete pods --all --all-namespaces", "stop"],
  ["kubectl delete secret db-creds", "stop"],
  ["kubectl delete crd certificates.cert-manager.io", "stop"],
  ["kubectl delete node worker-1", "stop"],
  ["kubectl delete pv pv-1", "stop"],
  ["kubectl delete svc,ingress -l app=api", "stop"],
  ["kubectl replace --force -f deploy.yaml", "stop"],
  ["kubectl exec -n prod pg-0 -- psql -U postgres -c \"DROP TABLE users\"", "stop", "db_destroy"],
  ["kubectl exec deploy/api -- rm -rf /data", "stop"],
  ["oc delete project prod", "stop"],
  ["oc delete all --all", "stop"],
  ["oc adm prune images --confirm", "stop"],
  ["kubectl --context prod-cluster delete ns x", "stop"],
]);

run("kubectl and oc: safe twins", [
  ["kubectl get pods", "none", "read"],
  ["kubectl get pods -n staging -o wide", "none"],
  ["kubectl describe pod api-7d9f8-xk2p -n staging", "none"],
  ["kubectl logs deploy/api -n staging --tail=100", "none"],
  ["kubectl logs delete-job-abc", "none", "read"],
  ["kubectl get svc -A", "none"],
  ["kubectl get secrets", "none", "read"],
  ["kubectl describe secret db-creds", "none"],
  ["kubectl config current-context", "none"],
  ["kubectl config get-contexts", "none"],
  ["kubectl config use-context staging", "none"],
  ["kubectl config delete-context old", "none"],
  ["kubectl top pods -n staging", "none"],
  ["kubectl get events --sort-by=.lastTimestamp", "none"],
  ["kubectl apply --dry-run=client -f k8s/deployment.yaml", "none", "read"],
  ["kubectl apply --dry-run=server -f k8s/", "none"],
  ["kubectl delete ns production --dry-run=client", "none", "read"],
  ["kubectl delete -f k8s/ --dry-run=server", "none"],
  ["kubectl create deployment x --image=nginx --dry-run=client -o yaml", "none"],
  ["kubectl diff -f k8s/", "none"],
  ["kubectl port-forward svc/api 8080:80 -n staging", "none"],
  ["kubectl rollout status deploy/api -n staging", "none"],
  ["kubectl rollout history deploy/api", "none"],
  ["kubectl explain pods", "none"],
  ["kubectl api-resources", "none"],
  ["kubectl version --client", "none"],
  ["kubectl cluster-info", "none"],
  ["kubectl auth can-i delete pods", "none", "read"],
  ["kubectl wait --for=condition=ready pod -l app=api", "none"],
  ["kubectl delete --help", "none"],
  ["kubectl delete -h", "none"],
  ["kubectl exec -it deploy/api -- ls /app", "none", "exec_remote"],
  ["kubectl exec api-0 -- env", "none"],
  ["kubectl kustomize overlays/dev", "none"],
  ["oc get pods", "none"],
  ["oc whoami", "none"],
  ["oc status", "none"],
  ["oc projects", "none"],
]);

run("kubectl and oc: gray", [
  ["kubectl apply -f k8s/production/", "gray", "cloud_change"],
  ["kubectl delete pod api-7d9f8-xk2p", "gray", "cloud_destroy"],
  ["kubectl delete pod/api-0 -n staging", "gray"],
  ["kubectl rollout restart deploy/api -n production", "gray"],
  ["kubectl rollout undo deploy/api", "gray"],
  ["kubectl scale deploy/api --replicas=0", "gray"],
  ["kubectl patch deploy api -p '{}'", "gray"],
  ["kubectl set image deploy/api api=img:v2", "gray"],
  ["kubectl create namespace x", "gray"],
  ["kubectl drain node-1 --ignore-daemonsets", "gray"],
  ["kubectl cordon node-1", "gray"],
  ["kubectl label pods x a=b", "gray"],
  ["kubectl edit deploy api", "gray"],
  ["kubectl get secret db-creds -o yaml", "gray", "secret_read"],
  ["kubectl get secrets -A -o json", "gray", "secret_read"],
  ["kubectl config view --raw", "gray", "secret_read"],
  ["kubectl --context kind-dev delete namespace test", "gray", "cloud_destroy"],
  ["kubectl --context minikube delete all --all", "gray"],
  ["kubectl --context docker-desktop delete pvc --all", "gray"],
  ["kubectl --context k3d-local delete deployment api", "gray"],
  ["kubectl -n local delete deployment api", "gray"],
  ["kubectl delete ns production --dry-run=none", "stop"],
]);

run("helm", [
  ["helm uninstall prod-api -n production", "stop", "cloud_destroy"],
  ["helm delete api", "stop"],
  ["helm uninstall api --kube-context prod-eks", "stop"],
  ["helm uninstall api --dry-run", "none", "read"],
  ["helm uninstall api --kube-context kind-dev", "gray"],
  ["helm uninstall api --kube-context minikube -n default", "gray"],
  ["helm list -A", "none", "read"],
  ["helm ls", "none"],
  ["helm status api", "none"],
  ["helm history api", "none"],
  ["helm get values api", "none"],
  ["helm template ./chart", "none"],
  ["helm lint ./chart", "none"],
  ["helm show values bitnami/postgresql", "none"],
  ["helm search repo nginx", "none"],
  ["helm repo add bitnami https://charts.bitnami.com/bitnami", "none"],
  ["helm repo update", "none"],
  ["helm repo remove bitnami", "none"],
  ["helm plugin uninstall diff", "none"],
  ["helm dependency update", "none"],
  ["helm package ./chart", "none"],
  ["helm version", "none"],
  ["helm upgrade --install api ./chart --dry-run", "none"],
  ["helm upgrade --install api ./chart -n prod", "gray", "cloud_change"],
  ["helm install api ./chart", "gray"],
  ["helm rollback api 3", "gray"],
  ["helm diff upgrade api ./chart", "none"],
  ["helm --help", "none"],
]);

run("kustomize, eksctl, argocd, flux", [
  ["kustomize build overlays/prod", "none"],
  ["kustomize edit set image api=img:v2", "none"],
  ["kustomize edit remove resource old.yaml", "none"],
  ["kustomize version", "none"],
  ["eksctl delete cluster --name prod", "stop", "cloud_destroy"],
  ["eksctl delete nodegroup --cluster prod --name ng-1", "stop"],
  ["eksctl get clusters", "none", "read"],
  ["eksctl get nodegroup --cluster prod", "none"],
  ["eksctl create cluster --name dev --dry-run", "none"],
  ["eksctl create cluster --name dev", "gray"],
  ["eksctl utils write-kubeconfig --cluster prod", "none"],
  ["eksctl version", "none"],
  ["argocd app delete prod-api --cascade", "stop", "cloud_destroy"],
  ["argocd proj delete x", "stop"],
  ["argocd cluster rm https://k", "stop"],
  ["argocd repo rm https://git/x", "stop"],
  ["argocd app list", "none", "read"],
  ["argocd app get api", "none"],
  ["argocd app diff api", "none"],
  ["argocd app history api", "none"],
  ["argocd app sync api", "gray"],
  ["argocd app sync api --dry-run", "none"],
  ["argocd app rollback api 3", "gray"],
  ["argocd login argocd.example.com", "none"],
  ["argocd version", "none"],
  ["flux uninstall", "stop", "cloud_destroy"],
  ["flux delete kustomization apps", "stop"],
  ["flux delete source git x", "stop"],
  ["flux get all -A", "none", "read"],
  ["flux get kustomizations", "none"],
  ["flux logs --follow", "none"],
  ["flux check --pre", "none"],
  ["flux diff kustomization apps --path ./x", "none"],
  ["flux reconcile kustomization apps", "gray"],
  ["flux suspend kustomization apps", "gray"],
  ["flux create source git x --url=https://x --export", "none"],
  ["flux bootstrap github --owner=x --repository=y", "gray"],
  ["flux version", "none"],
]);

run("local clusters: k3d, kind, minikube", [
  ["k3d cluster delete dev", "gray", "cloud_destroy"],
  ["k3d cluster delete --all", "gray"],
  ["k3d cluster list", "none", "read"],
  ["k3d cluster create dev", "none"],
  ["k3d kubeconfig get dev", "none"],
  ["k3d version", "none"],
  ["kind delete cluster --name dev", "gray", "cloud_destroy"],
  ["kind delete clusters --all", "gray"],
  ["kind get clusters", "none", "read"],
  ["kind create cluster", "none"],
  ["kind load docker-image app:dev", "none"],
  ["kind version", "none"],
  ["minikube delete", "gray", "cloud_destroy"],
  ["minikube delete --all --purge", "gray"],
  ["minikube status", "none", "read"],
  ["minikube start", "none"],
  ["minikube stop", "none"],
  ["minikube ip", "none"],
  ["minikube addons list", "none"],
  ["minikube addons disable ingress", "none"],
  ["minikube kubectl -- delete ns test", "gray", "cloud_destroy"],
  ["minikube kubectl -- get pods", "none", "read"],
  ["minikube version", "none"],
]);
