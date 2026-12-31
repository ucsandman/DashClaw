# Agent Fleet Management

DashClaw provides real-time visibility into your agent fleet's status and health via the **Fleet Presence** card on the dashboard.

> For a full legend of every status-bar badge, counter, and status, see the [Global Status Bar Reference](./mission-control-reference.md).

## Fleet Presence Logic

The dashboard classifies agents into three states based on their last known activity:

1.  **Online** 🟢
    *   **Criteria:** Last activity within the last **10 minutes** (configurable).
    *   **Meaning:** The agent is active and communicating with DashClaw.

2.  **Stale** 🟡
    *   **Criteria:** Last activity was between **10 minutes** and **30 minutes** ago.
    *   **Meaning:** The agent might be hung, paused, or experiencing network issues.

3.  **Offline** ⚪
    *   **Criteria:** No activity for **30+ minutes**.
    *   **Meaning:** The agent is disconnected or stopped.

### Configuration

The "Online" window defaults to **10 minutes**. You can adjust this by setting an environment variable on your DashClaw instance:

```bash
# Set online window to 5 minutes (in milliseconds)
AGENT_ONLINE_WINDOW_MS=300000
```

### Data Sources

Presence comes from the time of the last recorded action (`createAction()`, `runGoverned()`, the hooks). Current clients send no heartbeats. A heartbeat that an older client left behind still counts when it is newer.

## Org Scoping & Troubleshooting

Agents are scoped to an **Organization** via their API Key. If an agent appears missing from your dashboard:

1.  **Check the API Key:** Ensure the agent is using an API Key that belongs to the same organization you are viewing.
    *   Go to **Settings > API Keys** to verify your keys.
2.  **Check for Actions:** Open `/decisions` and look for the agent ID. An agent appears with its first recorded action.
3.  **Check for "Unknown" Status:** If an agent appears but has "Unknown" status, it has never recorded an action.

## Manual Approval Workflow

Agents can request human approval for sensitive actions by submitting them
through the normal guard flow. Prefer `runGoverned()` / `run_governed()` so
approval release is followed by an exact-act execution claim.

**Requirements:**
1. **Policy result:** An active policy must return `require_approval`; clients
   do not choose authorization by setting an action status.
2. **Execution release:** Approval selection does not consume authority. A
   protocol-1 execution claim rechecks current policy and consumes it only when
   the exact act is ready to run.

**Example (Node.js SDK):**

```javascript
await claw.runGoverned({ kind: 'shell', command: 'rotate-backup --dry-run' }, {
  action_type: 'cleanup',
  declared_goal: 'Validate the backup rotation command',
  risk_score: 50,
  metadata: { filename: 'backup.sql' }
}, () => validateBackupRotation());
```

If policy requires review, the action appears in the Dashboard with a "Pending
Approval" status. The helper waits for the operator and claims execution before
calling `validateBackupRotation()`.
