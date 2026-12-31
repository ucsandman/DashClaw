import { readFileSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CATALOG, isProductDoc, listFiles } from '../../scripts/lib/product-files.mjs';

/**
 * A doc, a page or an agent skill that names something which does not exist
 * sends its reader nowhere: a package that is not ours, a tool the agent cannot
 * call, a setting nothing reads, an option the command refuses.
 *
 * Pages, demo records and the guide's data are read like docs. They tell people
 * about the product, so a name that only occurs there proves nothing.
 */

const read = (file) => readFileSync(file, 'utf8');
const all = listFiles(process.cwd());
const files = all.filter((file) => !/(^|\/)(__tests__|tests?)\/|\.test\.\w+$/.test(file));

const isPage = (file) => file === CATALOG || file === 'app/landingData.js'
  || /^app\/(blog|components|connect|docs|guides|lib\/demo)\//.test(file) || /^app\/(.*\/)?page\.[jt]sx?$/.test(file);
const isCode = (file) => /\.([cm]?[jt]sx?|py|sh|ps1|ya?ml|json|toml)$/.test(file) && !file.startsWith('docs/');
const texts = files.filter((file) => isProductDoc(file) || isPage(file) || file.endsWith('.env.example'));

// What the code uses. A comment uses nothing, and neither does the list of settings with a declared shape.
const used = new Set(files.filter((file) => isCode(file) && !isPage(file) && file !== 'app/lib/env.ts')
  .flatMap((file) => read(file).replace(/^\s*(\/\/|\/?\*|#).*$/gm, '').match(/[A-Za-z_]\w*/g) ?? []));
// A page may read a setting or keep a browser value of its own.
for (const file of files.filter(isPage)) {
  for (const [, setting, value] of read(file).matchAll(/process\.env\.(\w+)|(?:= |Item\()'(\w+)'/g)) used.add(setting ?? value);
}
for (const file of files) used.add(basename(file, extname(file)));

// A blog post tells how things were on its day.
const current = texts.filter((file) => !file.startsWith('app/blog/'));

/** Every name `pattern` finds in `where` that `known` does not accept. */
function unknown(pattern, known, where = texts) {
  return where.flatMap((file) => read(file).split('\n').flatMap((line, i) => (
    [...line.matchAll(pattern)].filter((m) => !known(m[1])).map((m) => `${file}:${i + 1} ${m[1]}`)
  )));
}

describe('docs, pages and agent skills name only', () => {
  it('packages that we publish', () => {
    const published = Object.values(JSON.parse(read('release.json')).units)
      .flatMap((unit) => unit.publish).filter((target) => target.to === 'npm' || target.to === 'pypi').map((target) => target.name);
    const install = /\b(?:npm (?:i|install|add)|npx|pip3? install|pipx (?:run|install)|pnpm (?:add|dlx)|yarn (?:add|dlx)|bunx|uvx|uv (?:add|pip install))(?: +-{1,2}[\w-]+)* +["'`]?(@?[\w./-]*dash-?claw[\w./-]*(?:\[\w+\])?)/gi;
    expect(published).toContain('dashclaw');
    expect(unknown(install, (name) => published.includes(name.replace(/\.$/, '')))).toEqual([]);
  });

  it('tools, scripts and values that exist', () => {
    expect(unknown(/\b(dashclaw_[a-z_]*[a-z])\b/g, (name) => used.has(name))).toEqual([]);
  });

  it('settings that something reads', () => {
    // A placeholder of a test script, a secret of a workflow that is only proposed, and a name built from the channel.
    const elsewhere = ['DASHCLAW_LIVE_URL', 'DASHCLAW_TEST_API_KEY', 'DASHCLAW_OPERATOR_KEY', 'DASHCLAW_APPROVALS_ANY_SLACK'];
    expect(unknown(/\b(DASHCLAW_[A-Z0-9_]*[A-Z0-9])\b/g, (name) => used.has(name) || elsewhere.includes(name))).toEqual([]);
    const example = [...read('.env.example').matchAll(/^#? ?([A-Z][A-Z0-9_]+)=/gm)].map((m) => m[1]);
    expect(example.filter((name) => !used.has(name))).toEqual([]);
  });

  it('commands that the CLI has, with options that it takes', () => {
    const commands = new Set([...read('cli/bin/dashclaw.js').matchAll(/^ {2}dashclaw ([a-z]+)/gm)].map((m) => m[1]));
    // Without a line in the help text, a proposal of the theory paper, and the end of a config marker.
    const other = ['version', 'ledger', 'end'];
    expect(commands).toContain('install');
    expect(unknown(/(?:^\s*|[`$] ?|npx (?:-y )?)(?:@dashclaw\/cli(?:@latest)?|dashclaw) ([a-z][a-z-]*)(?= |`|$)/g, (name) => commands.has(name) || other.includes(name), current)).toEqual([]);

    const options = new Set(files.filter((file) => /^(cli|packages\/dashclaw-demo|sdk|scripts\/drills)\/.*\.[cm]?js$/.test(file))
      .flatMap((file) => read(file).match(/--[a-z][\w-]*/g) ?? []));
    // What follows our command, up to the end of the code or the next command on the line.
    const call = /(?:^|[`$\s])(?:@dashclaw\/cli(?:@latest)?|dashclaw|dashclaw-demo) ([^`|&;]+)/g;
    // The options come first or right after the subcommands. After any other word it is a sentence.
    const optionsOf = (rest) => {
      const words = rest.trim().split(/\s+/);
      const start = words.findIndex((word) => !/^(?:[a-z][\w-]*|<\w+>)$/.test(word));
      return start < 0 || !words[start].startsWith('-') ? [] : words.slice(start).filter((word) => /^--[a-z]/.test(word)).map((word) => /^--[\w-]+/.exec(word)[0]);
    };
    const refused = current.flatMap((file) => read(file).split('\n').flatMap((line, i) => [...line.matchAll(call)]
      .flatMap((m) => optionsOf(m[1])).filter((option) => !options.has(option)).map((option) => `${file}:${i + 1} ${option}`)));
    expect(refused).toEqual([]);
  });

  it('API routes that the app serves', () => {
    const routes = all.map((file) => /^app(\/api\/.*)\/route\.[jt]s$/.exec(file)?.[1]).filter(Boolean)
      .concat([...read('next.config.js').matchAll(/source: '(\/api\/[^']+)'/g)].map((m) => m[1]))
      .map((route) => route.split('/').map((part) => (part.startsWith('[...') ? '**' : /^[[:]/.test(part) ? '*' : part)));
    // A path matches a route, or the start of one: docs name whole groups. A part in brackets or with a colon stands for any value.
    const served = (name) => {
      const parts = name.replace(/[/.]+$/, '').split('/');
      return routes.some((route) => parts.every((part, i) => (
        route.includes('**') && i >= route.indexOf('**') ? true : route[i] === '*' || route[i] === part || (route[i] !== undefined && /^[:{[<$*]/.test(part))
      )));
    };
    const path = /(?<![\w./*-])(\/api(?:\/(?:[\w.*-]+|:\w+|\{\w+\}|\[[\w.]+\]|<\w+>|\$\{?\w+\}?))+)/g;
    // A route of Discord, and an example of a path that is never served.
    const other = ['/api/webhook', '/api/_archive/anything'];
    // Open: the integrations page asks for the connections of each agent, and that route was removed.
    const open = ['/api/agents/connections'];
    expect(unknown(path, (name) => served(name) || other.includes(name) || open.includes(name), current)).toEqual([]);
  });
});
