-- V1-02 synthetic shell personas. Applied by `pnpm local:seed` after the identity, authn and PDP
-- seeds (006, 007, 010). Idempotent; synthetic data only. It adds the people the home page can
-- connect as and no session: the launcher writes each session row at start.
--   * Dana Okafor, a clinician at Northwind, with an active physician-app role assignment;
--   * an active front-desk role assignment for Morgan Lee, next to the it-security-admin one;
--   * Sam Ortiz, front desk at Riverbend. Riverbend still carries no role template, so a
--     role lookup there finds nothing: deny by default stays that practice's posture.

INSERT INTO identity.person
  (tenant_id, person_id, status, verification_evidence_ref, birth_date,
   provenance_source, captured_by, consent_ref, synthetic)
VALUES
  ('northwind-synthetic', 'np-dana-okafor', 'verified', 'synthetic-idproof-0005', NULL,
   'synthetic-staff-onboarding', 'synthetic-it-admin-001', NULL, true),
  ('riverbend-synthetic', 'rb-sam-ortiz', 'verified', 'synthetic-idproof-0101', NULL,
   'synthetic-staff-onboarding', 'synthetic-it-admin-101', NULL, true)
ON CONFLICT (tenant_id, person_id) DO NOTHING;

INSERT INTO identity.person_name
  (tenant_id, person_id, name_kind, revision, given_name, family_name,
   effective_date, source, unsafe_contexts, synthetic)
VALUES
  ('northwind-synthetic', 'np-dana-okafor', 'legal', 1, 'Dana', 'Okafor',
   NULL, 'synthetic-staff-onboarding', '{}', true),
  ('riverbend-synthetic', 'rb-sam-ortiz', 'legal', 1, 'Sam', 'Ortiz',
   NULL, 'synthetic-staff-onboarding', '{}', true)
ON CONFLICT (tenant_id, person_id, name_kind, revision) DO NOTHING;

INSERT INTO identity.staff_account
  (tenant_id, staff_account_id, person_id, status, synthetic)
VALUES
  ('northwind-synthetic', 'nsa-dana-okafor', 'np-dana-okafor', 'active', true),
  ('riverbend-synthetic', 'rsa-sam-ortiz', 'rb-sam-ortiz', 'active', true)
ON CONFLICT (tenant_id, staff_account_id) DO NOTHING;

-- The MFA pair a staff session requires: opaque secret references only.
INSERT INTO identity.auth_credential
  (tenant_id, credential_id, person_id, audience, kind, status, secret_ref,
   enrolled_by, evidence_ref, synthetic)
VALUES
  ('northwind-synthetic', 'ncr-dana-password', 'np-dana-okafor', 'staff', 'password',
   'active', 'synthetic-vault:staff-pw-0003', 'synthetic-it-admin-001',
   'synthetic-enrollment-evidence-0005', true),
  ('northwind-synthetic', 'ncr-dana-totp', 'np-dana-okafor', 'staff', 'totp',
   'active', 'synthetic-vault:staff-totp-0003', 'synthetic-it-admin-001',
   'synthetic-enrollment-evidence-0006', true),
  ('riverbend-synthetic', 'rcr-sam-password', 'rb-sam-ortiz', 'staff', 'password',
   'active', 'synthetic-vault:staff-pw-0101', 'synthetic-it-admin-101',
   'synthetic-enrollment-evidence-0101', true),
  ('riverbend-synthetic', 'rcr-sam-totp', 'rb-sam-ortiz', 'staff', 'totp',
   'active', 'synthetic-vault:staff-totp-0101', 'synthetic-it-admin-101',
   'synthetic-enrollment-evidence-0102', true)
ON CONFLICT (tenant_id, credential_id) DO NOTHING;

INSERT INTO identity.auth_device
  (tenant_id, device_id, person_id, label, status, revoked_reason, first_seen_at, synthetic)
VALUES
  ('northwind-synthetic', 'nde-dana-clinic-workstation', 'np-dana-okafor',
   'synthetic clinic workstation', 'active', NULL, '2026-03-01T08:00:00Z', true),
  ('riverbend-synthetic', 'rde-sam-front-desk', 'rb-sam-ortiz',
   'synthetic front-desk workstation', 'active', NULL, '2026-03-01T08:00:00Z', true)
ON CONFLICT (tenant_id, device_id) DO NOTHING;

INSERT INTO identity.role_assignment
  (tenant_id, assignment_id, staff_account_id, staff_person_id, role_key,
   template_version, location_scope, effective_date, status, ended_reason,
   ended_by, assigned_by, synthetic)
VALUES
  ('northwind-synthetic', 'nra-dana-physician', 'nsa-dana-okafor', 'np-dana-okafor',
   'physician-app', 1, '{}', '2026-01-05', 'active', NULL, NULL,
   'synthetic-it-admin-001', true),
  ('northwind-synthetic', 'nra-morgan-front-desk', 'nsa-morgan-lee', 'np-morgan-lee',
   'front-desk', 1, '{}', '2026-01-05', 'active', NULL, NULL,
   'synthetic-it-admin-001', true)
ON CONFLICT (tenant_id, assignment_id) DO NOTHING;
