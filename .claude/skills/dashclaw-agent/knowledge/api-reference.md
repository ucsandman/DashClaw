# DashClaw API Reference

## Authentication

All protected routes require `x-api-key` header:
```
x-api-key: your-api-key
```

**Not** Bearer token. Not Authorization header. The `x-api-key` header.

Auth chain: middleware strips client-sent `x-org-id`/`x-org-role`/`x-user-id` → rate limit check → API key validation (timing-safe compare, then hash lookup) → org context injection.

---

## Core Routes (7 Mandatory)

### POST /api/guard — Policy Evaluation

**Request:**
```json
{
  "action_type": "deploy",
  "declared_goal": "Deploy build #402 to production",
  "risk_score": 85,
  "agent_id": "deploy-agent-1",
  "systems_touched": ["production", "database"],
  "reversible": false,
  "cost_estimate": 0.50
}
```

**Response:**
```json
{
  "decision": "require_approval",
  "action_id": "act_gd_abc123",
  "reason": "Risk score exceeds org threshold",
  "signals": ["Production access", "High risk score"],
  "risk_score": 75,
  "agent_risk_score": 85
}
```

**Decisions:** `allow`, `warn`, `block`, `require_approval`

**Risk scoring:** Server computes risk from structured fields. Uses the HIGHER of computed and agent-reported score.

---

### POST /api/actions — Create Action Record

**Request:**
```json
{
  "action_type": "deploy",
  "agent_id": "deploy-agent-1",
  "declared_goal": "Deploy build #402 to production",
  "risk_score": 85,
  "reversible": false,
  "systems_touched": ["production"],
  "cost_estimate": 0.50,
  "parent_action_id": null
}
```

**Response:**
```json
{
  "action_id": "ar_abc123def456",
  "status": "running",
  "timestamp_start": "2026-03-17T10:30:00.000Z"
}
```

---

### PATCH /api/actions/:id — Update Outcome

**Request:**
```json
{
  "status": "completed",
  "output_summary": "Build #402 deployed successfully",
  "timestamp_end": "2026-03-17T10:31:45.000Z",
  "cost_estimate": 0.45
}
```

**Status values:** `running` (progress, status unchanged), `completed`, `failed`, `cancelled`. Close fields (`status`, `output_summary`, `timestamp_end`, `error_message`, `side_effects`, `artifacts_created`) only apply while the action is `running`; token, cost, model and duration fields still apply afterwards. `model` is settable once: a later value is ignored (still `200`), and derived cost uses the stored model. Any other status (`pending`, `pending_approval`, `blocked`), or a close on a row that is no longer running, answers `409 { "error": "illegal_transition", "current", "requested", "allowed", "status" }`. A status equal to the stored one is a no-op `200`. `GET` and `PATCH` responses carry `allowed_next`, the states the action can still move to.

---

### GET /api/actions — List Actions

**Query params:** `status`, `action_type`, `agent_id`, `risk_min`, `risk_max`, `limit`, `offset`

**Response:**
```json
{
  "actions": [
    {
      "action_id": "ar_abc123",
      "action_type": "deploy",
      "agent_id": "deploy-agent-1",
      "declared_goal": "Deploy build #402",
      "risk_score": 85,
      "status": "completed",
      "reversible": false,
      "timestamp_start": "...",
      "timestamp_end": "...",
      "approved_by": "operator@company.com",
      "approved_at": "..."
    }
  ],
  "total": 42
}
```

---

### POST /api/assumptions — Record Assumption

**Request:**
```json
{
  "action_id": "ar_abc123",
  "assumption": "Staging tests passed successfully",
  "source": "ci-pipeline",
  "agent_id": "deploy-agent-1"
}
```

**Response:**
```json
{
  "assumption_id": "as_xyz789",
  "validated": null
}
```

---

### POST /api/approvals/:actionId — Submit Approval Decision

**Request:**
```json
{
  "decision": "allow",
  "reasoning": "Reviewed deployment plan — safe to proceed"
}
```

**Decision values:** `allow`, `deny`

---

### GET /api/signals — Risk Signals

**Response:**
```json
{
  "signals": [
    {
      "type": "autonomy_spike",
      "severity": "info",
      "label": "High activity: deploy-agent-1 (142 actions in the last hour)",
      "detail": "Above the activity threshold of 100 an hour. Of 142 actions: 142 allowed by policy.",
      "help": "No action needed for volume alone. Nothing was slowed down or stopped.",
      "agent_id": "deploy-agent-1",
      "detected_at": "2026-01-01T09:00:00.000Z",
      "evidence": {
        "evaluations": 142, "records": 142,
        "allowed": 142, "approved": 0, "held": 0, "gaps": 0, "unknown": 0,
        "threshold": 100, "window_minutes": 60
      }
    }
  ],
  "counts": { "red": 0, "amber": 0, "info": 1, "total": 1 }
}
```

`severity` is `red` (Critical), `amber` (Elevated) or `info` (Activity: worth seeing, nothing wrong). `autonomy_spike` is `info` at any volume, and `red` only when `evidence.gaps` is above zero. `evidence.unknown` counts actions whose record does not say, and those are never counted as allowed.

**17 signal types** (`computeSignals` in `app/lib/signals.ts` is authoritative): agent_silent, autonomy_spike, high_impact_low_oversight, repeated_failures, assumption_drift, stale_assumption, stale_running_action, approval_backlog, integration_mismatch, session_stalled, branch_stale, observe_mode, ungoverned_scope, mcp_degraded, executed_despite_block, green_insufficient, approval_flood

Three of those are the **enforcement-visibility** set — they answer "is governance actually running?" rather than "is the agent behaving?", and all three are red: `observe_mode` (verdicts logged but not enforced), `executed_despite_block` (a gated action ran anyway: PostToolUse saw it, or its own record shows it), and `ungoverned_scope` (whole tool categories the hook is not governing, so their calls never reach the ledger at all and their absence reads as a quiet agent). See `docs/architecture/enforcement-boundary.md`.

---

### GET /api/policies — List Policies

**Response:**
```json
{
  "policies": [
    {
      "id": "pol_abc123",
      "name": "high-risk-blocker",
      "type": "risk_threshold",
      "mode": "enforce",
      "conditions": { "risk_score_min": 80 },
      "action": "block",
      "agent_id": null,
      "reason": "Irreversible high-risk actions are blocked"
    }
  ]
}
```

---

### GET /api/health — System Health

**Response:**
```json
{
  "status": "healthy",
  "version": "x.y.z",
  "checks": { "database": { "status": "healthy" } }
}
```

---

## Extension Routes

### Webhooks
- `POST /api/webhooks` — Create webhook subscription
- `GET /api/webhooks` — List webhooks
- `POST /api/webhooks/:id/test` — Send test event

### Agents
- `GET /api/agents` — List the agents that recorded an action

### Evidence
- `POST /api/artifacts/evidence-bundle` — The signed evidence bundle of one action
- `POST /api/integrity/verify` — Check a signed receipt or bundle, no API key needed
- `GET /api/integrity/jwks` — The public signing key

An agent is registered by its first recorded action. The generated list of every route is `docs/api-inventory.md`, which `npm run derive` builds.

---

## ID Prefix Table

| Prefix | Entity |
|--------|--------|
| `ar_` | Action records |
| `oc_live_`, `oc_test_` | API keys |
| `as_` | Assumptions |
| `act_gd_` | Guard decisions |
| `pol_` | Policies |

## Rate Limits

- Production: 100 requests/minute per IP
- Development: 1000 requests/minute per IP
- Body size limit: 2MB
- Set `DASHCLAW_DISABLE_RATE_LIMIT=true` for local dev
