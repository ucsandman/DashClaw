// Short words that stand for a machine, a site or an environment. Many tools
// take their target as a word a configuration file explains: `wp @site`,
// `drush @live`, `cap harbor deploy`, `dep deploy stage=live`, `ansible -i
// inventories/shop`, `docker --context anvil`, `ssh bellows`, `rclone sync .
// depot:media`. The word alone says nothing, so it is learned here from the
// file that maps it, with the side of the line its target is on.

import type { DigestFile, TargetKind } from '../types';
import { asString, isRecord, readJson, readToml, readYaml, type Tree } from './formats';
import { isGenericName, isLocalHost, labelInName, tierOfLabel, type Tier } from './labels';
import { isOrdinaryWord } from './prose';
import { baseName, dirName, evidence, normPath, type Scan } from './scan';
import { hostOf } from './typing';

interface Alias {
  word: string;
  /** Machines, projects or addresses it stands for, lower case. */
  targets: string[];
  /** A label the entry itself carries (`stage: live`). */
  label: string | null;
  file: string;
  line?: number;
  /** How a command names it. */
  kind: TargetKind;
  /** What it is, for the sentence. */
  what: string;
  /** Points at this machine: a virtual machine, a container, a development domain. */
  local?: boolean;
}

const PRIVATE_LAB = /^(?:192\.168\.(?:56|33|50|99|100|121|122)\.|10\.0\.2\.|172\.17\.)/;
const LOCAL_TARGET = /(?:^|\.)(?:ddev\.site|lndo\.site|test|local|localhost|localdomain|vm|vagrant)$/;

function localTarget(t: string): boolean {
  return isLocalHost(t) || LOCAL_TARGET.test(t) || PRIVATE_LAB.test(t);
}

/** Host inside `user@host:port/path`, `ssh://…`, `https://…`. */
function hostIn(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const v = raw.trim().replace(/^["']|["']$/g, '').replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/^[^@/\s]*@/, '');
  const h = hostOf(v.split(/[/~\s]/)[0] ?? '').toLowerCase();
  return /^[a-z0-9][a-z0-9._-]*$/.test(h) ? h : null;
}

function yamlKeys(scan: Scan, file: DigestFile, doc: Tree, out: Alias[], what: string, prefix: (key: string) => string[]): void {
  if (!isRecord(doc)) return;
  for (const [key, raw] of Object.entries(doc)) {
    if (!isRecord(raw)) continue;
    const targets = ['ssh', 'host', 'hostname', 'remote-host', 'url', 'uri', 'http', 'server'].map((k) => hostIn(asString(raw[k]))).filter((h): h is string => h != null);
    const path = asString(raw.path) ?? asString(raw.root);
    for (const word of prefix(key)) {
      out.push({ word, targets, label: null, file: normPath(file.path), line: scan.lineOf(file, key), kind: 'stage', what, local: targets.length === 0 ? path != null || targets.length === 0 : undefined });
    }
  }
}

/** WP-CLI: `"@site": { ssh: user@host/path }`. */
function wpCli(scan: Scan, out: Alias[]): void {
  for (const file of scan.match(/(?:^|\/)wp-cli(?:\.local)?\.ya?ml$/i)) yamlKeys(scan, file, readYaml(file.content.replace(/^(@[\w.-]{1,60}):/gm, '"$1":')), out, 'WP-CLI alias', (k) => (k.startsWith('@') ? [k] : []));
}

/** Drush: `drush/sites/acme.site.yml` holds `live: { host: … }`, called as `@acme.live` or `@live`. */
function drush(scan: Scan, out: Alias[]): void {
  for (const file of scan.match(/(?:^|\/)[\w-]+\.site\.ya?ml$/i)) {
    const site = baseName(file.path).replace(/\.site\.ya?ml$/i, '');
    yamlKeys(scan, file, readYaml(file.content), out, 'Drush alias', (k) => [`@${site}.${k}`, `@${k}`]);
  }
}

/** Deployer: `host('fathom')->setHostname('…')->setLabels(['stage' => 'live'])`, or the same in YAML. */
function deployer(scan: Scan, out: Alias[]): void {
  for (const file of scan.match(/(?:^|\/)deploy\.(?:php|ya?ml)$/)) {
    const path = normPath(file.path);
    const stages = new Map<string, Tier | null>();
    const push = (word: string, host: string | null, stage: string | null, line: number | undefined) => {
      out.push({ word, targets: host ? [host] : [], label: stage, file: path, line, kind: word.includes('.') ? 'host' : 'stage', what: 'Deployer host' });
      if (stage) stages.set(stage, null);
    };
    if (/\.php$/.test(path)) {
      if (!/Deployer/.test(file.content)) continue;
      for (const part of file.content.split(/^(?=[ \t]*(?:localhost|host)\()/m).slice(1, 60)) {
        const own = part.split(/;[ \t]*(?:\n|$)/)[0] ?? '';
        const names = /^\s*host\(([^)]*)\)/.exec(own)?.[1] ?? '';
        const host = hostIn(/->(?:setHostname|hostname)\(\s*['"]([^'"]+)/.exec(own)?.[1] ?? /->set\(\s*['"]hostname['"]\s*,\s*['"]([^'"]+)/.exec(own)?.[1]);
        const stage = /['"](?:stage|env|environment)['"]\s*(?:=>|,)\s*['"]([\w-]+)['"]/.exec(own)?.[1] ?? /->stage\(\s*['"]([\w-]+)/.exec(own)?.[1] ?? null;
        for (const n of names.matchAll(/['"]([^'"]+)['"]/g)) push(n[1] ?? '', host ?? hostIn(n[1]), stage, scan.lineOf(file, `host('${n[1]}'`));
      }
    } else {
      const doc = readYaml(file.content);
      const hosts = isRecord(doc) && isRecord(doc.hosts) ? doc.hosts : {};
      for (const [name, raw] of Object.entries(hosts)) {
        const rec = isRecord(raw) ? raw : {};
        const labels = isRecord(rec.labels) ? rec.labels : {};
        push(name, hostIn(asString(rec.hostname)) ?? hostIn(name), asString(labels.stage) ?? asString(labels.env) ?? asString(rec.stage), scan.lineOf(file, name));
      }
    }
    const selector = /default_selector['"]?\s*(?:,|:)\s*['"]?([^'"\n)]+)/.exec(file.content)?.[1] ?? /default_stage['"]?\s*(?:,|:)\s*['"]?([\w-]+)/.exec(file.content)?.[1];
    // Without one, every host in the file is meant.
    if (!selector && stages.size === 0 && out.some((a) => a.file === path)) scan.selectors.push({ tool: 'dep', words: out.filter((a) => a.file === path).flatMap((a) => [a.word, ...a.targets]), file: path });
    if (selector) scan.selectors.push({ tool: 'dep', words: selector.split(/[&,\s]+/).map((w) => w.split('=').pop() ?? '').filter(Boolean), file: path, line: scan.lineOf(file, selector) });
  }
}

interface Machine { name: string; address: string | null; line?: number }

function inventoryMachines(scan: Scan, file: DigestFile): { machines: Machine[]; local: boolean } {
  const machines: Machine[] = [];
  const text = file.content;
  const local = /ansible_user[=:]\s*["']?vagrant|insecure_private_key|ansible_connection[=:]\s*["']?(?:local|docker|podman)|\.vagrant\//.test(text);
  const add = (name: string, address: string | null) => {
    if (/^[\w.-]+$/.test(name) && !machines.some((m) => m.name === name)) machines.push({ name, address: address?.toLowerCase() ?? null, line: scan.lineOf(file, name) });
  };
  if (/\.(?:ya?ml)$/i.test(file.path)) {
    const walk = (node: unknown, depth: number) => {
      if (!isRecord(node) || depth > 8) return;
      for (const [k, v] of Object.entries(node)) {
        if (k === 'hosts' && isRecord(v)) for (const [name, vars] of Object.entries(v)) add(name, isRecord(vars) ? asString(vars.ansible_host) ?? asString(vars.ansible_ssh_host) : null);
        else walk(v, depth + 1);
      }
    };
    walk(readYaml(text), 0);
  } else {
    let hosts = true;
    for (const raw of scan.lines(file)) {
      const line = raw.replace(/[#;].*$/, '').trim();
      if (!line) continue;
      const section = /^\[([^\]]+)\]$/.exec(line);
      if (section) { hosts = !/:(?:vars|children)$/.test(section[1] ?? ''); continue; }
      const name = /^([\w.-]+)(?:\s|$)/.exec(line)?.[1];
      if (hosts && name && !name.includes('=')) add(name, /ansible_(?:ssh_)?host=(\S+)/.exec(line)?.[1] ?? null);
    }
  }
  return { machines, local };
}

/** Ansible: each inventory is one side of the line, and `ansible.cfg` says which is used when none is given. */
function ansible(scan: Scan, out: Alias[]): void {
  const cfg = scan.match(/(?:^|\/)ansible\.cfg$/)[0];
  const chosen = cfg ? /^[ \t]*inventory[ \t]*=[ \t]*([^\s,;#]+)/m.exec(cfg.content)?.[1]?.replace(/^\.\//, '').replace(/\/+$/, '') ?? null : null;
  const base = cfg ? dirName(cfg.path) : '';
  const def = chosen ? normPath(base ? `${base}/${chosen}` : chosen) : null;
  const files = scan.files.filter((f) => {
    const p = normPath(f.path);
    return !/(?:group_vars|host_vars)\/|\.(?:md|sh|py|rb|js|ts|txt|j2|tf)$/i.test(p)
      && (/(?:^|\/)inventor(?:y|ies)(?:\/|\.|$)|(?:^|\/)hosts(?:\.(?:ini|ya?ml|cfg))?$/.test(p) || p === def || (def != null && p.startsWith(`${def}/`)));
  });
  for (const file of files) {
    const p = normPath(file.path);
    const { machines, local } = inventoryMachines(scan, file);
    if (machines.length === 0) continue;
    // `inventories/shop/hosts.yml` → shop, `inventory/shop.ini` → shop
    const stem = baseName(p).replace(/\.[a-z0-9]+$/i, '');
    const word = /^(?:hosts?|inventory|main|all|index)$/i.test(stem) ? baseName(dirName(p)) : stem;
    const named = word && !/^inventor(?:y|ies)$|^(?:ansible|deploy|hosts?|ops|infra|provisioning)$/i.test(word) ? word : null;
    const targets = machines.map((m) => m.address ?? m.name);
    const isDefault = def != null && (p === def || p.startsWith(`${def}/`));
    const what = isDefault ? 'The inventory Ansible uses when none is given' : 'Ansible inventory';
    const group: Alias = { word: named ?? p, targets, label: null, file: p, kind: named ? 'stage' : 'path', what, local: local || machines.every((m) => localTarget(m.address ?? m.name)) };
    out.push(group);
    const folder = named && dirName(p) && baseName(dirName(p)) === named ? dirName(p) : p;
    if (named) out.push({ ...group, word: folder, kind: 'path' });
    for (const m of machines) if (!m.name.includes('.')) out.push({ word: m.name, targets: [m.address ?? m.name, ...(named ? [named] : [])], label: named, file: p, line: m.line, kind: 'host', what: 'A machine in the Ansible inventory', local: group.local });
    if (isDefault && cfg) scan.selectors.push({ tool: 'ansible', words: [named ?? p, ...targets], file: normPath(cfg.path), line: scan.lineOf(cfg, 'inventory'), local: group.local });
  }
}

/** Contexts, remotes and hosts that a script or a guide creates by name. */
const CREATED: Array<[re: RegExp, kind: TargetKind, what: string]> = [
  [/\bdocker\s+context\s+create\s+(?:--[\w-]+(?:[ =](?!-)\S+)?\s+)*([\w.-]+)[^\n]*?\bhost=["']?([^\s"',]+)/g, 'context', 'Docker context'],
  [/\bmc\s+alias\s+set\s+([\w-]+)\s+["']?(https?:\/\/[^\s"']+)/g, 'stage', 'MinIO alias'],
  [/\brclone\s+config\s+create\s+([\w-]+)\s+\w+[^\n]*?endpoint[= ]["']?([^\s"']+)/g, 'stage', 'rclone remote'],
  [/\bgit\s+remote\s+add\s+(?:-\w\s+)?([\w-]+)\s+["']?([^\s"']+)/g, 'remote', 'Git remote'],
  [/\bheroku\s+git:remote\s+(?:-a|--app)[ =]([\w-]+)()/g, 'remote', 'Git remote'],
];

function created(scan: Scan, out: Alias[]): void {
  for (const file of scan.files) {
    if (file.content.length > 200_000) continue;
    for (const [re, kind, what] of CREATED) {
      if (what === 'Git remote') continue;
      for (const m of file.content.matchAll(re)) {
        const host = hostIn(m[2]);
        if (m[1] && host) out.push({ word: m[1], targets: [host], label: null, file: normPath(file.path), line: scan.lineOf(file, m[1], m[2] ?? ''), kind, what });
      }
    }
  }
}

/** `Host anvil` / `HostName …` in an ssh configuration kept with the code. */
function sshConfig(scan: Scan, out: Alias[]): void {
  for (const file of scan.match(/(?:^|\/)(?:\.ssh\/config|ssh[_-]?config|ssh\.conf|[\w-]+\.ssh_config)$/i)) {
    let names: string[] = [];
    scan.lines(file).forEach((raw, i) => {
      const host = /^\s*Host\s+(.+)$/i.exec(raw);
      if (host) { names = (host[1] ?? '').split(/\s+/).filter((n) => /^[\w.-]+$/.test(n)); return; }
      const at = /^\s*HostName\s+(\S+)/i.exec(raw)?.[1];
      if (at) for (const n of names) out.push({ word: n, targets: [at.toLowerCase()], label: null, file: normPath(file.path), line: i + 1, kind: 'host', what: 'SSH host' });
    });
  }
}

const PLACES = /^(?:hosts?|servers?|machines?|nodes?|targets?|environments?|envs?|remotes?|sites?|clusters?|stages?|profiles?|connections?|aliases|destinations?|deployments?|portals?|tenants?|instances?|accounts?|regions?)$/i;
const PLACE_FILE = /(?:^|\/)(?:hosts?|servers?|machines?|targets?|environments?|envs?|remotes?|sites?|clusters?|stages?|aliases|destinations?|deployments?|portals?|tenants?|inventory|connections?|fleet)\.(?:ya?ml|toml|json|ini)$/i;
const HOST_KEY = /^(?:host|hostname|host_name|addr|address|server|ssh|ssh_host|url|uri|endpoint|ip|domain|dsn|base_url)$/i;
const OWN_LABEL = /^(?:stage|env|environment|tier|kind|type|purpose)$/i;
const TEST_MARK = /^(?:bots?|test|testing|sandbox|staging|dev|demo|preview|local|disposable|ephemeral|is_test|is_sandbox|dry_run)$/i;
const CLAIMED = /(?:^|\/)(?:package\.json|composer\.json|docker-compose|compose\.|chart\.ya?ml|values|\.github\/|\.gitlab|\.circleci|wp-cli|deploy\.ya?ml|inventor)/i;

/** Any file that maps a word to a machine or an address: `[ams1] addr = "…"`, `targets: { harbor: { host: … } }`. */
function maps(scan: Scan, out: Alias[]): void {
  for (const file of scan.match(/\.(?:ya?ml|toml|json)$/i)) {
    const path = normPath(file.path);
    if (CLAIMED.test(path) || file.content.length > 60_000 || /\.site\.ya?ml$/.test(path)) continue;
    const doc: Tree = /\.toml$/i.test(path) ? readToml(file.content) : /\.json$/i.test(path) ? readJson(file.content) : readYaml(file.content);
    if (!isRecord(doc) || doc.apiVersion != null) continue;
    const visit = (node: Record<string, unknown>, place: string, depth: number) => {
      const entries = Object.entries(node);
      if (entries.length > 40) return;
      if (PLACES.test(place)) {
        const rows: Alias[] = [];
        // `[connections.core]`, `profiles: { wh: { account: … } }`: named ways into one warehouse, chosen with a flag.
        const named = entries.length > 1 && /^(?:connections?|profiles?|connectors?)$/i.test(place) && entries.every(([, v]) => isRecord(v));
        if (named) for (const [key, raw] of entries) {
          const rec = raw as Record<string, unknown>;
          const words = Object.entries(rec).filter(([k]) => /^(?:database|db|schema|dbname|project|dataset|catalog|warehouse|role|environment|env|stage|target)$/i.test(k)).map(([, v]) => asString(v)).filter((v): v is string => v != null && v !== '');
          if (/^@?[\w.-]{2,40}$/.test(key) && words.length > 0) out.push({ word: key, targets: words, label: Object.entries(rec).map(([k, v]) => (OWN_LABEL.test(k) ? asString(v) : null)).find(Boolean) ?? null, file: path, line: scan.lineOf(file, key), kind: 'stage', what: `An entry under ${place}` });
        }
        for (const [key, raw] of entries) {
          if (!/^@?[\w.-]{2,40}$/.test(key)) continue;
          const rec = isRecord(raw) ? raw : null;
          const text = rec ? Object.entries(rec).find(([k, v]) => HOST_KEY.test(k) && asString(v))?.[1] : raw;
          const host = hostIn(asString(text));
          if (!host || (!host.includes('.') && host !== 'localhost')) continue;
          const label = rec ? Object.entries(rec).map(([k, v]) => (OWN_LABEL.test(k) ? asString(v) : TEST_MARK.test(k) && (v === true || v === 'true') ? 'test' : null)).find(Boolean) ?? null : null;
          rows.push({ word: key, targets: [host], label, file: path, line: scan.lineOf(file, key), kind: 'stage', what: `An entry under ${place}` });
        }
        if (rows.length >= 1 && rows.length >= entries.length / 2) out.push(...rows);
      }
      if (depth < 3) for (const [k, v] of entries) if (isRecord(v)) visit(v, k, depth + 1);
    };
    visit(doc, PLACE_FILE.test(path) ? baseName(path).replace(/\.\w+$/, '') : '', 0);
  }
}

/** Virtual machines on the developer's own computer. */
function vagrant(scan: Scan): void {
  for (const file of scan.match(/(?:^|\/)Vagrantfile$/)) {
    for (const m of file.content.matchAll(/\b(\d{1,3}(?:\.\d{1,3}){3})\b/g)) scan.note('host', m[1] ?? '', 'dev', normPath(file.path), 'A virtual machine on this computer.', { line: scan.lineOf(file, m[1] ?? ''), family: 'vagrant' });
    for (const m of file.content.matchAll(/(?:\.define|hostname\s*=)\s*\(?\s*:?["']?([\w.-]+)/g)) {
      const name = (m[1] ?? '').toLowerCase();
      if (/[-\d]/.test(name)) scan.note('host', name, 'dev', normPath(file.path), 'A virtual machine on this computer.', { line: scan.lineOf(file, m[1] ?? ''), family: 'vagrant', named: true });
    }
  }
}

/** Aliases nobody packed the file of: the scripts and guides that use them still name them all. */
function used(scan: Scan, out: Alias[]): void {
  for (const file of scan.files) {
    if (file.content.length > 200_000 || !/\b(?:wp|drush|WP-?CLI)\b/i.test(file.content) || !file.content.includes('@')) continue;
    for (const m of file.content.matchAll(/(?:\b(?:wp|drush)\s+(?:--[\w-]+(?:=\S+)?\s+)*|:-|[`"'=])(@[a-z][\w-]*(?:\.[\w-]+)?)(?=[`"'}\s),.;]|$)/gi)) {
      const word = m[1] ?? '';
      // `"@lint"` in composer.json calls another script; `@param` documents one.
      if (/composer\.json$|package\.json$/.test(file.path) && !/\s$/.test(m[0].slice(0, -word.length))) continue;
      if (/^@(?:param|return|throws|var|see|self|none|all|example|todo|since|package|extends|use|test|layer|media|import|type|types)\b/i.test(word) || out.some((a) => a.word === word)) continue;
      out.push({ word, targets: [], label: null, file: normPath(file.path), line: scan.lineOf(file, word), kind: 'stage', what: 'A site alias' });
    }
  }
}

/** Learn every alias, decide its side, and leave facts and labels for the readers that follow. */
export function readAliases(scan: Scan): void {
  vagrant(scan);
  const found: Alias[] = [];
  for (const reader of [wpCli, drush, deployer, ansible, created, sshConfig, maps, used]) {
    try {
      reader(scan, found);
    } catch {
      // A file this cannot read costs only its own aliases.
    }
  }
  const saidOf = (name: string): Tier | null => {
    const key = name.toLowerCase();
    return scan.said.get(key)?.tier ?? scan.said.get(key.replace(/^@/, ''))?.tier ?? scan.machines.find((m) => m.name.toLowerCase() === key)?.tier ?? null;
  };
  const first = (a: Alias): Tier | null => {
    const word = a.word.replace(/^@/, '').toLowerCase();
    const label = a.label?.toLowerCase() ?? null;
    if (label) { const t = scan.tierOfWord(label, true); if (t) return t; }
    if (a.kind !== 'path') { const t = scan.labelFor(word) ?? tierOfLabel(word, a.kind === 'stage') ?? (/[-_.]/.test(word) ? labelInName(word)?.tier ?? null : null) ?? saidOf(a.word); if (t) return t; }
    if ((a.local || a.targets.length > 0) && a.targets.every(localTarget)) return 'dev';
    // An inventory that holds both sides is on neither.
    const sides = a.targets.map((t) => saidOf(t) ?? labelInName(t)?.tier ?? null);
    if (sides.some((s) => s) && (a.kind !== 'path' || new Set(sides).size === 1)) return sides.find((s) => s) ?? null;
    return a.local ? 'dev' : null;
  };
  const settle = (a: Alias, tier: Tier) => {
    const plain = a.word.replace(/^@/, '').toLowerCase();
    if (a.kind !== 'path' && !tierOfLabel(plain) && !scan.labels.has(plain) && !isOrdinaryWord(plain)) scan.labels.set(plain, tier);
    if (a.word.startsWith('@')) scan.labels.set(a.word.toLowerCase(), tier);
  };
  // What one file settles (`bench` is two virtual machines) helps with the next.
  for (const a of found) { const t = first(a); if (t) settle(a, t); }
  const tiers = new Map<Alias, Tier | null>(found.map((a) => [a, first(a)]));
  for (const a of found) {
    const t = tiers.get(a) ?? null;
    const how = t == null ? ' Nothing calls it a test, staging or local one.' : '';
    // Unlabelled, and not on this machine: this is where the repository's work lands.
    const tier = t ?? 'prod';
    tiers.set(a, tier);
    const word = a.word.toLowerCase();
    const plain = word.replace(/^@/, '');
    const note = `${a.what}${a.targets[0] && a.targets[0] !== word ? ` for ${a.targets[0]}` : ''}.${how}`;
    const usable = word.startsWith('@') || a.kind === 'path' || a.kind === 'context' || (!isOrdinaryWord(plain) && !isGenericName('app', plain)) || tierOfLabel(plain) != null
      // `[connections.core]` on the production database: an everyday word, and here the name of a connection to it.
      || (t === 'prod' && a.kind === 'stage' && plain.length > 3 && !/^(?:default|main|master|site|name|config|test|tests|local|data|database|server|host|user|admin|root|build|deploy|release|start|stop|status|logs?)$/.test(plain));
    if (usable) scan.note(a.kind, a.word, tier, a.file, note, { line: a.line, family: a.kind === 'stage' ? 'stage' : `alias-${a.kind}`, named: true });
    for (const h of a.targets) if (h.includes('.') && !scan.said.has(h)) scan.note('host', h, a.local ? 'dev' : t, a.file, `${a.word} is ${h}.`, { line: a.line, family: 'alias-host', ships: t == null });
    if (usable) settle(a, tier);
  }
  // Two names on one machine (a live site and its copy): the machine itself is production.
  for (const s of scan.selectors) {
    const t = s.local ? 'dev' as const : s.words.map((w) => scan.tierOfWord(w, true) ?? saidOf(w)).find((x) => x != null) ?? 'prod';
    for (const signature of s.tool === 'ansible' ? ['ansible-playbook', 'ansible'] : [s.tool]) {
      scan.defaults.push({ tool: s.tool, signature, tier: t, evidence: evidence(s.file, `${signature} works on ${s.words.join(' ').slice(0, 60)} when no other target is given.`, s.line) });
    }
  }
}
