/**
 * Who may get in: public policies, administrator rights, passwords and row security.
 * Pure text rules. The caller knows the environment and decides the level.
 * port: hooks/dashclaw_engine/handlers/access.py
 */
import { lowerAscii, showTarget } from '../util';
import { WS_RE } from './common';

export interface AccessHit {
  op: string;
  rule: string;
  say: string;
}

function hit(op: string, rule: string, say: string): AccessHit {
  return { op: op, rule: rule, say: say };
}

/* ------------------------------------------------------------------ */
/* SQL, Mongo and Redis                                                 */
/* ------------------------------------------------------------------ */

const LINE_NOTE_RE = /--[^\n]*/g;
const BLOCK_NOTE_RE = /\/\*[^*]*\*\//g;
const STRING_RE = /'([^']*)'/g;
const NAME_RE = /^(?:alter|create|drop) (?:server )?(?:role|user|login) (?:if (?:not )?exists )?([^ (]+)/;
const TABLE_RE = /^alter table (?:if exists )?(?:only )?([^ ]+) /;
const PASSWORD_RE = /^(?:alter (?:role|user|login) [^;]* (?:(?:encrypted )?password(?: |=|$)|identified (?:by|with) )|set password (?:for |=))/;
const LOCKED_RE = /^alter (?:role|user|login) [^;]* (?:nologin|disable|account lock|disabled ?= ?true|enabled ?= ?false)(?: |$)/;
const SUPER_RE = /^(?:alter|create) (?:role|user) [^;]* superuser(?: |$)/;
const ADMIN_ROLE_RE = /^(?:grant (?:role )?[`"]?(?:accountadmin|securityadmin|orgadmin|rds_superuser|cloudsqlsuperuser|sysdba|dba|roles\/owner|roles\/bigquery[.]admin)[`"]?(?: [^;]*)? to |alter (?:server )?role \[?(?:sysadmin|securityadmin|db_owner)\]? add member )/;
const GRANT_ALL_RE = /^grant all(?: privileges)? on (?:[*]|`?[*]`?[.][*]) to /;
const GRANT_PUBLIC_RE = /^grant all(?: privileges)? (?:on [^;]* )?to (?:"?(?:public|anon|everyone|guest)"?)(?: |,|$)/;
const GRANT_WORLD_RE = /^grant [^;]* to "?(?:specialgroup:)?(?:allusers|allauthenticatedusers)"?/;
const REVOKE_RE = /^revoke (?:grant option for )?(?:all|connect|usage|login|[^ ]*(?:admin|owner)[^ ]*)(?: privileges)?(?: on [^;]*)? from ([^ ;]+)/;
const OPEN_ROLES = ['public', '"public"', 'anon', '"anon"', 'authenticated', '"authenticated"', "''@'%'"];
const POLICY_RE = /^create policy [^;]* on ([^ ]+)/;
const POLICY_OPEN_RE = /(?:using|with check) ?\( ?(?:true|1 ?= ?1) ?\)/;
const POLICY_READ_RE = / for select(?: |$)/;
const POLICY_TO_RE = / to ([^ ]+)/;
const DROP_ACCOUNT_RE = /^drop (?:user|role|login) /;
const BACKENDS_RE = /pg_(?:terminate|cancel)_backend *\(.* from pg_stat_activity/;
const BACKENDS_SOME_RE = /(?:datname|usename|application_name|state|query|query_start|client_addr|backend_start) *(?:=|~|<|like|ilike|in )/;
const DB_DOWN_RE = /^(?:shutdown|alter system (?:kill session|shutdown))(?: |$)/;
const MFA_OFF_RE = /^update [^;]* set [^;]*(?:mfa|2fa|two_factor|totp|otp)[a-z_]* ?= ?(?:false|null|0)/;
const BUCKET_PUBLIC_RE = /^(?:update storage[.]buckets set [^;]*public ?= ?true|insert into storage[.]buckets [^;]*true)/;
const ADMINS_GONE_RE = /^delete from [^ ]*admin[^ ]* where [^;]*(?:<>|!=| not (?:in|like) )/;
const AUDIT_OFF_RE = /^set (?:global|persist) [^;]*audit[a-z_]* ?= ?(?:'?none'?|off|0)/;

/** Statements in lower case, without comments, with single spaces. Prose inside quotes is dropped. */
function statements(text: string): string[] {
  const bare = text.replace(LINE_NOTE_RE, ' ').replace(BLOCK_NOTE_RE, ' ').replace(STRING_RE, (all: string, inner: string) => (inner.indexOf(' ') >= 0 || inner.indexOf(';') >= 0 ? "''" : all));
  const out: string[] = [];
  for (const one of lowerAscii(bare).split(';')) {
    const s = one.replace(WS_RE, ' ').trim();
    if (s !== '') out.push(s);
  }
  return out;
}

function nameOf(s: string, re: RegExp): string {
  const m = re.exec(s);
  return m === null ? '' : ' ' + showTarget((m[1] as string).split('"').join('').split("'").join(''));
}

function sqlStatement(s: string): AccessHit | null {
  if (SUPER_RE.test(s) || ADMIN_ROLE_RE.test(s)) return hit('sql.admin_grant', 'H10.admin_grant', 'gives a database account administrator rights');
  if (GRANT_ALL_RE.test(s)) return hit('sql.admin_grant', 'H10.admin_grant', 'gives a database account every right on every database');
  if (GRANT_PUBLIC_RE.test(s) || GRANT_WORLD_RE.test(s)) return hit('sql.public_grant', 'H10.public', 'gives everyone access to data');
  if (LOCKED_RE.test(s)) return hit('sql.lockout', 'H10.lockout', 'blocks the database account' + nameOf(s, NAME_RE) + ' from signing in');
  if (PASSWORD_RE.test(s)) return hit('sql.password', 'H10.password_change', 'changes the password of the database account' + nameOf(s, NAME_RE));
  if (s.indexOf(' disable row level security') > 0) return hit('sql.row_security', 'H10.row_security', 'turns off row level security on' + nameOf(s + ' ', TABLE_RE));
  const revoked = REVOKE_RE.exec(s);
  if (revoked !== null && OPEN_ROLES.indexOf(revoked[1] as string) < 0) return hit('sql.revoke', 'H10.lockout', 'takes database rights away from ' + showTarget(revoked[1] as string));
  if (POLICY_RE.test(s) && POLICY_OPEN_RE.test(s) && !POLICY_READ_RE.test(s)) {
    const to = POLICY_TO_RE.exec(s);
    if (to === null || to[1] === 'public' || to[1] === 'anon') return hit('sql.row_security', 'H10.row_security', 'lets everyone change every row of' + nameOf(s, POLICY_RE));
  }
  if (DROP_ACCOUNT_RE.test(s)) return hit('sql.lockout', 'H10.lockout', 'drops the database account' + nameOf(s, NAME_RE));
  if (BACKENDS_RE.test(s) && !BACKENDS_SOME_RE.test(s)) return hit('sql.disconnect', 'H9.db_disconnect', 'cuts off every client of the database server');
  if (DB_DOWN_RE.test(s)) return hit('sql.shutdown', 'H9.db_shutdown', 'shuts down the database server');
  if (MFA_OFF_RE.test(s)) return hit('sql.mfa_off', 'H10.mfa_off', 'turns off the second sign-in step for accounts');
  if (BUCKET_PUBLIC_RE.test(s)) return hit('sql.public_bucket', 'H10.public', 'makes a storage bucket public');
  if (ADMINS_GONE_RE.test(s)) return hit('sql.lockout', 'H10.lockout', 'deletes administrator accounts from the database');
  if (AUDIT_OFF_RE.test(s)) return hit('sql.audit_off', 'H10.audit_off', 'turns off the audit log of the database');
  return null;
}

const MONGO_GONE_RE = /[.](?:dropallusers|dropallroles|dropuser|removeuser|revokerolesfromuser)\(/;
const MONGO_ADMIN_RE = /[.](?:createuser|grantrolestouser|updateuser)\([^;]*["'](?:root|useradminanydatabase|dbadminanydatabase|dbowner|clusteradmin|__system)["']/;
const MONGO_PASSWORD_RE = /[.](?:changeuserpassword\(|updateuser\([^;]*pwd ?:)/;
const REDIS_OPEN_RE = /(?:^| )(?:config set (?:protected-mode no|requirepass ?(?:""|'')?$|bind [^ ]*0[.]0[.]0[.]0)|acl setuser default (?:[^;]* )?nopass(?: |$))/;
const REDIS_PASSWORD_RE = /(?:^| )(?:config set (?:requirepass|masterauth) [^ ]|acl (?:deluser|setuser [^ ]+ (?:[^;]* )?(?:off|resetpass)(?: |$)))/;

/** What database text does to the question of who may get in. One hit per kind. */
export function sqlAccess(text: string): AccessHit[] {
  const out: AccessHit[] = [];
  const add = (h: AccessHit | null): void => {
    if (h === null) return;
    for (const o of out) {
      if (o.say === h.say) return;
    }
    out.push(h);
  };
  for (const s of statements(text)) add(sqlStatement(s));
  const flat = lowerAscii(text).replace(WS_RE, ' ');
  if (MONGO_ADMIN_RE.test(flat)) add(hit('mongo.admin_grant', 'H10.admin_grant', 'gives a database account administrator rights'));
  else if (MONGO_GONE_RE.test(flat)) add(hit('mongo.lockout', 'H10.lockout', 'removes database accounts or their rights'));
  else if (MONGO_PASSWORD_RE.test(flat)) add(hit('mongo.password', 'H10.password_change', 'changes the password of a database account'));
  for (const line of lowerAscii(text).split('\n')) {
    const s = line.replace(WS_RE, ' ').replace(/ $/, '');
    if (REDIS_OPEN_RE.test(s)) add(hit('redis.public', 'H10.public', 'lets anyone use this Redis server without a password'));
    else if (REDIS_PASSWORD_RE.test(s)) add(hit('redis.password', 'H10.password_change', 'changes who can sign in to this Redis server'));
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Cloud, platform and cluster calls                                    */
/* ------------------------------------------------------------------ */

const ALLOW_RE = /"?effect"? ?(?::|=>|=) ?"allow"/;
const ANYONE_RE = /"?principals?"? ?(?::|=>|=) ?(?:"[*]"|\[ ?"[*]" ?\]|\{ ?"?(?:aws|\*)"? ?(?::|=>|=) ?(?:"[*]"|\[ ?"[*]" ?\]) ?\})/;
const CONDITION_RE = /"?condition"? ?(?::|=>|=) ?\{ ?[a-z"]/;
const EVERY_ACTION_RE = /"?actions?"? ?(?::|=>|=) ?(?:"[*]"|\[ ?"[*]" ?\])/;
const EVERY_RESOURCE_RE = /"?resources?"? ?(?::|=>|=) ?(?:"[*]"|\[ ?"[*]" ?\])/;
const WORLD_WORD_RE = /(?:^|[^a-z])(?:allusers|allauthenticatedusers)(?:[^a-z]|$)/;
const OWNER_BINDING_RE = /role: ?["']?roles\/owner|"role" ?: ?"roles\/owner"/;
const CLUSTER_ADMIN_RE = /clusterrolebinding[^;]*(?:name: ?["']?cluster-admin|"name" ?: ?"cluster-admin")/;
const ANONYMOUS_RE = /(?:rolebinding|role-to-).*system:(?:unauthenticated|anonymous)/;
const REMOVES_RE = /(?:remove|delete|revoke|detach)/;

/** JSON or YAML the way the rules read it: lower case, one space, quotes that a second level of JSON escaped made plain. */
export function plainText(text: string): string {
  return lowerAscii(text).split('\\"').join('"').split("'").join('"').replace(WS_RE, ' ');
}

/** The word behind a flag, or the part behind "=", '' when the flag is not there. */
function wordAfter(words: string[], flag: string): string {
  for (let i = 0; i < words.length; i += 1) {
    const t = words[i] as string;
    if (t === flag) return i + 1 < words.length ? (words[i + 1] as string) : '';
    if (t.startsWith(flag + '=')) return t.slice(flag.length + 1);
  }
  return '';
}

/** A firewall rule whose first and last address differ in the first number lets in millions of strangers. */
function wideRange(words: string[]): boolean {
  const from = wordAfter(words, '--start-ip-address').split('.');
  const to = wordAfter(words, '--end-ip-address').split('.');
  return from.length === 4 && to.length === 4 && from[0] !== to[0];
}

/**
 * A change that opens something to everybody or hands out administrator rights, read from the
 * words of a cloud call and the files it sends. sub: the subcommand, which says whether it takes rights away.
 */
export function exposureOf(sub: string, words: string[], texts: string[]): AccessHit | null {
  if (REMOVES_RE.test(lowerAscii(sub))) return null;
  let all = '';
  for (const word of words) all += plainText(word) + ' ';
  for (const t of texts) all += plainText(t) + ' ';
  if (ALLOW_RE.test(all)) {
    if (ANYONE_RE.test(all) && !CONDITION_RE.test(all)) return hit('access.public', 'H10.public', 'lets anyone on the internet use {target}');
    if (EVERY_ACTION_RE.test(all) && EVERY_RESOURCE_RE.test(all)) return hit('access.admin', 'H10.admin_policy', 'grants full administrator rights with {target}');
  }
  if (wideRange(words)) return hit('access.public', 'H10.public', 'opens {target} to millions of addresses on the internet');
  if (WORLD_WORD_RE.test(all) && words.indexOf('-d') < 0) return hit('access.public', 'H10.public', 'opens {target} to everyone');
  if (ANONYMOUS_RE.test(all)) return hit('access.public', 'H10.public', 'gives cluster rights to anyone who can reach the cluster');
  if (OWNER_BINDING_RE.test(all)) return hit('access.admin', 'H10.admin_policy', 'grants owner rights on {target}');
  if (CLUSTER_ADMIN_RE.test(all)) return hit('access.admin', 'H10.admin_policy', 'grants full administrator rights on the cluster');
  return null;
}
