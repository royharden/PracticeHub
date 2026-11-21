-- Synthetic staff journey only. Northwind walks documents.intake and documents.records
-- from scaffolded to simulated, so the journey can file and sign on a real database.
-- Applied by tools/scripts/local-staff.mjs alone, after the seeds, on every run, to the
-- fresh ph-ph8-journey database. It is not a seed.
--
-- This walk is not a WP-024 or WP-025 delivery. Both packages close at scaffolded under
-- ADR-ADJ-005 ruling 1, and the canonical seed keeps them there. This local stack step is
-- a project decision of 2026-10-31. Report a journey
-- result as journey-only activation, never as either package reaching simulated.
-- Transition rules: docs/contracts/capability-registry.md. Riverbend is untouched, so its
-- refusal stays real.
--
-- Do not apply this to any other database. The events are append-only, so once applied,
-- re-seeding cannot restore `pnpm local:test` or the denial tests: recovery is a fresh
-- volume. Rollback is the same, a fresh journey database. The rollback_ref value below is
-- a label; no executable registry-event-replay procedure exists.
--
-- Re-seeding resets both grants, so this file restores them: events skip on conflict and
-- grants upsert. No drift test covers this file, and nothing in the repo reserves event
-- ids 0032 and 0033: a later canonical event with either id is dropped on this database.
INSERT INTO platform_core.capability_event
  (event_id, tenant_id, capability_id, scope, scope_key, from_state, to_state,
   initiator_ref, approvals, evidence_refs, rollback_ref, review_ref,
   target_capability_id, reason, synthetic)
VALUES
  ('synthetic-cap-evt-0032', 'northwind-synthetic', 'documents.intake', '{}'::jsonb, '(root)', 'scaffolded', 'simulated', 'synthetic-platform-bootstrap', '[{"approverRef":"synthetic-architecture-owner","role":"architecture"}]'::jsonb, '["synthetic-gate:ph8-local-staff-journey"]'::jsonb, 'registry-event-replay', NULL, NULL, 'journey-only activation on a local synthetic stack', true),
  ('synthetic-cap-evt-0033', 'northwind-synthetic', 'documents.records', '{}'::jsonb, '(root)', 'scaffolded', 'simulated', 'synthetic-platform-bootstrap', '[{"approverRef":"synthetic-architecture-owner","role":"architecture"}]'::jsonb, '["synthetic-gate:ph8-local-staff-journey"]'::jsonb, 'registry-event-replay', NULL, NULL, 'journey-only activation on a local synthetic stack', true)
ON CONFLICT (event_id) DO NOTHING;

INSERT INTO platform_core.capability_grant
  (tenant_id, capability_id, scope, scope_key, state, since_event_id,
   evidence_refs, rollback_ref, synthetic)
VALUES
  ('northwind-synthetic', 'documents.intake', '{}'::jsonb, '(root)', 'simulated', 'synthetic-cap-evt-0032', '["synthetic-gate:ph8-local-staff-journey"]'::jsonb, 'registry-event-replay', true),
  ('northwind-synthetic', 'documents.records', '{}'::jsonb, '(root)', 'simulated', 'synthetic-cap-evt-0033', '["synthetic-gate:ph8-local-staff-journey"]'::jsonb, 'registry-event-replay', true)
ON CONFLICT (tenant_id, capability_id, scope_key) DO UPDATE
SET scope = EXCLUDED.scope,
    state = EXCLUDED.state,
    since_event_id = EXCLUDED.since_event_id,
    evidence_refs = EXCLUDED.evidence_refs,
    rollback_ref = EXCLUDED.rollback_ref,
    synthetic = EXCLUDED.synthetic;
