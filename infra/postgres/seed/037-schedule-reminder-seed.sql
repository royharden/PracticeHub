-- V1-09 JOIN-FRONT. The seeded member np-alex-rivera gets an open SMS thread and an active SMS
-- treatment consent, so an appointment reminder has somewhere to go. Synthetic only. Re-runnable.
INSERT INTO comms.thread
  (tenant_id, thread_id, person_ref, work_item_ref, channel, purpose,
   owner_ref, escalated, status, synthetic)
VALUES
  ('northwind-synthetic', 'thread-alex-rivera-001', 'np-alex-rivera',
   'workitem:thread-alex-rivera-001', 'sms', 'treatment',
   'np-morgan-lee', false, 'open', true)
ON CONFLICT (tenant_id, thread_id) DO NOTHING;

INSERT INTO consent.consent_event
  (tenant_id, consent_event_id, person_ref, scope_type, scope_key, channel,
   purpose, recipient_ref, record_type, action, resulting_state, effective_at,
   expires_at, source, evidence_ref, evidence_hash, captured_by, jurisdiction,
   policy_version, quiet_hours_tz, partition_tags, occurred_at, synthetic)
VALUES
  ('northwind-synthetic', 'nce-0037', 'np-alex-rivera', 'communication',
   'communication|channel=sms|purpose=treatment', 'sms', 'treatment', NULL, NULL, 'grant',
   'opted_in', '2026-03-05T00:00:00Z', NULL, 'staff_entry', 'synthetic-consent:nce-0037-verbal',
   NULL, NULL, 'NV', 'consent-v1', 'America/Los_Angeles', '{}'::text[], '2026-03-05T00:00:00Z',
   true)
ON CONFLICT (tenant_id, consent_event_id) DO NOTHING;

INSERT INTO consent.consent_state
  (tenant_id, person_ref, scope_key, scope_type, channel, purpose,
   recipient_ref, record_type, current_state, effective_at, expires_at,
   last_event_id, quiet_hours_tz, jurisdiction, synthetic)
VALUES
  ('northwind-synthetic', 'np-alex-rivera', 'communication|channel=sms|purpose=treatment',
   'communication', 'sms', 'treatment', NULL, NULL, 'opted_in', '2026-03-05T00:00:00Z', NULL,
   'nce-0037', 'America/Los_Angeles', 'NV', true)
ON CONFLICT (tenant_id, person_ref, scope_key) DO NOTHING;
