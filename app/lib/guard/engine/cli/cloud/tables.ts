/**
 * Subcommand tables for cloud and infrastructure command line tools.
 *
 * One entry per line or per `;`: `path=code`. The path is the subcommand
 * words in order, lower case, with `:` written as a space (`pg:reset` is
 * `pg reset`). `_` is the tool run with no subcommand. The longest path that
 * prefixes the command wins, so `repo=l` covers every `repo ...` command
 * unless a longer entry says otherwise.
 *
 * Codes:
 *   r    read only                      l    local work only (build, sign in, local config)
 *   c    remote change (gray)           c0   routine remote change (no stop, no gray)
 *   d    remote resource destroyed      dm   destroyed, and it holds many things
 *   dg   small or local-only removal    pub  deploy or publish (gray)
 *   sp   spends real money              spg  may raise the bill (gray)
 *   sr   prints a secret (gray)         sr0  prints a short lived token
 *   dbd  database destroyed             dbg  local dev database reset (gray)
 *   dbc  database changed (gray)        x    runs a command on another machine
 *   g    a group: bare it prints help, otherwise the verb after it decides
 *
 * Plain data so the module bundles for the browser.
 */

export const TABLES: Record<string, string> = {
  gcloud: `
components remove=l; config unset=l; emulators=l
init=l; info=r; version=r; help=r; topic=r; feedback=l; cheat-sheet=r; docker=l; survey=l
config=l; config list=r; config get-value=r; config get=r; config configurations list=r
config configurations describe=r; components=l; components list=r; emulators=l
auth=l; auth list=r; auth print-access-token=sr0; auth print-identity-token=sr0
auth application-default print-access-token=sr0; auth revoke=l
projects delete=dm; projects list=r; projects describe=r; projects create=c; projects undelete=c
projects get-iam-policy=r; projects add-iam-policy-binding=c; projects remove-iam-policy-binding=c
secrets versions access=sr; secrets delete=d; secrets versions destroy=d; secrets versions disable=c
secrets list=r; secrets describe=r; secrets versions list=r; secrets create=c; secrets versions add=c
compute ssh=x; compute scp=c0; compute config-ssh=l; compute reset-windows-password=c
compute instances reset=c; compute instances delete=d; compute instances stop=c; compute instances start=c
compute instances get-serial-port-output=r; compute instances tail-serial-port-output=r
compute disks delete=d; compute snapshots delete=d; compute images delete=d
sql instances delete=dm; sql databases delete=dbd; sql backups delete=d; sql instances restore-backup=dbd
sql instances reset-ssl-config=c; sql users set-password=c; sql connect=x; sql instances patch=c
sql export=c0; sql import=dbc; sql instances clone=c
container clusters delete=dm; container clusters get-credentials=l; container node-pools delete=d
container images delete=d; container images list=r; container images list-tags=r
artifacts docker images delete=d; artifacts repositories delete=dm; artifacts print-settings=r
storage rm=d; storage buckets delete=dm; storage cp=c0; storage mv=c; storage rsync=c; storage ls=r
storage cat=r; storage du=r; storage hash=r; storage sign-url=r; storage buckets list=r
storage buckets describe=r; storage objects list=r; storage objects describe=r
run deploy=pub; run services delete=d; run services list=r; run services describe=r
run services update=c; run services update-traffic=c; run jobs delete=d; run jobs execute=c
run services logs=r; run revisions delete=d; run revisions list=r; run services proxy=l
functions deploy=pub; functions delete=d; functions call=c; functions logs=r; functions list=r
app deploy=pub; app browse=r; app logs=r; app versions delete=d; app services delete=d
app versions list=r; app describe=r
builds submit=c; builds list=r; builds log=r; builds describe=r; builds cancel=c
dns managed-zones delete=dm; dns record-sets delete=d; dns record-sets transaction execute=c
pubsub topics delete=d; pubsub subscriptions delete=d; pubsub topics publish=c0
pubsub subscriptions pull=r; pubsub subscriptions seek=c
kms keys versions destroy=d; kms keys versions disable=c; kms decrypt=sr; kms encrypt=r
iam service-accounts delete=d; iam service-accounts keys create=sr; iam service-accounts keys delete=d
iam service-accounts list=r; iam roles delete=d
firestore databases delete=dbd; firestore export=c0; firestore import=dbc
firestore indexes composite delete=d; firestore bulk-delete=dbd
spanner databases delete=dbd; spanner instances delete=dm; spanner databases execute-sql=dbc
bigtable instances delete=dm; bigtable instances tables delete=dbd
redis instances delete=d; memcache instances delete=d
logging read=r; logging tail=r; logging logs delete=d; logging logs list=r; logging write=c0
logging sinks delete=d; logging buckets delete=d
compute commitments create=sp; compute commitments update=sp; compute reservations create=sp; compute future-reservations create=sp
domains registrations register=sp; domains registrations delete=d; domains registrations search-domains=r
domains registrations get-register-parameters=r; domains registrations configure=c
billing accounts list=r; billing projects link=sp; billing projects unlink=c; billing projects describe=r
services enable=c; services disable=c; services list=r
resource-manager folders delete=dm; organizations list=r
deployment-manager deployments delete=dm
scheduler jobs run=c; scheduler jobs delete=d; tasks queues purge=d; tasks queues delete=d
dataflow jobs cancel=c; dataflow jobs drain=c; dataproc clusters delete=d
composer environments delete=dm; workflows delete=d; workflows run=c; workflows execute=c
endpoints services delete=d; source repos delete=d; source repos clone=l
compute instance-groups managed delete-instances=d; compute project-info=g; firestore bulk-delete=dbd
deploy=g; run=g; datastore indexes cleanup=d
compute os-login remove-profile=c
`,
  az: `
extension remove=l; cache purge=l; cache delete=l; bicep uninstall=l; config unset=l
login=l; logout=l; configure=l; config=l; extension=l; upgrade=l; version=r; bicep=l; find=r
interactive=l; feedback=l; survey=l; self-test=l; cache=l; init=l
account show=r; account list=r; account set=l; account clear=l; account get-access-token=sr0
account list-locations=r; account subscription list=r; account tenant list=r
account subscription cancel=dm; account management-group delete=dm
group delete=dm; group list=r; group show=r; group exists=r; group create=c; group export=r
resource delete=d; resource list=r; resource show=r
keyvault delete=dm; keyvault purge=dm; keyvault secret show=sr; keyvault secret download=sr
keyvault secret list=r; keyvault secret delete=d; keyvault secret purge=d; keyvault secret set=c
keyvault key delete=d; keyvault key purge=d; keyvault certificate delete=d; keyvault list=r
keyvault list-deleted=r; keyvault show=r; keyvault recover=c; keyvault secret recover=c
storage account delete=dm; storage account keys list=sr; storage account show-connection-string=sr
storage account keys renew=c; storage account list=r; storage account show=r
storage container delete=dm; storage blob delete-batch=dm; storage blob delete=dg
storage blob upload=c0; storage blob upload-batch=c0; storage blob download=r
storage blob download-batch=r; storage blob list=r; storage blob show=r; storage blob exists=r
storage blob sync=c; storage blob copy start=c0; storage container list=r
storage container generate-sas=sr0; storage blob generate-sas=sr0; storage account generate-sas=sr0
storage remove=d; storage fs delete=dm; storage fs directory delete=d; storage fs file delete=dg
storage share delete=dm; storage file delete=dg; storage file delete-batch=dm
storage queue delete=d; storage message clear=d; storage table delete=dbd; storage entity delete=dbc
acr login=l; acr credential show=sr; acr repository delete=d; acr delete=dm; acr build=c
acr purge=dm; acr list=r; acr repository list=r; acr repository show-tags=r
aks get-credentials=l; aks delete=dm; aks command invoke=x; aks list=r; aks show=r
aks nodepool delete=d; aks install-cli=l; aks browse=l; aks stop=c; aks start=c
vm run-command invoke=x; vm run-command create=x; vm delete=d; vm list=r; vm show=r
vm deallocate=c; vm stop=c; vm start=c; vm restart=c; vm redeploy=c; vm reimage=d
vm user reset-ssh=c; vm user update=c; vm list-ip-addresses=r; vm list-sizes=r; vm get-instance-view=r
vmss delete=dm; vmss delete-instances=d; vmss reimage=d; disk delete=d; snapshot delete=d
ssh vm=x; ssh config=l; serial-console connect=x
webapp delete=d; webapp up=pub; webapp deploy=pub; webapp ssh=x; webapp log tail=r
webapp log download=r; webapp log show=r; webapp log config=c
webapp deployment list-publishing-profiles=sr; webapp deployment list-publishing-credentials=sr
webapp config appsettings list=sr; webapp config appsettings set=c; webapp config appsettings delete=c
webapp config connection-string list=sr; webapp deployment source config-zip=pub
webapp deployment slot delete=d; webapp deployment slot swap=pub; webapp restart=c; webapp stop=c
functionapp delete=d; functionapp config appsettings list=sr; functionapp keys list=sr
functionapp deployment source config-zip=pub; functionapp deployment list-publishing-profiles=sr
functionapp config appsettings set=c; functionapp config appsettings delete=c
staticwebapp secrets list=sr; staticwebapp delete=d; containerapp exec=x; containerapp delete=d
containerapp up=pub; containerapp logs show=r; container exec=x; container delete=d; container logs=r
deployment group create=c; deployment sub create=c; deployment mg create=c; deployment tenant create=c
deployment group what-if=r; deployment sub what-if=r; deployment group validate=r
deployment sub validate=r; deployment group list=r; deployment group show=r
deployment group delete=dg; deployment sub delete=dg; deployment operation group list=r
stack group delete=dm; stack sub delete=dm; stack group create=c; stack sub create=c
ad sp create-for-rbac=sr; ad sp delete=d; ad app delete=d; ad user delete=d; ad group delete=d
ad app credential reset=sr; ad sp credential reset=sr; ad signed-in-user show=r
ad sp list=r; ad app list=r; ad user list=r; ad sp show=r
sql server delete=dm; sql db delete=dbd; sql db list=r; sql db show=r; sql db restore=c
sql mi delete=dm; sql midb delete=dbd
postgres flexible-server delete=dm; postgres server delete=dm; postgres flexible-server db delete=dbd
postgres flexible-server execute=dbc; postgres flexible-server connect=x
mysql flexible-server delete=dm; mysql server delete=dm; mysql flexible-server db delete=dbd
mysql flexible-server execute=dbc; mysql flexible-server connect=x
cosmosdb delete=dm; cosmosdb keys list=sr; cosmosdb list-keys=sr; cosmosdb list-connection-strings=sr
cosmosdb sql database delete=dbd; cosmosdb sql container delete=dbd
cosmosdb mongodb database delete=dbd; cosmosdb mongodb collection delete=dbd
redis delete=d; redis list-keys=sr; redis regenerate-keys=c; redis force-reboot=c
appservice domain create=sp; appservice plan delete=d; appservice plan create=spg
network dns zone delete=dm; network dns record-set a delete=d; network private-dns zone delete=dm
network vnet delete=d; network nsg delete=d; network public-ip delete=d
network nsg rule delete=c; network nsg rule create=c
role assignment create=c; role assignment delete=c; role assignment list=r; role definition delete=d
lock delete=c; lock create=c; lock list=r
policy assignment delete=c; policy definition delete=d
monitor log-analytics workspace delete=dm; monitor log-analytics query=r; monitor activity-log list=r
monitor metrics list=r; monitor app-insights component delete=d
servicebus namespace delete=dm; servicebus queue delete=d; servicebus topic delete=d
servicebus namespace authorization-rule keys list=sr
eventhubs namespace delete=dm; eventhubs eventhub delete=d
eventhubs namespace authorization-rule keys list=sr
iot hub delete=dm; iot hub connection-string show=sr
backup vault delete=dm; backup protection disable=c; backup item list=r
reservations reservation-order purchase=sp; reservations catalog show=r; reservations reservation-order calculate=r
consumption usage list=r; billing account list=r; costmanagement query=r
repos delete=dm; repos list=r; repos show=r; repos pr create=c; repos pr list=r; repos pr show=r
pipelines run=c; pipelines delete=d; pipelines list=r; pipelines show=r; pipelines runs list=r
pipelines variable-group list=r; pipelines variable list=r
devops project delete=dm; devops project list=r; devops configure=l; devops login=l
boards work-item delete=d; boards work-item show=r; boards query=r
graph query=r; provider register=c; provider list=r; provider show=r; feature register=c
tag delete=c; tag create=c; tag update=c; tag list=r
rest=c; term accept=spg; vm image terms accept=spg
databoxedge order create=sp; redis import=dbd; redis import-method=dbd; bicep format=l
`,
  doctl: `
auth remove=l; auth init=l; auth list=r; auth switch=l
auth=l; version=r; account get=r; account ratelimit=r; balance get=r; invoice list=r; invoice get=r
invoice summary=r; billing-history list=r; compute ssh=x; compute droplet create=spg
compute droplet delete=d; compute droplet list=r; compute droplet get=r
compute droplet-action power-off=c; compute droplet-action shutdown=c; compute droplet-action reboot=c
compute droplet-action rebuild=d; compute droplet-action restore=d; compute droplet-action password-reset=c
compute droplet-action snapshot=c; compute droplet-action resize=spg; compute droplet-action power-cycle=c
compute volume delete=d; compute snapshot delete=d; compute image delete=d; compute domain delete=dm
compute domain records delete=d; compute firewall delete=d; compute load-balancer delete=d
compute ssh-key delete=d; compute reserved-ip delete=d; compute floating-ip delete=d
compute cdn delete=d; compute cdn flush=c; compute certificate delete=d; compute tag delete=c
kubernetes cluster delete=dm; kubernetes cluster delete-selective=dm; kubernetes cluster list=r
kubernetes cluster kubeconfig save=l; kubernetes cluster kubeconfig show=sr; kubernetes cluster kubeconfig remove=l
kubernetes cluster node-pool delete=d; kubernetes cluster node-pool delete-node=d
kubernetes cluster create=spg; kubernetes cluster get=r; kubernetes options=r
databases delete=dm; databases list=r; databases get=r; databases connection=sr; databases db delete=dbd
databases user delete=d; databases user reset=c; databases user get=sr; databases create=spg
databases pool delete=d; databases replica delete=d; databases firewalls remove=c
databases maintenance-window=c; databases backups=r; databases resize=spg
apps delete=d; apps create=pub; apps update=pub; apps create-deployment=pub; apps list=r; apps get=r
apps logs=r; apps spec get=r; apps spec validate=r; apps propose=r; apps console=x; apps dev=l
registry delete=dm; registry repository delete-manifest=d; registry repository delete-tag=d
registry repository delete=d; registry garbage-collection start=d; registry login=l; registry logout=l
registry kubernetes-manifest=sr; registry docker-config=sr; registry get=r; registry repository list=r
projects delete=d; projects list=r; projects resources assign=c; vpcs delete=d
serverless undeploy=d; serverless deploy=pub; serverless install=l; serverless connect=l
serverless functions invoke=c; serverless activations=r; serverless init=l; serverless watch=c
monitoring alert delete=c; spaces keys delete=d; spaces keys create=sr; spaces keys list=r
1-click list=r; sizes=r; regions=r
compute load-balancer remove-droplets=c; compute load-balancer remove-forwarding-rules=c
compute load-balancer purge-cache=c; compute firewall remove-droplets=c; compute firewall remove-tags=c
registries delete=dm; registries repository delete-manifest=d; registries repository delete-tag=d
registries garbage-collection start=d; registries login=l; registries logout=l; registries docker-config=sr
`,
  hcloud: `
context delete=l; config unset=l; config remove=l
version=r; context=l; completion=l; config=l; all list=r; datacenter=r; location=r; server-type=r
iso=r; load-balancer-type=r; server delete=d; server list=r; server describe=r; server create=spg
server poweroff=c; server poweron=c; server reboot=c; server reset=c; server shutdown=c
server rebuild=d; server reset-password=c; server ssh=x; server ip=r; server metrics=r
server request-console=c; server change-type=spg; server enable-rescue=c; server create-image=c
server detach-volume=c; server disable-protection=c; server enable-protection=c
volume delete=d; network delete=d; firewall delete=d; load-balancer delete=d; image delete=d
ssh-key delete=d; floating-ip delete=d; primary-ip delete=d; certificate delete=d
placement-group delete=d; storage-box delete=dm; zone delete=dm; zone rrset delete=d
firewall delete-rule=c; firewall remove-from-resource=c; network remove-route=c; network remove-subnet=c
load-balancer remove-target=c; load-balancer delete-service=c
`,
  'linode-cli': `
configure=l; completion=l; set-user=l; show-users=r; remove-user=l; regions=r; account view=r
account invoices-list=r; account payments-list=r; account payment-create=sp; account cancel=dm
linodes delete=d; linodes list=r; linodes view=r; linodes create=spg; linodes rebuild=d
linodes boot=c; linodes reboot=c; linodes shutdown=c; linodes resize=spg; linodes disk-delete=d
linodes config-delete=d; linodes clone=spg; linodes linode-reset-password=c; linodes rescue=c
volumes delete=d; volumes list=r; volumes detach=c; domains delete=dm; domains records-delete=d
domains list=r; lke cluster-delete=dm; lke pool-delete=d; lke node-delete=d; lke clusters-list=r
lke kubeconfig-view=sr; lke kubeconfig-delete=c; lke cluster-create=spg
databases mysql-delete=dm; databases postgresql-delete=dm; databases mysql-list=r
databases mysql-creds-view=sr; databases postgresql-creds-view=sr
obj rb=dm; obj rm=dg; obj del=dg; obj ls=r; obj la=r; obj mb=c; obj put=c0; obj get=r
obj signurl=r; obj du=r; object-storage delete=dm; object-storage keys-delete=d
object-storage keys-create=sr; object-storage cancel=dm
nodebalancers delete=d; firewalls delete=d; stackscripts delete=d; images delete=d
sshkeys delete=d; networking ip-delete=d; vpcs delete=d; tags delete=c; profile view=r
profile tokens-list=r; profile token-create=sr; profile token-delete=d; events list=r
`,
  eksctl: `
version=r; info=r; completion=l; get=r; create cluster=spg; create nodegroup=spg
create=c; delete cluster=dm; delete nodegroup=d; delete fargateprofile=d; delete addon=d
delete iamserviceaccount=d; delete iamidentitymapping=c; delete podidentityassociation=c
delete accessentry=c; delete=d; update=c; upgrade=c; scale nodegroup=c; drain nodegroup=c
utils write-kubeconfig=l; utils describe-stacks=r; utils describe-addon-versions=r
utils describe-addon-configuration=r; utils nodegroup-health=r; utils schema=r; utils=c
enable=c; set=c; unset=c; associate=c; disassociate=c; register cluster=c; deregister cluster=d
anywhere=c
`,
  fly: `
_=r; version=r; version upgrade=l; doctor=r; docs=r; platform=r; dashboard=r; open=r; status=r; logs=r
info=r; history=r; releases=r; services=r; checks=r; dig=r; ping=r; jobs=r; settings=l; agent=l
auth=l; auth whoami=r; auth token=sr; auth docker=l; tokens create=sr; tokens list=r; tokens revoke=d
apps list=r; apps destroy=dm; apps create=c; apps move=c; apps restart=c; apps open=r; apps releases=r
apps errors=r; destroy=dm; deploy=pub; launch=pub; restart=c; suspend=c; resume=c; move=c
scale show=r; scale count=c; scale vm=spg; scale memory=spg; autoscale=c
secrets list=r; secrets set=c; secrets unset=c; secrets import=c; secrets deploy=pub; secrets sync=c
volumes list=r; volumes show=r; volumes destroy=d; volumes delete=d; volumes create=spg
volumes extend=spg; volumes fork=c; volumes update=c; volumes snapshots list=r; volumes snapshots create=c
machine list=r; machine status=r; machine destroy=d; machine remove=d; machine rm=d; machine kill=c
machine stop=c; machine start=c; machine restart=c; machine run=c; machine update=c; machine clone=c
machine exec=x; machine cordon=c; machine uncordon=c; machine create=c; machine leases=c; machine suspend=c
machines list=r; machines destroy=d; machines stop=c; machines start=c; machines restart=c
postgres list=r; postgres create=spg; postgres connect=x; postgres attach=c; postgres detach=c
postgres db list=r; postgres users list=r; postgres failover=c; postgres restart=c; postgres config show=r
postgres config update=c; postgres backup=c; postgres import=dbc; postgres barman=c; postgres events=r
pg list=r; pg create=spg; pg connect=x; pg attach=c; pg detach=c
mpg list=r; mpg status=r; mpg connect=x; mpg proxy=l; mpg create=spg; mpg destroy=dm
redis list=r; redis status=r; redis create=spg; redis destroy=d; redis connect=x; redis dashboard=r
storage list=r; storage create=c; storage destroy=dm; storage status=r; storage dashboard=r
extensions=c; ext=c
ssh console=x; ssh sftp=x; ssh issue=l; ssh log=r; console=x; sftp=x; proxy=l; wireguard=l
ips list=r; ips release=d; ips allocate-v4=spg; ips allocate-v6=c; ips private=r; ips allocate=c
certs list=r; certs show=r; certs check=r; certs add=c; certs remove=d; certs delete=d; certs setup=r
config show=r; config save=l; config validate=r; config env=r; config display=r
image show=r; image update=c; regions=r; orgs list=r; orgs show=r; orgs delete=dm; orgs create=c
orgs remove=c; orgs invite=c; releases=r; incidents=r; consul attach=c; consul detach=c
tigris=c; mcp=l; synthetics=c
agent stop=l; agent restart=l; settings=l; settings autoupdate disable=l; extensions=c; postgres backup=g
apps=g; billing=g; certs=g; consul=g; deployments=g; image=g; ips=g; machine=g; machine leases=g; mpg=g; orgs=g
postgres=g; redis=g; secrets=g; setup=g; skills=l; sprites=g; storage=g; tokens=g; volumes=g
targets=r; delete-target=l; dtg=l; edit-target=l; etg=l; format-pipeline=l; validate-pipeline=l; get-pipeline=r
destroy-pipeline=d; dp=d; destroy-team=dm; dt=dm; prune-worker=c; hijack=x; intercept=x; rb=c; rerun-build=c
sprites spend-limit remove=c
`,
  heroku: `
plugins uninstall=l; plugins remove=l; plugins unlink=l; plugins install=l; plugins link=l; plugins update=l
_=r; help=r; version=r; update=l; login=l; logout=l; whoami=r; status=r; autocomplete=l; local=l
plugins=l; labs=r; labs enable=c; labs disable=c; features=r; git remote=l; git clone=l
auth login=l; auth logout=l; auth whoami=r; auth token=sr; auth 2fa=l; authorizations=r
authorizations create=sr; authorizations revoke=d; authorizations destroy=d; authorizations info=sr
apps=r; apps list=r; apps info=r; info=r; apps create=c; create=c; apps destroy=dm; apps delete=dm
destroy=dm; apps rename=c; rename=c; apps transfer=c; apps open=r; open=r; apps errors=r; apps join=c
apps leave=c; apps lock=c; apps unlock=c; apps favorites=r; apps stacks=r; apps stacks set=c
pg=r; pg info=r; pg reset=dbd; pg psql=x; psql=x; pg backups=r; pg backups info=r; pg backups url=sr
pg backups capture=c; pg backups delete=d; pg backups restore=dbd; pg backups download=r
pg backups schedule=c; pg backups schedules=r; pg backups unschedule=c; pg backups cancel=c
pg copy=dbd; pg push=dbd; pg pull=r; pg credentials=r; pg credentials url=sr; pg credentials create=c
pg credentials destroy=d; pg credentials rotate=c; pg credentials repair-default=c; pg kill=c
pg killall=c; pg promote=c; pg upgrade=c; pg upgrade run=c; pg maintenance=r; pg maintenance run=c
pg maintenance window=c; pg wait=r; pg ps=r; pg diagnose=r; pg outliers=r; pg locks=r; pg blocking=r
pg bloat=r; pg vacuum-stats=r; pg links=r; pg links destroy=d; pg links create=c; pg unfollow=c
pg connection-pooling attach=c; pg settings=r; pg repoint=c; pg outliers reset=c
pg vacuum_stats=r; pg index_usage=r; pg table_size=r; pg long_running_queries=r
redis=r; redis info=r; redis cli=x; redis credentials=sr; redis credentials reset=c; redis promote=c
redis maxmemory=c; redis timeout=c; redis wait=r; redis upgrade=c; redis keyspace-notifications=c
addons=r; addons info=r; addons plans=r; addons services=r; addons docs=r; addons open=r; addons wait=r
addons create=sp; addons upgrade=sp; addons downgrade=spg; addons destroy=d; addons delete=d
addons remove=d; addons attach=c; addons detach=c; addons rename=c
config=sr; config get=sr; config set=c; config unset=c; config edit=c
ps=r; ps scale=c; scale=c; ps restart=c; restart=c; ps stop=c; ps kill=c; ps exec=x; ps type=spg
ps resize=spg; ps wait=r; ps autoscale enable=c; ps autoscale disable=c; ps copy=x; ps forward=l
ps socks=l; dyno restart=c; dyno stop=c; dyno kill=c; dyno scale=c; dyno resize=spg
run=x; run detached=x; run inside=x; console=x; rake=x; logs=r; drains=r; drains add=c; drains remove=c
releases=r; releases info=r; releases output=r; releases rollback=pub; rollback=pub; releases retry=c
domains=r; domains info=r; domains wait=r; domains add=c; domains remove=d; domains clear=dm
domains update=c; certs=r; certs info=r; certs add=c; certs remove=d; certs update=c; certs auto=r
certs auto enable=c; certs auto disable=c; certs generate=l
maintenance=r; maintenance on=c; maintenance off=c; container login=l; container logout=l
container push=c; container release=pub; container run=l; container pull=l; container rm=c
buildpacks=r; buildpacks add=c; buildpacks set=c; buildpacks remove=c; buildpacks clear=c
buildpacks search=r; buildpacks info=r; buildpacks versions=r; builds=r; builds create=pub
builds cancel=c; builds info=r; builds output=r; builds cache purge=c; repo purge-cache=c; repo purge_cache=c
access=r; access add=c; access remove=c; access update=c; members=r; members add=c; members remove=d
members set=c; sharing add=c; sharing remove=c; keys=r; keys add=c; keys remove=c; keys clear=c
pipelines=r; pipelines info=r; pipelines create=c; pipelines add=c; pipelines remove=c
pipelines promote=pub; pipelines destroy=d; pipelines diff=r; pipelines open=r; pipelines update=c
pipelines rename=c; pipelines connect=c; pipelines setup=c; pipelines transfer=c
reviewapps enable=c; reviewapps disable=c; ci=r; ci run=c; ci rerun=c; ci debug=x; ci config=sr
ci config set=c; ci config unset=c; spaces=r; spaces info=r; spaces create=spg; spaces destroy=dm
spaces rename=c; spaces wait=r; teams=r; orgs=r; regions=r; stack=r; stack set=c; notifications=r
webhooks=r; webhooks add=c; webhooks remove=c; webhooks update=c; sessions=r; clients=r
clients create=sr; clients destroy=d; clients rotate=c; psql=x; sql=x
kafka=r; kafka topics destroy=d; kafka topics create=c; kafka fail=c; kafka consumer-groups destroy=d
ai models destroy=d; telemetry=r; usage=r; data=r
apps favorites remove=c0; auth 2fa disable=c; 2fa disable=c; twofactor disable=c; features disable=c; features enable=c
data=g; spaces=g; spaces peerings=r; spaces trusted-ips=r; spaces trusted-ips remove=c; spaces vpn=g
spaces vpn config=sr; data pg attachments destroy=c; data pg credentials url=sr; pg stats-reset=c; redis stats-reset=c
config remove=c
`,
  vercel: `
_=pub; deploy=pub; help=r; whoami=r; login=l; logout=l; switch=l; teams list=r; teams ls=r
teams add=c; teams invite=c; teams switch=l; link=l; init=l; dev=l; build=l; pull=sr; open=r
ls=r; list=r; inspect=r; logs=r; log=r; bisect=r; telemetry=l; guidance=l; mcp=l; curl=r; httpstat=r
remove=dm; rm=dm; redeploy=pub; promote=pub; rollback=pub; rolling-release=pub; rr=pub
project ls=r; project list=r; project add=c; project rm=dm; project remove=dm; project inspect=r
projects ls=r; projects list=r; projects add=c; projects rm=dm; projects remove=dm
env ls=r; env list=r; env pull=sr; env add=c; env rm=c; env remove=c; env update=c; env run=l
domains ls=r; domains list=r; domains inspect=r; domains add=c; domains rm=d; domains remove=d
domains buy=sp; domains move=c; domains transfer-in=sp; domains price=r
dns ls=r; dns list=r; dns add=c; dns rm=d; dns remove=d; dns import=c
alias ls=r; alias list=r; alias set=pub; alias rm=d; alias remove=d
certs ls=r; certs list=r; certs issue=c; certs rm=d; certs remove=d; certs add=c
secrets ls=r; secrets add=c; secrets rm=d; secrets rename=c
git connect=c; git disconnect=c; integration list=r; integration add=spg; integration remove=d
integration-resource remove=d; integration-resource disconnect=c; integration open=r; install=spg
blob list=r; blob ls=r; blob put=c0; blob del=dg; blob copy=c0; blob store add=c; blob store remove=dm
blob store rm=dm; blob store get=r; cache purge=c; cache invalidate=c; target list=r; target ls=r
microfrontends pull=l; billing=r; teams rm=dm
api=g; ci=g; cache=g; env=g; environments=g; flags=g; git=g; microfrontends=g; project=g; projects=g; certs=g; dns=g
domains=g; alias=g; redirects=g; routes=g; ai-gateway=g; blob=g; crons=g; daemons=g; drives=g; global-config=g; edge-config=g
networking=g; sandbox=g; schedules=g; storage=g; vcr=g; alerts=g; comments=g; drains=g; firewall=g; kms=g
monitors=g; reviews=g; security=g; webhooks=g; organizations=g; teams=g; tokens=g; connect=g; integration=g
deploy-hooks=g; activity=r; agent-runs=r; metrics=r; templates=g; docs=r; kb=r; changelog=r; feedback=l; upgrade=l
setup=l; skills=l; signup=l; token-pass=l; agent=l; version=l; buy=sp; billing budgets remove=c
blob delete=dg; blob delete-store=dm; blob empty-store=dm; project cancel=c; connect token=sr; vcr login=l
connect detach=c; connect revoke-tokens=c
`,
  netlify: `
lm uninstall=l; completion uninstall=l; completion remove=l
_=r; help=r; status=r; status hooks=r; login=l; logout=l; switch=l; link=l; unlink=l; init=c; open=r
open admin=r; open site=r; dev=l; dev exec=l; build=l; serve=l; watch=r; completion=l; recipes=l
recipes list=r; deploy=pub; sites list=r; sites create=c; sites create-template=c; sites delete=dm
env list=sr; env get=sr; env set=c; env unset=c; env import=c; env clone=c
functions list=r; functions build=l; functions create=l; functions invoke=l; functions serve=l
logs=r; logs function=r; logs deploy=r; blobs list=r; blobs get=r; blobs set=c0; blobs delete=dg
addons list=r; addons create=spg; addons delete=d; addons config=c; addons auth=r
api=c; lm=l; clone=l; db=c; db init=c; agents=c; ntl=r
agents=g; blobs=g; claim=c; curl=r; database=g; database reset=dbg; database migrations=l; database connect=x
env=g; functions=g; sites=g; teams=g; api=g
`,
  supabase: `
_=r; help=r; status=r; start=l; stop=l; init=l; login=l; logout=l; link=l; unlink=l; bootstrap=l
completion=l; services=r; gen=l; test=l; test db=l; test new=l; seed=dbg; seed buckets=c0
db reset=dbg; db push=dbc; db pull=l; db diff=r; db dump=r; db lint=r; db start=l; db remote commit=l
db remote changes=r; db branch=l; db test=l
migration new=l; migration list=r; migration up=dbc; migration down=dbg; migration repair=dbc
migration squash=l; migration fetch=l
functions list=r; functions new=l; functions serve=l; functions deploy=pub; functions delete=d
functions download=r; secrets list=r; secrets set=c; secrets unset=c
projects list=r; projects create=spg; projects delete=dm; projects api-keys=sr
orgs list=r; orgs create=c; branches list=r; branches get=r; branches create=spg; branches delete=dm
branches update=c; branches disable=dm; branches pause=c; branches unpause=c
storage ls=r; storage cp=c0; storage mv=c; storage rm=dg; inspect=r; snippets=r
sso list=r; sso show=r; sso info=r; sso add=c; sso update=c; sso remove=d
domains get=r; domains create=c; domains activate=c; domains delete=d; domains reverify=c
vanity-subdomains get=r; vanity-subdomains check-availability=r; vanity-subdomains activate=c
vanity-subdomains delete=d; network-bans get=r; network-bans remove=c
network-restrictions get=r; network-restrictions update=c; ssl-enforcement get=r
ssl-enforcement update=c; postgres-config get=r; postgres-config update=c; postgres-config delete=c
encryption get-root-key=sr; encryption update-root-key=c; backups list=r; backups restore=dbd
config push=c
stack=l; warehouse=g; seed=dbg; traces=l; skill=l; config=l; config push=c; config validate=l; config diff=r; compute=g; db query=dbc
`,
  railway: `
_=r; help=r; whoami=r; status=r; list=r; logs=r; docs=r; open=r; login=l; logout=l; link=l; unlink=l
init=c; completion=l; run=x; shell=x; dev=l; up=pub; deploy=pub; redeploy=pub; down=d; delete=dm
add=spg; service=l; environment=l; environment new=c; environment delete=dm; environment link=l
variables=sr; variable=sr; variable list=sr; variable set=c; variable delete=c; domain=c
volume list=r; volume add=spg; volume delete=dm; volume update=c; volume detach=c; volume attach=c
connect=x; ssh=x; scale=spg; restart=c; deployment list=r; functions=c; check_updates=r; starship=r
service=g; service restart=c; service redeploy=pub; service delete=dm; environment list=r; ssh keys=g; ssh config=l
dev clean=dbg; variable remove=c; variable rm=c; variable ls=sr; _=r; functions=g; domain=g; volume files=g; volume browse=l; bucket=g
bucket credentials=sr; cdn=g; cron=g; database=g; database credentials=sr; deployment=g; project=g; sandbox=g; sandbox ssh=x; sandbox exec=x
cloud-agent=g; cloud-agent ssh=x; autoupdate=l; code=l; mcp=l; metrics=r; observability=r; stack=l; telemetry=l; api=r; templates=r
trace=g; waf=g; volume=g; variable=g; environment=g; environment link=l; ssh=x
domain=c; functions push=pub
`,
  render: `
_=r; help=r; login=l; logout=l; whoami=r; workspace=l; workspaces=r; services=r; services list=r
services instances=r; deploys list=r; deploys create=pub; deploys cancel=c; logs=r; psql=x; ssh=x
pgcli=x; kv-cli=x; redis-cli=x; valkey-cli=x; restart=c; environments=r; projects=r; jobs list=r
jobs create=c; jobs cancel=c; blueprints validate=r; skills=l; docs=r; completion=l
`,
  wrangler: `
_=r; help=r; docs=r; whoami=r; login=l; logout=l; init=l; dev=l; types=l; generate=l; telemetry=l
complete=l; check=r; setup=l; auth token=sr; deploy=pub; publish=pub; delete=d; tail=r; rollback=pub
versions list=r; versions view=r; versions upload=c; versions deploy=pub; versions secret put=c
versions secret delete=c; versions secret list=r; deployments list=r; deployments status=r
deployments view=r; triggers deploy=pub
secret put=c; secret delete=c; secret list=r; secret bulk=c
d1 list=r; d1 info=r; d1 insights=r; d1 create=c; d1 delete=dbd; d1 execute=dbc; d1 export=r
d1 migrations list=r; d1 migrations create=l; d1 migrations apply=dbc; d1 time-travel info=r
d1 time-travel restore=dbd; d1 backup list=r; d1 backup create=c; d1 backup restore=dbd
d1 backup download=r
kv namespace list=r; kv namespace create=c; kv namespace delete=dm; kv namespace rename=c
kv key list=r; kv key get=r; kv key put=c0; kv key delete=dg; kv bulk get=r; kv bulk put=c
kv bulk delete=dm
r2 bucket list=r; r2 bucket info=r; r2 bucket create=c; r2 bucket delete=dm; r2 bucket update=c
r2 object get=r; r2 object put=c0; r2 object delete=dg; r2 bucket lifecycle remove=c
r2 bucket lifecycle add=c; r2 bucket cors delete=c; r2 bucket domain remove=c
r2 bucket notification delete=c; r2 bucket sippy disable=c; r2 bucket dev-url disable=c
r2 bucket lock remove=c
pages dev=l; pages deploy=pub; pages publish=pub; pages project list=r; pages project create=c
pages project delete=dm; pages deployment list=r; pages deployment tail=r; pages deployment create=pub
pages deployment delete=d; pages secret put=c; pages secret delete=c; pages secret list=r
pages secret bulk=c; pages functions build=l; pages download config=l
queues list=r; queues info=r; queues create=c; queues delete=d; queues update=c; queues purge=d
queues consumer add=c; queues consumer remove=c; queues pause-delivery=c; queues resume-delivery=c
hyperdrive list=r; hyperdrive get=r; hyperdrive create=c; hyperdrive delete=d; hyperdrive update=c
vectorize list=r; vectorize get=r; vectorize info=r; vectorize query=r; vectorize create=c
vectorize delete=dm; vectorize insert=c; vectorize upsert=c; vectorize delete-vectors=d
dispatch-namespace list=r; dispatch-namespace get=r; dispatch-namespace delete=dm
dispatch-namespace create=c; workflows list=r; workflows describe=r; workflows delete=d
workflows trigger=c; workflows instances list=r; workflows instances terminate=c
workflows instances terminate-all=c; containers list=r; containers info=r; containers delete=d
containers build=l; containers push=c; cert list=r; cert upload=c; cert delete=d
mtls-certificate list=r; mtls-certificate upload=c; mtls-certificate delete=d
pubsub namespace delete=dm; pubsub broker delete=d; pubsub namespace list=r
secrets-store store list=r; secrets-store store delete=dm; secrets-store secret delete=d
secrets-store secret list=r; secrets-store secret create=c; pipelines list=r; pipelines delete=d
ai models=r; ai finetune list=r; cloudchamber list=r; cloudchamber delete=d; build=l
preview=pub; ai-search=g; artifacts=g; basin=g; cert=g; containers=g; d1=g; email=g; hyperdrive=g; kv=g
pages=g; queues=g; r2=g; secret=g; secrets-store=g; triggers=g; tunnel=g; vectorize=g; versions=g; vpc=g; workflows=g
auth=l; auth delete=l; auth deactivate=l
preview delete=d; preview secret=g; preview secret delete=c; preview base-config=g; preview base-config secret delete=c
`,
  firebase: `
_=r; help=r; login=l; logout=l; login ci=sr; login list=r; login use=l; login add=l; use=l; init=l
open=r; serve=l; emulators start=l; emulators exec=l; emulators export=l; setup emulators=l
projects list=r; projects create=c; projects addfirebase=c; apps list=r; apps create=c
apps sdkconfig=r; apps android sha list=r; apps android sha create=c; apps android sha delete=c
deploy=pub; hosting disable=d; hosting channel deploy=pub; hosting channel delete=d
hosting channel list=r; hosting channel open=r; hosting channel create=c; hosting clone=pub
hosting sites list=r; hosting sites get=r; hosting sites create=c; hosting sites delete=dm
firestore delete=dbd; firestore indexes=r; firestore locations=r; firestore databases list=r
firestore databases get=r; firestore databases create=c; firestore databases delete=dbd
firestore databases update=c; firestore databases restore=c; firestore backups list=r
firestore backups delete=d; firestore backups schedules delete=c; firestore bulkdelete=dbd
database get=r; database set=dbc; database update=dbc; database push=dbc; database remove=dbd
database profile=r; database instances list=r; database instances create=c; database rules get=r
database rules release=pub; database import=dbc; database settings get=r; database settings set=c
auth export=sr; auth import=c
functions list=r; functions log=r; functions shell=l; functions delete=d; functions config get=sr
functions config set=c; functions config unset=c; functions config clone=c; functions config export=sr
functions secrets access=sr; functions secrets get=r; functions secrets set=c
functions secrets destroy=d; functions secrets prune=d; functions artifacts setpolicy=c
remoteconfig get=r; remoteconfig rollback=pub; remoteconfig versions list=r
ext=r; ext list=r; ext info=r; ext install=c; ext uninstall=d; ext update=c; ext configure=c
ext export=l; ext dev init=l; ext dev upload=pub; ext dev register=c; ext sdk install=l
appdistribution distribute=pub; appdistribution testers add=c; appdistribution testers remove=c
appdistribution groups delete=c; crashlytics symbols upload=c0
crashlytics mappingfile upload=c0; target=l; target apply=l; target clear=l; target remove=l
experiments list=r; experiments enable=l; experiments disable=l; storage rules=r
apphosting backends list=r; apphosting backends get=r; apphosting backends create=c
apphosting backends delete=dm; apphosting secrets access=sr; apphosting secrets set=c
apphosting rollouts create=pub; apphosting secrets describe=r
dataconnect sdk generate=l; dataconnect sql diff=r; dataconnect sql migrate=dbc
dataconnect services list=r; dataconnect sql shell=x; dataconnect sql setup=dbc
`,
  vault: `
_=r; version=r; status=r; login=l; path-help=r; server=l; agent=l; proxy=l; debug=r; monitor=r
read=sr; write=c; delete=d; list=r; patch=c; unwrap=sr; print token=sr; print=r
kv get=sr; kv list=r; kv put=c; kv patch=c; kv delete=d; kv undelete=c; kv destroy=d
kv rollback=c; kv metadata get=r; kv metadata put=c; kv metadata patch=c; kv metadata delete=dm
kv enable-versioning=c; secrets list=r; secrets enable=c; secrets disable=dm; secrets move=c
secrets tune=c; auth list=r; auth enable=c; auth disable=dm; auth tune=c; auth help=r; auth move=c
policy list=r; policy read=r; policy write=c; policy delete=d; policy fmt=l
token lookup=r; token capabilities=r; token create=sr; token renew=c; token revoke=d
lease lookup=r; lease renew=c; lease revoke=d; audit list=r; audit enable=c; audit disable=d
namespace list=r; namespace lookup=r; namespace create=c; namespace delete=dm; namespace patch=c
operator init=sr; operator unseal=c; operator seal=dm; operator step-down=c; operator rekey=c
operator rotate=c; operator generate-root=sr; operator key-status=r; operator members=r
operator diagnose=r; operator usage=r; operator raft list-peers=r; operator raft remove-peer=d
operator raft snapshot save=sr; operator raft snapshot restore=dm; operator raft join=c
operator raft autopilot state=r; operator raft autopilot get-config=r; operator migrate=c
plugin list=r; plugin info=r; plugin register=c; plugin deregister=d; plugin reload=c
ssh=x; pki health-check=r; pki issue=c; pki list-intermediates=r; pki verify-sign=r; pki reissue=c
transit import=c; transform import=c; events subscribe=r; hcp connect=l; hcp disconnect=l
`,
  consul: `
_=r; version=r; info=r; members=r; validate=r; monitor=r; watch=r; rtt=r; debug=r; troubleshoot=r
agent=l; reload=c; join=c; leave=c; force-leave=d; maint=c; lock=c; event=c; exec=x; login=l; logout=l
kv get=r; kv export=r; kv put=c; kv import=c; kv delete=d
catalog services=r; catalog nodes=r; catalog datacenters=r; services register=c
services deregister=d; services export=c; services exported-services=r
acl bootstrap=sr; acl token list=r; acl token read=r; acl token create=sr; acl token delete=d
acl token update=c; acl token clone=sr; acl policy list=r; acl policy read=r; acl policy create=c
acl policy update=c; acl policy delete=d; acl role list=r; acl role read=r; acl role create=c
acl role delete=d; acl role update=c; acl auth-method delete=d; acl binding-rule delete=d
acl set-agent-token=c; acl templated-policy=r
snapshot save=sr; snapshot restore=dm; snapshot inspect=r; snapshot agent=c; snapshot decode=r
operator raft list-peers=r; operator raft remove-peer=d; operator raft transfer-leader=c
operator autopilot get-config=r; operator autopilot set-config=c; operator autopilot state=r
operator usage=r; operator area=c; intention list=r; intention get=r; intention check=r
intention match=r; intention create=c; intention delete=d; config list=r; config read=r
config write=c; config delete=d; namespace list=r; namespace read=r; namespace create=c
namespace write=c; namespace delete=dm; namespace update=c; partition delete=dm; partition list=r
peering list=r; peering read=r; peering delete=d; peering generate-token=sr; peering establish=c
keyring=c; connect ca get-config=r; connect ca set-config=c; connect proxy=l; connect envoy=l
connect expose=c; connect redirect-traffic=c; tls ca create=l; tls cert create=l; license get=r
resource list=r; resource read=r; resource apply=c; resource delete=d
`,
  nomad: `
_=r; version=r; status=r; ui=r; monitor=r; fmt=l; login=l; agent=l; agent-info=r; tls=l; setup=c
run=c; plan=r; validate=r; stop=c; logs=r; exec=x; init=l
job run=c; job plan=r; job validate=r; job status=r; job history=r; job inspect=r; job init=l
job stop=c; job revert=c; job dispatch=c; job eval=c; job scale=c; job scaling-events=r
job restart=c; job promote=pub; job deployments=r; job allocs=r; job periodic force=c
job action=x; job tag apply=c; job tag unapply=c; job start=c
node status=r; node drain=c; node eligibility=c; node config=r; node meta read=r; node meta apply=c
node pool list=r; node pool info=r; node pool apply=c; node pool delete=d; node pool nodes=r
node pool jobs=r; alloc status=r; alloc logs=r; alloc fs=r; alloc exec=x; alloc restart=c
alloc stop=c; alloc signal=c; alloc checks=r; alloc pause=c
namespace list=r; namespace status=r; namespace inspect=r; namespace apply=c; namespace delete=dm
volume status=r; volume init=l; volume create=c; volume register=c; volume delete=d
volume deregister=d; volume detach=c; volume snapshot create=c; volume snapshot delete=d
volume snapshot list=r; system gc=c; system reconcile summaries=c
acl bootstrap=sr; acl token list=r; acl token info=r; acl token self=r; acl token create=sr
acl token delete=d; acl token update=c; acl policy list=r; acl policy info=r; acl policy apply=c
acl policy delete=d; acl policy self=r; acl role delete=d; acl role list=r; acl role info=r
acl role create=c; acl auth-method delete=d; acl binding-rule delete=d
var get=sr; var list=r; var put=c; var purge=d; var init=l; var lock=c
operator snapshot save=sr; operator snapshot restore=dm; operator snapshot inspect=r
operator snapshot agent=c; operator raft list-peers=r; operator raft remove-peer=d
operator raft transfer-leadership=c; operator autopilot get-config=r; operator autopilot set-config=c
operator autopilot health=r; operator scheduler get-config=r; operator scheduler set-config=c
operator root keyring list=r; operator root keyring rotate=c; operator root keyring remove=d
operator debug=r; operator metrics=r; operator api=c; operator gossip keyring=c
server members=r; server force-leave=d; server join=c
deployment list=r; deployment status=r; deployment promote=pub; deployment fail=c
deployment pause=c; deployment resume=c; deployment unblock=c
eval list=r; eval status=r; eval delete=c; service list=r; service info=r; service delete=d
quota list=r; quota status=r; quota inspect=r; quota apply=c; quota delete=d; quota init=l
sentinel list=r; sentinel read=r; sentinel apply=c; sentinel delete=d
scaling policy list=r; scaling policy info=r; recommendation list=r; recommendation info=r
recommendation apply=c; recommendation dismiss=c; license get=r; plugin status=r
`,
  packer: `
plugin remove=l
_=r; version=r; build=spg; validate=l; fmt=l; init=l; inspect=r; console=l; fix=l; hcl2_upgrade=l
plugins install=l; plugins remove=l; plugins installed=r; plugins required=r; plugin=l
`,
  cdk: `
_=r; version=r; list=r; ls=r; diff=r; synth=l; synthesize=l; doctor=r; docs=r; doc=r; context=l
metadata=r; notices=r; acknowledge=l; ack=l; init=l; drift=r; flags=l; deploy=pub; destroy=dm
bootstrap=c; watch=pub; import=c; migrate=l; rollback=c; gc=d; refactor=c; cli-telemetry=l
`,
  sam: `
_=r; version=r; docs=r; init=l; build=l; validate=r; local=l; local invoke=l; local start-api=l
local start-lambda=l; local generate-event=l; local callback=l; local execution=l
deploy=pub; delete=dm; sync=pub; package=c0; publish=pub; logs=r; traces=r
list=r; list resources=r; list endpoints=r; list stack-outputs=r
pipeline init=l; pipeline bootstrap=c; remote invoke=c; remote test-event get=r
remote test-event list=r; remote test-event put=c; remote test-event delete=c
remote execution=c; remote callback=c
`,
  serverless: `
plugin remove=l
_=r; help=r; version=r; deploy=pub; deploy function=pub; deploy list=r; deploy list functions=r
remove=dm; package=l; print=r; info=r; logs=r; metrics=r; invoke=c; invoke local=l
rollback=pub; rollback function=pub; plugin install=l; plugin uninstall=l; plugin list=r
plugin search=r; config=l; config credentials=l; create=l; install=l; login=l; logout=l
dev=c; offline=l; offline start=l; doctor=r; generate-event=l; test=c; dashboard=r; studio=c
support=r; usage=r; onboarding=l; prune=d; slstats=l; reconcile=c; update=l; upgrade=l
param list=r; param get=sr; output list=r; output get=r; compose=c; print=r; s3deploy=pub
`,
  argocd: `
_=r; version=r; help=r; login=l; logout=l; relogin=l; context=l; completion=l; configure=l
app list=r; app get=r; app diff=r; app history=r; app logs=r; app manifests=r; app resources=r
app wait=r; app sync=pub; app rollback=pub; app create=c; app set=c; app unset=c; app patch=c
app edit=c; app delete=dm; app delete-resource=d; app terminate-op=c; app actions list=r
app actions run=c; app patch-resource=c; app add-source=c; app remove-source=c
app confirm-deletion=dm; app get-resource=r
appset list=r; appset get=r; appset create=c; appset delete=dm; appset generate=r
cluster list=r; cluster get=r; cluster add=c; cluster rm=d; cluster set=c; cluster rotate-auth=c
repo list=r; repo get=r; repo add=c; repo rm=d; repocreds list=r; repocreds add=c; repocreds rm=d
proj list=r; proj get=r; proj create=c; proj delete=dm; proj set=c; proj edit=c
proj add-source=c; proj remove-source=c; proj add-destination=c; proj remove-destination=c
proj role delete=c; proj role create=c; proj role create-token=sr; proj role delete-token=c
proj windows delete=c; proj windows add=c
account list=r; account get=r; account get-user-info=r; account can-i=r; account update-password=c
account generate-token=sr; account delete-token=d; account bcrypt=l
cert list=r; cert add-tls=c; cert add-ssh=c; cert rm=d; gpg list=r; gpg get=r; gpg add=c; gpg rm=d
admin initial-password=sr; admin export=sr; admin import=dm; admin dashboard=l
admin settings=r; admin cluster=r; admin app=r; admin notifications=r; admin repo=r; admin proj=r
admin redis-initial-password=sr
`,
  flux: `
_=r; version=r; check=r; get=r; logs=r; events=r; stats=r; trace=r; tree=r; diff=r; export=r
completion=l; debug=r; envsubst=l; build=l; bootstrap=c; install=c; uninstall=dm; create=c
create secret=c; create tenant=c; delete=d; reconcile=c; suspend=c; resume=c; push=pub; pull=l
tag=pub; migrate=c; list=r
`,
  k3d: `
_=r; version=r; completion=l; cluster list=r; cluster ls=r; cluster get=r; cluster create=l; cluster start=l
cluster stop=l; cluster edit=l; cluster delete=dg; cluster rm=dg; node list=r; node ls=r; node create=l
node start=l; node stop=l; node edit=l; node delete=dg; node rm=dg; kubeconfig=l; image import=l
image load=l; registry list=r; registry create=l; registry delete=dg; config=l
`,
  kind: `
_=r; version=r; completion=l; create cluster=l; delete cluster=dg; delete clusters=dg
get clusters=r; get nodes=r; get kubeconfig=r; load=l; export kubeconfig=l; export logs=l
build node-image=l
`,
  minikube: `
_=r; version=r; status=r; ip=r; logs=r; profile=l; profile list=r; start=l; stop=l; pause=l
unpause=l; delete=dg; dashboard=l; service=l; tunnel=l; addons list=r; addons enable=l
addons disable=l; addons configure=l; addons open=l; addons images=r; config=l; ssh=l; ssh-key=r
ssh-host=r; cp=l; mount=l; image load=l; image build=l; image ls=r; image list=r; image rm=l
image pull=l; image push=c0; image save=l; image tag=l; cache=l; node list=r; node add=l
node delete=dg; node start=l; node stop=l; update-check=r; update-context=l; docker-env=r
podman-env=r; completion=l; options=r; license=r
`,
  pulumi: `
plugin rm=l; plugin install=l; plugin ls=r
_=r; version=r; about=r; whoami=r; login=l; logout=l; new=l; preview=r; up=c; update=c; destroy=dm
refresh=c; cancel=c; watch=c; import=c; logs=r; console=r; convert=l; install=l; gen-completion=l
stack=r; stack ls=r; stack output=r; stack history=r; stack graph=r; stack export=r; stack select=l
stack init=l; stack rm=dm; stack import=c; stack rename=c; stack change-secrets-provider=c
stack tag=r; stack tag set=c; stack tag rm=c; stack unselect=l
config=r; config get=r; config set=l; config set-all=l; config rm=l; config rm-all=l
config refresh=l; config cp=l; config env=l
state delete=c; state unprotect=c; state protect=c; state rename=c; state move=c; state edit=c
state upgrade=c; state repair=c
plugin=l; package=l; schema=l; policy ls=r; policy publish=pub; policy enable=c; policy disable=c
policy rm=d; policy new=l; policy validate-config=r; policy group ls=r
org=r; org set-default=l; org get-default=r; org search=r
env ls=r; env get=r; env open=sr; env run=l; env set=c; env rm=d; env init=c; env edit=c
env version history=r; env tag rm=c; env version rollback=c; env version retract=c
deployment run=pub; deployment settings=c; ai=r
`,
  kustomize: `
edit remove=l; edit add=l; edit set=l; edit fix=l
_=r; version=r; build=l; edit=l; create=l; cfg=l; fn=l; localize=l; completion=l; help=r; docs-fn=l
`,
  helm: `
repo remove=l; repo rm=l; plugin uninstall=l; plugin remove=l; plugin rm=l; registry logout=l
_=r; version=r; help=r; env=r; list=r; ls=r; status=r; history=r; hist=r; get=r; show=r; inspect=r
search=r; template=l; lint=l; verify=l; completion=l; create=l; package=l; pull=l; fetch=l
dependency=l; dep=l; dependencies=l; repo=l; repo list=r; repo ls=r; plugin=l; plugin list=r
registry=l; push=pub; install=c; upgrade=c; rollback=c; test=c; uninstall=d; delete=d; del=d; un=d
diff=r; secrets=sr; secrets view=sr; secrets decrypt=sr; secrets encrypt=l; unittest=l; docs=l
s3=c; cm-push=pub; mapkubeapis=c; dashboard=l; schema-gen=l
`,
  // ---- wider net: tools nobody listed ----
  neonctl: `
_=r; me=r; auth=l; projects list=r; projects get=r; projects create=c; projects update=c
projects delete=dm; branches list=r; branches get=r; branches create=c; branches delete=dbd
branches reset=dbd; branches restore=dbd; branches rename=c; branches set-default=c
branches schema-diff=r; branches add-compute=spg; databases list=r; databases create=c
databases delete=dbd; roles list=r; roles create=c; roles delete=d; operations list=r
connection-string=sr; cs=sr; set-context=l; ip-allow=c; orgs list=r; vpc=c; init=l; completion=l
`,
  pscale: `
_=r; auth=l; org=l; org list=r; org show=r; database list=r; database show=r; database create=spg
database delete=dm; database dump=r; database restore-dump=dbc; branch list=r; branch show=r
branch create=c; branch delete=dbd; branch diff=r; branch schema=r; branch promote=c
branch demote=c; branch safe-migrations=c; branch refresh-schema=c; branch switch=l
deploy-request list=r; deploy-request show=r; deploy-request diff=r; deploy-request create=c
deploy-request deploy=pub; deploy-request close=c; deploy-request revert=c; deploy-request apply=pub
password list=r; password create=sr; password delete=d; service-token create=sr
service-token delete=d; backup list=r; backup create=c; backup delete=d; backup restore=c
shell=x; connect=l; signup=l; region list=r; audit-log list=r; api=c; ping=r
`,
  turso: `
_=r; auth=l; auth token=sr; auth api-tokens mint=sr; auth api-tokens revoke=d; auth api-tokens list=r
db list=r; db show=r; db create=c; db destroy=dbd; db shell=x; db inspect=r; db locations=r
db tokens create=sr; db tokens invalidate=d; db replicate=spg; db update=c; db import=c
db export=r; db unarchive=c; db config=c; db wakeup=c
group list=r; group create=c; group destroy=dm; group update=c; group unarchive=c
group tokens create=sr; group tokens invalidate=d; group locations add=spg
group locations remove=d; group transfer=c; org list=r; org switch=l; org destroy=dm
org members rm=d; plan show=r; plan select=sp; plan upgrade=sp; plan overages enable=sp
dev=l; update=l; contact=l; quickstart=r; config=l
`,
  cloudflared: `
_=r; version=r; login=l; update=l; service install=c; service uninstall=c; tunnel list=r
tunnel info=r; tunnel create=c; tunnel run=l; tunnel delete=d; tunnel cleanup=c; tunnel route=c
tunnel token=sr; tunnel login=l; tunnel=l; access=l; tail=r; proxy-dns=l
tail=r; tunnel run=l; access=l
`,
  eb: `
_=r; init=l; list=r; status=r; health=r; events=r; logs=r; printenv=sr; config=c; console=r
open=r; ssh=x; use=l; local=l; platform=r; labs=c; appversion=c; codesource=l
create=spg; deploy=pub; terminate=dm; abort=c; clone=spg; restore=c; scale=c; setenv=c
swap=pub; upgrade=c; tags=c; migrate=c
`,
  amplify: `
plugin remove=l
_=r; version=r; help=r; status=r; configure=l; init=c; pull=l; push=pub; publish=pub; delete=dm
add=l; update=l; remove=l; env list=r; env get=r; env add=c; env checkout=l; env remove=dm
env pull=l; env import=c; env update=c; console=r; mock=l; codegen=l; serve=l; run=l
export=l; diagnose=r; logout=l; override=l; build=l; upgrade=l; uninstall=l; plugin=l
hosting add=l; api gql-compile=l; function build=l; sandbox=pub; sandbox delete=d
sandbox secret set=c; sandbox secret remove=c; sandbox secret get=sr; sandbox secret list=r
pipeline-deploy=pub; generate=l; info=r; notices=r
`,
  copilot: `
app init=c; app ls=r; app show=r; app delete=dm; app upgrade=c; env init=c; env ls=r; env show=r
env deploy=pub; env delete=dm; env package=l; env override=l; svc init=c; svc ls=r; svc show=r
svc status=r; svc logs=r; svc deploy=pub; svc delete=d; svc package=l; svc exec=x; svc pause=c
svc resume=c; svc override=l; job init=c; job ls=r; job deploy=pub; job delete=d; job run=c
job logs=r; job package=l; task run=c; task exec=x; task delete=d; pipeline init=c
pipeline deploy=pub; pipeline delete=d; pipeline ls=r; pipeline show=r; pipeline status=r
secret init=c; storage init=c; deploy=pub; init=c; docs=r; version=r; completion=l; run local=l
`,
  cdktf: `
_=r; version=r; init=l; get=l; synth=l; diff=r; plan=r; list=r; output=r; debug=r; login=l
convert=l; provider=l; completion=l; watch=pub; deploy=pub; apply=pub; destroy=dm; import=c
`,
  helmfile: `
_=r; version=r; list=r; diff=r; template=l; lint=l; build=l; write-values=l; fetch=l; deps=l
repos=l; init=l; cache=l; status=r; show-dag=r; test=c; sync=c; apply=c; charts=c
destroy=dm; delete=dm; unittest=l; print-env=r
`,
  skaffold: `
_=r; version=r; diagnose=r; inspect=r; schema=r; config=l; init=l; fix=l; build=l; render=l
test=l; survey=l; completion=l; options=r; dev=c; run=pub; deploy=pub; apply=c; debug=c
delete=d; verify=c; exec=c; filter=l
`,
  velero: `
_=r; version=r; client=l; completion=l; get=r; describe=r; debug=r; backup get=r; backup describe=r
backup logs=r; backup download=r; backup create=c; backup delete=d; restore get=r
restore describe=r; restore logs=r; restore create=c; restore delete=d; schedule get=r
schedule describe=r; schedule create=c; schedule delete=d; schedule pause=c; schedule unpause=c
backup-location get=r; backup-location create=c; backup-location delete=d; backup-location set=c
snapshot-location get=r; snapshot-location create=c; snapshot-location delete=d
install=c; uninstall=dm; plugin get=r; plugin add=c; plugin remove=c; repo get=r; create=c; delete=d
`,
  istioctl: `
_=r; version=r; analyze=r; proxy-status=r; ps=r; proxy-config=r; pc=r; x precheck=r; x describe=r
experimental precheck=r; experimental describe=r; validate=r; verify-install=r; bug-report=r
dashboard=l; manifest generate=l; manifest diff=r; manifest install=c; manifest translate=l
profile=r; kube-inject=l; completion=l; tag list=r; tag set=c; tag generate=l; tag remove=d
install=c; upgrade=c; uninstall=dm; x uninstall=dm; operator init=c; operator remove=dm
create-remote-secret=sr; remote-clusters=r; waypoint apply=c; waypoint delete=d; waypoint list=r
waypoint status=r; waypoint generate=l; ztunnel-config=r; admin log=c
`,
  kops: `
_=r; version=r; completion=l; get=r; validate=r; export kubeconfig=l; export kubecfg=l; toolbox=l
create=c; create cluster=spg; edit=c; replace=c; update cluster=c; rolling-update cluster=c
upgrade cluster=c; promote=c; delete cluster=dm; delete instancegroup=d; delete ig=d
delete instance=d; delete secret=d; delete sshpublickey=c; delete=d; set=c; unset=c; trust=c
`,
  kubeadm: `
_=r; version=r; completion=l; config=r; config print=r; config images list=r; config images pull=l
config validate=r; config migrate=l; token list=r; token create=sr; token delete=d; token generate=l
init=c; join=c; reset=dm; upgrade plan=r; upgrade diff=r; upgrade apply=c; upgrade node=c
certs check-expiration=r; certs renew=c; certs certificate-key=sr; kubeconfig user=sr
`,
  talosctl: `
config remove=l
_=r; version=r; config=l; completion=l; gen=l; validate=r; get=r; list=r; ls=r; read=r; cat=r
logs=r; dmesg=r; containers=r; services=r; service=c; processes=r; stats=r; memory=r; health=r
dashboard=r; disks=r; mounts=r; time=r; netstat=r; pcap=r; events=r; inspect=r; support=r
kubeconfig=l; images=r; image=c; etcd members=r; etcd status=r; etcd alarm list=r
etcd snapshot=sr; etcd leave=d; etcd remove-member=d; etcd forfeit-leadership=c; etcd defrag=c
apply-config=c; apply=c; patch=c; edit=c; bootstrap=c; upgrade=c; upgrade-k8s=c; reboot=c
shutdown=c; restart=c; rollback=c; reset=dm; wipe=dm; wipe disk=dm; meta delete=c; meta write=c
cluster create=l; cluster destroy=dg; cluster show=r; machineconfig=l; rotate-ca=c; copy=r; cp=r
`,
  azd: `
config reset=l; config unset=l; extension uninstall=l
_=r; version=r; auth=l; auth token=sr0; config=l; init=l; template=r; show=r; monitor=r
env list=r; env get-values=sr; env get-value=sr; env set=l; env new=l; env select=l; env refresh=l
env get-secret=sr; env set-secret=c; up=pub; deploy=pub; provision=c; down=dm; package=l
restore=l; build=l; pipeline config=c; hooks run=l; infra synth=l; infra generate=l; add=l
extension=l; completion=l; compose=l; publish=pub
`,
  s3cmd: `
_=r; ls=r; la=r; du=r; info=r; get=r; put=c0; sync=c; cp=c0; mv=c; mb=c; rb=dm; rm=dg; del=dg
restore=c; modify=c; setacl=c; setpolicy=c; delpolicy=c; setcors=c; delcors=c; setlifecycle=c
dellifecycle=c; expire=c; signurl=r; sign=r; multipart=r; abortmp=c; listmp=r; accesslog=c
fixbucket=c; ws-create=c; ws-delete=c; ws-info=r; payer=c; settagging=c; gettagging=r
deltagging=c; getlifecycle=r; cflist=r; cfinfo=r; cfcreate=c; cfdelete=d; cfmodify=c
cfinvalinfo=r; setversioning=c; setownership=c; setblockpublicaccess=c; setobjectlegalhold=c
setobjectretention=c
`,
  s5cmd: `
_=r; version=r; ls=r; cat=r; du=r; head=r; select=r; cp=c0; mv=c; sync=c; mb=c; rb=dm; rm=dg
run=c; pipe=c0; presign=r; bucket-version=c
`,
  mc: `
alias remove=l; alias rm=l; alias set=l; alias list=r; alias ls=r
_=r; version=r; ls=r; cat=r; head=r; tree=r; find=r; diff=r; du=r; stat=r; ping=r; ready=r
watch=r; od=r; sql=r; alias=l; update=l; cp=c0; put=c0; get=r; pipe=c0; mv=c; mirror=c; mb=c
rb=dm; rm=dg; undo=c; share=sr0; tag=c; anonymous=c; anonymous list=r; anonymous get=r
ilm=c; ilm ls=r; ilm rule ls=r; version=c; version info=r; version enable=c; version suspend=dm; retention=c; legalhold=c; replicate=c
replicate ls=r; encrypt=c; encrypt info=r; event=c; event ls=r; quota=c; quota info=r
support=r; license=r; batch=c; idp=c; admin info=r; admin user list=r; admin user ls=r
admin user add=c; admin user remove=d; admin user rm=d; admin user info=r; admin policy list=r
admin policy remove=d; admin policy rm=d; admin policy create=c; admin policy attach=c
admin policy detach=c; admin service restart=c; admin service stop=dm; admin config get=sr
admin config set=c; admin config reset=c; admin heal=c; admin trace=r; admin logs=r
admin decommission start=dm; admin bucket remote rm=c; admin accesskey rm=d
admin accesskey create=sr; admin accesskey ls=r; admin group remove=d; admin group rm=d
admin kms key create=c; admin rebalance start=c; admin prometheus generate=sr
`,
  azcopy: `
_=r; help=r; env=r; doc=l; login=l; logout=l; completion=l; list=r; ls=r; jobs list=r; jobs show=r
jobs resume=c; jobs clean=l; jobs remove=l; jobs rm=l; bench=c; copy=c0; cp=c0; sync=c
make=c; mk=c; remove=d; rm=d; set-properties=c; login status=r
`,
  rclone: `
config delete=l; config create=l; config update=l; config password=l; config disconnect=l
_=r; version=r; help=r; config=l; config show=sr; config dump=sr; config file=r; config paths=r
listremotes=r; ls=r; lsl=r; lsd=r; lsf=r; lsjson=r; tree=r; cat=r; size=r; about=r; check=r
checksum=r; cryptcheck=r; md5sum=r; sha1sum=r; hashsum=r; ncdu=r; link=sr0; obscure=l
copy=c0; copyto=c0; copyurl=c0; rcat=c0; move=c; moveto=c; sync=d; bisync=d; mkdir=c0
touch=c0; settier=c; backend=c; dedupe=c; mount=l; serve=l; rcd=l; rc=c; selfupdate=l
genautocomplete=l; completion=l; test=l; delete=d; deletefile=dg; purge=dm; rmdir=dg; rmdirs=d
cleanup=d; cryptdecode=r; authorize=l; nfsmount=l; gendocs=l; convmv=c
`,
  openstack: `
_=r; server delete=d; server list=r; server show=r; server rebuild=d; server create=spg
server stop=c; server start=c; server reboot=c; server ssh=x; volume delete=d; image delete=d
network delete=d; router delete=d; project delete=dm; stack delete=dm; container delete=dm
object delete=dg; user delete=d; floating ip delete=d; keypair delete=d; snapshot delete=d
security group delete=d; token issue=sr0; catalog list=r
`,
  'aws-nuke': `_=dm; run=dm; nuke=dm; version=r; resource-types=r; explain-account=r; explain-config=r; completion=l`,
  'cloud-nuke': `_=r; aws=dm; gcp=dm; defaults-aws=dm; inspect-aws=r; inspect-gcp=r; version=r; help=r`,
  flarectl: `_=r; ips=r; user info=r; user billing=r; zone list=r; zone info=r; zone check=r; zone create=c; zone delete=dm; zone purge=c; zone dns=r; zone lockdown=c; zone plan=spg; zone export=r; dns list=r; dns create=c; dns update=c; dns create-or-update=c; dns delete=d; firewall rules list=r; firewall rules create=c; firewall rules delete=c; pagerules list=r; railgun=r; user-agents list=r; origin-ca-root-cert=r`,
  skopeo: `_=r; copy=c0; delete=d; inspect=r; list-tags=r; login=l; logout=l; manifest-digest=r; standalone-sign=l; standalone-verify=r; generate-sigstore-key=l; sync=c0`,
  crane: `_=r; append=c0; auth=l; blob=r; catalog=r; config=r; copy=c0; cp=c0; delete=d; digest=r; export=l; flatten=c0; index=c0; ls=r; manifest=r; mutate=c0; pull=l; push=c0; rebase=c0; registry=l; tag=c0; validate=r; version=r; gc=d`,
  regctl: `_=r; artifact=g; blob delete=d; blob get=r; config=l; digest=r; image=g; image copy=c0; image mod=c0; image export=l; index=c0; manifest delete=d; manifest rm=d; manifest get=r; registry=l; repo ls=r; tag delete=d; tag rm=d; tag ls=r; version=r
tag del=d; tag remove=d
`,
  oras: `_=r; repo tags=r; blob delete=d; blob fetch=r; blob push=c0; manifest delete=d; manifest fetch=r; manifest push=c0; repo=g; attach=c0; backup=l; restore=c0; copy=c0; cp=c0; discover=r; login=l; logout=l; pull=l; push=c0; resolve=r; tag=c0; version=r`,
  vcluster: `_=r; create=c; delete=dm; rm=dm; connect=l; disconnect=l; list=r; describe=r; pause=c; resume=c; sleep=c; wakeup=c; upgrade=l; use=l; login=l; logout=l; platform=g; platform destroy=dm; platform delete=dm; platform reset=c; platform start=c; restore=c; snapshot=c; certs=r; debug=l; telemetry=l; node=g; token=g; info=r; version=r; completion=l`,
  k0sctl: `_=r; init=l; apply=c; kubeconfig=sr; reset=dm; backup=c0; version=r; completion=l`,
  k0s: `_=r; reset=dm; server=l; controller=l; worker=l; status=r; kubeconfig=sr; token=g; config=l; version=r; stop=c; start=c`,
  rke: `_=r; up=c; remove=dm; config=l; etcd=g; cert=c; encrypt=c; version=r`,
  clusterctl: `_=r; init=c; delete=dm; move=c; upgrade=c; generate=l; describe=r; config=r; get=sr; rollout=c; version=r; completion=l; alpha=g`,
  kwokctl: `_=r`,
  ctlptl: `_=r`,
  linkerd: `_=r; install=l; uninstall=l; upgrade=l; prune=l; inject=l; uninject=l; check=r; viz=r; multicluster unlink=l; version=r; completion=l`,
  cilium: `_=r; install=c; uninstall=dm; upgrade=c; status=r; connectivity=c0; hubble=c; clustermesh=c; config=c; config view=r; sysdump=r; version=r; completion=l`,
  argo: `_=r; submit=c; delete=dg; stop=c; terminate=c; retry=c; resubmit=c; suspend=c; resume=c; list=r; get=r; logs=r; watch=r; wait=r; lint=l; cron=g; template=g; archive=g; server=l; auth=l; version=r; completion=l; cp=l; node=c`,
  tkn: `_=r; pipeline=g; task=g; pipelinerun=g; taskrun=g; pipelinerun delete=c; pr delete=c; taskrun delete=c; tr delete=c; bundle=g; hub=g; version=r; completion=l`,
  virtctl: `_=r; ssh=x; scp=c0; console=x; vnc=l; start=c; stop=c; restart=c; pause=c; unpause=c; migrate=c; image-upload=c; port-forward=l; version=r; removevolume=c`,
  kubectx: `_=l`,
  kubens: `_=l`,
  stern: `_=r`,
  k9s: `_=l; version=r; info=r; help=r`,
  'openshift-install': `_=r; version=r; create=spg; destroy=dm; destroy cluster=dm; destroy bootstrap=d; wait-for=r; gather=r; explain=r; analyze=r; coreos=r; completion=l; graph=r`,
  rosa: `_=r; version=r; login=l; logout=l; whoami=r; list=r; describe=r; logs=r; verify=r; init=c; create=c; create cluster=spg; create admin=sr; delete=d; delete cluster=dm; edit=c; upgrade=c; grant=c; revoke=c; hibernate cluster=c; resume cluster=c; download=l; completion=l; token=sr`,
  sst: `_=r; version=r; dev=l; diff=r; build=l; deploy=pub; remove=dm; refresh=c; unlock=c; shell=x; bind=x; types=l; init=l; add=l; install=l; upgrade=l; telemetry=l; console=r; state export=r; state remove=c; state repair=c; secret list=sr; secret set=c; secret remove=c; secret load=c; secrets list=sr; secrets set=c; secrets remove=c; cert=l; tunnel=l`,
  cf: `
_=r; help=r; version=r; login=l; logout=l; api=l; auth=l; target=l; apps=r; app=r; logs=r; env=sr
events=r; orgs=r; spaces=r; services=r; service=r; routes=r; domains=r; buildpacks=r; stacks=r
marketplace=r; curl=c; ssh=x; push=pub; start=c; stop=c; restart=c; restage=c; scale=c
rename=c; set-env=c; unset-env=c; map-route=c; unmap-route=c; bind-service=c; unbind-service=c
create-service=spg; create-app=c; create-org=c; create-space=c; create-route=c
delete=d; delete-service=d; delete-org=dm; delete-space=dm; delete-route=d
delete-orphaned-routes=dm; delete-domain=d; delete-user=d; delete-service-key=d
delete-buildpack=d; delete-private-domain=d; delete-shared-domain=d; delete-quota=d
delete-security-group=d; delete-service-broker=d; purge-service-instance=d
purge-service-offering=dm; service-key=sr; create-service-key=sr; run-task=x; rollback=pub
cancel-deployment=c; continue-deployment=c; oauth-token=sr0; ssh-code=sr0
`,
  dokku: `
_=r; help=r; version=r; apps list=r; apps report=r; apps create=c; apps destroy=dm; apps rename=c
apps clone=c; apps lock=c; apps unlock=c; ps report=r; ps restart=c; ps stop=c; ps start=c
ps scale=c; ps rebuild=pub; ps inspect=r; logs=r; config=sr; config show=sr; config get=sr
config export=sr; config set=c; config unset=c; config clear=c; run=x; enter=x; domains report=r
domains add=c; domains remove=c; domains clear=c; domains set=c; git sync=pub; git from-image=pub
git report=r; postgres destroy=dbd; postgres create=c; postgres list=r; postgres info=sr
postgres connect=x; postgres export=r; postgres import=dbd; postgres link=c; postgres unlink=c
mysql destroy=dbd; redis destroy=dbd; mongo destroy=dbd; mariadb destroy=dbd
storage report=r; storage mount=c; storage unmount=c; cleanup=c; plugin list=r; plugin install=c
plugin uninstall=d; letsencrypt enable=c; ssh-keys list=r; ssh-keys add=c; ssh-keys remove=d
`,
  scw: `config delete=l; config reset=l; config unset=l; config destroy=l; _=r; version=r; init=l; login=l; config=l; autocomplete=l; info=r; help=r`,
  civo: `apikey remove=l; apikey rm=l; apikey delete=l; _=r; version=r; apikey=l; apikey show=sr; region=l; region ls=r; quota=r; size=r; completion=l; update=l; kubernetes config=l`,
  'vultr-cli': `_=r; version=r; account=r; billing=r; regions=r; plans=r; os=r; completion=l`,
  upctl: `_=r; version=r; account show=r; account login=l; completion=l`,
  exo: `config delete=l; _=r; version=r; config=l; status=r; limits=r; zone=r; completion=l`,
  ibmcloud: `plugin uninstall=l; plugin install=l; plugin list=r; _=r; version=r; help=r; login=l; logout=l; target=l; config=l; update=l; plugin=l; regions=r; api=l; iam oauth-tokens=sr0; iam api-key-create=sr; account show=r; cr login=l; ks cluster config=l; billing=r; catalog=r`,
  oci: `_=r; resource-manager job create-destroy-job=dm; setup=l; session=l; os object get=r; os object put=c0; os object delete=dg; os object bulk-delete=dm; os bucket delete=dm; iam region list=r`,
  aliyun: `_=r; configure=l; version=r; help=r; oss ls=r; oss cp=c0; oss rm=dg; oss rb=dm; oss sync=c; oss mb=c; oss cat=r; oss stat=r; oss du=r; oss sign=r`,
  koyeb: `_=r; version=r; login=l; completion=l; whoami=r; deploy=pub; metrics=r`,
};

/** Second names for the same tool. */
export const ALIASES: Record<string, string> = {
  flyctl: 'fly',
  sls: 'serverless',
  neon: 'neonctl',
  linode: 'linode-cli',
  vc: 'vercel',
  ntl: 'netlify',
  mcli: 'mc',
  gcrane: 'crane',
  krane: 'crane',
};

/**
 * Short spellings from the tools' own help, as `<words before it>:<short>=<full>`
 * (`^` = first word). The word before decides: `doctl d` is databases,
 * `doctl compute d` is a droplet and `doctl compute droplet d` deletes one.
 * Only spellings the tables and the verb net would otherwise misread are listed.
 */
export const ALIAS_WORDS: Record<string, string> = {
  doctl: `
^:app=apps ^:a=apps ^:d=databases ^:db=databases ^:dbs=databases ^:database=databases ^:k=kubernetes ^:kube=kubernetes
^:k8s=kubernetes ^:r=registry ^:reg=registry ^:rs=registries ^:regs=registries ^:sls=serverless ^:sbx=serverless
^:sandbox=serverless ^:sp=spaces
apps,certificate,domain,records,droplet,droplet-autoscale,firewall,load-balancer,checkpoint,microvm,reserved-ip,reserved-ipv6,snapshot,ssh-key,volume,vpc-nat-gateway,dedicated-inference,cluster,node-pool,alert,uptime,byoip-prefix,projects,registries,registry,secrets,vpcs,peerings:d=delete
apps,droplet,databases,cluster,deletion:c=create alert:rm=delete firewalls,kubeconfig:rm=remove
compute:d=droplet compute:da=droplet-action compute:lb=load-balancer cdn:fc=flush volume-action:d=detach
databases:u=user databases:fw=firewalls databases:conn=connection databases:rs=resize databases:mw=maintenance-window
databases:main=maintenance-window databases:maintenance=maintenance-window user:rs=reset user:g=get
dedicated-inference:rt=revoke-token knowledge-base:d-ds=delete-datasource knowledge-base:dth=detach
kubernetes:c=cluster kubernetes:clusters=cluster cluster:ds=delete-selective cluster:kubecfg=kubeconfig
cluster:k8scfg=kubeconfig cluster:config=kubeconfig cluster:cfg=kubeconfig kubeconfig:p=show kubeconfig:g=show
cluster:np=node-pool cluster:p=node-pool cluster:pool=node-pool monitoring:a=alert monitoring:alerts=alert
registries,registry:r=repository registries,registry:repo=repository registries,registry:g=garbage-collection
registries,registry:gc=garbage-collection registries,registry:config=docker-config garbage-collection:c=cancel
garbage-collection:s=start repository:dm=delete-manifest repository:dt=delete-tag spaces:k=keys serverless:fn=functions`,
  fly: `^:app=apps ^:ip=ips ^:m=machine ^:machines=machine ^:pg=postgres ^:v=volumes ^:vol=volumes ^:volume=volumes ^:sprite=sprites sprites:s=sessions`,
  pulumi: `^:down=destroy ^:dn=destroy ^:esc=env`,
};
