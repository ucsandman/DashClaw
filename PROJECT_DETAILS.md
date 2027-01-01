---
source-of-truth: true
owner: API Governance Lead
last-verified: 2026-12-31
doc-type: architecture
---

# DashClaw Project Details (Governance Runtime)

DashClaw is decision infrastructure for AI agents. It provides the governance layer between agents and external systems: policy evaluation before execution, human approval when needed, durable action records, terminal outcome tracking, and evidence that operators can audit later.

DashClaw is not an agent framework and not an observability-only product. It does not try to help agents do work. It governs work that agents are about to do or claim they completed.

## What this file is authoritative for

This file describes the runtime architecture, primary surfaces, and integration model. [THESIS.md](./THESIS.md) is authoritative for the product boundary. Mechanical enforcement is limited to installed hooks and the bounded capability executor; SDK and ordinary MCP/API callers must route their actual effects through the governed path.

Generated inventories remain authoritative for generated facts (`npm run derive` builds them; they are not committed on `main`):

| Fact | Source |
|:---|:---|
| Complete API route inventory | `docs/api-inventory.md` and `docs/api-inventory.json` generated from `app/api/**/route.ts` |
| Stable OpenAPI contract | `docs/openapi/critical-stable.openapi.json` built by `npm run derive` |
| SDK parity by domain | `docs/sdk-parity.md` |
| Durable execution finality spec | `docs/architecture/durable-execution-finality.md` |

The generated API inventory marks every route as **stable**, **beta**, or **experimental** and reports the current totals.

## Product boundary

### DashClaw owns

- **Attribution**: which principal and reported agent submitted an action, with `agent_id`, optional `agent_name`, org scoping, and fleet lineage. Harness-integrated rows carry `harness_session_id`; subagent leaves can carry `subagent_uuid`, and spawn rows can carry `outcome_metadata.spawned_agent_uuid`, so recorded multi-agent fan-out evidence can be joined at read time without inventing missing links.
- **Attestation** (since v5.36.0): which model and which harness the client declared it was running on — `attested_model`, `harness`, `harness_version` on the guard context, lifted onto every reader of a guard decision and shown as a chip on the `/decisions` detail. The Claude Code hook reads the model from the harness's own session transcript (it is on neither hook stdin nor the environment); Codex and Hermes declare the harness and no model. Client-declared, never proof: same posture as `enforcement_mode`, and no policy grants on it.
- **Policy decisions**: `allow < warn < allow_contained < require_approval < block`, evaluated before governed execution. The strictest applicable verdict wins; the calling execution seam must enforce it (`docs/architecture/enforcement-boundary.md`).
- **Execution claims**: protocol 1 atomically claims one attempt for the recorded action, principal, agent, exact act, and a fresh policy decision. Operator and plan authority is consumed at claim time. A claim does not make an external effect exactly once or prove its outcome.
- **Human-in-the-loop approval**: approval queues and chat/native approval bridges.
- **Action ledger**: durable `action_records` rows with status, risk, reasoning, assumptions, costs, tokens, and trace data.
- **Terminal outcomes**: one-shot action outcome finality through `GET/POST /api/actions/:actionId/outcome`.
- **Operational signals**: stale actions, lost confirmations, assumption drift, degraded integrations, and policy-relevant alerts.
- **Enforcement visibility**: the three red signals that answer "is governance actually running?" rather than "is the agent behaving?" — `observe_mode` (verdicts logged, nothing enforced), `executed_despite_block` (a gated action ran anyway, witnessed by PostToolUse), and `ungoverned_scope` (tool categories the hook is not governing at all, whose calls never reach the ledger, so their absence would otherwise read as a quiet agent). Contract: `docs/architecture/enforcement-boundary.md`.
- **Evidence**: replayable action detail, traces, graphs, artifacts, and evidence bundles.

### DashClaw does not own

- Agent planning or task execution.
- Wallets, chain anchoring, or on-chain proof systems.
- Tool/provider-specific business logic.
- Cross-project canonical key standards, except as caller-supplied fields that DashClaw can store and enforce, such as `idempotency_key`.

## Primary UI surfaces

| Surface | Path | Purpose |
|:---|:---|:---|
| Approvals inbox | `/approvals` | The one primary human surface: what your agent just tried, what is frozen and waiting on you, and per item — allow, deny, or "don't ask again". That third button approves the action, mints a target-scoped `allow_grant` on a lease you pick (default 24h), and releases the pending approvals the grant covers (a grant covers a call only when the target, every file the call writes and any HTTP request in its act are inside it); it is withheld at or above risk 70, where a grant could not apply anyway, and every live grant is listed above the queue with a countdown and a Revoke button. Every pending item leads with a plain-English sentence for what the command does (`app/lib/plain-language/`), an irreversibility band when the classifier reports the act cannot be undone, and the exact command underneath; an unreadable command renders an honest "not translated" card rather than a guess. Multi-select inline + bulk approve/deny over a capped, SSE-live event stream; a flood banner collapses approval storms with pause-rule and bulk-resolve controls, and pending approvals are never auto-resolved. |
| Decisions | `/decisions` | Visual ledger of governed actions with risk composition, matched policies, approver, outcome status, and replay links. |
| Agents | `/fleet`, `/fleet/[agentId]` | Every agent with its last action, the last 7 days (actions, success rate, blocked) and what waits for you. The page of one agent shows its decisions, the policies that reach it and how often each one stopped it, its sessions and its pairing. |
| Replay | `/replay/[actionId]` | Action-level evidence view for a single governed decision. |
| Policies | `/policies — the Short List + Needs your call + Calibration section` | Interruption-contract cockpit: the Short List (at most ten hard-capped rules permitted to interrupt an unattended run — BLOCK/HOLD/WATCH, ungrantable by default), an optional "Needs your call" list (repeated warnings with Yes / No, "Hide until next time", "Allow for 30 days" and "Always ask me first"; commands one rule asks about too often; rules to relax or add; and, last and closed, feedback on risk scores for people who work on the scoring code), one group open at a time, with a line under the buttons and a "What do these do?" table that say what each one changes and whether it can be undone, policy generation, simulation, import/proof surfaces, and a below-the-fold Calibration section (anchor `#calibration`) — the calibrated interruption controller: operator sets a target false-interruption rate; an online adaptive-conformal threshold learns from approve/deny verdicts (distribution-free bound) plus weighted retrospective warn-review verdicts, with anytime-valid per-agent e-process alarms. Shadow ("Preview") mode records what it would do on every decision (`_calibration` sibling); `relief` ("Fewer interruptions") mode runs the demote arm only (a policy's `require_approval` below the calibrated threshold becomes a recorded `warn`, bounded by `reliefCeiling` — the riskiest action the operator approved and has not since denied at or above — and never for an `ungrantable` rule, an alarmed agent, or a `block`); `active` ("Fewer and more interruptions") runs both arms. No arm ever reaches `allow` or edits a policy row; standing policy changes still route to the `/policies` proposal rails. Default shadow; admin-gated `POST /api/calibration/controller`. Theory: `docs/architecture/governance-core-theory.md`. |
| Policy packs | `/policies/packs` | Pack Gallery: the browsable catalog of curated policy packs (18 packs across audiences — coding agents, spend, outbound comms, unattended runs, infra, data, fleets, support), filterable by audience and strictness, with a per-pack "preview against my history" dry run (`POST /api/policies/simulate { pack }`) and one-click install. Packs installed here land in the Watch tier (forced `warn`, no `short_list` flag) — they feed calibration but cannot interrupt until promoted onto the Short List. |
| Setup | `/setup` | Readiness verification, instance health, setup proof, migration helper entry points, write-path health (live doctor canaries exercise heartbeat/action-ledger/guard-audit writes), the live host canary (hourly external probes of configured hosts as a client, reported via `POST /api/live-canary`), and enforcement liveness: the probe verdict card (`#enforcement-liveness`, holding/stale/broken) shows time-bounded, client-reported diagnostics for synthetic held actions; a probe that stops reporting renders stale, never green. |
| Doctor | `/doctor` | In-app diagnostics from `GET /api/doctor`, grouped by category, with one-click fixes (admin keys) via `POST /api/doctor/fix`. |
| Connect | `/connect` | Path to first governed action, including hosted trial provisioning when `DASHCLAW_HOSTED=true`. |
| Proof | `/proof` | Self-governance evidence: the AI maintainer's own changes run through a live DashClaw instance. Supporting evidence, linked from the footer and about context, not the front door. |

## Runtime architecture

DashClaw is organized into two layers to keep the governance boundary clear.

### Tier 1: Core governance runtime

These routes define the minimum DashClaw category. They are stable or runtime-critical and should remain small, well-documented, and backward compatible.

| Route | Purpose | Notes |
|:---|:---|:---|
| `/api/guard` | Policy evaluation before execution | Returns `allow`, `warn`, `allow_contained`, `require_approval`, or `block`. With recording enabled, protocol-1 responses also advertise the execution claim requirement. The calling surface enforces the verdict. |
| `/api/actions` | Create, list, and delete action records | `POST` accepts `idempotency_key`; duplicate `(org_id, idempotency_key)` creates return the existing row with `idempotent_replay: true`. |
| `/api/actions/:actionId` | Read, update, or claim an action | Protocol-1 clients PATCH `{ claim_execution: true, attempt_id, agent_id, act }` to claim one execution attempt. The server binds the authenticated principal, exact act, and fresh policy state; conflicts fail closed. Lifecycle updates remain available and follow the table in `app/lib/action-lifecycle.ts`: a status change the table refuses answers `409 { error: 'illegal_transition', message, current, requested, allowed }`, a status equal to the stored one is a no-op, and `GET` and `PATCH` carry `allowed_next`. Durable finality uses the separate `/outcome` route. |
| `/api/actions/:actionId/outcome` | Durable terminal outcome | One-shot `pending -> completed/partial/failed`; `lost_confirmation` is system-owned. |
| `/api/actions/:actionId/trace` | Action trace | Read-only evidence path. |
| `/api/actions/:actionId/graph` | Execution graph | Nodes and edges around an action, assumptions, and trace data. |
| `/api/actions/:actionId/containment` | Operator promote/discard verdict on a contained action | `POST { verdict: 'promote' \| 'discard' }` (operator-authenticated, mirrors approvals auth). Promote creates a governed `containment_promote` action that merges the staged worktree diff (file basis) or replays the original statement on production (database basis, Neon branch). Backs the `allow_contained` guard verdict — see `docs/architecture/runtime-api.md` and `docs/rfcs/2026-09-04-database-containment.md`. |
| `/api/approvals/:actionId` | Human approval decision | Also reachable via legacy rewrite `/api/actions/:id/approve`. |
| `/api/approvals/:actionId/grant` | Preview or mint a scoped `allow_grant` from an approval card | `GET ?ttl_hours=…` previews the exact server-derived target and matching pending approvals; `POST { ttl_hours: 1 \| 24 \| 168 \| 720 }` repeats that validation, enforces the risk-70 ceiling, unscoped-grant rejection, refusal when the grant would not cover the action it came from, expiry, separation of duties, and `ungrantable` gate, then returns up to 200 `release_ids` plus `truncated`. The route approves nothing itself. The UI releases each id over `/api/approvals/:actionId` and reports partial failures, preserving one approval/audit path. |
| `/api/assumptions` | Reasoning integrity records | Assumption tracking linked to actions. |
| `/api/signals` | Runtime/anomaly signals | Signal listing and detection outputs. |
| `/api/policies` | Policy CRUD | Guard policy management across all policy types, from `non_fabrication` to `assumption_hold` (hold the next consequential action after an operator invalidates one of the agent's assumptions, 2026-09-05), `catastrophe_floor` (hold irreversible destructive action types at or above a risk floor, 2026-09-08) and `verification_contract` (block a failed or unrun check, hold when the spec never settled an obligation, 2026-09-15). |
| `/api/policies/generate` | Iterative natural-language policy generator | Dry-run returns `{ drafts, assumptions, clarifications }` and never dead-ends; accepts answered clarifications to refine. Authored from Policies → Custom → AI generator. |
| `/api/policies/modes` | Policy Modes catalog | `GET` lists the built-in operating modes (Claude Code, OpenClaw, SOC 2, …); each compiles to a pack of ordinary guard policies. See `docs/policy-modes.md`. |
| `/api/policies/modes/preview` | Preview a mode | `POST { mode_id }` → generated policy list + decision summary + best-effort friction simulation. No writes; unknown mode → 400. |
| `/api/policies/modes/import` | Apply a mode | `POST { mode_id }` (admin) compiles the mode into normal guard policies (active, `_mode`-tagged in rules); re-applying reactivates + refreshes existing-by-name policies (idempotent). Mirrors `/api/policies/import`. |
| `/api/policies/contract` | Interruption contract view | `GET` renders the org's active policies into the plain-English `ContractView` (interrupts / silent / hard stops / grants / custom, with 7-day fire counts and a friction estimate). Backs the `/policies` cockpit. |
| `/api/policies/review` | Review feed | `GET` returns warn decisions since the review cursor, grouped by action shape, plus recent interrupts. Backs the `/policies` "To review" queue. |
| `/api/policies/review/verdict` | Review verdicts | `POST { verdict, shape? }` (admin): `fine` advances the cursor, `always_allow` mints a scoped allow-grant, `tighten` mints a protected-path / require-approval policy, `mark_all_reviewed` clears the queue, `retro_fine` / `retro_stop` record a retrospective Yes/No verdict on a warn group (weight 0.5 in the calibration controller's labeled count, never move the threshold in the tightening direction). |
| `/api/calibration/controller` | Calibrated interruption controller | `GET` snapshot (mode, target rate, calibrated θ, observed vs target, per-agent e-process alarms, adjudication events, `labeled_live`, `relief_min_live_labels`, `active_eligible`); `POST` (admin, audit-logged) sets mode `off\|shadow\|active` / target rate, resets an agent alarm or the calibrated state. Backs `/policies#calibration`. Theory + guarantees: `docs/architecture/governance-core-theory.md`. |
| `/api/policies/proposals` | Policy-tuning proposals | `GET` returns per-policy interruption stats (rolling window) + rule-based tuning proposals with evidence; `POST { action: dismiss\|undismiss, proposal_id, reason? }` (admin) records dismissals. Accepting = the human PATCHes `/api/policies`; nothing auto-applies. Backs the `/policies` "Tuning proposals" section. |
| `/api/policies/tightening` | Tightening proposals (findings → proposals) | `GET` computes proposals on read from ungoverned-allow guard decisions, grouped (action_type × riskLevel); `POST { action: ratify\|dismiss\|undo, proposal_id, proposal, reason? }` (admin): ratify creates the ACTIVE `require_approval` policy server-side, dismiss records why (content-stable `tp_` ids stop re-proposing), undo removes the judgment but keeps a created policy. Decisions persist in `tightening_proposal_decisions` (drizzle 0042). Backs the `/policies` "Tightening proposals" section. |
| `/api/policies/loosening` | Loosening proposals (the tightening mirror, roadmap v4.5) | `GET` computes proposals on read from interrupt-approval outcomes at (policy, action_type) grain — an envelope action type approved ~100% of the time (bar 0.95, minFired 10, minResolved 5) proposes a scope carve-out (`relax_policy_scope`); a policy always overridden with no surgical fix (protected_path, rate_limit, envelope-emptying) proposes deactivation (`deactivate_policy`); risk_threshold policies excluded (tuning owns that direction); synthetic traffic excluded in SQL. `POST { action: ratify\|dismiss\|undo, proposal_id, proposal, reason? }` (admin): ratify rebuilds the patch server-side from CURRENT rules and applies it (self-suppresses via the policy's updated_at evidence-window reset), dismiss records why (content-stable `lp_` ids stop re-proposing), undo removes the judgment but keeps the change (`change_kept`). Decisions persist in `loosening_proposal_decisions` (drizzle 0051). Backs the `/policies` judgment-spine "Loosening" group. |
| `/api/integrity/jwks` | Published signing public key (JWKS) | Public. Also at `/.well-known/jwks.json`. Used to re-verify proof receipts and compliance bundles. |
| `/api/integrity/verify` | Re-verify a receipt or signed bundle | Public, stateless. `POST { receipt }` or `{ bundle }` → `{ ok }`. |
| `/api/health` | System readiness | Public health/readiness surface. |
| `/api/keys` | API key management | Stable key lifecycle and reveal path. |
| `/api/messages` | Assumption-notification ack seam | Slim `GET`/`PATCH` surface the pretool hook uses to acknowledge assumption alerts. The full messaging / threads / handoffs product was removed in v5; only the assumption-ack residue survives, backed by `agent_messages`. |
| `/api/mcp` | Streamable HTTP MCP endpoint | Remote MCP transport for DashClaw tool calls and resources. OAuth-protected (Bearer) for Claude custom connectors; `x-api-key` still works for managed agents. |
| `/api/oauth/*` | OAuth 2.1 authorization server | DCR + PKCE S256 so the Claude consumer app can add `/api/mcp` as a custom connector. Public discovery at `/.well-known/oauth-{authorization-server,protected-resource}`. See `docs/CLAUDE-DESKTOP-PLUGIN.md`. |

Route aliases in `next.config.js` preserve legacy paths such as `/api/actions/signals`, `/api/actions/assumptions`, and `/api/actions/:id/approve`. New integrations should prefer the canonical routes above.

### Tier 2: Governance extensions

These modules consume core runtime data and add operator value without changing the category boundary.

| Domain | Representative routes or surfaces | Purpose |
|:---|:---|:---|
| Artifacts | `/api/artifacts/*` | Durable artifacts linked to actions, plus signed evidence bundles. `GET /api/artifacts/evidence-bundle` signs via `app/lib/integrity/bundle` (the compliance-era signed export folded into the Prove layer). |
| Capability invoke seam | `GET /api/capabilities`, `POST /api/capabilities`, `/api/capabilities/[id]/invoke`, `/api/capabilities/[id]/access/check` | The `dashclaw_invoke` enforcement seam: server-executed HTTP capabilities pass through guard + per-agent access rules + the action ledger before they run. An `http_api` capability resolves `${input.<field>}` path parameters from the invocation body and `$settings.<KEY>` request-mapping values from server-held settings, decrypting an encrypted one before it is sent, so the credential never reaches the agent. `POST /api/capabilities` registers a row (admin-only, 201/400/409, activity-logged); there is no page and no CRUD beyond create, because registration is a dev act by recorded decision and the human's role is the approve click on `/approvals`. |
| Sessions and coverage | `/api/sessions/*`, `GET /api/coverage`, `GET /api/agents/fanouts` | Session lifecycle + retrospection used by the coding-agent hooks and SDK; per-turn expected-vs-recorded tool-use coverage (`close_source` provenance, explicit "no evidence" state); and a fan-outs view of recent multi-agent harness sessions. |
| Plan attestation (`experimental`) | `POST /api/plans/[planId]/attest` | Run-start seam for preflight plan authorization (since v5.28.0): an unattended runner posts the plan hash (`plan_hash`) it is about to act under and gets a yes/no before its first model call. Agent-facing org-scoped credential, not the operator verdict's admin auth. Fails closed (`403` with `reason` one of `not_approved \| expired \| revoked \| hash_mismatch`, `404 not_found`) and never echoes the stored hash back on a mismatch; journals `attest_count`/`attested_at`/`last_attest_result` on every call, rendered in the approvals UI. `app/api/plans/[planId]/attest/route.ts`. |
| Operations summary | `GET /api/operations/summary` | Read-only runtime metrics over the ledger. |

## Durable execution finality

Durable finality distinguishes approval from the reported terminal outcome. A completed record is a report, not independent proof that an external effect completed. Missing confirmation requires reconciliation before any retry.

| Primitive | Detail |
|:---|:---|
| State column | `action_records.outcome_status` with `pending`, `completed`, `partial`, `failed`, `lost_confirmation`. |
| Agent endpoint | `POST /api/actions/:actionId/outcome` records `completed`, `partial`, or `failed`. |
| Poll endpoint | `GET /api/actions/:actionId/outcome` returns current outcome plus `elapsed_ms`. |
| One-shot rule | First terminal outcome wins. Later POSTs return `409 { error: "outcome already set", current_status }`. |
| Lost confirmation | `/api/cron/outcome-sweep` marks stale pending outcomes as `lost_confirmation`. |
| Timeout | Per-org `DASHCLAW_OUTCOME_TIMEOUT_MINUTES` setting, default 15, clamped `[1, 1440]`. |
| Idempotency | `POST /api/actions` accepts caller-supplied `idempotency_key`; duplicates replay the existing row. |
| SDKs | Node and Python expose report/get outcome helpers plus idempotency-key derivation helpers. |

Vercel Hobby cron runs the sweep daily. Operators who need tighter detection can run the same endpoint externally at their own cadence with `Authorization: Bearer $CRON_SECRET`, or use Vercel Pro with an hourly cron.

## Agent identity (Phase 2 / 2b / 2c)

`/api/guard` records JWT verification, replay, and action-binding status on
separate columns. No configured issuer leaves JWT attribution unverified; a
malformed, expired, mismatched, or unknown-issuer JWT does not become a verified
identity. Replay and action-binding modes can fail closed as described below.
Opaque OAuth tokens use a middleware-derived client/user principal and scope;
that principal is authenticated but is not JWKS-verified agent identity. Full
setup guide: `docs/agent-identity.md`.

| Phase | Question | Column | Mechanism |
|:---|:---|:---|:---|
| **2 — verification** | *Who* signed the token? | `verification_status` | `app/lib/jwks-verifier.ts` verifies an `Authorization: Bearer <JWT>` against the issuer's JWKS (`{iss}/.well-known/jwks.json`, cached 1 h, 30 s circuit breaker, SSRF-guarded). EdDSA / RS256–512 / ES256–512. On `verified`, JWT `sub` overrides body `agent_id`. Values: `verified | unverified | expired | failed | unknown_issuer | exp_too_far`. |
| **2b — replay** | Has this token been *reused*? | `replay_status` | `app/lib/repositories/jti-replay.repository.js` records `(issuer, jti)` in `jwt_replay_log` (race-free `ON CONFLICT DO NOTHING`). First use `unique`, second `replayed`. Values: `not_applicable | disabled | unique | replayed | not_present | unavailable | exp_too_far`. |
| **2c — binding** | Is this token bound to *this* call? | `act_status` | `app/lib/act-binding.ts` recomputes a SHA-256 over the canonical `(action, target, goal)` tuple and compares it to the token's `urn:dashclaw:act-binding` claim. Values: `not_applicable | match | mismatch | not_present | unsupported_typ | ctx_incomplete`. |

Enforcement is mode-gated. Since v3.6 (2026-07-04) the verified-JWT defaults
fail closed — flipped while the verified fleet was measurably empty, so no
existing traffic changed behavior; API-key callers resolve `not_applicable`
and are never touched by these knobs:

| Env var | Modes | Default | Blocks on |
|:---|:---|:---|:---|
| `DASHCLAW_ALLOWED_ISSUER` / `DASHCLAW_JWT_AUDIENCE` | (set / unset) | no issuer = no verified JWT; audience optional | establish the issuer trust anchor / validate `aud` |
| `DASHCLAW_JTI_REPLAY_PROTECTION` | `off` / `best_effort` / `required` | `required` | `replayed`/`exp_too_far` always; `unavailable`/`not_present` only under `required` |
| `DASHCLAW_JTI_MAX_TTL_SECONDS` | integer | `86400` | rejects tokens whose `exp` exceeds the cap (`exp_too_far`) |
| `DASHCLAW_ACT_BINDING` | `off` / `best_effort` / `required` | `best_effort` | `mismatch` under `best_effort`+`required`; `not_present`/`unsupported_typ`/`ctx_incomplete` only under `required` |
| `DASHCLAW_ACT_BINDING_TYP` | csv | `action-binding/v1` | accepted binding `typ` allowlist |

Schema: `drizzle/0008` (verification), `0010`/`0011` (replay), `0012` (action
binding). The legacy public-key pairing flow (`/api/pairings`, RSA) remains for
older integrations but is no longer the primary identity surface.

## External decision provider

An org can configure **one external decision provider** (RFC `docs/rfcs/2026-08-13-external-policy-verdict-input.md`, #219): `/policies` workbench form → seven `EXTERNAL_VERDICT_*` org-settings keys (URL and bearer token encrypted at rest; the `ACTION_TYPES` applicability scope deliberately plain-text so it survives an unreadable URL), read on the guard hot path through the shared cached settings read (`app/lib/guard/caches.ts`). During evaluation, `app/lib/guard/external-verdict.ts` POSTs the evaluated act tuple over `safeFetch` (SSRF-guarded, budgeted by the evaluation deadline) and the verdict joins **stricter-wins** via the existing `raiseDecision` lattice — `allow/warn/escalate/deny` → `allow/warn/require_approval/block`, external `deny` absolute, external `allow` never loosening, and the response is bound to the exact input by an echoed `input_identity` digest (a mismatch discards the verdict). This digest is request binding, not agent-identity verification. Unavailability takes the configured posture (`fail_closed` default → `require_approval`; `fail_open` → local-only) and is recorded honestly as `external unavailable`. Provenance persists as a `_external_verdict` sibling in `guard_decisions.context` (never inside the score vector); operators see the regime on decision detail and `/approvals`. A domain-specific provider can declare an applicability scope (`EXTERNAL_VERDICT_ACTION_TYPES`, exact `action_type` allowlist; empty = every act): out-of-scope acts skip the wire call, take no posture, and persist `status: "skipped"` / `regime: "not_applicable"` — surfaced as `External: out of scope` on decision detail, deliberately unlabeled on `/approvals` (a never-consulted provider never caused an ask). Wire contract for provider implementers: `docs/external-verdict-provider.md`. Conformance: the ten #220 adversarial cases plus the applicability-scope cases in `__tests__/unit/guard-external-verdict.test.js`. Zero new routes/SDK methods/MCP tools/policy types.

## Non-fabrication & signed evidence

The `non_fabrication` guard policy deterministically checks an action's outbound `content` against its `source_of_truth` (allowed/required facts, forbidden patterns, extract options). It checks operational tokens such as currency, dates, percentages, and caller-registered identifiers, plus required facts and forbidden patterns; it does not establish the semantic correctness of token-free prose. Missing or malformed source material fails closed. Eligible non-fabrication results attempt to attach an independently re-verifiable Ed25519 **proof receipt**, but signing is best-effort and never gates the verdict; ordinary decisions do not all carry receipts. The compliance exporter emits a signed, hash-chained **bundle**. The instance signing key is hybrid (env `DASHCLAW_SIGNING_KEY_JWK` or auto-generated into `server_signing_keys`) and published at `/.well-known/jwks.json`; receipts and bundles re-verify via `POST /api/integrity/verify`. A valid signature proves the signed contents and issuer key, not external execution, universal agent identity, or time-of-issuance. Schema: `drizzle/0013`. Crypto reuses `app/lib/canonical-json.ts`; receipt/bundle signing and verification use `app/lib/integrity/{sign,keys}.ts` on `node:crypto`.

## Integration model

DashClaw is intentionally multi-surface. Claude Code hooks are one strong integration path, not the product identity.

| Path | Best for | Artifact |
|:---|:---|:---|
| MCP server | MCP-capable agents, Claude Desktop/Code, managed agents, remote tool access | `@dashclaw/mcp-server`, `POST /api/mcp` |
| Claude custom connector (OAuth) | The Claude consumer app (web chat / Desktop / Cowork) — paste a URL, no API key in the UI | `POST /api/mcp` + `/api/oauth/*` (DCR + PKCE), `docs/CLAUDE-DESKTOP-PLUGIN.md` |
| Node SDK | JavaScript/TypeScript agents and apps | `sdk/dashclaw.js`, npm package `dashclaw` (version in `sdk/package.json`) |
| Python SDK | Python agents and backend workflows | `sdk-python/dashclaw/client.py` |
| Claude Code hooks | Coding-agent tool governance (incl. sub-agent spawns and delegated work; per-harness identity via installer-written `--agent-id`, sub-agents as distinct fleet identities by default — see `hooks/README.md` "Sub-agent governance & tracking") without per-call SDK code | `hooks/`, `npm run hooks:install`, `plugins/dashclaw/.claude-plugin/` |
| Codex plugin | Codex coding-agent governance via field-compatible hook schema | `cli/lib/codex/`, `dashclaw install codex`, `plugins/dashclaw/.codex-plugin/` |
| Hermes Agent plugin | Per-turn governance context injection, secret redaction, and session-lifecycle hooks | `.hermes/hooks/`, `plugins/dashclaw/.hermes-plugin/`, `scripts/install-hermes-plugin.{sh,ps1}` |
| OpenClaw plugin | OpenClaw lifecycle-native governance | `packages/openclaw-plugin/` |
| REST API | Custom frameworks and direct integrations | `app/api/**/route.ts`, generated inventory/OpenAPI docs |
| Webhooks and approvals | Operator notification and external systems | Slack, Teams, email, SMS, PagerDuty, Telegram and Discord approval channels, phone web push, webhook routes |

Webhook delivery formats per destination host: `*.logic.azure.com` gets the Teams Workflows envelope, and `hooks.slack.com`, `discord.com`, and `events.pagerduty.com` get platform-native payloads; every other destination receives the generic byte-identical JSON payload.

Framework examples exist for OpenAI, Anthropic, LangGraph, CrewAI, AutoGen, Claude Managed Agents custom tools, Claude Managed Agents MCP, and Claude Managed Agents MCP plus Governance Skill. See `examples/README.md`.

## Approval channels

Seven channels carry a pending approval to a person: Slack, Microsoft Teams, email, SMS, PagerDuty, Telegram and Discord. The `/approve` PWA can also send Web Push. These are approval surfaces for operators, not tools for agents: a channel never executes anything and grants nothing the dashboard does not. Setup is in [`docs/approval-channels.md`](docs/approval-channels.md).

Every channel is strict by default. Its message is a bounded summary in fixed words, and only a request `buildRemoteApprovalPreview()` finds safe can be answered there, by an approver who is linked to a current DashClaw admin and did not create the request. Everything else is a link to the full review in the inbox. A signed in admin can let one channel answer any request (`DASHCLAW_APPROVALS_ANY_<CHANNEL>`). An API key can only turn that off.

| Piece | Where | Role |
|:---|:---|:---|
| Channel library | `app/lib/approval-channels/` | One adapter per channel (Slack, Teams, email, SMS, PagerDuty, push), dispatch, link and button tokens, replay guard, and one resolver that every channel decision goes through. |
| Channel gate | `app/lib/approval-channels/policy.ts`, `policy-settings.ts`, `approver-accounts.ts` | One gate decides what a channel may show and who may answer there. It is asked when a request is sent and again when an answer arrives. The switch, the approver links and the routing rules come from org settings only. |
| Eligibility and routing | `app/lib/remoteApprovals.ts`, `app/lib/remoteApprovalRouting.ts` | The bounded preview that decides which requests are safe to answer outside the dashboard, and the rules that pick a request's channels. |
| Inbound route | `POST /api/approval-channels/[channel]` (`slack`, `teams`, `sms`, `pagerduty`, `link`) | Public. Each provider or signed link proves itself. |
| Status route | `GET, POST /api/approval-channels` | Admin. Channel readiness, what each channel may answer, its approvers and their linked admins, and "send test approval". |
| Push route | `GET, POST, DELETE /api/push/subscriptions` | Authenticated. VAPID public key and the device's subscription. |
| Existing callbacks | `POST /api/telegram/webhook`, `POST /api/discord/interactions` | Telegram and Discord keep their own routes and share the gate and the resolver. |
| Tables | `approval_channel_tokens`, `push_subscriptions` | Added by `drizzle/0083_approval_channels.sql`. |
| Acceptance harness | `scripts/mobile-acceptance/` | Mobile acceptance harness and the provider emulator hub. `npm run test:mobile -- <scenario>` runs a scenario; `npm run channels:demo` starts DashClaw with every emulator. |

`/approve?link=<token>` renders the single approval confirm page without a session. The token is the credential.

The Slack, Teams, email, SMS, PagerDuty and push wire formats are proven against the local emulators only, not against the live providers.

## SDK surface area

DashClaw ships a Node SDK and a Python SDK. The DEPRECATED `dashclaw/legacy` subpath was removed in v5.0.0 as promised.

| Surface | Entry point | Version or role |
|:---|:---|:---|
| Canonical Node SDK | `import { DashClaw } from 'dashclaw'` from `sdk/dashclaw.js` | npm package `dashclaw`; the SDK for all work (version tracked in `sdk/package.json`). |
| Python SDK | `sdk-python/dashclaw/client.py` | Broad Python surface with route-contract parity for critical domains. |

The canonical Node SDK exposes its public methods in `sdk/dashclaw.js` and the Python SDK in `sdk-python/dashclaw/client.py` (`npm run sdk:count` counts both — excludes the constructor and `_`-private methods). The Node surface includes:

- core governance: `guard`, `createAction`, `updateOutcome`, `getAction`, `approveAction`, `getPendingApprovals`, `waitForApproval`, `recordAssumption`
- durable finality: `reportActionOutcome`, `getActionOutcome`, `reportActionSuccess`, `reportActionFailure`, `reportActionPartial`, `deriveIdempotencyKey`
- action graph (`getActionGraph`), risk signals (`getSignals`), security scanning (`scanPromptInjection`), sessions (`createSession`/`getSession`/`updateSession`/`listSessions`/`getSessionEvents`)
- agent pairing/identity enrollment: `createPairing`, `waitForPairing`
- governed execution: `runGoverned`, `claimExecution`, `guardedFetch`, `actionContext`
- side-effect-free dry-run: `simulatePolicy` (replays a proposed policy against recent historical actions)
- team tasks (Node-only, fleets-and-teams amendment): `createTeamTask`, `appendTeamTaskEvent`, `updateTeamTask`

Use `docs/sdk-parity.md` for domain-level parity and consolidation status.

## Operations and deployment

### Required local commands

| Command | Purpose |
|:---|:---|
| `npm run lint` | ESLint. |
| `npm run docs:check` | Validate source-of-truth doc metadata and generated-doc expectations. |
| `npm run route-sql:check` | Guard against direct route SQL growth. |
| `npm run derive` | Build the derived files (API inventory, OpenAPI, plugin mirrors, download zips and the rest listed in `release.json`). Runs by itself on install, dev start, build and before tests. |
| `npm run derive:check` | Fail if a derived file is tracked. |
| `npm run invariants` | Script syntax, docs links, route SQL ratchet, surface budget, version literals and contracts. |
| `npm test -- --run` | Full Vitest suite in CI mode. |
| `npm run sdk:integration:python` | Python SDK integration harness, live-network cases skipped by default. |
| `PYTHONPATH=sdk-python python -m unittest discover -s sdk-python/tests -p "test_sdk_v2_surface.py"` | Targeted Python v2 surface test. |

### CI/CD expectations

Every PR to `main` should keep these clean:

1. `npm run derive && npm run derive:check`
2. `npm run lint`
3. `npm run typecheck`
4. `npm run invariants`
5. `node scripts/security-scan.js`
6. `npm test -- --run`

Versions and releases are automated: see [how releases work](docs/releases/how-releases-work.md).

Release-readiness passes may additionally run SDK integration checks, startup smoke checks, and migration checks when the target environment is safe.

### Deployment runbooks

- `docs/hosted-deployment-runbook.md` - the canonical hosted deployment guide (Neon, Vercel, Cloudflare Turnstile, DNS, cleanup, rollback; beginner-friendly). Supersedes `docs/ops/hosted-deployment.md`, which is now a pointer.
- `docs/HOSTED_TRIAL_RUNBOOK.md` - the post-deploy flip checklist for the hosted trial / activation funnel.
- `scripts/setup.mjs` and `scripts/init-self-host-env.mjs` - local/self-host setup helpers.
- `scripts/auto-migrate.mjs` - idempotent migration runner used by deploy/setup paths.
- `npm run doctor` / `dashclaw doctor` - local and remote diagnostic entry points backed by `app/lib/doctor/`.

## Core libraries

| Library | Role |
|:---|:---|
| `app/lib/db.ts` | Neon/Postgres connection. |
| `app/lib/org.ts` | Org resolution, scoping, and roles. |
| `app/lib/guard.ts` | Policy evaluation engine. |
| `app/lib/repositories/actions.repository.js` | Action ledger, durable outcome, idempotency, trace/graph data access. |
| `app/lib/security.ts` | Sensitive-data scanning and redaction. |
| `app/lib/events.ts` | Org-scoped event publish layer. |
| `app/lib/signals.ts` | Runtime signal/anomaly computation. |
| `app/lib/readiness.mjs` | Setup/readiness checks. |
| `app/lib/doctor/` | Shared diagnostic engine for API, CLI, and local doctor scripts. |
| `app/lib/integration-health.ts` | Integration credential health checks. |
| `app/lib/notification-adapters/` | Slack, Discord, Linear, GitHub, Email notification adapters. |
| `app/lib/telegramApprovals.ts` | Telegram approval messages and inline callbacks. |
| `app/lib/discordApprovals.ts` | Discord approval messages and interaction bridge. |
| `app/lib/approval-channels/` | Slack, Teams, email, SMS, PagerDuty and web push approval adapters and the shared resolver. |
| `app/lib/capability-invoke.ts` | Governed HTTP capability invocation (the `dashclaw_invoke` seam). |
| `app/lib/template-vars.ts` | Template variable substitution. |
| `app/lib/billing.ts` | Token-cost pricing helpers (backs guard cost estimation). |
| `app/lib/policy-generator.ts` | Natural-language policy generation. |
| `app/lib/predictive-risk.ts` | Statistical and optional LLM-assisted risk scoring. |

## Category enforcement

DashClaw is **decision infrastructure**, not an agent framework.

Rule: if a feature helps an agent achieve a goal, it is outside the core runtime unless it is explicitly framed as a governed capability. If a feature helps an operator govern, approve, verify, audit, or recover agent actions, it belongs in DashClaw.
