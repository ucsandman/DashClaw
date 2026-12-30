// Ports on this machine that lead to production. `psql -h 127.0.0.1 -p 6544`
// looks local; a script or a runbook that opens a tunnel on that port says
// where it really goes.

import type { CommandSegment } from '../../guard/command-analysis.types';
import { family } from './commands';
import type { Runnable } from './runnables';
import { paragraphs } from './said';
import { baseName, normPath, type Scan } from './scan';
import { segmentsOf, withDefaults } from './shell';

export interface Tunnel {
  port: string;
  /** Every word that says where it goes, for the names in it. */
  words: string[];
  file: string;
  line?: number;
  command: string;
}

const PORT = /^\d{2,5}$/;

function valueOf(seg: CommandSegment, ...flags: string[]): string | null {
  for (const f of flags) {
    const v = seg.options[f]?.[0];
    if (v != null) return v;
  }
  return null;
}

/** The local port a command forwards, and the words that name the far end. */
export function tunnelOf(seg: CommandSegment): { port: string; words: string[] } | null {
  const program = family(seg.program);
  const words = seg.words ?? [];
  const pos = seg.positionals ?? [];
  if (/^cloud[-_]sql[-_]proxy$/.test(program)) {
    const old = words.map((w) => /^-{0,2}instances?=?([^=]*)=tcp:(?:[\d.]+:)?(\d+)/.exec(w) ?? /^([\w:-]+)=tcp:(?:[\d.]+:)?(\d+)/.exec(w)).find(Boolean);
    if (old) return { port: old[2] ?? '', words: [old[1] ?? ''] };
    const at = words.map((w) => /^([\w-]+:[\w-]+:[\w-]+)\?.*\bport=(\d+)/.exec(w)).find(Boolean);
    if (at) return { port: at[2] ?? '', words: [at[1] ?? ''] };
    const port = valueOf(seg, '--port', '-p') ?? '5432';
    return PORT.test(port) && pos.length > 0 ? { port, words: pos } : null;
  }
  if (program === 'ssh' || program === 'autossh') {
    const i = words.findIndex((w) => /^-\w*L/.test(w));
    if (i < 0) return null;
    const spec = (words[i] ?? '').replace(/^-\w*L/, '') || (words[i + 1] ?? '');
    const m = /^(?:[\w.*]+:)?(\d{2,5}):([^:]+):\d+$/.exec(spec);
    return m ? { port: m[1] ?? '', words: [m[2] ?? '', ...pos.filter((p) => p !== spec), ...(seg.hosts ?? [])] } : null;
  }
  if (program === 'kubectl' && (seg.subcommand[0] === 'port-forward' || words.includes('port-forward'))) {
    const spec = pos.map((p) => /^(\d{2,5})(?::\d+)?$/.exec(p)?.[1]).find(Boolean);
    return spec ? { port: spec, words: [...pos.filter((p) => !/^\d/.test(p)), ...Object.values(seg.options).flat()] } : null;
  }
  if (program === 'fly' && words.includes('proxy')) {
    const spec = pos.map((p) => /^(\d{2,5})(?::\d+)?$/.exec(p)?.[1]).find(Boolean);
    return spec ? { port: spec, words: [...Object.values(seg.options).flat(), ...pos.filter((p) => !/^\d/.test(p))] } : null;
  }
  if (program === 'gcloud' && words.includes('start-iap-tunnel')) {
    const local = valueOf(seg, '--local-host-port')?.split(':').pop() ?? '';
    return PORT.test(local) ? { port: local, words: [...pos, ...Object.values(seg.options).flat()] } : null;
  }
  if (program === 'aws' && words.includes('start-session')) {
    const params = words.join(' ');
    const local = /localPortNumber["'\s:=[]*(\d{2,5})/.exec(params)?.[1];
    return local ? { port: local, words: [...Object.values(seg.options).flat(), ...(params.match(/[\w.-]+\.rds\.amazonaws\.com/g) ?? [])] } : null;
  }
  if (program === 'pscale' && words.includes('connect')) return { port: valueOf(seg, '--port') ?? '3306', words: pos };
  return null;
}

/** Commands shown in the documentation, one per line. */
export function docCommands(scan: Scan): Array<{ text: string; file: string; line: number; heading: string; before: string }> {
  const out: Array<{ text: string; file: string; line: number; heading: string; before: string }> = [];
  for (const file of scan.match(/\.(?:md|rst|txt|mdx)$/i)) {
    if (/(?:^|\/)(?:CHANGELOG|HISTORY|LICENSE)|requirements[\w-]*\.txt$/i.test(file.path)) continue;
    let fence = false;
    let shell = false;
    let heading = '';
    let before = '';
    const lines = scan.lines(file);
    for (let i = 0; i < lines.length && out.length < 400; i += 1) {
      const raw = lines[i] ?? '';
      const open = /^\s*(?:```|~~~)\s*([\w-]*)/.exec(raw);
      if (open) {
        fence = !fence;
        shell = fence && /^(?:|sh|bash|shell|console|zsh|shell-session|text|terminal|powershell|cmd)$/i.test(open[1] ?? '');
        continue;
      }
      const title = !fence ? /^\s*#{1,6}\s+(.*)$/.exec(raw) : null;
      if (title) { heading = title[1] ?? ''; before = ''; continue; }
      // Four spaces after an empty line: the older way to write a block of commands.
      const block = !fence ? /^(?: {4}|\t)(\S.*)$/.exec(raw) : null;
      if (block && (!(lines[i - 1] ?? '').trim() || /^(?: {4}|\t)/.test(lines[i - 1] ?? '')) && /^(?:\$\s+)?[a-z.][\w./-]*(?:\s|$)/.test(block[1] ?? '')) {
        out.push({ text: (block[1] ?? '').replace(/^\$\s+/, '').trim(), file: normPath(file.path), line: i + 1, heading, before });
        continue;
      }
      if (!fence) {
        if (raw.trim()) before = raw.trim();
        // `$ fly deploy -a acme` indented, and commands in backticks that carry an argument.
        const dollar = /^\s{2,}\$\s+(.+)$/.exec(raw);
        if (dollar) out.push({ text: dollar[1] ?? '', file: normPath(file.path), line: i + 1, heading, before });
        else for (const m of raw.matchAll(/`((?:\.\/)?[a-z][\w./-]*(?:\s+[^`]+))`/g)) out.push({ text: m[1] ?? '', file: normPath(file.path), line: i + 1, heading, before: raw.trim() });
        continue;
      }
      if (!shell) continue;
      let text = raw.trim().replace(/^[$>%]\s+/, '');
      while (/\\$/.test(text) && i + 1 < lines.length) { i += 1; text = `${text.slice(0, -1)} ${(lines[i] ?? '').trim()}`; }
      if (!text || text.startsWith('#')) { if (text) before = text.replace(/^#+\s*/, ''); continue; }
      out.push({ text, file: normPath(file.path), line: i + 1, heading, before });
    }
  }
  return out;
}

/** Tunnels opened by this repository's scripts and shown in its runbooks. */
export function findTunnels(scan: Scan, runnables: Runnable[]): Tunnel[] {
  const out: Tunnel[] = [];
  const add = (text: string, file: string, line: number | undefined, command: string) => {
    if (!/proxy|ssh|port-forward|tunnel|start-session|pscale/.test(text)) return;
    for (const seg of segmentsOf(text)) {
      const t = tunnelOf(seg);
      if (t && PORT.test(t.port) && !out.some((o) => o.port === t.port && o.words.join() === t.words.join())) out.push({ ...t, file, line, command });
    }
  };
  for (const r of runnables) for (const l of r.body.lines) add(withDefaults(l.text, r.body.params), normPath(r.file), r.line ?? l.line, r.command);
  // `main) host=claims-pg.db.acme.example; port=6543 ;;`: one arm per destination.
  for (const r of runnables) {
    if (!/tunnel|forward|proxy|bastion|ssh -|start-session/i.test(`${r.name}\n${r.body.lines.map((l) => l.text).join('\n')}`)) continue;
    const arms = new Map<string, Array<{ name: string; value: string; line: number }>>();
    for (const a of r.body.arms ?? []) arms.set(a.arm, [...(arms.get(a.arm) ?? []), a]);
    for (const [arm, values] of arms) {
      const port = values.find((v) => /port/i.test(v.name) && PORT.test(v.value) && !/^(?:5432|3306|6379|27017|1433|22|443|80)$/.test(v.value));
      if (port) out.push({ port: port.value, words: [arm, ...values.filter((v) => v !== port).map((v) => v.value)], file: normPath(r.file), line: port.line, command: `${r.command} ${arm}` });
    }
  }
  // A table of local ports and where each leads.
  for (const p of scan.ports) if (p.tier) out.push({ port: p.port, words: [p.tier === 'prod' ? 'production' : p.tier], file: p.file, line: p.line, command: `${baseName(p.file)} (${p.note})` });
  for (const d of docCommands(scan)) add(d.text, d.file, d.line, `${baseName(d.file)} shows it`);
  // "Access goes through `mage tunnel north`, then `psql -h localhost -p 7432 courier`."
  for (const file of scan.match(/\.(?:md|rst|txt|mdx)$/i)) {
    const path = normPath(file.path);
    for (const p of paragraphs(scan.lines(file))) {
      const spans = [...p.text.matchAll(/`([^`]{3,200})`/g)].map((m) => m[1] ?? '');
      spans.forEach((s, i) => {
        const port = /(?:localhost|127\.0\.0\.1)(?::|\s+(?:-p|-P|--port)[ =]?)(\d{4,5})\b/.exec(s)?.[1] ?? /(?:-p|-P|--port)[ =]?(\d{4,5})\b.*(?:localhost|127\.0\.0\.1)/.exec(s)?.[1];
        const opened = port ? spans.slice(0, i).reverse().find((o) => /tunnel|proxy|forward|bastion|ssh\s|connect/i.test(o)) : undefined;
        if (port && opened && !out.some((o) => o.port === port)) out.push({ port, words: opened.split(/\s+/).slice(1), file: path, line: p.line, command: opened });
      });
    }
  }
  return out;
}
