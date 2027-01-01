-- 0084_action_records_recent_actions_index
--
-- Predictive risk reads the ten newest actions of one agent and action type
-- (app/lib/predictive-risk.ts assessRiskWithLLM):
--   WHERE org_id AND agent_id AND action_type ORDER BY created_at DESC LIMIT 10
-- No index carried created_at, so Postgres read and sorted that agent's whole
-- history of the type. With this index it reads the newest rows and stops.
-- Additive and idempotent. Writes to action_records wait while it builds.
CREATE INDEX IF NOT EXISTS "idx_action_records_org_agent_type_created" ON "action_records" ("org_id", "agent_id", "action_type", "created_at" DESC);
