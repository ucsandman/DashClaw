# Telegram Approvals — Setup Guide

Receive a review link in Telegram for requests that need approval. A linked DashClaw admin can decide eligible low-risk requests directly from a private chat.

**Time to set up:** ~3 minutes with the wizard, ~5 manually. **Cost:** $0 (Telegram Bot API is free).

---

## The fast path — interactive wizard

```bash
dashclaw install telegram
```

No repo clone needed — the wizard ships in the [`@dashclaw/cli`](https://www.npmjs.com/package/@dashclaw/cli) package (`npm i -g @dashclaw/cli`, or `npx @dashclaw/cli install telegram`). From a repo clone, `npm run telegram:setup` runs the identical wizard and can additionally write the env vars into your local `.env`.

The wizard creates the base configuration, discovers your chat and organization IDs, generates the webhook secret, and registers the callback. For direct decisions, add the linked DashClaw admin ID from Step 4 after setup.

The rest of this doc is the manual walkthrough for anyone who wants to understand every step or can't run the wizard.

---

## Before you start

You need:
- `NEXTAUTH_SECRET` (16 characters or more) set on the deploy. Without it Telegram messages arrive without buttons
- A working DashClaw deploy (e.g. `https://my-dashclaw.vercel.app`)
- A Telegram account
- A DashClaw admin API key (starts with `oc_live_`). Get one from `/settings` → API Keys if you don't have one yet. The wizard uses this to auto-discover your org ID — you don't need to paste that manually.

The bot uses a single 1:1 chat with one admin. It sends nothing to a group, and a tap from any other chat is refused. For team review, open the DashClaw Approvals inbox.

---

## Step 1 — Create the bot

1. Open Telegram and message [@BotFather](https://t.me/BotFather).
2. Send `/newbot`. Follow the prompts (pick any name + a unique username ending in `bot`).
3. BotFather replies with an HTTP API token like `7123456789:AAH...`. **This is your `TELEGRAM_BOT_TOKEN`.** Save it.

## Step 2 — Get your chat ID

1. Open a chat with your new bot and send any message (e.g. `hi`).
2. In a browser, visit:
   ```
   https://api.telegram.org/bot<YOUR_TOKEN>/getUpdates
   ```
   (replace `<YOUR_TOKEN>` with the value from Step 1)
3. Look for `"chat":{"id":123456789,...}` — the numeric `id` is your **`TELEGRAM_ADMIN_CHAT_ID`**. Save it.

Your chat ID is the same as your Telegram user ID for a 1:1 bot — both positive integers.

## Step 3 — Generate a webhook secret

Run locally:
```bash
openssl rand -hex 32
```
Copy the 64-character hex string. This is your **`TELEGRAM_WEBHOOK_SECRET`**.

## Step 4 — Set env vars on Vercel

Open your Vercel project settings and add the Telegram configuration to the Production scope. Set the linked DashClaw admin ID if you want eligible decisions in chat.

| Variable | Value |
|---|---|
| `TELEGRAM_BOT_TOKEN` | from Step 1 |
| `TELEGRAM_ADMIN_CHAT_ID` | from Step 2 |
| `TELEGRAM_WEBHOOK_SECRET` | from Step 3 |
| `TELEGRAM_APPROVER_ORG_ID` | the `id` field returned from `curl -H "x-api-key: oc_live_..." https://my-dashclaw.vercel.app/api/orgs` |
| `TELEGRAM_APPROVER_DASHCLAW_USER_ID` | Optional. Sign in as the Telegram recipient and copy **Your user ID** from **Settings → Setup & Verify → Environment**. This DashClaw account must be a current organization admin to make direct decisions. On an instance with password sign in the id is `usr_local_admin`, and that works too. |

**Why Production only:** Telegram allows only one webhook per bot. If preview deploys share the same token, they can steal the production webhook. Keeping the token production-scoped prevents this.

Redeploy so the new env vars take effect (Vercel usually offers a redeploy prompt after env changes).

## Step 5 — Register the webhook

From your local clone of the repo (so the same `TELEGRAM_BOT_TOKEN` / `TELEGRAM_WEBHOOK_SECRET` are on your shell):

```bash
# set env locally just for this command
export TELEGRAM_BOT_TOKEN=<token-from-step-1>
export TELEGRAM_WEBHOOK_SECRET=<secret-from-step-3>

npm run telegram:register -- --url https://my-dashclaw.vercel.app
```

Expected output:
```json
{
  "ok": true,
  "result": true,
  "description": "Webhook was set"
}
```

If you see `Webhook is currently registered at <other-url>. To replace, rerun with --force` — that means another deploy already owns the webhook. Either stop that deploy from owning it, or append `--force` to your command to overwrite.

## Step 6 — Smoke-test the round-trip

```bash
DASHCLAW_API_KEY=oc_live_xxx \
  npm run telegram:verify -- --base https://my-dashclaw.vercel.app
```

The script creates a synthetic high-risk approval and starts polling. Check your phone for a message marked **Full review required in DashClaw**. Tap **Review in DashClaw** and approve or deny the test request from the inbox. The script confirms the resulting status:
```
✅ round-trip succeeded in 2.3s — final status: running
```

The script auto-deletes the synthetic action when you exit, so no orphan rows pollute your dashboard.

The synthetic deploy tests delivery and the dashboard handoff. To test direct decisions, use an approval policy that holds a low-risk read-only shell request with full guard evidence, such as `Bash: pwd`. Use a requester whose DashClaw identity differs from the linked Telegram operator.

---

## Review and routing

Messages show the operation class, risk, target class, policy count, expiry, and a link to the inbox. The original command, goal, private paths, and other full evidence are available in DashClaw. Complex, sensitive, incomplete, irreversible, or high-risk requests require full review.

A linked admin can decide eligible low-risk requests from the direct message. DashClaw currently accepts fully recorded, bound shell evidence for `pwd`, `ls`, `ls -a`, and `ls -l`. Decisions use the linked DashClaw admin identity and record Telegram as the source. A requester cannot decide their own action.

The two buttons carry a one time token. Each works once, for one decision, and only in the chat it was sent to.

### Let Telegram answer any request

An admin can lift the limit for Telegram alone. Sign in to DashClaw, open **Integrations**, open the **Telegram** row under **Approval channels** and choose **Any request** under **Can answer**. DashClaw asks once more before it saves.

Telegram then receives the full text of every request, and you can approve any of them from the chat, whatever the risk. The linked admin becomes optional, but if one is set it must still be a current admin. Only a signed in admin can turn this on. An API key can only turn it off. [Approval channels](./approval-channels.md#any-request) explains what it exposes and allows.

### Routing

Admins can open **Integrations → Approval routing** to select which requests go to Telegram, to any other [approval channel](./approval-channels.md), to all of them, or to the inbox only. Rules match in order by agent ID, deployment environment, action category, risk band, and policy ID. The environment is the instance's Vercel environment or Node environment. Blank filters match any value. Unmatched requests and requests with an unavailable destination remain in the inbox.

By default, DashClaw sends to every channel that is set up for that organization. Saving custom routing also omits the goal and reason from machine approval webhook events. Event IDs, status, category, and risk still reach existing subscriptions. Organizations that use default routing keep the original webhook payload.

---

## Kill switch

To temporarily disable Telegram notifications without removing the env vars:
```
DASHCLAW_ALERTS_TELEGRAM=false
```
Approvals still work via the dashboard / CLI / PWA. Flip back to `true` (or remove the var) to re-enable.

---

## Troubleshooting

**Nothing happens when I tap a button.**
- Check Vercel logs for `/api/telegram/webhook` 401s. A 401 means `TELEGRAM_WEBHOOK_SECRET` on Vercel doesn't match what you registered with Telegram. Rerun Step 5.
- Confirm the configured organization and the linked DashClaw admin still match the account authorized to decide.
- Older messages and messages with incomplete evidence require review in the inbox. If another operator resolved the request first, DashClaw keeps the first outcome and clears the other buttons.
- The message arrived without **Approve** and **Deny**. Most requests do, because the channel answers safe requests only. See [Full review required](./approval-channels.md#the-message-says-full-review-required). The buttons also need `NEXTAUTH_SECRET` (16 characters or more), which signs their one time token. Set it and redeploy.
- Each button works once. If the tap says the button is no longer valid, or that it is from an older DashClaw version, answer in DashClaw. Approvals that were waiting during an upgrade have old buttons.
- If DashClaw fails while handling a tap, the button is not given back. The message then says "Nothing was recorded." Answer in DashClaw.
- "Full review required" after a tap means the request can no longer be answered here: the switch, the linked admin or the routing rules changed after the message was sent. Nothing was recorded.

**I don't receive any Telegram messages at all.**
- Confirm you messaged the bot at least once (Step 2). Telegram won't deliver until a conversation exists.
- Confirm `TELEGRAM_ADMIN_CHAT_ID` is set correctly. `getUpdates` only returns chats you've interacted with. It must be the positive number of your 1:1 chat. A group id starts with a minus sign, and nothing is sent to it.
- Confirm `TELEGRAM_APPROVER_ORG_ID` matches the request's organization and **Approval routing** selects Telegram.
- Confirm `DASHCLAW_ALERTS_TELEGRAM` is NOT set to `false`.
- Check Vercel logs for `[TelegramApprovals]` warnings — they indicate Telegram API errors.

**The verify script times out.**
- Your webhook registration didn't work — rerun Step 5 and confirm `"ok":true` in the response.
- OR you're using a group chat (see "Before you start" above). Use a direct chat with the bot.

**I need to rotate the bot token.**
1. Message BotFather, `/revoke`, pick your bot → get a new token.
2. Update `TELEGRAM_BOT_TOKEN` on Vercel, redeploy.
3. Rerun Step 5 (`--force` if needed).

**I need to rotate the webhook secret.**
1. Run `openssl rand -hex 32` for a new secret.
2. Update `TELEGRAM_WEBHOOK_SECRET` on Vercel, redeploy.
3. Rerun Step 5 with `--force`.

---

## Known limitations (v1)

- **Single configured direct chat per instance.** Agent-scoped routing selects when to use that chat.
- **Approvals only** — no block-notifications, no outcome pings, no daily digest. A durable approval gets one reminder.
- **One-tap deny with hardcoded reason** — no free-text "why?" prompt.
- **No retry if Telegram is down** — if the outbound `sendMessage` fails, the action stays `pending_approval` and the operator needs to check the dashboard to find it. Use `DASHCLAW_ALERTS_TELEGRAM=false` if you don't want to depend on this at all.

These are all on the v1.1 list.

---

## Reference

- Spec: `docs/superpowers/specs/2026-04-13-telegram-approval-bridge-design.md`
- Plan: `docs/superpowers/plans/2026-04-13-telegram-approval-bridge.md`
- Emitter: `app/lib/telegramApprovals.ts`
- Webhook: `app/api/telegram/webhook/route.ts`
- What may be answered here: `app/lib/approval-channels/policy.ts`
- Scripts: `scripts/telegram-register-webhook.mjs`, `scripts/telegram-verify-loop.mjs`
