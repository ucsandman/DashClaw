// Small tolerant readers for the config formats the profile looks at. None of
// them throws: a file that cannot be read yields nothing.

import * as jsYaml from 'js-yaml';

export type Tree = unknown;

export function isRecord(v: unknown): v is Record<string, unknown> {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

export function asArray(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  return v == null ? [] : [v];
}

export function asString(v: unknown): string | null {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return null;
}

/** Walk `a.b.c` through nested records. */
export function dig(tree: Tree, ...path: string[]): unknown {
  let at: unknown = tree;
  for (const key of path) {
    if (!isRecord(at)) return undefined;
    at = at[key];
  }
  return at;
}

// ── YAML ────────────────────────────────────────────────────────────────────

/** Fold `<<: *anchor` merges, which the loader leaves as a literal key. */
function foldMerges(node: unknown, depth = 0): unknown {
  if (depth > 40) return node;
  if (Array.isArray(node)) return node.map((n) => foldMerges(n, depth + 1));
  if (!isRecord(node)) return node;
  const out: Record<string, unknown> = {};
  const merge = node['<<'];
  for (const part of asArray(merge)) {
    const folded = foldMerges(part, depth + 1);
    if (isRecord(folded)) Object.assign(out, folded);
  }
  for (const [k, v] of Object.entries(node)) {
    if (k === '<<') continue;
    out[k] = foldMerges(v, depth + 1);
  }
  return out;
}

/** Make templated YAML (ERB, Helm, Jinja, CloudFormation tags) readable as plain YAML. */
function tameYaml(text: string): string {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  for (const raw of lines) {
    let line = raw;
    // Whole-line template statements carry no data.
    if (/^\s*(?:\{%-?.*-?%\}|\{\{-?\s*(?:if|else|end|range|with|define|template|include)\b.*\}\}|<%[^=].*%>)\s*$/.test(line)) continue;
    // ERB with a default: keep the default (`<%= ENV.fetch("DB_NAME", "harbor_clinic") %>`).
    line = line.replace(/<%=\s*ENV\.fetch\(\s*["'][A-Z0-9_]+["']\s*,\s*["']([^"']*)["']\s*\)\s*%>/g, '$1');
    line = line.replace(/<%=\s*ENV\.fetch\(\s*["'][A-Z0-9_]+["']\s*,\s*([A-Za-z0-9_.-]+)\s*\)\s*%>/g, '$1');
    line = line.replace(/<%=?[^%]*%>/g, '');
    // CloudFormation short tags.
    line = line.replace(/:\s*!(?:Ref|Sub|GetAtt|Join|ImportValue|FindInMap|If|Equals|Select|Split|Not|And|Or|Base64|Cidr|GetAZs)\b\s*/g, ': ');
    line = line.replace(/^(\s*-\s*)!(?:Ref|Sub|GetAtt|Join|ImportValue|FindInMap|If|Equals|Select|Split)\b\s*/, '$1');
    // An unquoted value that starts with a template brace would read as a flow map.
    const m = /^(\s*(?:-\s+)?[A-Za-z0-9_."'-]+\s*:\s*)(\{\{.*)$/.exec(line) ?? /^(\s*-\s+)(\{\{.*)$/.exec(line);
    if (m) line = `${m[1] ?? ''}"${(m[2] ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    out.push(line);
  }
  return out.join('\n');
}

/** Every document of a YAML file; an unreadable file gives []. */
export function readYamlAll(text: string): Tree[] {
  if (!text || text.length > 400_000) return [];
  for (const candidate of [text, tameYaml(text)]) {
    try {
      const docs = jsYaml.loadAll(candidate) as unknown[];
      return docs.filter((d) => d != null).map((d) => foldMerges(d));
    } catch {
      // Try the tamed text next.
    }
  }
  return [];
}

export function readYaml(text: string): Tree {
  return readYamlAll(text)[0] ?? null;
}

// ── JSON (with comments and trailing commas) ────────────────────────────────

export function readJson(text: string): Tree {
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // Fall through to the lenient read.
  }
  let out = '';
  let quote = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? '';
    if (quote) {
      out += ch;
      if (ch === '\\') {
        out += text[i + 1] ?? '';
        i += 1;
      } else if (ch === '"') quote = false;
      continue;
    }
    if (ch === '"') {
      quote = true;
      out += ch;
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      out += '\n';
    } else if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 1;
    } else out += ch;
  }
  try {
    return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1')) as unknown;
  } catch {
    return null;
  }
}

// ── TOML (the subset deploy configs use) ────────────────────────────────────

function tomlValue(raw: string): unknown {
  const v = raw.trim();
  if (!v) return '';
  if (v.startsWith('"""') || v.startsWith("'''")) return v.slice(3).replace(/(?:"""|''')\s*$/, '');
  if (v.startsWith('"')) {
    const end = v.indexOf('"', 1);
    return end > 0 ? v.slice(1, end) : v.slice(1);
  }
  if (v.startsWith("'")) {
    const end = v.indexOf("'", 1);
    return end > 0 ? v.slice(1, end) : v.slice(1);
  }
  if (v.startsWith('[')) {
    const inner = v.replace(/#.*$/, '').trim().replace(/^\[/, '').replace(/\]\s*$/, '');
    return splitTop(inner).map((part) => tomlValue(part)).filter((p) => p !== '');
  }
  if (v.startsWith('{')) {
    const inner = v.replace(/^\{/, '').replace(/\}\s*(?:#.*)?$/, '');
    const out: Record<string, unknown> = {};
    for (const part of splitTop(inner)) {
      const eq = part.indexOf('=');
      if (eq > 0) out[part.slice(0, eq).trim().replace(/^["']|["']$/g, '')] = tomlValue(part.slice(eq + 1));
    }
    return out;
  }
  const bare = v.replace(/\s+#.*$/, '').trim();
  if (bare === 'true') return true;
  if (bare === 'false') return false;
  if (/^[+-]?\d+(?:\.\d+)?$/.test(bare)) return Number(bare);
  return bare;
}

function splitTop(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let cur = '';
  for (const ch of text) {
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    if (ch === '[' || ch === '{') depth += 1;
    if (ch === ']' || ch === '}') depth -= 1;
    if (ch === ',' && depth === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function tomlPath(header: string): string[] {
  const parts: string[] = [];
  for (const m of header.matchAll(/"([^"]*)"|'([^']*)'|([^.\s]+)/g)) parts.push(m[1] ?? m[2] ?? m[3] ?? '');
  return parts.filter(Boolean);
}

export function readToml(text: string): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  if (!text) return root;
  let at: Record<string, unknown> = root;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    let line = (lines[i] ?? '').trim();
    if (!line || line.startsWith('#')) continue;
    const table = /^\[\[?\s*([^\]]+?)\s*\]\]?\s*(?:#.*)?$/.exec(line);
    if (table && !line.includes('=')) {
      const isList = line.startsWith('[[');
      let node: Record<string, unknown> = root;
      const path = tomlPath(table[1] ?? '');
      path.forEach((key, idx) => {
        const last = idx === path.length - 1;
        const existing = node[key];
        if (last && isList) {
          const list = Array.isArray(existing) ? existing : [];
          const fresh: Record<string, unknown> = {};
          list.push(fresh);
          node[key] = list;
          node = fresh;
        } else if (Array.isArray(existing)) {
          const tail = existing[existing.length - 1];
          node = isRecord(tail) ? tail : (existing[existing.length] = {} as Record<string, unknown>);
        } else if (isRecord(existing)) node = existing;
        else {
          const fresh: Record<string, unknown> = {};
          node[key] = fresh;
          node = fresh;
        }
      });
      at = node;
      continue;
    }
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().replace(/^["']|["']$/g, '');
    let value = line.slice(eq + 1).trim();
    // Multi-line arrays.
    if (value.startsWith('[') && !balanced(value)) {
      while (i + 1 < lines.length && !balanced(value)) {
        i += 1;
        value += ` ${(lines[i] ?? '').replace(/#.*$/, '').trim()}`;
      }
    }
    line = '';
    let node = at;
    const keyPath = key.includes('.') && !/["']/.test(key) ? key.split('.') : [key];
    keyPath.forEach((k, idx) => {
      if (idx === keyPath.length - 1) node[k] = tomlValue(value);
      else {
        const next = node[k];
        if (isRecord(next)) node = next;
        else {
          const fresh: Record<string, unknown> = {};
          node[k] = fresh;
          node = fresh;
        }
      }
    });
  }
  return root;
}

function balanced(value: string): boolean {
  let depth = 0;
  let quote: string | null = null;
  for (const ch of value) {
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '[') depth += 1;
    else if (ch === ']') depth -= 1;
  }
  return depth <= 0;
}

// ── flat walk ───────────────────────────────────────────────────────────────

export interface Leaf {
  /** Keys from the root down: ['provider', 'environment', 'TABLE']. */
  path: string[];
  key: string;
  value: string;
}

/** Every scalar in a parsed tree, with the keys that lead to it. */
export function leaves(tree: Tree, max = 3000): Leaf[] {
  const out: Leaf[] = [];
  const walk = (node: unknown, path: string[], depth: number) => {
    if (out.length >= max || depth > 14) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, path, depth + 1);
      return;
    }
    if (isRecord(node)) {
      for (const [k, v] of Object.entries(node)) walk(v, [...path, k], depth + 1);
      return;
    }
    const s = asString(node);
    if (s != null && path.length > 0) out.push({ path, key: path[path.length - 1] ?? '', value: s });
  };
  walk(tree, [], 0);
  return out;
}

// ── HCL / tfvars (key = "value" lines, with the enclosing block) ────────────

export interface HclAssign {
  /** Enclosing block header words: ['backend', 's3'], ['provider', 'google'], ['resource', 'aws_s3_bucket', 'site']. */
  block: string[];
  key: string;
  value: string;
  line: number;
}

export function readHcl(text: string): HclAssign[] {
  const out: HclAssign[] = [];
  const stack: string[][] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length && i < 4000; i += 1) {
    const line = (lines[i] ?? '').replace(/(?:^|\s)(?:#|\/\/).*$/, '').trim();
    if (!line) continue;
    const open = /^([A-Za-z_][\w-]*)((?:\s+"[^"]*")*)\s*(?:=\s*)?\{\s*$/.exec(line);
    if (open) {
      const labels = [...(open[2] ?? '').matchAll(/"([^"]*)"/g)].map((m) => m[1] ?? '');
      stack.push([open[1] ?? '', ...labels]);
      continue;
    }
    if (line === '}' || line === '},') {
      stack.pop();
      continue;
    }
    const assign = /^([A-Za-z_][\w-]*)\s*=\s*"([^"]*)"\s*,?$/.exec(line) ?? /^"?([A-Za-z_][\w-]*)"?\s*=\s*"([^"]*)"\s*,?$/.exec(line);
    if (assign) {
      out.push({ block: stack[stack.length - 1] ?? [], key: assign[1] ?? '', value: assign[2] ?? '', line: i + 1 });
      continue;
    }
    // One-line block: `backend "s3" { bucket = "x" }`
    const inline = /^([A-Za-z_][\w-]*)((?:\s+"[^"]*")*)\s*\{(.*)\}\s*$/.exec(line);
    if (inline) {
      const labels = [...(inline[2] ?? '').matchAll(/"([^"]*)"/g)].map((m) => m[1] ?? '');
      for (const m of (inline[3] ?? '').matchAll(/([A-Za-z_][\w-]*)\s*=\s*"([^"]*)"/g)) {
        out.push({ block: [inline[1] ?? '', ...labels], key: m[1] ?? '', value: m[2] ?? '', line: i + 1 });
      }
    }
  }
  return out;
}
