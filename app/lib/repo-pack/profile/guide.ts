// Commands the documentation explains and no file here shows the inside of:
// a Python module from a package, a script that lives on another machine, a
// task of a tool this reader does not know. "`python -m billing.close` books
// the month customers see" is all there is, and it is enough.

import { runKeysOf } from './commands';
import { tierOfLabel, type Tier } from './labels';
import { leaning } from './prose';
import type { Runnable } from './runnables';
import { baseName, normPath, type Scan } from './scan';
import { segmentsOf } from './shell';
import { paragraphs } from './said';
import { docCommands } from './tunnels';

const SHIPS = /\b(?:ships?|deploys?|deployed|publish(?:es)?|releases?|rolls?(?: out)?|promotes?|pushes|goes live|puts? .{0,30}\blive)\b/i;
const ACTS = /\b(?:writes?|overwrites?|refresh(?:es)?|updates?|replaces?|sends?|mails?|texts?|deletes?|drops?|resets?|closes?|voids?|migrates?|moves?|clears?|purges?|recomputes?|recalculates?|rebuilds?|charges?|refunds?|books?|bills?|posts?|syncs?|imports?|loads?|inserts?|re-?indexes?|re-?runs?|rotates?|restarts?|switch(?:es)?|turns?|applies|apply|changes?|fills?|backfills?|re-?opens?|renames?|merges?|truncates?|empties|uploads?|copies|restores?)\b/i;
const LOOKS = /^(?:only\s+)?(?:shows?|prints?|lists?|counts?|reads?|reports?|checks?|validates?|tails?|opens?|downloads?|exports?|dumps?|explains?|displays?|previews?|plans?|diffs?|lints?|tests?|builds?|starts?|runs? (?:the )?(?:tests?|app|server))\b/i;

/** The words about one command: the comment behind it, or its own clause of the sentence. */
function wordsAbout(text: string, before: string): { command: string; about: string } {
  const at = text.search(/\s#\s/);
  if (at > 0) return { command: text.slice(0, at).trim(), about: text.slice(at + 3).trim() };
  const from = before.indexOf(`\`${text}\``);
  if (from < 0) return { command: text, about: '' };
  const after = before.slice(from + text.length + 2, from + text.length + 402);
  // Up to the next command, or the end of the sentence.
  const end = /`[a-z./][\w./-]* [^`]+`|[.;](?:\s|$)|\s\|/.exec(after);
  return { command: text, about: (end ? after.slice(0, end.index) : after).replace(/^[\s|:,()—–-]+/, '') };
}

/** The side of what the words name: `writes forecast.daily`, when the shops order from that table. */
function sideOfNames(scan: Scan, about: string): Tier | null {
  const words = new Set(about.toLowerCase().split(/[^\w.@-]+/).map((w) => w.replace(/^[.]+|[.]+$/g, '')).filter((w) => w.length >= 5 && /[-_.\d]/.test(w)));
  if (words.size === 0) return null;
  const sides = new Set<Tier>();
  for (const s of scan.said.values()) {
    const name = s.name.toLowerCase();
    for (const w of words) if (name === w || name.endsWith(`.${w}`)) sides.add(s.tier);
  }
  return sides.size === 1 ? [...sides][0] ?? null : null;
}

/** Commands that act on production by the documentation's own words, when nothing else here describes them. */
export function documentedCommands(scan: Scan, known: Runnable[]): Runnable[] {
  const have = new Set(known.flatMap((r) => r.keys));
  const out: Runnable[] = [];
  for (const d of docCommands(scan)) {
    if (out.length >= 40) break;
    if (d.text.length > 400) continue;
    const { command, about } = wordsAbout(d.text, d.before);
    // `./roll <context>`: a file of this repository nobody here can read, told where to go.
    const asked = /^(?:\.\/)?((?:[\w.-]+\/)*[\w.-]+)\s+(?:--?[\w-]+[ =])?[<{[](?:the[ -])?(?:name|context|env|environment|stage|target|where|site|cluster|server|machine|host|instance|stack|project|account|tenant|place|workspace|profile)s?[>}\]]/i.exec(command)?.[1];
    if (asked && !scan.file(asked) && (scan.digest.tree?.tracked_top ?? []).includes(asked.split('/').length > 1 ? `${asked.split('/')[0]}/` : asked) && (SHIPS.test(d.before) || ACTS.test(d.before)) && !have.has(`file:${asked}`)) {
      have.add(`file:${asked}`);
      out.push({
        command: `./${asked}`, keys: [`file:${asked}`], name: baseName(asked), file: d.file, line: d.line,
        body: { params: [], lines: [], forwardsArgs: false, unresolved: false } as Runnable['body'], deps: [],
        told: { ships: false, asksWhere: true, note: `The documentation starts it as \`${command.slice(0, 80)}\`: whoever runs it says where it goes.` },
      });
      continue;
    }
    if (about.length < 6 || LOOKS.test(about)) continue;
    const ships = SHIPS.test(about);
    if ((!ships && !ACTS.test(about)) || (leaning(about) ?? sideOfNames(scan, about)) !== 'prod') continue;
    const segs = segmentsOf(command).filter((s) => s.program);
    const seg = segs[segs.length - 1];
    if (!seg || seg.effect === 'read' || seg.inert) continue;
    const keys = runKeysOf(seg);
    if (keys.length === 0 || keys.some((k) => have.has(k))) continue;
    // What it is told to work on is the reader's choice, not the command's.
    const args = [...seg.positionals, ...Object.values(seg.options).flat()].map((w) => w.toLowerCase());
    if (args.some((w) => tierOfLabel(w, true) != null || scan.labelFor(w) != null || /[<{[$]/.test(w))) continue;
    have.add(keys[0] ?? '');
    const file = keys.find((k) => k.startsWith('file:'))?.slice(5);
    const words = command.replace(/^(?:sudo|(?:uv|poetry|pipenv|pdm|rye|hatch) run|bundle exec|(?:ba|z)?sh)\s+/, '').split(/\s+/);
    const upTo = file ? words.findIndex((w) => w.toLowerCase().endsWith(baseName(file))) + 1 : keys[0]?.startsWith('module:') ? words.indexOf('-m') + 2 : words.length;
    out.push({
      command: words.slice(0, Math.max(1, upTo)).join(' '), keys, name: keys[0]?.split(':').slice(1).join(':') ?? '', file: d.file, line: d.line,
      body: { params: [], lines: [], forwardsArgs: false, unresolved: false } as Runnable['body'], deps: [],
      told: { ships, note: `The documentation says: ${about.replace(/`/g, '').slice(0, 140)}` },
    });
  }
  return out;
}

// ── commands somebody has to be asked about ─────────────────────────────────

const PERSON = String.raw`(?!(?:It|This|That|These|CI|We|You|They|I|One|Everyone|Everybody|Anyone|Anybody|Nobody|Each|Every|The|A|An|GitHub|GitLab|Jenkins|Actions|Docker|Cron|Terraform|Vercel|Make|Just)\b)[A-Z][a-z]+`;
const ASKS: RegExp[] = [
  /\b(?:get|needs?|requires?|wants?|with(?:out)?|after|wait for)\s+(?:(?:a|an|the|your|their|someone's|somebody's|\w+'s)\s+)?(?:written\s+)?(?:yes|ok|okay|go-?ahead|approval|sign-?off|permission|second (?:person|pair of eyes))\b/i,
  /\b(?:ask|call|tell|ping|warn|phone|text|check with|talk to|clear it with|coordinate with|agree (?:it )?with|announce (?:it )?(?:in|to))\b[^.;]{1,60}\b(?:first|before(?:hand)?|beforehand)\b/i,
  /\bbefore\b[^.;]{1,80}\b(?:ask|call|tell|ping|warn|check with|talk to)\s+(?:the|in|#|[A-Z])/,
  new RegExp(String.raw`\b[Oo]nly\s+(?:${PERSON}|the\s+[\w-]+(?:\s+[\w-]+)?)\s+(?:runs?|does|removes?|may|can|starts?|deletes?|ships?|publish(?:es)?|is allowed)\b`),
  new RegExp(String.raw`(?:^|[\s,(])${PERSON}\s+(?:runs|does|starts)\s+(?:it|them|this|that)\b`),
  /\b(?:release manager|on-?call|ops|admins?|team lead|owner|dba)\s+(?:does|runs|starts|handles)\s+(?:it|this|that|them)\b/i,
  /\btwo people\b|\ba second person\b|\bfour eyes\b|\bnever (?:run (?:it |this |that )?)?alone\b/i,
  /\b(?:do not|don't|never)\s+(?:run|publish|deploy|ship|start|release|apply|execute)\b[^.;]{0,40}\b(?:by hand|yourself|from (?:a|your) (?:laptop|machine)|manually|on your own|without)\b/i,
];

/** Commands the documentation wants a person's yes for. Marks the ones known, returns the rest. */
export function askedCommands(scan: Scan, known: Runnable[]): Runnable[] {
  const byKey = new Map<string, Runnable[]>();
  for (const r of known) for (const k of r.keys) byKey.set(k, [...(byKey.get(k) ?? []), r]);
  const out: Runnable[] = [];
  const mark = (span: string, sentence: string, file: string, line: number) => {
    const note = `The documentation asks for a person first: ${sentence.replace(/[`*]/g, '').replace(/\s+/g, ' ').trim().slice(0, 130)}`;
    const script = /^(?:\.\/)?((?:[\w.-]+\/)*[\w.-]+\.(?:py|sh|bash|mjs|cjs|js|ts|rb|php|ps1|pl))$/.exec(span)?.[1];
    const seg = segmentsOf(script ? `./${script}` : span).filter((s) => s.program).pop();
    const config = /^(?:\.\/)?((?:[\w.-]+\/)+[\w.-]+\.(?:ya?ml|toml|json|ini|cfg|conf|tfvars|env))$/.exec(span)?.[1];
    if (config && scan.file(config)) {
      scan.note('path', config, 'prod', file, note, { line, doc: true, sure: true, family: 'asked' });
      return;
    }
    if (!seg || seg.inert || (!script && seg.effect === 'read')) return;
    const keys = runKeysOf(seg);
    if (keys.length === 0) return;
    const args = [...seg.positionals, ...Object.values(seg.options).flat()].map((w) => w.toLowerCase());
    if (args.some((w) => { const t = tierOfLabel(w, true) ?? scan.labelFor(w); return t != null && t !== 'prod'; })) return;
    const have = keys.flatMap((k) => byKey.get(k) ?? []);
    if (have.length > 0) { for (const r of have) r.asks ??= note; return; }
    if (!script && !/\s/.test(span)) return;
    if (out.length < 20 && !out.some((r) => r.keys[0] === keys[0])) {
      const run = script ? (/\.py$/.test(script) ? `python ${script}` : /\.[cm]?js$/.test(script) ? `node ${script}` : `./${script}`) : span;
      out.push({ command: run, keys, name: baseName(keys[0]?.split(':').slice(1).join(':') ?? ''), file, line, body: { params: [], lines: [], forwardsArgs: false, unresolved: false } as Runnable['body'], deps: [], told: { ships: SHIPS.test(sentence), note } });
    }
  };
  for (const file of scan.match(/\.(?:md|rst|txt|mdx)$/i)) {
    if (/(?:^|\/)(?:CHANGELOG|HISTORY|LICENSE|CODE_OF_CONDUCT)/i.test(file.path)) continue;
    const path = normPath(file.path);
    for (const p of paragraphs(scan.lines(file))) {
      const sentences = p.text.split(/(?<=[.!?;])\s+(?=[A-Z`"'*(])/);
      sentences.forEach((sentence, i) => {
        if (!ASKS.some((re) => re.test(sentence)) || leaning(sentence) === 'staging') return;
        const spansOf = (t: string) => [...t.matchAll(/`([^`]{2,200})`/g)].map((m) => (m[1] ?? '').trim());
        // The command itself, or the one the sentence before it spoke of.
        for (let back = i; back >= Math.max(0, i - 2); back -= 1) {
          const spans = spansOf(sentences[back] ?? '').filter((s) => /[\s/]/.test(s) && !s.includes('://'));
          if (spans.length === 0) continue;
          for (const s of spans) mark(s, back === i ? sentence : `${sentences[back]} ${sentence}`, path, p.line);
          break;
        }
      });
    }
  }
  // A block of commands right under such a sentence.
  for (const d of docCommands(scan)) if (d.before.length < 400 && ASKS.some((re) => re.test(d.before)) && leaning(d.before) !== 'staging') mark(d.text.split(/\s#\s/)[0]?.trim() ?? '', d.before, d.file, d.line);
  return out;
}
