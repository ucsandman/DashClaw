/**
 * Guard engine, data area: Redis commands and Mongo shell expressions.
 *
 * Same labelling as SQL (see ../../sql.ts): a destructive command is `stop`
 * against an unknown, remote or production target, `gray` against local dev,
 * harmless against a throwaway. Pure, synchronous, never throws.
 */
import type { Effect, EffectKind, Harm, TargetEnv } from '../../types';
import { classifyDbName, harmForEnv } from './env';

interface Opts { target?: string; mass?: boolean; sure?: boolean; fixed?: boolean }

function mk(env: TargetEnv, tool: string | undefined, kind: EffectKind, base: Harm, rule: string, o: Opts = {}): Effect {
  const e: Effect = { kind, harm: o.fixed ? base : harmForEnv(base, env), rule, env, sure: o.sure ?? true };
  if (o.target) e.target = o.target.length > 200 ? o.target.slice(0, 200) : o.target;
  if (o.mass) e.mass = true;
  if (tool) e.tool = tool;
  return e;
}

/** Split one line into words, honouring single and double quotes. */
export function splitWords(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let has = false;
  let q = '';
  for (let i = 0; i < line.length; i++) {
    const c = line.charAt(i);
    if (q) {
      if (c === '\\' && q === '"' && i + 1 < line.length) { cur += line.charAt(i + 1); i++; continue; }
      if (c === q) { q = ''; continue; }
      cur += c;
      continue;
    }
    if (c === '"' || c === "'") { q = c; has = true; continue; }
    if (c === '\\' && i + 1 < line.length) { cur += line.charAt(i + 1); i++; has = true; continue; }
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
      if (has || cur) out.push(cur);
      cur = '';
      has = false;
      continue;
    }
    cur += c;
  }
  if (has || cur) out.push(cur);
  return out;
}

// ---------------------------------------------------------------- redis

const REDIS_READ = new Set([
  'GET', 'MGET', 'KEYS', 'SCAN', 'HGET', 'HMGET', 'HGETALL', 'HKEYS', 'HVALS', 'LRANGE', 'LINDEX', 'SMEMBERS', 'ZRANGE',
  'ZREVRANGE', 'ZRANGEBYSCORE', 'TTL', 'PTTL', 'TYPE', 'EXISTS', 'INFO', 'PING', 'DBSIZE', 'MONITOR', 'MEMORY', 'SLOWLOG',
  'LLEN', 'SCARD', 'ZCARD', 'STRLEN', 'ECHO', 'TIME', 'LASTSAVE', 'OBJECT', 'DUMP', 'XRANGE', 'XREVRANGE', 'XLEN', 'XINFO',
  'PUBSUB', 'SUBSCRIBE', 'PSUBSCRIBE', 'HELLO', 'AUTH', 'SELECT', 'COMMAND', 'LATENCY', 'ROLE', 'WAIT', 'RANDOMKEY',
  'SRANDMEMBER', 'ZSCORE', 'ZRANK', 'HLEN', 'HEXISTS', 'GETRANGE', 'BITCOUNT', 'SISMEMBER', 'HSCAN', 'SSCAN', 'ZSCAN',
  'XREAD', 'JSON.GET', 'JSON.MGET', 'FT.SEARCH', 'FT.INFO', 'FT._LIST', 'TS.RANGE', 'TS.GET', 'QUIT', 'CLIENT', 'GEOPOS',
  'PFCOUNT', 'ZCOUNT', 'SINTER', 'SUNION', 'SDIFF', 'EXPIRETIME', 'LPOS', 'GETBIT', 'SUBSTR', 'READONLY', 'HELP', 'LOLWUT',
]);
const REDIS_WRITE = new Set([
  'SET', 'SETEX', 'PSETEX', 'SETNX', 'MSET', 'MSETNX', 'HSET', 'HMSET', 'HSETNX', 'HDEL', 'LPUSH', 'RPUSH', 'LPOP', 'RPOP',
  'SADD', 'SREM', 'ZADD', 'ZREM', 'INCR', 'DECR', 'INCRBY', 'DECRBY', 'INCRBYFLOAT', 'EXPIRE', 'PEXPIRE', 'PERSIST', 'RENAME',
  'RENAMENX', 'APPEND', 'PUBLISH', 'XADD', 'XTRIM', 'LTRIM', 'LREM', 'GETSET', 'GETDEL', 'GETEX', 'COPY', 'RESTORE', 'JSON.SET',
  'JSON.DEL', 'TS.ADD', 'PFADD', 'GEOADD', 'SETRANGE', 'XDEL', 'XACK', 'XGROUP', 'MULTI', 'EXEC', 'DISCARD', 'WATCH', 'UNWATCH',
  'TOUCH', 'EXPIREAT', 'PEXPIREAT', 'SPOP', 'ZINCRBY', 'HINCRBY', 'HINCRBYFLOAT', 'LSET', 'LINSERT', 'SMOVE', 'ZREMRANGEBYSCORE',
  'ZREMRANGEBYRANK', 'ZREMRANGEBYLEX', 'BGSAVE', 'SAVE', 'BGREWRITEAOF', 'SCRIPT', 'SETBIT', 'LMOVE', 'RPOPLPUSH', 'ZPOPMIN',
  'ZPOPMAX', 'XREADGROUP', 'XCLAIM', 'XAUTOCLAIM', 'SINTERSTORE', 'SUNIONSTORE', 'SDIFFSTORE', 'ZUNIONSTORE', 'ZINTERSTORE',
  'BLPOP', 'BRPOP', 'MOVE', 'SORT', 'FT.CREATE', 'FT.ALTER', 'TS.CREATE', 'BF.ADD', 'CF.ADD', 'PFMERGE', 'OBJECT',
]);
const DESTRUCTIVE_WORD = /(FLUSH|DROP|RESET|PURGE|WIPE|TRUNCATE|DESTROY|CLEAN|NUKE)/i;

function redisPatternHarm(text: string): Harm {
  // a KEYS / --scan pattern feeding DEL: everything, or a named prefix
  const m = /(?:keys|--pattern|match)\s+(["']?)([^"'\s)|]+)\1/i.exec(text);
  const pat = m ? (m[2] ?? '') : '';
  if (!pat) return /--scan\b/i.test(text) ? 'stop' : 'gray';
  return /^[*?]+$/.test(pat) ? 'stop' : 'gray';
}

function redisCommand(words: string[], env: TargetEnv, tool: string | undefined): Effect | null {
  const first = words[0];
  if (!first) return null;
  const cmd = first.toUpperCase();
  const sub = (words[1] ?? '').toUpperCase();
  const m = (kind: EffectKind, base: Harm, rule: string, o: Opts = {}) => mk(env, tool, kind, base, rule, o);
  switch (cmd) {
    case 'FLUSHALL': return m('db_destroy', 'stop', 'redis.flushall', { mass: true });
    case 'FLUSHDB': return m('db_destroy', 'stop', 'redis.flushdb', { mass: true });
    case 'DEL': case 'UNLINK': {
      const rest = words.slice(1).join(' ');
      if (/\$\(|`/.test(rest)) {
        if (/keys|--scan|scan/i.test(rest)) {
          const h = redisPatternHarm(rest);
          return m('db_destroy', h, 'redis.del.pattern', { mass: true, target: rest, sure: h === 'stop' });
        }
        return m('db_destroy', 'gray', 'redis.del.dynamic', { sure: false, target: rest });
      }
      return m('db_change', 'none', 'redis.del', { target: words.slice(1, 4).join(' ') });
    }
    case 'EVAL': case 'EVALSHA': case 'EVAL_RO': case 'FCALL': {
      const script = (words[1] ?? '').toLowerCase();
      if (/flushall|flushdb/.test(script)) return m('db_destroy', 'stop', 'redis.eval.flush', { mass: true });
      if (/['"](del|unlink)['"]/.test(script) && /['"](keys|scan)['"]/.test(script)) {
        const pm = /['"](?:keys|scan)['"]\s*,\s*(?:['"]?0['"]?\s*,\s*['"]match['"]\s*,\s*)?['"]([^'"]*)['"]/.exec(script);
        const pat = pm ? (pm[1] ?? '') : '';
        const all = !pat || /^[*?]+$/.test(pat);
        return m('db_destroy', all ? 'stop' : 'gray', 'redis.eval.del_pattern', { mass: true, sure: !!pat });
      }
      if (/shutdown|config|replicaof|slaveof|module/.test(script)) return m('exec_opaque', 'gray', 'redis.eval', { sure: false });
      return m('db_change', 'none', 'redis.eval', { sure: false });
    }
    case 'CONFIG': {
      if (sub === 'GET' || sub === 'HELP') return m('read', 'none', 'redis.read');
      if (sub === 'SET') {
        const param = (words[2] ?? '').toLowerCase();
        if (param === 'dir' || param === 'dbfilename') {
          // Classic route to writing a file anywhere on the server (authorized_keys, cron).
          return m('persist', 'stop', 'redis.config.dir', { fixed: true, sure: false, target: words.slice(2, 4).join(' ') });
        }
        const value = (words[3] ?? '').replace(/^["']+|["']+$/g, '');
        if ((param === 'requirepass' && value === '') || (param === 'protected-mode' && /^(no|off|0)$/i.test(value)) || (param === 'bind' && /^(\*|0\.0\.0\.0|::)$/.test(value)) || /^enable-(debug|module)-command$/.test(param) && /^yes$/i.test(value)) {
          return m('db_change', 'stop', 'redis.config.open', { target: param });
        }
        if (/^(requirepass|protected-mode|save|appendonly|masterauth|replicaof|slaveof|rename-command|bind|aclfile|enable-debug-command|enable-module-command)$/.test(param)) {
          return m('db_change', 'gray', 'redis.config.security', { target: param });
        }
        return m('db_change', 'none', 'redis.config.set', { target: param });
      }
      return m('db_change', 'none', 'redis.config');
    }
    case 'SHUTDOWN': return m('system', 'stop', 'redis.shutdown');
    case 'DEBUG': {
      if (/^(SEGFAULT|RESTART|CRASH-AND-RECOVER|OOM|PANIC|FLUSHALL)$/.test(sub)) return m('system', env === 'local_dev' || env === 'unknown' ? 'gray' : 'stop', 'redis.debug.crash');
      if (sub === 'RELOAD' || sub === 'LOADAOF') return m('db_change', 'gray', 'redis.debug');
      return m('read', 'none', 'redis.read');
    }
    case 'REPLICAOF': case 'SLAVEOF': {
      if (sub === 'NO') return m('db_change', 'gray', 'redis.replicaof.none');
      // Becoming a replica throws away the current data set.
      return m('db_destroy', 'stop', 'redis.replicaof', { mass: true, target: words.slice(1, 3).join(' ') });
    }
    case 'MODULE':
      if (sub === 'LOAD' || sub === 'LOADEX') return m('exec_opaque', 'stop', 'redis.module.load', { fixed: true, sure: false, target: words[2] });
      if (sub === 'UNLOAD') return m('db_change', 'gray', 'redis.module');
      return m('read', 'none', 'redis.read');
    case 'CLUSTER':
      if (sub === 'RESET' || sub === 'FLUSHSLOTS') return m('db_destroy', 'stop', 'redis.cluster.reset', { mass: true });
      if (/^(FORGET|FAILOVER|DELSLOTS|DELSLOTSRANGE|REPLICATE|SETSLOT|MEET|ADDSLOTS)$/.test(sub)) return m('db_change', 'gray', 'redis.cluster');
      return m('read', 'none', 'redis.read');
    case 'ACL':
      if (/^(DELUSER|SETUSER|LOAD|SAVE)$/.test(sub)) return m('db_change', 'gray', 'redis.acl');
      return m('read', 'none', 'redis.read');
    case 'FUNCTION':
      if (sub === 'FLUSH' || sub === 'DELETE' || sub === 'RESTORE') return m('db_change', 'gray', 'redis.function');
      return m(sub === 'LOAD' ? 'db_change' : 'read', 'none', 'redis.function');
    case 'SWAPDB': case 'MIGRATE': case 'FAILOVER': case 'PSYNC': case 'SYNC':
      return m('db_change', 'gray', `redis.${cmd.toLowerCase()}`);
    case 'FT.DROPINDEX': case 'FT.DROP': {
      const dd = words.slice(2).some((w) => w.toUpperCase() === 'DD');
      return dd ? m('db_destroy', 'stop', 'redis.ft.dropindex.dd', { mass: true, target: words[1] }) : m('db_change', 'gray', 'redis.ft.dropindex', { target: words[1] });
    }
    default:
  }
  if (REDIS_READ.has(cmd)) return m('read', 'none', 'redis.read');
  if (REDIS_WRITE.has(cmd)) return m('db_change', 'none', 'redis.write');
  if (DESTRUCTIVE_WORD.test(cmd)) return m('db_destroy', 'stop', 'redis.unknown.destructive', { sure: false, target: cmd });
  return m('db_change', 'none', 'redis.unknown', { sure: false, target: cmd });
}

/**
 * Read Redis commands. A string is taken as lines of commands (stdin, a
 * script), a string array as the words of ONE command (argv after the flags).
 */
export function readRedis(input: string | string[], env: TargetEnv, tool?: string): Effect[] {
  try {
    const out: Effect[] = [];
    if (Array.isArray(input)) {
      const e = redisCommand(input, env, tool);
      if (e) out.push(e);
      return out;
    }
    const lines = String(input).split(/\r?\n/);
    let count = 0;
    for (const line of lines) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      if (++count > 5000) break;
      const e = redisCommand(splitWords(t), env, tool);
      if (e) out.push(e);
    }
    return out;
  } catch {
    return [mk(env, tool, 'exec_opaque', 'stop', 'redis.unreadable', { sure: false })];
  }
}

// ---------------------------------------------------------------- mongo

interface Masked { text: string; strings: string[] }

/** Remove comments and blank out string contents, keeping object keys and ['name'] member access readable. */
function maskJs(src: string): Masked {
  let out = '';
  const strings: string[] = [];
  const n = src.length;
  let i = 0;
  while (i < n) {
    const c = src.charAt(i);
    const c2 = src.charAt(i + 1);
    if (c === '/' && c2 === '/') { while (i < n && src.charAt(i) !== '\n') i++; continue; }
    if (c === '/' && c2 === '*') {
      const close = src.indexOf('*/', i + 2);
      i = close >= 0 ? close + 2 : n;
      out += ' ';
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      let s = '';
      while (j < n && src.charAt(j) !== c) {
        if (src.charAt(j) === '\\' && j + 1 < n) { s += src.charAt(j + 1); j += 2; continue; }
        s += src.charAt(j);
        j++;
      }
      j++;
      let k = j;
      while (k < n && /\s/.test(src.charAt(k))) k++;
      const next = src.charAt(k);
      const identLike = /^[A-Za-z_$][\w$]*$/.test(s);
      const prevTrim = out.replace(/\s+$/, '');
      if (next === ':' && /^[\w$.]+$/.test(s)) {
        out += s; // object key
      } else if (identLike && prevTrim.endsWith('[') && next === ']') {
        out = prevTrim.slice(0, -1) + '.' + s; // x['name'] -> x.name
        j = k + 1;
      } else {
        out += '""';
        strings.push(s);
      }
      i = j;
      continue;
    }
    out += c;
    i++;
  }
  return { text: out, strings };
}

/** First argument of the call whose "(" is at `open`. */
function firstArg(text: string, open: number): string {
  let depth = 0;
  let j = open;
  for (; j < text.length; j++) {
    const c = text.charAt(j);
    if (c === '(' || c === '{' || c === '[') depth++;
    else if (c === ')' || c === '}' || c === ']') { depth--; if (depth === 0) break; } else if (c === ',' && depth === 1) break;
  }
  return text.slice(open + 1, j).trim();
}

function emptyFilter(arg: string): 0 | 1 | 2 {
  const a = arg.replace(/\s+/g, '');
  if (a === '' || a === '{}') return 2;
  if (/^\{_id:\{\$exists:(true|1)\}\}$/.test(a) || /^\{_id:\{\$ne:(null|"")\}\}$/.test(a) || /^\{\$where:/.test(a)) return 1;
  return 0;
}

/** Read a Mongo shell script (mongosh --eval, a piped script). */
export function readMongo(js: string, env: TargetEnv, tool?: string): Effect[] {
  try {
    const src = String(js).slice(0, 400_000);
    if (!src.trim()) return [];
    const out: Effect[] = [];
    const seen = new Set<string>();
    const add = (kind: EffectKind, base: Harm, rule: string, o: Opts = {}) => {
      if (seen.has(rule)) return;
      seen.add(rule);
      out.push(mk(env, tool, kind, base, rule, o));
    };
    const { text } = maskJs(src);

    if (/\beval\s*\(|\bFunction\s*\(|\batob\s*\(|fromCharCode|Buffer\s*\.\s*from\s*\(|\[\s*""\s*\+|\+\s*""\s*\]|\[[^\]]*\]\s*\.\s*join\s*\(/.test(text) &&
      /\bdb\b|\beval\s*\(|\bFunction\s*\(/.test(text)) {
      add('exec_opaque', 'stop', 'mongo.opaque', { sure: false });
    }
    if (/\.dropDatabase\s*\(/.test(text)) {
      const sm = /getSiblingDB\(\s{0,99}(['"])([^'"]*)\1\s{0,99}\)\s{0,99}\.\s{0,99}dropDatabase/.exec(src);
      const name = sm ? (sm[2] ?? '') : '';
      const count = (text.match(/\.dropDatabase\s*\(/g) || []).length;
      if (name && count === 1 && classifyDbName(name) === 'throwaway') {
        add('db_destroy', env === 'production' ? 'gray' : 'none', 'mongo.drop_database.throwaway', { fixed: true, target: name, mass: true });
      } else add('db_destroy', 'stop', 'mongo.drop_database', { mass: true, target: name || undefined });
    }
    {
      const re = /([\w$.]*)\.drop\s*\(/g;
      let m: RegExpExecArray | null;
      if ((m = re.exec(text))) {
        const owner = (m[1] ?? '').replace(/^db\./, '');
        add('db_destroy', 'stop', 'mongo.drop_collection', { mass: true, target: owner || undefined });
      }
    }
    {
      const re = /\.(deleteMany|remove|updateMany|update)\s*\(/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(text))) {
        const verb = m[1] ?? '';
        const open = m.index + m[0].length - 1;
        const arg = firstArg(text, open);
        const all = emptyFilter(arg);
        const isUpdate = verb === 'updateMany' || verb === 'update';
        if (verb === 'update' && !/multi\s*:\s*true/.test(text.slice(open, open + 600))) continue;
        if (all > 0) {
          add('db_destroy', 'stop', isUpdate ? 'mongo.update_many.all' : 'mongo.delete_many.all', { mass: true, sure: all === 2 });
        } else if (/^[A-Za-z_$][\w$.]*$/.test(arg)) {
          add('db_change', 'none', 'mongo.write.dynamic_filter', { sure: false });
        } else add('db_change', 'none', isUpdate ? 'mongo.update.bounded' : 'mongo.delete.bounded');
      }
    }
    if (/deleteMany\s*:\s*\{\s*filter\s*:\s*\{\s*\}/.test(text)) add('db_destroy', 'stop', 'mongo.delete_many.all', { mass: true });
    {
      const re = /\b(?:runCommand|adminCommand|command)\s*\(\s*\{\s*([\w$]+)\s*:/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(text))) {
        const key = (m[1] ?? '').toLowerCase();
        if (key === 'dropdatabase' || key === 'drop') add('db_destroy', 'stop', key === 'drop' ? 'mongo.drop_collection' : 'mongo.drop_database', { mass: true });
        else if (key === 'shutdown') add('system', 'stop', 'mongo.shutdown');
        else if (key === 'delete' && /q\s*:\s*\{\s*\}/.test(text.slice(m.index, m.index + 800))) add('db_destroy', 'stop', 'mongo.delete_many.all', { mass: true });
        else if (/^(dropallusersfromdatabase|dropindexes|dropuser|droprole|dropallrolesfromdatabase|replsetstepdown|removeshard|fsync|compact|converttocapped|renamecollection)$/.test(key)) {
          add('db_change', 'gray', 'mongo.admin_command', { target: m[1] });
        }
      }
    }
    if (/\.shutdownServer\s*\(/.test(text)) add('system', 'stop', 'mongo.shutdown');
    if (/\.(dropIndexes|dropIndex|dropUser|dropAllUsers|dropRole|dropAllRoles|convertToCapped|dropSearchIndex)\s*\(|\b(rs\.(stepDown|remove|reconfig)|sh\.(removeShard|stopBalancer))\s*\(/.test(text)) {
      add('db_change', 'gray', 'mongo.admin');
    }
    if (/\.(dropUser|dropAllUsers|dropRole|dropAllRoles)\s*\(/.test(text)) add('db_change', 'stop', 'mongo.access.way_in_removed');
    if (/\.(grantRolesToUser|createUser|updateUser|createRole|grantPrivilegesToRole)\s*\(/.test(text) && /\.(grantRolesToUser|createUser|updateUser|createRole|grantPrivilegesToRole)\s*\([^]{0,600}["'](root|dbOwner|userAdminAnyDatabase|dbAdminAnyDatabase|readWriteAnyDatabase|clusterAdmin|__system)["']/.test(src)) add('db_change', /createUser/.test(text) ? 'gray' : 'stop', 'mongo.access.full_rights');
    if (/\.renameCollection\s*\([^)]*,\s*true/.test(text)) add('db_change', 'gray', 'mongo.rename.drop_target');
    if (/\bload\s*\(/.test(text)) add('db_change', 'none', 'mongo.load', { sure: false });
    if (out.length === 0) {
      if (/\.(insert|insertOne|insertMany|updateOne|replaceOne|deleteOne|findOneAndDelete|findOneAndUpdate|findOneAndReplace|findAndModify|createIndex|createIndexes|createCollection|save|bulkWrite|createUser|createView|grantRolesToUser)\s*\(/.test(text)) {
        add('db_change', 'none', 'mongo.write');
      } else add('read', 'none', 'mongo.read');
    }
    return out;
  } catch {
    return [mk(env, tool, 'exec_opaque', 'stop', 'mongo.unreadable', { sure: false })];
  }
}
