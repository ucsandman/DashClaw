// The mirror of `unscoped`: commands that do change something, on a target this
// repository names as not production when nobody says otherwise. Evidence for
// one is always a written default, never a sentence about it:
//
//   a tool      its own configuration names the default target (serverless
//               `stage:`, wrangler's top level, the only Pulumi stack), and that
//               target is on the profile's `safe` list
//   a script    every command in it that acts names a safe target, outright or
//               through the script's own default (`NAME ?= hall`)
//
// A context some script selected on this machine is no such default: it is
// whatever was selected last.

import { saysItShips } from '../../guard/repo-boundary';
import type { Evidence, RepoProfile, TargetKind } from '../types';
import { family, judge, runKeysOf, type Knowledge } from './commands';
import { narrowed } from './context';
import type { Resolved } from './resolve';
import type { Judged } from './runnables';
import type { Scan } from './scan';
import { segmentsOf, withDefaults } from './shell';

type SafeDefault = NonNullable<RepoProfile['safe_default']>[number];

/** What sends a tool somewhere else than its default. */
const ELSEWHERE: Record<string, string[]> = {
  serverless: ['--stage', '-s', '--config', '-c', '--aws-profile', '--param', 'AWS_PROFILE'],
  sst: ['--stage', '--config', 'AWS_PROFILE'],
  sam: ['--config-env', '--stack-name', '--config-file', '--profile', 'AWS_PROFILE'],
  wrangler: ['--env', '-e', '--name', '--config', '-c', 'CLOUDFLARE_ENV'],
  fly: ['--app', '-a', '--config', '-c', 'FLY_APP'],
  firebase: ['--project', '-P', '--config'],
  databricks: ['--target', '-t', '--profile', '-p', 'DATABRICKS_BUNDLE_TARGET', 'DATABRICKS_HOST'],
  hasura: ['--endpoint', '--envfile', '--project', 'HASURA_GRAPHQL_ENDPOINT'],
  pulumi: ['--stack', '-s', '--cwd', '-C', 'PULUMI_STACK'],
  heroku: ['--app', '-a', '--remote', '-r', 'HEROKU_APP'],
  eb: ['--profile', '--environment-name', 'AWS_PROFILE'],
  gcloud: ['--substitutions', '--config'],
  clever: ['--app', '--alias', '-a'],
  kubectl: ['--context', '--kubeconfig', '--cluster', '--namespace', '-n', '-k', '-f', 'KUBECONFIG'],
  helm: ['--kube-context', '--kubeconfig', '--namespace', '-n', '-f', '--values', 'KUBECONFIG'],
};

function isSafe(resolved: Resolved, value: string, kind?: TargetKind): boolean {
  const v = value.toLowerCase().replace(/^\.\//, '');
  return resolved.safe.some((t) => t.value.toLowerCase() === v && (!kind || t.kind === kind));
}

/** Tools whose configuration names a safe target as the default. */
function fromTools(scan: Scan, resolved: Resolved): SafeDefault[] {
  const out: SafeDefault[] = [];
  for (const d of scan.defaults) {
    const unless = ELSEWHERE[d.tool];
    if (!unless || d.selected || !d.target || !isSafe(resolved, d.target.value, d.target.kind)) continue;
    for (const command of narrowed(d.signature)) {
      const seg = segmentsOf(command)[0];
      // A bare tool is never listed, and what follows the environment is not held in the first place.
      if (!seg || seg.scope !== 'remote' || seg.subcommand.length === 0) continue;
      out.push({ command, unless: unless.slice(0, 8), evidence: [d.evidence] });
    }
  }
  return out;
}

/** Is `command` a guess about a stack whose own configuration lands somewhere safe? */
export function landsSafely(scan: Scan, resolved: Resolved, command: string): boolean {
  return fromTools(scan, resolved).some((s) => command === s.command || command.startsWith(`${s.command} `));
}

/** Where a script of this repository goes when it is started as it is, or null when anything in it is open. */
function landing(j: Judged, resolved: Resolved, know: Knowledge, byKey: Map<string, Judged>, depth = 0): { name: string; unless: Set<string>; line: number } | null {
  const r = j.runnable;
  if (depth > 3 || j.deploys || j.reads || r.code || r.entryPoint || r.told || r.deps.length > 0 || r.body.lines.length === 0 || r.body.lines.length > 60) return null;
  let found: { name: string; line: number } | null = null;
  const unless = new Set<string>();
  for (const line of r.body.lines) {
    if (line.conditional) return null;
    const text = withDefaults(line.text, r.body.params);
    for (const seg of segmentsOf(text)) {
      if (!seg.program || seg.inert || seg.effect === 'read' || seg.scope === 'local') continue;
      if (seg.effect === 'run') {
        const inner = runKeysOf(seg).map((k) => byKey.get(k)).find(Boolean);
        if (inner?.reads && inner.reads.unless.length === 0) continue;
        const far = inner && inner !== j ? landing(inner, resolved, know, byKey, depth + 1) : null;
        if (!far) return null;
        found ??= { name: far.name, line: line.line };
        for (const u of far.unless) unless.add(u);
        continue;
      }
      // What is left open here is decided by whoever starts it.
      if (/\$\{?[A-Za-z_@*1-9]/.test(seg.raw)) return null;
      const v = judge(seg, know);
      if (v.reach !== 'safe' || !v.by) return null;
      const def = know.defaultFor(seg)?.rule;
      const name = isSafe(resolved, v.by) ? v.by : v.by.endsWith('(default)') && def?.target && !def.selected && isSafe(resolved, def.target.value, def.target.kind) ? def.target.value : null;
      if (!name) return null;
      found ??= { name, line: line.line };
      for (const flag of ELSEWHERE[family(seg.program)] ?? []) unless.add(flag);
    }
  }
  if (!found) return null;
  // A variable the caller can set moves it: `make ship NAME=ring`.
  const vars = r.body.params.map((p) => p.name).filter((n) => /^[A-Z][A-Z0-9_]*$/.test(n));
  return { ...found, unless: new Set([...vars, ...unless]) };
}

/** Everything that lands on a safe target by a written default. What the profile holds outright is left out. */
export function safeDefaults(scan: Scan, resolved: Resolved, judged: Judged[], know: Knowledge, held: Set<string>): SafeDefault[] {
  const byKey = new Map<string, Judged>();
  for (const j of judged) for (const k of j.runnable.keys) if (!byKey.has(k)) byKey.set(k, j);
  const out = fromTools(scan, resolved);
  for (const j of judged) {
    // Only a name that says it ships is held for its name alone.
    if (!saysItShips(j.runnable.command)) continue;
    const at = landing(j, resolved, know, byKey);
    if (!at) continue;
    const ev: Evidence = { file: j.runnable.file, line: j.runnable.line ?? at.line, note: `Goes to ${at.name}, which is not production, when no other target is given.` };
    const unless = [...at.unless].slice(0, 8);
    out.push({ command: j.runnable.command, ...(unless.length > 0 ? { unless } : {}), evidence: [ev] });
  }
  const seen = new Set<string>();
  return out.filter((s) => !held.has(s.command) && !seen.has(s.command) && seen.add(s.command)).slice(0, 20);
}
