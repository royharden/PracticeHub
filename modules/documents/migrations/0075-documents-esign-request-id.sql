-- WP-025: lossless native SignatureEvidence request identity. Existing evidence
-- is immutable; legacy signed rows remain incomplete, never guessed/backfilled.
ALTER TABLE documents.document_version
  ADD COLUMN IF NOT EXISTS esign_request_id text;

DO $constraint$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'documents.document_version'::regclass
      AND conname = 'dv_esign_request_identity'
  ) THEN
    ALTER TABLE documents.document_version
      ADD CONSTRAINT dv_esign_request_identity CHECK (
        (kind = 'esign-execution' AND esign_request_id IS NOT NULL)
        OR (kind <> 'esign-execution' AND esign_request_id IS NULL)
      ) NOT VALID;
  END IF;
END
$constraint$;
-- NOT VALID preserves historical missing identities while enforcing new rows.
-- Existing SELECT/INSERT grants and FORCE RLS remain unchanged. No data writes.
