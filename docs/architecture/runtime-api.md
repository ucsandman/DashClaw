# Minimal Runtime API

These endpoints define the minimal governance contract for custom agent integrations: policy, approval, execution claim, and recorded outcome. The operator dashboard and registered capability executor build on this contract. SDK callers remain responsible for routing their actual effect through the governed callback.

This page documents the minimal runtime contract. For the complete generated route inventory, see [`../api-inventory.md`](../api-inventory.md). For durable outcome semantics, see [`durable-execution-finality.md`](./durable-execution-finality.md).

## The Governance Loop

A fully governed action usually follows this flow:

1. **Guard** (`POST /api/guard`) -> "Can I do this?" State `confidence` (0-100) here, before acting: it rides onto the action record and is scored against the real outcome on `/decisions`, so it is a prediction rather than a postscript.
2. **Record** (`POST /api/actions`) -> "I am doing this."
3. **Assumption** (`POST /api/assumptions`) -> "This belief matters while I act." Optional, but recommended when reasoning integrity matters.
4. **Outcome** (`POST /api/actions/:actionId/outcome`) -> "This actually completed, partially completed, or failed."

`PATCH /api/actions/:actionId` still exists for legacy lifecycle updates, but the current durable-finality path is `POST /api/actions/:actionId/outcome` plus `GET /api/actions/:actionId/outcome` for polling.

One decision from step 1 forks the loop instead of following it straight through: `allow_contained` (see [Containment Verdicts](#containment-verdicts-allow_contained) below) records the action as usual, but the "doing this" happens inside a staged worktree — the lifecycle is record -> diff artifact -> `awaiting_promotion` -> promote (governed merge) or discard, in place of a synchronous approve/deny.

## Plan authorization (preflight)

Long-horizon runs amortize approvals: `POST /api/plans` submits an ordered
step list; every step is dry-run through the full guard pipeline
(side-effect-free) and stored with its preview verdict; the operator reviews
one card on /approvals (per-step overrides included). Approved steps become
single-use, act-or-goal-bound, TTL-bound authority: when a protocol-1 caller
later presents a matching action that evaluates to `require_approval`, the
guard selects the step read-only and returns `allow` with
`builtin:plan_grant` provenance. Immediately before execution, the claim
rechecks current policy, principal, and exact act, then atomically consumes
the selected step with one attempt. Explicitly denied steps are raised to
`block` on match for the plan's TTL. A plan grant never downgrades `block`,
nothing auto-approves, and revocation (`POST /api/plans/:id` verdict
`revoke`) takes effect before any unclaimed attempt — authority selection and
claim validation read current state rather than a cached grant.

**Read authorization.** `GET /api/plans` and `GET /api/plans/:id` are
readable by any credential in the org — matching the approvals and
decisions model, the org credential is the trust boundary, and plans are
not agent-private.

**Accepted risk — deny binding is org-wide.** A denied step's match is
deliberately scoped to the org, not to the agent that submitted the plan:
agent identities are self-asserted at guard time (absent a verified JWT), so
scoping a denial to `agent_id` would let the denied act evade the operator's
"no" simply by resuming under a different claimed identity. The tradeoff: a
hostile org credential could submit a plan step that mirrors legitimate
work, bait an operator into denying it, and thereby block that act for
every agent in the org for the grant's TTL — a self-inflicted denial-of-service.
This is accepted, not mitigated away, because submitting a plan already
requires an org API key (inside the trust boundary), and three controls
bound the blast radius: the review card discloses the org-wide match before
the operator decides, `revoke` lifts a bad denial instantly, and the denial
expires with the TTL regardless.

### Plan deviation events

While an agent has a live approved plan, every guarded action is also
classified against that plan's steps (RFC
`docs/rfcs/2026-08-11-plan-deviation-events.md`). An action that departs from
the plan — same declared intent but a different actual payload
(`act_substitution`), a path or system outside the step's declared scope
(`scope_escape`), a matching action type with a different goal (`goal_drift`),
no matching step at all (`unplanned_action`), a second action against an
already-consumed step (`budget_overrun`), or an approved step the run never
executed (`step_abandoned`) — is recorded as a `plan_deviations` row and
echoed into the guard decision's `context._plan_deviation`.

Three invariants govern the mechanism:

- **Recording is unconditional and policy-free.** The row is written whether
  the decision was `allow`, `warn`, `require_approval`, or `block`. Detection
  and consequence are separate subsystems.
- **The shipped default is consequence-free.** No `deviation_response` policy
  row is installed; consequence is an operator's explicit opt-in — the
  `deviation_response` policy type maps each kind to `warn` /
  `require_approval` / `block` (tighten-only, with `escalate_action` as an
  explicit ceiling so blocking requires opting in).
- **The detector fails soft.** A broken deviation computation never blocks,
  delays, or fails a guard call — it only costs detection coverage.

The agent learns of a deviation through a warning line on the guard response
(the same channel as `Covered by plan …`). Deviations ride existing payloads:
`GET /api/plans/:id` and `GET /api/actions/:id` gain `deviations[]`, and the
operator resolves one through `POST /api/plans/:id` with
`{ "verdict": "resolve_deviation", "deviation_id": "dv_…", "resolution":
"acknowledged" | "accepted" | "rejected", "amend_plan": true? }`.
`amend_plan` (valid only with `accepted`) appends the observed action to the
plan as a new approved step — acceptance as a recorded amendment, for future
matches only; resolving a deviation never releases a pending approval.
Agents may additionally self-report (`plan_step_id` / `deviation_note` on
`POST /api/actions`): self-reports are recorded as `agent_reported` claims
capped at `low` severity and can never suppress or downgrade server-derived
detection.

**Honest limitation:** the detector observes *claims*, not ground truth — it
can only diff what was declared to the guard. An ungoverned action produces
no deviation event; deviation strengthens governed paths, it does not create
coverage. Output-side file truth still belongs to commit-time gates.

---

## Core Endpoints

### 1. Guard (`POST /api/guard`)

Evaluates active guard policies for a proposed action. It does not execute the action. It returns `allow`, `warn`, `allow_contained`, `require_approval`, or `block`.

Risk scores are computed server-side from structured fields such as `action_type`, `reversible`, `systems_touched`, and `declared_goal`. The agent-supplied `risk_score` is advisory. DashClaw takes the max of the server heuristic, any active org risk-template score, and the agent-reported score, then may apply predictive-risk adjustment when enabled. Two calibration guarantees hold in the predictive layer: high velocity alone never raises risk (the +5 velocity term only amplifies a demonstrated failure rate), and the optional LLM adjustment (±20) is only consulted when *server-side* evidence crosses the threshold — an inflated agent-reported score can raise the final score but never recruits the LLM amplifier. The response returns `risk_score` (authoritative/effective), `agent_risk_score` (raw agent-supplied value, or `null`), and `risk_breakdown` — the full derivation ledger (`base` + `modifiers` -> `server_total`; `template`; `client_reported`; `effective`; `predictive` split into `statistical_adjustment` and `llm`; `final`). The same breakdown is persisted with the decision and exposed on `GET /api/actions/:id` under `guard_decision.risk_breakdown`, so every escalation is explainable after the fact.

Prompt-injection scanning runs against `declared_goal` before guard evaluation and can reject malicious input with `400`.

**Request:**
```json
{
  "action_type": "deploy",
  "declared_goal": "Deploy build #402 to production",
  "risk_score": 85,
  "agent_id": "deploy-agent-1",
  "agent_name": "Deploy Agent",
  "systems_touched": ["production"],
  "reversible": false,
  "confidence": 75
}
```

`confidence` is the agent's own 0-100 odds that the action completes without a human stepping in. It is advisory and storage-only: it never reaches evaluation, `risk_score`, containment, the replay binding or the idempotency key. Accepted as an integer 0-100 (a numeric string is coerced); anything else is dropped rather than rejected, since an optional advisory field must never fail a guard call. Omitted leaves the record's column default of 50, which `/decisions` reads as "unstated" and does not score. On stateless transports (the hosted MCP connector, SDK `guard()` then `createAction()`), a later `POST /api/actions` that states no confidence inherits it from the most recent guard decision for the same org, agent, action type and declared goal within 24 hours, and stamps that decision's id as `guard_decision_id` when the client sent none, so the link from the scored row back to the prediction is explicit. An explicit value, including an explicit 50, is never overridden.

**Response:**
```json
{
  "decision": "allow | warn | allow_contained | require_approval | block",
  "decision_id": "act_gd_...",
  "action_id": "act_gd_...",
  "reason": "Risk score exceeds org threshold",
  "signals": ["Production access", "High risk score"],
  "matched_policies": ["pol_..."],
  "risk_score": 85,
  "agent_risk_score": 85,
  "evaluated_at": "2026-05-13T02:57:00.000Z",
  "reasons": ["Risk score exceeds org threshold"],
  "warnings": []
}
```

`decision_id` is the canonical id of this guard evaluation (`act_gd_…`). Without successful inline recording, `action_id` is a deprecated alias of that decision id. Do not pass a decision id to approval or action endpoints. With `POST /api/guard?record=true`, require `recorded: true` and use the returned action-record `action_id`; a separate `POST /api/actions` can also create that record. Approval polling, execution claims, and outcome updates all require the action-record id. Since 5.35.0 a `?record=true` body may also carry `claim_execution: true` and an `attempt_id`; for an allow or warn verdict the server then performs the execution claim in the same request and echoes `claimed`, `attempt_id` and `claimed_at` (a refused claim is `claimed: false` with `claim_error: EXECUTION_CLAIM_CONFLICT`), so a governed call needs no follow-up `PATCH`. A response without a `claimed` key means the claim was not folded and the client sends the PATCH.

**A `require_approval` verdict opens its approval request.** When the call names an `agent_id` and a `declared_goal`, the guard creates the `pending_approval` action record itself, with or without `?record=true`, and returns `recorded: true` with that record's `action_id`. The request appears on `/approvals` and fires the configured approval prompts, so an operator can answer it whether or not the client follows up. Wait on the returned `action_id`. A repeat of the same ask while the request is still open (same agent, action type, goal, act content hash and API principal) returns the same `action_id` and sends no second prompt, and a `POST /api/actions` for that ask answers `202` with the open request and `open_request_reused: true`. Pass `?record=false` to evaluate only, or send `self_test: true` in the body; probes, smoke tests and test agents should, or their asks prompt the operator. The verdict is advisory to a client that does not wait: opening the request does not stop an agent that proceeds without the answer.

**Granted operator approvals are honored at a bound execution checkpoint.** A client advertising `execution_claims` can select a recent, unused protocol-1 approval for the same organization, agent, action type, exact goal, and null-safe act hash. It must have been approved within 15 minutes and remain eligible for execution. Selection adds `builtin:operator_approval` and can change `require_approval` to `allow`; it does not consume the approval. The execution claim rechecks current policy, binds the authenticated principal and identity assurance, and atomically consumes the selected authority with one recorded attempt. A `block` decision is never downgraded. Older clients cannot obtain this new approval-reuse authority. See the [execution contract](./durable-execution-finality.md) and [per-surface enforcement boundary](./enforcement-boundary.md).

**Assumption-invalidation alerts ride the guard response.** When an operator invalidated an assumption this agent (or its identity family) recorded and the alert has not been acknowledged, the response carries an `assumption_alerts` array (newest 3): `{ message_id, assumption_id, assumption, invalidated_reason, action_id, invalidated_at }`. Advisory only — it never changes the decision. Acknowledge by marking the underlying inbox message read (`PATCH /api/messages { "message_ids": [...], "action": "read" }`); the Claude Code pretool hook surfaces the warning and acknowledges automatically. Until acknowledged, the alert rides every guard call — that is what "mid-task" means for agents that are not resident.

`GET /api/guard` lists recent guard decisions and supports filters such as `agent_id`, `decision`, `days`, `limit`, and `offset`. `days` (1–90) windows both the rows and the `total` count to the last N days, so `?decision=block&days=7` returns the true weekly denied count via `total`; without `days` the list spans all history.

**Scoped delegation constraints (`delegation_constraint` policy type).** A composed subagent's effective authority is a provable subset of its parent's, enforced on every guard call made with a `parent:child` identity.

| Rule field | Type | Effect |
|---|---|---|
| `parent` | string (default `*`) | Which parent identity this constraint applies to. |
| `child_types` | string[] (default `['*']`) | Which child segments are constrained. |
| `max_risk_score` | number 0–100 | Ceiling on `effectiveRiskScore` (the post-predictive value, same number the decision itself is judged on). |
| `allowed_action_types` / `blocked_action_types` | string[] | Action-type allow/block list. |
| `blocked_path_globs` | string[] | Path scope, matched with the same `matchesProtectedPath` semantics as `protected_path`. |
| `max_depth` | integer 1–8 | Maximum `parent:child:...` nesting depth. |
| `escalate_action` | `require_approval` \| `block` (default `require_approval`) | What happens on a violation — never a grant. |
| `require_verified_parent` | boolean | Fail closed on an unverified caller identity — without Phase-2 JWKS identity configured, every composed call is unverified and escalates. |

Worked example: a `Constrain subagents` policy sets `{ parent: '*', child_types: ['*'], max_risk_score: 40, escalate_action: 'require_approval' }`. A composed child `claude-code:explore` calls guard with `risk_score: 75` (above the 40 ceiling) — the decision downgrades from whatever the bare risk score would earn to `require_approval`, and the policy id appears in `matched_policies` with reason `risk 75 exceeds the delegated ceiling 40 for claude-code:explore`. The same child calling with `risk_score: 5` is unaffected; the constraint does not match. The bare parent `claude-code` (no `:` in `agent_id`) is never evaluated against this policy at all — it is a hard no-op for non-composed callers, so every existing single-agent fleet sees zero behavior change.

The evaluator fires only on composed identities — an `agent_id` containing the reserved `:` delimiter. Provenance-mode callers (a base `agent_id` plus `intel.subagent`) are documented **out of v1 scope**; only the composed-id calling convention is constrained today. Attenuation only tightens: this policy type can escalate a decision to `require_approval` or `block`, but it has no grant path of its own. Like every other raiser (risk calibration, other policies), a `require_approval` it produces can still be covered by an operator-sanctioned grant — `allow_grant`, a plan grant, or an operator approval; `block` remains absolute.

**Role constraints (`role_constraint` policy type, v5.17.0).** The same tighten-only bundle for **top-level** agents: a named authority profile ("workbench") per agent role. The policy row is the role — its `name` is the role name, its `agent_ids` targeting is the membership — and the rules are the bundle. There is no composed-id gate: the evaluator fires for any agent the policy targets, and composed `parent:child` callers inherit their parent's role automatically (targeted policies already match the base id).

| Rule field | Type | Effect |
|---|---|---|
| `allowed_action_types` | string[] | Action types the role may use; anything outside the list escalates. |
| `blocked_action_types` | string[] | Action types the role may never use. |
| `max_risk_score` | number 0–100 | Ceiling on `effectiveRiskScore` (the post-predictive value). |
| `blocked_path_globs` | string[] | Path scope, matched with the same `matchesProtectedPath` semantics as `protected_path`. |
| `allowed_tools` / `blocked_tools` | string[] | Tool-level scope, checked before the action-type checks above: glob patterns matched case-sensitively against the harness tool name (`Bash`, `Write`, `mcp__<server>__<tool>`). `*` is the only wildcard — no `**`, no `?`; `mcp__server__*` covers a whole MCP server. A missing tool name (bare SDK callers) makes both a no-op. |
| `escalate_action` | `require_approval` \| `block` (default `require_approval`) | What happens on a violation — never a grant. |

Worked example: a `Reviewer` policy targets `agent_ids: ["review-bot"]` with `{ allowed_action_types: ["file_read", "code_review", "comment"], max_risk_score: 50, escalate_action: "require_approval" }`. When `review-bot` calls guard with `action_type: "deploy"`, the decision escalates to `require_approval` with reason `action type "deploy" is outside the "Reviewer" role's allowlist` — the out-of-role attempt lands in the Approvals inbox showing what the agent reached for, instead of silently dropping. Membership is row scoping, not evaluator matching: an untargeted agent is never evaluated against the role at all. Like `delegation_constraint`, it only tightens; an operator-sanctioned grant can still cover a `require_approval` it produces, and `block` remains absolute.

On Claude Code, blocked tools become Claude Code deny rules at session start (the `dashclaw_scope_sync` SessionStart hook, see `hooks/README.md`), so a blocked tool can't even be chosen; allowlists (`allowed_tools`) are server-enforced only, since Claude Code's deny list cannot express "deny everything except".

Attenuation is enforced against the identity the caller *asserts* in `agent_id`, not a cryptographically verified one. Combine `require_verified_parent: true` with the Phase-2 JWKS identity system for a cryptographic claim rather than a self-reported one.

**Assumption hold (`assumption_hold` policy type, 2026-09-05).** Invalidating an assumption on `/assumptions` already notifies the agent — `assumption_alerts` rides on the guard response and the pretool hook prints it — but that notice is advisory and the verdict stays `allow`. This policy type makes it authority: the agent family's next action at or above a risk floor waits for a human, with the reason naming the stale assumption.

| Rule field | Type | Effect |
|---|---|---|
| `window_minutes` | integer 1–10080 (default 60) | How recently the assumption must have been invalidated to still hold. |
| `min_risk_score` | number 0–100 (default 40) | Floor on `effectiveRiskScore` (the same post-predictive value `role_constraint` reads). Below it, nothing is held — reads and other low-risk calls keep flowing. |
| `escalate_action` | `require_approval` \| `block` (default `require_approval`) | What a stale assumption does. Hold, not block, unless the operator opts in. |

Scope is the agent **family**, matched exactly the way the advisory alert matches it: the `agent_id` itself, its base id, and any composed `<agent_id>:%` child. `assumptions` carries no `agent_id`, so the lookup joins the parent action (`action_records.agent_id`, org-scoped) — `listRecentInvalidatedForAgent` in `app/lib/repositories/assumptions.repository.ts`, capped at 3 rows, newest first, wrapped fail-soft so a broken lookup can never fail a guard call. A 30-second negative cache ("this family had no recent invalidation") keeps the steady state free; `notifyAssumptionInvalidated` clears it, so a fresh invalidation takes effect immediately.

Worked example: an operator invalidates `"the staging DB is a copy of prod"` with reason `"staging was reseeded Tuesday"`. The agent's next `deploy` (risk 70) escalates to `require_approval` with reason `assumption "the staging DB is a copy of prod" was invalidated 4 min ago (staging was reseeded Tuesday) — "Stale Assumption" holds this action until a human confirms`, which is what `/approvals` shows on the held card. Relief is the normal path, not an exception: the rule evaluates inside `runLocalPolicies`, ahead of both grant passes, so an operator approval, a "don't ask again" shape grant, or the window simply elapsing all clear it. It keys on the `assumptions` table rather than the notification's read state — the hook acks that message the moment it prints it — so no client hook changes.

#### Containment Verdicts (`allow_contained`)

A fifth decision sits between `warn` and `require_approval`: **execute now, but staged.** A `risk_threshold` policy may set `rules.contain_above` (must be strictly below `rules.threshold`); a score landing in `[contain_above, threshold)` returns `allow_contained` instead of `require_approval` — but only when the act is eligible. Eligibility is a split responsibility: the **server** (`isContainableAct`) proves the act's effects land in a medium that can be staged and reviewed, and falls back to `require_approval` if it cannot prove this, regardless of score.

Two staging media, each with its own basis and its own capability string:

| Basis | Eligible act | Staging medium | Required capability |
|---|---|---|---|
| `file` | `Edit`/`Write`/`MultiEdit` file mutations | git worktree | `allow_contained` |
| `shell_file_ops` | a shell act the evidence classifier grades as a clean, non-network `apply` operation (no flags, not a `git push`/`pull`/`fetch`) | git worktree | `allow_contained` |
| `db_branch` | a `sql` act, or a shell act the classifier flags `database` carrying no other effect flag (`ddl` and `whereless` are NOT disqualifying — they are what containment is for; `indirect_client`, a client inside `bash -c`, a loop or `$( )`, is) | ephemeral Neon branch of the target database | `allow_contained:db` |

The server has **no git-repository check and no Neon-account check at all**. Both requirements are enforced entirely **client-side, by the hook**: staging happens in a git worktree or a database branch, so outside a git repository — or with no `NEON_API_KEY`, or against a non-Neon host, or for a command that may reach another server than the branch — the hook simply never advertises the capability for that call and the verdict lands as `require_approval` (RFC [2026-09-04](../rfcs/2026-09-04-database-containment.md)). HTTP calls, payments, message sends, and deploys are never eligible server-side.

**The database mechanism.** A Neon branch is copy-on-write, created in seconds, inherits its parent's roles and passwords, and self-deletes on an expiry timestamp — which is what makes a live database reversible enough to contain. On the first `db_branch` verdict of a session the hook branches the target database, rewrites the command's connection to the branch (URL substitution, or an `export` of `DATABASE_URL` and `PGHOST` in front of it), and reuses that branch for the rest of the session exactly as it reuses one worktree. The evidence it posts is the statement as run, the schema diff Neon reports between the branch and its parent (or a note saying there is none — data changes are not diffable), and the tail of the command's output. Cleanup is expiry: nothing to remove, and Discard needs no Neon key.

**Capability negotiation is non-negotiable.** A caller only ever receives `allow_contained` if it advertised the capability string for **that basis** on the guard call (`context.client_capabilities`). A caller that does not advertise, or whose act fails the server's eligibility check, gets `require_approval` instead, with `risk_breakdown._containment: { downgraded_to_interrupt: true, reason: 'client capability not advertised' }` (the `reason` is the eligibility-check's basis string when eligibility itself failed, e.g. `'git network subcommand'`) — version skew only tightens, never loosens. In particular, a hook that advertises only `allow_contained` can never be handed a `db_branch` verdict. The bare Node and Python SDKs do not advertise either capability by default (a bare SDK caller has no worktree or branch machinery to stage into); only hook-cooperating harnesses (Claude Code, Codex, Hermes) that implement the redirect opt in.

**Lifecycle.** `action_records.containment_status` moves `null -> contained -> awaiting_promotion -> promoted | discarded`. The merge target (`containment_ref`, `dashclaw/contained-<session>-<instance>`) is **stamped server-side at guard `?record=true` time**, derived from the payload's `harness_session_id` plus the hook's instance discriminator (`containment_instance`, sha256(base_url|agent_id)[:12] — so two co-installed hook instances sharing a harness session never collide on the same branch/worktree), and returned in the guard response's `containment.ref`; the hook creates its worktree branch under that name (falling back to an identical local derivation for older servers). The later `awaiting_promotion` flip can only *fill* a missing ref on legacy rows — a client ref conflicting with the server stamp fails the flip with `409`, so the flip carries no attacker-controllable merge target. On a contained mutation the hook stages the effect into a per-session git worktree (`.dashclaw/contained/<branch-segment>`, the ref minus its `dashclaw/contained-` prefix) instead of the working tree, then posts the resulting diff as an artifact (`artifact_type: 'patch'`, capped by `DASHCLAW_CONTAINMENT_DIFF_CAP_BYTES`, default 1.5MB) linked to the action. An operator reviews the diff on `/approvals` (Containment tab) and clicks **Promote** or **Discard** — `POST /api/actions/:actionId/containment { verdict: 'promote' | 'discard' }` (operator-authenticated). Promotion is itself governed: it creates a synthetic, pre-approved `containment_promote` action whose act is the exact `git merge --no-ff <containment_ref>` command, act-hash-bound and single-use, so the merge that lands staged effects into the real tree goes through guard like everything else. `dashclaw contained list|diff|apply` is the CLI-side counterpart the agent/developer runs to execute an already-promoted merge.

**Database lifecycle differences.** A `db_branch` verdict stamps a `dashclaw/contained-db-<session>[-<instance>]` ref (same shape regex, the `db-` prefix inside the segment), and every consumer branches on that prefix. The evidence artifact is the same `artifact_type: 'patch'`, with `content.kind: 'db'` (`statement`, `diff`, `stdout_tail`, `branch_id`, `db_name`, `note`) — so the evidence binding, the card and the CLI all keep working. Promotion is a **replay, not a merge**: the synthetic grant's act is the action's *original recorded act* (read from the guard decision the row was created from, since `action_records` stores only its content hash), and its `risk_score` is the original action's score rather than the merge path's constant 20, because the replay IS the risky act. `dashclaw contained apply` runs that command through the operator's own shell and environment from the repo root, and cleans nothing up — the staged branch expires on its own. A db ref whose original act cannot be recovered refuses promotion with `409 CONTAINMENT_ACT_MISSING` rather than minting a merge grant for a branch that does not exist.

`block` is never emitted or reached via containment — containment only ever replaces what would otherwise be `require_approval`.

#### External decision provider (optional)

An org can configure **one external decision provider** on `/policies` (URL, optional bearer token, timeout, unavailability posture). During evaluation the guard POSTs the evaluated act to the provider and joins the returned verdict **stricter-wins** into the decision: `allow -> allow`, `warn -> warn`, `escalate -> require_approval`, `deny -> block`. The external authority can tighten the effective decision, never loosen it, and its `deny` is absolute for the evaluated act — no local grant or approval overrides it. Unavailability (timeout, non-2xx, malformed response, identity mismatch, unsupported verdict, or a saved provider config that fails to decrypt) takes the configured posture — `fail_closed` (default, joins as `require_approval`) or `fail_open` (local rules decide alone) — and is always recorded honestly as `external unavailable`, never as external governance that happened. Provenance (provider id, raw and mapped verdict, reason code, policy version, identity, latency, posture) is persisted as a `_external_verdict` sibling in the decision evidence, and operators see the regime on decision detail and `/approvals`. A domain-specific provider can declare an applicability scope — an exact `action_type` allowlist ("Action types it governs" on the same form): out-of-scope acts never call the provider, take no unavailability posture, and record `status: "skipped"` / `regime: "not_applicable"` honestly (`External: out of scope` on the detail page). Wire contract and provider-side rules: [docs/external-verdict-provider.md](../external-verdict-provider.md) (frozen by the [2026-08-13 RFC](../rfcs/2026-08-13-external-policy-verdict-input.md)).

### 2. Actions (`POST /api/actions`)

Records an action in the DashClaw ledger. This endpoint also runs guard evaluation internally. If policy blocks the action, DashClaw creates a blocked action record and returns `403`. If approval is required, the action is created with `status: "pending_approval"`.

Required fields are `agent_id`, `action_type`, and `declared_goal`.

`idempotency_key` is optional but strongly recommended for durable execution. If a row already exists for `(org_id, idempotency_key)`, DashClaw returns the existing action with `idempotent_replay: true` instead of inserting a duplicate.

**Request:**
```json
{
  "agent_id": "deploy-agent-1",
  "agent_name": "Deploy Agent",
  "action_type": "deploy",
  "declared_goal": "Deploy build #402 to production",
  "authorization_scope": "production deploy for service api",
  "risk_score": 85,
  "systems_touched": ["production"],
  "reversible": false,
  "idempotency_key": "sha256:..."
}
```

**Allowed lifecycle statuses:**
```text
running, completed, failed, cancelled, pending, pending_approval, blocked
```

DashClaw can also set `expired` server-side (never client-suppliable): a
`pending_approval` row whose requesting client provably stopped waiting flips
to `expired` and is no longer approvable (see "Approval lifecycle" below).

**Lifecycle table.** `app/lib/action-lifecycle.ts` is the one source of truth
for how a status may change after create:

```text
pending_approval -> running | failed     (operator or chat approve/deny)
pending_approval -> expired              (server-side expiry)
running          -> running | completed | failed | cancelled   (agent; operator cancel)
running | pending -> completed | failed  (outcome / sweep); -> unknown (sweep only)
blocked, completed, failed, cancelled, expired, unknown: terminal
```

A request the table refuses answers `409 { "error": "illegal_transition",
"message", "current", "requested", "allowed" }` (the PATCH also keeps its
legacy `status` key). A request equal to the stored status is a no-op
success. `GET /api/actions/:actionId` and the PATCH response carry
`allowed_next`, the states the action can still move to.

Agent-reported cost and token values are clamped server-side. If `tokens_in` or `tokens_out` are provided without an explicit `cost_estimate`, DashClaw estimates cost from the configured pricing table.

### 3. Durable Outcomes (`POST /api/actions/:actionId/outcome`)

Records the terminal outcome of an action. This is the current durable-finality endpoint and should be preferred over legacy `PATCH /api/actions/:actionId` completion updates.

Allowed agent-reported terminal states are:

```text
completed, partial, failed
```

`lost_confirmation` is reserved for the system sweep at `/api/cron/outcome-sweep`.

**Completed request:**
```json
{
  "status": "completed",
  "summary": "Success: build #402 is live."
}
```

**Failed request:**
```json
{
  "status": "failed",
  "summary": "Deploy did not complete.",
  "error_message": "Health check failed after rollout."
}
```

**Partial request:**
```json
{
  "status": "partial",
  "summary": "Deploy started but manual cleanup is required.",
  "progress": {
    "completed_steps": ["image pushed", "rollout started"],
    "remaining_steps": ["rollback or finish rollout"]
  }
}
```

Rules:

- `error_message` is required when `status` is `failed`.
- `progress` object is required when `status` is `partial`.
- First terminal outcome wins.
- A later POST returns `409 { "error": "outcome already set", "current_status": "..." }`.
- Summary, error, and progress strings are secret-scanned/redacted before storage.

`GET /api/actions/:actionId/outcome` returns the current outcome state, including elapsed time where available.

**Closure provenance (`close_source`).** Every closed row is stamped server-side with how it closed: `outcome` (this endpoint, or a legacy PATCH carrying a real terminal status), `stop_autoclose` (a `close_if_running: true` PATCH won the close), or `direct` (created already terminal, e.g. via MCP `dashclaw_record`). This makes outcome coverage computable from durable data instead of matching a summary string. Separately, the Claude Code Stop hook posts one fail-silent per-turn report to `POST /api/coverage` comparing the transcript's `tool_use` ground truth against the session's recorded actions ("record coverage"). Both figures render as a Coverage column on `/agents`, with an explicit "no evidence" state, and feed a posture finding when either drops below 90%.

**Lineage stamping (`harness_session_id`, `subagent_uuid`).** Every recorded action — pretool's `?record=true` payload, the `POST /api/actions` fallback, and the Stop hook's text-turn actions — carries its harness session (`harness_session_id`), and subagent leaf calls also carry the subagent instance uuid (`subagent_uuid`). Spawn (`Agent`/`Task`/`Workflow`) rows carry the spawned agent's uuid via `outcome_metadata.spawned_agent_uuid` on the outcome PATCH — the only `outcome_metadata` key the server persists (into `outcome_progress`); every other key is still dropped. A multi-agent fan-out is joined from this evidence at read time (never guessed client-side) and surfaced on the `/agents` Fan-outs panel, deep-linking to the scoped `/swarm` graph.

**Attestation (`attested_model`, `harness`, `harness_version`).** Every guard call from a hook-cooperating harness declares which model and which harness is making it. The same act is a different risk from a different model, and it is only governable at all on a harness carrying the hook — so the ledger now records *by what*, not only who and what. The Claude Code hook reads the model from the last assistant entry of the harness's own session transcript (`message.model`; it exists on neither hook stdin nor in the environment), reading only the file's tail on each call; Codex and Hermes declare `harness` and no model; a caller the hook cannot recognise says `unknown` rather than guessing. The three fields ride the persisted decision context (no schema change) and are lifted onto every reader — `GET /api/guard`, `GET /api/guard/decisions`, and the FK-linked `guard_decision` on `GET /api/actions/:id` — so the `/decisions` detail shows them as a chip. They are **client-declared attribution, never proof**: the transcript is a file the harness owns, so a hostile client can state anything. Same posture as `enforcement_mode`; no policy grants on these fields, and outward copy never claims DashClaw verifies which model acted.

**Effect preview (`observed_effect`).** A hook that can run a `Bash` command first in a throwaway snapshot attaches what it observed as one optional object on the guard context (RFC `docs/rfcs/2026-12-29-effect-preview.md`): `{ v: 1, status: 'observed' | 'partial' | 'unavailable', verdict: 'harmless' | 'harmful' | 'unknown', headline, effects: [{ kind, severity: 'harm' | 'note' | 'info', text, count?, examples? }], limits: [], exit_code?, timed_out?, duration_ms?, run_ms?, applies_snapshot? }`. Caps: `headline` 300 characters; at most 12 effects with `text` up to 400, `kind` up to 40 characters of `[a-z0-9_]`, and at most 6 `examples` of 200 each; at most 6 `limits` of 400 each. The field is deliberately outside the guard input schema: a malformed or oversize object is dropped whole and silently, so it can never 400 a governed call. What continues is normalized and passed through the same redaction as the rest of the guard context, then stored with the decision context (no schema change). The server reads it only for an act of `kind: 'shell'`, after the calibration controller and before the grant passes: a `harmful` observation raises `allow` / `warn` / `allow_contained` to `require_approval` (reason `Effect preview: <headline>`, matched policy `builtin:effect_preview`) and is recorded as an ungrantable gate, so `allow_grant` policies, the approval pause and the interruption budget cannot clear it, while an operator's approval of the same act still covers the retry; a `harmless` observation changes nothing by default. Only when the org has an active `effect_preview_pass` policy covering the agent (off until an admin adds it on `/policies`) does a `harmless` observation with `status: 'observed'` and `applies_snapshot: true` lower a policy-raised `require_approval` to `warn` (markers `builtin:effect_preview_pass` and the policy's id), and never past an ungrantable gate; `unknown` and `unavailable` change nothing, and no observation ever touches a `block` or a containment promotion. The outcome is recorded as `risk_breakdown._effect_preview: { verdict, status, action: 'raised' | 'lowered' | 'none' }`. Readers: `GET /api/actions?status=pending_approval` lifts the normalized object onto each row as `observed_effect` (the "Observed effect" block on `/approvals` and `/approve`), the `/decisions` detail shows the same block with "Passed after preview" when the verdict was lowered, and Telegram and Discord asks carry one line of fixed wording plus a count (the hook's own sentences can name files, so they stay inside DashClaw; callers who may not review evidence get the same wording in `observed_effect`). The observation is **client-reported**: that is why lowering on it is an explicit owner choice, bounded as above. Bare SDK and MCP callers never send it.

### 4. Assumptions (`POST /api/assumptions`)

Records beliefs underpinning an action. Assumptions are useful for drift detection, auditability, and post-action review.

The parent action must exist. DashClaw returns `404` if `action_id` is unknown.

**Request:**
```json
{
  "action_id": "act_...",
  "assumption": "The staging tests passed successfully.",
  "basis": "CI run 402 was green before deploy."
}
```

**Response:**
```json
{
  "assumption": {
    "assumption_id": "asm_...",
    "action_id": "act_...",
    "assumption": "The staging tests passed successfully.",
    "basis": "CI run 402 was green before deploy."
  },
  "assumption_id": "asm_...",
  "security": {
    "clean": true,
    "findings_count": 0,
    "critical_count": 0,
    "categories": []
  }
}
```

`GET /api/assumptions` supports filters such as `action_id`, `agent_id`, `validated`, `stale`, `limit`, and `offset`. `drift=true` adds a drift summary. Invalidated rows carry `notification_status` (`unread` | `acknowledged`) — the delivery state of the invalidation notice sent to the owning agent.

**Invalidating notifies the owning agent.** `PATCH /api/assumptions/:assumptionId` with `{ "validated": false, "invalidated_reason": "..." }` (operator action — the context menu on `/assumptions`, or a direct API call) also sends the assumption's owning agent a durable inbox message (`message_type: "assumption_invalidated"`, `doc_ref` = the `asm_…` id, body = a JSON directive with the assumption, reason, and parent `action_id`). The PATCH response reports `notification: { message_id }` on success or `notification_error: "notification_failed"` if the message could not be created — the invalidation itself still succeeds. From then on the agent's guard calls carry `assumption_alerts` until the message is marked read.

---

## Non-Fabrication Policy & Signed Evidence

A `non_fabrication` guard policy verifies that an action's outbound **content** states no fabricated operational fact before the action proceeds.

**How it works.** Attach two fields to a guard call or `createAction`:

- `content` — the outbound text to check (e.g. a drafted message or letter).
- `source_of_truth` (Node SDK: `sourceOfTruth`) — the facts the content is allowed to state: `{ allowedFacts, requiredFacts, forbiddenPatterns?, extract? }`.

The verifier confirms that every operational token (currency amount, date, percentage, and any caller-registered pattern such as an account or invoice ID) traces verbatim to an allowed fact, that every declared required fact is present, and that no forbidden pattern (e.g. an invented statute citation) appears. It returns **pass** or **block** with structured violations.

**Policy config** (the `rules` of a `non_fabrication` policy):

| field | meaning | default |
|---|---|---|
| `action_types` | action types the policy applies to | all types |
| `content_path` | dotted path in the action context holding the content | `content` |
| `source_path` | dotted path holding the source-of-truth | `source_of_truth` |
| `on_violation` | `block` or `require_approval` | `block` |

`require_approval` routes through the existing multi-channel approval flow (dashboard, CLI, PWA, or a configured [approval channel](../approval-channels.md), all resolving one decision).

**Fail-closed.** Any error, ambiguity, or a missing/malformed source-of-truth **blocks**; extraction over-blocks rather than under-blocks. The decision, matched policy, and violations are recorded in the guard-decision ledger (visible in `/decisions`, `/replay/[actionId]`, and the trace) and returned on the response under `non_fabrication`.

### Signed, re-verifiable evidence

Each `non_fabrication` decision attempts to attach a **signed Ed25519 proof receipt**, and the compliance export is a **signed, hash-chained bundle** rather than unsigned markdown/JSON. Receipt signing is best-effort and never gates the verdict: if the instance signing key is unavailable, the decision is still enforced and recorded, but `receipt` may be `null`.

- Public key: `GET /.well-known/jwks.json` (also `GET /api/integrity/jwks`).
- Re-verify a receipt or a bundle: `POST /api/integrity/verify` with `{ "receipt": … }` or `{ "bundle": … }`. Returns `{ "ok": true|false }`. No API key required.
- The compliance export download (`/api/compliance/exports/:id/download`) returns the signed bundle JSON; the human-readable report lives in `bundle.payload.report`.

The signing key is the DashClaw instance's own Ed25519 key — generated and stored on first use, or supplied via the `DASHCLAW_SIGNING_KEY_JWK` env var. It is published once via the JWKS above; there is no separate key system.

**What a signature proves — and does not.** A valid receipt or bundle proves **integrity** (nothing was altered after issuance), the **verdict**, the **ruleset version** (a content hash of the source-of-truth), and the **issuer signature**. It does **not** prove **time-of-issuance** (`issuedAt` is issuer-asserted; there is no trusted timestamp) nor the **semantic correctness** of prose that carries no extractable operational token.

---

## Minimal SDK Flow

The canonical Node SDK is `dashclaw` on npm (version tracked in `sdk/package.json`). The canonical SDK file `sdk/dashclaw.js` exposes 42 public methods across the core runtime and extension surfaces (verify with `npm run sdk:count`).

The minimal governance loop uses only a small subset:

```javascript
import { DashClaw } from 'dashclaw';

const claw = new DashClaw({ baseUrl, apiKey, agentId: 'deploy-agent-1' });

const act = { kind: 'http', request: { method: 'POST', url: deploymentUrl } };
await claw.runGoverned(act, {
  action_type: 'deploy',
  declared_goal: 'Deploy build #402 to production',
  risk_score: 85,
  idempotency_key: claw.deriveIdempotencyKey({
    agent_id: 'deploy-agent-1',
    action_type: 'deploy',
    declared_goal: 'Deploy build #402 to production',
  }),
}, () => deployBuild402());
```

`runGoverned` requires a fresh protocol-1 execution claim before calling the
callback. The action idempotency key deduplicates ledger creation; it does not
make `deployBuild402()` exactly once. Reconcile the deployment provider before
retrying an uncertain result.

See [`../../sdk/README.md`](../../sdk/README.md) for the full SDK catalogue and [`../sdk-parity.md`](../sdk-parity.md) for Node/Python parity status.

## Legacy Support

Legacy v1 paths are still routed through server-side rewrites in `next.config.js`:

- `/api/actions/signals` -> `/api/signals`
- `/api/actions/assumptions` -> `/api/assumptions`
- `/api/actions/assumptions/:assumptionId` -> `/api/assumptions/:assumptionId`
- `/api/actions/:actionId/approve` -> `/api/approvals/:actionId`

Both legacy and canonical paths are live. New integrations should target canonical routes.

## Approval Lifecycle (expiry)

A pending approval is only approvable while approving it can still release
something. Clients declare their poll window at request time with the optional
`approval_wait_seconds` field (integer, 5–86400) on `POST /api/guard` and
`POST /api/actions`; the hooks, MCP server, and both SDKs send their own
defaults (Python pretool hook: `DASHCLAW_APPROVAL_TIMEOUT`, default 30;
MCP/SDKs: 300). The server stamps
`approval_expires_at = now + approval_wait_seconds + 15 min retry grace` on the
pending row — the grace mirrors the operator-approval grant window, so
"operator approves after the hook timed out, agent retries the identical call"
keeps working. Clients that declare nothing get the conservative default
(300 s + grace); rows created before the expiry stamp existed expire 24 h after
creation.

Expiry is lazy (no cron): overdue rows flip to `expired` when the approval
queue is listed (`GET /api/actions?status=pending_approval`), when the action
is read (`GET /api/actions/:actionId`), or when someone tries to approve them.
Acting on an expired record returns **`410 Gone`** with
`code: "APPROVAL_EXPIRED"` — a truthful "this can no longer release anything"
instead of a fake success. `/approvals` renders expired approvals in a
distinct, non-approvable section. For `x402_purchase` actions the paired
purchase row is reconciled in the same lifecycle (`execution_status`:
`pending → expired` on expiry, `pending → denied` on deny), so dead approvals
stop reserving x402 budget.

## Optional Approval Channels

`waitForApproval()` resolves via any approval surface. The dashboard, CLI and PWA post to `/api/approvals/:actionId`; the approval channels verify their own callbacks and end in the same atomic resolve:

- Dashboard approval queue and action detail surfaces
- CLI approval flows
- Mobile PWA approval route at `/approve`
- Telegram approvals when `TELEGRAM_BOT_TOKEN` and `TELEGRAM_ADMIN_CHAT_ID` are configured
- Discord/webhook approval bridges when configured
- Slack, Microsoft Teams, email, SMS and PagerDuty when configured, through `POST /api/approval-channels/[channel]` (see [`../approval-channels.md`](../approval-channels.md))

Every channel is strict by default. It carries fixed descriptions, and it answers a request only when the request is a low risk directory listing and the approver is linked to a current admin who did not create it. An admin can let one channel answer any request with a setting. An answer the channel may not give returns `review_required` and leaves the request pending.

Telegram inbound callbacks hit `POST /api/telegram/webhook`. See [`../telegram-setup.md`](../telegram-setup.md) for setup.
