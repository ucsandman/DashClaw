// Tasks a Gradle build defines that run a command of their own:
// `tasks.register('cut', Exec) { commandLine 'bash', '-c', "git tag …" }`.

import type { DigestFile } from '../types';
import type { Runnable } from './runnables';
import type { Scan } from './scan';
import { readScript } from './shell';

const OPENS = /\b(?:tasks\.(?:register|create)(?:<\w+>)?\(\s*["']([\w-]+)["']|(?:val|def)\s+([\w-]+)\s+by\s+tasks\.\w+|task\s+["']?([\w-]+)["']?\s*(?:\([^)]*\))?\s*\{)/g;

const quoted = (text: string) => [...text.matchAll(/"((?:[^"\\\n]|\\.){0,400})"|'((?:[^'\\\n]|\\.){0,400})'/g)].map((m) => (m[1] ?? m[2] ?? '').replace(/\\(["'$])/g, '$1'));

/** The words of one `commandLine` or `args` call as a shell command. */
function commandOf(text: string): string | null {
  const words = quoted(text);
  if (words.length === 0) return null;
  const at = words.findIndex((w) => /^(?:-c|\/c)$/.test(w));
  if (at >= 0 && /^(?:ba|z|da)?sh$|^cmd$/.test(words[0]?.split('/').pop() ?? '')) return words[at + 1] ?? null;
  return words.map((w) => (/^[\w@%+=:,./${}-]+$/.test(w) ? w : `"${w.replace(/"/g, '\\"')}"`)).join(' ');
}

export function fromGradle(scan: Scan, file: DigestFile, out: Runnable[]): void {
  const text = file.content;
  const starts = [...text.matchAll(OPENS)].slice(0, 80);
  starts.forEach((m, i) => {
    const name = m[1] ?? m[2] ?? m[3] ?? '';
    const from = m.index ?? 0;
    const body = text.slice(from, Math.min(starts[i + 1]?.index ?? text.length, from + 4000));
    const lines: string[] = [];
    for (const c of body.matchAll(/\b(?:commandLine|executable|args)\b\s*(?:=\s*)?(\(?[^\n]*(?:,\s*\n[^\n]*){0,8})/g)) {
      const cmd = commandOf(c[1] ?? '');
      if (!cmd) continue;
      if (/^args/.test(c[0]) && lines.length > 0) lines[lines.length - 1] += ` ${cmd}`;
      else lines.push(cmd);
    }
    const deps = [...body.matchAll(/\bdependsOn\b\s*\(?([^\n]*)/g)].flatMap((d) => [...quoted(d[1] ?? ''), ...[...(d[1] ?? '').matchAll(/tasks\.(\w+)/g)].map((x) => x[1] ?? '')]);
    if (lines.length === 0) return;
    out.push({
      command: `gradle ${name}`, keys: [`gradle:${name.toLowerCase()}`], name, file: file.path, line: scan.lineOf(file, name),
      body: readScript(lines.join('\n')), deps: deps.map((d) => `gradle:${d.replace(/^:/, '').toLowerCase()}`),
    });
  });
}
