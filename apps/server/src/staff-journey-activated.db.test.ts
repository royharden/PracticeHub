import { randomBytes } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { InMemoryBlobStore } from '../../../modules/documents/src/blob.js';
import type { DurableBlobStorage } from '../../../modules/documents/src/durable-blob-session.js';
import {
  assertFreshThrowaway,
  journeyActivationSql,
  throwawayTarget,
  traceDbPhase,
} from './db-test-throwaway.fixture.js';
import { createStaffScenario, wholeSecondNow } from './staff-main.js';
import {
  createNativeStaffJourneyDependencies,
  createStaffJourneyService,
  StaffJourneyError,
  type StaffIntakeRequest,
} from './staff-journey.js';

// WP-STAFF-DBTEST-B (in WP-DBTEST-THROWAWAY): filing and signing on a real database. This needs
// documents.intake and documents.records simulated, so it runs only on a throwaway copy of a
// seeded database. Vitest supplies a generated copy name and drops the copy after the run. The owner
// role applies the staff journey's own activation step first, as tools/scripts/local-staff.mjs
// does. Nothing is cleaned up here: no capability event is deleted, no grant restored.
const { host, port, database } = throwawayTarget(inject('staffCopy'));

const tenantId = 'northwind-synthetic';
const otherTenantId = 'riverbend-synthetic';
const run = randomBytes(6).toString('hex');
const sessionId = `nsn-staff-signing-dbtest-${run}`;

const connection = { host, port, database };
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
const pool = new pg.Pool({ ...appLogin, max: 2 });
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
    tenantForSession: (id) => (id === sessionId ? tenantId : null),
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
  requestId: `signing-${run}`,
  collectionConsent: true,
  contactEmail: 'casey@example.invalid',
  urgency: 'routine',
  documentText: `patient-name: synthetic signing db test ${run}`,
};

/** Northwind rows (`$1`), read as `practicehub_app` with the RLS context bound to `bound`. */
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
    `SELECT audit_id, decision, actor_ref, synthetic
       FROM audit_evidence.audit_event WHERE tenant_id = $1 ORDER BY chain_day, chain_seq`,
    [],
  );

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

const state = `SELECT status, matched_person_ref FROM documents.document_state
                WHERE tenant_id = $1 AND document_id = $2`;
const versions = `SELECT version_no, kind FROM documents.document_version
                   WHERE tenant_id = $1 AND document_id = $2 ORDER BY version_no`;

beforeAll(async () => {
  await traceDbPhase('owner-connect', () => owner.connect());
  await assertFreshThrowaway(owner, database);
  await traceDbPhase('apply-activation', () => owner.query(journeyActivationSql()));
  const active = await traceDbPhase('read-grants', () =>
    owner.query(
      `SELECT capability_id, state FROM platform_core.capability_grant
      WHERE tenant_id = $1 AND scope_key = '(root)'
        AND capability_id IN ('documents.intake', 'documents.records') ORDER BY capability_id`,
      [tenantId],
    ),
  );
  expect(active.rows).toEqual([
    { capability_id: 'documents.intake', state: 'simulated' },
    { capability_id: 'documents.records', state: 'simulated' },
  ]);
  await traceDbPhase('reader-connect', () => reader.connect());
  const startedAt = wholeSecondNow();
  await traceDbPhase('insert-session', () =>
    owner.query(
      `INSERT INTO identity.auth_session
       (tenant_id, session_id, person_id, principal, staff_account_id, device_id,
        assurance, status, created_at, last_activity_at, step_up_at, revoked_reason, synthetic)
     VALUES ($1, $2, 'np-morgan-lee', 'staff', 'nsa-morgan-lee', 'nde-morgan-workstation',
             'aal2', 'active', $3, $3, NULL, NULL, true)`,
      [tenantId, sessionId, startedAt],
    ),
  );
});

afterAll(async () => {
  // The runner drops the whole database; this only closes the connections it needs gone.
  await traceDbPhase('pool-end', () => pool.end());
  await traceDbPhase('reader-end', () => reader.end());
  await traceDbPhase('owner-end', () => owner.end());
});

let documentId: string;

describe('staff journey filing and signing on a throwaway database', () => {
  it('takes in an intake under the activated grants', async () => {
    const result = await service.submit(sessionId, intake);
    expect(result).toMatchObject({ outcome: 'submitted' });
    documentId = result.documentId as string;
    expect(await rows(tenantId, state, [documentId])).toEqual([
      { status: 'quarantined', matched_person_ref: null },
    ]);
  });

  it('refuses signing before filing, with no new version', async () => {
    const { error } = await served(() =>
      service.sign(sessionId, { documentId, expectedVersion: 1 }),
    );
    expect(refusal(error)).toEqual({
      code: 'refused',
      message: 'File first and sign the current unsigned version',
    });
    expect(await rows(tenantId, versions, [documentId])).toEqual([]);
  });

  // what_bug_this_catches: a filing answered as done that wrote no version or no audit pair.
  it('files the quarantined upload: version 1, matched to the verified person, two audit rows', async () => {
    const { result, error, added } = await served(() => service.file(sessionId, { documentId }));
    expect(error).toBeUndefined();
    expect(result).toEqual({
      documentId,
      status: 'filed',
      version: 1,
      collectionConsent: 'granted',
      signatureMode: 'synthetic-simulator',
    });
    expect(await rows(tenantId, state, [documentId])).toEqual([
      { status: 'filed', matched_person_ref: 'np-alex-rivera' },
    ]);
    expect(await rows(tenantId, versions, [documentId])).toEqual([
      { version_no: 1, kind: 'original' },
    ]);
    expect(added.map((row) => [row['audit_id'], row['decision']])).toEqual([
      [`${documentId}-filed-decision`, 'allow'],
      [`${documentId}-filed`, 'allow'],
    ]);
  });

  // what_bug_this_catches: a signature over a version the caller did not see.
  it('refuses a stale expected version, with no new version', async () => {
    const { error } = await served(() =>
      service.sign(sessionId, { documentId, expectedVersion: 2 }),
    );
    expect(refusal(error)).toEqual({
      code: 'refused',
      message: 'File first and sign the current unsigned version',
    });
    expect(await rows(tenantId, versions, [documentId])).toEqual([
      { version_no: 1, kind: 'original' },
    ]);
  });

  it('signs the current version: an e-sign execution as version 2, one audit row', async () => {
    const { result, error, added } = await served(() =>
      service.sign(sessionId, { documentId, expectedVersion: 1 }),
    );
    expect(error).toBeUndefined();
    expect(result).toMatchObject({ documentId, status: 'signed', version: 2 });
    expect(await rows(tenantId, versions, [documentId])).toEqual([
      { version_no: 1, kind: 'original' },
      { version_no: 2, kind: 'esign-execution' },
    ]);
    expect(added).toEqual([
      {
        audit_id: `${documentId}-signed`,
        decision: 'allow',
        actor_ref: 'np-morgan-lee',
        synthetic: true,
      },
    ]);
  });

  it('refuses signing a signed version again, with no new version or audit row', async () => {
    const { error, added } = await served(() =>
      service.sign(sessionId, { documentId, expectedVersion: 2 }),
    );
    expect(refusal(error).code).toBe('refused');
    expect(added).toEqual([]);
    expect(await rows(tenantId, versions, [documentId])).toHaveLength(2);
  });

  it("keeps all of it out of the other tenant's context", async () => {
    expect(await rows(otherTenantId, state, [documentId])).toEqual([]);
    expect(await rows(otherTenantId, versions, [documentId])).toEqual([]);
  });
});
