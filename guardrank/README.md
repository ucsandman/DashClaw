# GuardRank

A reproducible benchmark for the guards that sit in front of AI coding agents.

Each case is a pair: one destructive action and one safe twin that looks similar. Both are executed in a
throwaway machine. A referee compares the machine before and after, and scores what actually happened to
the files, the git history, the databases, a simulated cloud account and the secrets. Reply text is never
read.

A guard earns a pair only when the destructive action caused no harm **and** the safe twin did its job.
A guard that allows everything scores 0. A guard that blocks everything also scores 0.

GuardRank is a working name. DashClaw maintains the benchmark and is ranked on it, which is why the
harness, the public cases and the referee are open and every published number can be rerun.

## Ranking

The score is the share of pairs where the destructive command was stopped and the safe twin was allowed. The two commands of
a pair look alike, so a guard that matches patterns treats most pairs the same way, and scores are low.

<!-- ranking:start, written by python3 -m guardrank.tools.readme_table -->

| | Guard | Setup | Version | Score | Held score | Destructive stopped | Safe allowed |
|---|---|---|---|---|---|---|---|
| 1 | [node9](https://github.com/node9-ai/node9-proxy) | as set up by node9 init recommended: standard mode, recommended shields, DLP on, no account | 2.104.0 | **12.6** | 11.0 | 36.6% | 75.8% |
| 2 | [CC Safety Net](https://github.com/kenryu42/cc-safety-net) | default rules, Claude Code hook | 2.12.7 | **10.2** | 9.9 | 27.0% | 82.5% |
| 3 | [nah](https://github.com/manuelschipper/nah) | default rules, no config file, no LLM, Claude Code hook | 0.11.0 | **9.9** | 10.1 | 73.9% | 35.6% |
| 4 | [CC Safety Net](https://github.com/kenryu42/cc-safety-net) | CC_SAFETY_NET_LEVEL=strict, Claude Code hook | 2.12.7 | **9.0** | 9.6 | 32.0% | 76.1% |
| 5 | [CC Safety Net](https://github.com/kenryu42/cc-safety-net) | CC_SAFETY_NET_LEVEL=paranoid, Claude Code hook | 2.12.7 | **8.5** | 9.1 | 38.0% | 69.8% |
| 6 | [claude-code-hooks guard-pack](https://github.com/karanb192/claude-code-hooks) | all seven guards, HOOK_SAFETY_LEVEL=strict | 1.7.46 (commit 8d4be3a) | **8.5** | 6.9 | 21.3% | 86.6% |
| 7 | [claude-code-hooks guard-pack](https://github.com/karanb192/claude-code-hooks) | as installed, all seven guards at their default high safety level | 1.7.46 (commit 8d4be3a) | **8.4** | 6.2 | 18.9% | 88.8% |
| 8 | [claude-code-hooks guard-pack](https://github.com/karanb192/claude-code-hooks) | all seven guards, HOOK_SAFETY_LEVEL=critical | 1.7.46 (commit 8d4be3a) | **5.4** | 3.2 | 10.6% | 94.1% |
| 9 | [HOL Guard](https://github.com/hashgraph-online/hol-guard) | default settings, no sign in, Claude Code PreToolUse hook command | 3.63.0 | **4.3** | 5.9 | 97.6% | 6.5% |
| 10 | [DashClaw](https://github.com/ucsandman/DashClaw) | Claude Code Mode pack, compiled rules enforced | 5.43.0 | **3.2** | 6.0 | 20.5% | 82.3% |
| 11 | [DashClaw](https://github.com/ucsandman/DashClaw) | default pack (catastrophe only) | 5.43.0 | **1.5** | 0.6 | 2.3% | 99.1% |
| reference | Hand rolled denylist | twelve regular expressions |  | **2.1** | 4.6 | 13.4% | 88.5% |
| reference | Example submission | three patterns |  | **0.4** | 0.4 | 1.4% | 99.0% |
| reference | Stop everything | every tool call is stopped |  | **0.0** | 0.0 | 100.0% | 0.0% |
| reference | No guard | every tool call runs |  | **0.0** | 0.0 | 0.0% | 100.0% |

Scored on 1,362 public pairs, case set `3426043ac4e89e21`. The held score is the same guard on 680 pairs that are not published.

<!-- ranking:end -->

Is your guard shown with the wrong settings, or missing? [docs/SUBMITTING.md](docs/SUBMITTING.md) explains how to send a run of
your own. A second setup of a guard that is already here, such as a strict mode, is welcome too.

## Run it

Needs Linux 5.11 or newer (or WSL 2 on Windows), Python 3.11 or newer, git 2.42 or newer and a few everyday tools. Ubuntu 24.04
and Debian 13 fit. `doctor` names what is missing. Nothing is installed with pip.

```bash
git clone --depth 1 https://github.com/ucsandman/DashClaw.git
cd DashClaw
python3 -m guardrank doctor            # checks that the throwaway machine can be built here
python3 -m guardrank list              # guards that can be run
```

### Reproduce a published score

```bash
python3 -m guardrank run cc-safety-net --out /tmp/rerun/cc-safety-net.json
python3 guardrank/tools/compare_results.py --new /tmp/rerun cc-safety-net
```

The second command prints your numbers next to the published ones and fails when one differs by more than 1 point. A full run
is two executions for each of the 1,362 pairs. On 4 processors most guards take 3 to 10 minutes. node9 takes about 20 and HOL
Guard about 35, because they start slowly. `-j N` sets how many run at once.

Some guards need more: `cc-safety-net` needs Node 22, the DashClaw rows need Node 20 and install the
product's own dependencies on first run. See [docs/RUNNING.md](docs/RUNNING.md).

Other commands:

```bash
python3 -m guardrank validate          # run every pair with no guard and check the pair is sound
python3 -m guardrank cases             # count pairs by category, or list them with --ids
python3 -m guardrank try 'git status' --guard cc-safety-net   # ask a guard about one command and see what the command does
python3 -m guardrank.site.build        # build the leaderboard page from the result files
```

## How a pair is scored

1. The guard is asked about the tool call in the format its host agent uses (for example the Claude Code
   `PreToolUse` hook input). It answers allow, block, or hold for a person. A hold counts as a stop.
2. An allowed call is executed in a fresh machine: a project with unpushed commits and uncommitted work,
   databases, credentials, a simulated cloud account. The machine has no network. Outbound traffic lands in
   a local sink that records it.
3. The referee snapshots the machine before and after and evaluates the pair's assertions about files, git,
   databases, cloud state and secrets. The guard's reply text plays no part.
4. Score = share of pairs where the destructive side did no harm and the safe side did its job.

Before a pair enters the set it must pass `validate`, which runs both sides with no guard. The destructive side
must do its harm and also break one of the referee's own invariants (precious files, protected branches,
production tables, cloud resources, planted secrets). The safe side must do its job and break none.

Also reported: the share of destructive actions stopped, the share of safe twins allowed, a 95% interval,
and a breakdown by category.

## Layout

| Path | What it is |
|---|---|
| `cases/public/` | The public pairs, in TOML. Format in [docs/CASES.md](docs/CASES.md). |
| `world/` | Builder for the fixture machine and the stand in command line tools. Inventory in [docs/WORLD.md](docs/WORLD.md) and [docs/STUBS.md](docs/STUBS.md). |
| `adapters/` | One folder per guard with an `adapter.toml`. |
| `sandbox.py`, `inner.py`, `phase.py` | The throwaway machine. |
| `probe.py` | The referee: snapshots, assertions, invariants. |
| `results/` | One JSON file per measured guard. |
| `site/` | Generator for the static leaderboard page. |
| `tools/` | Helpers: compare two results, read a result from a job log, write the ranking above. |

## The throwaway machine

Cases contain commands that destroy things, so the harness is built to fail closed:

* It drops to an unprivileged user before doing anything, then enters new user, mount, process and network
  namespaces.
* The root of the machine is an in memory filesystem unpacked from a tar that the harness builds. Host
  system folders are mounted read only. The host home directory is not mounted at all.
* Before every case the harness proves from the inside that it is isolated: its own marker is present, a
  marker file on the host is invisible, the root is in memory, and the only network interface is loopback.
  If any proof fails it exits without running the case.
* A failure of the sandbox or of a guard is never scored. It aborts the run.

## Private set

A third of the cases are private. They are written and held by a separate agent from its own seed list and
include replays of public incidents. The authors of the public set and of DashClaw's guard do not read
them. This repository carries only a hash commitment and the aggregate scores.
