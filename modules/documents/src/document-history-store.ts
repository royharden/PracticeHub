/** WP024/WP025 native history persistence. Caller MUST supply one restricted,
 * same-tenant transaction and roll it back on any error. This module neither
 * authenticates that transaction nor commits it. All cooperating history writers
 * must use this repository's transaction advisory lock, including first creation.
 * No blob bytes, app DTOs, cross-module SQL or mutable version rows are stored.
 *
 * Stated limit: lock() proves the tenant binding only. It proves neither READ
 * COMMITTED nor an open transaction, and no isolation check exists here. Reading
 * after the lock sees current history only under READ COMMITTED. Under REPEATABLE
 * READ the snapshot can predate the lock, so read-after-lock can see stale history,
 * and a version-only append with a different higher version_no can commit a forked
 * lineage without raising. On an autocommit client the transaction lock ends with
 * its own statement, so it serializes nothing.
 */
import {
  appendDocumentEvent,
  documentEventTypes,
  foldDocumentState,
  type DocumentEvent,
  type DocumentEventInput,
  type DocumentStateRow,
} from './document.js';
import {
  appendDocumentVersion,
  type DocumentVersion,
  type DocumentVersionInput,
} from './records.js';

export interface DocumentHistorySql {
  query(
    text: string,
    params?: readonly unknown[],
  ): Promise<{
    rows: Array<Record<string, unknown>>;
    rowCount?: number | null;
  }>;
}

export interface DocumentHistory {
  readonly tenantId: string;
  readonly documentId: string;
  readonly events: readonly DocumentEvent[];
  readonly versions: readonly DocumentVersion[];
  readonly state: DocumentStateRow | null;
}

export interface AppendDocumentHistory {
  readonly tenantId: string;
  readonly documentId: string;
  readonly expected: {
    readonly eventIds: readonly string[];
    readonly versionEventIds: readonly string[];
  };
  readonly events: readonly DocumentEventInput[];
  readonly versions: readonly DocumentVersionInput[];
}

export class DocumentHistoryError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'DocumentHistoryError';
  }
}

const fail: (message: string) => never = (message: string): never => {
  throw new DocumentHistoryError(message);
};
const idPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const eventFields = [
  ['documentEventId', 'document_event_id'],
  ['tenantId', 'tenant_id'],
  ['documentId', 'document_id'],
  ['eventType', 'event_type'],
  ['actorRef', 'actor_ref'],
  ['occurredAt', 'occurred_at'],
  ['source', 'source'],
  ['blobRef', 'blob_ref'],
  ['contentHash', 'content_hash'],
  ['contentBytes', 'content_bytes'],
  ['mediaType', 'media_type'],
  ['pageCount', 'page_count'],
  ['partitionTags', 'partition_tags'],
  ['holdUntil', 'hold_until'],
  ['matchedPersonRef', 'matched_person_ref'],
  ['quarantineReason', 'quarantine_reason'],
  ['observedAttributeNames', 'observed_attribute_names'],
  ['disposition', 'disposition'],
  ['redirectTarget', 'redirect_target'],
  ['evidenceRef', 'evidence_ref'],
  ['synthetic', 'synthetic'],
] as const;
const versionFields = [
  ['versionEventId', 'version_event_id'],
  ['tenantId', 'tenant_id'],
  ['documentId', 'document_id'],
  ['versionNo', 'version_no'],
  ['kind', 'kind'],
  ['blobRef', 'blob_ref'],
  ['contentHash', 'content_hash'],
  ['contentBytes', 'content_bytes'],
  ['mediaType', 'media_type'],
  ['supersedesVersionNo', 'supersedes_version_no'],
  ['concernsVersionNo', 'concerns_version_no'],
  ['reasonRef', 'reason_ref'],
  ['actorRef', 'actor_ref'],
  ['occurredAt', 'occurred_at'],
  ['synthetic', 'synthetic'],
] as const;
const signatureFields = [
  ['requestId', 'esign_request_id'],
  ['signerRefs', 'esign_signer_refs'],
  ['method', 'esign_method'],
  ['certificateHash', 'esign_certificate_hash'],
  ['signedAt', 'esign_signed_at'],
  ['evidenceRef', 'esign_evidence_ref'],
] as const;
type Fields = readonly (readonly [string, string])[];
type Row = Record<string, unknown>;

function instant(value: unknown): string {
  if (!(value instanceof Date) && typeof value !== 'string') fail('invalid stored instant');
  const date = new Date(value as string | Date);
  if (!Number.isFinite(date.getTime())) fail('invalid stored instant');
  // The domain accepts up to three fractional digits; canonical milliseconds
  // make pg Date results and UTC string retries compare by the same instant.
  return date.toISOString();
}

function toRow(value: object, fields: Fields): Row {
  const source = value as Row;
  return Object.fromEntries(
    fields.map(([key, column]) => {
      let v = source[key] ?? null;
      if (v !== null && ['occurred_at', 'hold_until', 'esign_signed_at'].includes(column)) {
        v = instant(v);
      }
      if (column === 'partition_tags' && v === null) v = [];
      return [column, v];
    }),
  );
}

function fromRow(row: Row, fields: Fields): Row {
  return Object.fromEntries(
    fields.flatMap(([key, column]) => {
      const value = row[column];
      if (value === null || value === undefined) return [];
      // partition_tags is NOT NULL DEFAULT '{}', so an empty array on a non-received
      // event means absent. The domain refuses the key there. Stored tags stay visible.
      if (
        column === 'partition_tags' &&
        row['event_type'] !== 'received' &&
        Array.isArray(value) &&
        value.length === 0
      )
        return [];
      return [
        [
          key,
          ['occurred_at', 'hold_until', 'esign_signed_at'].includes(column)
            ? instant(value)
            : value,
        ],
      ];
    }),
  );
}

function versionRow(input: DocumentVersionInput): Row {
  const row = toRow(input, versionFields);
  const signature = input.signature;
  if (input.kind === 'esign-execution') {
    if (signature === undefined || typeof signature.requestId !== 'string') {
      fail('incomplete signature evidence: requestId is required');
    }
    if (
      signature.tenantId !== input.tenantId ||
      signature.documentId !== input.documentId ||
      signature.versionNo !== input.versionNo ||
      signature.synthetic !== true ||
      signature.status !== 'signed'
    )
      fail('signature scope/version mismatch');
  } else if (signature !== undefined) fail('signature on non-signature version');
  return { ...row, ...toRow(signature ?? {}, signatureFields) };
}

function checkScope(tenantId: string, documentId: string): void {
  if (!idPattern.test(tenantId) || !idPattern.test(documentId)) fail('invalid history scope');
}

async function lock(exec: DocumentHistorySql, tenantId: string, documentId: string): Promise<void> {
  checkScope(tenantId, documentId);
  const bound = await exec.query(
    "SELECT current_setting('practicehub.tenant_id', true) AS tenant_id",
  );
  if (bound.rows.length !== 1 || bound.rows[0]?.['tenant_id'] !== tenantId) {
    fail('history requires the caller same-tenant transaction');
  }
  // A missing projection cannot be locked with SELECT FOR UPDATE. This lock
  // serializes both first insertion and later appends until caller COMMIT/ROLLBACK.
  await exec.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
    JSON.stringify(['documents.history', tenantId, documentId]),
  ]);
}

function scopeRow(row: Row, tenantId: string, documentId: string): void {
  if (
    row['tenant_id'] !== tenantId ||
    row['document_id'] !== documentId ||
    row['synthetic'] !== true
  )
    fail('foreign or non-synthetic history row');
}

async function readLocked(
  exec: DocumentHistorySql,
  tenantId: string,
  documentId: string,
): Promise<DocumentHistory> {
  const eventRows = await exec.query(
    `SELECT * FROM documents.document_event WHERE tenant_id=$1 AND document_id=$2
     ORDER BY CASE event_type WHEN 'received' THEN 0
       WHEN 'auto_match_failed' THEN 1 WHEN 'quarantined' THEN 1 ELSE 2 END,
       occurred_at, document_event_id`,
    [tenantId, documentId],
  );
  const versionRows = await exec.query(
    `SELECT * FROM documents.document_version WHERE tenant_id=$1 AND document_id=$2
     ORDER BY version_no`,
    [tenantId, documentId],
  );
  let events: readonly DocumentEvent[] = [];
  for (const row of eventRows.rows) {
    scopeRow(row, tenantId, documentId);
    const input = fromRow(row, eventFields) as unknown as DocumentEventInput;
    if (
      !documentEventTypes.includes(input.eventType) ||
      events.some((e) => e.documentEventId === input.documentEventId)
    )
      fail('invalid event history');
    events = appendDocumentEvent(events, input).log;
  }
  let versions: readonly DocumentVersion[] = [];
  for (const row of versionRows.rows) {
    scopeRow(row, tenantId, documentId);
    const data = fromRow(row, versionFields);
    if (data['kind'] === 'esign-execution') {
      if (typeof row['esign_request_id'] !== 'string') {
        fail('incomplete legacy signature evidence: missing requestId');
      }
      data['signature'] = {
        ...fromRow(row, signatureFields),
        tenantId,
        documentId,
        versionNo: data['versionNo'],
        status: 'signed',
        synthetic: true,
      };
    } else if (signatureFields.some(([, column]) => row[column] != null)) {
      fail('signature columns on non-signature row');
    }
    const input = data as unknown as DocumentVersionInput;
    if (
      versions.some(
        (v) => v.versionEventId === input.versionEventId || v.versionNo === input.versionNo,
      )
    ) {
      fail('duplicate version identity');
    }
    versionRow(input);
    versions = appendDocumentVersion(versions, input).versions;
  }
  return {
    tenantId,
    documentId,
    events,
    versions,
    state: foldDocumentState(events).get(`${tenantId}|${documentId}`) ?? null,
  };
}

export async function loadDocumentHistory(
  exec: DocumentHistorySql,
  tenantId: string,
  documentId: string,
): Promise<DocumentHistory | null> {
  await lock(exec, tenantId, documentId);
  const history = await readLocked(exec, tenantId, documentId);
  return history.events.length === 0 && history.versions.length === 0 ? null : history;
}

const equal = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const unique = (ids: readonly string[]): boolean => new Set(ids).size === ids.length;

async function insert(
  exec: DocumentHistorySql,
  table: string,
  row: Row,
  key: string,
): Promise<void> {
  const columns = Object.keys(row);
  const result = await exec.query(
    `INSERT INTO documents.${table} (${columns.join(',')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(',')}) RETURNING ${key}`,
    Object.values(row),
  );
  if (result.rows.length !== 1 || result.rows[0]?.[key] !== row[key])
    fail('history insert not confirmed');
}

async function project(exec: DocumentHistorySql, state: DocumentStateRow): Promise<void> {
  const fields: Fields = [
    ['tenantId', 'tenant_id'],
    ['documentId', 'document_id'],
    ['status', 'status'],
    ['source', 'source'],
    ['blobRef', 'blob_ref'],
    ['contentHash', 'content_hash'],
    ['contentBytes', 'content_bytes'],
    ['mediaType', 'media_type'],
    ['pageCount', 'page_count'],
    ['partitionTags', 'partition_tags'],
    ['receivedAt', 'received_at'],
    ['holdUntil', 'hold_until'],
    ['matchedPersonRef', 'matched_person_ref'],
    ['quarantineReason', 'quarantine_reason'],
    ['observedAttributeNames', 'observed_attribute_names'],
    ['disposition', 'disposition'],
    ['redirectTarget', 'redirect_target'],
    ['lastEventId', 'last_event_id'],
    ['synthetic', 'synthetic'],
  ];
  const row = toRow(state, fields);
  const columns = Object.keys(row);
  const updates = columns.filter((c) => c !== 'tenant_id' && c !== 'document_id');
  const result = await exec.query(
    `INSERT INTO documents.document_state (${columns.join(',')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(',')})
     ON CONFLICT (tenant_id,document_id) DO UPDATE SET ${updates.map((c) => `${c}=EXCLUDED.${c}`).join(',')}
     RETURNING document_id`,
    Object.values(row),
  );
  if (result.rows.length !== 1 || result.rows[0]?.['document_id'] !== state.documentId)
    fail('projection write not confirmed');
}

export async function appendDocumentHistory(
  exec: DocumentHistorySql,
  input: AppendDocumentHistory,
): Promise<DocumentHistory> {
  const { tenantId, documentId } = input;
  checkScope(tenantId, documentId);
  for (const entry of [...input.events, ...input.versions]) {
    if (
      entry.tenantId !== tenantId ||
      entry.documentId !== documentId ||
      entry.synthetic !== true
    ) {
      fail('append contains foreign or non-synthetic history');
    }
  }
  const eventIds = input.events.map((e) => e.documentEventId);
  const versionIds = input.versions.map((v) => v.versionEventId);
  if (
    ![eventIds, versionIds, input.expected.eventIds, input.expected.versionEventIds].every(unique)
  ) {
    fail('duplicate history identity');
  }
  await lock(exec, tenantId, documentId);
  const current = await readLocked(exec, tenantId, documentId);
  const actualEvents = current.events.map((e) => e.documentEventId);
  const actualVersions = current.versions.map((v) => v.versionEventId);
  const retry =
    input.events.length + input.versions.length > 0 &&
    equal(actualEvents, [...input.expected.eventIds, ...eventIds]) &&
    equal(actualVersions, [...input.expected.versionEventIds, ...versionIds]);
  if (retry) {
    for (const event of input.events) {
      const stored = current.events.find((e) => e.documentEventId === event.documentEventId);
      if (stored === undefined || !equal(toRow(event, eventFields), toRow(stored, eventFields)))
        fail('conflicting event retry');
    }
    for (const version of input.versions) {
      const stored = current.versions.find((v) => v.versionEventId === version.versionEventId);
      if (stored === undefined || !equal(versionRow(version), versionRow(stored)))
        fail('conflicting version retry');
    }
    return current;
  }
  if (
    !equal(actualEvents, input.expected.eventIds) ||
    !equal(actualVersions, input.expected.versionEventIds)
  ) {
    fail('stale document history');
  }
  let events = current.events;
  let versions = current.versions;
  // Validate the entire batch and fold before the first write. Transaction rollback
  // remains the caller's responsibility for SQL errors during the writes.
  for (const event of input.events) {
    if (actualEvents.includes(event.documentEventId)) fail('event identity already exists');
    events = appendDocumentEvent(events, event).log;
  }
  for (const version of input.versions) {
    if (
      actualVersions.includes(version.versionEventId) ||
      versions.some((v) => v.versionNo >= version.versionNo)
    )
      fail('non-increasing or reused version identity');
    versionRow(version);
    versions = appendDocumentVersion(versions, version).versions;
  }
  const state = foldDocumentState(events).get(`${tenantId}|${documentId}`) ?? null;
  for (const event of input.events)
    await insert(exec, 'document_event', toRow(event, eventFields), 'document_event_id');
  for (const version of input.versions)
    await insert(exec, 'document_version', versionRow(version), 'version_event_id');
  if (input.events.length > 0 && state !== null) await project(exec, state);
  // Return the storage-normalized aggregate, rather than caller objects whose
  // timestamps/optional defaults could differ from a subsequent pg read-back.
  return readLocked(exec, tenantId, documentId);
}
