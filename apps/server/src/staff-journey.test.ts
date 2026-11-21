import { describe, expect, it } from 'vitest';
import { InMemoryBlobStore } from '../../../modules/documents/src/blob.js';
import {
  loadDocumentHistory,
  appendDocumentHistory,
} from '../../../modules/documents/src/document-history-store.js';
import type { DurableBlobStorage } from '../../../modules/documents/src/durable-blob-session.js';
import { hashContent } from '../../../modules/documents/src/blob.js';
import { fileDocumentCommand } from '../../../modules/documents/src/commands/file-document.command.js';
import { capabilityRegistryV1 } from '../../../modules/platform-core/src/capability-definitions.js';
import type { Queryable } from '../../../modules/events/src/store.js';
import type { AuthChallenge } from '../../../modules/identity/src/authn.js';
import type { CapabilityGrant } from '../../../modules/platform-core/src/capability.js';
import type { PersonId, TenantId } from '../../../packages/contracts/src/index.js';
import { syntheticDocumentText } from '../../web/src/staff/intake-recovery.js';
import {
  createStaffJourneyService,
  createNativeStaffJourneyDependencies,
  StaffJourneyError,
  type StaffJourneyContext,
  type StaffJourneyDependencies,
} from './staff-journey.js';

const at = '2026-10-31T05:30:00Z';
const tenant = 'northwind-synthetic' as TenantId;
const actor = 'staff-synthetic' as PersonId;
const patient = 'person-synthetic' as PersonId;
const sessionId = 'session-synthetic';

function context(): StaffJourneyContext {
  return {
    session: {
      sessionId,
      tenantId: tenant,
      personId: actor,
      principal: 'staff',
      staffAccountId: 'staff-account-synthetic',
      deviceId: 'device-synthetic',
      assurance: 'aal2',
      status: 'active',
      createdAt: at,
      lastActivityAt: at,
      synthetic: true,
    },
    grants: (['portal.intake', 'documents.intake', 'documents.records'] as const).map(
      (capabilityId) => ({
        capabilityId,
        tenantId: tenant,
        scope: {},
        state: 'simulated',
        sinceEventId: 'synthetic-scenario',
        evidenceRefs: ['synthetic-evidence:staff-journey'],
        rollbackRef: 'synthetic-rollback',
        synthetic: true,
      }),
    ),
    preAuth: {
      preAuthRef: 'preauth-synthetic',
      tenantId: tenant,
      caseRef: 'case-synthetic',
      approvedPublicTopics: [],
      consentedLeadFields: {},
      synthetic: true,
    },
    elevation: {
      presentedSignals: [],
      consumedChallenge: {
        challengeId: 'challenge-synthetic',
        tenantId: tenant,
        personId: patient,
        endpointId: 'endpoint-synthetic',
        purpose: 'elevation',
        method: 'otp',
        issuedAt: at,
        consumedAt: at,
        expiresAt: '2026-10-31T05:35:00Z',
        attemptCount: 1,
        maxAttempts: 3,
        synthetic: true,
      },
    },
  };
}

/** The activity touch in modules/identity/src/auth-session-store.ts, whitespace-normalized. */
const sessionTouchSql =
  'UPDATE identity.auth_session SET last_activity_at = GREATEST(last_activity_at, $3::timestamptz) ' +
  "WHERE tenant_id = $1 AND session_id = $2 AND status = 'active'";

/** Test-only SQL interpreter. Real native repositories/folds are executed;
 * no PostgreSQL/RLS/locking/restart or MinIO durability proof is claimed.
 */
class RecordingDatabase implements Queryable {
  public tables = new Map<string, Array<Record<string, unknown>>>();
  public queries: string[] = [];
  public sessionRow: Record<string, unknown> | null = null;
  public trace: string[] = [];
  public touches: Array<readonly unknown[]> = [];
  /** A concurrent revocation that commits after the load read and before the touch. */
  public revokeBeforeTouch = false;
  public async query(text: string, params: readonly unknown[] = []) {
    this.queries.push(text);
    const sql = text.replace(/\s+/g, ' ').trim();
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) {
      this.trace.push(sql);
      return { rows: [], rowCount: 0 };
    }
    if (sql.startsWith('SET LOCAL ')) {
      this.trace.push(sql);
      return { rows: [], rowCount: 0 };
    }
    if (sql === sessionTouchSql) {
      this.trace.push('session-touch');
      this.touches.push([...params]);
      const row = this.sessionRow;
      if (row && this.revokeBeforeTouch) row['status'] = 'revoked';
      if (
        !row ||
        row['tenant_id'] !== params[0] ||
        row['session_id'] !== params[1] ||
        row['status'] !== 'active'
      )
        return { rows: [], rowCount: 0 };
      if (Date.parse(String(params[2])) > Date.parse(String(row['last_activity_at'])))
        row['last_activity_at'] = params[2];
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('FROM pg_catalog.pg_roles'))
      return {
        rows: [
          {
            current_role: 'practicehub_app',
            login_role: 'practicehub_app',
            row_security: 'on',
            ...Object.fromEntries(
              ['current', 'login'].flatMap((prefix) =>
                ['super', 'bypass', 'create_role', 'create_db', 'replication'].map((suffix) => [
                  `${prefix}_${suffix}`,
                  false,
                ]),
              ),
            ),
          },
        ],
        rowCount: 1,
      };
    if (sql.includes("current_setting('practicehub.tenant_id'"))
      return { rows: [{ tenant_id: tenant }], rowCount: 1 };
    if (sql.startsWith('SELECT pg_advisory_xact_lock')) return { rows: [], rowCount: 1 };
    if (sql.includes('FROM identity.auth_session'))
      return {
        rows: this.sessionRow ? [structuredClone(this.sessionRow)] : [],
        rowCount: this.sessionRow ? 1 : 0,
      };
    const insert = /INSERT INTO ([a-z_.]+)\s*\(([^)]+)\)/.exec(sql);
    if (insert) {
      const table = insert[1] as string;
      const columns = (insert[2] as string).split(',').map((s) => s.trim());
      const values =
        /VALUES\s*\(([^)]+)\)/
          .exec(sql)?.[1]
          ?.split(',')
          .map((s) => s.trim()) ?? [];
      const row: Record<string, unknown> = {};
      if (table === 'portal_intake.intake_event')
        Object.assign(row, { source_event_id: null, governed_person_ref: null });
      columns.forEach((column, index) => {
        const token = values[index] ?? '';
        const parameter = /^\$(\d+)/.exec(token);
        row[column] = parameter
          ? params[Number(parameter[1]) - 1]
          : token === 'true'
            ? true
            : token.replace(/^'|'$/g, '');
        if (
          ['attachment_receipts', 'watchers', 'observed_attribute_names'].includes(column) &&
          typeof row[column] === 'string'
        )
          row[column] = JSON.parse(row[column] as string) as unknown;
      });
      const rows = this.tables.get(table) ?? [];
      const keys: Record<string, string> = {
        'events.work_item': 'work_item_id',
        'portal_intake.intake_attempt': 'attempt_key',
        'portal_intake.intake_submission': 'intake_ref',
        'portal_intake.intake_event': 'event_id',
        'portal_intake.intake_attachment': 'attachment_id',
        'documents.document_state': 'document_id',
      };
      const key = keys[table];
      const prior = key
        ? rows.findIndex(
            (entry) => entry[key] === row[key] && entry['tenant_id'] === row['tenant_id'],
          )
        : -1;
      if (prior >= 0 && sql.includes('DO NOTHING')) return { rows: [], rowCount: 0 };
      if (prior >= 0) rows[prior] = row;
      else rows.push(row);
      this.tables.set(table, rows);
      const returning = /RETURNING (\w+)/.exec(sql)?.[1];
      return { rows: returning ? [{ [returning]: row[returning] }] : [], rowCount: 1 };
    }
    const table = /FROM ([a-z_.]+)/.exec(sql)?.[1];
    if (!table || !sql.startsWith('SELECT ')) throw new Error(`Unexpected SQL: ${sql}`);
    let rows = this.tables.get(table) ?? [];
    if (table === 'portal_intake.intake_attempt')
      rows = rows.filter(
        (row) => row['tenant_id'] === params[0] && row['attempt_key'] === params[1],
      );
    else if (
      table === 'portal_intake.intake_submission' ||
      table === 'portal_intake.intake_event' ||
      table === 'portal_intake.intake_attachment'
    ) {
      rows = rows.filter(
        (row) => row['tenant_id'] === params[0] && row['intake_ref'] === params[1],
      );
      if (table.endsWith('intake_attachment'))
        rows = rows.filter((row) => row['document_ref'] === params[2]);
      if (table.endsWith('intake_event'))
        rows = [...rows].sort(
          (a, b) =>
            String(a['occurred_at']).localeCompare(String(b['occurred_at'])) ||
            String(a['event_id']).localeCompare(String(b['event_id'])),
        );
    } else if (table === 'events.work_item') {
      if (sql.includes("origin='admin'"))
        rows = rows.filter((row) => row['origin'] === 'admin' && row['subject_ref'] === params[0]);
      else if (sql.includes('work_item_id = $1'))
        rows = rows.filter((row) => row['work_item_id'] === params[0]);
      else if (sql.includes('owner_ref = $1'))
        rows = rows.filter((row) => row['owner_ref'] === params[0] && row['status'] !== 'resolved');
    } else if (table === 'events.work_item_event')
      rows = rows.filter((row) => row['work_item_id'] === params[0]);
    else if (table === 'documents.document_event' || table === 'documents.document_version') {
      rows = rows.filter(
        (row) => row['tenant_id'] === params[0] && row['document_id'] === params[1],
      );
    } else if (table === 'audit_evidence.audit_event') {
      rows = rows.filter((row) => row['tenant_id'] === params[0]);
      if (sql.includes('actor_ref=$2')) rows = rows.filter((row) => row['actor_ref'] === params[1]);
      if (sql.includes('ORDER BY chain_seq DESC')) rows = rows.slice(-1);
    } else throw new Error(`Unexpected read: ${sql}`);
    return { rows: structuredClone(rows), rowCount: rows.length };
  }
}

function setup() {
  let ctx: StaffJourneyContext | null = context();
  let now = at;
  let failReadBack = false;
  const db = new RecordingDatabase();
  const persistedBlobs = new InMemoryBlobStore();
  const trace: string[] = [];
  const storage: DurableBlobStorage = {
    async write(input) {
      trace.push('blob-write');
      return persistedBlobs.put(input);
    },
    async read(ref) {
      trace.push('blob-read');
      if (failReadBack) throw new Error('Injected object read failure');
      return persistedBlobs.get(ref);
    },
  };
  let transactions = 0;
  const deps: StaffJourneyDependencies = {
    async resolveSession(id) {
      return id === sessionId ? ctx : null;
    },
    async transaction(boundTenant, operation) {
      if (boundTenant !== tenant) throw new Error('Wrong tenant passed to transaction binding');
      transactions++;
      const before = structuredClone(db.tables);
      try {
        const result = await operation(db);
        trace.push('pg-commit');
        return result;
      } catch (error) {
        db.tables = before;
        trace.push('pg-rollback');
        throw error;
      }
    },
    documents: { load: loadDocumentHistory, append: appendDocumentHistory },
    blobStorage(boundTenant) {
      if (boundTenant !== tenant) throw new Error('Wrong blob tenant');
      return storage;
    },
    persistence: { database: 'postgres', blobs: 'volatile' },
    now: () => now,
  };
  return {
    service: createStaffJourneyService(deps),
    deps,
    db,
    persistedBlobs,
    storage,
    trace,
    setContext(next: StaffJourneyContext | null) {
      ctx = next;
    },
    setNow(value: string) {
      now = value;
    },
    failReadBack() {
      failReadBack = true;
    },
    transactions: () => transactions,
  };
}

const submission = {
  requestId: 'request-synthetic',
  collectionConsent: true,
  contactEmail: 'synthetic@example.invalid',
  urgency: 'routine' as const,
  documentText: 'patient-name: synthetic café document',
};

/** Valid intake text that names no attribute, so quarantine has nothing to record. */
const noMarkerText = 'Synthetic intake document for local workflow verification.';

const identityRefusal = 'Fresh tenant-bound simulated identity verification required';

const invalidChallenges: ReadonlyArray<{
  readonly name: string;
  readonly mutate: (challenge: AuthChallenge) => AuthChallenge;
}> = [
  {
    name: 'foreign-tenant',
    mutate: (challenge) => ({ ...challenge, tenantId: 'riverbend-synthetic' as TenantId }),
  },
  { name: 'expired', mutate: (challenge) => ({ ...challenge, expiresAt: at }) },
  {
    name: 'future-issued',
    mutate: (challenge) => ({ ...challenge, issuedAt: '2026-10-31T05:30:01Z' }),
  },
  {
    name: 'unconsumed',
    mutate: (challenge) => {
      const { consumedAt, ...unconsumed } = challenge;
      return consumedAt === undefined ? challenge : unconsumed;
    },
  },
];

const invalidGrants: ReadonlyArray<{
  readonly name: string;
  readonly mutate: (grant: CapabilityGrant) => CapabilityGrant;
}> = [
  { name: 'foreign-tenant', mutate: (grant) => ({ ...grant, tenantId: 'riverbend-synthetic' }) },
  // The type forbids this value; the guard exists for the scenario that supplies it anyway.
  {
    name: 'non-synthetic',
    mutate: (grant) => ({ ...grant, synthetic: false }) as unknown as CapabilityGrant,
  },
  { name: 'evidence-free', mutate: (grant) => ({ ...grant, evidenceRefs: [] }) },
  { name: 'active-state', mutate: (grant) => ({ ...grant, state: 'active' }) },
];

function withChallenge(mutate: (challenge: AuthChallenge) => AuthChallenge): StaffJourneyContext {
  const ctx = context();
  const challenge = ctx.elevation.consumedChallenge;
  if (!challenge) throw new Error('Missing challenge');
  return { ...ctx, elevation: { ...ctx.elevation, consumedChallenge: mutate(challenge) } };
}

/** Rollback restores the recording tables, so the statement check is the one that bites. */
async function refusesWithoutWrites(
  s: ReturnType<typeof setup>,
  attempt: () => Promise<unknown>,
  message: string,
) {
  const tables = structuredClone(s.db.tables);
  const queries = s.db.queries.length;
  await expect(attempt()).rejects.toThrow(message);
  expect(s.db.queries.slice(queries).filter((sql) => /^\s*(INSERT|UPDATE)/.test(sql))).toEqual([]);
  expect(s.db.tables).toEqual(tables);
}

/** The service as one other live session, the way a restart re-keys a person's session id. */
function serviceAs(s: ReturnType<typeof setup>, id: string, personId: PersonId) {
  const ctx = context();
  return createStaffJourneyService({
    ...s.deps,
    async resolveSession(candidate) {
      return candidate === id
        ? { ...ctx, session: { ...ctx.session, sessionId: id, personId } }
        : null;
    },
  });
}

const deniedGrants: ReadonlyArray<{
  readonly name: string;
  readonly grantState: string;
  readonly change: (grants: readonly CapabilityGrant[], id: string) => readonly CapabilityGrant[];
}> = [
  {
    name: 'scaffolded',
    grantState: 'scaffolded',
    change: (grants, id) =>
      grants.map((grant) =>
        grant.capabilityId === id ? { ...grant, state: 'scaffolded' } : grant,
      ),
  },
  {
    name: 'absent',
    grantState: 'disabled',
    change: (grants, id) => grants.filter((grant) => grant.capabilityId !== id),
  },
];

/**
 * A denied step rolls its own transaction back, then records the denial in a second one. So the
 * only write is one audit row, and everything outside the audit table is unchanged.
 */
async function deniedWithOneAuditRow(
  s: ReturnType<typeof setup>,
  attempt: () => Promise<unknown>,
  capabilityId: string,
  grantState: string,
) {
  const outsideAudit = () =>
    [...s.db.tables].filter(([table]) => table !== 'audit_evidence.audit_event');
  const before = structuredClone(outsideAudit());
  const queries = s.db.queries.length;
  const transactions = s.transactions();
  // Definite, so refused: http.ts answers 403. An outage keeps no code and answers 503.
  const denied = await attempt().catch((error: unknown) => error);
  expect(denied).toBeInstanceOf(StaffJourneyError);
  expect(denied).toMatchObject({ code: 'refused', message: 'Capability denied' });
  expect(s.transactions() - transactions).toBe(2);
  expect(s.db.queries.slice(queries).filter((sql) => /^\s*(INSERT|UPDATE)/.test(sql))).toEqual([
    expect.stringMatching(/^\s*INSERT INTO audit_evidence\.audit_event/),
  ]);
  expect(outsideAudit()).toEqual(before);
  const rows = (s.db.tables.get('audit_evidence.audit_event') ?? []).filter((row) =>
    String(row['audit_id']).startsWith('deny-'),
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    stream: 'authority-decision',
    action: 'capability-check',
    decision: 'deny',
    actor_ref: actor,
  });
  expect(JSON.parse(String(rows[0]?.['detail']))).toMatchObject({
    capability_id: capabilityId,
    grant_state: grantState,
  });
}

/** The native factory over the recording pool, with a session last active a minute ago. */
function nativeService(s: ReturnType<typeof setup>) {
  const ctx = context();
  const earlier = '2026-10-31T05:29:00Z';
  const session: Record<string, unknown> = {
    tenant_id: tenant,
    session_id: sessionId,
    person_id: actor,
    principal: 'staff',
    staff_account_id: 'staff-account-synthetic',
    device_id: 'device-synthetic',
    assurance: 'aal2',
    status: 'active',
    created_at: earlier,
    last_activity_at: earlier,
    step_up_at: null,
    synthetic: true,
    device_status: 'active',
    device_person_id: actor,
    staff_status: 'active',
    staff_person_id: actor,
  };
  s.db.sessionRow = session;
  let releases = 0;
  const native = createNativeStaffJourneyDependencies({
    pool: {
      async connect() {
        return {
          query: s.db.query.bind(s.db),
          release() {
            releases++;
          },
        };
      },
    },
    tenantForSession: (id) => (id === sessionId ? tenant : null),
    async scenarioForSession() {
      return { grants: ctx.grants, preAuth: ctx.preAuth, elevation: ctx.elevation };
    },
    blobStorage: () => s.storage,
    now: () => at,
  });
  return {
    service: createStaffJourneyService(native),
    session,
    earlier,
    releases: () => releases,
  };
}

async function filedFixture(s: ReturnType<typeof setup>) {
  const result = await s.service.submit(sessionId, submission);
  const docId = result.documentId as string;
  const prior = await loadDocumentHistory(s.db, tenant, docId);
  if (!prior?.state) throw new Error('Missing actual native receipt');
  const invocation = fileDocumentCommand.invoke(
    capabilityRegistryV1,
    context().grants,
    { tenantId: tenant, scope: {} },
    {
      log: prior.events,
      event: {
        documentEventId: `${docId}-filed`,
        tenantId: tenant,
        documentId: docId,
        eventType: 'filed',
        actorRef: actor,
        occurredAt: at,
        matchedPersonRef: patient,
        evidenceRef: 'synthetic-evidence:verified',
        synthetic: true,
      },
    },
  );
  const blob = s.persistedBlobs.get(prior.state.blobRef);
  await appendDocumentHistory(s.db, {
    tenantId: tenant,
    documentId: docId,
    expected: { eventIds: prior.events.map((event) => event.documentEventId), versionEventIds: [] },
    events: [invocation.result.event],
    versions: [
      {
        versionEventId: `${docId}-original`,
        tenantId: tenant,
        documentId: docId,
        versionNo: 1,
        kind: 'original',
        blobRef: blob.ref,
        contentHash: blob.contentHash,
        contentBytes: blob.contentBytes,
        mediaType: blob.mediaType,
        actorRef: actor,
        occurredAt: at,
        synthetic: true,
      },
    ],
  });
  return docId;
}

describe('staff journey native binding reconciliation — recording SQL/object storage only', () => {
  it('native intake -> history -> queue/audit reload, with blob write/readback before PG commit', async () => {
    const s = setup();
    const result = await s.service.submit(sessionId, submission);
    expect(s.trace).toEqual(['blob-write', 'blob-read', 'pg-commit']);
    expect((await s.service.queue(sessionId))[0]?.item).toMatchObject({
      workItemId: result.workItemRef,
      subjectRef: result.intakeRef,
      ownerRef: actor,
      poolId: null,
    });
    expect(
      await s.service.document(sessionId, { documentId: result.documentId as string }),
    ).toMatchObject({ status: 'quarantined', version: 0 });
    expect((await s.service.audit(sessionId))[0]).toMatchObject({
      decision: 'allow',
      entryHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    // A new service instance reads the native rows, not an app session snapshot.
    const another = createStaffJourneyService(s.deps);
    expect(
      await another.document(sessionId, { documentId: result.documentId as string }),
    ).toMatchObject({ status: 'quarantined' });
    const native = await loadDocumentHistory(s.db, tenant, result.documentId as string);
    expect(Object.keys(native ?? {}).sort()).toEqual([
      'documentId',
      'events',
      'state',
      'tenantId',
      'versions',
    ]);
  });

  it('blob readback failure rolls recording PG state back and leaves the already written object orphan', async () => {
    const s = setup();
    s.failReadBack();
    await expect(s.service.submit(sessionId, submission)).rejects.toThrow(
      'database commit must not proceed',
    );
    expect(s.db.tables.size).toBe(0);
    expect(s.trace).toEqual(['blob-write', 'blob-read', 'pg-rollback']);
    expect(s.persistedBlobs.has(`blob://documents/${hashContent(submission.documentText)}`)).toBe(
      true,
    );
  });

  it('native persisted attempt supplies exact retry comparison without app requestHash fields', async () => {
    const s = setup();
    const first = await s.service.submit(sessionId, submission);
    const before = structuredClone(s.db.tables);
    s.setNow('2026-10-31T05:30:01Z');
    expect(await s.service.submit(sessionId, { ...submission })).toEqual(first);
    await expect(
      s.service.submit(sessionId, { ...submission, documentText: 'patient-name: changed' }),
    ).rejects.toThrow('retry changed input');
    expect(s.db.tables).toEqual(before);
  });

  it('a retry through a second session for the same person replays without a write', async () => {
    const s = setup();
    const first = await s.service.submit(sessionId, submission);
    // The key is a persisted identity: tenant, person and requestId, and nothing else.
    expect(first.documentId).toBe(
      `document-${hashContent(`${tenant}|${actor}|${submission.requestId}`).slice(0, 24)}`,
    );
    const committed = structuredClone(s.db.tables);
    const trace = s.trace.length;
    const queries = s.db.queries.length;
    s.setNow('2026-10-31T05:30:01Z');
    const secondSession = 'session-synthetic-restarted';
    const replay = await serviceAs(s, secondSession, actor).submit(secondSession, submission);
    expect(replay).toEqual(first);
    expect(s.db.queries.slice(queries).filter((sql) => /^\s*(INSERT|UPDATE)/.test(sql))).toEqual(
      [],
    );
    expect(s.db.tables).toEqual(committed);
    expect(s.trace.slice(trace)).toEqual(['pg-commit']);
    // Control: the same payload and requestId for another person is a fresh intake, so each
    // check above moves when a retry is not recognised.
    const otherSession = 'session-synthetic-other-staff';
    const other = await serviceAs(s, otherSession, 'staff-synthetic-other' as PersonId).submit(
      otherSession,
      submission,
    );
    expect(other.documentId).not.toBe(first.documentId);
    expect(s.db.queries.slice(queries).some((sql) => /^\s*INSERT/.test(sql))).toBe(true);
    expect(s.db.tables.get('portal_intake.intake_submission')).toHaveLength(2);
    expect(s.trace.slice(trace)).toEqual(['pg-commit', 'blob-write', 'blob-read', 'pg-commit']);
  });

  it('collection decline writes no task, history, blob or success audit', async () => {
    const s = setup();
    expect(await s.service.submit(sessionId, { ...submission, collectionConsent: false })).toEqual({
      outcome: 'declined',
    });
    expect(s.db.tables.size).toBe(0);
    expect(s.trace).toEqual(['pg-commit']);
  });

  it('refuses text with no attribute name as a coded invalid request before any write', async () => {
    const s = setup();
    await expect(
      s.service.submit(sessionId, { ...submission, documentText: noMarkerText }),
    ).rejects.toMatchObject({ name: 'StaffJourneyError', code: 'invalid-request' });
    expect(s.transactions()).toBe(0);
    expect(s.trace).toEqual([]);
    expect(s.db.tables.size).toBe(0);
    expect(s.persistedBlobs.has(`blob://documents/${hashContent(noMarkerText)}`)).toBe(false);
  });

  it('a declined intake with no attribute name still declines', async () => {
    const s = setup();
    expect(
      await s.service.submit(sessionId, {
        ...submission,
        collectionConsent: false,
        documentText: noMarkerText,
      }),
    ).toEqual({ outcome: 'declined' });
    expect(s.db.tables.size).toBe(0);
    expect(s.trace).toEqual(['pg-commit']);
  });

  it('the real form text reaches quarantine with its observed names and reads back', async () => {
    const s = setup();
    const result = await s.service.submit(sessionId, {
      ...submission,
      documentText: syntheticDocumentText,
    });
    const docId = result.documentId as string;
    expect(result.outcome).toBe('submitted');
    const native = await loadDocumentHistory(s.db, tenant, docId);
    expect(
      native?.events.find((event) => event.eventType === 'quarantined')?.observedAttributeNames,
    ).toEqual(['patient-name', 'date-of-birth']);
    expect(await s.service.document(sessionId, { documentId: docId })).toMatchObject({
      documentId: docId,
      status: 'quarantined',
      version: 0,
    });
  });

  it.each(['tenantId', 'grants', 'approvals'])(
    'rejects browser authority field %s before transactions',
    async (field) => {
      const s = setup();
      await expect(
        s.service.submit(sessionId, { ...submission, [field]: 'forged' }),
      ).rejects.toThrow('Unexpected request fields');
      expect(s.transactions()).toBe(0);
    },
  );

  it.each(['revoked', 'locked', 'expired'] as const)(
    'reloads and refuses %s session before mutations',
    async (status) => {
      const s = setup();
      const ctx = context();
      s.setContext({ ...ctx, session: { ...ctx.session, status } });
      await expect(s.service.queue(sessionId)).rejects.toThrow('Active synthetic AAL2');
      expect(s.transactions()).toBe(0);
    },
  );

  it('refuses unknown session, low assurance, and idle session', async () => {
    const s = setup();
    await expect(s.service.status('forged-session')).rejects.toThrow('Active synthetic AAL2');
    const ctx = context();
    s.setContext({ ...ctx, session: { ...ctx.session, assurance: 'aal1' } });
    await expect(s.service.status(sessionId)).rejects.toThrow('Active synthetic AAL2');
    s.setContext({ ...ctx, session: { ...ctx.session, lastActivityAt: '2026-10-31T05:00:00Z' } });
    await expect(s.service.queue(sessionId)).rejects.toThrow('Active synthetic AAL2');
    expect(s.transactions()).toBe(0);
    expect(s.db.queries).toEqual([]);
  });

  it.each(invalidGrants)('a $name grant refuses before any transaction', async ({ mutate }) => {
    const s = setup();
    const ctx = context();
    s.setContext({
      ...ctx,
      grants: ctx.grants.map((grant, index) => (index === 0 ? mutate(grant) : grant)),
    });
    await refusesWithoutWrites(
      s,
      () => s.service.submit(sessionId, submission),
      'Invalid synthetic scenario capability evidence',
    );
    expect(s.transactions()).toBe(0);
  });

  it('actual capability denial is audited in a separate transaction without task/history writes', async () => {
    const s = setup();
    const ctx = context();
    s.setContext({
      ...ctx,
      grants: ctx.grants.map((grant) => ({ ...grant, state: 'scaffolded' })),
    });
    await expect(s.service.submit(sessionId, submission)).rejects.toMatchObject({
      name: 'StaffJourneyError',
      code: 'refused',
      message: 'Capability denied',
    });
    expect(s.db.tables.get('documents.document_event')).toBeUndefined();
    expect(s.db.tables.get('events.work_item')).toBeUndefined();
    expect((await s.service.audit(sessionId))[0]?.decision).toBe('deny');
  });

  it('a denial whose audit row cannot commit, and a plain outage, are not reported as refused', async () => {
    const s = setup();
    const result = await s.service.submit(sessionId, submission);
    const request = { documentId: result.documentId as string };
    const ctx = context();
    s.setContext({
      ...ctx,
      grants: ctx.grants.map((grant) =>
        grant.capabilityId === 'documents.intake' ? { ...grant, state: 'scaffolded' } : grant,
      ),
    });
    let calls = 0;
    const auditDown = createStaffJourneyService({
      ...s.deps,
      transaction: (id, operation) =>
        ++calls === 2
          ? Promise.reject(new Error('audit store down'))
          : s.deps.transaction(id, operation),
    });
    const unaudited = await auditDown.file(sessionId, request).catch((error: unknown) => error);
    expect(calls).toBe(2);
    expect(unaudited).toMatchObject({ message: 'audit store down' });
    expect(unaudited).not.toHaveProperty('code');
    expect(
      (s.db.tables.get('audit_evidence.audit_event') ?? []).filter((row) =>
        String(row['audit_id']).startsWith('deny-'),
      ),
    ).toEqual([]);

    s.setContext(context());
    const outage = await createStaffJourneyService({
      ...s.deps,
      transaction: () => Promise.reject(new Error('database down')),
    })
      .file(sessionId, request)
      .catch((error: unknown) => error);
    expect(outage).toMatchObject({ message: 'database down' });
    expect(outage).not.toHaveProperty('code');
  });

  it('native attachment metadata must bind intake/document/content even when paired IDs look valid', async () => {
    const s = setup();
    const result = await s.service.submit(sessionId, submission);
    const attachment = s.db.tables.get('portal_intake.intake_attachment')?.[0];
    if (!attachment) throw new Error('Missing attachment');
    attachment['content_hash'] = '0'.repeat(64);
    await expect(
      s.service.document(sessionId, { documentId: result.documentId as string }),
    ).rejects.toThrow('attachment linkage mismatch');
  });

  it('native WorkItem owner is required, rather than a fabricated sessionId column in document history', async () => {
    const s = setup();
    const result = await s.service.submit(sessionId, submission);
    const task = s.db.tables
      .get('events.work_item_event')
      ?.find((event) => event['event_type'] === 'assigned');
    if (!task) throw new Error('Missing task');
    task['to_owner_ref'] = 'other-synthetic-staff';
    await expect(
      s.service.document(sessionId, { documentId: result.documentId as string }),
    ).rejects.toThrow('not owned');
  });

  it('current native consent decline refuses filing; same-second conflicting decision cannot forge chronology', async () => {
    const s = setup();
    const result = await s.service.submit(sessionId, submission);
    const request = { documentId: result.documentId as string };
    await expect(s.service.consent(sessionId, { ...request, granted: false })).rejects.toThrow(
      'Clock must advance',
    );
    s.setNow('2026-10-31T05:30:01Z');
    await s.service.consent(sessionId, { ...request, granted: false });
    await expect(s.service.file(sessionId, request)).rejects.toThrow('Current collection consent');
    expect((await loadDocumentHistory(s.db, tenant, request.documentId))?.events).toHaveLength(2);
  });

  it('withheld identity never reaches authoritative filing audit or appends a version', async () => {
    const s = setup();
    const result = await s.service.submit(sessionId, submission);
    const ctx = context();
    s.setContext({ ...ctx, elevation: { presentedSignals: ['cookie', 'name-assertion'] } });
    await expect(
      s.service.file(sessionId, { documentId: result.documentId as string }),
    ).rejects.toThrow('identity verification');
    expect(
      (await loadDocumentHistory(s.db, tenant, result.documentId as string))?.versions,
    ).toHaveLength(0);
  });

  it.each(invalidChallenges)(
    'a $name challenge refuses filing without a write',
    async ({ mutate }) => {
      const s = setup();
      const result = await s.service.submit(sessionId, submission);
      const request = { documentId: result.documentId as string };
      s.setContext(withChallenge(mutate));
      // status() passing proves the session is valid; only verifiedPerson withholds here.
      expect((await s.service.status(sessionId)).identity).toBe('withheld');
      await refusesWithoutWrites(s, () => s.service.file(sessionId, request), identityRefusal);
      s.setContext(context());
      expect((await s.service.status(sessionId)).identity).toBe('verified');
    },
  );

  it.each(invalidChallenges)(
    'a $name challenge refuses signing without a write',
    async ({ mutate }) => {
      const s = setup();
      const docId = await filedFixture(s);
      const request = { documentId: docId, expectedVersion: 1 };
      s.setContext(withChallenge(mutate));
      expect((await s.service.status(sessionId)).identity).toBe('withheld');
      await refusesWithoutWrites(s, () => s.service.sign(sessionId, request), identityRefusal);
      // Control: same document and clock; only the challenge changes back.
      s.setContext(context());
      expect(await s.service.sign(sessionId, request)).toMatchObject({
        status: 'signed',
        version: 2,
      });
    },
  );

  it('refuses foreign history returned by a broken repository without saving or auditing success', async () => {
    const s = setup();
    const result = await s.service.submit(sessionId, submission);
    const request = { documentId: result.documentId as string };
    const broken = createStaffJourneyService({
      ...s.deps,
      documents: {
        ...s.deps.documents,
        async load(exec, boundTenant, boundDocument) {
          const history = await loadDocumentHistory(exec, boundTenant, boundDocument);
          const first = history?.events[0];
          return history && first
            ? {
                ...history,
                events: [...history.events, { ...first, tenantId: 'riverbend-synthetic' }],
              }
            : history;
        },
      },
    });
    await refusesWithoutWrites(s, () => broken.file(sessionId, request), 'history scope mismatch');
    // Control: the same document through the real repository is not refused.
    expect(await s.service.document(sessionId, request)).toMatchObject({ status: 'quarantined' });
  });

  it('actual native signed-history roundtrip preserves original requestId; stale expected version refuses', async () => {
    const s = setup();
    const docId = await filedFixture(s);
    await expect(
      s.service.sign(sessionId, { documentId: docId, expectedVersion: 2 }),
    ).rejects.toThrow('current unsigned version');
    expect(
      await s.service.sign(sessionId, { documentId: docId, expectedVersion: 1 }),
    ).toMatchObject({ status: 'signed', version: 2 });
    const reloaded = await loadDocumentHistory(s.db, tenant, docId);
    expect(reloaded?.versions[1]?.signature).toMatchObject({
      requestId: `${docId}-sign-v2`,
      versionNo: 2,
      tenantId: tenant,
      documentId: docId,
    });
    expect(
      s.db.tables
        .get('audit_evidence.audit_event')
        ?.find((row) => row['audit_id'] === `${docId}-signed`)?.['correlation_ref'],
    ).toBe(`${docId}-sign-v2`);
  });

  it('a verified person other than the filed subject cannot sign and changes nothing', async () => {
    const s = setup();
    const docId = await filedFixture(s);
    const ctx = context();
    const challenge = ctx.elevation.consumedChallenge;
    if (!challenge) throw new Error('Missing challenge');
    s.setContext({
      ...ctx,
      elevation: {
        ...ctx.elevation,
        consumedChallenge: { ...challenge, personId: 'person-synthetic-other' as PersonId },
      },
    });
    expect((await s.service.status(sessionId)).identity).toBe('verified');
    const auditIds = async () => (await s.service.audit(sessionId)).map(({ auditId }) => auditId);
    const before = structuredClone(s.db.tables);
    const queriesBefore = s.db.queries.length;
    await expect(
      s.service.sign(sessionId, { documentId: docId, expectedVersion: 1 }),
    ).rejects.toThrow('filed subject');
    expect(s.db.queries.slice(queriesBefore).some((sql) => /^\s*INSERT/.test(sql))).toBe(false);
    expect(s.db.tables).toEqual(before);
    expect(s.db.tables.get('documents.document_version')).toHaveLength(1);
    expect(await auditIds()).not.toContain(`${docId}-signed`);
    // Control: same document, clock and grants; only the verified person changes back.
    s.setContext(ctx);
    expect(
      await s.service.sign(sessionId, { documentId: docId, expectedVersion: 1 }),
    ).toMatchObject({ status: 'signed', version: 2 });
    expect(await auditIds()).toContain(`${docId}-signed`);
  });

  it('native session-loader/transaction factory checks the restricted role and reloads revoked staff', async () => {
    const s = setup();
    const { service, session, releases } = nativeService(s);
    expect((await service.status(sessionId)).identity).toBe('verified');
    expect(s.db.queries.some((sql) => sql.includes('FROM pg_catalog.pg_roles'))).toBe(true);
    // The loader passes its clock in canonical millisecond form.
    const touchedAt = new Date(at).toISOString();
    expect(s.db.touches).toEqual([[tenant, sessionId, touchedAt]]);
    expect(s.db.trace).toEqual([
      'BEGIN',
      `SET LOCAL practicehub.tenant_id = '${tenant}';`,
      'session-touch',
      'COMMIT',
    ]);
    expect(session['last_activity_at']).toBe(touchedAt);
    session['status'] = 'revoked';
    await expect(service.status(sessionId)).rejects.toThrow('Active synthetic AAL2');
    expect(s.db.touches).toHaveLength(1);
    expect(releases()).toBe(2);
  });

  it('a session revoked between the load and the touch is refused and keeps its activity', async () => {
    const s = setup();
    const { service, session, earlier } = nativeService(s);
    s.db.revokeBeforeTouch = true;
    await expect(service.status(sessionId)).rejects.toThrow('Active synthetic AAL2');
    expect(s.db.touches).toHaveLength(1);
    expect(session['last_activity_at']).toBe(earlier);
  });

  // The whole normal path on recording ports; its only coverage of file() past the audit call.
  it('normal submit -> authoritative-log filing -> simulator signing', async () => {
    const s = setup();
    const result = await s.service.submit(sessionId, submission);
    const request = { documentId: result.documentId as string };
    expect(await s.service.file(sessionId, request)).toMatchObject({ status: 'filed', version: 1 });
    expect(await s.service.sign(sessionId, { ...request, expectedVersion: 1 })).toMatchObject({
      status: 'signed',
      version: 2,
    });
    expect(await s.service.queue(sessionId)).toHaveLength(1);
    expect(
      (await s.service.audit(sessionId)).some((record) => record.action === 'document-filed'),
    ).toBe(true);
    const consentEvents = s.db.tables.get('portal_intake.intake_event') ?? [];
    const subjectLink = consentEvents.find((row) => row['event_type'] === 'subject-linked');
    expect(subjectLink).toMatchObject({
      intake_ref: result.intakeRef,
      governed_person_ref: patient,
      source_event_id: `consent-${request.documentId.slice('document-'.length)}`,
    });
    expect(
      consentEvents.find((row) => row['event_id'] === subjectLink?.['source_event_id'])?.[
        'event_type'
      ],
    ).toBe('collection-consent-granted');
    const auditRows = s.db.tables.get('audit_evidence.audit_event') ?? [];
    const filed = auditRows.find((row) => row['audit_id'] === `${request.documentId}-filed`);
    const decision = auditRows.find(
      (row) => row['audit_id'] === `${request.documentId}-filed-decision`,
    );
    expect(decision).toMatchObject({
      stream: 'authority-decision',
      action: 'capability-check',
      decision: 'allow',
      actor_ref: actor,
      correlation_ref: `${request.documentId}-filed`,
    });
    expect(JSON.parse(String(decision?.['detail']))).toMatchObject({
      capability_id: 'documents.intake',
      grant_state: 'simulated',
    });
    // Decision first: the filed row links to it in the tenant-day chain.
    expect(filed?.['prev_hash']).toBe(decision?.['entry_hash']);
  });

  it('a second filing refuses without a second decision row', async () => {
    const s = setup();
    const result = await s.service.submit(sessionId, submission);
    const request = { documentId: result.documentId as string };
    await s.service.file(sessionId, request);
    await refusesWithoutWrites(
      s,
      () => s.service.file(sessionId, request),
      'Only quarantined uploads can be filed',
    );
    expect(
      s.db.tables
        .get('audit_evidence.audit_event')
        ?.filter((row) => row['stream'] === 'authority-decision')
        .map((row) => row['audit_id']),
    ).toEqual([result.intakeRef, `${request.documentId}-filed-decision`]);
  });

  it.each(deniedGrants)(
    'a $name documents.intake grant denies filing and audits the denial',
    async ({ grantState, change }) => {
      const s = setup();
      const result = await s.service.submit(sessionId, submission);
      const request = { documentId: result.documentId as string };
      const ctx = context();
      s.setContext({ ...ctx, grants: change(ctx.grants, 'documents.intake') });
      await deniedWithOneAuditRow(
        s,
        () => s.service.file(sessionId, request),
        'documents.intake',
        grantState,
      );
      expect(await s.service.document(sessionId, request)).toMatchObject({
        status: 'quarantined',
        version: 0,
      });
      // Control: same document and clock; only the grant changes back.
      s.setContext(context());
      expect(await s.service.file(sessionId, request)).toMatchObject({ status: 'filed' });
    },
  );

  it.each(deniedGrants)(
    'a $name documents.records grant denies signing and audits the denial',
    async ({ grantState, change }) => {
      const s = setup();
      const docId = await filedFixture(s);
      const request = { documentId: docId, expectedVersion: 1 };
      const ctx = context();
      s.setContext({ ...ctx, grants: change(ctx.grants, 'documents.records') });
      await deniedWithOneAuditRow(
        s,
        () => s.service.sign(sessionId, request),
        'documents.records',
        grantState,
      );
      expect(s.db.tables.get('documents.document_version')).toHaveLength(1);
      // Control: same document and clock; only the grant changes back.
      s.setContext(context());
      expect(await s.service.sign(sessionId, request)).toMatchObject({
        status: 'signed',
        version: 2,
      });
    },
  );

  it('consent withdrawn after a real filing refuses signing and keeps the filing', async () => {
    const s = setup();
    const result = await s.service.submit(sessionId, submission);
    const request = { documentId: result.documentId as string };
    await s.service.file(sessionId, request);
    s.setNow('2026-10-31T05:30:01Z');
    expect(await s.service.consent(sessionId, { ...request, granted: false })).toMatchObject({
      status: 'filed',
      version: 1,
      collectionConsent: 'declined',
    });
    const auditRows = () => s.db.tables.get('audit_evidence.audit_event') ?? [];
    expect(auditRows().map((row) => row['action'])).toContain('collection-consent-recorded');
    await refusesWithoutWrites(
      s,
      () => s.service.sign(sessionId, { ...request, expectedVersion: 1 }),
      'Current collection consent',
    );
    expect(s.db.tables.get('documents.document_version')).toHaveLength(1);
    expect(auditRows().map((row) => row['audit_id'])).not.toContain(`${request.documentId}-signed`);
    expect(await s.service.document(sessionId, request)).toMatchObject({
      status: 'filed',
      collectionConsent: 'declined',
    });
    // The withdrawal adds evidence and leaves the filed subject link standing.
    expect(
      s.db.tables
        .get('portal_intake.intake_event')
        ?.filter((row) => row['event_type'] === 'subject-linked'),
    ).toHaveLength(1);
  });
});
