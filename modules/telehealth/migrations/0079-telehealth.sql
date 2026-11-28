-- WP-048 telehealth visit orchestration (M12 / AUTH-017 / RAIL-006). Synthetic only.
-- Contract: docs/contracts/telehealth-api-v1.md. Owns the visit workflow projection
-- and its append-only evidence; never the appointment (WP-040), the location fact
-- (WP-011), the credential (provider roster), consent (WP-018), the signed encounter
-- (clinical owner) or the WorkItem (WP-022). Cross-row authorization is enforced
-- here, not only in application code: the visit lock + CAS row_version, the exact
-- transition table, and deferred invariants bound to trusted database time.
CREATE SCHEMA IF NOT EXISTS telehealth;
DO $roles$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'module_telehealth') THEN
    CREATE ROLE module_telehealth NOLOGIN;
  END IF;
END $roles$;
GRANT module_telehealth TO practicehub_app;
GRANT USAGE ON SCHEMA telehealth TO module_telehealth;

-- The exact visit state machine (mirrors src/types.ts visitTransitions; the unit
-- drift test parses both). Same-state rows are decision/reconciliation-only
-- updates and are never legal from a terminal state.
CREATE OR REPLACE FUNCTION telehealth.visit_transition_allowed(from_state text, to_state text)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $allowed$
  SELECT (from_state = to_state AND from_state NOT IN ('interrupted', 'failed', 'completed', 'cancelled'))
      OR (from_state, to_state) IN (VALUES
        ('planned', 'waiting-room'), ('planned', 'held-location'), ('planned', 'held-licensure'),
        ('planned', 'held-consent'), ('planned', 'ready'), ('planned', 'cancelled'),
        ('waiting-room', 'held-location'), ('waiting-room', 'held-licensure'), ('waiting-room', 'held-consent'),
        ('waiting-room', 'ready'), ('waiting-room', 'blocked'), ('waiting-room', 'cancelled'),
        ('held-location', 'held-licensure'), ('held-location', 'held-consent'), ('held-location', 'ready'),
        ('held-location', 'blocked'), ('held-location', 'emergency-only'), ('held-location', 'cancelled'),
        ('held-licensure', 'held-location'), ('held-licensure', 'held-consent'), ('held-licensure', 'ready'),
        ('held-licensure', 'blocked'), ('held-licensure', 'emergency-only'), ('held-licensure', 'cancelled'),
        ('held-consent', 'held-location'), ('held-consent', 'held-licensure'), ('held-consent', 'ready'),
        ('held-consent', 'blocked'), ('held-consent', 'emergency-only'), ('held-consent', 'cancelled'),
        ('ready', 'in-progress-video'), ('ready', 'in-progress-phone'), ('ready', 'held-location'),
        ('ready', 'held-licensure'), ('ready', 'held-consent'), ('ready', 'cancelled'),
        ('in-progress-video', 'in-progress-phone'), ('in-progress-video', 'paused-media-failure'),
        ('in-progress-video', 'paused-location-change'), ('in-progress-video', 'disposition-required'),
        ('in-progress-phone', 'in-progress-video'), ('in-progress-phone', 'paused-media-failure'),
        ('in-progress-phone', 'paused-location-change'), ('in-progress-phone', 'disposition-required'),
        ('paused-media-failure', 'in-progress-video'), ('paused-media-failure', 'in-progress-phone'),
        ('paused-media-failure', 'paused-location-change'), ('paused-media-failure', 'disposition-required'),
        ('paused-location-change', 'in-progress-video'), ('paused-location-change', 'in-progress-phone'),
        ('paused-location-change', 'handoff-pending'), ('paused-location-change', 'emergency-only'),
        ('blocked', 'planned'), ('blocked', 'emergency-only'), ('blocked', 'cancelled'),
        ('emergency-only', 'handoff-pending'),
        ('handoff-pending', 'interrupted'),
        ('disposition-required', 'completed'), ('disposition-required', 'failed'))
$allowed$;

CREATE TABLE IF NOT EXISTS telehealth.visit (
  tenant_id text NOT NULL REFERENCES platform_core.tenant (tenant_id),
  visit_id text NOT NULL CHECK (visit_id ~ '^[a-z0-9][a-z0-9-]{0,127}$'),
  patient_id text NOT NULL CHECK (patient_id ~ '^[a-z0-9][a-z0-9-]{0,127}$'),
  appointment_id text NOT NULL CHECK (appointment_id ~ '^[a-z0-9][a-z0-9-]{0,127}$'),
  provider_id text NOT NULL CHECK (provider_id ~ '^[a-z0-9][a-z0-9-]{0,127}$'),
  provider_state text CHECK (provider_state ~ '^[A-Z]{2}$'),
  service_id text NOT NULL CHECK (service_id ~ '^[a-z0-9][a-z0-9-]{0,127}$'),
  prescribing_requested boolean NOT NULL,
  appointment_version integer NOT NULL CHECK (appointment_version >= 0),
  scheduling_source_version integer NOT NULL CHECK (scheduling_source_version >= 0),
  location_reconfirmation_required boolean NOT NULL,
  state text NOT NULL CHECK (state IN ('planned', 'waiting-room', 'held-location', 'held-licensure',
    'held-consent', 'ready', 'in-progress-video', 'in-progress-phone', 'paused-media-failure',
    'paused-location-change', 'blocked', 'emergency-only', 'handoff-pending', 'disposition-required',
    'interrupted', 'failed', 'completed', 'cancelled')),
  modality text NOT NULL CHECK (modality IN ('none', 'video', 'phone')),
  media_generation integer NOT NULL CHECK (media_generation >= 0),
  latest_decision_id text,
  latest_decision_hash text CHECK (latest_decision_hash ~ '^[0-9a-f]{64}$'),
  disposition_ref text,
  leg_started_at timestamptz,
  leg_agreement_ref text,
  leg_approval_ref text,
  leg_contact_ref text,
  row_version integer NOT NULL CHECK (row_version >= 0),
  synthetic boolean NOT NULL CHECK (synthetic),
  PRIMARY KEY (tenant_id, visit_id),
  CHECK ((latest_decision_id IS NULL) = (latest_decision_hash IS NULL)),
  CHECK (state NOT IN ('completed', 'interrupted', 'failed') OR disposition_ref IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS telehealth.visit_decision (
  tenant_id text NOT NULL REFERENCES platform_core.tenant (tenant_id),
  decision_id text NOT NULL CHECK (decision_id ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  visit_id text NOT NULL,
  trigger text NOT NULL CHECK (trigger IN ('booking', 'visit-start', 'reschedule', 'modality-conversion',
    'location-change', 'rule-change', 'credential-change', 'prescribing-scope-change', 'evidence-correction')),
  outcome text NOT NULL CHECK (outcome IN ('permitted', 'blocked-location-unknown', 'blocked-location-conflict',
    'blocked-license-missing', 'blocked-license-expired', 'blocked-service-restriction',
    'blocked-prescribing-restriction', 'blocked-consent', 'blocked-policy-unresolved')),
  reasons jsonb NOT NULL CHECK (jsonb_typeof(reasons) = 'array'),
  provider_id text NOT NULL,
  service_id text NOT NULL,
  prescribing_requested boolean NOT NULL,
  provider_state text CHECK (provider_state ~ '^[A-Z]{2}$'),
  patient_state text CHECK (patient_state ~ '^[A-Z]{2}$'),
  booking_state text CHECK (booking_state ~ '^[A-Z]{2}$'),
  policy_as_of_date date NOT NULL,
  action_at timestamptz NOT NULL,
  valid_through timestamptz NOT NULL,
  current_resolution jsonb NOT NULL CHECK (jsonb_typeof(current_resolution) = 'object'),
  booking_resolution jsonb CHECK (booking_resolution IS NULL OR jsonb_typeof(booking_resolution) = 'object'),
  combined_obligations jsonb NOT NULL CHECK (jsonb_typeof(combined_obligations) = 'array'),
  accepted_capture_ids jsonb NOT NULL CHECK (jsonb_typeof(accepted_capture_ids) = 'array'),
  rejected_evidence jsonb NOT NULL CHECK (jsonb_typeof(rejected_evidence) = 'array'),
  licensure jsonb CHECK (licensure IS NULL OR jsonb_typeof(licensure) = 'object'),
  consent jsonb CHECK (consent IS NULL OR jsonb_typeof(consent) = 'object'),
  policy_interpretation_refs jsonb NOT NULL CHECK (jsonb_typeof(policy_interpretation_refs) = 'array'),
  override_ref text,
  input_hash text NOT NULL CHECK (input_hash ~ '^[0-9a-f]{64}$'),
  decision_hash text NOT NULL CHECK (decision_hash ~ '^[0-9a-f]{64}$'),
  synthetic boolean NOT NULL CHECK (synthetic),
  PRIMARY KEY (tenant_id, decision_id),
  UNIQUE (tenant_id, visit_id, decision_id, decision_hash),
  FOREIGN KEY (tenant_id, visit_id) REFERENCES telehealth.visit (tenant_id, visit_id),
  -- A permitted decision carries every evidence input and a live validity window.
  CHECK (outcome <> 'permitted' OR (patient_state IS NOT NULL AND licensure IS NOT NULL
    AND consent IS NOT NULL AND valid_through > action_at))
);

ALTER TABLE telehealth.visit DROP CONSTRAINT IF EXISTS visit_latest_decision_fk;
ALTER TABLE telehealth.visit ADD CONSTRAINT visit_latest_decision_fk
  FOREIGN KEY (tenant_id, visit_id, latest_decision_id, latest_decision_hash)
  REFERENCES telehealth.visit_decision (tenant_id, visit_id, decision_id, decision_hash)
  DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE IF NOT EXISTS telehealth.visit_transition (
  tenant_id text NOT NULL REFERENCES platform_core.tenant (tenant_id),
  visit_id text NOT NULL,
  sequence integer NOT NULL CHECK (sequence >= 1),
  from_state text,
  to_state text NOT NULL,
  cause text NOT NULL CHECK (cause ~ '^[a-z0-9][a-z0-9-]{0,127}$'),
  actor_ref text NOT NULL,
  decision_id text,
  evidence_refs jsonb NOT NULL CHECK (jsonb_typeof(evidence_refs) = 'array'),
  occurred_at timestamptz NOT NULL,
  synthetic boolean NOT NULL CHECK (synthetic),
  PRIMARY KEY (tenant_id, visit_id, sequence),
  FOREIGN KEY (tenant_id, visit_id) REFERENCES telehealth.visit (tenant_id, visit_id),
  FOREIGN KEY (tenant_id, decision_id) REFERENCES telehealth.visit_decision (tenant_id, decision_id),
  CHECK (from_state IS NULL OR telehealth.visit_transition_allowed(from_state, to_state))
);

CREATE TABLE IF NOT EXISTS telehealth.media_session (
  tenant_id text NOT NULL REFERENCES platform_core.tenant (tenant_id),
  visit_id text NOT NULL,
  generation integer NOT NULL CHECK (generation >= 1),
  media_session_id text NOT NULL CHECK (media_session_id ~ '^[a-z0-9][a-z0-9-]{0,127}$'),
  operation text NOT NULL CHECK (operation IN ('create-session', 'join-session')),
  idempotency_key text NOT NULL CHECK (idempotency_key ~ '^[a-z0-9][a-z0-9:._/-]{0,199}$'),
  input_hash text NOT NULL CHECK (input_hash ~ '^[0-9a-f]{64}$'),
  authority_epoch integer NOT NULL CHECK (authority_epoch >= 0),
  capability_version integer NOT NULL CHECK (capability_version >= 0),
  adapter_contract_id text NOT NULL,
  adapter_mode text NOT NULL CHECK (adapter_mode IN ('synthetic', 'real')),
  state text NOT NULL CHECK (state IN ('intent-recorded', 'active', 'rejected', 'reconciliation-required',
    'dropped', 'ended')),
  provider_session_ref text,
  provider_receipt_ref text,
  requested_at timestamptz NOT NULL,
  synthetic boolean NOT NULL CHECK (synthetic),
  PRIMARY KEY (tenant_id, visit_id, generation),
  UNIQUE (tenant_id, visit_id, idempotency_key),
  FOREIGN KEY (tenant_id, visit_id) REFERENCES telehealth.visit (tenant_id, visit_id)
);

CREATE TABLE IF NOT EXISTS telehealth.media_event (
  tenant_id text NOT NULL REFERENCES platform_core.tenant (tenant_id),
  provider_event_id text NOT NULL,
  visit_id text NOT NULL,
  generation integer NOT NULL,
  media_session_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('created', 'joined', 'left', 'dropped', 'ended', 'failed')),
  provider_event_version integer NOT NULL CHECK (provider_event_version >= 0),
  occurred_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL,
  receipt_ref text NOT NULL,
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  late boolean NOT NULL,
  advanced boolean NOT NULL,
  synthetic boolean NOT NULL CHECK (synthetic),
  PRIMARY KEY (tenant_id, provider_event_id),
  FOREIGN KEY (tenant_id, visit_id, generation)
    REFERENCES telehealth.media_session (tenant_id, visit_id, generation),
  -- Late/obsolete evidence can never be the advancing record (prep 4.5).
  CHECK (NOT (late AND advanced))
);

CREATE TABLE IF NOT EXISTS telehealth.modality_leg (
  tenant_id text NOT NULL REFERENCES platform_core.tenant (tenant_id),
  visit_id text NOT NULL,
  leg_id text NOT NULL CHECK (leg_id ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  modality text NOT NULL CHECK (modality IN ('video', 'phone', 'in-person-attempt')),
  media_generation integer,
  started_at timestamptz NOT NULL,
  ended_at timestamptz NOT NULL,
  patient_agreement_ref text NOT NULL,
  clinician_approval_ref text,
  verified_contact_ref text,
  end_reason text NOT NULL,
  synthetic boolean NOT NULL CHECK (synthetic),
  PRIMARY KEY (tenant_id, leg_id),
  FOREIGN KEY (tenant_id, visit_id) REFERENCES telehealth.visit (tenant_id, visit_id),
  CHECK (ended_at >= started_at),
  -- Phone care only over a verified endpoint ref, never a raw number (prep 4.6).
  CHECK (modality <> 'phone' OR verified_contact_ref IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS telehealth.emergency_guidance (
  tenant_id text NOT NULL REFERENCES platform_core.tenant (tenant_id),
  guidance_id text NOT NULL CHECK (guidance_id ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  visit_id text NOT NULL,
  provider_id text NOT NULL,
  patient_id text NOT NULL,
  service_id text NOT NULL,
  blocked_decision_id text NOT NULL,
  reason_category text NOT NULL CHECK (reason_category IN ('patient-reported-emergency',
    'clinician-observed-emergency', 'no-licensed-provider-safety-pathway')),
  reason_evidence_ref text NOT NULL CHECK (reason_evidence_ref ~ '^[a-z0-9][a-z0-9:._/-]{0,199}$'),
  actions jsonb NOT NULL CHECK (jsonb_typeof(actions) = 'array' AND jsonb_array_length(actions) > 0
    AND actions <@ '["give-immediate-safety-guidance", "direct-911", "direct-local-emergency-department", "direct-urgent-care", "remain-connected-until-handoff"]'::jsonb),
  actor_ref text NOT NULL,
  started_at timestamptz NOT NULL,
  safety_work_item_ref text NOT NULL,
  compliance_work_item_ref text NOT NULL,
  repeated_use_flagged boolean NOT NULL,
  synthetic boolean NOT NULL CHECK (synthetic),
  PRIMARY KEY (tenant_id, guidance_id),
  FOREIGN KEY (tenant_id, visit_id) REFERENCES telehealth.visit (tenant_id, visit_id),
  FOREIGN KEY (tenant_id, blocked_decision_id) REFERENCES telehealth.visit_decision (tenant_id, decision_id)
);

CREATE TABLE IF NOT EXISTS telehealth.reconciliation (
  tenant_id text NOT NULL REFERENCES platform_core.tenant (tenant_id),
  visit_id text NOT NULL,
  effect_identity text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('media-unknown-outcome', 'media-late-callback',
    'scheduling-replacement-unknown')),
  state text NOT NULL CHECK (state IN ('open', 'resolved-landed', 'resolved-not-landed', 'still-unknown')),
  attempts integer NOT NULL CHECK (attempts >= 1),
  receipt_ref text,
  synthetic boolean NOT NULL CHECK (synthetic),
  PRIMARY KEY (tenant_id, effect_identity),
  FOREIGN KEY (tenant_id, visit_id) REFERENCES telehealth.visit (tenant_id, visit_id)
);

-- Row guard: terminal immutability, identity, CAS version, exact transition
-- table, monotonic media generation; provider/appointment change only on the
-- licensed reroute back to planned with the decision cleared.
CREATE OR REPLACE FUNCTION telehealth.guard_visit_update() RETURNS trigger
LANGUAGE plpgsql AS $guard$
BEGIN
  IF OLD.state IN ('interrupted', 'failed', 'completed', 'cancelled') THEN
    RAISE EXCEPTION 'terminal_visit_is_immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.visit_id IS DISTINCT FROM OLD.visit_id
     OR NEW.patient_id IS DISTINCT FROM OLD.patient_id OR NEW.service_id IS DISTINCT FROM OLD.service_id
     OR NEW.synthetic IS DISTINCT FROM OLD.synthetic THEN
    RAISE EXCEPTION 'visit_identity_is_immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW.row_version <> OLD.row_version + 1 THEN
    RAISE EXCEPTION 'visit_row_version_must_advance_by_one' USING ERRCODE = '23514';
  END IF;
  IF NOT telehealth.visit_transition_allowed(OLD.state, NEW.state) THEN
    RAISE EXCEPTION 'illegal_visit_transition % -> %', OLD.state, NEW.state USING ERRCODE = '23514';
  END IF;
  IF NEW.media_generation < OLD.media_generation THEN
    RAISE EXCEPTION 'media_generation_is_monotonic' USING ERRCODE = '23514';
  END IF;
  IF (NEW.provider_id IS DISTINCT FROM OLD.provider_id OR NEW.provider_state IS DISTINCT FROM OLD.provider_state
      OR NEW.appointment_id IS DISTINCT FROM OLD.appointment_id)
     AND NOT (OLD.state = 'blocked' AND NEW.state = 'planned' AND NEW.latest_decision_id IS NULL) THEN
    RAISE EXCEPTION 'provider_or_appointment_change_only_on_licensed_reroute' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$guard$;
DROP TRIGGER IF EXISTS guard_visit_update ON telehealth.visit;
CREATE TRIGGER guard_visit_update BEFORE UPDATE ON telehealth.visit
FOR EACH ROW EXECUTE FUNCTION telehealth.guard_visit_update();

-- Deferred cross-row invariants, checked at COMMIT against trusted DB time:
-- live standard care needs the visit's own bound, permitted, non-booking,
-- same-provider/service decision whose evidence is still valid, and live video
-- an active media generation; emergency-only needs carve-out guidance recorded
-- against a BLOCKED decision.
CREATE OR REPLACE FUNCTION telehealth.assert_visit_invariants() RETURNS trigger
LANGUAGE plpgsql AS $invariants$
DECLARE
  bound telehealth.visit_decision%ROWTYPE;
BEGIN
  IF NEW.state IN ('in-progress-video', 'in-progress-phone') THEN
    SELECT * INTO bound FROM telehealth.visit_decision d
     WHERE d.tenant_id = NEW.tenant_id AND d.visit_id = NEW.visit_id
       AND d.decision_id = NEW.latest_decision_id AND d.decision_hash = NEW.latest_decision_hash;
    IF NOT FOUND OR bound.outcome <> 'permitted' OR bound.trigger = 'booking'
       OR bound.provider_id <> NEW.provider_id OR bound.service_id <> NEW.service_id THEN
      RAISE EXCEPTION 'standard_care_requires_bound_permitted_decision' USING ERRCODE = '23514';
    END IF;
    IF bound.valid_through <= now() THEN
      RAISE EXCEPTION 'standard_care_decision_expired' USING ERRCODE = '23514';
    END IF;
    IF NEW.state = 'in-progress-video' AND NOT EXISTS (
      SELECT 1 FROM telehealth.media_session s
       WHERE s.tenant_id = NEW.tenant_id AND s.visit_id = NEW.visit_id
         AND s.generation = NEW.media_generation AND s.state = 'active'
    ) THEN
      RAISE EXCEPTION 'video_care_requires_active_generation' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW.state = 'emergency-only' AND NOT EXISTS (
    SELECT 1 FROM telehealth.emergency_guidance g
      JOIN telehealth.visit_decision d
        ON d.tenant_id = g.tenant_id AND d.decision_id = g.blocked_decision_id
     WHERE g.tenant_id = NEW.tenant_id AND g.visit_id = NEW.visit_id AND d.outcome <> 'permitted'
  ) THEN
    RAISE EXCEPTION 'emergency_only_requires_blocked_decision_guidance' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$invariants$;
DROP TRIGGER IF EXISTS assert_visit_invariants ON telehealth.visit;
CREATE CONSTRAINT TRIGGER assert_visit_invariants
AFTER INSERT OR UPDATE ON telehealth.visit
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION telehealth.assert_visit_invariants();

-- Media sessions: identity and intent are immutable; state only moves forward
-- (no revival of a rejected/ended generation).
CREATE OR REPLACE FUNCTION telehealth.guard_media_session_update() RETURNS trigger
LANGUAGE plpgsql AS $media$
BEGIN
  IF (NEW.tenant_id, NEW.visit_id, NEW.generation, NEW.media_session_id, NEW.operation, NEW.idempotency_key,
      NEW.input_hash, NEW.authority_epoch, NEW.capability_version, NEW.adapter_contract_id, NEW.adapter_mode,
      NEW.requested_at, NEW.synthetic)
     IS DISTINCT FROM
     (OLD.tenant_id, OLD.visit_id, OLD.generation, OLD.media_session_id, OLD.operation, OLD.idempotency_key,
      OLD.input_hash, OLD.authority_epoch, OLD.capability_version, OLD.adapter_contract_id, OLD.adapter_mode,
      OLD.requested_at, OLD.synthetic) THEN
    RAISE EXCEPTION 'media_session_intent_is_immutable' USING ERRCODE = '23514';
  END IF;
  IF NOT ((OLD.state = 'intent-recorded' AND NEW.state IN ('active', 'rejected', 'reconciliation-required'))
       OR (OLD.state = 'reconciliation-required' AND NEW.state IN ('active', 'rejected', 'reconciliation-required'))
       OR (OLD.state = 'active' AND NEW.state IN ('active', 'dropped', 'ended'))
       OR (OLD.state = 'dropped' AND NEW.state = 'ended')) THEN
    RAISE EXCEPTION 'illegal_media_session_transition % -> %', OLD.state, NEW.state USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$media$;
DROP TRIGGER IF EXISTS guard_media_session_update ON telehealth.media_session;
CREATE TRIGGER guard_media_session_update BEFORE UPDATE ON telehealth.media_session
FOR EACH ROW EXECUTE FUNCTION telehealth.guard_media_session_update();

-- The carve-out is only ever recorded against this visit's BLOCKED decision.
CREATE OR REPLACE FUNCTION telehealth.guard_emergency_guidance() RETURNS trigger
LANGUAGE plpgsql AS $emergency$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM telehealth.visit_decision d
     WHERE d.tenant_id = NEW.tenant_id AND d.decision_id = NEW.blocked_decision_id
       AND d.visit_id = NEW.visit_id AND d.outcome <> 'permitted'
  ) THEN
    RAISE EXCEPTION 'emergency_guidance_requires_blocked_decision' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$emergency$;
DROP TRIGGER IF EXISTS guard_emergency_guidance ON telehealth.emergency_guidance;
CREATE TRIGGER guard_emergency_guidance BEFORE INSERT ON telehealth.emergency_guidance
FOR EACH ROW EXECUTE FUNCTION telehealth.guard_emergency_guidance();

GRANT SELECT, INSERT, UPDATE ON telehealth.visit, telehealth.media_session, telehealth.reconciliation
  TO module_telehealth;
GRANT SELECT, INSERT ON telehealth.visit_decision, telehealth.visit_transition, telehealth.media_event,
  telehealth.modality_leg, telehealth.emergency_guidance TO module_telehealth;
REVOKE UPDATE, DELETE ON telehealth.visit_decision, telehealth.visit_transition, telehealth.media_event,
  telehealth.modality_leg, telehealth.emergency_guidance FROM module_telehealth;
REVOKE DELETE ON telehealth.visit, telehealth.media_session, telehealth.reconciliation FROM module_telehealth;

-- rls:generated:begin
-- Generated by @practicehub/platform-core generateRlsDdl/generateRlsCoverageGuard.
-- Regenerate via renderRlsMigrationSection; the drift test fails on divergence.
ALTER TABLE telehealth.emergency_guidance ENABLE ROW LEVEL SECURITY;
ALTER TABLE telehealth.emergency_guidance FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON telehealth.emergency_guidance;
CREATE POLICY tenant_isolation ON telehealth.emergency_guidance
  USING (tenant_id = current_setting('practicehub.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('practicehub.tenant_id', true));

ALTER TABLE telehealth.media_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE telehealth.media_event FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON telehealth.media_event;
CREATE POLICY tenant_isolation ON telehealth.media_event
  USING (tenant_id = current_setting('practicehub.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('practicehub.tenant_id', true));

ALTER TABLE telehealth.media_session ENABLE ROW LEVEL SECURITY;
ALTER TABLE telehealth.media_session FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON telehealth.media_session;
CREATE POLICY tenant_isolation ON telehealth.media_session
  USING (tenant_id = current_setting('practicehub.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('practicehub.tenant_id', true));

ALTER TABLE telehealth.modality_leg ENABLE ROW LEVEL SECURITY;
ALTER TABLE telehealth.modality_leg FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON telehealth.modality_leg;
CREATE POLICY tenant_isolation ON telehealth.modality_leg
  USING (tenant_id = current_setting('practicehub.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('practicehub.tenant_id', true));

ALTER TABLE telehealth.reconciliation ENABLE ROW LEVEL SECURITY;
ALTER TABLE telehealth.reconciliation FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON telehealth.reconciliation;
CREATE POLICY tenant_isolation ON telehealth.reconciliation
  USING (tenant_id = current_setting('practicehub.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('practicehub.tenant_id', true));

ALTER TABLE telehealth.visit ENABLE ROW LEVEL SECURITY;
ALTER TABLE telehealth.visit FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON telehealth.visit;
CREATE POLICY tenant_isolation ON telehealth.visit
  USING (tenant_id = current_setting('practicehub.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('practicehub.tenant_id', true));

ALTER TABLE telehealth.visit_decision ENABLE ROW LEVEL SECURITY;
ALTER TABLE telehealth.visit_decision FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON telehealth.visit_decision;
CREATE POLICY tenant_isolation ON telehealth.visit_decision
  USING (tenant_id = current_setting('practicehub.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('practicehub.tenant_id', true));

ALTER TABLE telehealth.visit_transition ENABLE ROW LEVEL SECURITY;
ALTER TABLE telehealth.visit_transition FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON telehealth.visit_transition;
CREATE POLICY tenant_isolation ON telehealth.visit_transition
  USING (tenant_id = current_setting('practicehub.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('practicehub.tenant_id', true));

DO $coverage$
DECLARE
  offender text;
BEGIN
  SELECT string_agg(c.relname, ', ' ORDER BY c.relname)
    INTO offender
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'telehealth'
     AND c.relkind = 'r'
     AND (NOT c.relrowsecurity
          OR NOT c.relforcerowsecurity
          OR c.relname NOT IN ('emergency_guidance', 'media_event', 'media_session', 'modality_leg', 'reconciliation', 'visit', 'visit_decision', 'visit_transition'));
  IF offender IS NOT NULL THEN
    RAISE EXCEPTION 'rls coverage failure in schema telehealth: %', offender;
  END IF;
END
$coverage$;
-- rls:generated:end
