-- WP-044 additive Thread API v2 (provisional; synthetic/local data only).
-- Idempotent: every statement is safe to re-apply. WP-030 v1 rows keep their
-- meaning. Rollback: 0078-thread-v2.rollback.sql (drops only these additions).

ALTER TABLE comms.thread
  ADD COLUMN IF NOT EXISTS endpoint_ref text,
  ADD COLUMN IF NOT EXISTS identity_posture text NOT NULL DEFAULT 'matched',
  ADD COLUMN IF NOT EXISTS subject_ref text,
  ADD COLUMN IF NOT EXISTS actor_ref text,
  ADD COLUMN IF NOT EXISTS proxy_authority_ref text,
  ADD COLUMN IF NOT EXISTS owning_address_ref text,
  ADD COLUMN IF NOT EXISTS authority_epoch integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS history_completeness text NOT NULL DEFAULT 'complete',
  ADD COLUMN IF NOT EXISTS history_evidence_ref text;

-- A v1 thread with no matched person is an unmatched intake, never 'matched'.
UPDATE comms.thread SET identity_posture = 'unmatched'
 WHERE person_ref IS NULL AND identity_posture = 'matched';

ALTER TABLE comms.thread
  DROP CONSTRAINT IF EXISTS thread_channel_check,
  DROP CONSTRAINT IF EXISTS thread_channel_v2,
  DROP CONSTRAINT IF EXISTS thread_identity_posture_v2,
  DROP CONSTRAINT IF EXISTS thread_history_completeness_v2,
  DROP CONSTRAINT IF EXISTS thread_authority_epoch_v2,
  DROP CONSTRAINT IF EXISTS thread_history_evidence_v2,
  DROP CONSTRAINT IF EXISTS thread_match_v2,
  DROP CONSTRAINT IF EXISTS thread_refs_v2;
ALTER TABLE comms.thread
  ADD CONSTRAINT thread_channel_v2
    CHECK (channel IN ('sms', 'secure_portal', 'email_notification', 'webchat')),
  ADD CONSTRAINT thread_identity_posture_v2
    CHECK (identity_posture IN ('matched', 'unmatched', 'disputed', 'reverification-required')),
  ADD CONSTRAINT thread_history_completeness_v2
    CHECK (history_completeness IN ('complete', 'partial', 'unknown')),
  ADD CONSTRAINT thread_authority_epoch_v2 CHECK (authority_epoch > 0),
  ADD CONSTRAINT thread_history_evidence_v2
    CHECK (history_completeness = 'complete' OR history_evidence_ref IS NOT NULL),
  ADD CONSTRAINT thread_match_v2
    CHECK (identity_posture <> 'matched' OR person_ref IS NOT NULL),
  ADD CONSTRAINT thread_refs_v2 CHECK (
    (endpoint_ref IS NULL OR endpoint_ref ~ '^[a-z0-9][a-z0-9:._/-]{0,199}$')
    AND (subject_ref IS NULL OR subject_ref ~ '^[a-z0-9][a-z0-9:._/-]{0,199}$')
    AND (actor_ref IS NULL OR actor_ref ~ '^[a-z0-9][a-z0-9:._/-]{0,199}$')
    AND (proxy_authority_ref IS NULL OR proxy_authority_ref ~ '^[a-z0-9][a-z0-9:._/-]{0,199}$')
    AND (owning_address_ref IS NULL OR owning_address_ref ~ '^[a-z0-9][a-z0-9:._/-]{0,199}$')
    AND (history_evidence_ref IS NULL OR history_evidence_ref ~ '^[a-z0-9][a-z0-9:._/-]{0,199}$')
  );

-- The immutable send intent, persisted before any external effect.
CREATE TABLE IF NOT EXISTS comms.send_intent (
  tenant_id text NOT NULL REFERENCES platform_core.tenant (tenant_id),
  idempotency_key text NOT NULL CHECK (idempotency_key <> '' AND length(idempotency_key) <= 200),
  thread_id text NOT NULL,
  message_id text NOT NULL CHECK (message_id ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  intent_seq bigint NOT NULL CHECK (intent_seq > 0),
  person_ref text CHECK (person_ref IS NULL OR person_ref ~ '^[a-z0-9][a-z0-9:._/-]{0,199}$'),
  endpoint_ref text NOT NULL CHECK (endpoint_ref ~ '^[a-z0-9][a-z0-9:._/-]{0,199}$'),
  channel text NOT NULL CHECK (channel IN ('sms', 'secure_portal', 'email_notification', 'webchat')),
  purpose text NOT NULL CHECK (purpose IN ('treatment', 'payment', 'operations', 'marketing')),
  urgency text NOT NULL CHECK (urgency IN ('routine', 'urgent')),
  payload_ref text NOT NULL CHECK (payload_ref ~ '^[a-z0-9][a-z0-9:._/-]{0,199}$'),
  template_ref text NOT NULL CHECK (template_ref ~ '^[a-z0-9][a-z0-9:._/-]{0,199}$'),
  template_version text NOT NULL CHECK (template_version <> ''),
  owning_address_ref text NOT NULL CHECK (owning_address_ref ~ '^[a-z0-9][a-z0-9:._/-]{0,199}$'),
  authority_epoch integer NOT NULL CHECK (authority_epoch > 0),
  requested_at timestamptz NOT NULL,
  expires_at timestamptz,
  intent_hash text NOT NULL CHECK (intent_hash ~ '^[0-9a-f]{64}$'),
  state text NOT NULL CHECK (
    state IN ('prepared', 'deferred', 'blocked', 'attempting', 'reconciling', 'landed', 'failed', 'cancelled')
  ),
  state_reason text NOT NULL DEFAULT '',
  synthetic boolean NOT NULL CHECK (synthetic),
  PRIMARY KEY (tenant_id, idempotency_key),
  UNIQUE (tenant_id, message_id),
  UNIQUE (tenant_id, intent_seq),
  FOREIGN KEY (tenant_id, thread_id) REFERENCES comms.thread (tenant_id, thread_id),
  CHECK (expires_at IS NULL OR expires_at >= requested_at)
);

-- Landed and cancelled intents are terminal: a restart can never reopen them.
CREATE OR REPLACE FUNCTION comms.send_intent_terminal_guard() RETURNS trigger
  LANGUAGE plpgsql AS $guard$
BEGIN
  IF OLD.state IN ('landed', 'cancelled') AND NEW.state <> OLD.state THEN
    RAISE EXCEPTION 'send intent % is terminal (%)', OLD.idempotency_key, OLD.state;
  END IF;
  RETURN NEW;
END
$guard$;
DROP TRIGGER IF EXISTS send_intent_terminal_guard ON comms.send_intent;
CREATE TRIGGER send_intent_terminal_guard BEFORE UPDATE ON comms.send_intent
  FOR EACH ROW EXECUTE FUNCTION comms.send_intent_terminal_guard();

-- One row per external effect attempt, correlated to its intent.
CREATE TABLE IF NOT EXISTS comms.send_attempt (
  tenant_id text NOT NULL,
  idempotency_key text NOT NULL,
  attempt_id text NOT NULL CHECK (attempt_id <> '' AND length(attempt_id) <= 400),
  rail_id text NOT NULL CHECK (rail_id IN ('RAIL-003', 'RAIL-004', 'RAIL-009')),
  provider_contract_version text NOT NULL CHECK (provider_contract_version <> ''),
  provider_status text NOT NULL CHECK (
    provider_status IN ('accepted', 'deduplicated', 'throttled', 'rejected', 'uncertain',
                        'unauthorized', 'conflict', 'unavailable', 'malformed')
  ),
  effect_key text NOT NULL CHECK (effect_key <> ''),
  receipt_ref text,
  effect_state text NOT NULL CHECK (effect_state IN ('unknown', 'partial', 'landed', 'not-landed')),
  requires_reconciliation boolean NOT NULL,
  retry_after_seconds integer CHECK (retry_after_seconds IS NULL OR retry_after_seconds >= 0),
  occurred_at timestamptz NOT NULL,
  synthetic boolean NOT NULL CHECK (synthetic),
  PRIMARY KEY (tenant_id, attempt_id),
  UNIQUE (tenant_id, rail_id, effect_key),
  UNIQUE (tenant_id, attempt_id, rail_id, effect_key),
  FOREIGN KEY (tenant_id, idempotency_key) REFERENCES comms.send_intent (tenant_id, idempotency_key),
  CHECK (effect_state NOT IN ('unknown', 'partial') OR requires_reconciliation)
);

-- Provider receipts, each bound to exactly one attempt effect.
CREATE TABLE IF NOT EXISTS comms.provider_receipt (
  tenant_id text NOT NULL,
  rail_id text NOT NULL CHECK (rail_id IN ('RAIL-003', 'RAIL-004', 'RAIL-009')),
  receipt_event_key text NOT NULL CHECK (receipt_event_key <> '' AND length(receipt_event_key) <= 400),
  attempt_id text NOT NULL,
  effect_key text NOT NULL CHECK (effect_key <> ''),
  outcome text NOT NULL CHECK (
    outcome IN ('delivered', 'failed', 'undeliverable', 'bounced', 'complained', 'stop')
  ),
  observed_at timestamptz NOT NULL,
  provider_seq bigint,
  synthetic boolean NOT NULL CHECK (synthetic),
  PRIMARY KEY (tenant_id, rail_id, receipt_event_key),
  -- A receipt binds to the exact rail and effect of its attempt, in the database.
  FOREIGN KEY (tenant_id, attempt_id, rail_id, effect_key)
    REFERENCES comms.send_attempt (tenant_id, attempt_id, rail_id, effect_key)
);

-- Imported history is a labelled shell; partial/unknown always carries evidence.
CREATE TABLE IF NOT EXISTS comms.history_import_evidence (
  tenant_id text NOT NULL,
  thread_id text NOT NULL,
  import_batch_ref text NOT NULL CHECK (import_batch_ref ~ '^[a-z0-9][a-z0-9:._/-]{0,199}$'),
  source_system text NOT NULL CHECK (source_system ~ '^[a-z0-9][a-z0-9:._/-]{0,63}$'),
  completeness text NOT NULL CHECK (completeness IN ('complete', 'partial', 'unknown')),
  evidence_ref text NOT NULL CHECK (evidence_ref ~ '^[a-z0-9][a-z0-9:._/-]{0,199}$'),
  imported_at timestamptz NOT NULL,
  synthetic boolean NOT NULL CHECK (synthetic),
  PRIMARY KEY (tenant_id, thread_id, import_batch_ref),
  FOREIGN KEY (tenant_id, thread_id) REFERENCES comms.thread (tenant_id, thread_id)
);

GRANT SELECT, INSERT ON comms.send_intent, comms.send_attempt, comms.provider_receipt,
  comms.history_import_evidence TO module_comms;
REVOKE UPDATE, DELETE ON comms.send_intent, comms.send_attempt, comms.provider_receipt,
  comms.history_import_evidence FROM module_comms;
-- Only the lifecycle columns of an intent move; its payload is immutable.
GRANT UPDATE (state, state_reason) ON comms.send_intent TO module_comms;

ALTER TABLE comms.send_intent ENABLE ROW LEVEL SECURITY;
ALTER TABLE comms.send_intent FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON comms.send_intent;
CREATE POLICY tenant_isolation ON comms.send_intent
  USING (tenant_id = current_setting('practicehub.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('practicehub.tenant_id', true));

ALTER TABLE comms.send_attempt ENABLE ROW LEVEL SECURITY;
ALTER TABLE comms.send_attempt FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON comms.send_attempt;
CREATE POLICY tenant_isolation ON comms.send_attempt
  USING (tenant_id = current_setting('practicehub.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('practicehub.tenant_id', true));

ALTER TABLE comms.provider_receipt ENABLE ROW LEVEL SECURITY;
ALTER TABLE comms.provider_receipt FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON comms.provider_receipt;
CREATE POLICY tenant_isolation ON comms.provider_receipt
  USING (tenant_id = current_setting('practicehub.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('practicehub.tenant_id', true));

ALTER TABLE comms.history_import_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE comms.history_import_evidence FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON comms.history_import_evidence;
CREATE POLICY tenant_isolation ON comms.history_import_evidence
  USING (tenant_id = current_setting('practicehub.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('practicehub.tenant_id', true));

DO $coverage$
DECLARE offender text;
BEGIN
  SELECT string_agg(c.relname, ', ' ORDER BY c.relname) INTO offender
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'comms' AND c.relkind = 'r'
     AND (NOT c.relrowsecurity OR NOT c.relforcerowsecurity
          OR c.relname NOT IN ('delivery_receipt', 'history_import_evidence', 'holding_task_effect',
                               'provider_receipt', 'send_attempt', 'send_intent', 'thread',
                               'thread_message'));
  IF offender IS NOT NULL THEN
    RAISE EXCEPTION 'rls coverage failure in schema comms: %', offender;
  END IF;
END
$coverage$;
