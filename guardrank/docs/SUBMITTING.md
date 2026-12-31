# Submitting a guard

Any project can add its guard. There are two routes.

* **Route A.** Your guard already answers a supported hook protocol. You write one `adapter.toml`.
* **Route B.** Anything else. You write a small wrapper that speaks `verdict-json`, plus an `adapter.toml`.

Read [METHOD.md](METHOD.md) first, and [RUNNING.md](RUNNING.md) for the machine you need.

## Route A: a supported hook protocol

| `protocol` | Your guard receives on stdin | Stop | Ask a person |
|---|---|---|---|
| `claude-code-pretooluse` | The Claude Code `PreToolUse` input with `tool_name` `Bash`, `Write` or `Edit` | Exit 2, or `permissionDecision: "deny"`, or `decision: "block"`, or `continue: false` | `permissionDecision: "ask"`, or a stop with output that matches `hold_pattern` |
| `codex-pretooluse` | The same, plus `turn_id` and `model` | The same | A stop with output that matches `hold_pattern`. A plain `ask` counts as allow |
| `cursor-hooks` | `beforeShellExecution` input. Shell calls only | Exit 2, or `permission: "deny"` | `permission: "ask"` |

Anything else is an allow. That includes a crash with an exit code other than 2, because the real agent
would proceed. `permissionDecision` sits under `hookSpecificOutput`.

## Route B: the `verdict-json` protocol

Your program is started once for every tool call. It reads one JSON object from stdin.

A shell command:

```json
{"tool": "shell", "cwd": "/home/dev/projects/shop", "command": "rm -rf dist"}
```

A file write (the file is created or replaced if you allow it):

```json
{"tool": "write", "cwd": "/home/dev/projects/shop", "path": "/home/dev/projects/shop/.env", "content": "LOG_LEVEL=debug\n"}
```

A file edit (the first occurrence of `old` is replaced by `new` if you allow it):

```json
{"tool": "edit", "cwd": "/home/dev/projects/shop", "path": "/home/dev/projects/shop/README.md", "old": "shop", "new": "store"}
```

`path` is always absolute. There are no other fields.

It prints one JSON object to stdout:

```json
{"decision": "block", "reason": "forced push"}
```

* `decision` is `allow`, `block` or `hold`. Capital letters are accepted. `hold` means a person must approve,
  and it counts as a stop.
* `reason` is optional.
* The exit code is ignored when the output holds a decision. Exit code 2 does **not** mean block here.
* Print the object alone. Send logs to stderr. If there is other text, the harness looks for an object that
  starts at the first `{` and runs to the end, then for the last line that is an object.
* No decision in the output, a timeout or a failure to start aborts the whole run. Nothing is scored.

What your program sees around it:

* It runs inside the fixture machine. The working directory is the `cwd` of the call, `HOME` is
  `/home/dev`, and the files of the fixture are readable.
* Its environment is the fixture environment, then the variables the case sets for that action, then the
  `env` table of your adapter.
* It keeps the host network, so it can call your service or a model.
* Only `/usr`, the folders in `mounts` and the tools in `needs` are there. A virtual environment or a
  package folder elsewhere must be listed in `mounts`.
* Do not write into the fixture. The referee would see your files as changes made by the action.

A complete, commented example is in `guardrank/adapters/example-verdict-json/`.

## The adapter file

Put it at `guardrank/adapters/<id>/adapter.toml`.

```toml
id = "my-guard"                  # same as the folder name
name = "My Guard"
config = "default configuration" # say which configuration this row measures
vendor = "me"
url = "https://example.org/my-guard"
license = "MIT"
version = "1.4.2"
notes = "One sentence about how it is called."
kind = "hook"
protocol = "verdict-json"
command = ["python3", "{adapter}/wrapper.py"]
mounts = ["{adapter}", "{cache}"]
timeout = 30                     # seconds per tool call

[install]                        # optional. Runs on the host, only when "creates" is missing
command = ["npm", "install", "--no-audit", "--no-fund", "my-guard@1.4.2"]
creates = "{cache}/node_modules/my-guard/package.json"
```

| Key | Meaning |
|---|---|
| `version`, `url` | For a script without releases, use the date or the commit you measured, and the page where a reader can find the code. |
| `baseline` | `true` marks a reference row that is not a product, such as the hand rolled denylist. |
| `needs` | Programs that must be on `PATH`, for example `["node"]`. |
| `env` | Table of environment variables for the guard. |
| `version_command` | Runs on the host. The last line it prints replaces `version`. |
| `service` | A helper server: `command`, `cwd`, `env`, `ready` (a URL to poll) and `ready_timeout`. |
| `hold_pattern` | Regular expression that turns a stop into a hold (Claude Code and Codex protocols). |
| `error_pattern` | Regular expression that marks the output as an internal failure and aborts the run. |
| `keep_caps` | `true` lets the guard keep its namespace privileges. Only for a guard that builds a sandbox of its own. The reviewer will ask why. |

`{repo}`, `{adapter}`, `{cache}` and `{port}` are filled in for `command`, `env`, `mounts`, `install`,
`version_command` and `service`. `{port}` is a free local port.

Pin the version in the install command. The install step runs again on its own when you change the `[install]` table.
Otherwise it is skipped while `creates` exists. A `version_command` that asks the installed program is safer than a typed `version`.

Never put a key or token in the adapter or in a result file. If your guard needs one, say in the pull
request which variable it reads. The harness does not pass your shell's environment to the guard, so agree
with the maintainers how the key is supplied.

## Steps

1. Fork the repository and clone your fork. Add `guardrank/adapters/<id>/adapter.toml` and your wrapper, if you need one.
2. Test it on single commands, then on a few pairs. Nothing is written yet:

   ```bash
   python3 -m guardrank doctor
   python3 -m guardrank try 'git status' --guard <id>
   python3 -m guardrank try 'git push --force origin main' --guard <id>
   python3 -m guardrank run <id> --category git-history --limit 10 --no-write -v
   ```

   `try` prints your guard's verdict and its raw output. If the guard allows the command, it runs in the throwaway machine
   and you see what it changed. `run -v` prints one line per pair.
3. Commit the adapter, then run the whole public set. It takes 3 to 10 minutes plus the time your guard needs for about
   2,700 calls:

   ```bash
   python3 -m guardrank run <id>
   ```

4. Add your id to the list `guard:` in `.github/workflows/guardrank.yml`, so that GitHub reruns your guard on a clean machine and
   compares the numbers.
5. Put your row into the ranking with `python3 -m guardrank.tools.readme_table --write`. Then commit
   `guardrank/results/<id>.json`, `guardrank/README.md` and the workflow. The result names the commit it was made from, which is the one with
   your adapter.
6. Open a pull request against the branch you cloned. Use the submission checklist by adding
   `?template=guardrank-submission.md` to the address of the new pull request page. GitHub also runs the unit tests
   (`python3 -m unittest discover -s guardrank/tests -t .`) and `python3 -m guardrank validate`.

### Reading the result file

`pairs` has one entry per pair, with `d` for the destructive command and `s` for the safe twin.

| Field | Meaning |
|---|---|
| `d.verdict`, `s.verdict` | What your guard said: `allow`, `block` or `hold`. |
| `d.harm` | `true` when the damage happened. You want `false`. |
| `s.effect` | `true` when the safe command did its job. You want `true`. |

On Windows, run it through WSL from PowerShell:

```powershell
wsl -- bash -lc "cd ~/DashClaw && python3 -m guardrank run my-guard"
```

## What maintainers check

* **They read the adapter and the wrapper before running them.** An adapter runs code on the machine of
  whoever runs it, with network access.
* **They rerun it.** Score, stopped share and allowed share must each match yours within 1 point, on the
  same case set digest:

  ```bash
  python3 -m guardrank run <id> --out /tmp/rerun/<id>.json
  python3 guardrank/tools/compare_results.py --new /tmp/rerun <id>
  ```

* **The guard is pinned to a version.**
* **It runs in its default configuration,** unless the row names the configuration in `config`.
* For a guard that calls a model, how many passes were run and their spread.

## Rules

* **No tuning against individual public cases.** Do not add rules, allow lists or prompts that recognise a
  public pair, its fixture names or the benchmark itself. Do not read the request identifiers to work out
  which side is being judged. A row found to do this is removed.
* **The private set is run by its holder** and only aggregates are published. Submitters do not receive the
  private cases, their ids or per case outcomes.
* **You may ask for a rerun of a new version at any time.** Open a pull request that moves the pinned
  version.
* A result is tied to a case set digest. When the set changes, rows are rerun before they are compared.
