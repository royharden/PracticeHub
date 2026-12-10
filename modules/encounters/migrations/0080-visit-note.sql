-- V1-04 VISIT. A visit and its notes (draft, signed, addenda). Synthetic only. Re-runnable.
-- The unapplied WP-062 sketch in ../sql/0042-encounters.sql is left as it is.
CREATE SCHEMA IF NOT EXISTS encounters;
DO $roles$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'module_encounters') THEN
    CREATE ROLE module_encounters NOLOGIN;
  END IF;
END $roles$;
GRANT module_encounters TO practicehub_app;
GRANT USAGE ON SCHEMA encounters TO module_encounters;

CREATE TABLE IF NOT EXISTS encounters.visit (
  tenant_id text NOT NULL REFERENCES platform_core.tenant (tenant_id),
  visit_id text NOT NULL CHECK (visit_id ~ '^visit-[a-f0-9]{24}$'),
  person_id text NOT NULL,
  assigned_clinician_ref text NOT NULL,
  -- The booked appointment the visit was opened from, when there is one. At most one visit each.
  appointment_id text,
  opened_at timestamptz NOT NULL,
  synthetic boolean NOT NULL CHECK (synthetic),
  PRIMARY KEY (tenant_id, visit_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS visit_one_per_appointment
  ON encounters.visit (tenant_id, appointment_id) WHERE appointment_id IS NOT NULL;

-- One row per note. An addendum is its own row; the note it amends is never rewritten.
CREATE TABLE IF NOT EXISTS encounters.visit_note (
  tenant_id text NOT NULL,
  note_id text NOT NULL,
  visit_id text NOT NULL,
  state text NOT NULL CHECK (state IN (
    'proposal-draft','approved-for-transmission','signed-in-authority',
    'amendment-pending','conflict','rejected'
  )),
  version integer NOT NULL CHECK (version >= 1),
  signed_base_version integer,
  soap_subjective text NOT NULL,
  soap_objective text NOT NULL,
  soap_assessment text NOT NULL,
  soap_plan text NOT NULL,
  author_ref text NOT NULL,
  amendment_reason text,
  attestation jsonb,
  events jsonb NOT NULL CHECK (jsonb_typeof(events) = 'array'),
  saved_at timestamptz NOT NULL,
  synthetic boolean NOT NULL CHECK (synthetic),
  PRIMARY KEY (tenant_id, note_id),
  FOREIGN KEY (tenant_id, visit_id) REFERENCES encounters.visit (tenant_id, visit_id),
  CHECK ((state = 'signed-in-authority') = (attestation IS NOT NULL))
);

ALTER TABLE encounters.visit ENABLE ROW LEVEL SECURITY;
ALTER TABLE encounters.visit FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON encounters.visit;
CREATE POLICY tenant_isolation ON encounters.visit
  USING (tenant_id = current_setting('practicehub.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('practicehub.tenant_id', true));

ALTER TABLE encounters.visit_note ENABLE ROW LEVEL SECURITY;
ALTER TABLE encounters.visit_note FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON encounters.visit_note;
CREATE POLICY tenant_isolation ON encounters.visit_note
  USING (tenant_id = current_setting('practicehub.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('practicehub.tenant_id', true));

-- UPDATE on visit is for the row lock that serialises writes to one visit. No DELETE anywhere.
GRANT SELECT, INSERT, UPDATE ON encounters.visit, encounters.visit_note TO module_encounters;
