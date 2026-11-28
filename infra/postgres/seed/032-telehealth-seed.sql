-- WP-048 synthetic-only telehealth seed (Northwind). No clinical narrative, no
-- raw contact data: one planned visit projection that local:test and the DB
-- suite read back through RLS. Riverbend stays empty (capability disabled).
INSERT INTO telehealth.visit
  (tenant_id, visit_id, patient_id, appointment_id, provider_id, provider_state, service_id,
   prescribing_requested, appointment_version, scheduling_source_version,
   location_reconfirmation_required, state, modality, media_generation, latest_decision_id,
   latest_decision_hash, disposition_ref, leg_started_at, leg_agreement_ref, leg_approval_ref,
   leg_contact_ref, row_version, synthetic)
VALUES
  ('northwind-synthetic', 'visit-seed-telehealth-0001', 'patient-seed-0001',
   'appt-seed-telehealth-0001', 'provider-nv-0001', 'NV', 'svc-telehealth-general', false,
   1, 1, true, 'planned', 'none', 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 1, true)
ON CONFLICT (tenant_id, visit_id) DO NOTHING;
