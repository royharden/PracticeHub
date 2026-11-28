-- WP-046 synthetic after-hours voicemail. Seed 003 owns the tenant.
INSERT INTO voice.call_session
  (tenant_id, call_id, direction, state, synthetic)
VALUES
  ('northwind-synthetic', 'wp046-denied-voicemail', 'inbound', 'voicemail', true)
ON CONFLICT (tenant_id, call_id) DO NOTHING;

INSERT INTO voice.recording_decision
  (tenant_id, call_id, rule, outcome, workflow_permitted, transcript_permitted,
   playback_permitted, legal_hold, synthetic)
VALUES
  ('northwind-synthetic', 'wp046-denied-voicemail', 'all-party', 'unrecorded-service',
   true, false, false, false, true)
ON CONFLICT (tenant_id, call_id) DO NOTHING;

INSERT INTO voice.voicemail_triage
  (tenant_id, call_id, urgency, paged_on_call, work_item_id, context_package_ref, synthetic)
VALUES
  ('northwind-synthetic', 'wp046-denied-voicemail', 'urgent', true,
   'wi:page:wp046-denied-voicemail', 'ctx:oncall:northwind-synthetic:wp046-denied-voicemail', true)
ON CONFLICT (tenant_id, call_id) DO NOTHING;
