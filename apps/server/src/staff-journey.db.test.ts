import { randomBytes } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { InMemoryBlobStore } from '../../../modules/documents/src/blob.js';
import type { DurableBlobStorage } from '../../../modules/documents/src/durable-blob-session.js';
import { createStaffScenario, wholeSecondNow } from './staff-main.js';
import {
  createNativeStaffJourneyDependencies,
  createStaffJourneyService,
  StaffJourneyError,
  type StaffIntakeRequest,
} from './staff-journey.js';

// WP-STAFF-DBTEST part A: the staff journey service as the staff entry composes it (native
// session loader, tenant transaction, grants read by createStaffScenario) over a real pool of
// the restricted application role, on a seeded database. Seeded grants: portal.intake simulated,
// documents.intake scaffolded, so an intake is taken in and its filing is refused. No grant is
// moved and no capability event is written. Blobs are in memory: an owned db slot has no object
// store. The session row this run inserts is removed afterwards; the intake, document, work item
// and audit rows stay (append-only stores), with ids unique to the run.
const host = process.env['PRACTICEHUB_DB_HOST'];
const port = Number(process.env['PRACTICEHUB_DB_PORT']);
if (
  !host ||
  !['127.0.0.1', '::1'].includes(host) ||
  !Number.isInteger(port) ||
  port < 1 ||
  port > 65535
)
  throw new Error('Explicit prepared loopback endpoint required');

const tenantId = 'northwind-synthetic';
const otherTenantId = 'riverbend-synthetic';
const run = randomBytes(6).toString('hex');
const sessionId = `nsn-staff-journey-dbtest-${run}`;

const connection = { host, port, database: 'practicehub' };
const owner = new pg.Client({
  ...connection,
  user: 'practicehub',
  password: 'practicehub_synthetic_local',
});
const appLogin = {
  ...connection,
  user: 'practicehub_app',
  password: 'practicehub_app_synthetic_local',
};
/** What the service uses: the staff entry's pool of the restricted application role. */
const pool = new pg.Pool({ ...appLogin, max: 2 });
/** A second application connection, for reading back what the service committed. */
const reader = new pg.Client(appLogin);

const blobs = new InMemoryBlobStore();
const storage: DurableBlobStorage = {
  async write(input) {
    return blobs.put(input);
  },
  async read(ref) {
    return blobs.get(ref);
  },
};

const service = createStaffJourneyService({
  ...createNativeStaffJourneyDependencies({
    pool,
    // Every id of this run maps to the tenant, so an id without a row is refused by the
    // database read, not by this map. Other ids are refused by the map, as in staff-main.
    tenantForSession: (id) => (id.startsWith(sessionId) ? tenantId : null),
    scenarioForSession: createStaffScenario(
      { subjectPersonId: 'np-alex-rivera', subjectEndpointId: 'nce-alex-portal-email' },
      pool,
      wholeSecondNow,
    ),
    blobStorage: () => storage,
    now: wholeSecondNow,
  }),
  persistence: { database: 'postgres', blobs: 'volatile' },
});

const intake: StaffIntakeRequest = {
  requestId: `dbtest-${run}`,
  collectionConsent: true,
  contactEmail: 'casey@example.invalid',
  urgency: 'routine',
  documentText: `patient-name: synthetic db test document ${run}`,
};

/**
 * Northwind rows (`$1` is always northwind), read as `practicehub_app` with the row-level
 * security context bound to `bound`. Bound to the other tenant, the same query must see none.
 */
async function rows(bound: string, sql: string, params: readonly unknown[]) {
  await reader.query('BEGIN READ ONLY');
  try {
    await reader.query(`SET LOCAL practicehub.tenant_id = '${bound}'`);
    return (await reader.query(sql, [tenantId, ...params])).rows as Record<string, unknown>[];
  } finally {
    await reader.query('ROLLBACK');
  }
}

const audits = () =>
  rows(
    tenantId,
    `SELECT audit_id, stream, action, actor_ref, decision, detail, synthetic
       FROM audit_evidence.audit_event WHERE tenant_id = $1 ORDER BY chain_day, chain_seq`,
    [],
  );

/** Runs one call and returns its outcome with the audit rows it added. */
async function served<T>(call: () => Promise<T>) {
  const before = await audits();
  let result: T | undefined;
  let error: unknown;
  try {
    result = await call();
  } catch (caught) {
    error = caught;
  }
  const after = await audits();
  expect(after.slice(0, before.length)).toEqual(before);
  return { result, error, added: after.slice(before.length) };
}

function refusal(error: unknown) {
  expect(error).toBeInstanceOf(StaffJourneyError);
  const { code, message } = error as StaffJourneyError;
  return { code, message };
}

const grants = () =>
  owner.query(
    `SELECT capability_id, state, since_event_id FROM platform_core.capability_grant
      WHERE tenant_id = $1 AND scope_key = '(root)' ORDER BY capability_id`,
    [tenantId],
  );
const events = () =>
  owner.query(
    'SELECT count(*)::int AS n FROM platform_core.capability_event WHERE tenant_id = $1',
    [tenantId],
  );
let grantsAtStart: unknown;
let eventsAtStart: unknown;

beforeAll(async () => {
  await owner.connect();
  await reader.connect();
  const role = await reader.query(
    'SELECT current_user AS name, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
  );
  expect(role.rows).toEqual([{ name: 'practicehub_app', rolsuper: false, rolbypassrls: false }]);
  const start = await grants();
  const state = (id: string) => start.rows.find((row) => row['capability_id'] === id)?.['state'];
  // Part A needs the seeded grants. A database the staff journey activated is part B's.
  if (state('portal.intake') !== 'simulated' || state('documents.intake') !== 'scaffolded')
    throw new Error('Seeded grants required: portal.intake simulated, documents.intake scaffolded');
  grantsAtStart = start.rows;
  eventsAtStart = (await events()).rows;
  // Host clock, whole second, as the launcher writes it; never the database's now().
  const startedAt = wholeSecondNow();
  await owner.query(
    `INSERT INTO identity.auth_session
       (tenant_id, session_id, person_id, principal, staff_account_id, device_id,
        assurance, status, created_at, last_activity_at, step_up_at, revoked_reason, synthetic)
     VALUES ($1, $2, 'np-morgan-lee', 'staff', 'nsa-morgan-lee', 'nde-morgan-workstation',
             'aal2', 'active', $3, $3, NULL, NULL, true)`,
    [tenantId, sessionId, startedAt],
  );
});

afterAll(async () => {
  try {
    await owner.query(
      'DELETE FROM identity.auth_session WHERE tenant_id = $1 AND session_id = $2',
      [tenantId, sessionId],
    );
  } finally {
    await pool.end();
    await reader.end();
    await owner.end();
  }
});

let submitted: { intakeRef: string; documentId: string; workItemRef: string };

// Read-back queries; `$1` is always northwind (see `rows`).
const submission = `SELECT intake_ref, status, work_item_ref FROM portal_intake.intake_submission
                     WHERE tenant_id = $1 AND intake_ref = $2`;
const state = `SELECT document_id, status FROM documents.document_state
                WHERE tenant_id = $1 AND document_id = $2`;
const versions = `SELECT version_event_id FROM documents.document_version
                   WHERE tenant_id = $1 AND document_id = $2`;
const workItem = `SELECT work_item_id, origin, subject_ref, owner_ref FROM events.work_item
                   WHERE tenant_id = $1 AND work_item_id = $2`;
const consent = `SELECT event_id, event_type FROM portal_intake.intake_event
                  WHERE tenant_id = $1 AND intake_ref = $2 ORDER BY occurred_at, event_id`;

describe('staff journey service over a real database (seeded grants)', () => {
  // what_bug_this_catches: a status built from configuration instead of the database session.
  it('reports the live session from the database', async () => {
    const { result, added } = await served(() => service.status(sessionId));
    expect(result).toEqual({
      mode: 'synthetic-simulated',
      tenantId,
      actorRef: 'np-morgan-lee',
      identity: 'verified',
      persistence: { database: 'postgres', blobs: 'volatile' },
    });
    expect(added).toEqual([]);
  });

  // what_bug_this_catches: a session accepted because its tenant is known, without a row.
  it('refuses a session id that has no database row', async () => {
    const { error, added } = await served(() => service.status(`${sessionId}-unknown`));
    expect(refusal(error)).toEqual({
      code: 'unauthorized',
      message: 'Active synthetic AAL2 staff session required',
    });
    expect(added).toEqual([]);
  });

  it('refuses a session id the entry does not know, before the database', async () => {
    const { error, added } = await served(() => service.status('nsn-not-this-run'));
    expect(refusal(error).code).toBe('unauthorized');
    expect(added).toEqual([]);
  });

  // what_bug_this_catches: an intake answered as submitted that the database never committed,
  // or committed rows another tenant can read.
  it('takes in an intake: submission, work item and quarantined document, one audit row', async () => {
    const { result, error, added } = await served(() => service.submit(sessionId, intake));
    expect(error).toBeUndefined();
    expect(result).toEqual({
      outcome: 'submitted',
      intakeRef: expect.stringMatching(/^intake-[a-f0-9]{24}$/),
      documentId: expect.stringMatching(/^document-[a-f0-9]{24}$/),
      workItemRef: expect.any(String),
    });
    submitted = result as typeof submitted;
    expect(submitted.documentId.slice('document-'.length)).toBe(
      submitted.intakeRef.slice('intake-'.length),
    );
    expect(added).toEqual([
      {
        audit_id: submitted.intakeRef,
        stream: 'authority-decision',
        action: 'capability-check',
        actor_ref: 'np-morgan-lee',
        decision: 'allow',
        detail: expect.objectContaining({
          capability_id: 'portal.intake',
          grant_state: 'simulated',
          checkpoint: 'drain',
        }),
        synthetic: true,
      },
    ]);

    expect(await rows(tenantId, submission, [submitted.intakeRef])).toEqual([
      {
        intake_ref: submitted.intakeRef,
        status: 'submitted',
        work_item_ref: submitted.workItemRef,
      },
    ]);
    expect(await rows(tenantId, state, [submitted.documentId])).toEqual([
      { document_id: submitted.documentId, status: 'quarantined' },
    ]);
    expect(await rows(tenantId, versions, [submitted.documentId])).toEqual([]);
    expect(await rows(tenantId, workItem, [submitted.workItemRef])).toEqual([
      {
        work_item_id: submitted.workItemRef,
        origin: 'admin',
        subject_ref: submitted.intakeRef,
        owner_ref: 'np-morgan-lee',
      },
    ]);
    // The collection consent is an intake event (portal_intake.ports appendCollectionConsent).
    expect(await rows(tenantId, consent, [submitted.intakeRef])).toEqual([
      {
        event_id: `consent-${submitted.intakeRef.slice('intake-'.length)}`,
        event_type: 'collection-consent-granted',
      },
    ]);

    // The same northwind queries, with the context bound to the other tenant, see none of it.
    expect(await rows(otherTenantId, submission, [submitted.intakeRef])).toEqual([]);
    expect(await rows(otherTenantId, state, [submitted.documentId])).toEqual([]);
    expect(await rows(otherTenantId, workItem, [submitted.workItemRef])).toEqual([]);
    expect(await rows(otherTenantId, consent, [submitted.intakeRef])).toEqual([]);
  });

  // what_bug_this_catches: a retry that writes a second intake, work item or audit row.
  it('answers the same intake again from the database and writes nothing', async () => {
    const counted = async () => ({
      submissions: await rows(tenantId, submission, [submitted.intakeRef]),
      workItems: await rows(tenantId, workItem, [submitted.workItemRef]),
      consents: await rows(tenantId, consent, [submitted.intakeRef]),
    });
    const before = await counted();
    const { result, error, added } = await served(() => service.submit(sessionId, intake));
    expect(error).toBeUndefined();
    expect(result).toEqual({ outcome: 'submitted', ...submitted });
    expect(added).toEqual([]);
    expect(await counted()).toEqual(before);
  });

  it('reads the document back as quarantined', async () => {
    const { result, added } = await served(() =>
      service.document(sessionId, { documentId: submitted.documentId }),
    );
    expect(result).toEqual({
      documentId: submitted.documentId,
      status: 'quarantined',
      version: 0,
      collectionConsent: 'granted',
      signatureMode: 'synthetic-simulator',
    });
    expect(added).toEqual([]);
  });

  // what_bug_this_catches: filing allowed by a scaffolded grant, or a refusal without its record.
  it('refuses filing under the scaffolded grant, leaves exactly one deny row', async () => {
    const { error, added } = await served(() =>
      service.file(sessionId, { documentId: submitted.documentId }),
    );
    expect(refusal(error)).toEqual({ code: 'refused', message: 'Capability denied' });
    expect(added).toEqual([
      {
        audit_id: expect.stringMatching(/^deny-[0-9a-f-]{36}$/),
        stream: 'authority-decision',
        action: 'capability-check',
        actor_ref: 'np-morgan-lee',
        decision: 'deny',
        detail: expect.objectContaining({
          capability_id: 'documents.intake',
          grant_state: 'scaffolded',
          checkpoint: 'drain',
        }),
        synthetic: true,
      },
    ]);
    const after = await service.document(sessionId, { documentId: submitted.documentId });
    expect(after).toMatchObject({ status: 'quarantined', version: 0 });
    expect(await rows(tenantId, versions, [submitted.documentId])).toEqual([]);
    expect(
      await rows(
        otherTenantId,
        'SELECT audit_id FROM audit_evidence.audit_event WHERE tenant_id = $1 AND audit_id = ANY($2::text[])',
        [[submitted.intakeRef, added[0]?.['audit_id']]],
      ),
    ).toEqual([]);
    // Nothing moved the grants or wrote a capability event.
    expect((await grants()).rows).toEqual(grantsAtStart);
    expect((await events()).rows).toEqual(eventsAtStart);
  });

  // what_bug_this_catches: a service that caches a session past its revocation.
  it('stops serving once the session row is revoked', async () => {
    await owner.query(
      `UPDATE identity.auth_session SET status = 'revoked', revoked_reason = 'db-test'
        WHERE tenant_id = $1 AND session_id = $2`,
      [tenantId, sessionId],
    );
    const { error, added } = await served(() =>
      service.document(sessionId, { documentId: submitted.documentId }),
    );
    expect(refusal(error).code).toBe('unauthorized');
    expect(added).toEqual([]);
  });
});
