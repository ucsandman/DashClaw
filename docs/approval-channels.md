# Approval channels

A pending approval can reach you in seven places outside the dashboard: Slack, Microsoft Teams, email, SMS, PagerDuty, Telegram and Discord. The phone approval app (`/approve`) can also send Web Push notifications. The dashboard (`/approvals`) and the CLI work as before.

By default a channel tells you that a request is waiting and lets you answer only the ones that can be judged safely there. Everything else is a link to the full review in DashClaw. An admin can let one channel answer any request. See [What a channel may answer](#what-a-channel-may-answer).

An approval channel is a way for a person to answer. It never executes anything and never grants more than the dashboard does. Every answer goes through the same atomic resolve as a dashboard click (the action must be pending and unexpired, and nobody can answer a request they created), writes the same audit entry, and fires the same realtime event, calibration feedback and outbound webhooks.

> **What has been proven.** Slack, Teams, SMS, PagerDuty, email and Web Push were built against local provider emulators. They have **not** been verified against the live providers. The one time Telegram buttons and the rules below were tested on emulators too. See [Not yet verified live](#not-yet-verified-live) before you rely on one, and send a test approval first.

## What a channel may answer

Each channel has two settings on the **Integrations** page. Open its row under **Approval channels** to find them: **Can answer** and **Approver accounts**.

### Safe requests only (the default)

This is the rule Telegram and Discord have followed since 5.41. It now applies to every channel.

- **The message is a bounded summary.** It says what kind of operation is waiting, its category, its risk and that a policy held it, in fixed words, and gives the request id. It leaves out the goal, the command, paths and the rest of what the agent wrote.
- **You can answer there only when DashClaw can judge the request from its own records.** Today that means a low risk, reversible `review` request (risk below 40) from a shell tool, where the recorded command is exactly one of these four, nothing else is recorded with it, and the approval has not expired:

  ```text
  pwd
  ls
  ls -a
  ls -l
  ```

- **You have to be a DashClaw admin.** The person who answers is on the channel's approver list, is [linked to a current DashClaw admin](#link-an-approver-to-a-dashclaw-admin), and did not create the request.

Every other request arrives without buttons, answer links or reply codes. It says "Full review required. Open this request in DashClaw to answer it." and links to that request in the Approvals inbox. A text message and a phone notification say it in fewer words.

### Any request

An admin can switch one channel to **Any request**. The other channels stay as they are.

- **What it exposes.** The full request goes to that provider: the agent, the action, the risk, the command that was recorded and the agent's own description of it. Both can contain paths and names. Everyone who can read that Slack channel, PagerDuty incident or mailbox can read it.
- **What it allows.** Everyone on that channel's approver list can approve any pending request, whatever its risk. For phone notifications that is every admin with notifications on. An approver who is not linked to an admin can answer what an agent created. A request that a signed in person created needs a linked approver, because DashClaw cannot otherwise tell whether they are the same person. An approver who is linked must still be a current admin, or they cannot answer.
- **What it says.** The message starts with what DashClaw recorded, because that is what an approval covers. The agent's description comes after it, as "The agent describes it as". A message that has no room for all of it says so and links to the rest. When no command was recorded, it says that too: such a request rests on the agent's word alone.
- **What it does not change.** Nobody can answer a request they created. A request in which DashClaw masked a secret is answered in DashClaw, because the message cannot show all that would run. A command in which an older DashClaw client hid a value without saying which one still has to be answered in DashClaw, because a second command may be hidden there. Update the client to stop seeing those. Routing rules, provider signatures, approver lists, one time credentials and expiry all still apply.

To turn it on:

1. Sign in to DashClaw as an admin and open **Integrations**.
2. Open the channel's row under **Approval channels**.
3. Under **Can answer**, choose **Any request**. DashClaw says what that allows and asks once more. For Slack the button reads **Let Slack answer any request**. **Keep safe requests only** leaves everything as it was. The question names everybody who is on the approver list at that moment. Read the names: an API key can add an approver while a channel answers safe requests only.

Choose **Safe requests only** to go back. DashClaw checks the setting again when an answer arrives, so messages that are already out follow the change too.

Only a signed in admin can turn it on. An API key gets `403 HUMAN_SESSION_REQUIRED`, because an agent may hold one. An API key can only turn it off. Each change is in the audit log with the new value.

While it is on, an API key also cannot change who answers there: that channel's approver list, its provider credentials, the routing rules, or turning the channel back on after it was off. Otherwise a key could add its own mailbox and approve its own requests.

The stored settings are `DASHCLAW_APPROVALS_ANY_SLACK`, `_TEAMS`, `_EMAIL`, `_SMS`, `_PAGERDUTY`, `_PUSH`, `_TELEGRAM` and `_DISCORD`. Only the exact value `true` turns one on. They are read from the org's settings only. An environment variable with the same name does nothing.

### Link an approver to a DashClaw admin

A channel knows a Slack member id or a phone number. A link says which DashClaw admin that is.

1. Open the channel's row under **Approval channels** on the **Integrations** page.
2. Under **Approver accounts**, choose the admin from the dropdown next to each approver. It reads **Not linked to an admin** until you do.

A channel shows **Sends only** while none of its approvers is linked to a current admin, because it can deliver requests but nobody can answer a safe one there. It changes when you link one, or when an admin switches the channel to **Any request**.

A linked approver answers as that admin: the action's `approved_by` is the admin's user id, and the audit entry keeps the channel in `channel` and the identity there, such as the mailbox or phone number, in `channel_actor`. Without a link, the masked channel identity is stored.

- If the linked person stops being an admin, that approver cannot answer any more, in either mode.
- On an instance with password sign in, the list also offers **Local admin (password sign in)**, whose user id is `usr_local_admin`.
- Telegram and Discord are linked on the server, with `TELEGRAM_APPROVER_DASHCLAW_USER_ID` and `DISCORD_APPROVER_DASHCLAW_USER_ID`.
- Phone notifications need no link. Each phone answers as the admin who is signed in on it.
- Only a signed in admin can change a link. An API key is refused.

### Keep admin API keys away from agents

An API key with the admin role can read the org's stored credentials through `GET /api/settings`. That includes a channel's signing secret, and whoever holds that secret can imitate the provider and send DashClaw an answer that looks genuine. The rules above do not protect against that. It matters more once a channel answers **Any request**, because that channel then answers high risk requests too.

Give agents a key with the member role and keep admin keys with people. A key made on the **API Keys** page is a member key unless you choose otherwise. The instance's own `DASHCLAW_API_KEY` is an admin key.

### The test approval is an exception

**Send test approval** goes to every channel that is set up, whatever the routing rules say. It is shown in full and can be answered on every one of them, even on a channel that answers safe requests only. It runs nothing. A test that works proves delivery and the way back. It does not prove that an approver is linked.

## Which channel gets which request

With no routing rules, every channel that is set up gets every request. **Integrations**, **Approval routing** narrows that. Rules match in order on agent ID, deployment environment, action category, risk and policy ID, and a blank filter matches anything. The first match picks the destination: one channel, Telegram and Discord, every channel that is set up, or the DashClaw inbox only.

Once a rule is saved, a request that matches none of them stays in the inbox. A request can only be answered on a channel its rules send it to, and that is checked again when the answer arrives. The Approvals inbox always has every request.

## Reminders

A [durable approval](./local-approval-workflow.md#park-and-resume-a-worker) gets one reminder after half of its review window, titled "DashClaw approval reminder". It goes to every channel the request is routed to and follows the same rules as the first message. Reminders need the outcome sweep to run on your instance.

On Slack, Teams, Telegram and Discord the reminder is a second message. Answering either copy takes the buttons off the other one.

## How each channel works

This is how an answer works on a channel when the request [can be answered there](#what-a-channel-may-answer).

| Channel | How the request arrives | How you answer | What proves the answer is real |
|---|---|---|---|
| Slack | A message with Approve and Deny buttons in one channel | Tap a button | Slack request signature, approver member id allowlist, optional workspace check |
| Microsoft Teams | A card in each approver's personal chat with the bot | Tap a button | Bot Framework token, tenant check, approver allowlist, one time button token |
| Email | One mail per approver with Approve and Deny links | Open the link, then confirm on the DashClaw page | A signed single use link |
| SMS | A text with a 6 character code and a short link | Reply `YES K7FMQ3` or `NO K7FMQ3`, or open the link | Twilio request signature, approver phone allowlist |
| PagerDuty | An incident carrying the code | Add a note: `approve K7FMQ3` or `deny K7FMQ3` | PagerDuty webhook signature, approver user id allowlist |
| Telegram | A message with buttons in one admin's private chat with the bot | Tap a button | Webhook secret header, one approver id, one time button token |
| Discord | A direct message with buttons to one approver | Tap a button | Discord signature, one approver id, a message DashClaw is tracking |

Opening an email or SMS link never decides anything, because mail scanners follow links. The decision is a separate press on the page. Acknowledge and Resolve in PagerDuty never answer an approval.

When an approval is answered anywhere, or expires, its links and reply codes stop working and messages that can be rewritten are updated to say who answered. A sent email cannot be rewritten. On other channels the person is masked (a phone number shows as "a phone ending 0199", a mailbox as "a***@example.com"). The audit log keeps the full id. Telegram and Discord messages say only that the request was approved or denied in DashClaw.

The security design of the public callbacks is in the [Security guide](./SECURITY.md#approval-channel-callbacks).

## Before you start

Behind a reverse proxy you control, set `TRUST_PROXY=true`. Rate limits then count each caller separately. Without it DashClaw cannot tell callers apart, so the shared limit is not applied to approval links. The provider callbacks are never limited this way, because a provider calls from the same addresses for all of its customers: one stranger could otherwise use the limit up and lock every approver out.

1. `NEXTAUTH_URL` is your public https origin. Links use it, Twilio signs it, and a safe request can only be answered in a channel when it is set.
2. `NEXTAUTH_SECRET` is at least 16 characters. It signs links and button tokens.
3. The database is migrated (`npm run db:migrate`), which adds `drizzle/0083_approval_channels.sql`.

Settings for Slack, Teams, email, SMS and PagerDuty are saved per org on the **Integrations** page. The same names work as environment variables for the default org (`org_default`, or the value of `DASHCLAW_APPROVAL_CHANNEL_ORG_ID`). An org setting wins over the environment. The **Any request** switches, the approver links and the routing rules are org settings only. See [`.env.example`](../.env.example) for every name.

After a channel is set up, [link its approvers](#link-an-approver-to-a-dashclaw-admin). Until then a channel that answers safe requests only delivers them but takes no answer, except to the test approval.

Only email and SMS answer links work without signing in. Every other link, including **Review in DashClaw**, opens a page that requires sign in.

A link also stops working when its recipient is removed from the approver list (`APPROVAL_EMAIL_TO`, `SMS_APPROVER_NUMBERS`) or the channel is turned off. If DashClaw fails while handling a Teams or Telegram tap, that button is not given back. Answer in DashClaw.

### The link request

The confirm page never sends the link token to the server. Each `POST /api/approval-channels/link` carries `{ id, intent, proof }`, where `intent` is `preview`, `allow` or `deny` and `proof` is `base64url(HMAC-SHA256(key = the link token, message = "dashclaw-link.v1:" + intent))`. A captured preview cannot be turned into a decision. The endpoint answers 400 for a malformed body (including one with `token`), 404 for an unknown or dead link, 403 when the request has to be answered in DashClaw, 409 when already answered and 410 when expired.

### Callback URLs

Replace `<host>` with your instance. The default org needs no query string. Any other org adds `?org=<org id>`, which only selects whose secret must verify the request.

| Provider | URL to register |
|---|---|
| Slack | `https://<host>/api/approval-channels/slack?org=<org id>` |
| Microsoft Teams | `https://<host>/api/approval-channels/teams?org=<org id>` |
| Twilio | `https://<host>/api/approval-channels/sms?org=<org id>` |
| PagerDuty | `https://<host>/api/approval-channels/pagerduty?org=<org id>` |
| Telegram | `https://<host>/api/telegram/webhook` (org comes from `TELEGRAM_APPROVER_ORG_ID`) |
| Discord | `https://<host>/api/discord/interactions` (org comes from `DISCORD_APPROVER_ORG_ID`) |

## Slack

Settings: `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET`, `SLACK_APPROVAL_CHANNEL_ID` (once approvers are listed, falls back to `SLACK_CHANNEL_ID`; an instance that only uses Slack for alerts never gets approvals there), `SLACK_APPROVER_USER_IDS`, `SLACK_TEAM_ID` (optional).

1. At `api.slack.com/apps`, create an app in your workspace that only DashClaw uses. Whoever holds the bot token of an app can change its messages, so do not share this one with an agent or another tool. Add the bot token scope `chat:write`. Install it, then copy the Bot User OAuth Token and the Signing Secret.
2. Under **Interactivity and Shortcuts**, turn interactivity on and set the Request URL to the Slack callback URL.
3. Invite the bot to the approvals channel. Copy the channel id and each approver's member id (profile, three dots, **Copy member ID**). Copy the workspace id if you want the extra check.

## Microsoft Teams

Settings: `TEAMS_APP_ID`, `TEAMS_APP_PASSWORD`, `TEAMS_TENANT_ID`, `TEAMS_APPROVER_AAD_IDS`. DashClaw writes `TEAMS_CONVERSATION_REF` itself when an approver installs the bot.

1. In the Azure portal, create an **Azure Bot**, Single Tenant. Copy the App ID and tenant ID.
2. In Entra ID, under **App registrations**, open that app, create a client secret and copy its value.
3. Under the bot's **Configuration**, set the messaging endpoint to the Teams callback URL.
4. Under the bot's **Channels**, add Microsoft Teams.
5. In Entra ID, under **Users**, copy each approver's Object ID.
6. In DashClaw, save the app id, secret, tenant id and approver ids **before** anyone installs the bot.
7. In the Teams Developer Portal, create the app with this bot in **personal scope only** and publish it. A Teams admin may need to allow custom apps.
8. Each approver installs the app in their own 1:1 chat. Group and channel installs are ignored.

Only the public Microsoft cloud is supported. US government tenants use another token issuer and are refused.

## Email

Settings: `RESEND_API_KEY` or `SENDGRID_API_KEY` (Resend wins when both are set), `APPROVAL_EMAIL_TO`, `APPROVAL_EMAIL_FROM` (falls back to `ALERT_FROM_EMAIL`, then `SENDGRID_FROM_EMAIL` for SendGrid).

1. **Resend:** verify the sending domain, leave click tracking off, and create a sending API key. **SendGrid:** authenticate the domain or a single sender, and create a Mail Send key.
2. Set `APPROVAL_EMAIL_FROM` on the verified domain and `APPROVAL_EMAIL_TO` to the approvers. Use personal mailboxes, not shared lists. Whoever can read the mail can answer.

## SMS (Twilio)

Settings: `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER`, `SMS_APPROVER_NUMBERS`.

1. Copy the Account SID and the primary Auth Token.
2. Buy or choose an SMS capable number. US numbers need A2P 10DLC or toll free verification before carriers deliver reliably. A trial account can only text verified numbers.
3. On that number, under **Messaging**, "A message comes in": choose Webhook, HTTP POST, and enter the SMS callback URL. The host must match `NEXTAUTH_URL` exactly, because Twilio signs the URL. Leave "Primary handler fails" empty: a call to the fallback URL is always refused.
4. Enter approver numbers with the country code.

A code only works from the phone it was sent to, and the code is always required. A bare `YES` is answered with a reminder and decides nothing, because a sender number can be spoofed and the code is the proof that you received the request.

## PagerDuty

Settings: `PAGERDUTY_ROUTING_KEY`, `PAGERDUTY_WEBHOOK_SECRET`, `PAGERDUTY_APPROVER_USER_IDS`.

1. On a service, add an **Events API v2** integration and copy the integration (routing) key.
2. Under **Integrations**, **Generic Webhooks (v3)**, add the PagerDuty callback URL with the event `incident.annotated`, scoped to that service. Copy the signing secret.
3. Copy each approver's PagerDuty user id.
4. Keep account level PagerDuty API keys away from agents. Such a key can write a note in anyone's name, so it can answer as an approver. While an agent holds one, leave this channel on **Safe requests only**.

## Telegram and Discord

Both are set up with environment variables on the server, for one org and one approver. See [Telegram approvals](./telegram-setup.md), and for Discord the guide in the app at `/guides/discord-approvals`.

- **Private chats only.** Telegram uses your own 1:1 chat with the bot and Discord uses a direct message. The approver id must be numeric. DashClaw sends nothing to a Telegram group.
- **Link the approver.** Set `TELEGRAM_APPROVER_DASHCLAW_USER_ID` or `DISCORD_APPROVER_DASHCLAW_USER_ID` to that person's DashClaw user id. It is under **Settings**, as **Your user ID**. The `usr_local_admin` account of an instance with password sign in works too.
- **The switch is on the Integrations page**, like every other channel.

Telegram buttons carry a one time token. Approvals that were already waiting when you upgraded have old buttons and must be answered in DashClaw. If DashClaw cannot mint a token (no `NEXTAUTH_SECRET`), the Telegram message arrives without buttons and links to the review.

## Phone notifications (Web Push)

Serve DashClaw over public https. No keys are required: `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT` are optional, and a key pair is generated and stored encrypted on first use (this needs `ENCRYPTION_KEY`).

Only a signed in person can register a device. API keys, the operator key and OAuth clients are refused with 403. The person can turn notifications off on the device. For a phone that was lost, a signed in admin removes it on **Integrations**, in the Phone notification row under **Devices with notifications on**.

- **Android:** open `/approve` as an admin and tap **Turn on notifications**.
- **iPhone (iOS 16.4 or later):** open `/approve`, tap Share, then **Add to Home Screen**. Open it from the icon, then turn on notifications. Apple only allows web push for an installed home screen app.

On Android and on a computer the notification has Approve and Deny buttons when the request can be answered there, and **Review** when it cannot. An action that cannot be undone never gets a one tap Approve, and neither does one the notification does not show in full: a long command, one of several lines, or one with a masked value. An iPhone shows no buttons, because Apple does not support them: tap the notification to open that request in DashClaw and answer there.

A notification button calls the normal signed in API as the admin who is signed in on that device, so push adds no unauthenticated entry point.

## Turning a channel off

Set `DASHCLAW_APPROVALS_SLACK`, `_TEAMS`, `_EMAIL`, `_SMS`, `_PAGERDUTY` or `_PUSH` to `false`. Telegram and Discord keep their own switches, `DASHCLAW_ALERTS_TELEGRAM` and `DASHCLAW_ALERTS_DISCORD`.

## Test it

Open the **Integrations** page and choose **Send test approval**. Then answer it from the channel and check `/decisions` for the result.

To try the channels without any provider account, run `npm run channels:demo`. It starts DashClaw and an emulator for each provider on your own machine. See [the harness README](../scripts/mobile-acceptance/README.md).

## Troubleshooting

### Slack says "DashClaw did not send this message"

The button was on a message that DashClaw did not send for that request, or the request was deleted. Nothing was recorded. Answer in DashClaw, and find out who posted the message: only something that holds the bot token of your Slack app can.

### The message says "Full review required"

The message has no buttons, link or code, and says "Full review required. Open this request in DashClaw to answer it." (Telegram and Discord say "Full review required in DashClaw.") The channel is working. This request cannot be answered there. Check, in order:

1. The channel answers **Safe requests only**, and the request is not one of [the four commands](#safe-requests-only-the-default). Most requests are not. Answer it in DashClaw, or let an admin switch that channel to **Any request**.
2. The approver is not linked, or the linked person is no longer an admin. The channel's row then shows **Sends only**. Look under **Approver accounts**.
3. The linked admin created the request. Somebody else has to answer it.
4. `NEXTAUTH_URL` is not set, or for Telegram `NEXTAUTH_SECRET` is not.

A button, link or code that did arrive can also be refused later, with "This request cannot be answered from here." The switch, the link or the routing rules changed after the message was sent. Nothing was recorded. Answer in DashClaw. The server log says `[approval-channels] <channel>: answer refused, this request needs review in DashClaw`.

### The test approval works but real requests cannot be answered

That is the [test approval exception](#the-test-approval-is-an-exception). Link the approver, and check what the channel can answer.

### A callback answers 401

Every rejected signed callback gets the same 401 with no detail. The reason is in the server log as `[approval-channels] <channel> callback rejected: <reason>`. Check, in order:

1. The channel is not turned off, and its receiving settings are all saved. These two cases answer 401 **without** a log line.
2. The `?org=` value on the registered URL names the org that holds the settings.
3. The signing secret is the one for this app or webhook.
4. The approver list contains the id of the person who answered. A person who is on the list but may not answer this request gets a message that says so, not a 401.
5. Slack rejects requests older than 5 minutes, so check the server clock. PagerDuty events older than 15 minutes answer 200 and do nothing, because PagerDuty switches a webhook off for a day after a few refusals. Look for `occurred_at outside the accepted window` in the log.
6. Slack: the workspace id, if you set one. Teams: the tenant id, and that the tap came from that approver's own chat with the bot.

A `503` means the replay store or the org's settings could not be read. The answer is refused, never trusted, and settings never fall back to environment values. Check the database and that migrations ran.

### Twilio texts are rejected with a bad signature

Twilio signs the exact URL entered in its console. DashClaw rebuilds it from `NEXTAUTH_URL`, the callback path and the query string. Make scheme, host, port and `?org=` match, with no extra trailing slash, and use the primary Auth Token.

### The Teams card does not arrive

The most common cause is that the approver has not installed the bot **personally**. A team or group install does not count. Save the four Teams settings first, then have each approver install the app in a 1:1 chat. If an approver installed before the settings were saved, remove the app and install it again.

### PagerDuty Acknowledge does nothing

That is intended. Acknowledge and Resolve never answer an approval. Add a note to the incident: `approve K7FMQ3` or `deny K7FMQ3`.

### An email or SMS link says it is no longer valid

Links work once, die when the approval is answered anywhere, and expire with the approval. An answer that was refused uses the link up as well. They also die when the recipient leaves the approver list or the channel is turned off.

## Not yet verified live

No message has been sent to, or received from, a live provider account. What stands behind each wire format:

- **Run against the provider's own code or published test vector:** the Slack, Twilio, PagerDuty and Discord signatures, the Bot Framework token checks for Teams, Slack block limits, the Teams card, the PagerDuty Events API body, the Resend and SendGrid bodies, and the Web Push headers. `__tests__/unit/approval-channels-provider-vectors.test.ts` keeps the vectors.
- **Compared with the documentation only:** the PagerDuty note payload (`event.data.content`, `event.agent.id`), Twilio's `OptOutType` field, and that a Teams card button arrives as a message.
- **Not checked at all:** a real iPhone, how real mail clients draw the email, and how fast a cold server answers. Slack and Discord wait 3 seconds, PagerDuty 5.
