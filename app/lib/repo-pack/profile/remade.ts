// Which ignored folders and files come back by themselves. A name alone rarely
// says it (`prod_state/`, `local-feed/`, `collections/`), but the repository
// does: a script writes there, a setting names it as an output folder, or the
// clean task removes it.

import { baseName, dirName, normPath, type Scan } from './scan';

const DOC = /\.(?:md|rst|txt|mdx|adoc)$|(?:^|\/)\.[\w-]*ignore$|(?:^|\/)\.git\w+$/i;
const PATH = String.raw`["']?((?:\.{0,2}\/)?[\w@.-]+(?:\/[\w@.-]+){0,8})\/?["']?`;

const WRITES: RegExp[] = [
  // `mkdir -p local-feed`, `New-Item -ItemType Directory local-feed`
  new RegExp(String.raw`\bmkdir[ \t]+(?:-p[ \t]+)?${PATH}`, 'g'),
  // `> db/dumps/latest.sql`
  new RegExp(String.raw`(?<![0-9&=>-])>{1,2}[ \t]?${PATH}`, 'g'),
  // `--out-dir build/live`, `-o local-feed`, `--export-on-exit=.emulator-data`, `--state prod_state`
  new RegExp(String.raw`(?:^|[\s"',[])(?:-o|-O|--out(?:put)?(?:-?(?:dir|path|file|folder|directory))?|--target(?:-dir|-path)|--dest(?:ination|dir)?|--export-on-exit|--(?:local-)?dir|--cache-dir|--state)(?:[= \t]|["'],[ \t]?)${PATH}`, 'gm'),
  // `outDir: 'dist-types'`, `collections_path = ./collections`, `cache_dir: .model-cache`
  new RegExp(String.raw`\b(?:out(?:put)?_?-?(?:dir|path|file|folder|directory)|dist_?-?dir|build_?-?(?:dir|path)|cache_?-?(?:dir|path|directory|location)|collections_paths?|roles_path|target-path|artifacts?_?-?(?:dir|path)|storage_?-?dir|temp_?-?dir|tmp_?-?dir)["']?[ \t]{0,4}[:=][ \t]{0,4}${PATH}`, 'gi'),
  new RegExp(String.raw`\bemulators:export[ \t]+${PATH}`, 'g'),
  // `aws s3 sync s3://acme-ci/state prod_state`, `gsutil -m rsync gs://… data-cache`
  new RegExp(String.raw`\b(?:sync|cp|rsync|copy)\b[^\n]{0,200}?(?:s3|gs|az|r2|https?):\/\/[^\s"']{1,200}["']?[ \t]+${PATH}`, 'g'),
];
const CLEANS = /(?:\brm[ \t]+-[a-zA-Z]*[rRf][a-zA-Z]*|\brimraf|\bdel-cli|\bRemove-Item\b(?:[ \t]+-\w+)*|\bfind\b)[ \t]+([^\n;&|"'`]{1,300})/g;
/** Generators whose output folder is a convention, not an argument. */
const MAKES: Array<[RegExp, string[]]> = [
  [/\bexpo\s+prebuild\b|\bexpo\s+run:(?:ios|android)\b/, ['ios', 'android']],
  [/\bcap(?:acitor)?\s+add\b/, ['ios', 'android']],
  [/\bcookiecutter\b|\bcruft\b/, []],
  [/\bansible-galaxy\b|\bansible-playbook\b/, ['.ansible', 'collections']],
  [/\bazurite\b/, ['__azurite_db_blob__.json', '__azurite_db_queue__.json', '__azurite_db_table__.json', '__blobstorage__', '__queuestorage__', '__tablestorage__']],
  [/\blocalstack\b/, ['.localstack', 'volume']],
  // Static site generators, each with the folder it fills.
  [/\bhugo\s+(?:--|-|build|server|&&|$)|\bhugo(?:_version|-version|-extended)?\b[^\n]{0,40}(?:setup|action|minify)/im, ['public', 'resources']],
  [/\bgatsby\s+(?:build|develop|clean)\b/, ['public', '.cache']],
  [/\bhexo\s+(?:generate|g|server|deploy|clean)\b/, ['public', 'db.json']],
  [/\bzola\s+(?:build|serve)\b/, ['public']],
  [/\bmkdocs\s+(?:build|serve|gh-deploy)\b/, ['site']],
  [/\b(?:sphinx-build|sphinx-autobuild)\b/, ['docs/_build', '_build']],
  [/\bmdbook\s+(?:build|serve)\b/, ['book']],
  [/\bquarto\s+(?:render|preview|publish)\b/, ['_site', '_book', '.quarto']],
  [/\bpelican\b/, ['output']],
  [/\bvitepress\s+build\b/, ['docs/.vitepress/dist', '.vitepress/dist']],
  [/\bdagster\b/, ['.dagster_home/storage', '.dagster_home/history']],
];

const plain = (raw: string) => normPath(raw).replace(/\/+$/, '');

/** Paths the repository's own files write or clean away. Not filtered: the caller knows what git ignores and what is data. */
export function remadePaths(scan: Scan): { written: Map<string, string>; cleaned: Map<string, string> } {
  const written = new Map<string, string>();
  const cleaned = new Map<string, string>();
  const put = (into: Map<string, string>, raw: string | undefined, file: string) => {
    if (!raw || into.size > 400) return;
    const p = plain(raw.replace(/^\.\//, ''));
    // `build/grader-$TAG`: only the front of a name.
    if (!p || p === '.' || p.startsWith('..') || p.startsWith('/') || p.length < 2 || /^\d+$|[-_.]$/.test(p)) return;
    // Scripts run from the top of the checkout; a package's own settings speak of its own folder.
    const dir = dirName(file);
    const own = dir && !/(?:^|\/)(?:scripts?|bin|tools?|ops|hack|ci|\.\w+)(?:\/|$)/.test(dir) ? plain(`${dir}/${p}`) : null;
    for (const at of own ? [p, own] : [p]) if (!into.has(at)) into.set(at, file);
  };
  for (const f of scan.files) {
    const file = normPath(f.path);
    if (DOC.test(file) || /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|composer\.lock|poetry\.lock)$/.test(file)) continue;
    const text = f.content.slice(0, 80_000);
    for (const re of WRITES) for (const m of text.matchAll(re)) put(written, m[1], file);
    for (const m of text.matchAll(CLEANS)) for (const word of (m[1] ?? '').split(/[ \t]+/)) if (/^[\w@.][\w@./-]*$/.test(word)) put(cleaned, word, file);
    for (const [re, paths] of MAKES) if (re.test(text)) for (const p of paths) put(written, p, /package\.json$|\.sh$|file$/i.test(baseName(file)) ? file : baseName(file));
  }
  return { written, cleaned };
}
