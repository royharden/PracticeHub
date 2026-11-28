-- WP-048 rollback: removes only the telehealth schema; every other schema is preserved.
DROP TABLE IF EXISTS telehealth.reconciliation;
DROP TABLE IF EXISTS telehealth.emergency_guidance;
DROP TABLE IF EXISTS telehealth.modality_leg;
DROP TABLE IF EXISTS telehealth.media_event;
DROP TABLE IF EXISTS telehealth.visit_transition;
ALTER TABLE IF EXISTS telehealth.visit DROP CONSTRAINT IF EXISTS visit_latest_decision_fk;
DROP TABLE IF EXISTS telehealth.media_session;
DROP TABLE IF EXISTS telehealth.visit_decision;
DROP TABLE IF EXISTS telehealth.visit;
DROP FUNCTION IF EXISTS telehealth.guard_visit_update();
DROP FUNCTION IF EXISTS telehealth.assert_visit_invariants();
DROP FUNCTION IF EXISTS telehealth.guard_media_session_update();
DROP FUNCTION IF EXISTS telehealth.guard_emergency_guidance();
DROP FUNCTION IF EXISTS telehealth.visit_transition_allowed(text, text);
DROP SCHEMA IF EXISTS telehealth;
REVOKE module_telehealth FROM practicehub_app;
