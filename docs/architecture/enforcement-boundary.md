# Enforcement Boundary (ADR)

**Status:** Accepted 2026-07-04 · **Decided by:** Claude (maintainer), under the
MAINTAINER.md delegation · **Context:** roadmap item v3.6 ("enforcement over
assertion") required either a concrete design for a guard-enforcing gateway in
front of tool execution on non-cooperating harnesses, or a written kill with
the honest boundary documented. This ADR is the kill, and it is also the
canonical statement of where DashClaw's blocks are mechanical versus
cooperative. Change these decisions by superseding this file, not by drifting
from it. Spec: `docs/superpowers/specs/2026-07-04-enforcement-over-assertion.md`.

## The invariant, stated exactly

**Blocks are absolute at the decision layer** (MAINTAINER.md constitution §1):
no approval, grant, or maintainer action ever downgrades a `block` decision,
on any surface. What varies per surface is whether that block decision is
mechanically *executed* or cooperatively *honored*. Every surface where
DashClaw achieves mechanical enforcement follows one pattern: **something
DashClaw controls — or a host runtime that cooperates at the infrastructure
level — sits between "the model decides to call a tool" and "the tool
executes."** Where nothing sits there, governance is cooperative, and the
product must say so.

## The per-surface table (canonical — link here, don't restate)

| Surface | Enforcement | Mechanism |
|---|---|---|
| Claude Code / Codex hooks, `enforce` mode | **Mechanical** | `PreToolUse` exit-2 halts the tool before it runs; current servers require a protocol-1 execution claim immediately before release. If an older server does not advertise claims, hooks retain the old enforcement behavior unless `DASHCLAW_REQUIRE_EXECUTION_CLAIMS=1`; an advertised malformed protocol always fails closed. |
| Claude Code / Codex hooks, `observe` mode | Cooperative (by explicit operator choice) | Decisions logged, nothing blocked — `DASHCLAW_HOOK_MODE=enforce` flips it |
| Hermes Agent plugin | **Mechanical** | `pre_tool_call` lifecycle veto |
| Cursor, GitHub Copilot, Gemini CLI, Cline, Windsurf, opencode, Amp and OpenHands adapter seams | **Mechanical** where `/compatibility` shows it for the version | Hook or plugin on the user's machine that fails closed. What each one does not cover is listed in [its guide](../integrations/) and in `hooks/adapters/<agent>.seam.json`. |
| OpenClaw gateway plugin, 1.7.0 or newer | **Mechanical** | Older plugins are not loaded by a current gateway, so nothing is enforced there. `before_tool_call` hard veto, fail-closed by default; tools the gateway never proxies fall back to self-report (cooperative). Its absent-claim-field compatibility matches the hooks during rollout; compatibility does not provide atomic claim guarantees. |
| OpenClaw embedded-codex runtime (`agentRuntime: codex`) | **Mechanical** (with codex ≥ 0.142 + trusted hooks) | Native codex app-server tools (`shell`, `apply_patch`) never cross the gateway hook bus; enforcement comes from the codex `PreToolUse` hooks that `dashclaw install codex` provisions into the agent's codex-home and auto-trusts via app-server `hooks/list` (see `docs/openclaw-codex-governance.md`). On the vendored 0.13x codex line no hooks execute — that lane stays cooperative (recording only) via the Codex `notify` → `dashclaw codex notify` bridge, one `agent_turn` ledger row per turn (`cli/README.md`). The `agent_turn` rows are exactly the activity evidence the silent-lane witness posture watches for a missing governance witness (`/setup#silent-lane-witness`, `docs/plans/2026-08-06-silent-lane-witness-spec.md`) |
| `dashclaw_invoke` / `POST /api/capabilities/:id/invoke` | **Mechanical** | DashClaw is the executor: it guards, claims the exact act and authenticated principal under current policy, then performs the registered `http_api` call. Approval authority is selected during evaluation and consumed only by the claim. |
| SDK (`claw.guard()`) / direct API / bare MCP tools | Cooperative | Low-level guard calls return a decision that calling code must honor. The SDK `runGoverned` / `run_governed` helper is stricter: it requires protocol-1 claim confirmation before invoking the callback. This grants one recorded attempt, not exactly-once external effects. |
| Claude Desktop / consumer web chat (OAuth connector, `/api/mcp`) | Cooperative | The governance skill guides the model to call `dashclaw_guard` first; consumer chat exposes no tool-interception layer, so there is no mechanical backstop |
| Org emergency halt | Decision-layer absolute | Every guard evaluation returns `block` within ~3s across instances; execution stops mechanically only on the mechanical rows above |

## Observe mode must be loud, and execution is witnessed (F0, 2026-08-06)

The 2026-08-05 governance gap audit found the cooperative rows above can
manufacture false confidence: a hook in `observe` mode logs `block` verdicts
that render identically to enforced ones, and three correct detectors (the
liveness probe, the `observe_mode` signal, the `gov_observe_mode` doctor
check) fired into surfaces nobody was reading while the operator concluded
enforcement was live. The audit trail records what was *decided*, never what
was *executed* — so the ledger cannot distinguish a block that stopped a tool
from a block that didn't.

Two mechanisms close the class (`drizzle/0066`):

1. **Posture is persisted and rendered.** Every create path persists the
   client's `enforcement_mode`; `/approvals` and `/decisions` show a red
   observe-mode banner, gated ledger rows render "Logged, not enforced," the
   `observe_mode` signal is red (a standing unenforced posture is never
   amber), and `gov_observe_mode` carries a concrete fix.
2. **Execution is witnessed.** When a gated verdict does not stop the call
   (observe mode, or a bypass), PreToolUse leaves an unenforced-verdict state
   and PostToolUse — whose firing is itself the proof of execution — stamps
   `executed_despite` on the row via a status-gated PATCH. The row renders
   "Executed despite block/approval gate" and drives the red
   `executed_despite_block` signal.

A logged verdict is never evidence of enforcement; only a witnessed
non-execution (or the stamp's absence alongside PostToolUse coverage) is.

### The third gap: scope (2026-08-11 adversarial review)

Both mechanisms above assume the guard was *called*. Neither asks what happens
when it is not. `DASHCLAW_GOVERNED_CATEGORIES` narrows governance on the agent's
own machine, and the hook exits before the network call for a category it
excludes — so those tool calls produce no row, no witness and no signal. Where
observe mode makes a wrong verdict *visible*, category narrowing made whole
classes of action *absent*, and absence renders identically to "that agent did
nothing." An operator could watch a green ledger while shell commands and file
writes ran unwatched.

3. **Scope is declared.** The hook reports the categories it is NOT governing
   (measured against the default set, so a healthy install reports nothing) on
   the calls it does still make. Any gap drives the red `ungoverned_scope`
   signal, which names the unwatched categories in operator language and carries
   the env-var fix.

This is a **visibility** guarantee, not an enforcement one, and the distinction
matters: the variable lives on the agent's machine, so a client that narrows its
scope can also lie about the declaration. It closes the case that actually
occurs — an honest agent misconfigured, or a typo silently dropping a real
category — and it is strictly better than the previous state, where narrowing
was undetectable by construction. The tamper case remains the privilege
boundary's problem, below.

## The privilege boundary: mechanical is not tamper-proof (F3, 2026-08-06)

Every **Mechanical** row above shares one more property that copy must never
obscure: **the interception mechanism lives inside the blast radius of the
agent it governs.** The PreToolUse hook is a Python file on disk; its
registration is a JSON entry in `~/.claude/settings.json`; both are writable
at the privilege level the agent already runs at. The 2026-08-05 governance
gap audit demonstrated the consequence (F3): a governed agent was permitted
to write `{"hooks":{"PreToolUse":[]}}` over its own settings file and to
rewrite the hook to unconditionally allow — either of which disables the
governor from the next session on.

The honest framing, everywhere the product speaks:

- **The hook seam is a seatbelt, not a cage.** It reliably stops the accident
  class — the destructive command a capable-but-fallible model emits mid-run —
  and it makes tampering *visible*: the tampering write is itself a governed,
  recorded action, and the enforcement liveness probe can report that seam dead
  on its next run. Each runtime reports its own seam, runtime version, and source
  hash (`runtime` on `enforcement_liveness_runs`, drizzle/0072), and the fleet verdict is the
  **worst** seam, so disabling one runtime's hook cannot hide behind another
  runtime still reporting healthy. These values are client-reported diagnostics,
  not cryptographic attestation. It does not stop a determined adversary executing at the
  same privilege, because no control that lives inside the process it governs
  can.
- **Software can raise the cost of self-disable; it cannot remove the
  capability.** The shipped mitigation is a control-plane `protected_path`
  policy over the hook files and harness settings — `block`, stamped
  `rules.ungrantable: true` so no standing grant can downgrade it (v5.8.0).
  That turns self-disable from a silent act into a blocked, logged one. It is
  still the governor guarding its own off switch, and the copy must say so.
- **A real boundary requires a privilege the agent does not hold.** Run the
  agent in a container, under a separate OS user with no write access to the
  hook path, or with the hook path and settings on a read-only mount.
  DashClaw cannot ship that boundary; only the deployment around it can.

## Decision: the universal enforcing proxy is killed

A guard-enforcing gateway that hard-blocks tool execution for
**non-cooperating harnesses** — the Desktop governance ceiling — is not
buildable by DashClaw, and we stop carrying it as an unwritten possibility:

1. **The interception point does not exist.** Enforcement requires a
   pre-execution veto inside the harness process. Claude Code, Codex, Hermes,
   OpenClaw and the adapter seam agents in the table above expose one (hooks
   or plugins); consumer Claude Desktop and web chat do
   not, and Cowork hard-gating remains unverified. MCP is structurally
   incapable of providing it: an MCP server can *offer* tools, it can never
   *wrap* tools it doesn't own (the model's native web search, code execution,
   or another connector's tools).
2. **The one real alternative changes what DashClaw is.** Re-registering every
   connector as a DashClaw `http_api` capability so `dashclaw_invoke` becomes
   the only tool surface would make enforcement real — because DashClaw would
   be the executor — but it turns DashClaw into a connector broker. That
   contradicts the governance boundary ("a minimal governance runtime, not an
   agent platform") and still leaves Anthropic-native tools ungoverned.
   Rejected.
3. **The honest boundary is more valuable than the pretense.** The trust model
   (`docs/architecture/trust-and-failure-model.md`, D1) already treats guard
   inputs as attestations, not server-verified fact. This ADR applies the same
   honesty to execution: where DashClaw cannot sit in the execution path, the
   product says "cooperative," never "blocked."

**What exists instead, today:** any harness — including Desktop — gets
mechanical enforcement for side-effects the org routes through the capability
registry (`dashclaw_invoke`), because DashClaw executes those itself. That is
the supported answer for "enforce on a surface without hooks," and its scope
(registered `http_api` capabilities only) is a feature, not a gap to paper
over.

**Supersession trigger:** revisit this decision if a consumer surface ships a
third-party pre-execution hook contract (e.g. Cowork hooks are verified to
fire, or Desktop adds a tool-middleware API). Until then, proposals to "force
Desktop through DashClaw" resolve to the two shipped paths: the cooperative
connector + governance skill, or capability registration.

## Evidence-graded intent (added v4.63.0, extends — does not supersede — the table)

The table above is about the *execution* channel: can DashClaw stop the act.
There is a second, orthogonal channel: the *intent* channel — is what guard
evaluated true? Before v4.63.0 every cooperative caller self-declared
`action_type`, `risk_score`, and `declared_goal`, so a prompt-injected model
could author its own declaration. Evidence-first guard narrows this:

- Callers may attach the actual act to `POST /api/guard` — the shell command,
  HTTP request, SQL statement, or file write (`act: {kind, …}`, capped,
  redacted before persistence). The server classifies it deterministically and
  folds the derived risk in via `max()` — evidence can only raise a score,
  never lower it (trust-model D1 preserved).
- A declared/derived mismatch swaps the derived `action_type` in for policy
  matching, adds a modifier, and is flagged on the decision.
- Every decision records `intent_source: 'evidence' | 'declared'`; the
  `require_evidence` policy type escalates declared-only calls; posture grades
  the mix.

**The honest threat model:** evidence grading defeats a lying *model* — the
developer-controlled wrapper, not the LLM, authors the payload. It does not
defeat a lying *developer or process*, which can fabricate the payload
wholesale; only credential custody (the capability-registry row above) is
mechanical against that adversary. Copy must not claim otherwise.

## Containment: the productive use of the mechanical seam (added v5.6)

`allow_contained` (`docs/rfcs/2026-07-06-containment-verdicts.md`) does not
widen this ADR's boundary — it is the constructive use of the same seam the
table above already describes. The hook redirects an eligible tool call into
a staged git worktree instead of letting it hit the working tree, which is
only possible on the rows already marked **Mechanical**: something DashClaw
controls sits between "the model decides" and "the tool executes." A
harness that does not cooperate at that seam cannot stage anything, so it
simply never advertises `client_capabilities: ['allow_contained']` — the
server's negotiation rule then emits `require_approval` in its place, the
same decision that surface would have received before containment existed.
Nothing here reaches past the boundary this ADR draws: containment converts
a mechanical block-or-proceed choice into a mechanical stage-or-proceed one,
on hook-cooperating harnesses only.

**Second-person-gate caveat:** the `operator` identity is exempt from
separation-of-duties on the containment resolve route (mirrors the accepted
approvals precedent), since containment's threat model cares precisely about
who can promote staged work. A hook that authenticates with the bootstrap
`DASHCLAW_API_KEY` acts as `operator`, so it can self-promote its own
contained actions and `SELF_APPROVAL_FORBIDDEN` never fires. For containment
to have a real second-person gate, hooks should authenticate with a
database-backed `api_keys` credential instead of the bootstrap operator key.

## Hardening defaults (graduated with this ADR, v3.6)

- `DASHCLAW_JTI_REPLAY_PROTECTION` defaults **`required`** (was
  `best_effort`): flipped while the verified-JWT fleet was measurably empty
  (176,149 ledger decisions, zero verified), so no existing traffic changed
  behavior. Verified traffic only; API-key callers resolve `not_applicable`.
- `DASHCLAW_ACT_BINDING` defaults **`best_effort`** (was `off`): blocks only a
  positive `mismatch`, which requires a present claim — zero change for
  issuers that don't mint it. `required` stays opt-in because it would make
  minting the claim a precondition for JWKS adoption.
- Both keep one-env-var rollbacks, the `DASHCLAW_SUBAGENT_IDENTITY` /
  `DASHCLAW_GUARD_FALLBACK` flip precedent.

## Copy rule (the truth pass, enforced going forward)

Product copy may say "blocks" or "enforces" without qualification only where
the mechanism is mechanical per the table above. Everywhere else the claim
carries the boundary ("cooperative — the agent honors the decision; pair with
hooks for the mechanical backstop") or links here. `PLUGIN_PARITY.md` and
`app/docs/page.tsx`'s connector paragraph are the models this generalizes.

Second clause (F3): even where the mechanism is mechanical, copy must never
claim or imply tamper-proofness against the governed agent itself — no "the
agent cannot get past this," no "cage," no "guarantees." The permitted frame
is the seatbelt: stops the accident class, makes tampering visible, and the
tamper-proof boundary belongs to the deployment (container, separate OS user,
read-only mount), not to DashClaw.
