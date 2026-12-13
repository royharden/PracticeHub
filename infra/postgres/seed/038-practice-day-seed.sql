-- V1-11 practice-day story (C-11a). Applied by `pnpm local:seed` after the identity seed (006),
-- the shell personas (035) and the checkout price list (036). Idempotent; synthetic data only.
-- One named family that no feature test touches, so the practice-day test reads its own records:
--   * Jamie Bennett, an adult patient of Northwind, and Robin Bennett, Jamie's child;
--   * one price-list entry of their own, "Well child visit".
-- The story's provider is already seeded: the schedule's `provider-synthetic-1` (031) and the
-- clinician Dana Okafor (035). A second schedule provider would change which provider the
-- schedule page opens on, so none is added here.
-- Riverbend gets nothing: on every page the second practice must stay empty of this family.

INSERT INTO identity.person
  (tenant_id, person_id, status, verification_evidence_ref, birth_date,
   provenance_source, captured_by, consent_ref, synthetic)
VALUES
  ('northwind-synthetic', 'np-jamie-bennett', 'verified', 'synthetic-idproof-0038', '1986-09-21',
   'synthetic-intake', 'synthetic-front-desk-001', NULL, true),
  ('northwind-synthetic', 'np-robin-bennett', 'provisional', NULL, '2017-04-08',
   'synthetic-intake', 'synthetic-front-desk-001', NULL, true)
ON CONFLICT (tenant_id, person_id) DO NOTHING;

INSERT INTO identity.person_name
  (tenant_id, person_id, name_kind, revision, given_name, family_name,
   effective_date, source, unsafe_contexts, synthetic)
VALUES
  ('northwind-synthetic', 'np-jamie-bennett', 'legal', 1, 'Jamie', 'Bennett',
   NULL, 'synthetic-intake', '{}', true),
  ('northwind-synthetic', 'np-robin-bennett', 'legal', 1, 'Robin', 'Bennett',
   NULL, 'synthetic-intake', '{}', true)
ON CONFLICT (tenant_id, person_id, name_kind, revision) DO NOTHING;

INSERT INTO identity.patient_record
  (tenant_id, patient_record_id, person_id, legal_entity_id, home_location_id, status, synthetic)
VALUES
  ('northwind-synthetic', 'npr-jamie-bennett', 'np-jamie-bennett', 'northwind-health-nv',
   'northwind-nv-henderson', 'active', true),
  ('northwind-synthetic', 'npr-robin-bennett', 'np-robin-bennett', 'northwind-health-nv',
   'northwind-nv-henderson', 'active', true)
ON CONFLICT (tenant_id, patient_record_id) DO NOTHING;

INSERT INTO catalog_cash.catalog_offer
  (tenant_id, offer_version_ref, catalog_version_ref, opaque_processor_sku_ref, amount_minor,
   currency, expires_at, component_lines, cancellation_policy_ref, refund_policy_ref, synthetic)
VALUES
  ('northwind-synthetic', 'offer-well-child-visit-v1', 'price-list-v1',
   'sku-opaque-well-child-visit-v1', 9500, 'USD', '2030-01-01T00:00:00Z',
   '[{"componentRef":"component-well-child-visit","quantity":1,"ownerRole":"clinician","entitlementKind":"single-service","fulfillmentKind":"service"}]'::jsonb,
   'policy-cancel-v1', 'policy-refund-v1', true)
ON CONFLICT (tenant_id, offer_version_ref) DO NOTHING;
