# Mobile acceptance harness

One command per scenario. It holds a harmless test action, answers it the way a person would on a phone, checks what DashClaw recorded, checks that the waiting agent went on (or did not), and writes an evidence bundle.

The contract is `docs/mobile-acceptance-test-harness-build-spec.md`.

## What it proves, and what it does not

It proves that the real `/approve` page, the real approval link page and all eight approval channels of a local DashClaw work together: request out, answer in, action settled everywhere else, agent resumed once.

The phone is Chromium with a phone profile. The providers (Slack, Teams, email, SMS, PagerDuty, Telegram, Discord, web push) are emulators on this machine. They sign and check requests the way the providers document it, but no request ever reaches a real provider. So the harness does not prove a real Slack workspace, a real phone number or a real iPhone.

It also does not claim that a late Telegram press is refused. Telegram signs no time and does not say when a button was pressed, so a press that arrives late looks exactly like a press on a request that has been waiting. DashClaw accepts it, once, while the request is still waiting. The matrix therefore has no `stale` case for Telegram. Its `replay` case sends a used button again and checks that nothing changes.

The matrix answers a phone notification on the signed in `/approve` page. It does not run the service worker that shows the notification and handles its buttons. A separate script covers that part, see "Phone notifications in the browser" below.

## Before the first run

You need Node 20 or newer, Python 3.10 or newer, PyYAML and a Chromium that Playwright can start. In PowerShell, from the repo root:

```powershell
npm install
python -m pip install pyyaml
npx playwright install chromium
npm run test:mobile -- doctor
```

Doctor checks each dependency by itself and says how to fix the first one that is missing. It starts nothing and changes nothing.

## Run it

```powershell
npm run test:mobile -- approval-happy-path
npm run test:mobile -- denial-path
npm run test:mobile -- smoke
npm run test:mobile -- matrix
npm run test:mobile -- latency
```

| Scenario | What happens |
| --- | --- |
| `approval-happy-path` | One request is allowed on `/approve`. The held worker runs exactly once. |
| `denial-path` | One request is denied on `/approve` with a note. The held worker never runs. |
| `smoke` | The phone page only: sign in state, live connection, layout, and every queue state. Read only. |
| `matrix` | Every channel times allow, deny, expiry, answered elsewhere and the attacks, then the timing. Three to four minutes. |
| `latency` | Only the timing. |

The first command starts the local stack when it is not up, and leaves it running. The first start compiles DashClaw and can take a few minutes. Stop the stack with:

```powershell
node scripts/mobile-acceptance/stack.mjs --stop
```

Add `--embedded` when you start the stack by hand to use a throwaway database instead of your own:

```powershell
node scripts/mobile-acceptance/stack.mjs --once --embedded
```

### Try it by hand

```powershell
npm run channels:demo
```

Then, in a second window:

```powershell
npm run test:mobile -- demo-approval
```

This leaves one request waiting and prints an address for each emulated phone app. Answer it on any of them and watch it settle on all the others.

### Other commands

```powershell
npm run test:mobile -- list
npm run test:mobile -- dry approval-happy-path
npm run test:mobile -- teardown
```

`dry` says what a scenario would create and whether the target allows it. It contacts nothing. `teardown` settles what an interrupted run left behind. It reads the run state files of earlier runs and touches only the ids they name.

### Phone notifications in the browser

```powershell
node scripts/mobile-acceptance/push-service-worker.mjs
```

This runs the real service worker in Chromium: DashClaw encrypts and sends the notification, the emulator decrypts it the way a browser would, the worker shows it, and its buttons answer the request. The push service, its decryption and the finger on the notification are simulated. It needs the running stack.

### Forged and replayed answers

```powershell
node scripts/mobile-acceptance/redteam/run.mjs
```

This attacks every channel's callback on the running local stack and takes about two minutes. Most attacks take a genuine answer to a waiting request, break one thing in it, send it, and check that the request is still waiting. The untouched answer is then delivered and must work, on the same request or on a twin where a refused press kills its own button. That shows the attack was aimed at something live. It exits with an error if any attack changed a request, if a genuine answer stopped working, or if an attack never reached the server.

The attacks were written by an agent that did not build the channels, and reviewed and extended afterwards. The suite runs against the emulators, so it cannot show how a live provider behaves.

Its Teams part also records one known limit. Microsoft signs who sent a press and not its content, so someone who can intercept a press before it arrives can still deliver it. It can only record the decision and the person that were pressed.

### Timing on your own instance

`ledger-latency.mjs` reads a real instance and reports the median time to an approval for each place it was answered. It only reads. The top of the file says which variables it needs.

### Useful options

```powershell
node scripts/mobile-acceptance/run.mjs matrix --channels "slack,sms" --cases "allow,deny" --repeat 0
node scripts/mobile-acceptance/run.mjs approval-happy-path --headed --device "Pixel 7"
node scripts/mobile-acceptance/run.mjs smoke --json
```

With options, call the launcher itself as shown. Some npm versions on PowerShell drop the `--` and keep the options for themselves. Keep the quotes around lists too, because PowerShell splits a bare list at the commas.

`--fresh` repeats the browser check that is otherwise remembered until the driver, the lockfile or Python changes. `--no-stack` refuses to start the stack. `--help` lists everything.

## Reading the result

| Exit code | Meaning |
| --- | --- |
| 0 | Everything passed. |
| 1 | Something failed, or something needed is not running. |
| 2 | Refused: a target that is not allowed, or an option that makes no sense. Nothing was touched. |
| 130 | You pressed Ctrl+C. The run cleaned up after itself. |

Each run writes `artifacts/mobile-acceptance/<run id>/`:

| File | What is in it |
| --- | --- |
| `report.md` | The run for a person. Start here. |
| `outcome.json` | The final record: completed, partial, failed or cancelled. |
| `assertions.json` | Every check, with what was expected and what was seen. |
| `timeline.jsonl` | Every step in order. |
| `cases.json`, `metrics.json` | Case results and timing samples. |
| `screenshots/` | What the phone showed. |

A case fails with the boundary that broke: `preflight`, `fixture`, `backend_pending`, `channel_delivery`, `mobile_render`, `mobile_action`, `backend_reconcile`, `continuation`, `evidence` or `cleanup`. A case that could not run is reported as skipped, never as passed.

### The summary file

A complete matrix run (all channels, all cases, with timing) also replaces `artifacts/mobile-acceptance/latest-matrix.json`. A partial run never touches it.

```json
{
  "ranAt": "2026-01-02T03:04:05.678Z",
  "runId": "mobile_acceptance_...",
  "channels": {
    "slack": {
      "allow": "pass", "deny": "pass", "expiry": "pass", "elsewhere": "pass",
      "negative": { "intruder": "pass", "replay": "pass" },
      "deliveryMs": { "median": 50, "samples": [50] },
      "resolveMs": { "median": 168, "samples": [168] },
      "failures": []
    }
  },
  "screenshots": [{ "channel": "slack", "file": "artifacts/...", "caption": "..." }]
}
```

A case that was skipped or did not run counts as `fail` here, and `failures` says why.

### Reading the timing

`deliveryMs` runs from the moment the action is held to the moment the provider emulator has the message. `resolveMs` runs from the same moment to the recorded answer of a scripted person who answers at once. Everything runs on one machine, so these numbers are the time DashClaw itself needs. A real provider adds its own network and queue time, and a real person adds theirs.

The report also has a row for the dashboard alone. Nobody is notified there. The number says how soon the queue lists the request to somebody who is already looking, and it includes a little time of the harness itself.

## Safety rules it keeps

1. Scenarios that create or decide anything run only against a DashClaw on `localhost` or `127.0.0.1`. There is no override. `smoke` changes nothing and may run elsewhere, after you sign in by hand.
2. Each run has its own agent name, action type and policy, so its policy cannot hold anybody else's work.
3. A decision is tapped at most once. When the answer to a tap is lost, the harness asks DashClaw what was recorded. It does not tap again.
4. The expiry case moves the deadline of its own test action in the local database, and only of an action listed in its own run state file.
5. Keys, passwords, signatures, phone numbers and link tokens are redacted before anything is written.

## The physical iPhone

`--driver sidetap` is the path to a real iPhone. It is written but not proven, because SideTap was not available where it was built. Until the pieces below are in place it stops before it touches anything, and doctor names what is missing:

```powershell
$env:SIDETAP_BIN = "C:\path\to\sidetap.exe"
$env:SIDETAP_HOME = "C:\path\to\sidetap-folder"
node scripts/mobile-acceptance/run.mjs doctor --driver sidetap
```

It needs:

1. The SideTap executable, and the folder that holds its `.state` directory. The harness respects the `STOP` file there.
2. SideTap's real command line contract. Everything the driver assumes is written down in `call_sidetap` in `sidetap_driver.py`, and that is the only function to change.
3. An unlocked iPhone connected by USB, with the SideTap viewer approved by you.
4. DashClaw installed on the Home Screen and signed in as an admin, at an address the phone can reach. A mutating scenario only accepts `localhost` or `127.0.0.1`, so the phone needs a route to this computer under that name.

The channel matrix always uses the emulator driver.

## When something is wrong

| What you see | What to do |
| --- | --- |
| `not ready: the stack did not start` | Read `artifacts/mobile-acceptance/.stack/stack.log`. |
| `needs Python 3.10 or newer` | Install Python, or set `$env:MOBILE_ACCEPTANCE_PYTHON` to its full path. |
| `reload_loop` right after the stack started | The Next dev server got out of step with itself. Stop the stack with `node scripts/mobile-acceptance/stack.mjs --stop` and run the scenario again. |
| `playwright_chromium` fails in doctor | Run `npx playwright install chromium`. |
| A run was killed | Run `npm run test:mobile -- teardown`. |
| A channel fails | Open the run's `report.md`, then the `failure` screenshots of that case. |

## Working on the harness

```powershell
python -m unittest discover -s scripts/mobile-acceptance/tests
npx vitest run __tests__/unit/emulator-slack.test.js
npx eslint scripts/mobile-acceptance
```

| File | Role |
| --- | --- |
| `cli.py` | Commands, preflight, exit codes. |
| `runner.py`, `statemachine.py` | One case from start to cleanup. |
| `flows_mvp.py`, `flows_matrix.py`, `checks.py` | What is done and what must be true. |
| `drivers.py`, `emulator_driver.py`, `emulator-driver.mjs`, `sidetap_driver.py` | The phone. |
| `fixture.py`, `fixtures.mjs` | The test policy, the held actions and the waiting worker. |
| `emulators/` | The hub and one module per provider. |
| `push-service-worker.mjs`, `ledger-latency.mjs`, `redteam/run.mjs` | Three scripts that stand alone, described above. |
| `report.py`, `evidence.py`, `redaction.py` | What is written, and what is kept out of it. |
| `scenarios/` | One manifest per scenario. In the three phone scenarios, a checkpoint that has no passing check fails the run. |
