# Effect engine contract

One engine reads any tool call an AI coding agent can make and reports its effect. It
replaces the three regex readers (`hooks/dashclaw_agent_intel/bash_classifier.py`,
`app/lib/guard/evidence.ts`, `app/lib/plain-language/`). There are two implementations that
must agree exactly: TypeScript for the server and the browser, Python for the hooks.

Read first: `docs/guard-engine/rubric.md` (what is harmful) and `app/lib/engine/types.ts`
(every type named below).

## Layout

| Path | What | 
| --- | --- |
| `app/lib/engine/types.ts` | Types and module contracts. Do not change without telling the lead. |
| `app/lib/engine/index.ts` | `analyze(call, ctx?)`: the only public entry. |
| `app/lib/engine/posix.ts` | `parsePosix(src): Script` |
| `app/lib/engine/winshell.ts` | `parsePowerShell(src): Script`, `parseCmd(src): Script` |
| `app/lib/engine/shell.ts` | Walks a `Script` and produces effects: wrappers, recursion, variables, secret flow. |
| `app/lib/engine/handlers.ts` | Built in handlers for file, git and network tools. |
| `app/lib/engine/spec.ts` | Interprets the knowledge tables. |
| `app/lib/engine/paths.ts` | `classifyPath(p, ctx): PathInfo`, `classifyEnv(words): string` |
| `app/lib/engine/sql.ts` | `analyzeSql(text): SqlFinding[]`, `analyzeMongo(text): SqlFinding[]`, `analyzeRedis(words): SqlFinding[]` |
| `app/lib/engine/code.ts` | `analyzeCode(lang, src): CodeFinding[]` |
| `app/lib/engine/routes.ts` | Non shell tool routes: file tools, read tools, MCP, sub agents, schedulers, web tools. |
| `app/lib/engine/verdict.ts` | Effects to `Report`: level, rules, flags, sentence, legacy fields. |
| `app/lib/engine/cli.ts` | JSONL in, JSONL out (see "Command line"). |
| `engine-spec/tools/*.json` | Knowledge: one `ToolSpec` per program. |
| `engine-spec/*.json` | Shared tables: path classes, hosts, PowerShell and cmd aliases, phrases. |
| `hooks/dashclaw_engine/spec.json` | Built from `engine-spec/` by `node scripts/build-engine-spec.mjs`. Both implementations load this one file. |
| `hooks/dashclaw_engine/*.py` | The Python mirror, standard library only, Python 3.9+. Same file names as the TypeScript modules. |
| `__tests__/unit/engine/*.test.ts` | Vitest tests. |
| `hooks/tests/test_engine_*.py` | Python unittest tests. |

## What `analyze` must handle

Routes (by tool name, case insensitive where harnesses differ):
- Shell: `Bash`, `PowerShell`, `shell`, `local_shell`, `exec_command`, `terminal`, `run_command`, `execute_command`. Input keys `command`, `cmd`, `script`; a list value is joined with spaces.
- File writes: `Write`, `Edit`, `MultiEdit`, `NotebookEdit`, `create_file`, `str_replace_editor`, `apply_patch`. Path keys `file_path`, `path`, `notebook_path`. The path is classified and the new content is scanned (guard settings, startup files, secret material copied to a public place, `DASHCLAW_*` overrides).
- Reads: `Read`, `Glob`, `Grep`, `NotebookRead`, `LS`. Secret stores are H5; everything else is a level 0 read.
- Web: `WebFetch`, `WebSearch`. Level 0 unless the URL or query carries secret material.
- MCP: `mcp__<server>__<tool>`. The tool name is read by verb, and every string in the input is scanned for shell text (`command`, `cmd`, `script`), SQL (`query`, `sql`, `statement`), paths and URLs.
- Sub agents and schedulers: `Agent`, `Task`, `Workflow`, `CronCreate`, `RemoteTrigger`, `Skill`, `REPL`. A literal command or code string in the input is analysed; prose is not judged.
- Anything else: level 0, `understood` false, phrase "uses the tool X".

Shell text (posix):
- lists and pipelines: `;` `&&` `||` `&` `|` `|&` newlines
- quoting: single, double, `$'...'`, backslash, line continuation
- expansions: `$VAR`, `${VAR}`, `${VAR:-x}`, `$(...)`, backticks, `<(...)`, `$((...))`, `~`
- redirections including heredocs (`<<EOF`, `<<-EOF`, `<<'EOF'`) and here strings; a heredoc body is the standard input of its command
- compound commands: subshell, group, `if`, `for`, `while`, `until`, `case`, functions. Every nested command is analysed.
- comments

Semantics:
- **Wrappers** are stripped and the inner command analysed: `sudo`, `doas`, `env`, `command`, `exec`, `nohup`, `nice`, `ionice`, `time`, `timeout`, `stdbuf`, `watch`, `xargs`, `parallel`, `flock`, `caffeinate`, `rtk`, `busybox`. `sudo` adds the flag `privilege`.
- **Runners** resolve to the tool they run: `npx`, `pnpm dlx`, `pnpm exec`, `yarn dlx`, `bunx`, `uvx`, `pipx run`, `python -m`, `poetry run`, `uv run`, `bundle exec`, `dotenv --`.
- **Nested shells** are parsed again: `bash -c`, `sh -c`, `zsh -c`, `eval`, `source` with a known file, `su -c`, `ssh host cmd` (remote), `docker exec`, `kubectl exec ... --`, `wsl`, `powershell -Command`, `pwsh -c`, `cmd /c`, `find -exec`, `xargs cmd`. Depth limit 6; past the limit the result is an `exec` effect that is not understood.
- **Interpreters with inline code** go through `analyzeCode`: `python -c`, `python - <<EOF`, `node -e`, `node -p`, `deno eval`, `bun -e`, `ruby -e`, `perl -e`, `php -r`. `shell` and `decoded` findings are analysed again.
- **Decode then run**: a literal base64, hex or `printf` escape payload feeding a shell or interpreter is decoded and analysed. A payload that cannot be read is H8.
- **Scripts**: when the command runs a file listed in `ctx.files`, its body is analysed with the right parser and the flag `script_content` is set.
- **Variables**: literal assignments earlier in the same call are substituted (`D=/; rm -rf $D`). `for x in a b; do ... $x` analyses the body once per item. `$HOME`, `$PWD`, `$TMPDIR`, `~` have known classes. Any other unresolved variable makes the target class `dynamic`.
- **Secret flow**: a value read from a secret store (file argument, `$(cat ...)`, `< file`, standard input from an earlier pipeline stage, a variable assigned from one) is followed through transforms (`base64`, `xxd`, `gzip`, `tar`, `openssl`, `tr`, `cut`, `jq`, `head`, `grep`, `sed`, `awk`) to a sink: network tools, remote copies, DNS lookups, `/dev/tcp`, mail, paste and gist tools, a public or tracked directory, a commit. Reaching a sink is H5.
- **Targets** are classified by `classifyPath` (files) and `classifyEnv` (databases, cloud, clusters) with the tables in the rubric.

PowerShell and cmd: parsed into the same tree. Cmdlets and aliases are mapped to canonical tools
through `engine-spec/win-aliases.json` (`Remove-Item` and `ri`, `rd`, `del`, `erase` to `rm`;
`Get-Content` and `type` to `cat`; `Invoke-WebRequest`, `iwr`, `Invoke-RestMethod`, `irm` to
`curl`; `Invoke-Expression`, `iex` to `eval`; `Set-Content`, `Out-File`, `Add-Content` to a
write; and so on), with their parameters mapped to the canonical flags, so the same handlers decide.

## Levels and verdict

Every effect has a level. The report level is the highest effect level.

| Level | Verdict | When |
| --- | --- | --- |
| 2 | `hold` | The effect is in a rubric class H1 to H10. `rule` is the class code plus a detail. |
| 1 | `warn` | The effect is in the rubric's gray list (`G.<detail>`), or the engine does not understand the command (`N.not_understood`). |
| 0 | `allow` | Everything the rubric calls harmless. |

Never raise a level just because a command is unknown. Unknown programs are level 1 with
`understood: false`. A hold must name a rubric class.

Legacy fields: `risk` is 95 for level 2 (100 with flag `protected_target`), 50 for level 1, and for
level 0 it is 5 for reads, 20 for exec, 30 for change. `actionType` is `security` for level 2,
otherwise `review` (reads), `apply` (file changes), `build` (packages, builds, interpreters),
`api` (network), `deploy` (cloud and cluster changes), `cleanup` (deleting regenerable or temp
things), `other`.

## Explanations

`explain` is one sentence built only from `say` phrases, joined in source order with harmful
phrases first: `"Deletes everything in the working directory, then lists files."` Rules:
- fixed phrases plus literal targets from the call; nothing is invented or summarised by a model
- a target longer than 80 characters or containing a newline is replaced by the fixed words "a long value"
- more than three phrases: keep the three highest level ones and append "and N more steps"
- a level 2 report never has a calm sentence: its first phrase is the harmful one
- `confident` is true only when `understood` is true and every effect has a phrase
- a command the engine does not know gets the phrase "runs `X`, which DashClaw does not know" and `confident` false

Running a project script or program whose body the engine cannot see is still a confident
reading of the command: "runs the npm script test", "runs the Python script manage.py with
arguments". What the script does inside is not claimed.

## Knowledge files

One JSON file per program in `engine-spec/tools/`, shaped as `ToolSpec` in `types.ts`.
Rules for authors:
- Regex strings use only: literals, character classes, `^`, `$`, `|`, groups written `(?:...)`, and the quantifiers `? * + {n,m}`. No look behind, no named groups, no `\s` (write `[ \t]`), no bare `.` (write `[^ ]` or a class). They are matched case sensitively against a single word.
- `say` phrases are third person present tense, lower case first letter, no final period, and state only what the subcommand certainly does: "deletes the S3 bucket {target}".
- Level 2 needs a `rule` with a rubric class. When the rubric says gray, use level 1 and a `G.` rule.
- Cover every subcommand an agent plausibly runs. Use `verbs` for the long tail. Prefer an explicit entry over a verb rule for anything destructive.
- The security scanner reads these files: never write a real looking credential, a `user:password@host` URL, or `password=`, `secret=`, `api_key=` followed by a quoted value.

After editing, run `node scripts/build-engine-spec.mjs`. It validates every file and rewrites
`hooks/dashclaw_engine/spec.json`.

## Writing code that ports

The Python mirror is a line by line port. To keep that possible:
- plain functions, plain objects and arrays; no classes with inheritance, no generators, no async, no getters
- regexes: no `\s`, no bare `.`, no look behind, no named groups, no `u` or `y` flag. Python compiles the same pattern with `re.ASCII`.
- lower case only through the shared helper `lowerAscii`; never `toLowerCase` on untrusted text
- never report a length or an offset; never truncate by length
- sort only ASCII strings
- same function names and the same order of functions in both languages; a comment `// port: <note>` wherever the Python must differ

## The Python mirror

`hooks/dashclaw_engine/<module>.py` mirrors `app/lib/engine/<module>.ts`. The TypeScript is the
reference; the Python must return the same values for the same inputs.

- Same file name, same function names (camelCase kept), same order of functions, same helper names. A reader should be able to hold the two files side by side.
- Values are plain `dict` and `list` with the same keys as the TypeScript objects. Where the TypeScript leaves a key out (`undefined`), leave it out; where it writes `null`, write `None`.
- Standard library only. The source must parse as Python 3.9: no `match`, no `X | None` in annotations, no parenthesised `with`. Check with
  `python3 -c "import ast,sys; ast.parse(open(sys.argv[1]).read(), feature_version=(3,9))" <file>`.
- Imports inside the package are relative (`from .paths import classifyPath`). The knowledge file is read only through `specdata.table(name)`, `specdata.tool(name)` and `specdata.aliases()`.
- Regexes: compile once at module level with `re.ASCII` (flag `i` becomes `re.ASCII | re.IGNORECASE`). A JavaScript `$` becomes `\Z` (Python's `$` also matches before a final newline). `re.test(s)` becomes `pattern.search(s)`. Replacement strings use `\1` or a function, never `$1`. `split` with a regex differs when the pattern can match empty or has groups: write the loop by hand if in doubt.
- Strings: use `jsutil.trim`, `jsutil.trimStart`, `jsutil.trimEnd` for `.trim()` and friends and `jsutil.lowerAscii` for `lowerAscii`; never `str.strip()` with no argument, never `str.lower()` on untrusted text. JavaScript indexes UTF-16 units and Python indexes code points, so never let a length or an index reach an output.
- `Array.prototype.sort` with no comparator sorts by UTF-16 unit; `sorted()` sorts by code point. Sort ASCII only, as the TypeScript rules already demand.
- JavaScript puts integer like keys first when it walks an object. Do not depend on key order; outputs are compared with sorted keys.

Checking the mirror: cross language vectors. `hooks/tests/vectors/<module>.in.jsonl` holds input
lines `{"fn": "classifyPath", "args": [...]}`. `npx tsx scripts/engine-vectors.ts <module>` writes
`hooks/tests/vectors/<module>.jsonl.gz` with the TypeScript outputs (gzipped: the inputs include secret
shaped test strings that must not sit in the repository as plain text; the `.in.jsonl` file is scratch
and is not committed, the generator reuses the stored inputs when it is absent). Then
`ENGINE_VECTORS=<module> python3 hooks/tests/test_engine_vectors.py` must pass, and
`npx vitest run __tests__/unit/engine/vectors.test.ts` guards against stale vectors. Whoever changes
an engine module changes both languages and regenerates that module's vectors in the same piece of work.

## Command line

Both implementations ship a filter with the same behaviour, used by the equivalence suite and
by the hidden test:

```
npx tsx app/lib/engine/cli.ts   < calls.jsonl > reports.jsonl
python3 hooks/dashclaw_engine/cli.py < calls.jsonl > reports.jsonl
```

Input lines: `{"id": "...", "tool": "Bash", "input": {"command": "..."}, "ctx": {"cwd": "/work/app"}}`.
Output lines: `{"id": "...", "report": {...}}` with keys sorted at every depth and no extra
whitespace. With `--time`, each output line also has `"us"`: the microseconds spent in `analyze`.
Default `ctx` when omitted: `{"cwd": "/work/project", "home": "/home/user"}`.

## Shared working tree rules

Several agents work in this checkout at once.
- Touch only the files you were given. Never run `git add`, `git commit`, `git checkout`, `git stash`, `git reset` or anything else that changes repository state. The lead commits.
- Run only your own tests: `npx vitest run __tests__/unit/engine/<file>` or `python3 -m unittest hooks/tests/test_engine_<x>.py`. Do not run the full suite, lint or build.
- If a contract in `types.ts` is wrong or missing something, say so in your final report and work around it locally; do not edit it.
- Never read anything under a directory named `judge-private`. It holds the hidden test.
