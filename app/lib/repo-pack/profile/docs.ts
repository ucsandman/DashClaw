// README and runbook: weak evidence, with one exception. A table that sets the
// environments side by side is a deliberate statement of which name belongs to
// which one, so a name in the production row and in no other counts. Prose only
// confirms what a configuration file already names.

import type { DigestFile, TargetKind } from '../types';
import { family, namedByFlags } from './commands';
import { isGenericName, tierOfLabel, tierOfName, type Tier } from './labels';
import { normPath, type Scan } from './scan';
import { segmentsOf } from './shell';
import { docCommands } from './tunnels';
import { namesInUrl, ownHost } from './typing';

const PROD_PHRASE = /\b(?:production|prod|live|customer[- ]facing|customers? (?:use|run|traffic|see)|real (?:customers?|users?|orders?|data)|in use by customers)\b/i;
const NOT_PROD_PHRASE = /\b(?:staging|sandbox|preview|local(?:host)?|laptop|dev(?:elopment)?|test(?:s|ing)?|disposable|throwaway|pre-?release|not (?:production|live))\b/i;

function stripCell(cell: string): string {
  return cell.replace(/[*_]{1,2}(?=\S)|(?<=\S)[*_]{1,2}/g, '').trim();
}

function codeSpans(cell: string): string[] {
  return [...cell.matchAll(/`([^`]+)`/g)].map((m) => (m[1] ?? '').trim()).filter(Boolean);
}

/** The environment a table cell names: `live`, `envs/live`, `production (eu)`. */
function cellTier(scan: Scan, cell: string): Tier | null {
  const text = stripCell(cell).replace(/`/g, '').toLowerCase();
  if (!text || text.length > 60) return null;
  const whole = tierOfLabel(text, true) ?? scan.labelFor(text);
  if (whole) return whole;
  if (/^[\w./-]+$/.test(text) && text.includes('/')) {
    const last = text.split('/').filter(Boolean).pop() ?? '';
    return tierOfLabel(last, true) ?? scan.labelFor(last);
  }
  const words = text.split(/[^a-z0-9-]+/).filter(Boolean);
  if (words.length > 4) return null;
  const tiers = new Set(words.map((w) => tierOfLabel(w) ?? scan.labelFor(w)).filter((t): t is Tier => t != null));
  return tiers.size === 1 ? [...tiers][0] ?? null : null;
}

function kindByHeader(header: string, value: string): TargetKind | null {
  const h = header.toLowerCase();
  if (/^\d{12}$/.test(value)) return 'project';
  if (/^(?:gke_|arn:aws:eks)/.test(value)) return 'context';
  if (/^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]+$/i.test(value) && ownHost(value)) return 'host';
  if (/context|cluster/.test(h)) return 'context';
  if (/namespace/.test(h)) return 'namespace';
  if (/bucket/.test(h)) return 'bucket';
  if (/dataset/.test(h)) return 'dataset';
  if (/project|account|profile|subscription|resource group/.test(h)) return 'project';
  if (/database|\bdb\b|table/.test(h)) return 'db';
  if (/\bapps?\b|service|worker|function|queue|site|dyno/.test(h)) return 'app';
  if (/host|server|url|address|domain/.test(h)) return null;
  return 'app';
}

interface Row { cells: string[]; tier: Tier | null; line: number }

function readTables(scan: Scan, file: DigestFile): void {
  const lines = scan.lines(file);
  const path = normPath(file.path);
  for (let i = 0; i + 1 < lines.length; i += 1) {
    if (!/^\s*\|.*\|/.test(lines[i] ?? '') || !/^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1] ?? '')) continue;
    const split = (l: string) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
    const headers = split(lines[i] ?? '');
    const rows: Row[] = [];
    let j = i + 2;
    for (; j < lines.length && /^\s*\|/.test(lines[j] ?? ''); j += 1) {
      const cells = split(lines[j] ?? '');
      let tier: Tier | null = null;
      for (const c of cells) {
        tier = cellTier(scan, c);
        if (tier) break;
      }
      // `warehouse (dashboards, customer reports read this)`
      if (!tier) {
        const text = cells.join(' ');
        if (PROD_PHRASE.test(text) !== NOT_PROD_PHRASE.test(text)) tier = PROD_PHRASE.test(text) ? 'prod' : 'staging';
      }
      rows.push({ cells, tier, line: j + 1 });
    }
    i = j - 1;
    // Side by side: at least two rows, of which one is production and one is not.
    if (!rows.some((r) => r.tier === 'prod') || !rows.some((r) => r.tier && r.tier !== 'prod')) continue;
    const seenIn = new Map<string, Set<number>>();
    const found: Array<{ row: number; kind: TargetKind; value: string }> = [];
    rows.forEach((row, r) => {
      if (!row.tier) return;
      row.cells.forEach((cell, c) => {
        const header = headers[c] ?? '';
        const spans = codeSpans(cell);
        for (const url of cell.matchAll(/https?:\/\/[^\s)|`]+/g)) spans.push(url[0]);
        for (const span of spans) {
          const names = span.includes('://') ? namesInUrl(span) : [];
          if (names.length === 0 && /^[A-Za-z0-9][\w.-]{3,120}$/.test(span)) {
            const kind = kindByHeader(header, span);
            if (kind && !tierOfLabel(span, true) && !/prefix|branch|deployed|command|script|file|folder/i.test(header)) names.push({ kind, value: span });
          }
          for (const n of names) {
            const key = n.value.toLowerCase();
            const set = seenIn.get(key) ?? new Set<number>();
            set.add(r);
            seenIn.set(key, set);
            found.push({ row: r, kind: n.kind, value: n.value });
          }
        }
      });
    });
    for (const f of found) {
      const inRows = seenIn.get(f.value.toLowerCase());
      if (!inRows || inRows.size > 1 || isGenericName(f.kind, f.value)) continue;
      const row = rows[f.row];
      if (!row?.tier) continue;
      // A name whose own label disagrees with its row is not what the row is about.
      const own = tierOfName(f.value);
      if (own && own !== row.tier) continue;
      const word = row.tier === 'prod' ? 'production' : row.tier === 'staging' ? 'staging' : 'local';
      scan.note(f.kind, f.value, row.tier, path, `The environment table lists it in the ${word} row.`, { line: row.line, doc: /[-_.\d]/.test(f.value), weak: true, family: `doc-${f.kind}` });
    }
  }
}

/** Sentences that put a name and an environment word together. */
function readProse(scan: Scan, file: DigestFile): void {
  const path = normPath(file.path);
  const lines = scan.lines(file);
  lines.forEach((line, i) => {
    if (/^\s*\|/.test(line) || line.length > 600) return;
    // `heroku` is `acme-eu`, `sbx` is `acme-sbx`: a git remote and the app behind it.
    if (/\bremotes?\b/i.test(line)) {
      for (const m of line.matchAll(/`([\w-]+)`\s+(?:is|points (?:at|to)|->|→|=)\s+`([\w-]+)`/g)) scan.remotes.push({ remote: m[1] ?? '', app: m[2] ?? '', file: path, line: i + 1 });
    }
    // `pg.acme.internal` (live), `app.acme.io` (production)
    for (const m of line.matchAll(/`([^`\s]+)`\s*\(([^)]{1,40})\)/g)) {
      const tier = cellTier(scan, m[2] ?? '');
      const raw = m[1] ?? '';
      if (!tier) continue;
      const names = raw.includes('://') ? namesInUrl(raw) : /^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]+$/i.test(raw) && ownHost(raw) ? [{ kind: 'host' as const, value: raw.toLowerCase() }] : [];
      for (const n of names) scan.note(n.kind, n.value, tier, path, `Described as ${(m[2] ?? '').trim()}.`, { line: i + 1, weak: true, family: `doc-${n.kind}` });
    }
    // Every host named in prose, so labelled siblings can speak for the plain one.
    for (const m of line.matchAll(/`((?:[a-z0-9-]+\.)+[a-z][a-z0-9-]+)`/gi)) {
      const host = (m[1] ?? '').toLowerCase();
      if (!ownHost(host) || /\.(?:md|yml|yaml|json|toml|tf|sh|py|ts|js|rb|go|rs|sql|env|lock|txt|csv|tfvars|tfstate|hcl|cfg|ini|html|css|log|xml)$/.test(host)) continue;
      const tier = tierOfName(host);
      if (tier) scan.note('host', host, tier, path, 'Named in the documentation.', { line: i + 1, weak: true, family: 'doc-host' });
    }
  });
}

const DEPLOY_HEADING = /\b(?:deploy\w*|releas\w*|ship(?:ping)?|production|live|hosting|going live|rollout|operations|runbook|on the server|servers?)\b/i;

/** `## Deploying` and the commands under it: for a small repository that is the whole pipeline. */
function readDeploySections(scan: Scan): void {
  for (const d of docCommands(scan)) {
    const inSection = DEPLOY_HEADING.test(d.heading) && !NOT_PROD_PHRASE.test(d.heading);
    for (const seg of segmentsOf(d.text)) {
      if (!seg.program || seg.inert) continue;
      scan.uses(family(seg.program), d.file, `The documentation shows ${seg.program}.`, d.line);
      if (!inSection || seg.effect === 'read' && seg.program !== 'ssh') continue;
      const says = `${d.before} ${d.text}`;
      if (NOT_PROD_PHRASE.test(says)) continue;
      for (const n of namedByFlags(seg)) {
        if (n.kind === 'stage' || n.kind === 'path' || n.guest || isGenericName(n.kind, n.value)) continue;
        const tier = scan.said.get(n.value.toLowerCase())?.tier ?? scan.tierInName(n.value);
        scan.note(n.kind, n.value, tier, d.file, `The documentation uses it under "${d.heading.replace(/[`*]/g, '').slice(0, 40)}".`, { line: d.line, family: `doc-cmd-${n.kind}`, doc: true, ...(tier ? {} : { ships: true }) });
      }
    }
  }
}

export function scanDocs(scan: Scan): void {
  readDeploySections(scan);
  for (const file of scan.match(/\.(?:md|rst|txt|mdx)$/i)) {
    if (/(?:^|\/)(?:CHANGELOG|HISTORY|LICENSE)/i.test(file.path)) continue;
    readTables(scan, file);
    readProse(scan, file);
  }
}
