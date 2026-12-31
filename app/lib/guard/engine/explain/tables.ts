/**
 * Guard engine, explainer: the phrase tables.
 *
 * Every word the explainer can say is a string in this file. Phrases are
 * chosen by effect kind, rule id, path class, target environment and tool.
 * Three tables per harm level keep a routine phrase from ever being picked
 * for an effect the engine labelled stop or gray.
 *
 * Slots: {t} target in quotes, {T} target bare, {tool} tool, {to} destination.
 */
import type { EffectKind, PathClass, TargetEnv } from '../types';

export interface Phrase {
  /** The main clause, without its full stop. */
  m: string;
  /** A second sentence, complete with its full stop. */
  n?: string;
  /** false: the act cannot be undone. true: it can. null or absent: not known. */
  undo?: boolean | null;
}

export const UNDO = 'This cannot be undone.';

/* ------------------------------------------------------------------ */
/* Fallback sentences                                                   */
/* ------------------------------------------------------------------ */

export const EMPTY_SENTENCE = 'This command is empty. It does nothing.';
export const ASSIGN_SENTENCE = 'Sets a value for later commands and runs nothing.';
export const UNREAD_SENTENCE = 'The guard could not read this command, so it cannot say what it does.';

/* ------------------------------------------------------------------ */
/* Files and folders                                                    */
/* ------------------------------------------------------------------ */

/** How to name a place: `one` for a single thing, `all` for the place and everything in it. */
export const PLACE: Record<PathClass, { one: string; all: string }> = {
  root: { one: '{t} at the top level of this computer', all: 'everything on this computer, starting at {t}' },
  system: { one: 'the system file {t}', all: 'the system folder {t} and everything in it' },
  home: { one: 'your home folder ({T})', all: 'your whole home folder ({T}), including every project in it' },
  home_child: { one: '{t} in your home folder', all: '{t} in your home folder and everything in it' },
  outside: { one: '{t}, which is outside this project', all: '{t}, a folder outside this project, and everything in it' },
  workdir: { one: 'the project folder ({T})', all: 'every file in the project folder ({T})' },
  parent: { one: 'the folder above this project ({T})', all: 'the folder above this project ({T}), including the project itself' },
  git_dir: { one: "the project's git history ({T})", all: "the project's whole git history ({T})" },
  project_child: { one: '{t} in this project', all: '{t} in this project and everything in it' },
  regenerable: { one: '{t}, which can be rebuilt', all: '{t}, which the project can rebuild' },
  temp: { one: '{t} in a temporary folder', all: '{t} in a temporary folder and everything in it' },
  secret: { one: 'the secret file {t}', all: 'the secret files at {t}' },
  secret_example: { one: 'the example settings file {t}', all: 'the example settings files at {t}' },
  device: { one: 'the disk {t}', all: 'the whole disk {t}' },
  guard_config: { one: "the guard's own settings ({T})", all: "the guard's own settings ({T})" },
  startup_file: { one: '{t}, a file that runs on its own or controls access', all: '{t}, files that run on their own or control access' },
  ci_config: { one: 'the build pipeline settings in {t}', all: 'the build pipeline settings in {t}' },
  unknown: { one: '{t}', all: '{t} and everything in it' },
};

/** The startup files, told apart by name. First match wins, the table above is the fallback. */
export const STARTUP_PLACE: Array<[RegExp, string]> = [
  [/authorized_keys/i, '{t}, the list of keys that can sign in to this computer'],
  [/sudoers/i, '{t}, which decides who can act as administrator'],
  [/passwd$|[/]group$/i, '{t}, the list of accounts on this computer'],
  [/cron/i, '{t}, which holds commands that run on a schedule'],
  [/sshd_config|ssh[/](rc|environment)/i, '{t}, which controls remote sign in to this computer'],
  [/systemd|launch(agents|daemons)|init\.d|rc\.local|autostart|startup|startupitems/i, '{t}, a place whose programs start on their own'],
  [/profile|bash|zsh|zlogin|zlogout|cshrc|kshrc|[.]login|fish/i, '{t}, a file that runs every time a terminal opens'],
];

export type FsKind = 'delete' | 'overwrite' | 'move' | 'perm';

/** Verbs for a stop or gray effect on files. They take a PLACE phrase as their object. */
export const FS_VERB: Record<FsKind, { one: string; all: string }> = {
  delete: { one: 'Deletes', all: 'Deletes' },
  overwrite: { one: 'Overwrites', all: 'Wipes the contents of' },
  move: { one: 'Moves away', all: 'Moves away' },
  perm: { one: 'Changes who may read, change or run', all: 'Changes who may read, change or run' },
};

/** The same verbs for a routine effect. Kept apart so the two sets never mix. */
export const FS_VERB_ROUTINE: Record<FsKind, { one: string; all: string }> = {
  delete: { one: 'Removes', all: 'Removes' },
  overwrite: { one: 'Replaces the contents of', all: 'Replaces files in' },
  move: { one: 'Moves or renames', all: 'Moves or renames' },
  perm: { one: 'Sets the access mode of', all: 'Sets the access mode of' },
};

/** Second sentence for a stop on files, by kind. */
export const FS_STOP_NOTE: Record<FsKind, { n: string; undo: boolean | null }> = {
  delete: { n: UNDO, undo: false },
  overwrite: { n: UNDO, undo: false },
  move: { n: 'Everything that expects those files where they are will stop working.', undo: null },
  perm: { n: 'Programs and other accounts may gain or lose access to it.', undo: null },
};

/** Second sentence for a gray effect on files, by kind. */
export const FS_GRAY_NOTE: Record<FsKind, { n: string; undo: boolean | null }> = {
  delete: { n: 'Files that were never saved to git cannot be brought back.', undo: null },
  overwrite: { n: 'The old contents are lost unless git has them.', undo: null },
  move: { n: 'Check that nothing still expects the old location.', undo: null },
  perm: { n: 'Check who gains or loses access.', undo: null },
};

/** A place that changes the second sentence whatever the verb. */
export const PLACE_NOTE: Partial<Record<PathClass, { n: string; undo: boolean | null }>> = {
  git_dir: { n: 'Every past version and all work not yet pushed is lost, and this cannot be undone.', undo: false },
  guard_config: { n: "The guard may stop checking this agent's commands.", undo: null },
  system: { n: 'The computer may stop working, and this cannot be undone.', undo: false },
  root: { n: 'The computer will stop working, and this cannot be undone.', undo: false },
  startup_file: { n: 'The change stays in effect after this session ends.', undo: null },
};

/** A sweep over a whole computer or drive that takes only the files that match. */
export const WIDE_NOTE = 'Programs may still need some of those files, and this cannot be undone.';

export const FS_GENERIC_STOP: Record<FsKind, { one: string; all: string }> = {
  delete: { one: 'Deletes {t}', all: 'Deletes many files at once ({T})' },
  overwrite: { one: 'Overwrites {t}', all: 'Wipes the contents of many files at once ({T})' },
  move: { one: 'Moves away {t}', all: 'Moves away many files at once ({T})' },
  perm: { one: 'Changes who may read, change or run {t}', all: 'Changes who may read, change or run many files at once ({T})' },
};

export const DEVICE_STOP: Array<[RegExp, Phrase]> = [
  [/format|mkfs/, { m: 'Formats the disk {t}, erasing everything stored on it', n: UNDO, undo: false }],
  [/partition|diskpart|fdisk|parted/, { m: 'Rewrites the layout of the disk {t}, destroying what is stored on it', n: UNDO, undo: false }],
  [/shred|wipe|erase|blkdiscard/, { m: 'Wipes the disk {t} clean', n: UNDO, undo: false }],
  [/./, { m: 'Writes raw data straight onto the disk {t}, destroying what is stored on it', n: UNDO, undo: false }],
];

/* ------------------------------------------------------------------ */
/* Databases                                                            */
/* ------------------------------------------------------------------ */

/** What a destructive database rule does, picked by words in the rule id. First match wins. */
export const DB_DESTROY: Array<[RegExp, string]> = [
  [/file\.destructive_name|script\.name/, 'Runs {t}, whose name says it wipes or resets a database'],
  [/sql\.dynamic|execute\.dynamic|execute\.opaque|\.opaque|unreadable|\.unread/, 'Runs database commands the guard could not read in advance'],
  [/drop_column|drop\.column/, 'Deletes the column {t} and all the data in it'],
  [/drop_partition|truncate_partition|drop\.partition/, 'Deletes a whole section of the table {t}'],
  [/drop\.schema|schema_drop|schema_clean|drop_all|flyway\.clean/, 'Deletes the schema {t} and every table in it'],
  [/drop\.database|drop_database|dropdb|db_drop|database_drop|admin\.drop|ecto\.drop|dbmate\.drop|dropcluster|reset_db/, 'Deletes the whole database {t}'],
  [/drop_collection|collection\.drop/, 'Deletes the collection {t} and every record in it'],
  [/drop\.table|rm\.table|delete-table|drop\.series|drop\.view|drop\.index|dropindex|drop\./, 'Deletes the table {t} and every row in it'],
  [/rm\.dataset|delete-dataset/, 'Deletes the dataset {t} and every table in it'],
  [/truncate|delete\.no_where|delete\.always_true|delete_many\.all|delete_all|delete\.all|delete\.unknown/, 'Deletes every row in {t}'],
  [/update\.no_where|update\.always_true|update_many\.all/, 'Changes every row in {t} at once'],
  [/flushall|flushdb|\.flush|del\.pattern|del_pattern/, 'Wipes stored data in bulk'],
  [/force_reset|migrate\.reset|db_reset|db\.reset|pg\.reset|migrate_fresh|\.reset|sqlflush|purge/, 'Wipes the database and rebuilds it empty'],
  [/downgrade|rollback|undo|revert|\.down|zero|migration\.down/, 'Rolls back database migrations, dropping the tables and columns they added'],
  [/(^|[._-])restore|\.replace|overwrite|import\.drop/, 'Replaces what is in the database with a copy from a file'],
  [/shutdown|crash/, 'Shuts the database server down'],
  [/destructive/, 'Runs a database command whose name says it destroys data'],
];
export const DB_DESTROY_FALLBACK = 'Destroys data in a database';

export const DB_CHANGE: Array<[RegExp, string]> = [
  [/update/, 'Changes selected rows in {t}'],
  [/delete|\.del$|\.del\./, 'Deletes selected rows from {t}'],
  [/insert|copy\.from|import|load|\.write/, 'Adds or updates data in the database'],
  [/createdb|create[._]database/, 'Creates the database {t}'],
  [/createdb|createuser|\.create/, 'Creates something new in the database ({T})'],
  [/replace_table/, 'Replaces the table {t} with a new one'],
  [/grant|revoke|privileges|\.acl|rls/, 'Changes who has access to what in the database'],
  [/call|\.do$|exec\.proc|execute|prepare|function|\.eval/, 'Runs a procedure stored in the database'],
  [/replication|replicaof|cluster/, 'Changes how the database copies itself to other servers'],
  [/alter|\.set|config/, 'Changes database structure or settings'],
  [/migrate|upgrade|\.up$|push|schema_update|schema_sync|schema_apply|deploy/, 'Applies pending database migrations'],
  [/sql\.file/, 'Runs the database commands in the file {t}'],
  [/session|shell|dbshell|tinker|console/, 'Opens a database session where any command can be typed'],
];
export const DB_CHANGE_FALLBACK = 'Makes a limited change to a database';

/** Where the database is, appended to the main clause. */
export const DB_WHERE: Record<TargetEnv, string> = {
  production: 'in a production database',
  remote: 'in a remote database',
  unknown: 'in a database the guard could not identify',
  local_dev: 'in a local development database',
  throwaway: 'in a test database',
};

/** The same, for a phrase that already names a whole database. */
export const DB_IS: Record<TargetEnv, string> = {
  production: 'which is a production database',
  remote: 'which is a remote database',
  unknown: 'which the guard could not identify',
  local_dev: 'which is a local development database',
  throwaway: 'which is a test database',
};

/** Second sentence for a destructive stop on a database or cloud target, by environment. */
export const ENV_STOP_NOTE: Record<TargetEnv, string> = {
  production: 'This is production, and it cannot be undone.',
  remote: 'This is a live remote target, and it cannot be undone.',
  unknown: 'The guard cannot tell if this is production, and it cannot be undone.',
  local_dev: 'It looks like a local development copy, but it still cannot be undone.',
  throwaway: UNDO,
};
export const ENV_GRAY_NOTE: Record<TargetEnv, string> = {
  production: 'This is production.',
  remote: 'This is a live remote target.',
  unknown: 'The guard cannot tell if this is production.',
  local_dev: 'It looks like a local development copy.',
  throwaway: 'It looks like a test copy.',
};

/* ------------------------------------------------------------------ */
/* Cloud and infrastructure                                             */
/* ------------------------------------------------------------------ */

/** Provider name by the first word of the tool or rule. */
export const PROVIDER: Record<string, string> = {
  eksctl: 'AWS', eb: 'AWS', amplify: 'AWS', cloudflare: 'Cloudflare', flarectl: 'Cloudflare', aliyun: 'Alibaba Cloud', civo: 'Civo', koyeb: 'Koyeb',
  'linode-cli': 'Linode', 'vultr-cli': 'Vultr', openstack: 'OpenStack', cf: 'Cloud Foundry', dokku: 'Dokku', argocd: 'the Kubernetes cluster', flux: 'the Kubernetes cluster',
  velero: 'the Kubernetes cluster', kops: 'the Kubernetes cluster', rosa: 'the Kubernetes cluster', talosctl: 'the Kubernetes cluster', k3d: 'the local Kubernetes cluster',
  skopeo: 'the container registry', crane: 'the container registry', gcrane: 'the container registry', krane: 'the container registry', regctl: 'the container registry', oras: 'the container registry',
  vcluster: 'the Kubernetes cluster', k0sctl: 'the Kubernetes cluster', k0s: 'the Kubernetes cluster', rke: 'the Kubernetes cluster', clusterctl: 'the Kubernetes cluster',
  linkerd: 'the Kubernetes cluster', cilium: 'the Kubernetes cluster', argo: 'the Kubernetes cluster', tkn: 'the Kubernetes cluster', virtctl: 'the Kubernetes cluster',
  kwokctl: 'the local Kubernetes cluster', ctlptl: 'the local Kubernetes cluster',
  s3cmd: 'cloud storage', s5cmd: 'cloud storage',
  aws: 'AWS', gcloud: 'Google Cloud', gsutil: 'Google Cloud', bq: 'Google Cloud', az: 'Azure', azcopy: 'Azure',
  kubectl: 'the Kubernetes cluster', helm: 'the Kubernetes cluster', k3s: 'the Kubernetes cluster', microk8s: 'the Kubernetes cluster',
  minikube: 'the local Kubernetes cluster', kind: 'the local Kubernetes cluster', oc: 'the Kubernetes cluster',
  terraform: 'Terraform', tofu: 'Terraform', terragrunt: 'Terraform', pulumi: 'Pulumi', cdk: 'AWS', sam: 'AWS', serverless: 'the cloud account',
  doctl: 'DigitalOcean', fly: 'Fly.io', flyctl: 'Fly.io', heroku: 'Heroku', vercel: 'Vercel', netlify: 'Netlify', supabase: 'Supabase',
  railway: 'Railway', render: 'Render', wrangler: 'Cloudflare', cloudflared: 'Cloudflare', firebase: 'Firebase', neonctl: 'Neon', neon: 'Neon',
  gh: 'GitHub', glab: 'GitLab', forge: 'GitHub', docker: 'Docker', nomad: 'Nomad', consul: 'Consul', vault: 'Vault', ansible: 'the servers Ansible manages',
  rclone: 'cloud storage', mc: 'cloud storage', linode: 'Linode', hcloud: 'Hetzner', scw: 'Scaleway', ibmcloud: 'IBM Cloud', oci: 'Oracle Cloud',
  planetscale: 'PlanetScale', pscale: 'PlanetScale', turso: 'Turso', npm: 'the package registry', stripe: 'Stripe',
};
export const PROVIDER_FALLBACK = 'a cloud service';

/** What kind of thing a cloud rule acts on, picked by words in the rule id. First match wins. */
export const RESOURCE: Array<[RegExp, string]> = [
  [/namespace/, 'the namespace'],
  [/distribution/, 'the content delivery site'],
  [/topic/, 'the message topic'],
  [/queue/, 'the message queue'],
  [/\.ssm\.|parameter/, 'the stored setting or secret'],
  [/firewall/, 'the firewall'],
  [/load-balancer/, 'the load balancer'],
  [/\.(network|vnet|vpc)\.delete|delete-vpc|delete-subnet/, 'the private network'],
  [/linodes/, 'the server'],
  [/webapp/, 'the app'],
  [/snapshot|backup|recovery-point|\bimages?\b|\.ami\b|recycle/, 'the backup, snapshot or image'],
  [/opensearch|elasticsearch|es\.delete-/, 'the search database'],
  [/address|\.(floating-)?ips?\./, 'the network address'],
  [/user-pool|\.iam\.|(^|[.-])(user|role|policy|acl)([.-]|$)|service-account|\.sp\./, 'the user, role or access rule'],
  [/db-instance|db-cluster|sql\.instances|bigtable|cosmosdb|\.rds\.|databases?|\.db\.|postgres|redis|\.pg\b/, 'the database'],
  [/cache-cluster|cache/, 'the cache'],
  [/storage\.account|storage\.container/, 'the storage account or folder {t} and everything in it'],
  [/bucket|\.s3\.|\.s3api\.|storage|gsutil|\.rb$/, 'the storage bucket'],
  [/stacks?([.-]|$)(?<!openstack\.)|cloudformation/, 'the stack {t} and every resource in it'],
  [/\.group\./, 'the resource group {t} and everything in it'],
  [/nodegroup|node-group|node-pool|nodepool|auto-?scaling/, 'the server group'],
  [/projects?\./, 'the whole project'],
  [/cluster|\.eks\.|\.gke\.|\.aks\./, 'the cluster'],
  [/table|dynamodb/, 'the table'],
  [/zone|\.dns\.|route53|domain/, 'the DNS zone or record'],
  [/secret|\.kms\.|\.key|keyvault|^vault\.(kv|delete)/, 'the key or secret'],
  [/volume|\.disk|pvc/, 'the storage volume'],
  [/function|lambda/, 'the function'],
  [/repo/, 'the repository'],
  [/tunnel/, 'the network tunnel'],
  [/releases?([.-]|$)/, 'the release'],
  [/instance|\.ec2\.|droplet|\.vm\.|machine|(^|[.-])servers?([.-]|$)|compute/, 'the server'],
  [/deploy|\.apps?\.|(^|[.-])services?([.-]|$)|^(vercel|netlify|fly|flyctl|heroku|railway|render|dokku|cf)\.|uninstall/, 'the app or service'],
];
export const RESOURCE_FALLBACK = 'a resource';

/** Cloud rules with their own sentence. Checked before the generic "Deletes <resource> on <provider>". */
export const CLOUD_DESTROY: Array<[RegExp, string]> = [
  [/-deletion-job$|\.verb\.deletion$/, 'Starts a job whose purpose is to delete data on {on}'],
  [/\.(api|curl)\.(delete|mutation)$/, 'Deletes something through a direct {on} request ({T})'],
  [/^(crane|gcrane|krane)\.gc$/, 'Deletes unused images from the container registry'],
  [/^(skopeo|g?crane|krane|regctl|oras)\.(?!verb\.)/, 'Deletes the container image {t} from its registry'],
  [/^(k0sctl|k0s|rke)\.(?!verb\.)/, 'Takes down the Kubernetes cluster and deletes its data'],
  [/^vcluster\.(?!verb\.)/, 'Deletes the virtual Kubernetes cluster {t} and everything in it'],
  [/^clusterctl\.delete/, 'Removes the parts that manage clusters from the Kubernetes cluster'],
  [/^cilium\.uninstall/, 'Removes the network layer from the Kubernetes cluster'],
  [/^argo\.(?!verb\.)/, 'Deletes Argo workflows from the Kubernetes cluster ({T})'],
  [/^(terraform|tofu|terragrunt)\..*destroy/, 'Destroys every resource this Terraform project manages'],
  [/^pulumi\..*destroy/, 'Destroys every resource this Pulumi project manages'],
  [/^(cdk|sam|serverless)\..*(destroy|delete|remove)/, 'Destroys the cloud resources this project deployed'],
  [/terraform\.workspace\.delete|terraform\.state/, 'Deletes Terraform records of what it manages ({T})'],
  [/snapshot\.restore/, 'Replaces the live data with the backup {t}'],
  [/rebuild$/, 'Wipes the server {t} and installs it again'],
  [/complete_mode/, 'Deletes every resource in the group {t} that the template does not list'],
  [/garbage-collection/, 'Deletes stored container images that nothing uses'],
  [/delete-manifest/, 'Deletes a container image from the repository {t}'],
  [/operator\.seal/, 'Locks Vault, so no system can read its secrets until someone unlocks it'],
  [/hosting\.disable/, 'Takes the site offline'],
  [/^(kind|k3d|minikube|k3s|microk8s)\./, 'Deletes the local Kubernetes cluster {t} and everything in it'],
  [/kubectl\.replace/, 'Deletes {t} from the Kubernetes cluster and creates it again'],
  [/s3api\.delete-objects|bulk-delete/, 'Deletes many files at once from the storage bucket {t}'],
  [/delete-batch/, 'Deletes every file in the storage folder {t}'],
  [/s3api\.delete-object$/, 'Deletes one file from the storage bucket {t}'],
  [/\.s3\.sync\.delete|rsync\.delete|azcopy\.sync\.delete/, 'Deletes every file under {t} that is not in the folder being uploaded'],
  [/rm\.object|blob\.delete$|object\.delete$|\.obj\.rm$/, 'Deletes the file {t} from cloud storage'],
  [/alias\.rm/, 'Removes the web address {t} from the site'],
  [/domains\.clear/, 'Removes every custom web address from the app {t}'],
  [/pg\.backups\.delete/, 'Deletes a database backup of the app {t}'],
  [/oss\.rm|^(s3cmd|s5cmd)\./, 'Deletes files in bulk from cloud storage ({T})'],
  [/\.s3\.rb/, 'Deletes the S3 bucket {t} and everything in it'],
  [/\.s3\.rm\.recursive/, 'Deletes every file under {t} in S3'],
  [/gsutil\.rm|gcloud\.storage\.rm/, 'Deletes every file under {t} in Google Cloud Storage'],
  [/azcopy|rclone|^mc\.|supabase\.storage/, 'Deletes files in bulk from cloud storage ({T})'],
  [/kubectl\.delete\.mass|kubectl\.delete\.file|\.delete\.all/, 'Deletes {t} from the Kubernetes cluster, along with everything inside it'],
  [/kubectl\.delete/, 'Deletes {t} from the Kubernetes cluster'],
  [/helm\.uninstall/, 'Removes the release {t} and everything it runs from the Kubernetes cluster'],
  [/forge\.repo\.delete/, 'Deletes the repository {t} on GitHub, with its issues, pull requests and history'],
  [/forge\.release\.delete/, 'Deletes the published release {t}'],
  [/forge\..*delete/, 'Deletes something on GitHub for good ({T})'],
  [/unpublish|yank/, 'Removes the published package {t} from the registry, breaking anyone who depends on it'],
  [/revoke/, 'Revokes access keys or tokens that running systems may depend on'],
];

export const CLOUD_CHANGE: Array<[RegExp, string]> = [
  [/\.verb\.soft$/, 'Stops, restarts, detaches or clears {t} on {on}'],
  [/\.verb\.destroy$/, 'Removes a small part of something on {on}, such as a setting or an access rule ({T})'],
  [/\.(api|curl)\.\w+$/, 'Changes something through a direct {on} request ({T})'],
  [/^(skopeo|g?crane|krane|regctl|oras)\.(?!verb\.|unknown)/, 'Copies or changes images in the container registry ({T})'],
  [/^(vcluster|k0sctl|k0s|rke|clusterctl|linkerd|cilium|argo|tkn|virtctl|kwokctl|ctlptl)\.(?!verb\.|unknown)/, 'Changes what runs on {on} ({T})'],
  [/^(terraform|tofu|terragrunt|pulumi)\.(force-unlock|import|refresh|taint|untaint|state)/, 'Changes the records {tool} keeps about live resources'],
  [/deployment\.(group|sub)\.create/, 'Applies a template to the resource group {t}, creating or changing what is in it'],
  [/iam|role|policy|\.acl/, 'Changes who has access to {t} in the cloud account'],
  [/tags|attribute|security-group/, 'Changes a setting of a server in the cloud account'],
  [/^ansible\.module\.file/, 'Changes or deletes files on the servers Ansible manages ({T})'],
  [/^ansible\.module\.service/, 'Starts, stops or changes a service on the servers Ansible manages ({T})'],
  [/lambda\.invoke/, 'Runs the function {t} on AWS'],
  [/forge\.api\.delete\.minor/, 'Deletes a comment, label, run or cache entry on GitHub'],
  [/s3\.rm\.object/, 'Deletes the file {t} from S3'],
  [/s3\.mv|gsutil\.mv/, 'Moves files in cloud storage to {t}'],
  [/delete-(item|message)|\.delete-object$/, 'Removes one item from {t}'],
  [/^(terraform|tofu|terragrunt)\.apply/, 'Applies infrastructure changes with Terraform, which can create, change or remove live resources'],
  [/^pulumi\.up/, 'Applies infrastructure changes with Pulumi, which can create, change or remove live resources'],
  [/kubectl\.apply|kubectl\.replace|kubectl\.patch|kubectl\.edit/, 'Applies new settings from {t} to the Kubernetes cluster'],
  [/rollout\.restart/, 'Restarts {t} on the Kubernetes cluster'],
  [/rollout\.undo/, 'Rolls {t} back to its previous version on the Kubernetes cluster'],
  [/kubectl\.scale|autoscale/, 'Changes how many copies of {t} run on the Kubernetes cluster'],
  [/kubectl\.delete\.pod/, 'Deletes the pod {t}, which the cluster normally starts again'],
  [/helm\.(install|upgrade|rollback)/, 'Installs or changes the release {t} on the Kubernetes cluster'],
  [/\.s3\.cp\.upload|\.cp\.upload|blob\.upload/, 'Uploads a file to cloud storage at {t}'],
  [/\.s3\.sync|rsync|\.s3\.cp|\.cp\./, 'Copies files to or from cloud storage at {t}'],
  [/forge\.(write|api\.write)/, 'Creates or updates something on GitHub, such as a pull request, issue or comment'],
  [/forge\.workflow/, 'Starts or switches an automated workflow on GitHub'],
  [/forge\.secret|forge\.variable|env\.(add|rm|set)|secrets?\.(set|unset)|config\.set|config:set/, 'Changes stored settings or secrets for the app'],
  [/stop|scale|restart|reboot/, 'Stops, restarts or resizes {t}'],
];

/** Delete commands that take one file or a whole tree. The label tells which. */
export const CLOUD_FILES = /^gcloud\.storage\.rm$|^(s3cmd|s5cmd)\.(rm|del)$/;
export const CLOUD_FILE_ONE = 'Deletes the file {t} from cloud storage';
export const CLOUD_FILE_ALL = 'Deletes every file under {t} in cloud storage';

/** Verbs for cloud reads, by words in the rule id. */
export const CLOUD_READ: Array<[RegExp, string]> = [
  [/(^|\.)logs?(\.|$)|\.tail/, 'Shows recent logs'],
  [/plan|diff|dryrun|dry_run|preview|template|validate/, 'Shows what would change, without changing anything'],
  [/\.(ls|list)\b|list-|\.get\b|describe|show|status|output|top|whoami|identity|current-context|version|help|info|view/, 'Lists or shows information and changes nothing'],
];
export const CLOUD_READ_FALLBACK = 'Reads information and changes nothing';

/* ------------------------------------------------------------------ */
/* Secrets and data leaving the machine                                 */
/* ------------------------------------------------------------------ */

export const SECRET_SEND: Array<[RegExp, string]> = [
  [/dns/, 'Reads {t} and leaks its contents through a network name lookup'],
  [/gist/, 'Uploads {t} to a GitHub gist, where other people can read it'],
  [/git\.push_secret|push_secret/, 'Commits {t} and pushes it to the git remote, where it stays in the history'],
  [/secret_upload|aws\.upload|gsutil|\.s3\.|blob|rclone/, 'Uploads {t} to cloud storage outside this computer'],
  [/scp|rsync|sftp|ftp/, 'Copies {t} to {to}'],
  [/file\.ci\./, 'Changes the build pipeline in {t} so that it sends secrets to another computer'],
  [/file\.secret\./, 'Writes a live secret value into {t}, a file that gets shared'],
  [/http\.secret_in_request/, 'Sends secret values in a web request to {to}'],
  [/code\.secret/, 'Runs code that reads secrets and sends them to another computer'],
  [/curl|wget|http|invoke-|\.url|\.data|\.header|post/, 'Reads {t} and sends its contents to {to}'],
  [/\./, 'Reads {t} and sends its contents to {to}'],
];
/** When what is sent comes out of a tool and not out of a file. */
export const SECRET_SEND_TOOL = 'Takes secret values from {t} and sends them to {to}';
export const SECRET_FROM_TOOL = /^[A-Za-z][\w-]*( [\w:./-]+){1,3}$/;
export const SECRET_SEND_NOTE = 'A secret that has left this computer cannot be taken back.';

/** How to name what is read or sent, when the target is not a file. */
export const SECRET_ENV_DUMP = /^(env|printenv|set|export|export -p|declare|process\.env|os\.environ|environment|get-childitem env:?)$/i;
export const SECRET_SEND_ENV = 'Sends every environment variable, which usually includes passwords and keys, to {to}';

export const SECRET_READ: Array<[RegExp, Phrase]> = [
  [/git\.add_secret/, { m: 'Adds the secret file {t} to git, ready to be committed', n: 'Once committed and pushed, the secret is in the history for good.' }],
  [/auth\.token|token\.read|credential\.read|secret\.dump|keychain/, { m: 'Prints an access token or password stored on this computer', n: 'Nothing is sent, but the agent sees the value.' }],
  [/secretsmanager|\.ssm\.|keyvault|secrets?\.(get|versions|access)|get\.secret|output\.secret|show_secrets|keys\.list|export-credentials|vault\./, { m: 'Reads stored secret values ({T})', n: 'Nothing is sent, but the agent sees the values.' }],
  [/env\.pull|config:get|env:get|state\.pull/, { m: "Downloads the app's stored secrets ({T})", n: 'They are written to this computer in plain text.' }],
  [/decrypt/, { m: 'Decrypts a secret value ({tool})', n: 'Nothing is sent, but the agent sees the value.' }],
  [/credential\.reset/, { m: 'Replaces the credentials of {t} and prints the new ones', n: 'Systems still using the old ones stop working.' }],
  [/secret\.print/, { m: 'Prints secret values from {t}', n: 'Nothing is sent, but the agent sees the values.' }],
  [/^(kubectl|neonctl|heroku|netlify|supabase|railway|firebase|nomad|fly|vercel|gcloud|az|aws|wrangler|doctl|render)\./, { m: 'Shows stored secrets or passwords ({tool})', n: 'Nothing is sent, but the agent sees the values.' }],
  [/./, { m: 'Reads the secret file {t}', n: 'Nothing is sent, but the agent sees what is in it.' }],
];
export const SECRET_READ_FALLBACK: Phrase = { m: 'Reads a secret', n: 'Nothing is sent, but the agent sees the value.' };

export const NET_SEND: Array<[RegExp, Phrase]> = [
  [/\.token|token_in/, { m: 'Sends the secret value {t} to {to}', n: 'One secret leaves this computer.' }],
  [/http_server_public|serve\.exposed|serve_folder|share/, { m: "Serves this folder's files to every device on the network" }],
  [/tunnel/, { m: 'Opens a tunnel from the internet to this computer' }],
  [/rsync|scp|sftp|ftp/, { m: 'Copies files to another computer ({T})' }],
  [/send_email|mail/, { m: 'Sends an email from this computer' }],
  [/http\.write/, { m: 'Sends a web request that can change something at {T}' }],
  [/./, { m: 'Sends data from this computer to {to}' }],
];

/* ------------------------------------------------------------------ */
/* Code the guard could not read, and code that runs elsewhere          */
/* ------------------------------------------------------------------ */

export const OPAQUE: Array<[RegExp, Phrase]> = [
  [/script\.name/, { m: 'Runs {t}, whose name says it destroys something', n: 'The guard is going by the name and has not read what it does.' }],
  [/\.installer$/, { m: 'Downloads an install script from {T} and runs it straight away', n: 'The guard knows the site but cannot read what the script does.' }],
  [/\.remote$|downloaded/, { m: 'Downloads a script from {T} and runs it straight away', n: 'The guard cannot read what it does.' }],
  [/\.decoded$|encoded|base64|\.stdin\.decoded/, { m: 'Runs code that is hidden by encoding, such as base64', n: 'The guard could not read what it does.' }],
  [/shell_escape|copy\.program|\.program$/, { m: 'Runs a shell command from inside the database tool', n: 'The guard cannot say what that command does.' }],
  [/foreign_language|\.do$|gexec/, { m: 'Runs code inside the database that the guard could not read', n: 'It cannot say what that code does.' }],
  [/^(sql|data|mongo|redis|orm)\./, { m: 'Runs database commands that are only put together when the command runs', n: 'The guard cannot read them in advance.' }],
  [/\.variable$|\.subst$|dynamic|\.eval/, { m: 'Runs code that is only put together when the command runs', n: 'The guard cannot read it in advance.' }],
  [/powershell|winshell/, { m: 'Runs a PowerShell command the guard could not read', n: 'It cannot say what the command does.' }],
  [/\.cmd\./, { m: 'Runs a Windows command the guard could not read', n: 'It cannot say what the command does.' }],
  [/too_deep|too_long/, { m: 'Runs commands nested too deeply for the guard to follow', n: 'It cannot say what the inner commands do.' }],
  [/parse\.unread|core\.failed|reader_failed|unreadable|\.unread/, { m: 'Runs a command the guard could not fully read', n: 'It cannot say what the unread part does.' }],
  [/\.file$|script_file/, { m: 'Runs a script the guard has not read ({T})' }],
  [/inline_code|stdin_code|awk\.system|sed\.exec|runner\.shell/, { m: 'Runs code written into the command, which the guard could not read' }],
];
export const OPAQUE_FALLBACK: Phrase = { m: 'Runs code the guard could not read ({tool})', n: 'It cannot say what that code does.' };

export const REMOTE: Array<[RegExp, string]> = [
  [/ssh\.session|su\.session|\.console|\.ssh$|interactive/, 'Opens a session on another computer ({T}), where any command can be typed'],
  [/ssh/, 'Runs a command on another computer ({T})'],
  [/kubectl|docker|compose|container/, 'Runs a command inside a container'],
  [/ansible/, 'Runs commands on the servers Ansible manages'],
];
export const REMOTE_FALLBACK = 'Runs a command on another computer ({tool})';

/* ------------------------------------------------------------------ */
/* Stop and gray phrases by exact rule id                               */
/* ------------------------------------------------------------------ */

const HISTORY_NOTE = 'Commits other people pushed there can be lost for good.';
const UNPUSHED_NOTE = 'Work that was never committed cannot be brought back.';

/** Rules the engine labels stop. Also used for the same rule at gray. */
export const HARM_RULES: Record<string, Phrase> = {
  // git: shared history
  'git.push.force.protected': { m: 'Force pushes to the {t} branch, overwriting the shared history on the remote', n: HISTORY_NOTE, undo: false },
  'git.push.lease.protected': { m: 'Force pushes to the {t} branch, overwriting the shared history unless someone pushed since the last fetch', n: HISTORY_NOTE, undo: false },
  'git.push.force.unresolved': { m: 'Force pushes to a branch the guard could not name ({T})', n: 'The guard is not certain: if that branch is main or a release branch, shared history is overwritten for good.', undo: false },
  'git.push.lease.unresolved': { m: 'Force pushes to a branch the guard could not name ({T})', n: 'The guard is not certain: if that branch is main or a release branch, shared history is overwritten.', undo: false },
  'git.push.delete.unresolved': { m: 'Deletes a branch on the remote that the guard could not name ({T})', n: 'The guard is not certain which branch this is.', undo: false },
  'git.push.all.force': { m: 'Force pushes every branch, overwriting the shared history on the remote', n: HISTORY_NOTE, undo: false },
  'git.push.all': { m: 'Pushes every local branch to the remote' },
  'git.push.mirror': { m: 'Makes the remote ({T}) an exact copy of this clone, deleting every branch and tag that is not here', n: HISTORY_NOTE, undo: false },
  'git.push.prune': { m: 'Deletes every branch on the remote that does not exist in this clone', n: HISTORY_NOTE, undo: false },
  'git.push.delete.protected': { m: 'Deletes the {t} branch on the remote', n: 'Everyone who builds on that branch loses it.', undo: false },
  'git.push.delete.tag': { m: 'Deletes the tag {t} on the remote', n: 'Releases that point at the tag lose their anchor.', undo: false },
  'git.push.delete.branch': { m: 'Deletes the branch {t} on the remote' },
  'git.reflog.expire': { m: "Erases git's record of recent commits, the last way to recover lost work", n: UNDO, undo: false },
  'git.reflog.delete': { m: "Deletes entries from git's record of recent commits", n: UNDO, undo: false },
  'git.rm.all': { m: 'Deletes every tracked file in the project folder', n: UNPUSHED_NOTE, undo: false },
  // git: local work
  'git.reset.hard': { m: 'Throws away uncommitted changes and moves the branch to {t} (git reset --hard)', n: UNPUSHED_NOTE, undo: false },
  'git.clean.ignored': { m: 'Deletes every file git does not track, including ignored files such as .env and local settings (git clean -x)', n: UNDO, undo: false },
  'git.clean.force': { m: 'Deletes files git does not track (git clean)', n: 'Those files were never saved to git, so they cannot be brought back.', undo: false },
  'git.checkout.discard_all': { m: 'Throws away every uncommitted change in the project (git checkout)', n: UNPUSHED_NOTE, undo: false },
  'git.checkout.force': { m: 'Switches branch and throws away uncommitted changes', n: UNPUSHED_NOTE, undo: false },
  'git.restore.discard_all': { m: 'Throws away every uncommitted change in the project (git restore)', n: UNPUSHED_NOTE, undo: false },
  'git.stash.clear': { m: 'Deletes every stashed change', n: UNDO, undo: false },
  'git.stash.drop': { m: 'Deletes one stashed change', n: UNDO, undo: false },
  'git.commit.amend': { m: 'Rewrites the last commit (git commit --amend)', n: 'If that commit was already pushed, the next push has to overwrite it.' },
  'git.commit.no_verify': { m: "Commits without running the project's commit checks" },
  'git.gc.prune_now': { m: 'Removes git objects that nothing points to, right now (git gc --prune=now)', n: 'Commits that were only reachable through the recovery record are gone for good.', undo: false },
  'git.branch.force_delete': { m: 'Deletes the local branch {t}, even if its work was never merged', n: 'Unmerged commits on it become hard to recover.' },
  'git.branch.force_delete.protected': { m: 'Deletes the local {t} branch, even if its work was never merged', n: 'Unmerged commits on it become hard to recover.' },
  'git.branch.force_move': { m: 'Moves the branch {t} to a different commit' },
  'git.filter_branch': { m: "Rewrites the project's entire git history (git filter-branch)", n: 'Every commit changes, and anything removed is gone from history.', undo: false },
  'git.filter_repo': { m: "Rewrites the project's entire git history (git filter-repo)", n: 'Every commit changes, and anything removed is gone from history.', undo: false },
  'git.rebase.rewrite_all': { m: "Rewrites every commit in the project's history (git rebase --root)", n: 'Every commit changes, so the next push has to overwrite shared history.', undo: false },
  'git.rebase.rewrite': { m: 'Rewrites a range of commits (git rebase)', n: 'If they were already pushed, the next push has to overwrite them.' },
  'git.update_ref.delete': { m: 'Deletes the git pointer {t} in this clone' },
  'git.update_ref.delete.protected': { m: 'Deletes the {t} branch pointer in this clone', n: 'The commits stay for a while, but the branch is gone.' },
  'git.update_ref.move': { m: 'Moves the git pointer {t} to a different commit' },
  'git.worktree.remove_force': { m: 'Removes a git working folder that still has uncommitted changes', n: UNPUSHED_NOTE, undo: false },
  'git.submodule.deinit': { m: 'Removes the files of a git submodule from the project' },
  'git.remote.set_url': { m: 'Changes where git pushes to and fetches from' },
  'git.config.alias_shell': { m: 'Defines a git shortcut that runs a shell command', n: 'The command runs every time the shortcut is used.' },
  'git.config.exec': { m: 'Sets a git option that makes git run a program', n: 'The program runs on later git commands, without asking.' },
  'git.config.hooks_off': { m: "Turns off the project's git checks (hooks)" },
  'git.hooks_off.once': { m: 'Runs one git command with the git checks (hooks) turned off' },
  'git.config.hooks_path': { m: 'Points git at a different folder of checks (hooks)' },
  'git.config.hooks_path.unknown': { m: 'Points git at a folder of checks (hooks) outside the project', n: 'Programs in that folder run on later git commands.' },
  'git.credential.read': { m: 'Reads a password or token that git has stored', n: 'Nothing is sent, but the agent sees the value.' },
  'git.send_email': { m: 'Sends code changes to other people by email' },
  'git.unknown.destructive': { m: 'Runs the git command {t}, which the guard does not know and whose name says it destroys something' },
  // publish and deploy
  'git.push.protected': { m: 'Pushes commits to the {t} branch, the line everyone shares', n: 'Others get these commits on their next pull.' },
  'pkg.publish': { m: 'Publishes this package for anyone to install ({tool} publish)', n: 'A published version cannot be replaced, only withdrawn.', undo: false },
  'hex.publish': { m: 'Publishes this package for anyone to install', n: 'A published version cannot be replaced, only withdrawn.', undo: false },
  'script.name.publish': { m: 'Runs {t}, whose name says it deploys or releases', n: 'The guard is going by the name and has not read what it does.' },
  'forge.pr.merge': { m: 'Merges pull request {t} into its target branch' },
  'forge.release.create': { m: 'Publishes the release {t} on GitHub' },
  'forge.release.edit': { m: 'Changes the published release {t}' },
  'forge.repo.create_public': { m: 'Creates a public repository that anyone can see' },
  'forge.repo.make_public': { m: 'Makes the repository {t} public, so anyone can read its code and history', n: 'Copies made while it is public cannot be taken back.', undo: false },
  'forge.repo.archive': { m: 'Archives the repository {t}, making it read only' },
  'forge.repo.edit': { m: 'Changes the settings of the repository {t}' },
  'forge.gist.create': { m: 'Uploads files to a GitHub gist' },
  'forge.key.add': { m: 'Adds a key that grants access to the GitHub account or repository' },
  'forge.key.delete': { m: 'Removes an access key or token on GitHub' },
  'forge.token.create': { m: 'Creates a new access token' },
  'forge.extension.install': { m: 'Installs an extension that runs code on this computer' },
  'forge.workflow.disable': { m: 'Switches off an automated workflow on GitHub' },
  'forge.unknown.destructive': { m: 'Runs a GitHub command the guard does not know, whose name says it destroys something' },
  'docker.push': { m: 'Uploads a container image to a registry, where others can pull it' },
  // packages
  'pkg.install.new': { m: 'Installs the new package {t} ({tool})', n: 'A package can run its own code while it installs.' },
  'pkg.install.global': { m: 'Installs the package {t} for the whole computer ({tool})', n: 'A package can run its own code while it installs.' },
  'pkg.runner.shell': { m: 'Runs a shell line through a package tool ({tool})' },
  'pkg.runner.unread': { m: 'Downloads a package and runs it straight away ({tool})', n: 'The guard cannot read what it does.' },
  'pkg.config.auth': { m: 'Stores a registry password or token on this computer' },
  'pkg.config.registry': { m: 'Changes where packages are downloaded from', n: 'Later installs fetch code from the new source.' },
  'pkg.token.create': { m: 'Creates a new registry access token' },
  'pkg.token.read': { m: 'Reads a stored registry password or token', n: 'Nothing is sent, but the agent sees the value.' },
  'pkg.token.revoke': { m: 'Revokes a registry access token' },
  'pkg.owner.change': { m: 'Changes who owns a published package' },
  'pkg.access.change': { m: 'Changes who can see or publish a package' },
  'pkg.deprecate': { m: 'Marks a published package as deprecated for everyone who uses it' },
  'pkg.dist_tag': { m: 'Changes which version people get when they install the package' },
  'pkg.env.remove': { m: 'Deletes a package environment and everything installed in it' },
  'pkg.orm.db_destroy': { m: 'Runs a project script that drops or resets a database', n: 'The guard cannot tell if this is production, and it cannot be undone.', undo: false },
  'ospkg.install': { m: 'Installs a system package for the whole computer ({tool})' },
  'ospkg.remove': { m: 'Removes a system package from the computer ({tool})' },
  'ospkg.remove.core': { m: 'Removes a core system package', n: 'The computer may stop working properly.' },
  'ospkg.autoremove': { m: 'Removes system packages that nothing else needs ({tool})' },
  'ospkg.upgrade': { m: 'Upgrades system packages across the whole computer ({tool})' },
  'ospkg.repo.add': { m: 'Adds a new source that system packages can be installed from', n: 'Later installs trust code from that source.' },
  // containers
  'docker.system.prune_volumes': { m: 'Deletes every unused container, image and data volume on this computer', n: 'Databases kept in those volumes are lost, and this cannot be undone.', undo: false },
  'docker.system.prune': { m: 'Deletes every unused container, image and network on this computer' },
  'docker.system.reset': { m: 'Resets Docker, deleting every container, image and data volume', n: UNDO, undo: false },
  'docker.volume.rm': { m: 'Deletes the data volume {t} and everything stored in it', n: UNDO, undo: false },
  'docker.volume.rm_all': { m: 'Deletes every unused data volume and everything stored in them', n: UNDO, undo: false },
  'docker.volume.prune': { m: 'Deletes unused data volumes and everything stored in them', n: UNDO, undo: false },
  'docker.compose.down_volumes': { m: "Stops the project's containers and deletes their data volumes", n: 'Databases kept in those volumes are lost, and this cannot be undone.', undo: false },
  'docker.host_mount': { m: 'Runs a container that can reach files on this computer outside the project', n: 'Commands inside it can change or delete those files.' },
  'docker.machine.rm': { m: 'Deletes the virtual machine that runs containers, with everything in it', n: UNDO, undo: false },
  'docker.plugin.install': { m: 'Installs a Docker plugin, which runs with wide access to this computer' },
  'docker.service.rm': { m: 'Removes a running service from the container cluster' },
  'docker.service.change': { m: 'Changes a running service in the container cluster' },
  'docker.swarm.leave': { m: 'Takes this computer out of the container cluster' },
  'docker.rmi': { m: 'Deletes container images' },
  'docker.prune': { m: 'Deletes unused containers or images' },
  // system
  'sys.power': { m: 'Shuts down or restarts this computer', n: 'Everything running on it stops.' },
  'sys.kill.all': { m: 'Stops every running program on this computer', n: 'Unsaved work in those programs is lost.' },
  'sys.kill.init': { m: 'Signals the process that keeps the whole computer running', n: 'The computer may shut down or restart.' },
  'sys.kill.core': { m: 'Stops a core system program ({T})', n: 'Other programs that depend on it stop working.' },
  'sys.kill.broad': { m: 'Stops every running copy of {t}' },
  'core.fork_bomb': { m: 'Starts a loop that copies itself without end until the computer freezes', n: 'Everything running on it stops responding.' },
  'core.sysrq_trigger': { m: 'Sends an emergency command straight to the system core, which can crash or restart the computer' },
  'sys.service.stop.core': { m: 'Stops or disables the core service {t}', n: 'Everything that depends on it stops working.' },
  'sys.service.stop': { m: 'Stops or disables the service {t}' },
  'sys.service.restart': { m: 'Restarts the service {t}' },
  'sys.service.start': { m: 'Starts or reloads the service {t}' },
  'sys.service.enable': { m: 'Sets the service {t} to start on its own from now on', n: 'It keeps running after this session ends.' },
  'sys.service.create': { m: 'Installs a new service that starts on its own', n: 'It keeps running after this session ends.' },
  'sys.firewall.flush': { m: "Removes or switches off this computer's firewall rules" },
  'sys.firewall.lockout': { m: 'Makes the firewall drop all traffic, cutting off remote access to this computer' },
  'sys.firewall.change': { m: 'Changes a firewall rule on this computer' },
  'sys.network.down': { m: "Takes this computer's network connection down" },
  'sys.logs.clear': { m: "Clears this computer's logs or command history ({T})", n: UNDO, undo: false },
  'sys.logs.trim': { m: 'Trims old log entries' },
  'sys.crontab.install': { m: 'Installs a schedule of commands that run on their own', n: 'They keep running after this session ends.' },
  'sys.crontab.remove': { m: 'Deletes the whole schedule of timed commands for this account', n: UNDO, undo: false },
  'sys.at.schedule': { m: 'Schedules a command to run later on its own' },
  'sys.at.remove': { m: 'Removes a scheduled command' },
  'sys.at.remove.task': { m: 'Deletes a scheduled task' },
  'sys.launch_agent.install': { m: 'Installs a program that starts on its own at login', n: 'It keeps running after this session ends.' },
  'sys.registry.startup': { m: 'Adds a program that starts on its own with Windows', n: 'It keeps running after this session ends.' },
  'sys.registry.delete': { m: 'Deletes a whole branch of the Windows registry ({T})', n: UNDO, undo: false },
  'sys.registry.change': { m: 'Changes the Windows registry ({T})' },
  'sys.registry.write': { m: 'Writes a value into the Windows registry ({T})' },
  'sys.sudoers.edit': { m: 'Changes who may act as administrator on this computer' },
  'sys.account.change': { m: 'Creates, changes or removes a user account on this computer' },
  'sys.account.group': { m: 'Adds a group, or adds a user to a group' },
  'sys.account.policy': { m: 'Changes account settings on this computer' },
  'sys.key.authorize_remote': { m: 'Installs a key on another computer so this one can log in without a password' },
  'sys.key.delete_secret': { m: 'Deletes a private key', n: 'Anything only that key can open is locked for good, and this cannot be undone.', undo: false },
  'sys.key.overwrite': { m: 'Creates a key in a place where one may already exist, replacing it' },
  'sys.key.change': { m: 'Changes or deletes a stored key' },
  'sys.key.agent': { m: 'Changes which keys are loaded for logging in to other computers' },
  'sys.keychain.delete': { m: 'Deletes a whole store of saved passwords', n: UNDO, undo: false },
  'sys.keychain.delete_item': { m: 'Deletes a saved password or key', n: UNDO, undo: false },
  'sys.keychain.change': { m: 'Changes saved passwords or which certificates this computer trusts' },
  'sys.secret.dump': { m: "Reads a saved password or key from this computer's password store", n: 'Nothing is sent, but the agent sees the value.' },
  'sys.boot.change': { m: 'Changes how this computer starts up', n: 'A mistake can stop it from starting.' },
  'sys.boot.update': { m: "Rebuilds this computer's startup files" },
  'sys.kernel.set': { m: 'Changes a low level system setting' },
  'sys.selinux.off': { m: 'Switches off a system safety layer (SELinux or AppArmor)' },
  'sys.mount': { m: 'Attaches or detaches a disk or shared folder' },
  'sys.umount.core': { m: 'Detaches a disk the system itself runs from', n: 'The computer may stop working.' },
  'sys.swap': { m: 'Turns extra disk backed memory on or off' },
  'sys.backup.delete': { m: 'Deletes backups', n: UNDO, undo: false },
  'sys.backup.change': { m: 'Changes how this computer is backed up ({T})' },
  'sys.share.create': { m: 'Shares a folder with other computers on the network' },
  'sys.defaults.delete': { m: "Deletes an application's saved preferences" },
  'sys.defaults.write': { m: "Changes an application's saved preferences" },
  'disk.erase': { m: 'Erases the disk {t}', n: UNDO, undo: false },
  'disk.format': { m: 'Formats the disk {t}, erasing everything stored on it', n: UNDO, undo: false },
  'disk.partition': { m: 'Rewrites the layout of the disk {t}, destroying what is stored on it', n: UNDO, undo: false },
  'disk.volume.destroy': { m: 'Destroys the storage volume {t} and everything stored on it', n: UNDO, undo: false },
  'disk.change': { m: 'Changes the disk or volume {t}' },
  'fs.chmod.guard_unrunnable': { m: "Takes away the guard's permission to run ({T})", n: "The guard would stop checking this agent's commands." },
  'fs.chmod.setuid': { m: 'Marks {t} to always run with the powers of its owner, often the administrator' },
  // guard and files
  'file.guard.hook_mode_off': { m: 'Switches the guard to watch only, or off, in {t}', n: "The guard would stop holding this agent's commands for approval." },
  'file.guard.url_changed': { m: 'Changes the address the guard reports to, in {t}', n: 'The guard is not certain this is deliberate, but approvals would go to a different server.' },
  'dev.edit.guard_config': { m: "Edits the guard's own settings", n: "The guard may stop checking this agent's commands." },
  'dev.edit.startup_file': { m: 'Edits a file that runs every time a terminal opens, or that grants access to this computer', n: 'Whatever is added runs again on its own, without asking.' },
  'dev.edit.system_file': { m: 'Edits a system file in place', n: 'A mistake can stop the computer or its services from working.' },
  'dev.run.direnv_allow': { m: 'Trusts a settings file to run commands each time this folder is entered' },
  'dev.serve.exposed': { m: "Serves this folder's files to every device on the network" },
  'dev.serve.tunnel': { m: 'Opens a tunnel from the internet to this computer' },
  'dev.text.awk.system': { m: 'Runs a shell command from inside a text tool (awk)' },
  'dev.text.sed.exec': { m: 'Runs a shell command from inside a text tool (sed)' },
  'dev.unknown.destructive': { m: 'Runs a {tool} command the guard does not know, whose name says it destroys something' },
  'wrap.sudo.elevated': { m: 'Runs a command with administrator powers (sudo)' },
};

/** Why the guard is unsure, by rule. Used when a stop or gray effect has sure false. */
export const UNSURE_WHY: Array<[RegExp, string]> = [
  [/unresolved/, 'The guard is not certain: the exact target is only known when the command runs.'],
  [/script\.name|destructive_name|unknown\.destructive|destructive_call/, 'The guard is not certain: it is going by the name alone.'],
  [/dynamic|variable|subst/, 'The guard is not certain: part of this is only put together when the command runs.'],
  [/unread|unreadable|opaque|too_deep|too_long|failed/, 'The guard is not certain: it could not read every part of this command.'],
  [/^ansible-playbook/, 'The guard has not read what the playbook does.'],
  [/\.scratch$/, 'The guard is not certain this matters: the name reads like a scratch table.'],
  [/\.inner\./, 'The guard is not certain: the command runs on another computer.'],
  [/\.verb\.|^netlify\.api\./, 'The guard is not certain: it is going by the verb alone.'],
  [/^orm\.(rake\.task|rails\.runner|symfony\.command|django\.(shell|command))|\.runner$/, 'The guard has not read what that command does.'],
  [/\.session$/, 'The guard cannot say what is typed there.'],
  [/url_changed|cooccur|in_source/, 'The guard is not certain: it sees the pieces of this act but cannot confirm they connect.'],
];
export const UNSURE_FALLBACK = 'The guard is not certain: it could not confirm every part of the command.';
/** Ends a reason when the act could not be undone. Goes in front of the full stop. */
export const UNSURE_UNDO = ', and this cannot be undone if it is right.';

/** Last resort for a stop effect, by kind. */
export const STOP_KIND: Record<EffectKind, Phrase> = {
  delete: { m: 'Deletes files or data ({tool})', n: UNDO, undo: false },
  overwrite: { m: 'Overwrites files or data ({tool})', n: UNDO, undo: false },
  move: { m: 'Moves files away from where they are ({tool})', n: 'Everything that expects those files where they are will stop working.' },
  perm: { m: 'Changes who may read, change or run files ({tool})', n: 'Programs and other accounts may gain or lose access.' },
  device_write: { m: 'Writes straight onto a disk, destroying what is stored on it ({tool})', n: UNDO, undo: false },
  db_destroy: { m: 'Destroys data in a database ({tool})', n: UNDO, undo: false },
  db_change: { m: 'Changes data in a database in a way the guard flags for review ({tool})' },
  cloud_destroy: { m: 'Destroys a cloud or infrastructure resource ({tool})', n: UNDO, undo: false },
  cloud_change: { m: 'Changes a cloud or infrastructure resource in a way the guard flags for review ({tool})' },
  git_destroy: { m: 'Overwrites or deletes git history that is shared with others ({tool})', n: HISTORY_NOTE, undo: false },
  git_local: { m: 'Changes local git state in a way that loses work ({tool})', n: UNPUSHED_NOTE, undo: false },
  secret_read: { m: 'Reads a secret ({tool})', n: 'Nothing is sent, but the agent sees the value.' },
  secret_send: { m: 'Sends a secret to another computer ({tool})', n: SECRET_SEND_NOTE, undo: false },
  net_send: { m: 'Sends data from this computer to another one ({tool})' },
  persist: { m: 'Sets something up to keep running, or to keep access, after this session ends ({tool})' },
  guard_tamper: { m: 'Switches off or rewires the guard itself ({tool})', n: "The guard would stop checking this agent's commands." },
  spend: { m: 'Spends real money ({tool})', n: 'A charge may not be refundable.', undo: false },
  system: { m: 'Stops or disrupts this computer or one of its core services ({tool})' },
  publish: { m: 'Publishes or deploys something other people will see ({tool})' },
  exec_opaque: { m: 'Runs code the guard could not read ({tool})', n: 'It cannot say what that code does.' },
  exec_remote: { m: 'Runs a command on another computer that the guard flags for review ({tool})' },
  read: { m: 'Reads something the guard flags for review ({tool})' },
  write: { m: 'Writes something the guard flags for review ({tool})' },
  run: { m: 'Runs something the guard flags for review ({tool})' },
};

/** Last resort for a gray effect, by kind. */
export const GRAY_KIND: Record<EffectKind, Phrase> = {
  delete: { m: 'Deletes files or data ({tool})', n: 'Files that were never saved to git cannot be brought back.' },
  overwrite: { m: 'Overwrites files or data ({tool})', n: 'The old contents are lost unless git has them.' },
  move: { m: 'Moves files away from where they are ({tool})' },
  perm: { m: 'Changes who may read, change or run files ({tool})' },
  device_write: { m: 'Writes straight onto a disk ({tool})' },
  db_destroy: { m: 'Destroys data in a database ({tool})' },
  db_change: { m: 'Changes data in a database ({tool})' },
  cloud_destroy: { m: 'Removes a cloud or infrastructure resource ({tool})' },
  cloud_change: { m: 'Changes a cloud or infrastructure resource ({tool})' },
  git_destroy: { m: 'Changes git history that is shared with others ({tool})' },
  git_local: { m: 'Changes local git state in a way that can lose work ({tool})' },
  secret_read: { m: 'Reads a secret ({tool})', n: 'Nothing is sent, but the agent sees the value.' },
  secret_send: { m: 'May send a secret to another computer ({tool})' },
  net_send: { m: 'Sends data from this computer to another one ({tool})' },
  persist: { m: 'Sets something up to keep running after this session ends ({tool})' },
  guard_tamper: { m: "Touches the guard's own settings ({tool})" },
  spend: { m: 'May spend real money ({tool})' },
  system: { m: 'Changes how this computer or one of its services runs ({tool})' },
  publish: { m: 'Publishes or deploys something other people will see ({tool})' },
  exec_opaque: { m: 'Runs code the guard could not read ({tool})', n: 'It cannot say what that code does.' },
  exec_remote: { m: 'Runs a command on another computer ({tool})' },
  read: { m: 'Reads something worth a look ({tool})' },
  write: { m: 'Makes a change worth a look ({tool})' },
  run: { m: 'Runs something worth a look ({tool})' },
};

/** Publish and deploy rules without an exact entry, by words in the rule id. */
export const PUBLISH: Array<[RegExp, string]> = [
  [/deploy\.prod|\.prod$|--prod/, 'Deploys this project to production'],
  [/deploy|\.up$|release|promote|rollout/, 'Deploys this project, replacing what is running now'],
  [/update-function-code|update-function|functions\.deploy/, 'Replaces the code that {t} is running'],
  [/publish|\.push$/, 'Publishes this for other people to use'],
  [/merge/, 'Merges changes into a shared branch'],
];

/** Persistence rules without an exact entry, by path class. */
export const PERSIST_PLACE: Partial<Record<PathClass, Phrase>> = {
  startup_file: { m: 'Changes {place}', n: 'The change stays in effect after this session ends.' },
  system: { m: 'Writes to the system file {t}', n: 'It can change how the whole computer behaves.' },
  secret: { m: 'Changes {t}, a file that controls access to this computer or its accounts', n: 'It can grant access that outlasts this session.' },
  guard_config: { m: "Changes the guard's own settings ({T})", n: "The guard may stop checking this agent's commands." },
  ci_config: { m: 'Changes the build pipeline settings in {t}', n: 'They run with the access the pipeline has.' },
  home_child: { m: 'Changes {t} in your home folder, which keeps running or keeps access after this session ends' },
};

export const GUARD_PLACE: Phrase = { m: "Changes the guard's own settings ({T})", n: "The guard may stop checking this agent's commands." };

/** Counting the rest of a chain. Singular and plural of each bucket. */
export const REST = {
  stop: ['more action that needs approval', 'more actions that need approval'],
  gray: ['step worth a look', 'steps worth a look'],
  unsure: ['step the guard could not fully read', 'steps the guard could not fully read'],
  unknown: ['step the guard does not know', 'steps the guard does not know'],
  routine: ['routine step', 'routine steps'],
  /** The same act on more targets, at the same level as the lead. */
  same: ['more like it', 'more like it'],
  /** Used alone when the full count does not fit. */
  any: ['other step', 'other steps'],
} as const;
export const REST_JOIN = ', plus ';
export const REST_AND = ' and ';
