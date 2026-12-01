import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { createActivationAdminHandler } from './activation-admin-host.js';
import { adminSnapshotPath, adminTransitionPath } from './activation-console-synthetic-http.js';
import { assertFreshThrowaway, throwawayTarget } from './db-test-throwaway.fixture.js';

// WP-077 transitions on a real database (WP-DBTEST-THROWAWAY). The cases that commit a
// capability transition live here, on a throwaway copy of a seeded database that the runner
// drops afterwards. Nothing is cleaned up: no capability event is deleted and no grant is put
// back. The read and refusal cases stay in activation-admin-host.db.test.ts, on the plain slot.
const { host, port, database } = throwawayTarget(inject('adminCopy'));

const tenantId = 'northwind-synthetic';
const capabilityId = 'documents.intake';
const origin = 'http://127.0.0.1:20189';
const run = randomBytes(6).toString('hex');
const adminSessionId = `nsn-admin-activated-dbtest-${run}`;
const staffSessionId = `nsn-staff-activated-dbtest-${run}`;
const cookie = randomBytes(32).toString('hex');
const csrf = randomBytes(32).toString('hex');
const target = { tenantId, capabilityId, targetState: 'simulated', scope: {} } as const;
// Same shape as the launcher's fixed catalog: one approval, one receipt, one revoked receipt.
const enrollment = {
  admin: { sessionId: adminSessionId, personId: 'np-riley-chen', accountId: 'nsa-riley-chen' },
  ordinaryStaff: { personId: 'np-morgan-lee', accountId: 'nsa-morgan-lee' },
  cookie,
  csrf,
  catalog: [
    {
      ...target,
      id: 'approval-architecture',
      validity: 'valid',
      payload: {
        kind: 'approval',
        approval: { role: 'architecture', approverRef: 'synthetic-reviewer' },
      },
    },
    {
      ...target,
      id: 'receipt-current',
      validity: 'valid',
      payload: { kind: 'evidence', evidenceRef: 'synthetic:receipt' },
    },
    {
      ...target,
      id: 'receipt-revoked',
      validity: 'revoked',
      payload: { kind: 'evidence', evidenceRef: 'synthetic:receipt-revoked' },
    },
  ],
  suggested: { approvalIds: ['approval-architecture'], evidenceIds: ['receipt-current'] },
  rollbackRef: 'synthetic:rollback',
} as const;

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

interface GrantRow {
  readonly row: Record<string, unknown>;
  readonly xmin: string;
}

async function readAsApp<T>(
  sql: string,
  values: readonly unknown[] = [],
  readerTenant = tenantId,
): Promise<T[]> {
  await reader.query('BEGIN READ ONLY');
  try {
    await reader.query("SELECT set_config('practicehub.tenant_id', $1, true)", [readerTenant]);
    return (await reader.query(sql, [...values])).rows as T[];
  } finally {
    await reader.query('ROLLBACK');
  }
}

async function grant(): Promise<GrantRow> {
  const rows = await readAsApp<GrantRow>(
    `SELECT to_jsonb(g) AS row, g.xmin::text AS xmin FROM platform_core.capability_grant g
      WHERE tenant_id = $1 AND capability_id = $2 AND scope_key = '(root)'`,
    [tenantId, capabilityId],
  );
  if (rows.length !== 1 || !rows[0]) throw new Error('Seeded documents.intake grant missing');
  return rows[0];
}

function events(): Promise<Record<string, unknown>[]> {
  return readAsApp(
    `SELECT event_id, from_state, to_state, initiator_ref, approvals, evidence_refs,
            rollback_ref, synthetic
       FROM platform_core.capability_event
      WHERE tenant_id = $1 AND capability_id = $2 AND scope_key = '(root)' ORDER BY seq`,
    [tenantId, capabilityId],
  );
}

function audits(): Promise<Record<string, unknown>[]> {
  return readAsApp(
    `SELECT audit_id, stream, action, actor_ref, subject_ref, decision, correlation_ref, detail,
            synthetic
       FROM audit_evidence.audit_event WHERE tenant_id = $1 ORDER BY chain_day, chain_seq`,
    [tenantId],
  );
}

async function auditsSince(before: readonly Record<string, unknown>[]) {
  const after = await audits();
  expect(after.slice(0, before.length)).toEqual(before);
  return after.slice(before.length);
}

function sessionInsert(sessionId: string, person: string, account: string, device: string) {
  // Host clock, whole second, as the launcher writes it; never the database's now().
  const startedAt = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString();
  return owner.query(
    `INSERT INTO identity.auth_session
       (tenant_id, session_id, person_id, principal, staff_account_id, device_id,
        assurance, status, created_at, last_activity_at, step_up_at, revoked_reason, synthetic)
     VALUES ($1, $2, $3, 'staff', $4, $5, 'aal2', 'active', $6, $6, NULL, NULL, true)`,
    [tenantId, sessionId, person, account, device, startedAt],
  );
}

const webRoot = tmpdir();
const handle = createActivationAdminHandler({
  origin,
  staffSessionId,
  enrollment,
  pool,
  webRoot,
});
const adminCookie = `ph_activation_admin=${cookie}`;

function snapshot() {
  return handle(new Request(origin + adminSnapshotPath, { headers: { cookie: adminCookie } }));
}

function transition(evidenceIds: readonly string[]) {
  return handle(
    new Request(origin + adminTransitionPath, {
      method: 'POST',
      headers: {
        origin,
        cookie: adminCookie,
        'content-type': 'application/json',
        'x-activation-admin-csrf': csrf,
      },
      body: JSON.stringify({
        tenantId,
        moduleId: capabilityId,
        targetState: 'simulated',
        approvalIds: ['approval-architecture'],
        evidenceIds,
      }),
    }),
  );
}

interface Snapshot {
  modules: {
    moduleId: string;
    currentState: string;
    allowedTransitions: { targetState: string; permitted: boolean }[];
  }[];
}
async function intake(response: Response) {
  expect(response.status).toBe(200);
  const body = (await response.json()) as Snapshot;
  const row = body.modules.find((module) => module.moduleId === capabilityId);
  if (!row) throw new Error('documents.intake missing from the snapshot');
  return row;
}

beforeAll(async () => {
  await owner.connect();
  await assertFreshThrowaway(owner, database);
  await reader.connect();
  if ((await grant()).row['state'] !== 'scaffolded')
    throw new Error('documents.intake must be scaffolded on a fresh throwaway database');
  await sessionInsert(
    adminSessionId,
    'np-riley-chen',
    'nsa-riley-chen',
    'nde-riley-admin-workstation',
  );
  await sessionInsert(staffSessionId, 'np-morgan-lee', 'nsa-morgan-lee', 'nde-morgan-workstation');
});

afterAll(async () => {
  // The runner drops the whole database; this only closes the connections.
  await pool.end();
  await reader.end();
  await owner.end();
});

describe('activation administrator transitions on a throwaway database', () => {
  // what_bug_this_catches: an accepted transition that is not committed, or a grant that moves
  // without its event, approvals and evidence.
  it('commits an approved transition with its evidence, readable on another connection', async () => {
    const before = await grant();
    const eventsBefore = await events();
    const auditsBefore = await audits();
    const response = await transition(['receipt-current']);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'accepted', reasons: [] });

    const after = await grant();
    expect(after.xmin).not.toBe(before.xmin);
    expect(after.row).toEqual({
      ...before.row,
      state: 'simulated',
      since_event_id: after.row['since_event_id'],
      evidence_refs: ['synthetic:receipt'],
      rollback_ref: 'synthetic:rollback',
    });
    const eventId = String(after.row['since_event_id']);
    expect(eventId).not.toBe(String(before.row['since_event_id']));
    const eventsAfter = await events();
    expect(eventsAfter.slice(0, -1)).toEqual(eventsBefore);
    expect(eventsAfter.at(-1)).toEqual({
      event_id: eventId,
      from_state: 'scaffolded',
      to_state: 'simulated',
      initiator_ref: 'np-riley-chen',
      approvals: [{ role: 'architecture', approverRef: 'synthetic-reviewer' }],
      evidence_refs: ['synthetic:receipt'],
      rollback_ref: 'synthetic:rollback',
      synthetic: true,
    });
    // One audit row, committed with the event and the grant, naming that event. The event stays,
    // so the row's correlation stays true for as long as the database exists.
    expect(await auditsSince(auditsBefore)).toEqual([
      {
        audit_id: 'capability-transition-' + eventId,
        stream: 'capability-transition',
        action: 'capability-transition-recorded',
        actor_ref: 'np-riley-chen',
        subject_ref: null,
        decision: null,
        correlation_ref: eventId,
        detail: { capability_id: capabilityId, from_state: 'scaffolded', to_state: 'simulated' },
        synthetic: true,
      },
    ]);

    const linkedRows = `SELECT
      (SELECT count(*)::int FROM platform_core.capability_grant
        WHERE tenant_id = $1 AND capability_id = $2 AND scope_key = '(root)' AND since_event_id = $3) AS grants,
      (SELECT count(*)::int FROM platform_core.capability_event
        WHERE tenant_id = $1 AND event_id = $3) AS events,
      (SELECT count(*)::int FROM audit_evidence.audit_event
        WHERE tenant_id = $1 AND audit_id = $4 AND correlation_ref = $3) AS audits`;
    const keys = [tenantId, capabilityId, eventId, 'capability-transition-' + eventId];
    expect(await readAsApp(linkedRows, keys)).toEqual([{ grants: 1, events: 1, audits: 1 }]);
    expect(await readAsApp(linkedRows, keys, 'riverbend-synthetic')).toEqual([
      { grants: 0, events: 0, audits: 0 },
    ]);

    const row = await intake(await snapshot());
    expect(row.currentState).toBe('simulated');
    expect(row.allowedTransitions.every((offer) => !offer.permitted)).toBe(true);
  });

  // what_bug_this_catches: a repeated request appending a second event or moving the grant again.
  it('refuses the same transition a second time, with one refusal row and no other write', async () => {
    const before = await grant();
    const eventsBefore = await events();
    const auditsBefore = await audits();
    const response = await transition(['receipt-current']);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ status: 'refused', reasons: ['illegal-transition'] });
    expect(await grant()).toEqual(before);
    expect(await events()).toEqual(eventsBefore);
    const added = await auditsSince(auditsBefore);
    expect(added).toEqual([
      {
        audit_id: expect.stringMatching(/^activation-refused-[0-9a-f-]{36}$/),
        stream: 'authority-decision',
        action: 'capability-transition-refused',
        actor_ref: 'np-riley-chen',
        subject_ref: null,
        decision: 'deny',
        correlation_ref: null,
        detail: {
          capability_id: capabilityId,
          grant_state: 'simulated',
          checkpoint: 'activation-console-transition',
          to_state: 'simulated',
          refusal_codes: 'illegal-transition',
        },
        synthetic: true,
      },
    ]);
    const denialQuery =
      'SELECT audit_id FROM audit_evidence.audit_event WHERE tenant_id = $1 AND audit_id = $2';
    const denialKey = [tenantId, added[0]?.['audit_id']];
    expect(await readAsApp(denialQuery, denialKey)).toEqual([{ audit_id: denialKey[1] }]);
    expect(await readAsApp(denialQuery, denialKey, 'riverbend-synthetic')).toEqual([]);
  });
});
