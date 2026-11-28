INSERT INTO portal_intake.intake_definition
  (tenant_id, definition_id, version, effective_at, privacy_notice_ref, fields, health_fields, synthetic)
VALUES
  ('northwind-synthetic', 'prospective-intake', '2026-09-12', '2026-09-12T00:00:00Z',
   'privacy-notice:synthetic-v1',
   '[{"key":"contact-email","required":true,"purpose":"follow-up"},{"key":"urgency-screen","required":true,"purpose":"safe-routing"},{"key":"location","required":true,"purpose":"jurisdiction-routing"}]'::jsonb,
   '[{"key":"health-goal","purpose":"prospective-care-routing","sensitivity":"health","collectionConsentPurpose":"quiz-collection"}]'::jsonb,
   true),
  ('riverbend-synthetic', 'prospective-intake', '2026-09-12', '2026-09-12T00:00:00Z',
   'privacy-notice:synthetic-v1',
   '[{"key":"contact-email","required":true,"purpose":"follow-up"},{"key":"urgency-screen","required":true,"purpose":"safe-routing"},{"key":"location","required":true,"purpose":"jurisdiction-routing"}]'::jsonb,
   '[{"key":"health-goal","purpose":"prospective-care-routing","sensitivity":"health","collectionConsentPurpose":"quiz-collection"}]'::jsonb,
   true)
ON CONFLICT (tenant_id, definition_id, version) DO NOTHING;

-- Governed, consented intake for the member page (WP-043): GET /member/intake?intake=intake-member-seed-0001&patient=np-alex-rivera
-- evidence_hash = sha256 of JSON.stringify({intakeRef,prospectRef,decision:'granted',quizVersion,noticeVersion,embeddingOrigin,occurredAt})
-- exactly as modules/portal-intake/src/intake.ts collectionConsentEvidenceHash builds it (key order as listed).
INSERT INTO portal_intake.intake_event
  (tenant_id, event_id, intake_ref, prospect_ref, event_type, purpose, quiz_version, notice_version,
   embedding_origin, evidence_ref, evidence_hash, governed_person_ref, source_event_id, occurred_at, synthetic)
VALUES
  ('northwind-synthetic', 'consent-member-seed-0001', 'intake-member-seed-0001', 'prospect-member-seed-0001',
   'collection-consent-granted', 'quiz-collection', '2026-09-12', 'privacy-v1',
   'https://synthetic.test', 'evidence:consent-member-seed-0001',
   '32705fca4d6520b3a9ab4834d4b6af5be313b66f12a986cef19321569cb94325',
   NULL, NULL, '2026-09-12T10:00:00Z', true)
ON CONFLICT (tenant_id, event_id) DO NOTHING;

INSERT INTO portal_intake.intake_submission
  (tenant_id, intake_ref, prospect_ref, governed_person_ref, definition_id, definition_version,
   status, work_item_ref, response_due_at, submitted_at, last_event_id, synthetic)
VALUES
  ('northwind-synthetic', 'intake-member-seed-0001', 'prospect-member-seed-0001', 'np-alex-rivera',
   'prospective-intake', '2026-09-12', 'submitted', 'wi-member-seed-0001',
   '2026-09-12T11:00:00Z', '2026-09-12T10:00:00Z', 'consent-member-seed-0001', true)
ON CONFLICT (tenant_id, intake_ref) DO NOTHING;
