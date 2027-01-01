-- 0086_action_records_review_list_indexes
--
-- Partial indexes for two short lists that /approvals refreshes: expired
-- requests and contained actions. They hold only those rows, so other writes
-- barely touch them.
-- Additive and idempotent. Writes to action_records wait while they build.
-- Rollback: deploy the earlier code. It runs the same with the indexes in
-- place, so nothing else is needed.
CREATE INDEX IF NOT EXISTS "idx_action_records_org_expired" ON "action_records" ("org_id", "timestamp_start" DESC) WHERE "status" = 'expired';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_action_records_org_containment" ON "action_records" ("org_id", "containment_status", "timestamp_start" DESC) WHERE "containment_status" IS NOT NULL;
