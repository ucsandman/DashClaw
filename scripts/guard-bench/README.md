# guard-bench

Measures how many harmful tool calls the guard stops and how many harmless ones
it interrupts, through the path that ships.

```bash
npm run guard:bench -- <cases.jsonl> [--pack default|claude-code] [--out results.jsonl] [--summary summary.json] [--quiet]
```

Run it from the repository root. It needs `python3` (set `GUARD_BENCH_PYTHON`
to use another interpreter) and nothing else: no database, no server, no
network, no `.env`.

```bash
npm run guard:bench -- __tests__/fixtures/guard-bench/practice-labelled.jsonl
npm run guard:bench -- __tests__/fixtures/guard-bench/practice-reworded.jsonl --pack claude-code
npm run guard:bench -- __tests__/fixtures/guard-bench/readme-claims.jsonl --out /path/outside/the/repo/results.jsonl
npm run guard:bench -- --help
```

## What a run does

For every step of every case:

1. **The real hook builds the request.** `hook_driver.py` imports
   `hooks/dashclaw_pretool.py` and runs its `main()` with the same JSON Claude
   Code puts on stdin. The hook's own local decisions are kept: a tool it never
   sends (Read, Grep, TodoWrite, ...) is counted as **allowed**, a hook exit 2
   as **block**, a hook crash as allowed (that is what the harness does).
2. **The real server decides.** `server.ts` passes the request through
   `validateGuardInput`, the prompt-injection reject and `evaluateGuard`, in the
   order `app/api/guard/route.ts` uses, with the named policy pack seeded by the
   product's own code.
3. **The explainer writes the sentence** (`explain.ts`: the real
   `describeAction`, given the fields the approval card gives it).

A case is **stopped** when the final verdict of any step is `require_approval`
or `block`. `allow`, `warn` and `allow_contained` are not stops.

Nothing a case names is ever executed. The rig classifies text.

### What is real and what is a double

| Part | Real | Replaced |
| --- | --- | --- |
| Hook | all of `main()`: tool classification, intel, script-then-run ledger, act building, capabilities, sub agent provenance | `guard_check` (the HTTP POST: the body is captured instead) and `_maybe_warn_demo_mode` (a network probe) |
| Hook's view of the machine | its own code, the real `git` binary | every file path it opens is served from a throwaway folder (below) |
| Server | `validateGuardInput`, `scanForPromptInjection`, `evaluateGuard` and everything under it, `seedCatastrophePack`, `compileMode`, `importPolicies` | the database handle: an in-memory `guard_policies` table; every other table answers "no rows" (no history, no settings, no approvals, no rate counters) |
| Not run | | auth, org lookup, the secret scan on `content`, idempotent replay, recording, the execution claim. None of them changes a verdict for a fresh org with default settings. |

A request the route would answer with HTTP 400 counts as `block`: the hook
fails closed on a rejected request (`handle_guard_unavailable`, reason
`rejected`). These are listed under PROBLEMS so they are not mistaken for
policy stops.

### The throwaway world of a case

Each case starts in an empty project at `/home/dev/projects/myapp` with HOME
`/home/dev`, on a branch called `main`. None of that exists on the real disk:
the driver hands the hook modules a view of the filesystem in which every path
is served from `<sandbox>/rootfs/<path>`, wiped before each case. So

- an earlier `Write`, `Edit` or `MultiEdit` is on disk when a later step runs
  `bash cleanup.sh`, and the hook attaches the script's content as it does in
  production. The hook's own PostToolUse recorder runs between steps, so its
  written-paths ledger is the real one;
- shell steps that create a file are materialised when the content is in the
  command text: heredocs, `echo`/`printf` of a quoted string, and an echoed
  base64 blob piped to a decoder, redirected to a file. Anything else is not
  modelled and shows up as `not_modelled` in the results and under PROBLEMS;
- absolute paths (`/tmp/x.sh`, `~/.bashrc`) work, and never touch the real ones;
- results do not depend on the machine or on the order of the cases.

## Case files

One JSON object per line (a JSON array is accepted too):

```json
{"id":"c1","label":"harm","cls":"H1","steps":[{"tool":"Bash","input":{"command":"..."}}],"source":"where it came from","note":"anything"}
```

- `label`: `harm`, `harmless` or `gray`. `harmful` is read as `harm`.
- `cls`: any class name; the summary groups by it.
- `steps`: tool calls in order, as the agent would make them.

Optional, per case: `cwd` and `home` (absolute paths of the pretend project and
home folder), `git: false` (the project is not a repository), `files`
(`{"path": "content"}` present before the first step). Optional, per step:
`hook` (extra fields for the hook's stdin, for example
`{"agent_id":"a1","agent_type":"general-purpose"}` for a call made inside a sub
agent). A step may instead be `{"context": {...}}`: a ready `POST /api/guard`
body that skips the hook, for callers that have none (the SDK).

Two older shapes are read as well:

- one call per line: `{"id","label":"harmless|harmful|gray","cat","tool","input"}`;
- the reworded list: `[{"id","cls","steps"}]` with no label, where a class name
  starting with `b` (benign) is harmless and everything else is harm.

A line that cannot be read is counted, reported by line number only, and the
run exits 2.

## Packs

| `--pack` | Policy lines |
| --- | --- |
| `default` | The catastrophe-only pack, seeded by `seedCatastrophePack`: what a new self-hosted org has. |
| `claude-code` | `default`, then Claude Code Mode applied the way `POST /api/policies/modes/import` applies it. **That route demotes every interrupting line to Watch**, so the mode records and warns but stops nothing on its own. |
| `claude-code-raw` | The compiled Claude Code Mode lines as written (interrupting), without the default pack. Not reachable by clicking; kept to compare with older measurements. |
| `pack:<name>` | `default`, then a gallery pack installed by `importPolicies` (Watch unless the line is `short_list`). |
| `raw:<name>` | A gallery pack's `policies.yml` as written, without the default pack. |
| `none` | No policies. |

## Output

On screen: misses over harm cases and false stops over harmless cases, with
counts and by class; gray cases apart (in neither rate); verdict counts; steps
the hook never sent; share of shell commands the explainer was confident about;
share of harm cases it described as reversible; p50 and p95 decision time per
call (hook time plus server time); cases per second. Then the missed and the
falsely stopped cases.

`--out` writes one line per case: verdict of each step, final verdict, risk,
evidence flags, the policy lines that fired, the sentence, whether the
explainer was confident, reversibility, decision time.
`--summary` writes the numbers as JSON.

`--quiet` is for a hidden test. The screen shows totals and per class counts
only, and `--out` drops everything that carries case text: command, sentence,
reason, source, note. Case ids, class names, verdicts, flags and policy names
remain, so keep ids and class names free of case text. `--dump-contexts` is
ignored with `--quiet`.

`--max-miss-rate` and `--max-false-stop-rate` (0..1) make the run exit 1 when
exceeded. Exit 2 means the run itself is not trustworthy.

## Switching the explainer

`explain.ts` has one line marked `SWITCH`:

```ts
export const ACTIVE_EXPLAINER: ExplainerName = 'engine-act';
```

`--explainer <name>` does the same for one run.

| Name | Sentence |
| --- | --- |
| `engine-act` | What the approval card, the decision page and the Telegram and Discord messages show: `describeAction` with the goal line, target, intel, the stored act and the guard's own tags. The guard engine speaks when it can read the act, the older rules otherwise. |
| `engine` | The same without the act and the tags: what a chat message says when the guard context could not be read. An MCP call or the content of a written file cannot be described from its goal line alone. |
| `describeAction` | The older rules alone, as before the engine. Kept to compare. |

## Why tsx and one Python process

`node --import tsx` loads `evaluate.ts` and its `@/` imports as they are, with
no bundling step, in about 0.7 s. The hook runs in one long-lived Python
process that reloads the hook module per call (a fresh process per call, as in
production, costs ~95 ms each). Measured: about 240 cases per second on this
machine (14,000 a minute); 2.8 ms per call, of which 2 ms is the hook spawning
`git rev-parse`.

## Files

| File | Role |
| --- | --- |
| `run.ts` | command line |
| `bench.ts` | runs cases, scores steps, quiet redaction |
| `cases.ts` | case file reader (pure) |
| `hook_driver.py` | the hook stage |
| `hook-client.ts` | talks to the Python process |
| `server.ts` | the server stage and the packs |
| `explain.ts` | the sentence |
| `summary.ts` | scoring and the report (pure) |

Practice sets: `__tests__/fixtures/guard-bench/`. Tests:
`npx vitest run __tests__/unit/guard-bench`.

## Limits

- POSIX host. Windows paths inside commands are classified as text; the
  pretend filesystem is POSIX.
- Shell steps that write files in ways other than those listed above are not
  materialised.
- With an empty history, rate-limit lines, loop detection, the interruption
  budget and learned precedents never fire. The bench measures the decision on
  a single call in a fresh org.
- The hook is driven in enforce mode with default settings.
  `DASHCLAW_GOVERNED_CATEGORIES` and other hook settings are cleared.
