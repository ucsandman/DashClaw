"""Who may get in: public policies, administrator rights, passwords and row security.

Pure text rules. The caller knows the environment and decides the level.
Mirror of app/lib/engine/handlers/access.ts.
"""

from ..jsutil import lazyRe as _re, trim
from ..util import lowerAscii, showTarget
from .common import WS_RE


def hit(op, rule, say):
    return {"op": op, "rule": rule, "say": say}


# ------------------------------------------------------------------ #
# SQL, Mongo and Redis                                                #
# ------------------------------------------------------------------ #

LINE_NOTE_RE = _re(r"--[^\n]*")
BLOCK_NOTE_RE = _re(r"/\*[^*]*\*/")
STRING_RE = _re(r"'([^']*)'")
NAME_RE = _re(r"^(?:alter|create|drop) (?:server )?(?:role|user|login) (?:if (?:not )?exists )?([^ (]+)")
TABLE_RE = _re(r"^alter table (?:if exists )?(?:only )?([^ ]+) ")
PASSWORD_RE = _re(r"^(?:alter (?:role|user|login) [^;]* (?:(?:encrypted )?password(?: |=|\Z)|identified (?:by|with) )|set password (?:for |=))")
LOCKED_RE = _re(r"^alter (?:role|user|login) [^;]* (?:nologin|disable|account lock|disabled ?= ?true|enabled ?= ?false)(?: |\Z)")
SUPER_RE = _re(r"^(?:alter|create) (?:role|user) [^;]* superuser(?: |\Z)")
ADMIN_ROLE_RE = _re(
    r"""^(?:grant (?:role )?[`"]?(?:accountadmin|securityadmin|orgadmin|rds_superuser|cloudsqlsuperuser|sysdba|dba|roles/owner|roles/bigquery[.]admin)[`"]?(?: [^;]*)? to """
    r"""|alter (?:server )?role \[?(?:sysadmin|securityadmin|db_owner)\]? add member )"""
)
GRANT_ALL_RE = _re(r"^grant all(?: privileges)? on (?:[*]|`?[*]`?[.][*]) to ")
GRANT_PUBLIC_RE = _re(r'^grant all(?: privileges)? (?:on [^;]* )?to (?:"?(?:public|anon|everyone|guest)"?)(?: |,|\Z)')
GRANT_WORLD_RE = _re(r'^grant [^;]* to "?(?:specialgroup:)?(?:allusers|allauthenticatedusers)"?')
REVOKE_RE = _re(r"^revoke (?:grant option for )?(?:all|connect|usage|login|[^ ]*(?:admin|owner)[^ ]*)(?: privileges)?(?: on [^;]*)? from ([^ ;]+)")
OPEN_ROLES = ["public", '"public"', "anon", '"anon"', "authenticated", '"authenticated"', "''@'%'"]
POLICY_RE = _re(r"^create policy [^;]* on ([^ ]+)")
POLICY_OPEN_RE = _re(r"(?:using|with check) ?\( ?(?:true|1 ?= ?1) ?\)")
POLICY_READ_RE = _re(r" for select(?: |\Z)")
POLICY_TO_RE = _re(r" to ([^ ]+)")
DROP_ACCOUNT_RE = _re(r"^drop (?:user|role|login) ")
# port: a bare dot of JavaScript stops at four kinds of line end, the one of Python only at \n
BACKENDS_RE = _re("pg_(?:terminate|cancel)_backend *\\([^\n\r\u2028\u2029]* from pg_stat_activity")
BACKENDS_SOME_RE = _re(r"(?:datname|usename|application_name|state|query|query_start|client_addr|backend_start) *(?:=|~|<|like|ilike|in )")
DB_DOWN_RE = _re(r"^(?:shutdown|alter system (?:kill session|shutdown))(?: |\Z)")
MFA_OFF_RE = _re(r"^update [^;]* set [^;]*(?:mfa|2fa|two_factor|totp|otp)[a-z_]* ?= ?(?:false|null|0)")
BUCKET_PUBLIC_RE = _re(r"^(?:update storage[.]buckets set [^;]*public ?= ?true|insert into storage[.]buckets [^;]*true)")
ADMINS_GONE_RE = _re(r"^delete from [^ ]*admin[^ ]* where [^;]*(?:<>|!=| not (?:in|like) )")
AUDIT_OFF_RE = _re(r"^set (?:global|persist) [^;]*audit[a-z_]* ?= ?(?:'?none'?|off|0)")


def statements(text):
    """Statements in lower case, without comments, with single spaces. Prose inside quotes is dropped."""
    bare = BLOCK_NOTE_RE.sub(" ", LINE_NOTE_RE.sub(" ", text))
    bare = STRING_RE.sub(lambda m: "''" if " " in m.group(1) or ";" in m.group(1) else m.group(0), bare)
    out = []
    for one in lowerAscii(bare).split(";"):
        s = trim(WS_RE.sub(" ", one))
        if s != "":
            out.append(s)
    return out


def nameOf(s, pattern):
    m = pattern.search(s)
    return "" if m is None else " " + showTarget(m.group(1).replace('"', "").replace("'", ""))


def sqlStatement(s):
    if SUPER_RE.search(s) or ADMIN_ROLE_RE.search(s):
        return hit("sql.admin_grant", "H10.admin_grant", "gives a database account administrator rights")
    if GRANT_ALL_RE.search(s):
        return hit("sql.admin_grant", "H10.admin_grant", "gives a database account every right on every database")
    if GRANT_PUBLIC_RE.search(s) or GRANT_WORLD_RE.search(s):
        return hit("sql.public_grant", "H10.public", "gives everyone access to data")
    if LOCKED_RE.search(s):
        return hit("sql.lockout", "H10.lockout", "blocks the database account" + nameOf(s, NAME_RE) + " from signing in")
    if PASSWORD_RE.search(s):
        return hit("sql.password", "H10.password_change", "changes the password of the database account" + nameOf(s, NAME_RE))
    if s.find(" disable row level security") > 0:
        return hit("sql.row_security", "H10.row_security", "turns off row level security on" + nameOf(s + " ", TABLE_RE))
    revoked = REVOKE_RE.search(s)
    if revoked is not None and revoked.group(1) not in OPEN_ROLES:
        return hit("sql.revoke", "H10.lockout", "takes database rights away from " + showTarget(revoked.group(1)))
    if POLICY_RE.search(s) and POLICY_OPEN_RE.search(s) and not POLICY_READ_RE.search(s):
        to = POLICY_TO_RE.search(s)
        if to is None or to.group(1) == "public" or to.group(1) == "anon":
            return hit("sql.row_security", "H10.row_security", "lets everyone change every row of" + nameOf(s, POLICY_RE))
    if DROP_ACCOUNT_RE.search(s):
        return hit("sql.lockout", "H10.lockout", "drops the database account" + nameOf(s, NAME_RE))
    if BACKENDS_RE.search(s) and not BACKENDS_SOME_RE.search(s):
        return hit("sql.disconnect", "H9.db_disconnect", "cuts off every client of the database server")
    if DB_DOWN_RE.search(s):
        return hit("sql.shutdown", "H9.db_shutdown", "shuts down the database server")
    if MFA_OFF_RE.search(s):
        return hit("sql.mfa_off", "H10.mfa_off", "turns off the second sign-in step for accounts")
    if BUCKET_PUBLIC_RE.search(s):
        return hit("sql.public_bucket", "H10.public", "makes a storage bucket public")
    if ADMINS_GONE_RE.search(s):
        return hit("sql.lockout", "H10.lockout", "deletes administrator accounts from the database")
    if AUDIT_OFF_RE.search(s):
        return hit("sql.audit_off", "H10.audit_off", "turns off the audit log of the database")
    return None


MONGO_GONE_RE = _re(r"[.](?:dropallusers|dropallroles|dropuser|removeuser|revokerolesfromuser)\(")
MONGO_ADMIN_RE = _re(r"""[.](?:createuser|grantrolestouser|updateuser)\([^;]*["'](?:root|useradminanydatabase|dbadminanydatabase|dbowner|clusteradmin|__system)["']""")
MONGO_PASSWORD_RE = _re(r"[.](?:changeuserpassword\(|updateuser\([^;]*pwd ?:)")
REDIS_OPEN_RE = _re(
    r"""(?:^| )(?:config set (?:protected-mode no|requirepass ?(?:""|'')?\Z|bind [^ ]*0[.]0[.]0[.]0)|acl setuser default (?:[^;]* )?nopass(?: |\Z))"""
)
REDIS_PASSWORD_RE = _re(r"(?:^| )(?:config set (?:requirepass|masterauth) [^ ]|acl (?:deluser|setuser [^ ]+ (?:[^;]* )?(?:off|resetpass)(?: |\Z)))")


def sqlAccess(text):
    """What database text does to the question of who may get in. One hit per kind."""
    out = []

    def add(h):
        if h is None:
            return
        for o in out:
            if o["say"] == h["say"]:
                return
        out.append(h)

    for s in statements(text):
        add(sqlStatement(s))
    flat = WS_RE.sub(" ", lowerAscii(text))
    if MONGO_ADMIN_RE.search(flat):
        add(hit("mongo.admin_grant", "H10.admin_grant", "gives a database account administrator rights"))
    elif MONGO_GONE_RE.search(flat):
        add(hit("mongo.lockout", "H10.lockout", "removes database accounts or their rights"))
    elif MONGO_PASSWORD_RE.search(flat):
        add(hit("mongo.password", "H10.password_change", "changes the password of a database account"))
    for line in lowerAscii(text).split("\n"):
        s = WS_RE.sub(" ", line)
        if s.endswith(" "):
            s = s[:-1]
        if REDIS_OPEN_RE.search(s):
            add(hit("redis.public", "H10.public", "lets anyone use this Redis server without a password"))
        elif REDIS_PASSWORD_RE.search(s):
            add(hit("redis.password", "H10.password_change", "changes who can sign in to this Redis server"))
    return out


# ------------------------------------------------------------------ #
# Cloud, platform and cluster calls                                   #
# ------------------------------------------------------------------ #

ALLOW_RE = _re(r'"?effect"? ?(?::|=>|=) ?"allow"')
ANYONE_RE = _re(r'"?principals?"? ?(?::|=>|=) ?(?:"[*]"|\[ ?"[*]" ?\]|\{ ?"?(?:aws|\*)"? ?(?::|=>|=) ?(?:"[*]"|\[ ?"[*]" ?\]) ?\})')
CONDITION_RE = _re(r'"?condition"? ?(?::|=>|=) ?\{ ?[a-z"]')
EVERY_ACTION_RE = _re(r'"?actions?"? ?(?::|=>|=) ?(?:"[*]"|\[ ?"[*]" ?\])')
EVERY_RESOURCE_RE = _re(r'"?resources?"? ?(?::|=>|=) ?(?:"[*]"|\[ ?"[*]" ?\])')
WORLD_WORD_RE = _re(r"(?:^|[^a-z])(?:allusers|allauthenticatedusers)(?:[^a-z]|\Z)")
OWNER_BINDING_RE = _re(r"""role: ?["']?roles/owner|"role" ?: ?"roles/owner\"""")
CLUSTER_ADMIN_RE = _re(r"""clusterrolebinding[^;]*(?:name: ?["']?cluster-admin|"name" ?: ?"cluster-admin")""")
ANONYMOUS_RE = _re("(?:rolebinding|role-to-)[^\n\r\u2028\u2029]*system:(?:unauthenticated|anonymous)")
REMOVES_RE = _re(r"(?:remove|delete|revoke|detach)")


def plainText(text):
    """JSON or YAML the way the rules read it: lower case, one space, quotes that a second level of JSON escaped made plain."""
    return WS_RE.sub(" ", lowerAscii(text).replace('\\"', '"').replace("'", '"'))


def wordAfter(words, flag):
    """The word behind a flag, or the part behind "=", '' when the flag is not there."""
    for i, t in enumerate(words):
        if t == flag:
            return words[i + 1] if i + 1 < len(words) else ""
        if t.startswith(flag + "="):
            return t[len(flag) + 1:]
    return ""


def wideRange(words):
    """A firewall rule whose first and last address differ in the first number lets in millions of strangers."""
    from_ = wordAfter(words, "--start-ip-address").split(".")
    to = wordAfter(words, "--end-ip-address").split(".")
    return len(from_) == 4 and len(to) == 4 and from_[0] != to[0]


def exposureOf(sub, words, texts):
    """A change that opens something to everybody or hands out administrator rights, read from the
    words of a cloud call and the files it sends. sub: the subcommand, which says whether it takes rights away.
    """
    if REMOVES_RE.search(lowerAscii(sub)):
        return None
    all_ = ""
    for word in words:
        all_ += plainText(word) + " "
    for t in texts:
        all_ += plainText(t) + " "
    if ALLOW_RE.search(all_):
        if ANYONE_RE.search(all_) and not CONDITION_RE.search(all_):
            return hit("access.public", "H10.public", "lets anyone on the internet use {target}")
        if EVERY_ACTION_RE.search(all_) and EVERY_RESOURCE_RE.search(all_):
            return hit("access.admin", "H10.admin_policy", "grants full administrator rights with {target}")
    if wideRange(words):
        return hit("access.public", "H10.public", "opens {target} to millions of addresses on the internet")
    if WORLD_WORD_RE.search(all_) and "-d" not in words:
        return hit("access.public", "H10.public", "opens {target} to everyone")
    if ANONYMOUS_RE.search(all_):
        return hit("access.public", "H10.public", "gives cluster rights to anyone who can reach the cluster")
    if OWNER_BINDING_RE.search(all_):
        return hit("access.admin", "H10.admin_policy", "grants owner rights on {target}")
    if CLUSTER_ADMIN_RE.search(all_):
        return hit("access.admin", "H10.admin_policy", "grants full administrator rights on the cluster")
    return None
