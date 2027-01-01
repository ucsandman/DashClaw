# Durable execution finality

**Status:** Current implementation contract

**Updated:** 2026-09-05

**Supersedes:** the 2026-05-13 draft design associated with [issue #105](https://github.com/ucsandman/DashClaw/issues/105)

DashClaw keeps two related facts about governed work:

- an **execution claim** says that one caller won authority to begin one attempt;
- an **outcome** says what the caller or reconciliation sweep later recorded about that attempt.

Neither fact makes an external tool call exactly once. The target system remains
outside DashClaw's database transaction. A payment, deployment, file write, or
other effect can succeed even when the caller loses the response or cannot
record the outcome.

For the broader trust boundary and rollout rules, see
[Trust and failure model](trust-and-failure-model.md). For the wire-level action
contract, see [Runtime API](runtime-api.md).

## Current execution flow

1. The client obtains a current guard decision and creates or reuses its bound
   action record.
2. Immediately before invoking the callback, an enforcing client sends
   `PATCH /api/actions/:actionId` with:

   ```json
   {
     "claim_execution": true,
     "attempt_id": "a fresh UUID",
     "agent_id": "the bound agent",
     "act": { "the": "same scrubbed act used for guard and action creation" }
   }
   ```

   A client that already uses `POST /api/guard?record=true` can put the same
   `claim_execution` and `attempt_id` fields in the guard body instead. For an
   allow or warn verdict the server performs this exact claim inside the guard
   request and echoes `{ claimed, attempt_id, action_id, claimed_at }`, so the
   governed call costs one round trip. A refused claim comes back as
   `claimed: false` with `claim_error: "EXECUTION_CLAIM_CONFLICT"` (the PATCH's
   409); a response with no `claimed` key means the server did not fold, and the
   client sends the PATCH. Verdicts the client claims later (require_approval)
   or never (block) are never folded. The Claude Code hook does this since 5.35.0.
3. The server atomically locks the candidate action, validates the guard and
   act binding, consumes any operator or plan authority, and stores the attempt
   claim. Exactly one concurrent caller can win new execution authority.
4. Only a confirmed claim acknowledgement permits the callback to begin.
5. After the callback returns or throws, the client reports a terminal outcome.

The claim is bound to the organization, action, agent, authenticated principal,
act hash, guard decision, and fresh attempt ID. The action must still be
`running`, have a `pending` outcome, use execution protocol 1, and have no prior
claim. A repeat, conflicting, stale, cross-tenant, or malformed claim is denied.
When a call runs on an approval or an approved plan step, the claim also uses
it. If that claim fails, the server answers with `strict_execution_claim: true`
(and `claim_reason: "approval_unavailable"` when the approval was already used
or ran out), and the call must not run, whatever
`DASHCLAW_EXECUTION_CLAIM_POLICY` says.
While a `hard_deny` policy is active, an approval is bound to the review the
operator saw: the matched rules and the reasons. A later call of the same
recorded act, in the same folder, can use it once if its own evaluation gives
the same review. A file write or edit is the exception: its approval covers
only the action the operator approved. If the rules that held the act changed since, the call asks
again. A block always wins. Under an `execution_profile`, only the approved
action itself can be claimed.
A lost claim response is ambiguous: the database may have committed the claim,
so the caller must reconcile rather than request fresh authority automatically.

### Requests whose client does not claim

An agent that uses `dashclaw_guard` or `dashclaw_record` over MCP performs the
action with a tool that DashClaw does not see. Its record has no execution
protocol, and `GET /api/actions/:actionId` then carries
`approval_claim_required: true`. The caller that waits for the answer claims the
run with:

```json
{ "claim_approval": true, "attempt_id": "a fresh UUID" }
```

on `PATCH /api/actions/:actionId`. The server grants it once, to the principal
that made the request, while the record is approved, `running` and has a
`pending` outcome. A refusal is a 409 with `code: "APPROVAL_CLAIM_REFUSED"` and a
`claim_reason`: `already_used`, `not_approved`, `other_principal`, or
`claimed_by_the_call` for a record that its own call claims. After a lost reply
the caller reads the record and compares `execution_attempt_id` with its own.
`dashclaw_wait_for_approval` does all of this. The agent reports the end itself,
so the outcome sweep gives such a record a day after the claim. The same ask made
again after the claim opens a new request. An approval that nobody claims is
closed by the sweep after a day. An imported approval counts as used.

## Outcome API

`GET /api/actions/:actionId/outcome` returns the action's current durable outcome:

```json
{
  "action_id": "act_7f3a2b",
  "status": "completed",
  "outcome_at": "2026-09-05T16:00:00Z",
  "summary": "Completed the governed operation",
  "error_message": null,
  "progress": null,
  "elapsed_ms": 4823
}
```

`POST /api/actions/:actionId/outcome` accepts one of these agent-reported
terminal states:

| State | Meaning |
|---|---|
| `completed` | The caller reports that the callback completed. |
| `partial` | The caller reports partial progress and supplies a progress object. |
| `failed` | The caller reports failure and supplies an error message. |

`lost_confirmation` is reserved for the server (see [Unconfirmed closes](#unconfirmed-closes)). Outcome writes are
one-shot: the repository updates only a row whose `outcome_status` is still
`pending`. Competing or repeated terminal writes receive a conflict instead of
rewriting history. The route also refuses a reported outcome for actions whose
lifecycle is blocked, awaiting approval, cancelled, or already failed.

A successful outcome write closes an open lifecycle consistently:

| Outcome | Lifecycle status |
|---|---|
| `completed` | `completed` |
| `partial` | `failed` |
| `failed` | `failed` |
| `lost_confirmation` | `unknown` |

An already-terminal lifecycle stays authoritative, and the first closure
timestamp and closure provenance are preserved.

## Compatibility with legacy lifecycle updates

Older integrations close actions through `PATCH /api/actions/:actionId` by
setting the lifecycle `status`. That path implicitly sets a still-pending
outcome to `completed` or `failed`. This keeps legacy records internally
consistent, but it does not retroactively add an atomic execution claim.

A record can also be created already finished, for example with
`dashclaw_record` and status `completed`. `POST /api/actions` with status
`completed` or `failed` stores that outcome and its time at once, so a later
outcome report gets the usual conflict. `outcome_at` is the time the record was
logged. If the client gave no start, `timestamp_end` is that time too.
`duration_ms` is never derived. Blocked and cancelled actions never ran, so
their outcome stays `pending`, and the dashboard shows only their status.

Rows created already completed before this rule still store `pending`. The
action list, the action read, and `GET /api/actions/:actionId/outcome` report
them as `completed`, with no `outcome_at` or `elapsed_ms`.

Protocol rollout is explicit:

- A current server advertises `execution_claim_required: true` and
  `claim_protocol: 1`. An advertised malformed or unsupported contract fails
  closed.
- Hooks and OpenClaw preserve their prior guard and approval behavior when the
  advertisement is entirely absent. This compatibility mode has no atomic
  one-attempt claim. `DASHCLAW_REQUIRE_EXECUTION_CLAIMS=1` rejects that legacy
  response after an operator upgrades the server.
- Node `runGoverned()` and Python `run_governed()` always require a confirmed
  protocol-1 claim. They stop before the callback on an older server.

## Reconciliation and retries

An outcome is an audit assertion, not proof about the remote system. These
states guide investigation but do not independently authorize another effect:

| Observed state | Required interpretation |
|---|---|
| No confirmed claim | Do not invoke. Resolve whether the claim committed. |
| `pending` after a confirmed claim | Attempt may still be running or its result may be unreported. |
| `completed` | DashClaw recorded completion; verify target state when the consequence warrants it. |
| `failed` | The callback reported failure; the external system may still have applied some or all of the effect. |
| `partial` | Reconcile the recorded progress and target state before cleanup or another attempt. |
| `lost_confirmation` | Completion is unknown. Reconcile; never presume the effect did not happen. |

Safe automatic retry requires a target-system primitive such as an idempotency
key, compare-and-set token, transaction identifier, or authoritative read-back.
DashClaw's action idempotency key deduplicates ledger creation. It does not
deduplicate the external effect.

The governed SDK helpers preserve this distinction:

- callback failure is reported as a failed outcome and rethrown;
- completion-report failure after a successful callback raises a distinct
  confirmation error and requires reconciliation;
- claim rejection, loss, or malformed acknowledgement stops before callback
  execution.

## Stale outcome sweep

The outcome sweep atomically changes old `pending` outcomes to
`lost_confirmation` and reconciles an open lifecycle to `unknown`. It skips rows
whose legacy lifecycle is already terminal. The same `outcome_status =
'pending'` predicate resolves races between an agent report and the sweep: one
wins and the other observes a terminal row.

The sweep improves ledger visibility. It cannot determine whether an external
effect happened, and it does not grant replacement execution authority.

## Unconfirmed closes

A harness hook can know that a call is over without knowing how it ended. The
user interrupted it, it went on in the background, the transcript shows no result, or the harness reports a
command's output without its exit code (Codex does this for shell commands). The
hook then sends `unconfirmed: true` with its close:

- The server stores lifecycle `unknown` and outcome `lost_confirmation` at once.
  Confidence scoring leaves these rows out, and so does the success rate on the
  decisions page.
- `status` in that request is `completed`, because a server from before this flag
  ignores the flag and accepts no other word there. Such a server records the
  call as completed, as it did before.
- An agent still cannot send `unknown` or `lost_confirmation` itself.

A call that ran and failed is reported as `failed`. Claude Code sends those to
the `PostToolUseFailure` event, not to `PostToolUse`. Commands of a coding agent
fail often, for example a test run with a failing test, so failures that a hook
reports do not count toward the `repeated_failures` signal and do not raise the
history part of the risk score. Denied approvals still count.

## Implementation references

- [Execution-claim repository](../../app/lib/repositories/actions.repository.execution.ts)
- [Action claim route](<../../app/api/actions/[actionId]/route.ts>)
- [Outcome repository](../../app/lib/repositories/actions.repository.outcome.ts)
- [Outcome route](<../../app/api/actions/[actionId]/outcome/route.ts>)
- [Node governed helper](../../sdk/dashclaw.js)
- [Python governed helper](../../sdk-python/dashclaw/client.py)
- [Audit remediation and verification](../audit-remediation-2026-09-05.md)
