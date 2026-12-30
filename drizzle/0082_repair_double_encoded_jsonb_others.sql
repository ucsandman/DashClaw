-- The rest of what 0081 started: every other jsonb column that was written
-- with JSON encoded twice when the app ran on postgres.js (any Postgres that
-- is not Neon). Those rows hold the JSON text as one jsonb string.
--
-- Decodes them in place. Idempotent: a decoded row no longer matches. A value
-- that does not decode to an object or an array is left exactly as it is, and
-- one bad row never stops the migration. A column that is missing, or is text
-- on an old install, is skipped. The app reads both shapes, so rows written by
-- an older instance after this ran keep working.
DO $$
DECLARE
  target record;
  r record;
  decoded jsonb;
BEGIN
  FOR target IN
    SELECT c.table_name, c.column_name
    FROM information_schema.columns c
    JOIN (VALUES
      ('calibration_proposal_decisions', 'representative'),
      ('hosted_trial_snapshots', 'mint_source_raw'),
      ('live_canary_runs', 'checks'),
      ('loosening_proposal_decisions', 'snapshot'),
      ('organizations', 'trial_mint_source_raw'),
      ('plan_authorization_steps', 'preview_reasons'),
      ('plan_deviations', 'declared'),
      ('plan_deviations', 'observed'),
      ('posture_snapshots', 'dimensions'),
      ('prompt_injection_scans', 'categories'),
      ('tightening_proposal_decisions', 'snapshot')
    ) AS affected(table_name, column_name)
      ON affected.table_name = c.table_name AND affected.column_name = c.column_name
    WHERE c.table_schema = current_schema() AND c.data_type = 'jsonb'
  LOOP
    FOR r IN EXECUTE format(
      'SELECT ctid AS row_id, %1$I AS stored FROM %2$I WHERE jsonb_typeof(%1$I) = ''string'' FOR UPDATE',
      target.column_name, target.table_name)
    LOOP
      BEGIN
        decoded := (r.stored #>> '{}')::jsonb;
        IF jsonb_typeof(decoded) IN ('object', 'array') THEN
          EXECUTE format('UPDATE %2$I SET %1$I = $1 WHERE ctid = $2', target.column_name, target.table_name)
            USING decoded, r.row_id;
        END IF;
      EXCEPTION WHEN data_exception THEN NULL;
      END;
    END LOOP;
  END LOOP;
END;
$$;
