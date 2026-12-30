-- Up to 5.42.0, two jsonb columns were written with JSON encoded twice when
-- the app ran on postgres.js (any Postgres that is not Neon). The row then
-- holds the JSON text as one jsonb string instead of the object:
--   guard_calibration_state.state
--   action_records.outcome_progress
-- Recording a spawned agent on such a progress value made it an array,
-- [text, {"spawned_agent_uuid": ...}, ...], because jsonb string || object
-- builds an array.
--
-- This decodes those rows in place. It is idempotent: a decoded row no longer
-- matches. A value that does not decode to an object or an array (a plain
-- progress text, for example) is left exactly as it is, and one bad row never
-- stops the migration. The app reads both shapes, so rows written by an older
-- instance after this ran keep working.
DO $$
DECLARE
  r record;
  decoded jsonb;
BEGIN
  FOR r IN SELECT org_id, state FROM guard_calibration_state WHERE jsonb_typeof(state) = 'string' LOOP
    BEGIN
      decoded := (r.state #>> '{}')::jsonb;
      IF jsonb_typeof(decoded) = 'object' THEN
        UPDATE guard_calibration_state SET state = decoded WHERE org_id = r.org_id AND state = r.state;
      END IF;
    EXCEPTION WHEN data_exception THEN NULL;
    END;
  END LOOP;
END;
$$;
--> statement-breakpoint
DO $$
DECLARE
  r record;
  decoded jsonb;
  stamp jsonb;
BEGIN
  FOR r IN SELECT id AS row_id, outcome_progress AS stored FROM action_records WHERE jsonb_typeof(outcome_progress) = 'string' LOOP
    BEGIN
      decoded := (r.stored #>> '{}')::jsonb;
      IF jsonb_typeof(decoded) IN ('object', 'array') THEN
        UPDATE action_records SET outcome_progress = decoded WHERE id = r.row_id AND outcome_progress = r.stored;
      END IF;
    EXCEPTION WHEN data_exception THEN NULL;
    END;
  END LOOP;

  FOR r IN SELECT id AS row_id, outcome_progress AS stored FROM action_records
    WHERE jsonb_typeof(outcome_progress) = 'array'
      AND jsonb_typeof(outcome_progress -> 0) = 'string'
      AND jsonb_typeof(outcome_progress -> 1) = 'object'
  LOOP
    BEGIN
      decoded := (r.stored ->> 0)::jsonb;
      IF jsonb_typeof(decoded) = 'object' AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(r.stored - 0) AS item(value)
        WHERE jsonb_typeof(item.value) <> 'object'
          OR NOT item.value ? 'spawned_agent_uuid'
          OR item.value - 'spawned_agent_uuid' <> '{}'::jsonb
      ) THEN
        FOR stamp IN SELECT value FROM jsonb_array_elements(r.stored - 0) LOOP
          decoded := decoded || stamp;
        END LOOP;
        UPDATE action_records SET outcome_progress = decoded WHERE id = r.row_id AND outcome_progress = r.stored;
      END IF;
    EXCEPTION WHEN data_exception THEN NULL;
    END;
  END LOOP;
END;
$$;
