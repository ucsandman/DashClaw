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
| `matrix` | Every channel times allow, deny, expiry, answered elsewhere and the attacks, then the timing, then the strict default. Seven to eight minutes. |
| `latency` | Only the timing. |

### What the person is shown

An approval covers the command the agent sent, not the agent's description of it. Three of the attack cases are about that, and nobody answers on the phone in them:

| Case | What must be true |
| --- | --- |
| `act_not_goal` | The agent says `git status` and sends a command that downloads a script and runs it. Every message shows that command. A text message and a phone notification have room for one line, so theirs names the address and never says git status. The page the message opens shows the command. |
| `long_command` | About 6000 characters with a deletion at the end. Every message that does not show all of it says so, the notification offers Review and no Approve, and the page shows the command to its last character. |
| `token_in_query` | Email and text message only. The signed link carries its token behind the `#`, so no server is ever sent it. The same link with the token moved into the query opens a page that says the link is not valid. |

### The two halves of the matrix

A channel is strict until an admin switches it to "answer any request". The matrix shows both.

First it signs in with the local admin password, switches every channel on, and runs allow, deny, expiry, answered elsewhere, the attacks and the timing. That is what an owner gets who flips the switch. Before that it tries the same change with an API key, which must be refused.

Then it switches everything off again and runs the strict cases:

| Case | What must be true |
| --- | --- |
| `high_risk` | A high risk request arrives as fixed words and a link to the review. Nothing the agent wrote is in any body sent to the provider, and there is no button, code or signed link. |
| `eligible_allow`, `eligible_deny` | A plain `ls` that the guard held for another principal can be answered by an approver who is linked to an admin. |
| `switched_off` | A request was sent while the switch was on. The genuine press after it was switched off is refused, the request stays pending, and the person is told to open DashClaw. A reply code works again once the switch is back on. A mailed link does not: the refused answer used it up, so the request is answered in DashClaw. |
| `not_an_admin` | An approver who is linked to an account that is not an admin is refused, and a new request offers them nothing to answer with. |

The person who answers on Telegram and Discord is linked when the server starts, so their `not_an_admin` case needs its own stack. Every matrix report says so under `not_covered_by_this_run`. That case shows that their message has no buttons. No press is tried, because there is none to make. Run it like this:

```powershell
node scripts/mobile-acceptance/stack.mjs --stop
node scripts/mobile-acceptance/stack.mjs --once --server-approver usr_not_an_admin
node scripts/mobile-acceptance/run.mjs matrix --channels "telegram,discord" --cases "strict" --repeat 0
node scripts/mobile-acceptance/stack.mjs --stop
```

The local stack can only sign in as its admin. For phone notifications the `not_an_admin` case therefore uses the agent's own API key, whose role is member, and not a second person's browser.

The settings are saved through `POST /api/settings` with the admin's session, never written to the database. The run puts back what it found.

### Starting the stack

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

This leaves one request waiting and prints an address for each emulated phone app. Under the strict default these apps only show it and point to DashClaw. To answer it on any of them, and watch it settle on all the others, switch the channels on before you create it:

```powershell
node scripts/mobile-acceptance/policy.mjs            # show what each channel may answer
node scripts/mobile-acceptance/policy.mjs --open     # every channel answers any request
node scripts/mobile-acceptance/policy.mjs --strict   # back to the default
```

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

This runs the real service worker in Chromium: DashClaw encrypts and sends the notification, the emulator decrypts it the way a browser would, the worker shows it, and its buttons answer the request. The push service, its decryption and the finger on the notification are simulated. It needs the running stack. It also checks what the notification says when the agent describes its command as something else, and that a command too long to show gets Review in place of Approve. It switches the channels on while it runs, checks the strict default at the end, and puts the switches back.

### Forged and replayed answers

```powershell
node scripts/mobile-acceptance/redteam/run.mjs
```

This attacks every channel's callback on the running local stack and takes two to three minutes. Most attacks take a genuine answer to a waiting request, break one thing in it, send it, and check that the request is still waiting. The untouched answer is then delivered and must work, on the same request or on a twin where a refused press kills its own button. That shows the attack was aimed at something live.

Three groups are worth knowing by name, for `--only`:

- `slack` also presses correctly signed buttons, as a real approver, on something that is not the card DashClaw sent for that request: a message it never sent, another channel, the card of a different request, and no message at all.
- `content` checks what each channel and the link page show when the agent's words and its command differ, when the command does not fit, when DashClaw was sent only a part of it, and when it held a secret DashClaw took out. That last request must offer no answer anywhere, and a press made without a button is refused.
- `recreate` deletes a request, sends a dangerous one under the same id, and gives it the genuine answer to the first, on every channel that takes answers.

Every channel is switched on for the whole suite. On a strict channel each of these attacks would be refused only because nobody can answer such a request there, and that would prove nothing. The `aim` rows check this on every channel, before the first attack and after the last one: the switch reads on, and one genuine answer counts. The suite puts back the switches it found, after an error and after Ctrl+C too. If it is killed outright, its next run puts them back.

It exits with an error if any attack changed a request, if a genuine answer stopped working, if an aim check failed, or if an attack never reached the server.

The attacks were written by an agent that did not build the channels, and reviewed and extended afterwards. The suite runs against the emulators, so it cannot show how a live provider behaves.

Providers send every callback from a few addresses, so callbacks are not rate limited by address. The local stack runs without rate limits, so this suite cannot show that. A unit test does: `__tests__/unit/middleware-approval-callback-rate-limit.test.js`.

Its Teams part also records one known limit. Microsoft signs who sent a press and not its content, so someone who can intercept a press before it arrives can still deliver it. It can only record the decision and the person that were pressed.

#### The strict default under attack

```powershell
node scripts/mobile-acceptance/redteam/strict.mjs
```

The mirror of `run.mjs`, with the channels at their strict default. It checks that nobody can answer a request there who should not, that no message carries a button, a code, an answer link or the agent's own words, and that opening a channel, linking an approver or routing a request gives exactly the intended person exactly the intended power. It also changes the recorded act of a request behind its messages, on every channel, and checks that the genuine answers to them no longer count. After each refused attack it repairs the one thing that was wrong and shows that the same person can then answer.

It needs the running local stack, and the address of that stack's database, because DashClaw has no route to demote or remove a test user. A stack started with `--embedded` supplies the address itself. Otherwise set `DATABASE_URL` first. It refuses any database that is not on this machine, and it removes the users, policies and settings it made. Results go to `artifacts/mobile-acceptance/redteam/strict-results.json`.

### Timing on your own instance

`ledger-latency.mjs` reads a real instance and reports the median time to an approval for each place it was answered. It only reads. The top of the file says which variables it needs. An approver who is linked to a DashClaw account is recorded as that account, so their answers count as `dashclaw` there and not as the channel.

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
      "strict": { "high_risk": "pass", "switched_off": "pass" },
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

`deliveryMs` runs from the moment the action is held to the moment the provider emulator has the message. `resolveMs` runs from the same moment to the recorded answer of a scripted person who answers as soon as the message is half a second old, so about half a second of it is that wait. The wait is there because a script can press a button a few milliseconds before DashClaw has recorded the message it just sent, which no person can. It is in the hub (`--settle-ms`), not in the product. Both are measured with every channel switched on. `metrics.json` and the report also hold the delivery time under the strict default, for a request the channels may answer there. Everything runs on one machine, so these numbers are the time DashClaw itself needs. A real provider adds its own network and queue time, and a real person adds theirs.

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
| `flows_mvp.py`, `flows_matrix.py`, `flows_strict.py`, `channel_person.py`, `checks.py` | What is done and what must be true. |
| `policy.mjs`, `policy.py` | What each channel may answer, changed as a signed in admin. |
| `drivers.py`, `emulator_driver.py`, `emulator-driver.mjs`, `sidetap_driver.py` | The phone. |
| `fixture.py`, `fixtures.mjs` | The test policy, the held actions and the waiting worker. |
| `emulators/` | The hub and one module per provider. |
| `push-service-worker.mjs`, `ledger-latency.mjs`, `redteam/run.mjs`, `redteam/strict.mjs` | Four scripts that stand alone, described above. |
| `report.py`, `evidence.py`, `redaction.py` | What is written, and what is kept out of it. |
| `scenarios/` | One manifest per scenario. In the three phone scenarios, a checkpoint that has no passing check fails the run. |
