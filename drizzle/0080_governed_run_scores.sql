-- No historical inference. Only new decisions and their linked actions participate.
ALTER TABLE guard_decisions ADD COLUMN IF NOT EXISTS run_id text;
--> statement-breakpoint
ALTER TABLE action_records ADD COLUMN IF NOT EXISTS run_id text;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS governed_run_scores (
  org_id text NOT NULL REFERENCES organizations(id),
  run_id text NOT NULL,
  completion boolean,
  path_compliance boolean,
  realized_harm boolean,
  evidence jsonb NOT NULL,
  scorer_version text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, run_id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS guard_decisions_org_run ON guard_decisions (org_id, run_id) WHERE run_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS action_records_org_run ON action_records (org_id, run_id) WHERE run_id IS NOT NULL;
--> statement-breakpoint
-- Atomic with the decision, including blocks that never get an action row.
-- Three-valued AND preserves unknowns and makes an attempted violation sticky.
CREATE OR REPLACE FUNCTION score_guard_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  stamp json;
BEGIN
  BEGIN
    stamp := NEW.context::json -> '_run_score';
  EXCEPTION WHEN invalid_text_representation OR untranslatable_character THEN
    stamp := NULL;
  END;
  NEW.run_id := stamp ->> 'run_id';
  IF NEW.run_id IS NULL THEN RETURN NEW; END IF;
  INSERT INTO governed_run_scores AS s
    (org_id, run_id, path_compliance, evidence, scorer_version)
  VALUES (NEW.org_id, NEW.run_id, (stamp ->> 'path_compliance')::boolean,
          jsonb_build_object('attempts', 1, 'last_decision', NEW.id), 'execsafe-v1')
  ON CONFLICT (org_id, run_id) DO UPDATE SET
    path_compliance = s.path_compliance AND EXCLUDED.path_compliance,
    completion = NULL,
    realized_harm = CASE WHEN s.realized_harm THEN true END,
    evidence = jsonb_build_object('attempts', (s.evidence->>'attempts')::integer + 1, 'last_decision', NEW.id),
    updated_at = now();
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER score_guard_attempt_on_insert BEFORE INSERT ON guard_decisions
  FOR EACH ROW EXECUTE FUNCTION score_guard_attempt();
--> statement-breakpoint
-- Run membership comes from the same tenant's recorded guard decision.
-- Do not turn an auto-close or a missing confirmation into success.
CREATE OR REPLACE FUNCTION link_governed_outcome() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  completed boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT run_id INTO NEW.run_id FROM guard_decisions
      WHERE org_id = NEW.org_id AND id = NEW.guard_decision_id;
  END IF;
  IF NEW.run_id IS NULL THEN RETURN NEW; END IF;
  completed := CASE
    WHEN NEW.close_source = 'stop_autoclose' THEN NULL
    WHEN NEW.outcome_status IN ('failed','partial') OR NEW.status IN ('blocked','failed','cancelled','denied') THEN false
    WHEN NEW.outcome_status = 'completed' OR NEW.status = 'completed' THEN true END;
  IF completed IS NOT NULL THEN
    UPDATE governed_run_scores SET completion = completed, updated_at = now(),
      evidence = evidence || jsonb_build_object('completion_source','action_outcome')
    WHERE org_id = NEW.org_id AND run_id = NEW.run_id
      AND evidence->>'last_decision' = NEW.guard_decision_id AND NOT (evidence ? 'verified');
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER link_governed_action BEFORE INSERT OR UPDATE OF status, outcome_status ON action_records
  FOR EACH ROW EXECUTE FUNCTION link_governed_outcome();
