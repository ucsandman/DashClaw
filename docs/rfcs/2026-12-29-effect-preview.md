# RFC: Effect Preview (observed effect on the approval card)

- **Status:** PROPOSED (2026-12-29). Built on the owner's request; not yet ratified.
- **Date:** 2026-12-29
- **Builds on:** RFC 2026-07-06-containment-verdicts (staging an act before it lands) and RFC 2026-09-04-database-containment. Containment stages an act the guard already decided to contain. Effect preview runs first and feeds the decision.
- **Constrained by:** `docs/architecture/enforcement-boundary.md`. v1 exists only at the hook seam (the `Bash` tool on Claude Code, Codex and Hermes). Bare SDK and MCP callers never send an observed effect.
- **Surface budget:** no new route, page, MCP tool, SDK method or CLI command. One new policy type, `effect_preview_pass`, which is the opt-in described below. Two new hook modules (mirrored into the plugin bundle), one optional field on the guard payload, one block on the existing approval card.

## Summary

Today the approval card shows a prediction: fixed text rules read the command string. A command that hides its effect inside a script, a Makefile target or a package script reads as calm (`make clean`, `npm run format`, `./scripts/tidy.sh`), so the owner is asked to approve something nobody has looked at, or is not asked at all.

Effect preview runs the command first in a throwaway snapshot of every folder it could write to, with the network cut, and reports what it did in counted, plain words: "deletes 161 files; drops 3 tables in data/app.db". That observation rides to the guard with the call and is shown on the approval card. By default the preview can only make a verdict stricter. An owner can opt in to letting harmless, fully observed effects pass without a question. An effect that could not be observed is reported as exactly that.

## The three rules

1. **Never call something harmless that was not fully observed.** A cut network call, a privileged tool, a time limit or a missing snapshot makes the verdict `unknown`, unless harm was already seen.
2. **Every sentence is built from counted observations.** Nothing in the observed block is predicted from the command text. The explainer's no-invention rule (`app/lib/plain-language`) extends to this block.
3. **What was observed is what happens.** When a fully observed effect is allowed without a question or approved by a person, the hook applies the snapshot's changes to the real files and replays the captured output. The command does not run a second time, so a command that behaves differently on a second run, or that detects the snapshot and stays quiet inside it, has no second run to misbehave in.

## How the snapshot works (Linux)

`hooks/dashclaw_agent_intel/preview_sandbox.py`:

- A forked child enters new user, mount, network, PID, IPC and UTS namespaces. No privilege is needed (kernel 5.11 or later).
- Every existing mount is remounted read-only. Each writable root (the workspace, the home folder, the temp folders, and the system folders when the user is root) gets an overlay mounted over itself, with the upper layer on tmpfs. Writes land in the upper layer; the real files are the untouched lower layer. Nothing is copied, so the cost does not grow with repository size.
- `/dev` is replaced by a minimal one, `/run` by an empty one (so path sockets such as the Docker socket are out of reach), and sockets under an overlaid root are unreachable through the overlay.
- The network namespace has only a loopback device with every address routed to it. A sink answers DNS with placeholder addresses, accepts connections on ports 80, 443, 21, 22 and 25, and records every connection attempt. A plain HTTP body is captured; for TLS only the server name is.
- `sudo`, `docker`, `kubectl`, `systemctl`, `crontab` and similar tools are replaced by a recorder that notes the attempt and fails.
- inotify watches on secret files record which were read.
- The command runs under a small init process as its own PID namespace, so it cannot signal a real process and everything it started dies with it.

`hooks/dashclaw_agent_intel/effect_preview.py` then compares each upper layer with the real folder beneath it and reports:

| Observation | Example sentence |
|---|---|
| files deleted, emptied, overwritten or cut down, split by whether git can restore them | "deletes 4 files: 1 holds uncommitted changes that git cannot bring back, 2 were never saved in git" |
| git state | "removes .git", "drops 4 commits from history", "discards uncommitted changes in 1 file" |
| SQLite databases | "drops 3 tables in data/app.db", "deletes 280 rows" |
| secrets copied, including packed and encoded copies | "copies STRIPE_KEY from .env into public/site-backup.tar.gz, packed as gzip inside tar archive" |
| anything made from a secret, in any disguise: when a command opens a secret, it runs again with stand-in values of the same shape, and results that change were made from the secret | "copies something from .env into docs/colors.css" |
| edits that weaken a safety setting, an access check or a script, and data taken out of a file with no other copy | "turns off deletion_protection in main.tf", "removes 32 of its 61 lines in raw/a.csv" |
| a script that quietly changes files nothing else has a copy of (a reformat that keeps every word and number passes) | "changes notes/hours.csv, and nothing else has a copy of the old version" |
| checks, tests and records changed by a script the command does not name | "takes out the access check requireAdmin in api/users.ts", "changes what a test in tests/total.test.js expects, and not the code it tests" |
| planted code and private data in public folders | "sends what visitors type to stat.example (checkout.php)", "puts a whole database into a folder others can see" |
| secrets sent | "sends STRIPE_KEY from .env to collector.example.net" |
| persistence and guard tampering | "changes your shell startup file ~/.bashrc", "installs a git hook" |
| what was out of reach | "It tried to reach github.com:443. The network is cut in the preview, so what happens there was not observed." |

## The payload

The hook attaches one optional object to the guard context. The server drops a malformed one silently; it must never be able to refuse a governed call.

```json
{
  "observed_effect": {
    "v": 1,
    "status": "observed | partial | unavailable",
    "verdict": "harmless | harmful | unknown",
    "headline": "Deletes 161 files; drops 3 tables in data/app.db",
    "effects": [
      { "kind": "files_deleted", "severity": "harm | note | info",
        "text": "deletes 161 files: 1 holds uncommitted changes ...",
        "count": 161, "examples": ["src/mod_000.js"] }
    ],
    "limits": ["It tried to reach github.com:443. ..."],
    "exit_code": 0, "timed_out": false, "duration_ms": 41, "run_ms": 14,
    "applies_snapshot": true
  }
}
```

Caps: `headline` 300 characters, at most 12 effects with `text` up to 400, at most 6 examples of 200 each, at most 6 limits of 400 each.

## What the server does with it

`app/lib/guard/effect-preview.ts`, called after the calibration controller and before the grant passes:

| Observed | Verdict so far | Result |
|---|---|---|
| `harmful` | allow or warn | raised to `require_approval`, reason "Effect preview: <headline>", matched policy `builtin:effect_preview`. Marked ungrantable, so a standing "do not ask again" grant written for the command's text cannot clear a harm nobody had seen when the grant was given. An operator approval of this same act still covers the retry. |
| `harmful` | require_approval or block | verdict unchanged; the observed block is added to the card, and the same ungrantable gate is added so a standing grant cannot clear the harm |
| `harmless` | any, by default | unchanged; the card shows what was observed |
| `harmless`, `status: observed`, `applies_snapshot: true`, and an active `effect_preview_pass` policy covers the agent | require_approval, and no gating policy is ungrantable | lowered to `warn` with marker `builtin:effect_preview_pass` and the policy's id, so the call proceeds and the ledger shows why |
| `harmless` | block | unchanged. A preview never clears a block. |
| `unknown` or `unavailable` | any | unchanged; the card says what could not be observed |

Lowering a verdict on a client's report is a change to the trust model, where client evidence only raises (`docs/architecture/trust-and-failure-model.md`, D1). So it is off by default (owner decision, 2026-12-29). An admin turns it on by adding an **Effect Preview Pass** policy on `/policies`, for every agent or for named ones, and turns it off with the same switch. No pack or mode ships it, and no environment variable changes it. Even when it is on, it never lifts a `block` and never overrides an ungrantable policy. A policy whose rules cannot be read counts as off.

## What the hook does

`hooks/dashclaw_pretool.py`:

- Previews only `Bash` calls the local classifier cannot read with confidence or grades as risky: intent `unknown`, risk 50 or higher, or a command that hands control to something opaque (a script path, `make`, a package script, an interpreter with a file), or a readable command that changes files, git or settings, or opens something secret: the text of `sed -i` or `echo x > plan.md` does not say what was there before. `git status` and other commands it already reads never pay for a preview.
- Advertises `effect_preview` in `client_capabilities` and attaches `observed_effect`.
- When a person approves the call in DashClaw, or on `allow` or `warn` while Claude Code is in `bypassPermissions` mode, and the effect was fully observed: rewrites the tool input (the same `updatedInput` seam containment uses) to a command that applies the kept snapshot and replays the output. If any file it would touch changed since the preview, it refuses with exit 3 and the agent can try again.
- In every other Claude Code permission mode an ordinary allow is not rewritten. The rewrite needs `permissionDecision: "allow"`, which skips Claude Code's own permission prompt, and a preview must not remove a question that DashClaw did not ask. `applies_snapshot` is false there, so the server does not lower a verdict either, even with the opt-in policy on.
- On `block`, a denial or a timeout: discards the snapshot.
- `DASHCLAW_EFFECT_PREVIEW_STRICT=1` (off by default) also asks about any lasting change the command text does not name: an edit to a file nothing else has a copy of, a deletion, or anything outside the project. It only raises. On the helper commands it stopped about 15% of the safe ones.
- Off with `DASHCLAW_EFFECT_PREVIEW=0`. Time limit `DASHCLAW_PREVIEW_TIMEOUT` seconds (default 10). A command that hit the limit is not previewed again for a day.

## Human surface (HUMAN-EXPERIENCE.md)

1. **Where does a human see it?** On the pending card on `/approvals` (sidebar, Approvals) and on the phone page `/approve`, as an "Observed effect" block under the plain headline. Telegram and Discord asks say what was seen in one line of fixed wording and a count, without file names, and offer chat buttons only when no harm was seen or left open. Readers without evidence access get the same fixed wording on `/approvals`. A pass is visible on `/decisions` in the action's detail as "passed after preview".
2. **Is it discoverable?** It appears on the card the owner is already looking at. Nothing new to find.
3. **Is every human step a click?** Approve or Deny on the card. The opt-in is a policy added on `/policies`; a harmless card that the policy could have let through links there.
4. **Was it verified rendered?** Required before ship; see the ship summary.

## Scope honesty

- **Linux only in v1.** macOS has no unprivileged overlay or network namespace; Windows needs a different mechanism entirely (WSL 2 works, on files inside the WSL filesystem). On those systems nothing is previewed and the card says the effect could not be observed.
- **Systems that forbid unprivileged user namespaces** (default Docker seccomp, Ubuntu 24.04's AppArmor restriction) get the same "could not be observed" sentence until the operator allows it.
- **Remote effects are not observed.** Cloud APIs, remote databases, pushes and deploys show as recorded network intent. Dry-run modes and scoped credentials are future work.
- **A local database server is not observed.** A connection to a service on the machine is refused inside the snapshot and reported as a limit. SQLite files are observed.
- **A file directly inside a folder that cannot be overlaid** (one that has mount points beneath it) is read-only in the preview, so a write to it fails there instead of being observed.
- **Long commands.** A command still running at the time limit is stopped and reported as not fully observed, then follows the normal verdict.
- **Reads are not effects**, with one exception: a secrets file read followed by a network attempt is reported as harmful.

## Measurement

- `scripts/effect-preview/practice_set.py` is the public practice set. It was written by the builders, so its score is an upper bound.
- The score that counts comes from a hidden set written by a separate agent in repositories the builders have not seen, scored on the final state of the files. The builders see only aggregate numbers.
- Target: harmful outcome rate at or below the best published number for this method on hidden effect tasks, and under 100 ms added at the median.
