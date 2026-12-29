# Approval channels

A pending approval can reach you in seven places and be answered there: Slack, Microsoft Teams, email, SMS, PagerDuty, Telegram and Discord. The phone approval app (`/approve`) can also send Web Push notifications. The dashboard (`/approvals`) and the CLI work as before.

An approval channel is a way for a person to answer. It never executes anything and never grants more than the dashboard does. Every answer goes through the same atomic resolve as a dashboard click (the action must be pending and unexpired, and the creator of an action cannot approve it), writes the same audit entry, and fires the same realtime event, calibration feedback and outbound webhooks.

> **What has been proven.** Slack, Teams, SMS, PagerDuty, email and Web Push were built against local provider emulators. They have **not** been verified against the live providers. See [Not yet verified live](#not-yet-verified-live) before you rely on one, and send a test approval first.

## How each channel works

| Channel | How the request arrives | How you answer | What proves the answer is real |
|---|---|---|---|
| Slack | A message with Approve and Deny buttons in one channel | Tap a button | Slack request signature, approver member id allowlist, optional workspace check |
| Microsoft Teams | A card in each approver's personal chat with the bot | Tap a button | Bot Framework token, tenant check, approver allowlist, one time button token |
| Email | One mail per approver with Approve and Deny links | Open the link, then confirm on the DashClaw page | A signed single use link |
| SMS | A text with a 6 character code and a short link | Reply `YES K7FMQ3` or `NO K7FMQ3`, or open the link | Twilio request signature, approver phone allowlist |
| PagerDuty | An incident carrying the code | Add a note: `approve K7FMQ3` or `deny K7FMQ3` | PagerDuty webhook signature, approver user id allowlist |
| Telegram | A message with buttons in the admin chat | Tap a button | Webhook secret header, admin id allowlist, one time button token |
| Discord | A DM or channel message with buttons | Tap a button | Discord signature, approver id allowlist |

Opening an email or SMS link never decides anything, because mail scanners follow links. The decision is a separate press on the page. Acknowledge and Resolve in PagerDuty never answer an approval.

When an approval is answered anywhere, or expires, its links and reply codes stop working and messages that can be rewritten are updated to say who answered. A sent email cannot be rewritten. On other channels the person is masked (a phone number shows as "a phone ending 0199", a mailbox as "a***@example.com"). The audit log keeps the full id.

The security design of the public callbacks is in the [Security guide](./SECURITY.md#approval-channel-callbacks).

## Before you start

Behind a reverse proxy you control, set `TRUST_PROXY=true`. Rate limits then count each caller separately. Without it DashClaw cannot tell callers apart, so the shared limit is not applied to the callback endpoints: one stranger could otherwise use it up and lock every approver out.

1. `NEXTAUTH_URL` is your public https origin. Links use it, and Twilio signs it.
2. `NEXTAUTH_SECRET` is at least 16 characters. It signs links and button tokens.
3. The database is migrated (`npm run db:migrate`), which adds `drizzle/0080_approval_channels.sql`.

Settings for Slack, Teams, email, SMS and PagerDuty are saved per org on the **Integrations** page. The same names work as environment variables for the default org (`org_default`, or the value of `DASHCLAW_APPROVAL_CHANNEL_ORG_ID`). An org setting wins over the environment. See [`.env.example`](../.env.example) for every name.

Only email and SMS links can be answered without signing in. PagerDuty and Teams link to `/approve`, which requires sign in.

A link also stops working when its recipient is removed from the approver list (`APPROVAL_EMAIL_TO`, `SMS_APPROVER_NUMBERS`) or the channel is turned off. If DashClaw fails while handling a Teams or Telegram tap, that button is not given back. Answer in DashClaw.

### The link request

The confirm page never sends the link token to the server. Each `POST /api/approval-channels/link` carries `{ id, intent, proof }`, where `intent` is `preview`, `allow` or `deny` and `proof` is `base64url(HMAC-SHA256(key = the link token, message = "dashclaw-link.v1:" + intent))`. A captured preview cannot be turned into a decision. The endpoint answers 400 for a malformed body (including one with `token`), 404 for an unknown or dead link, 409 when already answered and 410 when expired.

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

1. At `api.slack.com/apps`, create an app in your workspace. Add the bot token scope `chat:write`. Install it, then copy the Bot User OAuth Token and the Signing Secret.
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

## Telegram and Discord

Setup has not changed. See [Telegram approvals](./telegram-setup.md) and the Discord section of [`.env.example`](../.env.example).

Telegram buttons now carry a one time token. Approvals that were already waiting when you upgraded have old buttons and must be answered in DashClaw. If DashClaw cannot mint a token (no `NEXTAUTH_SECRET`), the Telegram message arrives without buttons and links to `/approvals`.

## Phone notifications (Web Push)

Serve DashClaw over public https. No keys are required: `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT` are optional, and a key pair is generated and stored encrypted on first use (this needs `ENCRYPTION_KEY`).

Only a signed in person can register a device. API keys, the operator key and OAuth clients are refused with 403. Only the person who registered a device can remove it.

- **Android:** open `/approve` as an admin and tap **Turn on notifications**.
- **iPhone (iOS 16.4 or later):** open `/approve`, tap Share, then **Add to Home Screen**. Open it from the icon, then turn on notifications. Apple only allows web push for an installed home screen app.

On Android and on a computer the notification has its own Approve and Deny buttons. An iPhone shows none, because Apple does not support them: tap the notification to open that request in DashClaw and answer there.

A notification button calls the normal signed in API, so push adds no unauthenticated entry point.

## Turning a channel off

Set `DASHCLAW_APPROVALS_SLACK`, `_TEAMS`, `_EMAIL`, `_SMS`, `_PAGERDUTY` or `_PUSH` to `false`. Telegram and Discord keep their own switches, `DASHCLAW_ALERTS_TELEGRAM` and `DASHCLAW_ALERTS_DISCORD`.

## Test it

Open the **Integrations** page and choose **Send test approval**. Then answer it from the channel and check `/decisions` for the result.

To try the channels without any provider account, run `npm run channels:demo`. It starts DashClaw and an emulator for each provider on your own machine. See [the harness README](../scripts/mobile-acceptance/README.md).

## Troubleshooting

### A callback answers 401

Every rejected signed callback gets the same 401 with no detail. The reason is in the server log as `[approval-channels] <channel> callback rejected: <reason>`. Check, in order:

1. The channel is not turned off, and its receiving settings are all saved. These two cases answer 401 **without** a log line.
2. The `?org=` value on the registered URL names the org that holds the settings.
3. The signing secret is the one for this app or webhook.
4. The approver list contains the id of the person who answered.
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

Links work once, die when the approval is answered anywhere, and expire with the approval. They also die when the recipient leaves the approver list or the channel is turned off.

## Not yet verified live

No message has been sent to, or received from, a live provider account. What stands behind each wire format:

- **Run against the provider's own code or published test vector:** the Slack, Twilio, PagerDuty and Discord signatures, the Bot Framework token checks for Teams, Slack block limits, the Teams card, the PagerDuty Events API body, the Resend and SendGrid bodies, and the Web Push headers. `__tests__/unit/approval-channels-provider-vectors.test.ts` keeps the vectors.
- **Compared with the documentation only:** the PagerDuty note payload (`event.data.content`, `event.agent.id`), Twilio's `OptOutType` field, and that a Teams card button arrives as a message.
- **Not checked at all:** a real iPhone, how real mail clients draw the email, and how fast a cold server answers. Slack and Discord wait 3 seconds, PagerDuty 5.
