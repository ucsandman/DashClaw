# DashClaw Review for Grok Bot (candidate)

Review policies, registered capabilities, and governance decisions from your own DashClaw workspace. The configuration uses the existing published MCP server, explicitly identifies itself as `grok-bot`, and does not install enforcement hooks.

## Configure

Use a separate test workspace with synthetic records for initial testing. Create a **dedicated read-only** API key in DashClaw. Do not use an owner/member key. Set the workspace's HTTPS base URL and read-only key using the client's secure plugin configuration. No credentials belong in this repository or in a chat. Grok Bot's account-level computer and apps can be shared among bots; don't connect a sensitive workspace without accounting for that scope.

The package requires Node.js (18+) and npm in the runtime. The MCP configuration uses a pinned published version for reproducibility. Update the pin only after re-verification. The package exposes additional tools; the skill instructs the agent not to use mutations, while the read-only API key is the server-side authority boundary. This is not a sandbox or tool-level allowlist.

## Verify

1. Install the candidate and connect the isolated test workspace.
2. Ask "What registered capabilities can this workspace see?"
3. Ask "List the current policies, and explain which are enabled."
4. Ask "Review my recent governance decisions; separate pending approvals from completed actions."
5. Confirm the default identity is `grok-bot` and that the bot does not attempt writes, pair, or invoke capabilities.

A compatible local MCP client was tested against a loopback HTTP fixture using the published package (not a live workspace). The fixture checks tool discovery, three reads, identity binding, rejection of a guard write by simulated read-only authority, and reporting a held decision using synthetic member authority. There were no capability invocations or external effects. Actual Grok Bot installation, secure variable configuration, and end-to-end testing remain release gates. This is not a claim of production authorization enforcement.

For the existing full-governance plugins, see [DashClaw's plugin documentation](../dashclaw/README.md). Ordinary actions outside DashClaw are not intercepted by this candidate. The remote OAuth connector is not used because a dedicated Grok Bot identity has not been verified for that transport.

### Reproduce the local fixture (development only)

From the repository root, using a fresh disposable npm directory on a POSIX host:

```bash
fixture="$(mktemp -d)"
export npm_config_cache="$fixture/.npm-cache"
npm install --prefix "$fixture" --ignore-scripts --no-audit --no-fund @dashclaw/mcp-server@3.3.0
node plugins/grok-bot/tests/verify.mjs "$fixture"
```

The test launches the configured MCP command against a loopback fixture with synthetic secrets only, and npm is forced offline during execution. It does not connect to your DashClaw workspace or prove the deployed server's authorization behavior.
