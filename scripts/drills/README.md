# Fresh-machine entry-path drills (roadmap v8.3)

Three consecutive pre-launch sweeps found the flagship path — `npx dashclaw up`
on a factory-fresh machine — broken, and each time it was a one-off manual
effort (a human sitting inside a Windows Sandbox or a fresh VM, clicking
through it by hand) that caught it. These scripts are the repeatable
instruments that replace that manual effort.

They are **maintainer instruments, not product code**: no UI, fully
automated, machine-readable verdict, exit 0 = green / exit 1 = broken. They
test the **DISTRIBUTION path** — `npx dashclaw up` resolving the published npm
CLI package and the platform tarball from GitHub releases — not
`--source-dir` (which is what `.github/workflows/up-smoke.yml` tests, from a
checked-out repo on dev-imaged CI runners; that catches source regressions,
not distribution/packaging breaks).

## One-command invocations

```bash
npm run drill:fresh-windows   # Windows Sandbox — factory-fresh Windows 11
npm run drill:fresh-linux     # Docker container — factory-fresh Linux
npm run drill:hosted          # hosted-trial equivalent (built separately)
npm run drill:hosted -- --local   # the whole hosted trial on this machine:
                              # mint, key use, held action, phone approval,
                              # day 8 return, funnel. Never leaves localhost
                              # except to fetch the published CLI from npm.
npm run drill:claim           # claim-your-workspace path (v5.13): mint →
                              # preview → claim → ownership/rebind/discard →
                              # trial-cookie revocation. Needs a hosted-mode
                              # instance + HOSTED_DRILL_TOKEN + NEXTAUTH_SECRET
                              # + DATABASE_URL of the target. Off-Neon DBs run
                              # the two trial-cookie steps as LIMITED (the
                              # middleware resolves trial sessions via the
                              # Neon driver only).
```

Each accepts flags (see each script's header comment for the full list):

```bash
npm run drill:fresh-windows -- --cli @dashclaw/cli@latest --timeout-min 25
npm run drill:fresh-linux   -- --cli @dashclaw/cli@latest --image node:20-bookworm --timeout-min 20
npm run drill:fresh-linux   -- --entry bare      # the README's literal `npx dashclaw up`
```

### `--entry bare|scoped` (fresh-linux)

`drill:fresh-linux` can type either of the two commands a stranger might type:

| `--entry` | command run in the container | what it goes through |
|---|---|---|
| `scoped` (default) | `npm exec --package=<cli> -- dashclaw up --yes --db embedded --no-browser` | the `@dashclaw/cli` package, named directly |
| `bare` | `npx --yes dashclaw up --yes --db embedded --no-browser` | the bare npm name first: the `dashclaw` package's launcher (`sdk/bin/dashclaw-shim.js`), which then starts `@dashclaw/cli` |

`scoped` stays the default so existing invocations and their seeded-break
forms behave as before. It skips the launcher, though, and the launcher is the
first thing the README command touches. A launcher that exits 0 without doing
anything (the shim no-op on Linux and macOS) passes every `scoped` run and is
only visible with `--entry bare`. Run the `bare` form before any release that
touches `sdk/bin/**`. With `--entry bare`, `--cli` is ignored: the launcher
resolves the CLI itself.

When the `up` process exits before the platform is healthy, the drill now
prints its exit code and how many lines of its own it wrote (npm's notices are
not counted). Exit code 0 with 0 lines is the silent launcher no-op.

`--docker-arg <arg>` (repeatable) adds one argument to `docker run`, for
example a CA bundle mount on a network that re-terminates TLS.

### The install farm

These drills check one path each. The install farm in `scripts/farm/` runs the
same idea as a matrix: Node 20, 22 and 24, slim, full and Alpine images, root
and normal users, Docker absent or stopped, the `bare`, `scoped` and `global`
entry commands, and each supported agent, up to the first caught action. It
can also install a tree that is not released yet. Start with
[`scripts/farm/README.md`](../farm/README.md):

```bash
node scripts/farm/run.mjs --source candidate --app prebuilt --parallel 2   # this working tree
node scripts/farm/run.mjs --source published --cells tag=baseline
```

## Seeded-break form (verify the drill actually catches regressions)

Point `--cli` at a version known to be broken, and confirm the drill fails
for the *right* reason before trusting it to catch new breaks:

```bash
npm run drill:fresh-windows -- --cli @dashclaw/cli@0.7.2   # historic VC++ runtime break class
npm run drill:fresh-windows -- --cli @dashclaw/cli@0.7.1   # frozen-version / import-route break class
npm run drill:fresh-linux   -- --cli dashclaw@5.40.4       # silent shim: `npx dashclaw up` exits 0, starts nothing
```

The default spec `@dashclaw/cli@latest` runs the CLI package directly and
skips the `dashclaw` package shim. `--cli dashclaw@latest` is the form that
exercises the documented `npx dashclaw up` command, including the shim.
To drill an unpublished build on Linux, pass an `npm pack` tarball with
`--cli-tarball <host path>`. It is bind mounted read only into the container
and used as the package spec in place of `--cli`:

```bash
(cd sdk && npm pack --pack-destination /tmp)
npm run drill:fresh-linux -- --cli-tarball /tmp/dashclaw-<version>.tgz
```

## What each drill proves

- **fresh-windows** (`fresh-windows.mjs` + `windows-sandbox/drill.ps1` +
  `windows-sandbox/drill.wsb.template`): launches Windows Sandbox (a
  disposable, factory-fresh Windows image), installs Node LTS from scratch,
  runs `npm exec --package=<cli> -- dashclaw up --yes --db embedded
  --no-browser`, polls `/api/health` for up to 10 minutes, reads the minted
  instance key, and records the first governed action. Every exit path writes
  `drill-result.json`; the host launcher polls for that file and treats its
  absence after the timeout as a fail.
- **fresh-linux** (`fresh-linux.mjs`): the same proof inside a disposable
  `docker run --rm` container (default `node:20-bookworm`) instead of a VM —
  cheaper and faster to run than the sandbox, useful as a first check before
  burning sandbox time. `--entry bare` runs the README's literal
  `npx dashclaw up` instead of naming the CLI package (see above).
- **hosted** (`drill:hosted`, built separately): the equivalent proof for a
  stranger hitting the hosted trial cold, with no local machine involved.
- **hosted, local** (`drill:hosted -- --local`, `hosted-local.mjs`): the same
  trial walked in a real browser against a hosted mode server on this machine.
  It starts its own Postgres in Docker, builds the app, and runs it with made up
  secrets. Needs no token, no account and no `.env` file, and hides the ones
  this checkout has. See below.

## hosted, local: the whole stranger path

```bash
npm run drill:hosted -- --local                 # about a minute with the build
npm run drill:hosted -- --local --skip-build    # reuse the last drill's build
npm run drill:hosted -- --local --shots out/    # also save screenshots
```

| Step | What must be true |
|---|---|
| `mint` | Two clicks from the landing page to a key, labelled `drill` |
| `held-in-browser` | The Short List button on the page holds an action |
| `approve-in-browser` | The same browser can allow it, and the card explains it in plain words |
| `key-use` | The command the page prints runs in an empty home folder and wires Claude Code |
| `phone-signed-out` | A phone with no session is told to claim first, and will return to `/approve` |
| `claim` | The trial moves to a Google account |
| `approve-on-phone` | One tap at 390 px releases the waiting agent hook |
| `come-back` | 8 days later the browser that never claimed still opens its workspace |
| `key-on-return` | Both keys still work |
| `funnel` | Only the `drill` block of `/api/hosted/funnel` moved, by exactly two people |

Time is simulated by moving the two workspaces' own dates back in the database.
Two outside services are stood in for: the Cloudflare widget, and the redirect to
Google (the session is signed with the drill's own secret, as in `claim-flow.mjs`).
So a green run does not prove that Turnstile or Google sign in is configured on
the real instance. The middleware's Neon driver is served by
`hosted-local-standin.mjs`, which only ever listens on 127.0.0.1.

`--skip-build` needs a build made by this drill: the landing page reads
`DASHCLAW_HOSTED` at build time. A normal `npm run build` afterwards replaces it.

## Cadence

Run before any release that touches `cli/**`, `scripts/setup.mjs`, or the
`up` path, and at least once during any open measurement window (a roadmap
phase where the entry path is under active scrutiny). These are not part of
CI — they require Windows Sandbox / Docker on the maintainer's own machine and
take several minutes each.

## hosted-buyer — the money path

`hosted-buyer.mjs` is a different kind of drill from the four above: instead
of proving the entry path (`npx dashclaw up`), it proves the **billing and
entitlements path** end to end against a live hosted-mode instance — mint →
key works → first governed action → claim (seeded user + forged NextAuth
session, same substitution as `claim-flow.mjs`) → checkout (a real Stripe
test-mode customer) → signed synthetic `checkout.session.completed` webhook →
idempotency replay → plan flip to indie → seat-cap 409 at 2 seats →
action-ceiling 403 at 50,000 governed actions → billing portal link → signed
synthetic `customer.subscription.deleted` webhook → free-plan restore →
ceiling gone → workspace export. Every step prints a `DRILL_STEP <id>
PASS|FAIL <detail>` line and the run ends with one `DRILL_VERDICT PASS|FAIL
n/n steps green`; exit 0 only when every step passed.

There is no `npm run` alias for this drill — invoke it directly:

```bash
node scripts/drills/hosted-buyer.mjs
node scripts/drills/hosted-buyer.mjs --base-url https://hosted.dashclaw.io
node scripts/drills/hosted-buyer.mjs --sabotage
```

`--base-url` also reads from `HOSTED_DRILL_BASE_URL`; it defaults to
`http://127.0.0.1:3000`.

**Required env** — all five, operator secrets, set only for the run:

```bash
HOSTED_DRILL_TOKEN     # mint bypass held by the operator
DATABASE_URL           # must point at the TARGET instance's database
NEXTAUTH_SECRET        # must match the target instance (forges the claim session JWT)
STRIPE_WEBHOOK_SECRET  # must match the target instance (signs the synthetic webhook events)
STRIPE_SECRET_KEY      # Stripe TEST-MODE secret key
```

The script checks these before doing anything else and prints `DRILL_VERDICT
FAIL missing env: ...` if any are unset. Rotate `HOSTED_DRILL_TOKEN`
afterward, per the drill-mint spec (`app/lib/hosted/drill-mint.ts`) — don't
leave a live mint-bypass token sitting around after the run.

**`HOSTED_ADMIN_API_KEY`** (optional, recommended) — the primary org-cleanup
path is `purgeOrg` via `DATABASE_URL`, registered unconditionally right after
mint, so `hosted-buyer.mjs` itself doesn't read this key. It's still worth
setting: `hosted-stranger.mjs` in this same directory backs its own teardown
with it, and without it there an early-aborted stranger run leaves a trial
workspace to auto-expire instead of being deleted immediately.

**Month-boundary caution.** `period` (`'YYYY-MM'`, UTC) is computed once at
run start and reused for both the ceiling seed and the ceiling-gone re-read.
A run that straddles 00:00 UTC on the 1st seeds `usage_rollups` for the
*previous* month, and the action-ceiling check enforces on the *current*
month's row — the `ceiling-403` step will spuriously fail. Avoid starting a
run in the few minutes around that boundary.

**`--sabotage`**: the same seeded-break idea as above, built into the script
itself. It flips the seat-cap step's expected second-invite status from 409
to 200, which the real route never returns once the cap is hit. Run it once
against a working instance and confirm the drill actually goes red before
trusting a green run to mean anything.

**When to run it**: before any release that touches billing, entitlements,
claim, the hosted middleware, or the Stripe webhook handler.

**Warning — real Stripe side effects.** A run against a live-Stripe-keyed
instance creates a real Stripe customer through the checkout route and drives
real signed webhook events against it. Nothing is ever charged — no live
subscription is created, only synthetic test-mode webhook events — and the
customer is deleted in teardown (verified by re-retrieving it, not just
trusting the delete call's response). Teardown is best-effort in a `finally`:
a failed cleanup prints a `DRILL_TEARDOWN ... FAILED` warning with manual
cleanup instructions instead of silently leaving Stripe or DB state behind.
Even so, this touches a real payment provider account — get explicit
approval before running it against anything other than a disposable or
test-only instance.

## Known gap: no macOS equivalent

**macOS has no maintainer-executable fresh-machine drill.** There is no macOS
VM infrastructure on the maintainer host, and GitHub's `macos-latest` runner
in `up-smoke.yml` is dev-imaged (Xcode, Homebrew, Node, etc. preinstalled),
not factory-fresh — it cannot catch the class of bug these drills exist to
catch. This is a known, deliberate gap, not an oversight: closing it would
require macOS VM infrastructure (e.g. a colocated Mac mini or a paid
cloud-macOS provider) that hasn't been justified yet.
