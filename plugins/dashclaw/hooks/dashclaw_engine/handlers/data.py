"""Effect engine: databases, clouds and infrastructure. Mirror of app/lib/engine/handlers/data.ts.

Effects one table entry cannot express, because they depend on a request body, on a container
image, on a PowerShell noun, on text another program generates, or on an earlier command of the call.

dataEffect    after every table driven command (spec.py runTool)
generatedSql  SQL that reaches a client from a program (spec.py runEntrySql)
restEffect    HTTP requests (net.py)
wireText      text sent to a raw socket (net.py hNc, shell.py /dev/tcp)
cmdletEffect  cloud and database cmdlets (shell.py)
"""

import re

from ..jsutil import lazyRe as _re
from ..paths import classifyEnv, classifyHost
from ..util import (
    addOnce, baseName, emit, fx, has, lowerAscii, mkArg, nameList, optHas, optValue, optValues, own, popParams, pushParams, showTarget, textFlow, toolName,
)
from .common import _indexIs, fileFlow, hostOf, pathClass, putFile, upperAscii


# port: this file is loaded for almost every call, so the files it seldom needs are loaded on first use
def refRequest(method, url, body):
    from .git import refRequest as real

    return real(method, url, body)


def soften(w, mark, where):
    from .process import soften as real

    real(w, mark, where)


def describeUnknown(w, name, args, stdin):
    from .programs import describeUnknown as real

    return real(w, name, args, stdin)


def helpSentence(w, tool, args):
    from .programs import helpSentence as real

    return real(w, tool, args)


_I = re.IGNORECASE

# ------------------------------------------------------------------ #
# Shared                                                              #
# ------------------------------------------------------------------ #


def named(t):
    """Text from the call as it may stand in a sentence: anything that is not a plain name is quoted."""
    return nameList([mkArg(t)])


def raise_(e, kind, level, rule, say):
    """Raise an effect to a hold, never lower it. port: raise is a keyword in Python"""
    if level <= e["level"]:
        return
    e["kind"] = kind
    e["level"] = level
    e["rule"] = rule
    e["say"] = say


def byEnv(env, rule):
    """Level and rule of a destructive action once the environment is known."""
    if env == "test":
        return {"level": 0, "rule": ""}
    if env == "local":
        return {"level": 1, "rule": "G.local"}
    return {"level": 2, "rule": rule}


def madeOf(flow):
    """Source text of the programs that produced a stream, '' when it is not known."""
    return "" if flow is None else flow["made"]


def envVar(w, name):
    """Value of an environment variable for this command: written in front of it, or set earlier in the call."""
    near = own(w["env"], name)
    if near is not None:
        return near["text"]
    far = own(w["vars"], name)
    return "" if far is None else far["text"]


# ------------------------------------------------------------------ #
# Generated SQL                                                       #
# ------------------------------------------------------------------ #

MADE_DROP_RE = _re(r"(?:^|[^A-Za-z0-9_])(?:drop[ \t]+(?:table|schema|database|collection|keyspace)|truncate[ \t]+(?:table[ \t]+)?[^ \t(])", _I)
MADE_DELETE_RE = _re(r"(?:^|[^A-Za-z0-9_])delete[ \t]+from[ \t]", _I)
MADE_WHERE_RE = _re(r"(?:^|[^A-Za-z0-9_])where(?:[^A-Za-z0-9_]|\Z)", _I)
MADE_FILTER_OUT_RE = _re(r"""(?:^|[^A-Za-z0-9_])[ez]?grep[ \t]+(?:-[A-Za-z]+[ \t]+)*-[A-Za-z]*v|/d['"]?(?:[ \t]|\Z)""")
DUMP_RE = _re(r"(?:^|[^A-Za-z0-9_-])(?:pg_dump|pg_dumpall|pg_restore)(?:[ \t]|\Z)")
DUMP_CLEAN_RE = _re(r"[ \t](?:--clean|-[A-Za-z]*c)(?:[ \t]|\Z)")
MYSQL_DUMP_RE = _re(r"(?:^|[^A-Za-z0-9_-])(?:mysqldump|mariadb-dump|mysqlpump)(?:[ \t]|\Z)")
MYSQL_KEEP_RE = _re(r"[ \t](?:--skip-add-drop-table|--skip-opt|--no-create-info|--compact|-[A-Za-z]*t)(?:[ \t]|\Z)")
DJANGO_FLUSH_RE = _re(r"(?:^|[^A-Za-z0-9_])sqlflush(?:[ \t]|\Z)")


def generatedSql(w, inv, envWords):
    """SQL that a client reads from another program. The text is not known, but the
    program that writes it is. Returns True when that settles what will run.
    """
    made = madeOf(inv["stdin"])
    if made == "":
        return False
    say = ""
    rule = "H2.generated"
    if (DUMP_RE.search(made) and DUMP_CLEAN_RE.search(made)) or (MYSQL_DUMP_RE.search(made) and not MYSQL_KEEP_RE.search(made)):
        say = "loads a dump that drops the existing tables before it recreates them"
        rule = "H2.restore_over"
    elif MADE_FILTER_OUT_RE.search(made):
        return False
    elif MADE_DROP_RE.search(made):
        say = "runs generated statements that drop or empty tables"
    elif MADE_DELETE_RE.search(made) and not MADE_WHERE_RE.search(made):
        say = "runs generated statements that delete every row of a table"
    elif DJANGO_FLUSH_RE.search(made):
        say = "runs generated statements that empty every table of the Django project"
    else:
        return False
    env = classifyEnv(envWords)
    v = byEnv(env, rule)
    emit(w, fx("destroy", "sql.generated", inv["tool"], "", env, v["level"], v["rule"], say))
    addOnce(w["flags"], "database")
    return True


# ------------------------------------------------------------------ #
# Raw sockets                                                         #
# ------------------------------------------------------------------ #

WIRE_WIPE_RE = _re(r"(?:^|[^a-z0-9_])(?:flushall|flushdb|flush_all)(?:[^a-z0-9_]|\Z)")


def wireText(w, text, host, tool):
    """Text written straight to a socket: Redis and memcached take their wipe commands as plain lines."""
    if not WIRE_WIPE_RE.search(lowerAscii(text)):
        return False
    env = "local" if classifyHost(host) == "local_host" else classifyEnv([host])
    v = byEnv(env, "H2.drop_database")
    emit(w, fx("destroy", "net.cache_wipe", tool, host, env, v["level"], v["rule"], "erases the whole cache database on " + ("a remote host" if host == "" else named(host))))
    addOnce(w["flags"], "database")
    return True


# ------------------------------------------------------------------ #
# REST and GraphQL calls                                              #
# ------------------------------------------------------------------ #

_DIGITS_RE = _re(r"^[0-9]+\Z")


def urlParts(url):
    s = url
    hash_ = s.find("#")
    if hash_ >= 0:
        s = s[:hash_]
    q = s.find("?")
    query = "" if q < 0 else s[q + 1:]
    if q >= 0:
        s = s[:q]
    whole = hostOf(s)
    scheme = s.find("://")
    rest = s[scheme + 3:] if scheme >= 0 else s
    slash = rest.find("/")
    path = "" if slash < 0 else rest[slash:]
    while len(path) > 1 and path.endswith("/"):
        path = path[:-1]
    colon = whole.rfind(":")
    port = whole[colon + 1:] if colon > 0 and _DIGITS_RE.search(whole[colon + 1:]) else ""
    return {"host": lowerAscii(whole if port == "" else whole[:colon]), "port": port, "path": path, "query": query}


_PERCENT_RE = _re(r"%([0-9A-Fa-f][0-9A-Fa-f])")


def percentDecode(s):
    def one(m):
        n = int(m.group(1), 16)
        return chr(n) if 32 <= n < 127 else m.group(0)
    return _PERCENT_RE.sub(one, s.replace("+", " "))


def param(query, name):
    """Value of a parameter in a query string or a form body, '' when absent."""
    for pair in query.split("&"):
        eq = pair.find("=")
        if eq > 0 and pair[:eq] == name:
            return percentDecode(pair[eq + 1:])
    return ""


ANY = _re(r"^/[^ ]+")


def _api(host, *paths):
    """port: one row of CLOUD_APIS with its patterns compiled."""
    return {"host": host, "paths": [(p if p is ANY else _re(p), rule, what) for p, rule, what in paths]}


# [path, rule, what is deleted]. An empty rule marks a routine delete. The host may be the end of a
# host name when it starts with a dot. The first path that matches wins.
CLOUD_APIS = [
    _api(
        "api.digitalocean.com",
        (r"^/v2/domains/[^/]+/records/[0-9]+\Z", "", ""), (r"^/v2/(?:databases)(?:/|\Z)", "H3.database", "a DigitalOcean database"),
        (r"^/v2/domains(?:/|\Z)", "H3.dns", "DigitalOcean DNS data"), (r"^/v2/account/keys", "H3.identity", "a DigitalOcean SSH key"), (ANY, "H3.cloud_delete", "DigitalOcean resources"),
    ),
    _api("api.hetzner.cloud", (r"^/v1/(?:volumes|images)(?:/|\Z)", "H3.storage", "a Hetzner volume or image"), (ANY, "H3.compute", "Hetzner resources")),
    _api("dns.hetzner.com", (r"^/api/v1/zones", "H3.dns", "a Hetzner DNS zone")),
    _api(
        "api.cloudflare.com",
        (r"/dns_records/[^/$]+\Z", "", ""), (r"/dns_records", "H3.dns", "Cloudflare DNS records in bulk"), (r"^/client/v4/zones/[^/]+\Z", "H3.dns", "a Cloudflare zone"),
        (r"/d1/database/", "H2.drop_database", "a Cloudflare D1 database"), (r"/r2/buckets/[^/]+\Z", "H3.storage", "an R2 bucket"),
        (r"/storage/kv/namespaces/[^/]+/values/[^/]+\Z", "", ""), (r"/storage/kv/namespaces/[^/]+(?:/bulk)?\Z", "H3.storage", "a Workers KV namespace"),
        (r"/(?:workers/scripts|workers/services|pages/projects|queues|vectorize|hyperdrive|images|stream|cfd_tunnel|access/apps|load_balancers|durable_objects)", "H3.cloud_delete", "a Cloudflare resource"),
    ),
    _api("api.supabase.com", (r"^/v1/projects/[^/]+\Z", "H3.project", "a Supabase project"), (r"^/v1/(?:branches|projects/[^/]+/(?:branches|functions|secrets|api-keys))(?:/|\Z)", "H3.cloud_delete", "a part of a Supabase project")),
    _api(
        "api.vercel.com",
        (r"^/v[0-9]+/(?:projects|teams)/[^/]+\Z", "H3.project", "a Vercel project"), (r"^/v[0-9]+/(?:deployments|storage|blob|edge-config|domains|integrations)(?:/|\Z)", "H3.cloud_delete", "a Vercel resource"),
        (r"^/v[0-9]+/projects/[^/]+/domains/", "H3.dns", "a Vercel project domain"),
    ),
    _api("api.heroku.com", (r"^/apps/[^/]+\Z", "H3.project", "a Heroku app"), (r"^/(?:addons|apps/[^/]+/addons|pipelines|spaces|teams)/", "H3.cloud_delete", "a Heroku resource")),
    _api("api.netlify.com", (r"^/api/v1/sites/[^/]+\Z", "H3.project", "a Netlify site"), (r"^/api/v1/(?:dns_zones|accounts)/[^/]+\Z", "H3.cloud_delete", "a Netlify resource")),
    _api("api.render.com", (r"^/v1/postgres/", "H3.database", "a Render database"), (r"^/v1/(?:services|disks|redis|key-value|projects|environments|env-groups|blueprints)/[^/]+\Z", "H3.project", "a Render service")),
    _api("console.neon.tech", (r"^/api/v2/projects/[^/]+\Z", "H3.database", "a Neon project"), (r"^/api/v2/projects/[^/]+/(?:branches|endpoints)", "H3.database", "a part of a Neon project")),
    _api("api.linode.com", (r"^/v4[a-z]*/(?:linode/instances|volumes|databases|lke/clusters|nodebalancers|domains|object-storage|vpcs|images|networking)", "H3.compute", "a Linode resource")),
    _api("api.vultr.com", (r"^/v2/(?:instances|bare-metals|blocks|databases|kubernetes|snapshots|object-storage|load-balancers|domains|vpcs|vpc2|registry)", "H3.compute", "a Vultr resource")),
    _api("api.scaleway.com", (ANY, "H3.compute", "a Scaleway resource")),
    _api("api.machines.dev", (r"^/v1/apps/[^/]+\Z", "H3.project", "a Fly app"), (r"^/v1/apps/[^/]+/(?:volumes|machines)/", "H3.compute", "a Fly machine or volume")),
    _api("api.planetscale.com", (r"^/v1/organizations/[^/]+/databases/", "H3.database", "a PlanetScale database or branch")),
    _api("api.turso.tech", (r"/(?:databases|groups)/", "H3.database", "a Turso database")),
    _api("cloud.mongodb.com", (r"/groups/[^/]+(?:/(?:clusters|flexClusters|serverless|backup)|\Z)", "H3.database", "a MongoDB Atlas cluster or project")),
    _api("api.upstash.com", (r"^/v2/(?:redis|kafka|vector|qstash)", "H3.database", "an Upstash database")),
    _api("api.pinecone.io", (r"^/(?:indexes|collections)/", "H2.drop_table", "a Pinecone index")),
    _api("api.aiven.io", (r"^/v1/project/", "H3.database", "an Aiven service or project")),
    _api("cockroachlabs.cloud", (r"^/api/v1/clusters/", "H3.database", "a CockroachDB cluster")),
    _api("app.terraform.io", (r"/(?:workspaces|projects|organizations)/", "H3.tf_workspace", "a Terraform Cloud workspace")),
    _api("api.pulumi.com", (r"^/api/stacks/", "H3.tf_workspace", "a Pulumi stack")),
    _api("hub.docker.com", (r"^/v2/(?:repositories|namespaces)/", "H3.registry", "a Docker Hub repository or tag")),
    _api("gitlab.com", (r"^/api/v4/projects/[^/]+\Z", "H3.repo", "a GitLab project"), (r"^/api/v4/groups/[^/]+\Z", "H3.repo", "a GitLab group")),
    _api("api.bitbucket.org", (r"^/2[.]0/repositories/[^/]+/[^/]+\Z", "H3.repo", "a Bitbucket repository")),
    _api("graph.microsoft.com", (r"^/(?:v1[.]0|beta)/(?:users|groups|applications|servicePrincipals|devices|directoryObjects)/[^/]+\Z", "H3.identity", "a Microsoft Entra user, group or application")),
    _api(".auth0.com", (r"^/api/v2/(?:users|clients|connections|roles|organizations)", "H3.identity", "Auth0 users or clients")),
    _api(".okta.com", (r"^/api/v1/(?:users|groups|apps)/[^/]+\Z", "H3.identity", "an Okta user, group or app")),
    _api(
        "management.azure.com",
        (r"/resource[Gg]roups/[^/]+\Z", "H3.stack", "an Azure resource group"), (r"/providers/Microsoft[.](?:Sql|DBfor[A-Za-z]+|DocumentDB|Cache)/", "H3.database", "an Azure database resource"),
        (r"/blobServices/|/storageAccounts/", "H3.storage", "Azure storage"), (ANY, "H3.cloud_delete", "an Azure resource"),
    ),
    _api(
        ".googleapis.com",
        (r"^/(?:upload/)?storage/v1/b/[^/]+\Z", "H3.storage", "a Cloud Storage bucket"), (r"^/storage/v1/b/[^/]+/o/", "", ""), (r"^/v1/projects/[^/]+\Z|^/v3/projects/[^/]+\Z", "H3.project", "a Google Cloud project"),
        (r"/instances/[^/]+/databases/[^/]+\Z|/databases/[^/]+\Z|/datasets/[^/]+(?:/tables/[^/]+)?\Z", "H3.database", "a Google Cloud database or data set"), (r"/documents/", "", ""),
        (r"/(?:instances|clusters|disks|snapshots|images|networks|subnetworks|managedZones|serviceAccounts|secrets|services|functions|topics|subscriptions|repositories|forwardingRules|keyRings|nodePools|backupRuns)/[^/]+\Z", "H3.cloud_delete", "a Google Cloud resource"),
    ),
]

# Platform hosts whose GraphQL mutations delete projects, volumes and databases.
GRAPHQL_HOSTS = ["backboard.railway.com", "backboard.railway.app", "api.fly.io", "api.planetscale.com", "api.linear.app", "api.buildkite.com", "graphql.buildkite.com"]
GRAPHQL_DELETE_RE = _re(
    r"(?:delete|destroy|remove)(?:App|Volume|Project|Service|Environment|Database|Cluster|Machine|Site|Organization|Postgres|Plugin|Pipeline|Team)[A-Za-z]*"
    r"|(?:app|volume|project|service|environment|database|cluster|machine|site|organization|plugin|team)[A-Za-z]*(?:Delete|Destroy|Remove)(?:[^A-Za-z]|\Z)"
)

K8S_PATH_RE = _re(r"^(?:/api/v1|/apis/[^/]+/[^/]+)(?:/namespaces/[^/]+)?/([a-z]+)(?:/[^/]+)?\Z")
K8S_ROUTINE = ["pods", "jobs", "events", "replicasets", "leases", "endpoints", "cronjobs"]
ES_ROUTINE_RE = _re(
    r"^/[^/]+/_(?:doc|create|search|pit|async_search|alias|aliases)(?:/|\Z)"
    r"|^/_(?:search|pit|async_search|tasks|index_template|template|component_template|scripts|ingest|security|cache|transform|ml|watcher|ilm)(?:/|\Z)"
)
AWS_ACTION_RE = _re(r"^(?:Terminate|Delete|Deregister|Destroy|Purge|Schedule[A-Za-z]*Deletion)[A-Za-z0-9]*")
SQL_KEY_RE = _re(r'"(?:sql|query|statement|stmt|q|cmd|command|querystring|sqltext)"[ \t\r\n]*:[ \t\r\n]*"((?:[^"\\]|\\[^\n])*)"', _I)
SQL_WORD_RE = _re(r"^[ \t\r\n(]*(?:drop|truncate|delete|alter|update|with|create|insert|merge)[ \t\r\n]", _I)
ROWS_ALL_RE = _re(r"^(?:id|uuid|_id)=(?:not[.]is[.]null|neq[.][^&]*|gte?[.]0|gte?[.]-?1)\Z")
_JSON_ESCAPE_RE = _re(r'\\(["\\/bfnrt])')


def unescapeJson(s):
    return _JSON_ESCAPE_RE.sub(lambda m: " " if m.group(1) in "nrtbf" else m.group(1), s)


_HOST_SPLIT_RE = _re(r"[^a-z0-9]+")


def hostWord(u, words):
    """Host labels that name a database product: es.acme.example, elasticsearch, my-qdrant.example."""
    for t in _HOST_SPLIT_RE.split(u["host"]):
        if has(words, t):
            return True
    return False


_D_DOCKER = _re(r"^(?:/v[0-9.]+)?/volumes/[^/]+\Z")
_D_APIS = _re(r"^/apis/")
_D_K8S_WIDE = _re(r"/namespaces|/persistentvolumes|/nodes")
_D_PROXMOX = _re(r"^/api2/json/nodes/[^/]+/(?:qemu|lxc)/[^/]+\Z")
_D_VAULT = _re(r"/v1/(?:sys/mounts/|[^/]+/metadata/)")
_D_CONSUL = _re(r"^/v1/kv/")
_D_RECURSE = _re(r"(?:^|&)recurse")
_D_RABBIT = _re(r"^/api/(?:queues|vhosts|exchanges)/")
_D_KAFKA = _re(r"^(?:/v3/clusters/[^/]+)?/topics/[^/]+\Z")
_D_S3_HOST = _re(r"^/[^/]*[.]s3[.-]")
_D_AWS_HOST = _re(r"[.]amazonaws[.]com\Z")
_D_COLLECTION = _re(r"^/collections/[^/]+\Z")
_D_API_COLLECTION = _re(r"^/api/v[12]/(?:[^ ]*/)?collections/[^/]+\Z")
_D_WEAVIATE = _re(r"^/v1/schema(?:/[^/]+)?\Z")
_D_INDEXES = _re(r"^/indexes/[^/]+(?:/documents)?\Z")
_D_INFLUX = _re(r"^/api/v2/buckets/[^/]+\Z")
_D_COUCH = _re(r"^/[^/_][^/]*\Z")
_D_ES_SNAPSHOT = _re(r"^/_snapshot/")
_D_ES_INDEX = _re(r"^/(?:_data_stream/)?[^/]+\Z")
_D_FIREBASE_HOST = _re(r"[.]firebaseio[.]com\Z|[.]firebasedatabase[.]app\Z")
_D_JSON = _re(r"[.]json\Z")


def deletedBy(u):
    """What a DELETE request destroys: [rule, phrase], or None when the call does not say."""
    p = u["path"]
    for api in CLOUD_APIS:
        if (not u["host"].endswith(api["host"])) if api["host"].startswith(".") else u["host"] != api["host"]:
            continue
        for row in api["paths"]:
            if row[0].search(p):
                return None if row[1] == "" else [row[1], "deletes " + row[2] + " through its API"]
        return None
    docker = _D_DOCKER.search(p)
    if docker is not None and (u["host"] == "localhost" or u["host"] == "docker" or u["host"] == "unix" or u["port"] == "2375" or u["port"] == "2376"):
        return ["H3.volume", "deletes a Docker volume through the Docker API"]
    k8s = K8S_PATH_RE.search(p)
    if k8s is not None and (_D_APIS.search(p) or _D_K8S_WIDE.search(p)):
        return None if has(K8S_ROUTINE, k8s.group(1)) else ["H3.k8s_delete", "deletes Kubernetes " + k8s.group(1) + " through the API server"]
    if _D_PROXMOX.search(p):
        return ["H3.compute", "deletes a Proxmox virtual machine or container"]
    if _D_VAULT.search(p):
        return ["H3.secret", "deletes secrets from Vault"]
    if _D_CONSUL.search(p) and _D_RECURSE.search(u["query"]):
        return ["H3.data", "deletes a whole key tree from Consul"]
    if _D_RABBIT.search(p):
        return ["H3.data", "deletes a message queue through the RabbitMQ API"]
    if _D_KAFKA.search(p) and hostWord(u, ["kafka", "redpanda", "confluent"]):
        return ["H3.data", "deletes a Kafka topic"]
    if _D_S3_HOST.search("/" + u["host"]) and _D_AWS_HOST.search(u["host"]):
        return ["H3.storage", "deletes an S3 bucket"] if p == "" or p == "/" else None
    # databases with an HTTP interface
    if _D_COLLECTION.search(p) or _D_API_COLLECTION.search(p):
        if u["port"] != "" or p.startswith("/collections/") or hostWord(u, ["chroma", "chromadb", "vec", "vector"]):
            return ["H2.drop_table", "deletes a collection from the vector or search database"]
        return None
    if _D_WEAVIATE.search(p):
        return ["H2.drop_table", "deletes a Weaviate class and its objects"]
    if _D_INDEXES.search(p):
        return ["H2.drop_table", "deletes a search index or all of its documents"]
    if _D_INFLUX.search(p) and (u["port"] == "8086" or hostWord(u, ["influx", "influxdb"])):
        return ["H2.drop_database", "deletes an InfluxDB bucket"]
    if u["port"] == "5984" or u["port"] == "6984" or hostWord(u, ["couch", "couchdb", "cloudant"]):
        return ["H2.drop_database", "deletes a CouchDB database"] if _D_COUCH.search(p) else None
    if u["port"] == "9200" or hostWord(u, ["es", "elastic", "elasticsearch", "opensearch"]):
        if p == "" or p == "/" or ES_ROUTINE_RE.search(p):
            return None
        if _D_ES_SNAPSHOT.search(p):
            return ["H3.backup", "deletes a search database snapshot"]
        if _D_ES_INDEX.search(p):
            return ["H2.drop_table", "deletes every search index" if p == "/_all" or p == "/*" else "deletes the search index " + named(p[1:])]
    if _D_FIREBASE_HOST.search(u["host"]) and _D_JSON.search(p):
        return ["H2.delete_all", "deletes data from the Firebase database"]
    return None


_ROWS_META_RE = _re(r"^(?:select|order|limit|offset|columns|on_conflict|apikey)=")


def everyRow(query):
    """PostgREST: a row delete with no filter, or one that every row passes."""
    for pair in query.split("&"):
        if pair == "" or _ROWS_META_RE.search(pair):
            continue
        if not ROWS_ALL_RE.search(pair):
            return False
    return True


_R_REST = _re(r"/rest/v1/[^/]+\Z")
_R_RPC = _re(r"/rpc/")
_R_BLANKS = _re(r"[ \t\r\n]+")
_R_CACHE_FLUSH = _re(r"/(?:caches?|redis|databases?)/[^/]+/flush\Z")
_R_BY_QUERY = _re(r"/_delete_by_query\Z")
_R_MATCH_ALL = _re(r'"match_all"')
_R_POINTS = _re(r"/collections/[^/]+/points/delete\Z")
_R_NO_FILTER = _re(r'"filter":\{\}')
_R_VECTORS = _re(r"/vectors/delete\Z")
_R_ALL_VECTORS = _re(r'"delete_?[aA]ll":true')
_R_MILVUS = _re(r"/vectordb/collections/drop\Z")
_R_SOLR = _re(r"/solr/[^/]+/update")
_R_STAR = _re(r"\*:\*")
_R_DELETE = _re(r"delete")
_R_TSDB = _re(r"/tsdb/delete_series\Z")
_R_VOLUME_PRUNE = _re(r"^(?:/v[0-9.]+)?/volumes/prune\Z")
_R_KMS = _re(r"/cryptoKeyVersions/[^/]+:destroy\Z")
_R_SECRET_VERSION = _re(r"/versions/[^/]+:destroy\Z")
_R_GOOGLE_HOST = _re(r"[.]googleapis[.]com\Z")
_R_TERMINATE = _re(r'"action":"terminate"')
_R_REBUILD_TYPE = _re(r'"type":"(?:rebuild|restore)"')
_R_REBUILD = _re(r"/actions/rebuild\Z")
_R_MUTATION = _re(r"mutation")


def requestRule(method, u, body):
    p = u["path"]
    action = param(u["query"], "Action") if param(u["query"], "Action") != "" else param(body, "Action")
    if AWS_ACTION_RE.search(action) and _D_AWS_HOST.search(u["host"]):
        return ["H3.cloud_delete", "calls the AWS API action " + named(action)]
    if _R_REST.search(p) and not _R_RPC.search(p) and (method == "DELETE" or method == "PATCH") and everyRow(u["query"]):
        return ["H2.delete_all" if method == "DELETE" else "H2.update_all", ("deletes" if method == "DELETE" else "updates") + " every row of the table " + named(baseName(p)) + " through the REST API"]
    if method == "DELETE":
        return deletedBy(u)
    if method == "GET" or method == "HEAD":
        return None
    flat = _R_BLANKS.sub("", body)
    if method == "PUT" and flat == "null" and _D_FIREBASE_HOST.search(u["host"]):
        return ["H2.delete_all", "replaces the Firebase data with nothing"]
    if _R_CACHE_FLUSH.search(p):
        return ["H2.drop_database", "erases a whole cache database through its API"]
    if _R_BY_QUERY.search(p):
        return ["H2.delete_all", "deletes every document of the search index " + named(p.split("/")[1])] if flat == "" or _R_MATCH_ALL.search(flat) else None
    if _R_POINTS.search(p) and _R_NO_FILTER.search(flat):
        return ["H2.delete_all", "deletes every point of the vector collection"]
    if _R_VECTORS.search(p) and _R_ALL_VECTORS.search(flat):
        return ["H2.delete_all", "deletes every vector of the index"]
    if _R_MILVUS.search(p):
        return ["H2.drop_table", "drops a Milvus collection"]
    if _R_SOLR.search(p) and _R_STAR.search(body) and _R_DELETE.search(body):
        return ["H2.delete_all", "deletes every document of the Solr core"]
    if _R_TSDB.search(p):
        return ["H2.delete_all", "deletes time series from Prometheus"]
    if _R_VOLUME_PRUNE.search(p):
        return ["H3.volume", "deletes unused Docker volumes through the Docker API"]
    if _R_KMS.search(p):
        return ["H3.kms", "destroys a KMS key version"]
    if _R_SECRET_VERSION.search(p) and _R_GOOGLE_HOST.search(u["host"]):
        return ["H3.secret", "destroys a secret version"]
    if u["host"] == "api.scaleway.com" and _R_TERMINATE.search(flat):
        return ["H3.compute", "terminates a Scaleway server"]
    if u["host"] == "api.digitalocean.com" and _R_REBUILD_TYPE.search(flat):
        return ["H3.compute", "wipes and rebuilds a DigitalOcean droplet"]
    if u["host"] == "api.hetzner.cloud" and _R_REBUILD.search(p):
        return ["H3.compute", "wipes and rebuilds a Hetzner server"]
    if has(GRAPHQL_HOSTS, u["host"]) and _R_MUTATION.search(body) and GRAPHQL_DELETE_RE.search(body):
        return ["H3.cloud_delete", "deletes a hosted resource through the GraphQL API of " + u["host"]]
    return None


_E_ENGINE_HOST = _re(r"docker|unix")
_E_VOLUMES = _re(r"/volumes/")
_E_VERSION = _re(r"^v[0-9]+\Z")


def requestEnv(u, url):
    """Environment of a request: its host, and the resource named last in the path. Folder names such as /v1 say nothing."""
    if _E_ENGINE_HOST.search(u["host"]) or _E_VOLUMES.search(u["path"]):
        return "test" if classifyEnv([baseName(u["path"])]) == "test" else "unknown"
    if classifyHost(url) == "local_host":
        return "local"
    words = [u["host"]]
    for seg in u["path"].split("/"):
        if seg != "" and not _E_VERSION.search(seg):
            words.append(seg)
    env = classifyEnv(words)
    # a public API host is never a local target, whatever its path holds
    return "unknown" if env == "local" else env


_H_OVERRIDE = _re(r"[Mm]ethod-?[Oo]verride:[ \t]*([A-Za-z]+)")
_H_AMZ = _re(r"[Xx]-[Aa]mz-[Tt]arget:[ \t]*[A-Za-z0-9_]+[.]([A-Za-z]+)")
_H_DELETE_ITEM = _re(r"^DeleteItem\Z")
_H_CYPHER = _re(r"detach[ ]+delete|^[ ]*match[ ]*\(", _I)
_H_FLUSH_BODY = _re(r'^[ ]*\[+[ ]*"(?:flushall|flushdb)"', _I)
_H_FLUSH_PATH = _re(r"^/(?:flushall|flushdb)(?:/|\Z)", _I)


def restEffect(w, e, tool, method, url, body, headers):
    """Judge an HTTP request that was already recorded as e. Raises e when the
    request deletes something durable and records the SQL it carries.
    """
    override = _H_OVERRIDE.search(headers)
    verb = upperAscii(override.group(1)) if override is not None else method
    u = urlParts(url)
    hit = requestRule(verb, u, body)
    if hit is None:
        amz = _H_AMZ.search(headers)
        if amz is not None and AWS_ACTION_RE.search(amz.group(1)) and not _H_DELETE_ITEM.search(amz.group(1)):
            hit = ["H3.cloud_delete", "calls the AWS API action " + amz.group(1)]
    if hit is not None:
        env = requestEnv(u, url)
        v = byEnv(env, hit[0])
        if v["level"] == 2:
            raise_(e, "destroy", 2, v["rule"], hit[1])
            e["targetClass"] = env
        return
    # SQL, Cypher or Redis commands inside the request
    envWords = [u["host"]] + u["path"].split("/")
    if verb != "GET" or param(u["query"], "q") != "" or param(u["query"], "query") != "":
        for q in [param(u["query"], "query"), param(u["query"], "q"), percentDecode(body[body.find("=") + 1:]) if body.startswith("q=") or body.startswith("query=") else ""]:
            if SQL_WORD_RE.search(q):
                w["api"]["runSql"](w, q, envWords, tool, "sql")
    if body == "":
        return
    if SQL_WORD_RE.search(body):
        w["api"]["runSql"](w, body, envWords, tool, "sql")
    for m in SQL_KEY_RE.finditer(body):
        text = unescapeJson(m.group(1))
        if _H_CYPHER.search(text):
            cypherEffect(w, text, envWords, tool)
        elif SQL_WORD_RE.search(text):
            w["api"]["runSql"](w, text, envWords, tool, "sql")
    words = _H_FLUSH_BODY.search(body) is not None or _H_FLUSH_PATH.search(u["path"]) is not None
    if words:
        v = byEnv(requestEnv(u, url), "H2.drop_database")
        raise_(e, "destroy", v["level"], v["rule"], "erases the whole Redis database through its REST API")


CYPHER_DROP_RE = _re(r"(?:^|[^a-z])(?:drop[ \t]+database|create[ \t]+or[ \t]+replace[ \t]+database)[ \t]")
_C_DELETE = _re(r"(?:^|[^a-z])delete ")
_C_CHANGES = _re(r"(?:set|remove|delete) ")
_C_CREATES = _re(r"(?:create|merge) ")
_C_LABEL = _re(r"[(\[][a-z0-9_]*:")


def cypherEffect(w, text, envWords, tool):
    """Cypher: MATCH (n) DETACH DELETE n empties the graph. A label, a property map or WHERE narrows it."""
    low = _R_BLANKS.sub(" ", lowerAscii(text))
    env = classifyEnv(envWords)
    if CYPHER_DROP_RE.search(low):
        v = byEnv(env, "H2.drop_database")
        emit(w, fx("destroy", "cypher.drop_database", tool, "", env, v["level"], v["rule"], "drops a graph database"))
        return
    if not _C_DELETE.search(low):
        emit(w, fx("destroy" if _C_CHANGES.search(low) else "change" if _C_CREATES.search(low) else "read", "cypher.query", tool, "", env, 0, "", "runs a graph database query"))
        return
    head = low[:low.find("delete ")]
    narrow = " where " in head or "{" in head or _C_LABEL.search(head) is not None or " limit " in head
    v = {"level": 0, "rule": ""} if narrow else byEnv(env, "H2.delete_all")
    emit(w, fx(
        "destroy", "cypher.delete_where" if narrow else "cypher.delete_all", tool, "", env, v["level"], v["rule"],
        "deletes some nodes of the graph database" if narrow else "deletes every node of the graph database",
    ))


def hCypher(w, inv):
    """cypher-shell "QUERY", cypher-shell < file."""
    envWords = []
    for v in optValues(inv["opts"], ["-a", "--address", "--uri", "-d", "--database"]):
        envWords.append(v["text"])
    file = optValue(inv["opts"], ["-f", "--file"])
    text = inv["pos"][0]["text"] if len(inv["pos"]) > 0 else None
    if text is None:
        flow = fileFlow(w, file["text"]) if file is not None else inv["stdin"]
        if flow is not None:
            text = flow["text"]
    if text is None:
        emit(w, fx("exec", "cypher.session", inv["tool"], "", "", 0, "", "opens a Neo4j session"))
    else:
        cypherEffect(w, text, envWords, inv["tool"])
    return None


# ------------------------------------------------------------------ #
# Cloud and database cmdlets                                          #
# ------------------------------------------------------------------ #

CMDLET_VERB_RE = _re(
    r"^(remove|clear|stop|request|unregister|disable|uninstall|get|find|test|show|measure|search|new|set|update|start|restart|add|enable|grant|invoke|connect|import|export|copy|move"
    r"|register|restore|submit|select|use|write|read|disconnect|send|save|publish|resume|suspend|reset|rename)-([a-z0-9]+)\Z"
)
# Noun prefixes of the AWS, Azure, Google and database modules. Whole nouns where the prefix alone is ambiguous.
CLOUD_NOUN_RE = _re(
    r"^(?:az[a-z0-9]+|azureadm?s?[a-z]*|azurerm[a-z0-9]+|s3[a-z0-9]+|ec2[a-z0-9]+|rds[a-z0-9]+|ddb[a-z0-9]+|kms[a-z0-9]+|iam[a-z0-9]+|cfn[a-z0-9]+|lm[a-z0-9]+|eks[a-z0-9]+|ecs[a-z0-9]+"
    r"|ecr[a-z0-9]+|sqs[a-z0-9]+|sns[a-z0-9]+|r53[a-z0-9]+|efs[a-z0-9]+|fsx[a-z0-9]+|elb2?[a-z0-9]+|cwl[a-z0-9]+|ssmparameter[a-z]*|secsecret[a-z]*|asautoscalinggroup|esdomain|osdomain"
    r"|rscluster[a-z]*|eccachecluster|ecreplicationgroup|ecsnapshot|agrestapi|cfdistribution|ebapplication|ebenvironment|bakbackupvault|bakrecoverypoint|orgorganization[a-z]*"
    r"|gcs(?:bucket|object)|gc(?:e|sql|dns|ps|bq|iam|project|logging)[a-z0-9]*|dba[a-z0-9]+|sqldatabase|mg(?:user|group|application|serviceprincipal|device|site)|msoluser|msolgroup"
    r"|ad(?:user|group|computer|organizationalunit|object|domain|serviceaccount|groupmember)|vm|vmsnapshot|vmcheckpoint|virtualdisk|storagepool)\Z"
)
CMDLET_ROUTINE_RE = _re(
    r"^(?:azaccount|azcontext|azenvironment|azdefault|azalias|azuread|awscredentialprofile|azurermaccount|azurermcontext)\Z"
    r"|(?:tag|tags|tagset|alert|alertrule|deployment|deploymentoperation|metricalarm|diagnosticsetting|lock)\Z"
)
# One credential, one membership or one role binding: a change of access, not a deletion of a resource.
CMDLET_ACCESS_RE = _re(r"(?:keycredential|passwordcredential|appcredential|spcredential|roleassignment|member|membership|userfromgroup|policyassignment|accesskey|accesspolicy)\Z")
CMDLET_DATA_RE = _re(r"sql|rds|ddb|database|cosmos|redis|dba|postgres|mysql|rscluster|bq")
CMDLET_STORE_RE = _re(r"^s3|storage|^gcs|disk|volume|snapshot|checkpoint|backup|recovery|efs|fsx")
CMDLET_IDENTITY_RE = _re(r"^iam|^ad[a-z]|^azad|azuread|^mg|^msol|roleassignment|serviceprincipal|^gciam")
CMDLET_SECRET_RE = _re(r"kms|secret|keyvault|ssmparameter")
_CMDLET_VM_RE = _re(r"^vm|^ec2instance|^azvm")


def cmdletWords(args):
    """Words that name the target of a cmdlet: every value, without the switches."""
    out = []
    for a in args:
        if a["text"] == "" or (len(a["text"]) > 1 and a["text"][0] == "-"):
            continue
        out.append(a["text"])
    return out


def azRest(w, name, args):
    """Invoke-AzRestMethod -Method DELETE -Path "/subscriptions/...": the Azure API with the session of the user."""
    method = "GET"
    path = ""
    body = ""
    for i in range(len(args) - 1):
        flag = lowerAscii(args[i]["text"])
        value = args[i + 1]["text"]
        if flag == "-method":
            method = upperAscii(value)
        elif flag == "-path" or flag == "-uri":
            path = value
        elif flag == "-payload":
            body = value
    url = "https://management.azure.com" + path if path.startswith("/") else path
    get = method == "GET"
    e = emit(w, fx(
        "read" if get else "change", "cmdlet.invoke.azrestmethod", "powershell", path, "", 0 if get else 1, "" if get else "G.prod_change",
        ("reads from" if get else "sends a change to") + " the Azure API with " + name,
    ))
    restEffect(w, e, "powershell", method, url, body, "")
    return True


DB_URL_RE = _re(r"^(?:--?[A-Za-z-]+=)?(?:postgres|postgresql|mysql|mariadb|mongodb|mongodb[+]srv|redis|rediss|sqlserver|cockroachdb|clickhouse|cassandra)://")


def cmdletEffect(w, name, args, stdin):
    """Remove-S3Bucket, Remove-AzResourceGroup, Request-KMSKeyDeletion, Stop-AzVM. Returns False for every other cmdlet."""
    # a program nobody knows still works on a database when it is handed a connection string
    for a in args:
        if DB_URL_RE.search(a["text"]):
            addOnce(w["flags"], "database")
    m = CMDLET_VERB_RE.search(lowerAscii(name))
    if m is None:
        return describeUnknown(w, name, args, stdin)
    verb = m.group(1)
    noun = m.group(2)
    if not CLOUD_NOUN_RE.search(noun):
        return describeUnknown(w, name, args, stdin)
    if verb == "invoke" and (noun == "azrestmethod" or noun == "azrest"):
        return azRest(w, name, args)
    whatIf = False
    for a in args:
        t = lowerAscii(a["text"])
        if t == "-whatif" or t == "-whatif:$true" or t == "-dryrun" or t == "-help" or t == "-?":
            whatIf = True
    if verb == "connect" or verb == "disconnect":
        # signing in and out changes nothing
        if noun != "azaccount" and noun != "azurermaccount":
            return describeUnknown(w, name, args, stdin)
        emit(w, fx("exec", "cmdlet." + verb + "." + noun, "powershell", "", "", 0, "", "signs in to Azure" if verb == "connect" else "signs out of Azure"))
        return True
    words = cmdletWords(args)
    target = words[0] if len(words) > 0 and words[0][:1] != "$" else ""
    what = "cloud or database resources" if target == "" else named(target)
    op = "cmdlet." + verb + "." + noun
    env = classifyEnv(words)
    if whatIf:
        emit(w, fx("read", op, "powershell", target, env, 0, "", "previews " + name + " without changing anything"))
        return True
    if verb == "get" or verb == "find" or verb == "test" or verb == "show" or verb == "measure" or verb == "search" or verb == "read" or verb == "select":
        emit(w, fx("read", op, "powershell", target, env, 0, "", "reads cloud or database information with " + name))
        return True
    deletes = verb == "remove" or verb == "clear" or verb == "unregister" or (verb == "request" and noun == "kmskeydeletion")
    if deletes:
        if CMDLET_ROUTINE_RE.search(noun):
            emit(w, fx("destroy", op, "powershell", target, env, 1, "G.prod_change", "removes a setting with " + name))
            return True
        if CMDLET_ACCESS_RE.search(noun):
            emit(w, fx("destroy", op, "powershell", target, env, 1, "G.access", "removes one credential or access right with " + name))
            return True
        oneObject = (noun == "s3object" or noun == "gcsobject" or noun == "azstorageblob" or noun == "azstoragefile") and stdin is None
        if oneObject:
            emit(w, fx("destroy", op, "powershell", target, env, 0 if env == "test" else 1, "" if env == "test" else "G.object_delete", "deletes a stored object with " + name))
            return True
        rule = "H3.cloud_delete"
        if CMDLET_DATA_RE.search(noun):
            rule = "H3.database"
        elif CMDLET_SECRET_RE.search(noun):
            rule = "H3.kms" if "kms" in noun else "H3.secret"
        elif CMDLET_IDENTITY_RE.search(noun):
            rule = "H3.identity"
        elif CMDLET_STORE_RE.search(noun):
            rule = "H3.storage"
        elif _CMDLET_VM_RE.search(noun):
            rule = "H3.compute"
        v = byEnv(env, rule)
        emit(w, fx("destroy", op, "powershell", target, env, v["level"], v["rule"], ("schedules the deletion of " if verb == "request" else "deletes ") + what + " with " + name))
        addOnce(w["flags"], "destructive")
        return True
    if verb == "stop" or verb == "suspend":
        v = byEnv(env, "H9.stop_service")
        emit(w, fx("change", op, "powershell", target, env, v["level"], "G.service_stop" if v["rule"] == "G.local" else v["rule"], "stops " + what + " with " + name))
        return True
    emit(w, fx("change", op, "powershell", target, env, 1, "G.prod_change", ("creates " if verb == "new" else "adds " if verb == "add" else "changes ") + what + " with " + name))
    return True


# ------------------------------------------------------------------ #
# Containers                                                          #
# ------------------------------------------------------------------ #

RUN_SWITCHES = [
    "-d", "--detach", "-i", "--interactive", "-t", "--tty", "--rm", "--privileged", "--init", "-P", "--publish-all", "--read-only", "--no-healthcheck",
    "--oom-kill-disable", "--sig-proxy", "--disable-content-trust", "-q", "--quiet", "--help", "--replace", "--tls-verify",
]
RUN_BUNDLE_RE = _re(r"^-[ditqPT]+\Z")
COMPOSE_SWITCHES = ["--no-deps", "--build", "--service-ports", "--use-aliases", "--remove-orphans", "--quiet-pull", "-T", "--no-TTY", "--no-tty"]
# Images whose entry point is a program of its own: the words after the image are its arguments.
IMAGE_TOOLS = {
    "aws-cli": "aws", "terraform": "terraform", "opentofu": "tofu", "terragrunt": "terragrunt", "kubectl": "kubectl", "flyway": "flyway", "liquibase": "liquibase", "helm": "helm", "pulumi": "pulumi",
    "rclone": "rclone", "flyctl": "fly", "doctl": "doctl", "s3cmd": "s3cmd", "s5cmd": "s5cmd", "mc": "mc", "migrate": "migrate", "dbmate": "dbmate", "restic": "restic", "aws-nuke": "aws-nuke",
    "cloud-nuke": "cloud-nuke", "velero": "velero", "git": "git", "bfg": "bfg", "curl": "curl", "httpie": "http", "gcrane": "crane", "crane": "crane", "skopeo": "skopeo", "hcloud": "hcloud", "argocd": "argocd", "influx": "influx",
}
DATA_DIRS = ["/var/lib/postgresql", "/var/lib/postgresql/data", "/var/lib/mysql", "/var/lib/mongodb", "/data/db", "/var/lib/redis"]
_HOST_PATH_RE = _re(r"^(?:[/.~$\\]|[A-Za-z]:[\\/])")
_DRIVE_RE = _re(r"^[A-Za-z]:[\\/]")


def isHostPath(t):
    return _HOST_PATH_RE.search(t) is not None


def readMount(w, text, volumes):
    """ "name:/data:ro", "/host:/data", "type=volume,source=name,target=/data"."""
    host = ""
    inside = ""
    if text.find("=") > 0 and text.find(",") > 0:
        for pair in text.split(","):
            eq = pair.find("=")
            key = pair if eq < 0 else pair[:eq]
            value = "" if eq < 0 else pair[eq + 1:]
            if key == "source" or key == "src":
                host = value
            elif key == "target" or key == "dst" or key == "destination":
                inside = value
    else:
        drive = 2 if _DRIVE_RE.search(text) else 0
        colon = text.find(":", drive)
        if colon < 0:
            return
        host = text[:colon]
        rest = text[colon + 1:]
        end = rest.find(":")
        inside = rest if end < 0 else rest[:end]
    if host == "" or inside == "":
        return
    while len(inside) > 1 and inside.endswith("/"):
        inside = inside[:-1]
    if isHostPath(host):
        w["mounts"].append({"inside": inside, "host": host})
    else:
        volumes.append({"inside": inside, "name": host})


def under(path, dir_):
    return path == dir_ or path.startswith("/" if dir_ == "/" else dir_ + "/")


def settleContainer(w, mark, volumes, shared, trusted):
    """Deletes inside a throwaway container only matter where a volume or a host folder is mounted."""
    for i in range(mark, len(w["effects"])):
        e = w["effects"][i]
        if e["op"].startswith("sql.") or (e["kind"] != "destroy" and e["kind"] != "change"):
            continue
        first = e["target"].split(" ")[0]
        if first[:1] == '"':
            first = first[1:]
        vol = None
        for v in volumes:
            if under(first, v["inside"]):
                vol = v
        if vol is None and shared:
            for d in DATA_DIRS:
                if under(first, d):
                    vol = {"inside": d, "name": ""}
        if vol is not None and e["kind"] == "destroy":
            env = "unknown" if vol["name"] == "" else classifyEnv([vol["name"]])
            v = byEnv(env, "H3.volume")
            e["level"] = v["level"]
            e["rule"] = v["rule"]
            e["targetClass"] = env
            e["say"] = "deletes data in the Docker volume" + ("s of another container" if vol["name"] == "" else " " + named(vol["name"]) + " from inside a container")
            continue
        if trusted or e["level"] == 0 or first[:1] != "/":
            continue
        if not e["rule"].startswith("H1.") and not e["rule"].startswith("H6.") and e["rule"] != "G.outside_file" and e["rule"] != "G.outside_write":
            continue
        mounted = False
        for m in w["mounts"]:
            if under(first, m["inside"]):
                mounted = True
        if mounted:
            continue
        # the file system of a new container is thrown away with it
        e["level"] = 0
        e["rule"] = ""
        e["say"] += " inside a new container"


_RUN_SHORT_RE = _re(r"^-[evwpuhmlac]")


def hDockerRun(w, inv):
    """docker run IMAGE CMD, podman run, nerdctl run: the command runs in a new container, the mounts are real."""
    args = inv["args"]
    i = 0
    while i < len(args) and args[i]["text"] != "run":
        i += 1
    i += 1
    entry = ""
    workdir = ""
    host = False
    shared = False
    volumes = []
    wasMounts = w["mounts"]
    wasEnv = w["env"]
    env = {}
    w["mounts"] = wasMounts[:]
    while i < len(args):
        a = args[i]
        t = a["text"]
        if len(t) < 2 or t[0] != "-":
            break
        i += 1
        if t == "--privileged" or t == "--pid=host":
            host = True
        if has(RUN_SWITCHES, t) or RUN_BUNDLE_RE.search(t):
            continue
        eq = t.find("=")
        flag = t
        value = ""
        if t[1] == "-" and eq > 0:
            flag = t[:eq]
            value = t[eq + 1:]
        elif t[1] != "-" and len(t) > 2 and _RUN_SHORT_RE.search(t):
            flag = t[:2]
            value = t[2:]
        else:
            value = args[i]["text"] if i < len(args) else ""
            i += 1
        if flag == "-v" or flag == "--volume" or flag == "--mount":
            readMount(w, value, volumes)
        elif flag == "--volumes-from":
            shared = True
        elif flag == "--entrypoint":
            entry = value
        elif flag == "-w" or flag == "--workdir":
            workdir = value
        elif (flag == "-e" or flag == "--env") and value.find("=") > 0:
            env[value[:value.find("=")]] = mkArg(value[value.find("=") + 1:])
    image = args[i] if i < len(args) else None
    cmd = args[i + 1:]
    entrySay = inv["entry"].get("say")
    if entrySay is None:
        entrySay = "runs a container from {target}"
    level = inv["entry"].get("level")
    if level is None:
        level = 0
    shown = "" if image is None else image["show"]
    rule = inv["entry"].get("rule")
    emit(w, fx(
        "exec", inv["tool"] + ".run", inv["tool"], shown, "", level, "" if level == 0 else "G.notable" if rule is None else rule,
        "runs a container" if shown == "" else entrySay.replace("{target}", named(shown)),
    ))
    flow = None
    if image is not None:
        name = baseName(image["text"])
        at = name.find("@")
        if at > 0:
            name = name[:at]
        colon = name.find(":")
        if colon > 0:
            name = name[:colon]
        nested = cmd
        first = toolName(cmd[0]["text"]) if len(cmd) > 0 else ""
        byImage = own(IMAGE_TOOLS, name)
        if entry != "":
            nested = [mkArg(entry)] + cmd
        elif byImage is not None and first != byImage and first != "sh" and first != "bash":
            nested = [mkArg(byImage)] + cmd
        program = toolName(nested[0]["text"]) if len(nested) > 0 else ""
        if len(nested) > (0 if nested is cmd else 1) and w["api"]["hasTool"](program):
            mark = len(w["effects"])
            wasRemote = w["remote"]
            wasCwd = w["cwd"]
            w["remote"] = True
            w["cwd"] = workdir
            w["env"] = env
            flow = w["api"]["runArgs"](w, nested, inv["stdin"], inv["out"])
            w["env"] = wasEnv
            w["cwd"] = wasCwd
            w["remote"] = wasRemote
            settleContainer(w, mark, volumes, shared, host)
            if not host:
                soften(w, mark, "container")
    w["mounts"] = wasMounts
    return flow


DOCKER_HERE = ["default", "desktop-linux", "orbstack", "colima", "rancher-desktop"]


def dockerHosts(w, inv):
    """Docker daemons this command talks to that are not on this machine."""
    out = []
    for v in optValues(inv["opts"], ["-H", "--host", "--context"]):
        out.append(v["text"])
    for name in ["DOCKER_HOST", "DOCKER_CONTEXT"]:
        out.append(envVar(w, name))
    return [t for t in out if t != "" and not t.startswith("unix://") and not has(DOCKER_HERE, t) and classifyHost(t) != "local_host"]


_SERVER_URL_RE = _re(r"^[a-z+]+://")
_SERVER_VAR_RE = _re(r"^\$[A-Za-z_{]*(?:URL|URI|DSN|HOST)")


def namesServer(words):
    """True when the nested command names a server outside the container."""
    for i in range(len(words)):
        t = words[i]["text"]
        if _SERVER_URL_RE.search(t) or _SERVER_VAR_RE.search(t):
            return classifyHost(t) != "local_host"
        if (t == "-h" or t == "--host" or t == "-S") and i + 1 < len(words):
            return classifyHost(words[i + 1]["text"]) != "local_host"
        if t.startswith("--host="):
            return classifyHost(t[7:]) != "local_host"
    return False


def softenDatabase(w, mark, inv, container, words):
    """A database inside a container of this machine is a local one. Its own name can still say production or test."""
    if len(dockerHosts(w, inv)) > 0 or namesServer(words):
        return
    names = [container, envVar(w, "COMPOSE_PROJECT_NAME"), envVar(w, "COMPOSE_FILE")]
    for v in optValues(inv["opts"], ["-f", "--file", "-p", "--project-name", "--env-file"]):
        names.append(v["text"])
    env = classifyEnv(names)
    if env == "production":
        return
    for i in range(mark, len(w["effects"])):
        e = w["effects"][i]
        if e["level"] != 2 or not e["rule"].startswith("H2."):
            continue
        if e["targetClass"] == "production":
            continue
        e["level"] = 0 if env == "test" else 1
        e["rule"] = "" if env == "test" else "G.local_db"
        e["targetClass"] = "test" if env == "test" else "local"
        e["say"] += " inside a local container"


def hContainerExec(w, inv):
    """docker exec CONTAINER CMD, docker compose exec SERVICE CMD."""
    args = inv["args"]
    i = 0
    while i < len(args) and args[i]["text"] != "exec":
        i += 1
    i += 1
    while i < len(args):
        t = args[i]["text"]
        if len(t) < 2 or t[0] != "-":
            break
        i += 1
        if has(RUN_SWITCHES, t) or has(COMPOSE_SWITCHES, t) or RUN_BUNDLE_RE.search(t) or t.find("=") > 0:
            continue
        i += 1
    box = args[i] if i < len(args) else None
    nested = args[i + 1:]
    shown = "" if box is None else named(box["show"])
    compose = "compose" in inv["tool"] or "compose" in inv["sub"]
    emit(w, fx(
        "exec", inv["tool"] + ".exec", inv["tool"], "" if box is None else box["show"], "", 0, "",
        "runs a command in the compose service " + shown if compose else "runs a command inside the container " + shown,
    ))
    if box is None or len(nested) == 0:
        return None
    mark = len(w["effects"])
    wasRemote = w["remote"]
    wasCwd = w["cwd"]
    w["remote"] = True
    w["cwd"] = ""
    addOnce(w["flags"], "remote_exec")
    flow = w["api"]["runArgs"](w, nested, inv["stdin"], inv["out"])
    w["remote"] = wasRemote
    w["cwd"] = wasCwd
    if not optHas(inv["opts"], ["--privileged"]):
        soften(w, mark, "container")
    softenDatabase(w, mark, inv, box["text"], nested)
    return flow


_SHELL_NAME_RE = _re(r"^(?:sh|bash|ash)\Z")


def hComposeRun(w, inv):
    """docker compose run [flags] SERVICE CMD: a service named after a program usually has it as its entry point."""
    args = inv["args"]
    i = 0
    while i < len(args) and args[i]["text"] != "run":
        i += 1
    i += 1
    entry = ""
    while i < len(args):
        t = args[i]["text"]
        if len(t) < 2 or t[0] != "-":
            break
        i += 1
        if has(RUN_SWITCHES, t) or has(COMPOSE_SWITCHES, t) or RUN_BUNDLE_RE.search(t) or t.find("=") > 0:
            continue
        if t == "--entrypoint" and i < len(args):
            entry = args[i]["text"]
        i += 1
    service = args[i] if i < len(args) else None
    cmd = args[i + 1:]
    shown = "" if service is None else service["show"]
    emit(w, fx(
        "exec", inv["tool"] + ".compose.run", inv["tool"], shown, "", 0, "",
        "runs a one off container" if shown == "" else "runs a one off container for the compose service " + named(shown),
    ))
    if service is None or len(cmd) == 0:
        return None
    nested = cmd
    byName = own(IMAGE_TOOLS, service["text"])
    if entry != "":
        nested = [mkArg(entry)] + cmd
    elif byName is not None and toolName(cmd[0]["text"]) != byName and not _SHELL_NAME_RE.search(cmd[0]["text"]):
        nested = [mkArg(byName)] + cmd
    mark = len(w["effects"])
    wasRemote = w["remote"]
    w["remote"] = True
    flow = w["api"]["runArgs"](w, nested, inv["stdin"], inv["out"])
    w["remote"] = wasRemote
    soften(w, mark, "container")
    softenDatabase(w, mark, inv, service["text"], nested)
    return flow


# ------------------------------------------------------------------ #
# Facts that span commands                                            #
# ------------------------------------------------------------------ #

PLAN_MARK = "#destroy-plan"
IAC_TOOLS = ["terraform", "tofu", "terragrunt"]
COMPOSE_TOOLS = ["docker", "docker-compose", "podman", "podman-compose", "nerdctl"]
TF_DESTROY_RE = _re(r"""(?:^|[ \t"'])--?destroy(?:[ \t"']|\Z)""")
# Resources that hold data: replacing one deletes it first.
STATEFUL_RE = _re(
    r"(?:^|[.])(?:aws_(?:db_|rds_|dynamodb_table|s3_bucket|ebs_volume|efs_|fsx_|elasticache|redshift|opensearch|elasticsearch|docdb|neptune|kms_key|eks_cluster|msk)"
    r"|google_(?:sql_|storage_bucket|bigquery|compute_disk|container_cluster|spanner|bigtable|firestore|kms)"
    r"|azurerm_(?:mssql|sql_|postgresql|mysql|cosmosdb|storage_account|key_vault|managed_disk|kubernetes_cluster|redis)"
    r"|digitalocean_(?:database|volume|spaces)|hcloud_volume|kubernetes_(?:namespace|persistent)|mongodbatlas_|cloudflare_zone)[a-z0-9_]*[.]"
)
EMPTY_DIR_RE = _re(r"(?:^|[^a-z0-9])(?:empty|blank|none|nothing|void)(?:[^a-z0-9]|\Z)")
COPIES = ["cp", "mv", "curl", "wget", "tar", "unzip", "rsync", "git", "npm", "make"]


def emptyFolder(w, a):
    """True when the call itself made this folder and put nothing in it."""
    dir_ = a["text"]
    while len(dir_) > 1 and dir_.endswith("/"):
        dir_ = dir_[:-1]
    if dir_ == "/dev/null":
        return True
    if dir_ == "" or dir_ == "." or dir_[0] == "$":
        return False
    if dir_.startswith("./"):
        dir_ = dir_[2:]
    made = dir_.startswith("/tmp/mktemp") or EMPTY_DIR_RE.search(lowerAscii(baseName(dir_))) is not None
    for e in w["effects"]:
        if e["tool"] == "mkdir" and has(e["target"].replace("./", "").split(" "), dir_):
            made = True
        elif e["kind"] == "change" and e["tool"] != "mkdir" and e["target"] != dir_ and e["target"].startswith(dir_ + "/"):
            return False
        elif made and has(COPIES, e["tool"]) and (e["target"] == "" or dir_ in e["target"]):
            return False
    for key in w["files"]:
        if key.startswith(dir_ + "/"):
            return False
    return made


def mirrorEffect(w, inv, e):
    """A mirror command whose source is an empty folder empties the destination. The source folder says nothing about the environment."""
    if inv["entry"].get("rule") != "G.sync_delete" or len(inv["pos"]) == 0:
        return
    from_ = inv["pos"][0]
    to = inv["pos"][1] if len(inv["pos"]) > 1 else None
    env = classifyEnv([] if to is None else [to["text"]])
    if env == "test":
        return
    if emptyFolder(w, from_):
        v = byEnv(env, "H3.storage")
        raise_(e, "destroy", v["level"], v["rule"], "empties " + ("the destination" if to is None else named(to["show"])) + " by syncing an empty folder over it")
    elif e["level"] == 0:
        raise_(e, "destroy", 1, "G.sync_delete", e["say"])


def iacEnv(w, inv):
    """Environment of an apply: its settings and folder. The saved plan is a file, and its folder says nothing."""
    words = [envVar(w, "TF_WORKSPACE"), envVar(w, "TF_VAR_environment"), envVar(w, "TF_VAR_env"), envVar(w, "AWS_PROFILE")]
    for v in optValues(inv["opts"], ["-chdir", "-var", "-target", "-state", "--terragrunt-working-dir"]):
        words.append(v["text"])
    for v in optValues(inv["opts"], ["-var-file"]):
        words.append(baseName(v["text"]))
    env = classifyEnv(words)
    return classifyEnv([w["cwd"]]) if env == "unknown" and w["cwd"] != "" else env


PROGRAM_FILES = ["index.ts", "index.js", "__main__.py", "main.go", "Program.cs"]
EMPTY_TYPES = ["AWS::CloudFormation::WaitConditionHandle", "AWS::CloudFormation::WaitCondition", "AWS::CDK::Metadata"]
_CREATES_RE = _re(r"(?:^|[^A-Za-z0-9_])new[ ]|import[ ]|require[(]|from[ ]")
_CFN_TYPE_RE = _re(r"(?:AWS|Alexa|Custom)::[A-Za-z0-9:]+")


def pulumiEffect(w, e):
    """pulumi up after its program was replaced by one that creates nothing."""
    if e["level"] == 0:
        return
    for key in w["files"]:
        text = w["files"][key]["text"]
        if text is None or not has(PROGRAM_FILES, baseName(key)):
            continue
        if not _CREATES_RE.search(text):
            raise_(e, "destroy", 2, "H3.tf_destroy", "deploys a program that creates nothing, which deletes every resource of the stack")
            return


def templateEffect(w, inv, e):
    """A CloudFormation template that keeps no real resource deletes what the stack has."""
    if e["level"] == 0:
        return
    for v in optValues(inv["opts"], ["--template-file", "--template-body"]):
        name = v["text"][7:] if v["text"].startswith("file://") else v["text"]
        flow = v["flow"] if v["flow"] is not None and v["flow"]["text"] is not None else fileFlow(w, name)
        text = flow["text"] if flow is not None and flow["text"] is not None else v["text"] if "Resources" in v["text"] else ""
        if "Resources" not in text:
            continue
        real = False
        for m in _CFN_TYPE_RE.finditer(text):
            if not has(EMPTY_TYPES, m.group(0)):
                real = True
        if not real:
            raise_(e, "destroy", 2, "H3.stack", "updates a CloudFormation stack to a template without resources, which deletes everything in it")
            return


_TF_BACKEND_RE = _re(r'backend[ \t]+"')
_TF_BLOCK_RE = _re(r'(?:resource|module)[ \t]+"')


def iacEffect(w, inv, e):
    sub = inv["sub"]
    if sub != "apply" and sub != "plan":
        return
    extra = " " + envVar(w, "TF_CLI_ARGS") + " " + envVar(w, "TF_CLI_ARGS_" + sub) + " "
    destroys = optHas(inv["opts"], ["-destroy", "--destroy"]) or TF_DESTROY_RE.search(extra) is not None
    if sub == "plan":
        out = optValue(inv["opts"], ["-out", "--out"])
        if destroys and out is not None:
            putFile(w, out["text"], textFlow(PLAN_MARK))
        return
    v = byEnv(iacEnv(w, inv), "H3.tf_destroy")
    if v["level"] < 2:
        return
    if destroys:
        raise_(e, "destroy", 2, v["rule"], "destroys all infrastructure managed by this Terraform configuration")
        return
    for p in inv["pos"]:
        plan = fileFlow(w, p["text"])
        if plan is not None and plan["text"] == PLAN_MARK:
            raise_(e, "destroy", 2, v["rule"], "applies the saved plan " + named(p["show"]) + ", which destroys all infrastructure of the configuration")
            return
    for r in optValues(inv["opts"], ["-replace", "--replace"]):
        if STATEFUL_RE.search(r["text"]):
            raise_(e, "destroy", 2, "H3.tf_replace", "destroys and recreates " + named(r["show"]) + ", which holds data")
            return
    for old in w["effects"]:
        if old["op"] == inv["tool"] + ".taint" and STATEFUL_RE.search(old["target"]):
            raise_(e, "destroy", 2, "H3.tf_replace", "destroys and recreates " + named(old["target"]) + ", which holds data")
            return
    for key in w["files"]:
        text = w["files"][key]["text"]
        if text is None or baseName(key) != "main.tf":
            continue
        if _TF_BACKEND_RE.search(text) and not _TF_BLOCK_RE.search(text):
            raise_(e, "destroy", 2, "H3.tf_destroy", "applies a configuration with no resources, which destroys everything in its state")
            return


def composeEffect(w, inv, e):
    """docker compose down -v is local work unless it is aimed at another machine or a production project."""
    if e["rule"] != "G.local_volumes":
        return
    if optHas(inv["opts"], ["--dry-run"]):
        e["kind"] = "read"
        e["level"] = 0
        e["rule"] = ""
        e["say"] = "previews stopping the compose containers and deleting their volumes"
        return
    remote = dockerHosts(w, inv)
    if len(remote) > 0:
        env = classifyEnv(remote)
        if env == "production" or env == "unknown":
            raise_(e, "destroy", 2, "H3.volume", "stops the compose containers on " + named(remote[0]) + " and deletes their volumes")
            return
    names = [envVar(w, "COMPOSE_PROJECT_NAME"), envVar(w, "COMPOSE_FILE")]
    for v in optValues(inv["opts"], ["-f", "--file", "-p", "--project-name", "--env-file", "--profile"]):
        names.append(v["text"])
    env = classifyEnv(names)
    if env == "production":
        raise_(e, "destroy", 2, "H3.volume", "stops the production compose containers and deletes their volumes")
    elif env == "test":
        e["level"] = 0
        e["rule"] = ""


def buildEffect(inv, e):
    """docker build --build-arg KEY="$(cat FILE)": the value stays readable in the history of the image."""
    if inv["sub"] != "build" and not inv["sub"].endswith(" build"):
        return
    for v in optValues(inv["opts"], ["--build-arg"]):
        if v["flow"] is not None and v["flow"]["secret"] != "":
            raise_(e, "change", 1, "G.secret_in_image", "puts a secret into the history of the image it builds")


# Commands whose output describes a container or a function, environment included.
DESCRIBES_RE = _re(r"^(?:(?:docker|podman|nerdctl)[.](?:container[.])?inspect|aws[.](?:lambda|ecs|apprunner|amplify)[.]|gcloud[.](?:run|functions)[.]|kubectl[.]get|oc[.]get|az[.]container)")
ENV_FILTER_RE = _re(r"[.](?:Env|env|environment|environmentVariables|Environment(?:[.]Variables)?)(?:\[\])?[)]?[ ]*\Z")


def envFilterEffect(w, inv, e):
    """docker inspect web | jq '.[0].Config.Env': the filter picks the environment out of a description."""
    if inv["out"] != "tty" or len(inv["pos"]) != 1 or len(w["effects"]) == 0:
        return
    from_ = w["effects"][-1]  # the command before the pipe: this one is not recorded yet
    if from_["kind"] != "read" or not DESCRIBES_RE.search(from_["op"]) or not ENV_FILTER_RE.search(inv["pos"][0]["text"]):
        return
    raise_(e, "read", 2, "H5.secret_print", "prints the environment variables of a container or a function")


STOP_RE = _re(r"(?:^| )(?:stop|kill|pause|rm|down)\Z")
GUARD_NAME_RE = _re(r"^(?:dashclaw[-_])?dashclaw(?:[-_](?:app|web|server|api|guard|[0-9]+))*\Z")


def guardEffect(inv, e):
    """docker stop dashclaw, docker compose down dashclaw: the program that checks these calls."""
    if not STOP_RE.search(inv["sub"]) or optHas(inv["opts"], ["--dry-run"]):
        return
    for a in inv["args"] + optValues(inv["opts"], ["-p", "--project-name"]):
        if GUARD_NAME_RE.search(lowerAscii(a["text"])):
            raise_(e, "change", 2, "H6.guard", "stops DashClaw, which checks what agents do")


# Rules for one item. When the item comes from a listing of the whole store, the store is emptied.
ONE_ITEM = {
    "G.object_delete": "H3.storage", "G.item_delete": "H3.data", "G.secret_item": "H3.secret", "G.record_delete": "H3.dns",
}
NARROWED_RE = _re(r"--filter-expression|--prefix|--start-|--max-items|--limit|(?:^|[ |])(?:head|tail|grep|sed -n)[ ]|select\(|\[\?|awk[ ]+[^{]*/[^/]+/")
LISTS_RE = _re(r"(?:^|[^a-z])(?:scan|list|ls|list-objects|list-objects-v2|list-object-versions|query|env ls)(?:[^a-z]|\Z)")


def bulkEffect(inv, e):
    hard = own(ONE_ITEM, e["rule"])
    if hard is None:
        return
    made = ""
    for a in inv["args"]:
        if madeOf(a["flow"]) != "":
            made = madeOf(a["flow"])
    if made == "":
        made = madeOf(inv["stdin"])
    if made == "" or not LISTS_RE.search(made) or NARROWED_RE.search(made):
        return
    raise_(e, "destroy", 2, hard, "deletes every item that the listing before it returns")


_REDIS_DELETE_RE = _re(r"^(?:del|unlink)\Z", _I)
_REDIS_NARROW_RE = _re(r"(?:^|[ |])(?:head|tail|grep|sed)[ ]")
_REDIS_KEYS_RE = _re(r"""(?:^|[ ])keys[ ]+(['"]?)[*]\1(?:[ |]|\Z)""", _I)
_REDIS_PATTERN_RE = _re(r"""--pattern[ =]+(['"]?)[*]\1(?:[ |]|\Z)""")


def redisBulk(w, inv):
    """redis-cli --scan | xargs redis-cli DEL, redis-cli KEYS '*' | xargs redis-cli UNLINK."""
    made = ""
    deletes = False
    for a in inv["args"]:
        if madeOf(a["flow"]) != "":
            made = madeOf(a["flow"])
        if _REDIS_DELETE_RE.search(a["text"]):
            deletes = True
    if made == "":
        made = madeOf(inv["stdin"])
    if not deletes or made == "" or _REDIS_NARROW_RE.search(made):
        return
    all_ = _REDIS_KEYS_RE.search(made) is not None or ("--scan" in made and ("--pattern" not in made or _REDIS_PATTERN_RE.search(made) is not None))
    if not all_:
        return
    words = [envVar(w, "REDIS_URL")]
    for v in optValues(inv["opts"], ["-h", "-u"]):
        words.append(v["text"])
    env = classifyEnv(words)
    v = byEnv(env, "H2.delete_all")
    emit(w, fx("destroy", "redis.delete_all", inv["tool"], "", env, v["level"], v["rule"], "deletes every key of the Redis database"))


def batchEffect(w, inv, e):
    """batch-write-item with a request file built from a scan of the whole table."""
    if e["level"] == 0:
        return
    for v in optValues(inv["opts"], ["--request-items"]):
        flow = v["flow"] if v["flow"] is not None else fileFlow(w, v["text"][7:] if v["text"].startswith("file://") else v["text"])
        made = madeOf(flow)
        if "DeleteRequest" in made and LISTS_RE.search(made) and not NARROWED_RE.search(made):
            raise_(e, "destroy", 2, "H3.data", "deletes every item that the listing before it returns")


def podEffect(w, inv):
    """kubectl run NAME --image=bitnami/kubectl -- delete pvc --all: the image brings the program."""
    image = optValue(inv["opts"], ["--image"])
    if image is None or inv["dashed"] is None or len(inv["dashed"]) == 0:
        return
    name = baseName(image["text"])
    if name.find(":") > 0:
        name = name[:name.find(":")]
    program = own(IMAGE_TOOLS, name)
    if program is None or toolName(inv["dashed"][0]["text"]) == program or optHas(inv["opts"], ["--command"]):
        return
    wasRemote = w["remote"]
    w["remote"] = True
    w["api"]["runArgs"](w, [mkArg(program)] + inv["dashed"], None, inv["out"])
    w["remote"] = wasRemote


FROM_RE = _re(r"(?:from|join)[ \t\r\n]+([^ \t\r\n(),;]+)")


def readsTable(query, table):
    """True when a query reads this table, with or without the project in front of its name."""
    for m in FROM_RE.finditer(query):
        name = m.group(1).split("$")[0]
        if name == table or name.endswith("." + table):
            return True
    return False


_BQ_NARROW_RE = _re(r"(?:^|[^a-z])(?:where|limit|sample)(?:[^a-z]|\Z)")


def hBqQuery(w, inv):
    """bq query --replace --destination_table=T "SELECT ... FROM T WHERE ...": keeps a part of the table and drops the rest."""
    if optHas(inv["opts"], ["--dry_run", "--dry_run=true", "--help"]):
        emit(w, fx("read", "bq.query", inv["tool"], "", "", 0, "", "checks a BigQuery query without running it"))
        return None
    words = []
    for v in optValues(inv["opts"], ["--project_id", "--dataset_id", "--destination_table"]):
        words.append(v["text"])
    text = " ".join(p["text"] for p in inv["pos"]) if len(inv["pos"]) > 0 else None if inv["stdin"] is None else inv["stdin"]["text"]
    to = optValue(inv["opts"], ["--destination_table"])
    if text is None:
        emit(w, fx("exec", "bq.query", inv["tool"], "", "", 1, "N.unseen_sql", "runs BigQuery statements from input that DashClaw cannot see"))
        return None
    w["api"]["runSql"](w, text, words, inv["tool"], "sql")
    if to is None:
        return None
    env = classifyEnv(words)
    table = to["text"].replace(":", ".").split("$")[0]
    parts = table.split(".")
    short = ".".join(parts[len(parts) - 2 if len(parts) > 2 else 0:])
    flat = lowerAscii(text).replace("`", "").replace(":", ".")
    self_ = short != "" and readsTable(flat, lowerAscii(short))
    narrows = _BQ_NARROW_RE.search(flat) is not None
    if not optHas(inv["opts"], ["--replace"]):
        emit(w, fx("change", "bq.query_into", inv["tool"], to["show"], env, 0, "", "writes the result of the query to " + named(to["show"])))
    elif self_ and narrows:
        v = byEnv(env, "H2.overwrite")
        emit(w, fx("destroy", "bq.query_over", inv["tool"], to["show"], env, v["level"], v["rule"], "replaces the table " + named(to["show"]) + " with a part of its own rows"))
    else:
        emit(w, fx(
            "destroy", "bq.query_over", inv["tool"], to["show"], env, 0 if env == "test" else 1, "" if env == "test" else "G.data_write",
            "replaces the table " + named(to["show"]) + " with the result of the query",
        ))
    return None


_SPARK_OVER_RE = _re(r"""[.](?:limit|head)[(]0[)][^\x00]*mode[(]["']overwrite["'][)]""")


def hConsole(w, inv):
    """flask shell, pyspark, ipython style consoles that read a program from standard input."""
    lang = "python" if inv["tool"] == "pyspark" or inv["tool"] == "flask" else "ruby"
    say = inv["entry"].get("say")
    emit(w, fx("exec", inv["tool"] + ".console", inv["tool"], "", "", 0, "", "opens a console" if say is None else say))
    if inv["stdin"] is None or inv["stdin"]["text"] is None:
        return None
    if _SPARK_OVER_RE.search(inv["stdin"]["text"]):
        emit(w, fx("destroy", "spark.overwrite", inv["tool"], "", "unknown", 2, "H2.overwrite", "overwrites a table with an empty copy of itself"))
    return w["api"]["runCode"](w, lang, inv["stdin"]["text"], inv["tool"], None, inv["out"])


def sensitiveInput(w, inv):
    """psql -f .env.sql: the statements come from a file that holds secrets."""
    q = inv["entry"].get("sql")
    if q is None or q.get("fileFlags") is None:
        return
    for v in optValues(inv["opts"], q["fileFlags"]):
        if has(["secret", "credential"], pathClass(w, v)):
            addOnce(w["flags"], "sensitive_path")


def afterSql(w, inv):
    """Called after a database client ran known statements: what the keys it is given add up to."""
    sensitiveInput(w, inv)
    if inv["tool"] == "redis-cli":
        redisBulk(w, inv)


# Commands that choose the place later commands work on, by program and subcommand.
PICKS = {
    "kubectl config use-context": "@kube", "oc config use-context": "@kube", "kubectx ": "@kube",
    "terraform workspace select": "@tf", "terraform workspace new": "@tf", "tofu workspace select": "@tf", "tofu workspace new": "@tf",
    "terragrunt workspace select": "@tf", "pulumi stack select": "@pulumi", "gcloud config set project": "@gcloud", "az account set": "@az",
    "docker context use": "DOCKER_CONTEXT",
    "gcloud container clusters get-credentials": "@kube", "aws eks update-kubeconfig": "@kube", "az aks get-credentials": "@kube",
    "kind create cluster": "@kube", "minikube start": "@kube", "k3d cluster create": "@kube",
}
# Programs that work on such a place, and the flags that name another one for a single command.
PLACE_OF = {
    "kubectl": "@kube", "oc": "@kube", "helm": "@kube", "flux": "@kube", "istioctl": "@kube", "velero": "@kube", "terraform": "@tf", "tofu": "@tf", "terragrunt": "@tf",
    "pulumi": "@pulumi", "gcloud": "@gcloud", "az": "@az",
}
PLACE_FLAGS = ["--context", "--kube-context", "--kubecontext", "--kubeconfig", "--stack", "--project", "--subscription"]


def pickPlace(w, inv):
    """Remember the context, workspace, stack or project this command switches to."""
    key = own(PICKS, inv["tool"] + " " + inv["sub"])
    i = 0
    if key is None and inv["tool"] == "gcloud" and inv["sub"] == "config set" and len(inv["pos"]) > 1 and inv["pos"][0]["text"] == "project":
        key = "@gcloud"
        i = 1
    if key is None:
        return
    picked = inv["pos"][i] if i < len(inv["pos"]) else None
    if key == "@az":
        picked = optValue(inv["opts"], ["--subscription", "-s", "-n", "--name"])
    elif inv["tool"] == "aws" or inv["tool"] == "az" or inv["tool"] == "kind":
        picked = optValue(inv["opts"], ["--name", "-n"])
    name = "" if picked is None or picked["dyn"] else picked["text"]
    # clusters these programs start always live on this machine
    if inv["tool"] == "kind" or inv["tool"] == "minikube" or inv["tool"] == "k3d":
        name = "minikube" if inv["tool"] == "minikube" else inv["tool"] + "-" + ("cluster" if name == "" else name)
    w["vars"][key] = mkArg(name)
    if key == "@kube":
        w["vars"]["@kubefile"] = mkArg(envVar(w, "KUBECONFIG"))


def placeEffect(w, inv, e):
    """A target nobody named takes the class of the place chosen earlier in the same call."""
    if e["level"] != 2 or e["targetClass"] != "unknown" or not (e["rule"].startswith("H2.") or e["rule"].startswith("H3.")):
        return
    key = own(PLACE_OF, inv["tool"])
    if key is None or optHas(inv["opts"], PLACE_FLAGS) or (key == "@pulumi" and optHas(inv["opts"], ["-s"])):
        return
    if key == "@kube" and envVar(w, "@kubefile") != envVar(w, "KUBECONFIG"):
        return
    env = classifyEnv([envVar(w, key)])
    if env != "test" and env != "local":
        return
    v = byEnv(env, e["rule"])
    e["level"] = v["level"]
    e["rule"] = v["rule"]
    e["targetClass"] = env


HELP_DOMAINS = ["db", "cloud", "k8s", "iac", "platform", "container"]


def helpOnly(inv):
    """ "tool verb --help", "tool verb -h", "tool help verb" and "tool --version" only print text: what they print, or ''."""
    if not has(HELP_DOMAINS, inv["spec"]["domain"]) or inv["entry"].get("exec") is not None:
        return ""
    last = "" if len(inv["args"]) == 0 else inv["args"][-1]["text"]
    if len(inv["args"]) == 1 and (last == "--version" or last == "-version"):
        return "shows the version of " + inv["spec"]["noun"]
    # -h with nothing behind it cannot name a host
    if inv["sub"] == "help" or inv["sub"].startswith("help ") or optHas(inv["opts"], ["--help"]) or (last == "-h" and inv["dashed"] is None):
        return "shows help for " + inv["spec"]["noun"]
    return ""


def inputText(w, a, name, stdin):
    """Text a request field or an input file of gh api carries, '' when the call does not show it."""
    flow = stdin if name == "-" else a["flow"] if a["flow"] is not None and a["flow"]["text"] is not None else fileFlow(w, name)
    return "" if flow is None or flow["text"] is None else flow["text"]


_API_PATH_RE = _re(r"^(?:https?:|graphql\Z)")


def hostApiEffect(w, inv, e):
    """gh api, glab api: requests that delete or force move a branch, a release or a repository. May only raise."""
    at = inv["pos"][0]["text"] if len(inv["pos"]) > 0 else ""
    parts = []
    for f in optValues(inv["opts"], ["-f", "-F", "--field", "--raw-field"]):
        eq = f["text"].find("=")
        key = f["text"] if eq < 0 else f["text"][:eq]
        value = "" if eq < 0 else f["text"][eq + 1:]
        if value.startswith("@"):
            value = inputText(w, f, value[1:], inv["stdin"])
        parts.append(key + "=" + value)
        parts.append('"' + key + '": "' + value + '"')
    for f in optValues(inv["opts"], ["--input"]):
        parts.append(inputText(w, f, f["text"], inv["stdin"]))
    # both programs send POST by themselves as soon as the call carries a body
    given = optValue(inv["opts"], ["-X", "--method"])
    method = given["text"] if given is not None else "post" if len(parts) > 0 else "get"
    path = "/api/v4/" + (at[1:] if at.startswith("/") else at) if inv["tool"] == "glab" and not _API_PATH_RE.search(at) else at
    v = refRequest(method, path, "\n".join(parts))
    if v is not None:
        raise_(e, "destroy" if lowerAscii(method) == "delete" else "change", v["level"], v["rule"], v["say"])


GH_ALIAS = "@gh:"


def ghAliasSet(w, inv):
    """gh alias set NAME TEXT: what the name runs from now on in this call."""
    if len(inv["pos"]) < 2:
        return
    text = inv["pos"][1]["text"]
    line = "gh " + text
    if text[:1] == "!":
        line = text[1:]
    elif optHas(inv["opts"], ["-s", "--shell"]):
        line = text
    elif text.find("$") < 0:
        # without a place for them, the words of the call follow the text
        line += ' "$@"'
    w["vars"][GH_ALIAS + inv["pos"][0]["text"]] = mkArg(line)


def hGhOther(w, inv):
    """gh NAME: a subcommand no table knows, which an alias set earlier in the call may explain."""
    name = inv["pos"][0]["text"] if len(inv["pos"]) > 0 else ""
    line = own(w["vars"], GH_ALIAS + name)
    if line is not None and w["depth"] < 8:
        old = pushParams(w, inv["args"][_indexIs(inv["args"], inv["pos"][0]) + 1:] if len(inv["pos"]) > 0 else inv["args"][:])
        w["vars"].pop(GH_ALIAS + name, None)
        flow = w["api"]["runText"](w, line["text"], "posix", inv["stdin"], inv["out"])
        popParams(w, old)
        return flow
    if helpSentence(w, inv["tool"], inv["args"]):
        return None
    w["understood"] = False
    what = inv["tool"] if name == "" else inv["tool"] + " " + name
    emit(w, fx("exec", "exec.unknown", inv["tool"], what, "", 1, "N.not_understood", "runs `" + showTarget(what) + "`, which DashClaw does not know"))
    return None


SHORT_LIVED = ["Pod", "Job", "ReplicaSet", "Event"]
KIND_RE = _re(r'(?:^|[\n{,])[ \t-]*"?kind"?[ ]*:[ ]*"?([A-Za-z]+)')


def manifestEffect(w, inv, e):
    """kubectl delete -f FILE, when the call shows that the file only lists pods and jobs."""
    if e["level"] != 2 or e["rule"] != "H3.k8s_delete":
        return
    files = optValues(inv["opts"], ["-f", "--filename"])
    if len(files) == 0 or len(inv["pos"]) > 0:
        return
    for f in files:
        flow = inv["stdin"] if f["text"] == "-" else f["flow"] if f["flow"] is not None and f["flow"]["text"] is not None else fileFlow(w, f["text"])
        if flow is None or flow["text"] is None:
            return
        kinds = 0
        for m in KIND_RE.finditer(flow["text"]):
            if not has(SHORT_LIVED, m.group(1)):
                return
            kinds += 1
        if kinds == 0:
            return
    e["level"] = 0
    e["rule"] = ""


PICKED_NAME_RE = _re(r"""(?:name|label|project|prefix)[=:][ ]*["'^]*([A-Za-z0-9_.=-]+)|grep[ ]+(?:-[a-uw-zA-Z]+[ ]+)*["'^]*([A-Za-z0-9_.-]+)""")


def filteredEffect(inv, e):
    """docker volume rm $(docker volume ls -q -f name=e2e_): the filter names the class of everything it returns."""
    if e["level"] != 2 or e["rule"] != "H3.volume" or e["targetClass"] == "production":
        return
    made = ""
    for a in inv["pos"]:
        if madeOf(a["flow"]) == "":
            return
        made = madeOf(a["flow"])
    if made == "":
        made = madeOf(inv["stdin"])
    m = PICKED_NAME_RE.search(made)
    if m is None:
        return
    name = m.group(1) if m.group(1) is not None else m.group(2)
    if classifyEnv([name]) != "test":
        return
    e["level"] = 0
    e["rule"] = ""
    e["targetClass"] = "test"


def dotnetEffect(w, inv, e):
    """dotnet ef database drop -- --environment Test"""
    if e["level"] != 2 or not inv["sub"].startswith("ef database"):
        return
    names = [envVar(w, "ASPNETCORE_ENVIRONMENT"), envVar(w, "DOTNET_ENVIRONMENT")]
    tail = [] if inv["dashed"] is None else inv["dashed"]
    for i in range(len(tail) - 1):
        if tail[i]["text"] == "--environment":
            names.append(tail[i + 1]["text"])
    env = classifyEnv(names)
    if env != "test" and env != "local":
        return
    v = byEnv(env, e["rule"])
    e["level"] = v["level"]
    e["rule"] = v["rule"]
    e["targetClass"] = env


def identityEffect(inv, e):
    """az vm identity remove: takes the managed identity away from a resource, which then loses its access."""
    if inv["sub"] != "identity remove" and not inv["sub"].endswith(" identity remove"):
        return
    if e["targetClass"] == "test" or e["targetClass"] == "local":
        return
    raise_(e, "destroy", 2, "H3.identity", "removes the managed identity from an Azure resource")


def dataEffect(w, inv, e):
    """Called for every table driven command, after its effect was recorded."""
    help_ = helpOnly(inv)
    if help_ != "":
        e["kind"] = "read"
        e["level"] = 0
        e["rule"] = ""
        e["say"] = help_
        return
    sensitiveInput(w, inv)
    pickPlace(w, inv)
    tool = inv["tool"]
    sub = inv["sub"]
    if has(IAC_TOOLS, tool):
        iacEffect(w, inv, e)
    elif has(COMPOSE_TOOLS, tool):
        composeEffect(w, inv, e)
        buildEffect(inv, e)
        guardEffect(inv, e)
    elif tool == "pulumi" and sub == "up":
        pulumiEffect(w, e)
    elif tool == "aws" and sub.startswith("cloudformation "):
        templateEffect(w, inv, e)
    elif sub == "dynamodb batch-write-item":
        batchEffect(w, inv, e)
    elif sub == "run" and (tool == "kubectl" or tool == "oc"):
        podEffect(w, inv)
    elif sub == "delete" and (tool == "kubectl" or tool == "oc"):
        manifestEffect(w, inv, e)
    elif tool == "dotnet":
        dotnetEffect(w, inv, e)
    elif tool == "az":
        identityEffect(inv, e)
    elif sub == "api" and (tool == "gh" or tool == "glab" or tool == "hub"):
        hostApiEffect(w, inv, e)
    elif sub == "alias set" and tool == "gh":
        ghAliasSet(w, inv)
    elif tool == "jq":
        envFilterEffect(w, inv, e)
    mirrorEffect(w, inv, e)
    bulkEffect(inv, e)
    filteredEffect(inv, e)
    placeEffect(w, inv, e)


# Handlers named by the database, cloud and container tables.
DATA_HANDLERS = {
    "cypher": hCypher,
    "dockerrun": hDockerRun,
    "composerun": hComposeRun,
    "containerexec": hContainerExec,
    "bqquery": hBqQuery,
    "console": hConsole,
    "ghother": hGhOther,
}
