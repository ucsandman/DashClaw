# Local approval workflow

DashClaw evaluates an agent's proposed action before an integrated executor runs it. The Approvals inbox shows the policy reason and a summary. Administrators can also view the recorded evidence and the agent's stated intent. Summaries are interpretations, not proof of an effect: inspect the evidence and its source. Redacted or incomplete evidence cannot establish the missing details. The dashboard is the review surface when a remote message cannot safely show enough to decide.

## Review and permission

An ordinary approval authorizes one recorded invocation. An authenticated human can also create an eligible scoped permission for the same verified agent and action, either for a bounded duration or for a live task whose recorded assignment names that agent. Explicit task and duration grants cover bodyless `GET` or `HEAD` requests to an exact HTTP(S) endpoint without credentials, query, or fragment. Load a preview to see the target, estimated expiration, and examples from the current queue. The duration starts at confirmation, and the queue can change before then. For API clients, pass its `preview_id` alongside `mode` and `ttl_hours` when confirming. Confirmation checks the preview against current scope, approves the source request, and creates the permission in one database transition. If denial or expiration wins first, no permission is created. Matching siblings stay pending.

Team tasks can be written by agents. Review the live assignment before approving a task permission. Task permissions stop matching on any task update, including a status or session update, completion, cancellation, or reassignment. Revocation and expiration also end the permission. The pending request must carry the server-checked task revision. Standing permissions cannot clear a block or an ungrantable rule. A scoped permission also leaves a Short List hold standing, and any action the guard itself read as destructive. The restrictive execution profile is the one listed rule it can clear, because that rule asks for exactly this permission. Requests to the legacy API that omit `mode` retain their existing behavior.

The inbox groups work by task where available and retains resolution history. Counts describe recorded supervision activity, not proof that an external effect occurred. A decision and the subsequent execution outcome are separate records.

Messages on every approval channel carry a bounded summary and dashboard link. By default, inline decisions are restricted to a narrowly verified, complete low-risk case and an authorized operator distinct from the requester. Otherwise use the dashboard. An admin can let one channel show and answer any request (see [approval-channels.md](approval-channels.md#what-a-channel-may-answer)). Configured routing can select a channel or dashboard by agent, environment, category, risk, and policy; routing does not confer approval authority.

## Approval choices across surfaces

Each pending action's `approval_preview` pairs its recorded evidence with a `request_id` and typed `choices`. Approve once and deny resolve that exact request. A task or duration choice opens a server preview for that grant. Save is available only after the server confirms the exact scope and the reviewer accepts it. The choices themselves convey no grant eligibility.

Approval channels use the same request and expose only the approve-once and deny choices after their inline eligibility checks. Task and duration grants are reviewed in the inbox. A file diff, when the agent supplies one in the Guard act, appears as recorded evidence in the inbox with detected credentials redacted.

## Policies

An `execution_profile` holds actions for approval except a structured `GET` or `HEAD` to an explicitly listed exact canonical HTTPS URL. Other policies can still raise the decision. A `hard_deny` blocks matching action types or paths and cannot be relaxed by a grant. Filesystem path rules are conservative: because a remote executor's symlinks, working directory, and aliases cannot be verified, actions whose local paths cannot be ruled out are blocked. Unverified or missing identity falls under scoped restrictive policies; a development-agent carveout requires verified identity. Test policies before enabling them for production work. Restrictive one-time review uses the durable exact-act claim, and a changed review policy prevents resumption.

Example rules for two separate active policies:

```json
{"policy_type":"execution_profile","rules":{"short_list":true,"routine_http_urls":["https://status.example.com/"]}}
```

```json
{"policy_type":"hard_deny","rules":{"short_list":true,"action_types":["deploy"],"paths":["/production/*"]}}
```

These are policy fields, not complete create requests. Add the policy name and appropriate agent scope through the policy editor or API. A path restriction can block shell and file operations even when their declared target appears unrelated.

## Park and resume a worker

### Operator setup

Use the current server, SDK and runtime hook together. Existing installations with the current approval, execution claim and team task tables need no new migration. Older hooks may proceed when a separate execution claim fails. Update them before relying on restrictive policies.

Configure private recipients and link each inline approver to a current DashClaw admin using the [Telegram setup guide](telegram-setup.md), the Discord approvals guide in the app, or the Approver accounts list of each channel under **Integrations**. Select **Integrations → Approval routing** to set the order and destination of rules. A missing destination leaves the request in the inbox.

Enable the [outcome sweep](../.github/workflows/outcome-sweep.yml) for your instance to process unattended expirations and reminders. The included workflow calls the authenticated `GET /api/cron/outcome-sweep` every 15 minutes. Each durable request is eligible for one reminder attempt after half of its review window has elapsed. Short windows, notification suppression, scheduler delays and provider failures can prevent delivery. The database still enforces the decision deadline if the scheduler is offline. Silence expires the request without recording a denial.

### Worker integration

For a durable request, pass `approval_window_seconds` from 1 through 604800 to `runGoverned`. A pending request raises `ApprovalPendingError` with an action ID and server-owned expiry; save the ID and an application-owned reference to the intent. A worker timeout does not extend that deadline. The worker can stop while a person reviews the request, then reload current inputs and call `resumeGoverned`. The server rechecks current policy, identity, exact act, and intent before an atomic execution claim. Approval must be used within the separate 15-minute execution window after the reviewer approves it.

Run the complete [Node example](../examples/approval-flow.js) with `start`, review its request in Approvals, then run it with `resume`. It stores the pending action ID locally and uses an HTTP GET as the governed effect. Configure a policy that requires approval for the example agent first; if policy allows the action, the callback runs immediately and no pending file is created. The Node and Python SDKs are cooperative integrations: keep the actual effect inside their governed callback.

A durable request tied to a task requires a verified agent and the same active task assignment and revision at execution. If the task or assignment changes, submit a fresh request for review. For generic callbacks, reload current resource state before rebuilding the resume intent, or check that the resource still matches the application snapshot reviewed with the original intent. DashClaw can compare the submitted evidence and enforce the task binding, but the application has to check state that lives outside DashClaw.

An expired, denied, changed, or unconfirmed request does not authorize execution. If a claim or outcome acknowledgment is lost, reconcile the action and external system before retrying: a database claim cannot make an external effect exactly once. Legacy requests and older servers do not acquire durable behavior automatically; upgrade the matching schema and server before using these SDK helpers.
