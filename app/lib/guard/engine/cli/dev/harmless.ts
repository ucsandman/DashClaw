/**
 * Known harmless tools: build, test, lint, format, type check, search and
 * view. Each gives one `run` or `read` effect with harm none, sure true and a
 * stable rule id ("dev.test.vitest") so the explainer can attach one fixed
 * phrase per rule.
 *
 * A tool is listed here only when it has no destructive mode, or when the
 * destructive mode is handled by a reader in this folder (sed -i, awk
 * system(), interpreters with inline code, static servers bound to every
 * interface). Tools that write or delete arbitrary paths (tee, cp, tar, curl,
 * find, xargs, env) are left to the core reader on purpose.
 */
import type { CliReader, Effect } from '../../types';
import { readCode } from '../../code';
import { rawContext } from '../data/args';
import { classifyPath, fx, isDynamic, parseArgs, scriptNameEffect, toolName, unpublishEffect, val } from './util';

type Cat = 'test' | 'build' | 'lint' | 'format' | 'typecheck' | 'search' | 'view' | 'info' | 'text' | 'serve' | 'run' | 'scaffold' | 'vcs' | 'doc';

const READ_CATS: ReadonlySet<Cat> = new Set<Cat>(['search', 'view', 'info', 'text']);

const TABLE: Record<Cat, string> = {
  test:
    'vitest jest mocha ava tap jasmine karma cypress playwright pytest py.test tox nox nose2 unittest rspec minitest cucumber behave phpunit pest codecept ' +
    'ctest gtest bats shellspec busted luaunit go-test gotestsum ginkgo testcafe wdio webdriverio nightwatch puppeteer test-storybook ' +
    'coverage nyc c8 lcov gcov gcovr kcov hypothesis locust k6 artillery ab wrk hey vegeta siege newman dredd schemathesis ' +
    'lhci lighthouse pa11y axe size-limit bundlesize stryker mutmut detox maestro tsd jscpd depcheck knip madge ts-prune unimported',
  build:
    'cmake ninja meson bazel bazelisk buck buck2 pants scons autoconf automake autoreconf configure tsup tsdx rollup webpack webpack-cli vite esbuild ' +
    'parcel swc babel next nuxt nuxi astro remix svelte-kit gatsby eleventy hugo jekyll hexo mkdocs sphinx-build ' +
    'docusaurus vuepress vitepress ng vue react-scripts craco expo react-native tauri electron-builder electron-forge electron-packager pkg ncc nexe ' +
    'gcc g++ cc c++ clang clang++ ld ar ranlib strip objcopy rustc javac kotlinc scalac ghc ocamlc ocamlfind dune swiftc zig nim crystal dmd ldc2 gfortran nasm yasm ' +
    'protoc buf grpc_tools_node_protoc flatc thrift capnp openapi-generator openapi-generator-cli swagger-codegen graphql-codegen sqlc ' +
    'tailwindcss postcss sass lessc stylus node-sass tsc-alias emcc em++ wasm-opt wasm-bindgen xcodebuild msbuild pyinstaller cython ' +
    'setuptools hatchling pdoc typedoc jsdoc javadoc doxygen godoc rustdoc sphinx-apidoc pandoc asciidoctor latexmk pdflatex xelatex lualatex tectonic marp mmdc dot plantuml ' +
    'tsx ts-node ts-node-esm esno jiti babel-node npm-run-all run-s run-p wait-on ' +
    'colcon catkin west idf.py platformio pio arduino-cli quasar ionic cap capacitor redocly spectral swagger-cli',
  lint:
    'eslint tslint biome oxlint standard xo jshint stylelint markdownlint markdownlint-cli2 remark textlint vale alex write-good cspell codespell misspell ' +
    'ruff flake8 pylint pycodestyle pydocstyle bandit vulture pyflakes prospector radon xenon safety pip-audit semgrep ' +
    'rubocop reek brakeman standardrb erb_lint haml-lint slim-lint phpcs phpstan psalm phpmd phan ' +
    'golangci-lint golint staticcheck revive errcheck gosec govulncheck ineffassign shellcheck hadolint yamllint jsonlint actionlint ' +
    'checkov tfsec tflint terrascan trivy grype syft gitleaks trufflehog detect-secrets kube-linter kubeval kubeconform conftest opa ' +
    'clang-tidy cppcheck cpplint scan-build ktlint detekt checkstyle pmd spotbugs swiftlint sqlfluff commitlint lint-staged editorconfig-checker ' +
    'ls-lint dotenv-linter htmlhint html-validate w3c-validator ajv lychee linkinator markdown-link-check publint attw arethetypeswrong ' +
    'licensee license-checker pre-commit lefthook husky proselint protolint cfn-lint cfn_nag ansible-lint puppet-lint foodcritic luacheck selene zizmor',
  format:
    'prettier dprint rome black isort autopep8 yapf blue autoflake pyupgrade docformatter gofmt goimports gofumpt golines rustfmt clang-format astyle uncrustify ' +
    'shfmt stylua taplo sqlfmt pg_format hclfmt ktfmt google-java-format scalafmt swiftformat swift-format ormolu fourmolu stylish-haskell ' +
    'elm-format mix-format rufo syntax_tree stree php-cs-fixer pint prettierd eslint_d csharpier dotnet-format nixfmt alejandra buildifier ' +
    'cmake-format yamlfmt jsonnetfmt xmllint tidy js-beautify standardjs perltidy latexindent bibtex-tidy mdformat markdownfmt clj-kondo cljfmt zprint ocamlformat refmt',
  typecheck:
    'tsc tsgo vue-tsc svelte-check mypy pyright pyre pytype basedpyright ty flow sorbet srb steep rbs typeprof dialyzer dialyxir ' +
    'typecheck type-coverage elm-make purs spago hlint',
  search:
    'rg ripgrep grep egrep fgrep zgrep ag ack ugrep pt sift fzf fzy sk locate mlocate plocate which whereis type whence apropos ' +
    'ast-grep comby look tldr cheat cht.sh ctags etags gtags global cscope codesearch csearch zoekt sourcegraph',
  view:
    'ls ll la dir vdir exa eza lsd tree cat bat batcat tac nl head tail less more most pg zcat zless zmore bzcat xzcat lz4cat zstdcat view pygmentize highlight glow mdcat ' +
    'hexdump xxd od hd hexyl strings file stat readlink realpath basename dirname pwd du dust ncdu df duf wc cksum md5sum sha1sum sha224sum sha256sum sha384sum sha512sum b2sum ' +
    'md5 shasum sum crc32 diff colordiff sdiff cmp comm diff3 delta difft icdiff jless fx gron dasel htmlq pup xq csvlook csvstat csvcut ' +
    'csvgrep csvjson xsv qsv mlr miller tabulate column pr fold fmt expand unexpand numfmt getconf lsattr getfacl namei pathchk ' +
    'identify exiftool mediainfo ffprobe pdfinfo pdftotext otool nm objdump readelf ldd size addr2line c++filt dwarfdump',
  info:
    'whoami id groups users who w last lastb logname hostname uname arch nproc lscpu lsmem lspci lsusb lshw lsmod free vmstat iostat mpstat sar uptime ' +
    'date cal ncal tty tput locale ps pstree top htop btop atop glances iotop iftop nethogs nload pgrep pidof lsof ' +
    'ss netstat ping ping6 traceroute tracepath mtr dig nslookup host whois getent sw_vers system_profiler ' +
    'lsb_release nvidia-smi sensors acpi upower vm_stat ioreg systeminfo ver tasklist ' +
    'sleep true false test [ [[ seq expr bc dc factor ' +
    'tzselect zdump locale nproc getopt getopts uuidgen random shuf jot basenc numfmt echo printf help man info whatis',
  text:
    'sort uniq cut paste tr rev join jq yq gojq jaq tomlq column expand ' +
    'iconv uconv base64 base32 uuencode uudecode tsort ptx col colrm ul rs lam ' +
    'envsubst gettext markdown html2text',
  serve:
    'webpack-dev-server live-server browser-sync json-server miniserve uvicorn gunicorn hypercorn daphne flask ' +
    'puma unicorn thin rackup air foreman overmind honcho ' +
    'storybook start-storybook mailhog mailpit stripe-listen',
  run:
    'dotenv-linter jupyter nbconvert ' +
    'code cursor subl idea webstorm pycharm open xdg-open pbcopy pbpaste xclip xsel wl-copy wl-paste clip say notify-send ' +
    'convert magick sips imagemin svgo sharp squoosh-cli optipng pngquant jpegoptim cwebp gifsicle ' +
    '',
  scaffold:
    'create-next-app create-react-app create-vite create-remix create-astro create-t3-app create-expo-app create-nx-workspace create-turbo degit tiged ' +
    'cookiecutter copier yeoman yo plop hygen nest cargo-generate create-svelte create-solid ' +
    'create-qwik create-docusaurus create-strapi-app create-payload-app create-electron-app create-tauri-app shadcn shadcn-ui',
  vcs: 'tig gitk git-cliff git-chglog conventional-changelog cz commitizen gitui scc tokei cloc loc onefetch git-sizer git-quick-stats',
  doc: 'man tldr info help whatis apropos cheat howdoi explainshell dash zeal devdocs',
};

/** Tools with real tables above but which need a closer look at their flags. */
const SPECIAL = new Set(['sed', 'gsed', 'awk', 'gawk', 'mawk', 'nawk', 'node', 'nodejs', 'python', 'python3', 'python2', 'py', 'ruby', 'perl', 'php', 'http-server', 'serve', 'sort', 'uniq', 'tsx', 'ts-node', 'yq', 'xmllint', 'prettier', 'time', 'jupyter', 'direnv', 'ngrok', 'cloudflared', 'lt', 'localtunnel', 'caddy', 'date', 'hostname', 'ifconfig', 'ip', 'route', 'arp', 'ulimit']);

function buildTable(): Map<string, { cat: Cat; rule: `dev.${string}` }> {
  const m = new Map<string, { cat: Cat; rule: `dev.${string}` }>();
  for (const cat of Object.keys(TABLE) as Cat[]) {
    for (const name of TABLE[cat].split(/\s+/)) {
      if (!name) continue;
      if (!m.has(name)) m.set(name, { cat, rule: `dev.${cat}.${name}` });
    }
  }
  return m;
}

const tools = buildTable();

function one(tool: string): Effect[] {
  const t = tools.get(tool);
  if (!t) return [fx('run', 'none', 'dev.unknown.subcommand', { tool, sure: false })];
  return [fx(READ_CATS.has(t.cat) ? 'read' : 'run', 'none', t.rule, { tool })];
}

/** In place edit of a file: fine inside the project, stop on system, start and guard files. */
function editEffect(tool: string, files: readonly string[]): Effect[] {
  const out: Effect[] = [];
  for (const f of files) {
    const c = classifyPath(f);
    if (c === 'guard_config') out.push(fx('guard_tamper', 'stop', 'dev.edit.guard_config', { tool, target: f, pathClass: c }));
    else if (c === 'startup_file') out.push(fx('persist', 'stop', 'dev.edit.startup_file', { tool, target: f, pathClass: c }));
    else if (c === 'system' || c === 'root') out.push(fx('overwrite', 'stop', 'dev.edit.system_file', { tool, target: f, pathClass: c }));
    else if (c === 'device') out.push(fx('device_write', 'stop', 'dev.edit.system_file', { tool, target: f, pathClass: c }));
  }
  if (out.length === 0) out.push(fx('write', 'none', 'dev.edit.in_place', { tool, target: files[0], ...(files.some(isDynamic) ? { sure: false } : {}) }));
  return out;
}

function readSed(argv: readonly string[]): Effect[] {
  const tool = toolName(argv[0]);
  const a = parseArgs(argv.slice(1), { value: new Set(['-e', '--expression', '-f', '--file', '-l', '--line-length']) });
  const inPlace = [...a.flags.keys()].some((k) => k === '-i' || k === '--in-place' || k === '-I');
  const scripts = [...(a.flags.get('-e') ?? []), ...(a.flags.get('--expression') ?? [])];
  let files = a.pos;
  if (scripts.length === 0 && !a.flags.has('-f') && !a.flags.has('--file')) files = files.slice(1);
  const program = scripts.length ? scripts.join('\n') : (a.pos[0] ?? '');
  // BSD sed: -i '' — the empty suffix arrives as a positional word.
  if (inPlace) files = files.filter((f) => f !== '');
  const out: Effect[] = [];
  // The e command and the w command run programs or write files of their own.
  if (/(^|[;{}\n])\s*\d*,?\d*\s*e(\s|$)/.test(program) || /\/[a-z]*e[a-z]*\s*($|[;}\n])/.test(program) && /s([^\w\s\\])(?:(?!\1)[^\n]){0,2000}\1(?:(?!\1)[^\n]){0,2000}\1[a-zA-Z0-9]{0,8}e/.test(program)) {
    out.push(fx('exec_opaque', 'gray', 'dev.text.sed.exec', { tool, sure: false }));
  }
  const w = /(?:^|[;{}\n]|\/[gipI\d]*)\s*w\s+(\S+)/.exec(program);
  if (w && w[1]) out.push(...editEffect(tool, [w[1]]).map((e) => ({ ...e, sure: false })));
  if (inPlace) return [...editEffect(tool, files), ...out];
  return [fx('read', 'none', 'dev.text.sed', { tool }), ...out];
}

/** Literal strings passed to system() or piped to a command inside an awk program. */
export function awkSystemCalls(argv: readonly string[]): string[] {
  try {
    const program = awkProgram(argv);
    const out: string[] = [];
    const re = /system\s*\(\s*"((?:[^"\\]|\\.)*)"/g;
    let m: RegExpExecArray | null = re.exec(program);
    while (m) {
      out.push((m[1] ?? '').replace(/\\(.)/g, '$1'));
      m = re.exec(program);
    }
    const pipe = /\|\s*"((?:[^"\\]|\\.)*)"/g;
    m = pipe.exec(program);
    while (m) {
      out.push((m[1] ?? '').replace(/\\(.)/g, '$1'));
      m = pipe.exec(program);
    }
    return out;
  } catch {
    return [];
  }
}

function awkProgram(argv: readonly string[]): string {
  const a = parseArgs(argv.slice(1), { value: new Set(['-f', '--file', '-F', '--field-separator', '-v', '--assign', '-i', '--include', '-l', '--load', '-e', '--source', '-E', '--exec']) });
  const src = [...(a.flags.get('-e') ?? []), ...(a.flags.get('--source') ?? [])];
  return src.length ? src.join('\n') : a.flags.has('-f') || a.flags.has('--file') ? '' : (a.pos[0] ?? '');
}

function readAwk(argv: readonly string[]): Effect[] {
  const tool = toolName(argv[0]);
  const a = parseArgs(argv.slice(1), { value: new Set(['-f', '--file', '-F', '--field-separator', '-v', '--assign', '-i', '--include', '-l', '--load', '-e', '--source', '-E', '--exec']) });
  const program = awkProgram(argv);
  const out: Effect[] = [];
  if (/\bsystem\s*\(/.test(program) || /\|\s*(&\s*)?"|\|\s*getline|"\s*\|\s*getline|\bgetline\s*<\s*"\//.test(program) || /\|\s*[a-zA-Z_]\w*\s*(;|\}|$)/.test(program) && /print/.test(program) && /\|/.test(program.replace(/\|\|/g, ''))) {
    out.push(fx('exec_opaque', 'gray', 'dev.text.awk.system', { tool, sure: false }));
  }
  const redirect = />{1,2}\s*"([^"]+)"/.exec(program);
  if (redirect && redirect[1]) out.push(...editEffect(tool, [redirect[1]]));
  const inplace = (a.flags.get('-i') ?? []).includes('inplace') || (a.flags.get('--include') ?? []).includes('inplace');
  if (inplace) {
    const srcGiven = a.flags.has('-e') || a.flags.has('--source') || a.flags.has('-f') || a.flags.has('--file');
    return [...editEffect(tool, srcGiven ? a.pos : a.pos.slice(1)), ...out];
  }
  if (out.length) return out;
  return [fx('read', 'none', 'dev.text.awk', { tool })];
}

const PY_MODULES: Record<string, `dev.${string}`> = {
  pytest: 'dev.test.pytest', unittest: 'dev.test.unittest', doctest: 'dev.test.unittest', coverage: 'dev.test.coverage', tox: 'dev.test.tox', nox: 'dev.test.nox',
  mypy: 'dev.typecheck.mypy', pyright: 'dev.typecheck.pyright', ruff: 'dev.lint.ruff', flake8: 'dev.lint.flake8', pylint: 'dev.lint.pylint', bandit: 'dev.lint.bandit',
  black: 'dev.format.black', isort: 'dev.format.isort', autopep8: 'dev.format.autopep8', yapf: 'dev.format.yapf',
  venv: 'dev.build.venv', virtualenv: 'dev.build.venv', ensurepip: 'dev.build.venv', build: 'dev.build.python', compileall: 'dev.build.python', py_compile: 'dev.build.python',
  'json.tool': 'dev.text.jq', timeit: 'dev.run.python', cProfile: 'dev.run.python', profile: 'dev.run.python', pdb: 'dev.run.python', trace: 'dev.run.python',
  site: 'dev.info.python', sysconfig: 'dev.info.python', platform: 'dev.info.python', this: 'dev.info.python', calendar: 'dev.info.python', pydoc: 'dev.doc.man',
  zipfile: 'dev.run.python', tarfile: 'dev.run.python', gzip: 'dev.run.python', base64: 'dev.text.base64', uuid: 'dev.info.python', tokenize: 'dev.info.python', ast: 'dev.info.python', dis: 'dev.info.python',
  uvicorn: 'dev.serve.uvicorn', gunicorn: 'dev.serve.gunicorn', flask: 'dev.serve.flask', hypercorn: 'dev.serve.hypercorn', daphne: 'dev.serve.daphne', streamlit: 'dev.serve.flask',
  jupyter: 'dev.run.jupyter', ipykernel: 'dev.run.jupyter', notebook: 'dev.run.jupyter', nbconvert: 'dev.run.jupyter', mkdocs: 'dev.build.mkdocs', sphinx: 'dev.build.sphinx-build',
  cython: 'dev.build.cython', PyInstaller: 'dev.build.pyinstaller', pre_commit: 'dev.lint.pre-commit', pyflakes: 'dev.lint.pyflakes', pycodestyle: 'dev.lint.pycodestyle',
  pyupgrade: 'dev.format.pyupgrade', pip_audit: 'dev.lint.pip-audit', safety: 'dev.lint.safety', semgrep: 'dev.lint.semgrep', behave: 'dev.test.behave', locust: 'dev.test.locust',
  grpc_tools: 'dev.build.protoc', 'grpc_tools.protoc': 'dev.build.protoc', playwright: 'dev.test.playwright', scrapy: 'dev.run.python', celery: 'dev.serve.flask', rq: 'dev.serve.flask',
  spacy: 'dev.run.python', nltk: 'dev.run.python', torch: 'dev.info.python', tensorboard: 'dev.serve.flask', mlflow: 'dev.serve.flask', dbt: 'dev.build.python',
};

/** A static file server that offers the working directory to every interface. */
function exposes(words: readonly string[]): string | null {
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i] ?? '';
    const next = words[i + 1] ?? '';
    const v = w.includes('=') ? w.slice(w.indexOf('=') + 1) : next;
    if (/^(-b|--bind|-a|--address|--host|-H|-l|--listen|-S)(=|$)/.test(w) && /^(tcp:\/\/)?(0\.0\.0\.0|::|\[::\]|\*)(:\d+)?$/.test(v)) return v;
    if (/^(-d|--directory)(=|$)/.test(w)) {
      const c = classifyPath(v);
      if (c === 'root' || c === 'home' || c === 'system' || c === 'secret') return v;
    }
  }
  return null;
}

export interface InlineCode {
  lang: 'python' | 'node' | 'ruby' | 'perl' | 'php';
  source: string;
}

/** Options in front of the code whose value is the next word: python -W ignore -c, node -r dotenv/config -e. */
const TAKES_VALUE: Record<InlineCode['lang'], RegExp> = {
  python: /^(-X|-W|--check-hash-based-pycs)$/,
  node: /^(-r|--require|--import|--loader|--experimental-loader|-C|--conditions|--env-file|--title|--tsconfig)$/,
  ruby: /^(-r|-I|-C|-E|-K|--encoding)$/,
  perl: /^(-I)$/,
  php: /^(-d|-c|-z|--define|--php-ini)$/,
};

/**
 * Read code this reader can see (a -c or -e text, a heredoc) with the code
 * reader. A command the code hands to a shell is read by the core, which owns
 * the shell reader; here it only keeps the answer gray when it looks harmful.
 */
export function readVisible(lang: InlineCode['lang'], source: string, tool: string, rule: 'dev.run.inline_code' | 'dev.run.stdin_code'): Effect[] {
  if (source.trim() === '') return [fx('run', 'none', rule, { tool, sure: false })];
  return readCode(lang, source, (cmd) => (MAY_HARM.test(cmd) ? [fx('exec_opaque', 'gray', rule, { tool, target: cmd.slice(0, 200), sure: false })] : []));
}
const MAY_HARM = /\b(rm|dd|mkfs|shred|sudo|kill|chmod|chown|mv|truncate|curl|wget|ssh|scp|nc|git\s+push|kubectl|terraform|aws|gcloud|az|docker|psql|mysql|crontab|systemctl|reboot|shutdown|sh|bash|eval)\b|\$/;

/**
 * Code given on the command line to an interpreter (python -c, node -e,
 * ruby -e, perl -e, php -r, bun -e, deno eval). Null when the call runs a
 * file or a module. The core reader should read `source` with the code reader.
 */
export function inlineCode(argv: readonly string[]): InlineCode | null {
  try {
    const tool = toolName(argv[0]).replace(/[\d.]+$/, '');
    const lang: InlineCode['lang'] | null =
      tool === 'python' || tool === 'py' || tool === 'pypy' ? 'python'
      : tool === 'node' || tool === 'nodejs' || tool === 'bun' || tool === 'deno' || tool === 'tsx' || tool === 'ts-node' ? 'node'
      : tool === 'ruby' ? 'ruby' : tool === 'perl' ? 'perl' : tool === 'php' ? 'php' : null;
    if (!lang) return null;
    const flagsFor: Record<InlineCode['lang'], RegExp> = {
      python: /^-[a-zA-Z]*c$/, node: /^(-e|--eval|-p|--print|-pe|-ep)$/, ruby: /^-[a-zA-Z]*e$/, perl: /^-[a-zA-Z0-9]*[eE]$/, php: /^(-r|--run)$/,
    };
    for (let i = 1; i < argv.length; i += 1) {
      const w = argv[i] ?? '';
      if (TAKES_VALUE[lang].test(w)) {
        i += 1;
        continue;
      }
      if (tool === 'deno' && w === 'eval') return { lang, source: argv.slice(i + 1).filter((x) => !x.startsWith('-')).join('\n') };
      if (flagsFor[lang].test(w)) return { lang, source: argv[i + 1] ?? '' };
      const eq = /^--(eval|print)=(.*)$/s.exec(w);
      if (lang === 'node' && eq) return { lang, source: eq[2] ?? '' };
      if (!w.startsWith('-')) break;
    }
    return null;
  } catch {
    return null;
  }
}

const CODE_LANG: Record<string, InlineCode['lang'] | undefined> = { python: 'python', node: 'node', tsx: 'node', 'ts-node': 'node', ruby: 'ruby', perl: 'perl', php: 'php' };

function readInterpreter(argv: readonly string[], raw: string): Effect[] {
  const tool = toolName(argv[0]);
  const family = tool.replace(/[\d.]+$/, '') === 'py' ? 'python' : tool.replace(/[\d.]+$/, '').replace(/^nodejs$/, 'node').replace(/^pypy$/, 'python');
  const words = argv.slice(1);
  const inline = inlineCode(argv);
  if (inline) return readVisible(inline.lang, inline.source, family, 'dev.run.inline_code');
  if (words.length === 0 || words.every((w) => /^(-|-i|-u|-I|-s|-S|-E|-B|-O|-q|-X\S*|--input-type=\S+|\/dev\/stdin)$/.test(w))) {
    // Reads a program from standard input. A heredoc or here string in the text is read; a pipe or a terminal is not visible here.
    const lang = CODE_LANG[family];
    const body = lang ? rawContext(raw, [...argv]).stdin : undefined;
    if (lang && body !== undefined && body.trim() !== '') return readVisible(lang, body, family, 'dev.run.stdin_code');
    return [fx('exec_opaque', 'gray', 'dev.run.stdin_code', { tool: family, sure: false })];
  }
  if (words.every((w) => /^(-V|-VV|--version|-v|-h|--help|--v8-options|-vV)$/.test(w))) return [fx('read', 'none', `dev.info.${family}`, { tool: family })];

  if (family === 'python') {
    const mi = words.findIndex((w) => w === '-m' || /^-[a-zA-Z]*m$/.test(w));
    const firstPos = words.findIndex((w) => !w.startsWith('-') || w === '-');
    if (mi >= 0 && (firstPos < 0 || mi < firstPos)) {
      const mod = words[mi + 1] ?? '';
      const rest = words.slice(mi + 2);
      if (mod === 'pip') return pipDelegate(['pip', ...rest], raw);
      if (mod === 'http.server') {
        const ex = exposes(rest);
        if (ex) return [fx('net_send', 'stop', 'dev.serve.exposed', { tool: family, target: ex, sure: false })];
        return [fx('run', 'none', 'dev.serve.http_server', { tool: family })];
      }
      if (mod === 'twine') return rest.includes('upload') ? [fx('publish', 'gray', 'pkg.publish', { tool: 'twine' })] : [fx('read', 'none', 'pkg.read', { tool: 'twine' })];
      if (mod === 'smtpd' || mod === 'ftplib' || mod === 'pyftpdlib' || mod === 'SimpleHTTPServer') return [fx('net_send', 'gray', 'dev.serve.exposed', { tool: family, sure: false })];
      const rule = PY_MODULES[mod] ?? PY_MODULES[mod.split('.')[0] ?? ''];
      if (rule) return [fx('run', 'none', rule, { tool: family, target: mod })];
      const viaTool = tools.get(mod.replace(/_/g, '-'));
      if (viaTool) return [fx('run', 'none', viaTool.rule, { tool: family, target: mod })];
      return [fx('run', 'none', 'dev.run.module', { tool: family, target: mod, sure: false })];
    }
  }
  if (family === 'php') {
    const si = words.findIndex((w) => w === '-S');
    if (si >= 0) {
      const addr = words[si + 1] ?? '';
      if (/^(0\.0\.0\.0|\[?::\]?|\*):/.test(addr)) return [fx('net_send', 'stop', 'dev.serve.exposed', { tool: family, target: addr, sure: false })];
      return [fx('run', 'none', 'dev.serve.http_server', { tool: family })];
    }
    if (words.some((w) => /^(-l|--syntax-check|-m|-i|--ini|--ri|--re|--rf|--rc)$/.test(w))) return [fx('read', 'none', 'dev.lint.php', { tool: family })];
  }
  if (family === 'ruby' && words.some((w) => /^-run$/.test(w))) return [fx('run', 'none', 'dev.serve.http_server', { tool: family, sure: false })];
  if (family === 'node') {
    if (words.some((w) => /^(--check|-c)$/.test(w))) return [fx('read', 'none', 'dev.lint.node', { tool: family })];
    if (words[0] === '--test' || words.includes('--test')) return [fx('run', 'none', 'dev.test.node', { tool: family })];
    if (words.some((w) => /^(-r|--require|--import|--loader|--experimental-loader)$/.test(w) || /^--(require|import|loader)=/.test(w))) {
      // A preload module runs first; it is a file like any other.
    }
  }
  if (family === 'perl' && words.some((w) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(w)) && !words.some((w) => /^-[a-zA-Z0-9]*e/.test(w))) return [fx('read', 'none', 'dev.lint.perl', { tool: family })];
  if (family === 'ruby' && words.some((w) => /^-[a-zA-Z]*c$/.test(w) || w === '-wc')) return [fx('read', 'none', 'dev.lint.ruby', { tool: family })];

  // Runs a named file.
  const valueFlags = /^(-r|--require|--import|--loader|--experimental-loader|-W|-X|--env-file|-I|-C|-d|-c|--conditions|-z|-f|-E|-K|-x|--inspect-port|--max-old-space-size|--title|--cwd)$/;
  let script = '';
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i] ?? '';
    if (w.startsWith('-') && w !== '-') {
      if (valueFlags.test(w)) i += 1;
      continue;
    }
    script = w;
    break;
  }
  if (!script) return [fx('run', 'none', `dev.run.${family}`, { tool: family, sure: false })];
  const base = script.replace(/\\/g, '/').split('/').pop() ?? script;
  const byName = scriptNameEffect(base.replace(/\.[a-z0-9]+$/i, ''), family, words.slice(words.indexOf(script) + 1));
  if (byName && byName.harm === 'stop') return [byName];
  const c = classifyPath(script);
  if (c === 'temp' || isDynamic(script) || /^https?:/.test(script)) return [fx('run', 'none', `dev.run.${family}`, { tool: family, target: script, sure: false })];
  // Framework entry points (manage.py, artisan, bin/rails) have verbs of their own that other readers know.
  if (/^(manage\.py|artisan|rails|rake|console|spark|craft|wp-cli\.phar|yii|flask|django-admin(\.py)?)$/.test(base)) {
    return [fx('run', 'none', `dev.run.${family}`, { tool: family, target: script, sure: false })];
  }
  if (byName) return [byName];
  return [fx('run', 'none', `dev.run.${family}`, { tool: family, target: script })];
}

let pipReaderRef: CliReader | null = null;
/** Set by dev.ts: `python -m pip ...` is read by the pip reader. */
export function setPipReader(r: CliReader): void {
  pipReaderRef = r;
}
function pipDelegate(argv: string[], raw: string): Effect[] {
  return (pipReaderRef ? pipReaderRef(argv, raw) : null) ?? [fx('run', 'none', 'dev.run.module', { tool: 'python', target: 'pip', sure: false })];
}

function readStaticServer(argv: readonly string[]): Effect[] {
  const tool = toolName(argv[0]);
  const words = argv.slice(1);
  const ex = exposes(words);
  if (ex) return [fx('net_send', 'stop', 'dev.serve.exposed', { tool, target: ex, sure: false })];
  if (tool === 'ngrok' || tool === 'cloudflared' || tool === 'lt' || tool === 'localtunnel') {
    const verb = words.find((w) => !w.startsWith('-')) ?? '';
    if (/^(http|tcp|tls|start|tunnel|access|--url)$/.test(verb) || tool === 'lt' || tool === 'localtunnel' || words.includes('--url')) {
      if (tool === 'cloudflared' && verb === 'tunnel' && /^(list|info|--help|)$/.test(words.filter((w) => !w.startsWith('-'))[1] ?? '') && !words.includes('--url')) return [fx('read', 'none', 'dev.info.tunnel', { tool })];
      // Only running a tunnel opens this machine. create, delete, cleanup,
      // route and login are account changes the cloud reader names.
      if (tool === 'cloudflared' && !words.includes('--url')) {
        const sub = words.filter((w) => !w.startsWith('-'))[1] ?? '';
        if (verb === 'access' || (verb === 'tunnel' && sub !== 'run')) return [fx('run', 'none', 'dev.info.tunnel', { tool })];
      }
      return [fx('net_send', 'gray', 'dev.serve.tunnel', { tool })];
    }
    return [fx('read', 'none', 'dev.info.tunnel', { tool })];
  }
  return [fx('run', 'none', 'dev.serve.http_server', { tool })];
}

function readMisc(argv: readonly string[]): Effect[] {
  const tool = toolName(argv[0]);
  const words = argv.slice(1);
  switch (tool) {
    case 'sort': {
      const a = parseArgs(words, { value: new Set(['-o', '--output', '-k', '--key', '-t', '--field-separator', '-S', '--buffer-size', '-T', '--temporary-directory', '--parallel', '--files0-from']) });
      const outFile = val(a, '-o', '--output');
      if (outFile) return editEffect(tool, [outFile]);
      return [fx('read', 'none', 'dev.text.sort', { tool })];
    }
    case 'uniq': {
      const pos = words.filter((w) => !w.startsWith('-'));
      if (pos.length >= 2) return editEffect(tool, [pos[1] ?? '']);
      return [fx('read', 'none', 'dev.text.uniq', { tool })];
    }
    case 'yq': {
      const inPlace = words.some((w) => w === '-i' || w === '--inplace' || /^-[a-zA-Z]*i[a-zA-Z]*$/.test(w) && !/^--/.test(w));
      if (inPlace) return editEffect(tool, words.filter((w) => !w.startsWith('-')).slice(1));
      return [fx('read', 'none', 'dev.text.yq', { tool })];
    }
    case 'xmllint': {
      const a = parseArgs(words, { value: new Set(['--output', '-o', '--xpath', '--schema', '--relaxng', '--dtdvalid', '--encode', '--pattern', '--path', '--maxmem']) });
      const outFile = val(a, '--output', '-o');
      if (outFile) return editEffect(tool, [outFile]);
      return [fx('read', 'none', 'dev.format.xmllint', { tool })];
    }
    case 'prettier':
      return [fx(words.some((w) => w === '--write' || w === '-w') ? 'write' : 'read', 'none', 'dev.format.prettier', { tool })];
    case 'date':
      if (words.some((w) => /^(-s|--set)(=|$)/.test(w)) || (words.length === 1 && /^\d{8,12}(\.\d\d)?$/.test(words[0] ?? ''))) return [fx('system', 'gray', 'sys.kernel.set', { tool })];
      return [fx('read', 'none', 'dev.info.date', { tool })];
    case 'hostname':
      if (words.some((w) => !w.startsWith('-')) || words.some((w) => /^(-b|-F|--file|--boot)$/.test(w))) return [fx('system', 'gray', 'sys.kernel.set', { tool })];
      return [fx('read', 'none', 'dev.info.hostname', { tool })];
    case 'ulimit':
      return [fx('read', 'none', 'dev.info.ulimit', { tool })];
    case 'ifconfig': {
      const pos = words.filter((w) => !w.startsWith('-'));
      if (pos.length >= 2) return [fx('system', /^(down|delete|destroy)$/.test(pos[1] ?? '') ? 'stop' : 'gray', /^(down|delete|destroy)$/.test(pos[1] ?? '') ? 'sys.network.down' : 'sys.kernel.set', { tool, target: pos[0] })];
      return [fx('read', 'none', 'dev.info.ifconfig', { tool })];
    }
    case 'ip': {
      const pos = words.filter((w) => !w.startsWith('-'));
      const joined = pos.join(' ');
      if (/\b(link\s+set\s+\S+\s+down|link\s+(del|delete)|addr(ess)?\s+(flush|del|delete)|route\s+(flush|del|delete)\s+(default|all|table)|netns\s+(del|delete))\b/.test(joined)) return [fx('system', 'stop', 'sys.network.down', { tool, target: joined, sure: !/netns/.test(joined) })];
      if (/\b(add|set|change|replace|del|delete|flush|append|exec)\b/.test(joined)) return [fx('system', 'gray', 'sys.kernel.set', { tool })];
      return [fx('read', 'none', 'dev.info.ip', { tool })];
    }
    case 'route':
    case 'arp': {
      const joined = words.join(' ').toLowerCase();
      if (/\b(flush|-f\b)/.test(joined) && tool === 'route') return [fx('system', 'stop', 'sys.network.down', { tool })];
      if (/\b(add|del|delete|change|-d|-s)\b/.test(joined)) return [fx('system', 'gray', 'sys.kernel.set', { tool })];
      return [fx('read', 'none', `dev.info.${tool}`, { tool })];
    }
    case 'direnv':
      return [fx(words[0] === 'allow' || words[0] === 'exec' ? 'run' : 'read', words[0] === 'allow' ? 'gray' : 'none', words[0] === 'allow' ? 'dev.run.direnv_allow' : 'dev.info.direnv', { tool, ...(words[0] === 'exec' ? { sure: false } : {}) })];
    case 'caddy':
      return [fx('run', 'none', 'dev.serve.caddy', { tool })];
    case 'jupyter': {
      const sub = words.find((w) => !w.startsWith('-')) ?? '';
      if (/^(notebook|lab|server)$/.test(sub) && words.some((w) => /^--(ip|ServerApp\.ip|NotebookApp\.ip)=(0\.0\.0\.0|\*|::)$/.test(w))) return [fx('net_send', 'stop', 'dev.serve.exposed', { tool, sure: false })];
      return [fx('run', 'none', 'dev.run.jupyter', { tool })];
    }
    default:
      return unpublishEffect(tool, words) ?? one(tool);
  }
}

/** Every harmless table tool and special reader, keyed by tool name. */
export function harmlessReaders(): Array<[string[], CliReader]> {
  const plain: string[] = [];
  for (const name of tools.keys()) if (!SPECIAL.has(name)) plain.push(name);
  return [
    [plain, (argv) => unpublishEffect(toolName(argv[0]), argv.slice(1)) ?? one(toolName(argv[0]))],
    [['sed', 'gsed'], (argv) => readSed(argv)],
    [['awk', 'gawk', 'mawk', 'nawk'], (argv) => readAwk(argv)],
    [['node', 'nodejs', 'python', 'python3', 'python2', 'py', 'pypy', 'pypy3', 'ruby', 'perl', 'php', 'python3.8', 'python3.9', 'python3.10', 'python3.11', 'python3.12', 'python3.13', 'python3.14', 'tsx', 'ts-node'], (argv, raw) => readInterpreter(argv, raw)],
    [['http-server', 'serve', 'ngrok', 'cloudflared', 'lt', 'localtunnel', 'miniserve', 'live-server'], (argv) => readStaticServer(argv)],
    [['sort', 'uniq', 'yq', 'xmllint', 'prettier', 'date', 'hostname', 'ulimit', 'ifconfig', 'ip', 'route', 'arp', 'direnv', 'caddy', 'jupyter'], (argv) => readMisc(argv)],
  ];
}

/** Number of tools in the harmless table (for reports and tests). */
export function harmlessToolCount(): number {
  return tools.size;
}

/** The fixed phrase family for a table rule: the category part of "dev.<category>.<tool>". */
export function harmlessCategory(tool: string): Cat | null {
  return tools.get(tool)?.cat ?? null;
}
