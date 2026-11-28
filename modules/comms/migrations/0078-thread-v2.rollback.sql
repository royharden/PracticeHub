-- Rollback for WP-044 0078-thread-v2.sql. Idempotent. Drops only the v2
-- additions; WP-030 tables, rows and messages are preserved. Restoring the v1
-- channel CHECK is impossible while any non-sms v2 thread exists, so the guard
-- below refuses before anything is dropped, whether the file runs as one
-- message or statement by statement.
DO $guard$
BEGIN
  IF EXISTS (SELECT 1 FROM comms.thread WHERE channel <> 'sms') THEN
    RAISE EXCEPTION 'rollback refused: thread_channel_check requires sms-only threads, but non-sms v2 threads exist';
  END IF;
END
$guard$;

DROP TABLE IF EXISTS comms.provider_receipt;
DROP TABLE IF EXISTS comms.send_attempt;
DROP TABLE IF EXISTS comms.history_import_evidence;
DROP TABLE IF EXISTS comms.send_intent;
DROP FUNCTION IF EXISTS comms.send_intent_terminal_guard();

ALTER TABLE comms.thread
  DROP CONSTRAINT IF EXISTS thread_refs_v2,
  DROP CONSTRAINT IF EXISTS thread_match_v2,
  DROP CONSTRAINT IF EXISTS thread_history_evidence_v2,
  DROP CONSTRAINT IF EXISTS thread_authority_epoch_v2,
  DROP CONSTRAINT IF EXISTS thread_history_completeness_v2,
  DROP CONSTRAINT IF EXISTS thread_identity_posture_v2,
  DROP CONSTRAINT IF EXISTS thread_channel_v2,
  DROP CONSTRAINT IF EXISTS thread_channel_check,
  DROP COLUMN IF EXISTS history_evidence_ref,
  DROP COLUMN IF EXISTS history_completeness,
  DROP COLUMN IF EXISTS authority_epoch,
  DROP COLUMN IF EXISTS owning_address_ref,
  DROP COLUMN IF EXISTS proxy_authority_ref,
  DROP COLUMN IF EXISTS actor_ref,
  DROP COLUMN IF EXISTS subject_ref,
  DROP COLUMN IF EXISTS identity_posture,
  DROP COLUMN IF EXISTS endpoint_ref;
ALTER TABLE comms.thread ADD CONSTRAINT thread_channel_check CHECK (channel = 'sms');
