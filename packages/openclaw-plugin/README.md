# @dashclaw/openclaw-plugin

Add DashClaw governance to tool calls that OpenClaw delivers through the installed `before_tool_call` hook, with policy enforcement, human approval gates, and a verifiable decision trail.

## Install

The recommended path is the DashClaw CLI installer — it runs the plugin install for you and finishes everything the plugin needs to actually enforce (API key written to the profile's `.env`, gateway config patched, plugin enabled, governance protocol written to `AGENTS.md`, install verified). Run it bare in a terminal and it walks you through the rest, including creating a DashClaw instance (hosted trial or local `dashclaw up`) and collecting a key if you don't have them yet:

```bash
dashclaw install openclaw
```

Installing the plugin directly also works:

```bash
openclaw plugins install @dashclaw/openclaw-plugin
```

but the raw install only puts the plugin on disk — it is not enabled and has no configuration until you complete the steps below. Already ran it? `dashclaw install openclaw` detects the installed plugin, keeps it (it never downgrades an equal-or-newer version), and finishes the rest. Full walkthrough: [dashclaw.io/guides/openclaw](https://www.dashclaw.io/guides/openclaw).

## Configure

The plugin accepts **three interchangeable configuration shapes** — pick whichever fits your deployment. Precedence is plugin config > env vars.

### Option A — canonical plugin-config keys

```json
{
  "plugins": {
    "entries": {
      "dashclaw-governance": {
        "enabled": true,
        "config": {
          "dashclawUrl": "https://my-dashclaw.vercel.app",
          "dashclawApiKey": "oc_live_...",
          "agentId": "my-openclaw-agent",
          "failClosed": true,
          "highRiskTools": ["bash", "exec", "write_file"]
        }
      }
    }
  }
}
```

### Option B — SDK-style aliases

If you prefer the same naming as the DashClaw Node SDK:

```json
{
  "config": {
    "baseUrl": "https://my-dashclaw.vercel.app",
    "apiKey": "oc_live_...",
    "agentId": "my-openclaw-agent"
  }
}
```

### Option C — environment variables (recommended for secrets)

Set these before the gateway starts and omit URL/key from plugin config entirely:

```bash
export DASHCLAW_BASE_URL="https://my-dashclaw.vercel.app"    # DASHCLAW_URL also accepted
export DASHCLAW_API_KEY="oc_live_..."
export DASHCLAW_AGENT_ID="my-openclaw-agent"                 # optional
```

```json
{
  "config": {
    "failClosed": true,
    "highRiskTools": ["bash", "exec", "write_file"]
  }
}
```

This is the cleanest setup when you already keep DashClaw credentials in a `.env` / `secrets/` file shared with other tooling (CLI, local SDK scripts, MCP server).

Config changes require a gateway restart, the same as any other OpenClaw plugin.

## What happens

Every tool call delivered to the installed OpenClaw `before_tool_call` hook flows through DashClaw before it executes:

1. Agent decides to call a tool (e.g. `bash`, `write`, a custom HTTP tool).
2. The plugin **masks secrets** in the parameters, such as API keys, bearer tokens and `password=` values, and names the kind of tool: a shell command, a file write, a read, a message or something else.
3. The plugin calls DashClaw `/api/guard` with the **whole masked call** (`tool_call`: the tool, its input, the folder, the home folder and the branch). The effect engine on the server reads it and decides what the call would do, how risky it is and whether it can be undone. If the verdict is `block`, the tool call is rejected immediately.
4. On `allow`, `warn`, or `require_approval`, the plugin opens a governance record via `/api/actions` with the same evidence. The server re-runs current policy and is authoritative for HITL gating. It may return `action.status === 'pending_approval'` even when the earlier guard said `allow`.
5. If the action is `pending_approval`, the plugin pauses on `waitForApproval(action.action_id)`. You approve from the DashClaw dashboard, the CLI (`dashclaw approve <id>`), or the mobile PWA. The wait uses SSE plus concurrent authoritative action polling, so a connected stream cannot hide a missed event.
6. When the server advertises execution-claim protocol 1, the plugin atomically claims the exact action, agent, act, and fresh attempt immediately before returning control to OpenClaw. Approval is consumed at this claim, not at guard time. A rejected, malformed, or lost claim acknowledgement blocks and is never retried automatically.
7. OpenClaw executes the tool once the plugin releases it. The `after_tool_call` hook records `completed` or `failed` with the error message.

This boundary covers calls OpenClaw delivers to those lifecycle hooks. Embedded
Codex native tools run behind their own runtime and require the separately
installed DashClaw Codex hooks. Older OpenClaw 0.13x Codex integrations remain
cooperative and do not inherit this plugin's mechanical interception boundary.

Claim negotiation supports server-first upgrades. A server that omits both claim
fields keeps the legacy guard and approval flow until you set
`DASHCLAW_REQUIRE_EXECUTION_CLAIMS=1`. Any server that advertises an incomplete,
unknown, or malformed claim protocol is blocked even when strict mode is unset.

On the first intercepted tool call of each run the plugin opens a DashClaw **Agent Session** and closes it (`status: completed`) on `agent_end`, so every OpenClaw run with at least one intercepted call shows up under the Agent Sessions feature (not just Code Sessions). Session lifecycle calls are fully fail-safe — a session error never blocks a tool call or the run.

The plugin is read-mostly: it never modifies the tool's parameters or the tool's result. It only blocks, allows, or records.

### Unified policy surface

OpenClaw calls are read by the same effect engine as Claude Code, Codex and Hermes calls. A policy you write for one of them applies to OpenClaw calls delivered through the plugin hook without duplicating it.

| Tool call | What the engine reads | Action type | Held by the engine | Can be undone |
|---|---|---|---|---|
| `bash: git diff` | Shows changes | `review` | no | yes |
| `bash: npm install express` | Installs npm packages | `build` | no | yes |
| `bash: git push origin main` | Pushes the branch main to origin | `apply` | no | yes |
| `bash: vercel --prod` | Deploys to Vercel production | `deploy` | no, a warning | yes |
| `bash: git push --force origin main` | Force pushes the protected branch main | `security` | yes | no |
| `bash: rm -rf /tmp/data` | Deletes a temporary path | `cleanup` | no | yes |
| `bash: rm -rf ~` | Deletes the home directory | `security` | yes | no |
| `edit: src/app.ts` | Edits the file | `apply` | no | yes |
| `write: .env.production` | Changes a secret file | `security` | yes | no |

What happens to a call the engine would hold is up to your policies. The default pack stops only catastrophes.

### `action_id` distinction

`guard()` returns an `action_id` that points at the `guard_decisions` table
(prefix `act_gd_…`). `createAction()` returns an `action_id` that points at
the `action_records` table. `waitForApproval()` polls
`GET /api/actions/:id`, which resolves against `action_records` — so the
plugin always waits using the `createAction()` ID, never the `guard()` ID.
Plugin builds at `1.0.0` had this wrong and the PWA approval queue stayed
empty because the wait target didn't exist. Fixed in `1.0.1`.

## Configuration reference

| Field | Type | Default | Description |
|---|---|---|---|
| `dashclawUrl` | string | **required** | Base URL of your DashClaw instance, e.g. `https://my-dashclaw.vercel.app`. |
| `dashclawApiKey` | string | **required** | DashClaw API key (starts with `oc_live_`). |
| `agentId` | string | `"openclaw"` | Identifier this OpenClaw instance reports to DashClaw. |
| `defaultModel` | string | `""` | Fallback model id (e.g. `claude-sonnet-5`, `openai-codex/gpt-5.4`) used when `llm_output` events don't include a `model` field. Without this, unpriced turns land `tokens_in`/`tokens_out` but `cost_estimate` stays `$0`. Env var: `DASHCLAW_DEFAULT_MODEL`. |
| `failClosed` | boolean | `true` | If DashClaw is unreachable, block the tool call. Set `false` to fail open. |
| `autoPairing` | boolean | `true` | Automatically answer operator pairing requests from the DashClaw `/identities` page. The private key is stored at `~/.dashclaw/identity/<agentId>.pem` and never leaves this machine. Set `false` to require manual pairing (MCP `dashclaw_pair` or SDK `createPairing`). |
| `riskScoreDefault` | number | `50` | Risk score for tools the engine does not know. For shell commands and file writes the engine's own score applies, unless you set this above `50`: then it is the lowest score of a file write and of a shell command that is not an everyday one (`ls`, `git`, `npm`, `curl` and the like). |
| `highRiskTools` | string[] | `[]` | Tool names that start at risk score 85 instead of the default. For `bash` and `exec` this covers every command that is not an everyday one. Read tools stay capped at 15. The engine can raise any of these scores and never lowers them. |
| `approvalWaitMs` | number | `60000` | How long a `require_approval` decision waits for the operator before blocking with a retry hint. Keep it below your runtime's per-tool-call watchdog — Codex's embedded dynamic-tool RPC kills calls at ~90s, which would silently drop the tool result instead of blocking cleanly. The approval stays open ~300s server-side, so the operator can approve after the wait and the agent's retry of the same call passes (guard approval grant + idempotent `createAction`). |

`DASHCLAW_REQUIRE_EXECUTION_CLAIMS=1` is an environment-only rollout pin. Enable
it after the DashClaw server supports protocol 1 to reject legacy responses that
do not advertise claims.

## Automatic identity pairing

When an admin clicks **Request pairing** for this agent on the DashClaw
`/identities` page, the plugin answers on the agent's next tool call — no LLM
involvement:

1. It reads the agent's unread DashClaw inbox and finds the
   `dashclaw.pairing_request` directive.
2. It generates an RSA-2048 keypair locally. The private key is written to
   `~/.dashclaw/identity/<agentId>.pem` (mode 600) and never leaves the
   machine.
3. It POSTs the public key to `/api/pairings` and marks the message read.

The pairing then appears under **Pending Pairings** on `/identities` for the
admin's one-click approval — approval is what creates the identity. Disable
with `autoPairing: false`. To rotate keys, delete the `.pem` file and click
**Request pairing** again. Auto-pairing is fire-and-forget: it runs once per
gateway process and can never block or fail a tool call.

## Fail-closed vs fail-open

- **`failClosed: true` (default)** — if DashClaw is unreachable for any reason (network error, 5xx, timeout), the plugin blocks the tool call with a clear reason. This is the safe default for governance: no decisions slip through unrecorded.
- **`failClosed: false`** — if DashClaw is unreachable, the plugin logs a warning and lets the tool call proceed. Choose this only when availability matters more than governance guarantees (e.g. a non-critical agent that should keep running through DashClaw outages).

The fail-closed branch only fires for **infrastructure failures** talking to DashClaw. Explicit `block` or denied `require_approval` decisions always block the tool call regardless of `failClosed`.

## How tool calls are classified

The plugin itself has no opinion on risk. It names the kind of tool and hands the whole call to the effect engine on your DashClaw server:

- **bash/exec**: `review` for one plain read such as `ls` or `git diff`, otherwise `other`, which tells the server to use the type the engine finds.
- **write/edit/apply_patch**: `apply`.
- **read, web_search, web_fetch, memory_search, memory_get, image**: `review`.
- **sessions_send**: `message`, irreversible.
- **Everything else**: `other` with the configured default risk.

The engine can only raise what the plugin declares. A `read` of `.env` is declared as `review` and still held as an exposed secret.

A plain `git push`, `docker push`, `npm run deploy` or `./deploy.sh` is no longer reported as `deploy`, because the plugin used to decide that from the wording alone. The engine reports `deploy` for tools that deploy, such as Vercel, kubectl, Terraform and Helm. If a policy of yours relied on the old type for pushes, use a policy with `rules.git_push`, which reads the command itself.

### What is sent

Every `guard()` and `createAction()` call carries two pieces of evidence.

`tool_call` is the call as OpenClaw received it, file content included, with secrets masked. It is at most 60,000 characters long. A longer one is shortened, starting with file content, and marked with `intel.tool_call_clipped`, so the server knows it did not see everything. Secrets are masked where the text shows what they are: known key formats, bearer tokens, `password=`, `token=` and `secret=` values, and environment variables with such a name.

`act` is the short form that an approval is bound to, and the only evidence that older servers read: the full command, or the path of the written file. When a shell command invokes a local script (for example `node tmp/domain-buy.mjs <name>`), the plugin also finds that script in the call's folder and attaches its first 6144 characters, masked, as `act.script.content_excerpt`, so a wrapper script can't hide its risk behind an innocuous-looking command line. For sensitive paths (`.env`, `credential`, `.pem`, `id_rsa`, `.key`) only `act.script.path` is attached, never content. If the script can't be found or read, or exceeds 64KB, `script` is omitted, and that never blocks the call.

## Outcome recording

The plugin caches the DashClaw `action_id` from `before_tool_call` in a module-level map keyed by the call id, then resolves it in `after_tool_call` to send `updateOutcome`. If `after_tool_call` doesn't fire (process crash, hook misordering), the action stays in `running` state in DashClaw — you'll see it in the open-loops view and can resolve it manually.

If the outcome update itself fails, the plugin logs a warning but never throws because the tool has already run. Treat that action's completion as unconfirmed. Do not infer that the external effect failed or retry it without reconciling the affected system.

## Token usage and cost (v1.2.1+)

The plugin hooks OpenClaw's `llm_output` and `agent_end` events to attribute LLM token usage back to the governed tool calls that assistant response induced. Each `llm_output` reports `{input, output, cacheRead, cacheWrite}` plus the resolved `model`; when the next `llm_output` (or `agent_end`) fires, the plugin PATCHes `tokens_in`, `tokens_out`, and `model` onto every action opened since the last usage boundary. DashClaw derives `cost_estimate` server-side from its pricing table.

Accounting notes:

- Tokens are split evenly across the tool calls attributable to the same assistant response. Remainders go to the earliest buckets so the sum is preserved.
- Cache reads are weighted at 0.1× (Anthropic bills cache reads at ~10% of base input price) before being added to `tokens_in`. Cache writes are counted at full price. This keeps the derived cost aligned with real billing without requiring the server to model cache pricing.
- Failures are silent: a warning is logged but token attribution never blocks or throws. If your provider doesn't populate `usage`, nothing is patched.
- **Missing `model`:** if `llm_output` fires with `usage` but no `model`, the plugin stashes tokens using `config.defaultModel` / `DASHCLAW_DEFAULT_MODEL` as a fallback. When both are unset, tokens are still attributed but `cost_estimate` stays `$0` — because the server refuses to guess the model (retroactively backfilling `model = NULL` would have priced every historical row as Opus). The plugin logs a one-time breadcrumb per run in this case so ops can spot it quickly.

## Troubleshooting cost attribution

If actions are flowing but `cost_estimate` stays `$0` for an OpenClaw agent, run this query against your DashClaw DB — it decomposes the three failure modes in one shot:

```sql
SELECT
  agent_id,
  COUNT(*) AS actions,
  COUNT(*) FILTER (WHERE tokens_in > 0 OR tokens_out > 0) AS with_tokens,
  COUNT(*) FILTER (WHERE model IS NOT NULL AND model <> '') AS with_model,
  COUNT(*) FILTER (WHERE cost_estimate > 0) AS with_cost
FROM action_records
WHERE org_id = '<your_org_id>'
  AND timestamp_start::timestamptz >= NOW() - INTERVAL '30 days'
GROUP BY agent_id
ORDER BY actions DESC;
```

Interpretation:

| `with_tokens` | `with_model` | `with_cost` | Likely cause |
|---|---|---|---|
| `0` | `0` | `0` | Plugin older than v1.2.0, or OpenClaw runtime doesn't emit `llm_output`. Upgrade both. |
| `> 0` | `0` | `0` | `llm_output` fires without `model`. Set `config.defaultModel` or `DASHCLAW_DEFAULT_MODEL`. |
| `> 0` | `> 0` | `0` | Model string isn't matched by DashClaw's pricing table. Add it via Settings → Model Pricing. |
| `> 0` | `> 0` | `> 0` | Working. If the UI disagrees, check the analytics aggregation. |

## Links

- DashClaw: <https://github.com/ucsandman/DashClaw>
- DashClaw Node SDK: <https://www.npmjs.com/package/dashclaw>
- OpenClaw: <https://docs.openclaw.ai>

## License

MIT — see [LICENSE](./LICENSE).
