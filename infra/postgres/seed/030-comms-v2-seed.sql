-- WP-044 deterministic synthetic v2 posture over the WP-030 William thread.
UPDATE comms.thread SET
  endpoint_ref='synthetic-phone:william', identity_posture='matched',
  subject_ref='person-william-001', actor_ref='person-william-001',
  owning_address_ref='synthetic-number:northwind-main', authority_epoch=1,
  history_completeness='partial', history_evidence_ref='synthetic-import:podium-gap-001'
WHERE tenant_id='northwind-synthetic' AND thread_id='thread-william-001';

INSERT INTO comms.history_import_evidence
  (tenant_id,thread_id,import_batch_ref,source_system,completeness,evidence_ref,imported_at,synthetic)
VALUES ('northwind-synthetic','thread-william-001','synthetic-import-batch:001','podium-class','partial','synthetic-import:podium-gap-001','2026-01-15T13:00:00Z',true)
ON CONFLICT DO NOTHING;
