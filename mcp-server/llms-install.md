# Installing the DashClaw MCP server

These steps are for an AI assistant (such as Cline) that installs this server for a user. Follow them in order.

## What this server is

`@dashclaw/mcp-server` is a local stdio MCP server. It connects the assistant to a DashClaw instance so it can check policy before an action, record what it did and wait for a human approval.

These tools are cooperative. The assistant chooses to call them. This server does not intercept or block other tools.

## Requirements

- Node.js 18 or newer, with `npx` on the PATH.
- A DashClaw instance URL and an API key. Both are required. Without them the server starts but exposes no tools.

## Step 1. Get the URL and the key

Ask the user for both. Never invent, guess or reuse a key from another project.

- Self hosted instance: the URL is the address of the instance. The key is created on the `/api-keys` page of that instance.
- No instance yet: the user opens https://hosted.dashclaw.io/connect in a browser, completes the signup check and copies the key. The key is shown once. The URL is `https://hosted.dashclaw.io`. A person has to do this step. It cannot be scripted.

## Step 2. Add the server to the MCP settings

In the Cline extension, open the MCP Servers panel, then Configure, then Configure MCP Servers. This opens `cline_mcp_settings.json`. The Cline CLI reads `~/.cline/data/settings/cline_mcp_settings.json`.

Add this entry under `mcpServers`. Keep any servers that are already there.

```json
{
  "mcpServers": {
    "dashclaw": {
      "command": "npx",
      "args": ["-y", "@dashclaw/mcp-server"],
      "env": {
        "DASHCLAW_URL": "https://your-dashclaw.example.com",
        "DASHCLAW_API_KEY": "oc_live_replace_me",
        "DASHCLAW_AGENT_ID": "cline",
        "DASHCLAW_LOCAL_HOME": "/absolute/path/in/your/home/.dashclaw-local"
      },
      "disabled": false,
      "autoApprove": []
    }
  }
}
```

Replace the four values:

| Variable | Required | Value |
|---|---|---|
| `DASHCLAW_URL` | yes | The instance URL from step 1. |
| `DASHCLAW_API_KEY` | yes | The key from step 1. |
| `DASHCLAW_AGENT_ID` | no | The name shown in DashClaw for this agent. |
| `DASHCLAW_LOCAL_HOME` | recommended | A writable absolute folder. JSON does not expand `~`, so write the full path. |

The server writes a small state folder when it starts. By default that folder is `.dashclaw-local` in the working directory. If that folder cannot be written, the server uses `.dashclaw-local` in the user's home folder, and then a private folder in the system's temporary folder. Setting `DASHCLAW_LOCAL_HOME` keeps the state in one place. If the folder you set cannot be written, the server exits and says so.

## Step 3. Verify

1. Restart the server from the MCP Servers panel. It should show as connected with `dashclaw_guard` among its tools.
2. Call `dashclaw_policies_list`. A list of policies, even an empty one, means the URL and key work. An error means one of them is wrong.

A tool list alone does not prove the key works. The tools appear for any non-empty URL and key.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Connected, but no tools | `DASHCLAW_URL` or `DASHCLAW_API_KEY` is missing | Set both and restart the server. |
| The server exits at start with `EACCES` | Version 3.1.11 or older, started in a folder it cannot write to | Update to 3.1.12 or later, or set `DASHCLAW_LOCAL_HOME`. |
| The server exits and names `DASHCLAW_LOCAL_HOME` | The folder you set cannot be written | Set it to a writable folder, or remove it. |
| Tool calls return a connection error | Wrong URL, or the instance is down | Open the URL in a browser. |
| Tool calls return 401 | Wrong or revoked key | Create a new key. |
