---
source-of-truth: false
owner: API Governance Lead
last-verified: 2026-02-13
doc-type: architecture
---

# OpenAPI Artifacts

This folder holds generated OpenAPI artifacts for DashClaw APIs. They are not committed: `npm run derive` builds them on install, dev start, build and before tests.

## Critical Stable Spec

- Artifact: `docs/openapi/critical-stable.openapi.json`
- Generator: `scripts/generate-openapi.mjs`
- Command: `npm run openapi:generate`

## Stable Breaking Changes

There is no committed copy to compare against, so no check detects a breaking change to the stable API. A PR that intentionally makes one should reference an RFC that documents:

- the breaking surface,
- migration guidance,
- rollout/rollback plan.

## Scope

The generated critical stable spec includes endpoints under these prefixes:

- `/api/actions`
- `/api/guard`
- `/api/policies`
- `/api/settings`
- `/api/webhooks`
- `/api/messages`
- `/api/context`
- `/api/handoffs`
- `/api/snippets`
- `/api/memory`
- `/api/keys`
- `/api/orgs`
- `/api/team`
- `/api/invite`
- `/api/usage`
- `/api/health`
