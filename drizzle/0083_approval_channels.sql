-- Approval channels (Slack, Teams, email, SMS, PagerDuty) and phone web push.
-- Additive only (CREATE TABLE / INDEX IF NOT EXISTS): idempotent re-runs no-op.

-- The stored half of a signed approval link and of a typed reply code. A row is
-- what makes either single-use: consumed_at is set atomically when the decision
-- lands, and every live row for an action is superseded once it is resolved.
CREATE TABLE IF NOT EXISTS "approval_channel_tokens" (
  "id" TEXT PRIMARY KEY,
  "org_id" TEXT NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "action_id" TEXT NOT NULL,
  "channel" TEXT NOT NULL,              -- 'email' | 'sms' | 'pagerduty' | 'teams' | ...
  "recipient" TEXT,                     -- address / phone / user the token was issued to
  "token_hash" TEXT UNIQUE,             -- sha256 of the signed link token (NULL for code-only rows)
  "reply_code" TEXT,                    -- short code a person types back (SMS, PagerDuty note)
  "expires_at" TIMESTAMPTZ NOT NULL,
  "consumed_at" TIMESTAMPTZ,
  "consumed_decision" TEXT,             -- 'allow' | 'deny' | 'superseded'
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_approval_channel_tokens_action" ON "approval_channel_tokens" ("org_id", "action_id");
--> statement-breakpoint
-- A reply code names exactly one live approval per org and channel.
CREATE UNIQUE INDEX IF NOT EXISTS "uq_approval_channel_tokens_live_code"
  ON "approval_channel_tokens" ("org_id", "channel", "reply_code")
  WHERE "consumed_at" IS NULL AND "reply_code" IS NOT NULL;
--> statement-breakpoint

-- Web Push subscriptions for the phone approval app (/approve). One row per
-- browser installation; removed when the push service reports it gone.
CREATE TABLE IF NOT EXISTS "push_subscriptions" (
  "id" TEXT PRIMARY KEY,
  "org_id" TEXT NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "user_id" TEXT NOT NULL,
  "endpoint" TEXT NOT NULL UNIQUE,
  "p256dh" TEXT NOT NULL,
  "auth" TEXT NOT NULL,
  "user_agent" TEXT,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "last_success_at" TIMESTAMPTZ,
  "last_failure_at" TIMESTAMPTZ,
  "failure_count" INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_push_subscriptions_org" ON "push_subscriptions" ("org_id");
