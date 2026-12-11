# Floo + DashClaw Governed Deploy Example

A minimal example showing how to put a real production deploy behind
DashClaw's canonical `runGoverned()` helper, where the deploy itself runs
through [Floo](https://getfloo.com/docs/guides/mcp).

Floo is a platform agents plug into to build and run production web apps:
hosting, Postgres, auth, scheduled jobs, and storage, managed through its
remote MCP server at `https://api.getfloo.com/mcp` (Streamable HTTP, OAuth or
a Bearer API key). That makes a Floo deploy exactly the kind of irreversible,
high-risk agent action DashClaw exists to gate: policy is evaluated against
the exact tool call, approval is waited for if policy requires it, and only
then is the call made. A block or a denied approval means the deploy never
happens.

## Prerequisites

- Node.js 20+
- A running DashClaw instance, with `DASHCLAW_BASE_URL` and
  `DASHCLAW_API_KEY` from your instance
- A Floo API key in `FLOO_KEY`

## Setup

1. Install dependencies:
   ```bash
   npm install
   ```

2. Copy `.env.example` to `.env` and fill in your credentials:
   ```bash
   cp .env.example .env
   ```

3. Discover the deploy tool for your app (read-only; deploys nothing):
   ```bash
   npm start
   ```
   With `FLOO_DEPLOY_TOOL` unset, the example connects to Floo's MCP server
   and lists the tools your key can see.

4. Set `FLOO_DEPLOY_TOOL` to the deploy tool and `FLOO_DEPLOY_ARGS` to its
   JSON arguments in `.env`, then run the governed deploy:
   ```bash
   npm start
   ```

5. Open your DashClaw dashboard at `/decisions` to see the governed action.
   If policy requires approval, approve it there (or with
   `dashclaw approve act_<id>`) and the deploy proceeds.

## What It Does

1. **Connect**: a small Streamable HTTP MCP client (JSON-RPC over `fetch`,
   no extra dependency) initializes a session with Floo's MCP server using
   `Authorization: Bearer $FLOO_KEY`.
2. **Govern**: the exact deploy act (one MCP `tools/call` against Floo,
   risk 85, system `floo`) is passed to `runGoverned()`, which evaluates
   current policy, records the action, waits for approval if required, and
   claims one protocol-1 execution attempt.
3. **Deploy**: only inside the governed callback is the Floo tool actually
   called, and its outcome is reported back to DashClaw.

Keep secrets out of `FLOO_DEPLOY_ARGS`: the arguments are part of the act
DashClaw records, so pass references to secrets, not their values.
