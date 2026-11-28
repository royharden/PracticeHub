import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createActivationAdminHandler } from './activation-admin-host.js';
import { adminSnapshotPath, adminTransitionPath } from './activation-console-synthetic-http.js';

// WP-077 on a real database: the activation administrator's handler, as the staff entry builds
// it, over a real pool of the restricted application role. The transition is committed for
// real and read back on a second connection. Afterwards the owner role puts the grant back,
// removes the one event this run appended and the two session rows it inserted, so a prepared
// database can run this file again and other suites see the seeded registry.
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
const capabilityId = 'documents.intake';
const origin = 'http://127.0.0.1:20189';
const run = randomBytes(6).toString('hex');
const adminSessionId = `nsn-admin-dbtest-${run}`;
const staffSessionId = `nsn-staff-dbtest-${run}`;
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
/** What the handler uses: the staff entry's pool of the restricted application role. */
const pool = new pg.Pool({ ...appLogin, max: 2 });
/** A second application connection, for reading back what the handler committed. */
const reader = new pg.Client(appLogin);

interface GrantRow {
  readonly row: Record<string, unknown>;
  readonly xmin: string;
}
let seeded: GrantRow | undefined;
const appendedEvents = new Set<string>();

/** Reads as `practicehub_app` under row-level security, in its own read-only transaction. */
async function readAsApp<T>(sql: string, values: readonly unknown[] = []): Promise<T[]> {
  await reader.query('BEGIN READ ONLY');
  try {
    await reader.query(`SET LOCAL practicehub.tenant_id = '${tenantId}'`);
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

async function events(): Promise<Record<string, unknown>[]> {
  return readAsApp(
    `SELECT event_id, from_state, to_state, initiator_ref, approvals, evidence_refs,
            rollback_ref, synthetic
       FROM platform_core.capability_event
      WHERE tenant_id = $1 AND capability_id = $2 AND scope_key = '(root)' ORDER BY seq`,
    [tenantId, capabilityId],
  );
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

function handlerFor(admin: (typeof enrollment)['admin']) {
  // `webRoot` is for the console page only; no built page here, and these tests do not ask for it.
  const options = {
    origin,
    staffSessionId,
    enrollment: { ...enrollment, admin },
    pool,
    webRoot: tmpdir(),
  };
  return createActivationAdminHandler(options);
}

const handle = handlerFor(enrollment.admin);
const adminCookie = `ph_activation_admin=${cookie}`;

function snapshot(handler = handle, cookieHeader: string | null = adminCookie) {
  return handler(
    new Request(
      origin + adminSnapshotPath,
      cookieHeader ? { headers: { cookie: cookieHeader } } : {},
    ),
  );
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
  await reader.connect();
  seeded = await grant();
  // The local staff journey activates documents.intake on its own database. This suite needs
  // the seeded registry; it does not reset a grant that something else moved.
  if (seeded.row['state'] !== 'scaffolded')
    throw new Error(
      `documents.intake is '${String(seeded.row['state'])}', not 'scaffolded': run this suite on a freshly seeded database, not a staff-journey database`,
    );
  await sessionInsert(
    adminSessionId,
    'np-riley-chen',
    'nsa-riley-chen',
    'nde-riley-admin-workstation',
  );
  await sessionInsert(staffSessionId, 'np-morgan-lee', 'nsa-morgan-lee', 'nde-morgan-workstation');
});

afterAll(async () => {
  try {
    if (seeded) {
      const row = seeded.row;
      await owner.query(
        `UPDATE platform_core.capability_grant
            SET state = $3, since_event_id = $4, evidence_refs = $5::jsonb, rollback_ref = $6
          WHERE tenant_id = $1 AND capability_id = $2 AND scope_key = '(root)'`,
        [
          tenantId,
          capabilityId,
          row['state'],
          row['since_event_id'],
          JSON.stringify(row['evidence_refs']),
          row['rollback_ref'],
        ],
      );
      for (const eventId of appendedEvents)
        await owner.query(
          `DELETE FROM platform_core.capability_event
            WHERE tenant_id = $1 AND event_id = $2 AND initiator_ref = 'np-riley-chen'`,
          [tenantId, eventId],
        );
    }
    await owner.query(
      'DELETE FROM identity.auth_session WHERE tenant_id = $1 AND session_id = ANY($2::text[])',
      [tenantId, [adminSessionId, staffSessionId]],
    );
  } finally {
    await pool.end();
    await reader.end();
    await owner.end();
  }
});

describe('activation administrator over a real database', () => {
  it('runs as the restricted application role under row-level security', async () => {
    const [role] = await readAsApp<Record<string, unknown>>(
      `SELECT current_user AS name, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`,
    );
    expect(role).toEqual({ name: 'practicehub_app', rolsuper: false, rolbypassrls: false });
    // Without a tenant binding the same connection sees no grant at all.
    const unbound = await reader.query(
      'SELECT count(*)::int AS n FROM platform_core.capability_grant',
    );
    expect(unbound.rows[0]?.['n']).toBe(0);
  });

  // what_bug_this_catches: a snapshot answered from the enrollment instead of the grant rows.
  it('serves the snapshot from the seeded grants and offers the one transition', async () => {
    expect((await snapshot(handle, null)).status).toBe(401);
    const row = await intake(await snapshot());
    expect(row.currentState).toBe('scaffolded');
    expect(row.allowedTransitions).toEqual([
      expect.objectContaining({ targetState: 'simulated', permitted: true }),
    ]);
  });

  // what_bug_this_catches: ordinary staff's own live session row being usable as the admin
  // session when the enrollment names it.
  it("refuses ordinary staff's session row as the administrator's", async () => {
    const before = await grant();
    const asStaffRow = handlerFor({ ...enrollment.admin, sessionId: staffSessionId + '-x' });
    expect((await snapshot(asStaffRow)).status).toBe(503);
    // The enrolled id above has no row. Now the real case: a live row, owned by Morgan.
    await sessionInsert(
      staffSessionId + '-x',
      'np-morgan-lee',
      'nsa-morgan-lee',
      'nde-morgan-workstation',
    );
    try {
      const response = await snapshot(asStaffRow);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: 'snapshot-unavailable' });
    } finally {
      await owner.query(
        'DELETE FROM identity.auth_session WHERE tenant_id = $1 AND session_id = $2',
        [tenantId, staffSessionId + '-x'],
      );
    }
    expect(await grant()).toEqual(before);
  });

  // what_bug_this_catches: a revoked proof still moving the grant, or leaving an event behind.
  it('refuses a revoked proof and leaves the grant row and the event log untouched', async () => {
    const before = await grant();
    const eventsBefore = await events();
    const response = await transition(['receipt-revoked']);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ status: 'refused', reasons: ['revoked-proof'] });
    // Same content and same row version: no UPDATE reached the row.
    expect(await grant()).toEqual(before);
    expect(await events()).toEqual(eventsBefore);
    expect((await intake(await snapshot())).currentState).toBe('scaffolded');
  });

  // what_bug_this_catches: an accepted transition that is not committed, or a grant that moves
  // without its event, approvals and evidence.
  it('commits an approved transition with its evidence, readable on another connection', async () => {
    const before = await grant();
    const eventsBefore = await events();
    const response = await transition(['receipt-current']);
    const body: unknown = await response.json();
    const after = await grant();
    // Recorded before any assertion, so cleanup removes the event even when one fails.
    if (after.row['since_event_id'] !== before.row['since_event_id'])
      appendedEvents.add(String(after.row['since_event_id']));
    expect(response.status).toBe(200);
    expect(body).toEqual({ status: 'accepted', reasons: [] });

    expect(after.xmin).not.toBe(before.xmin);
    expect(after.row).toEqual({
      ...before.row,
      state: 'simulated',
      since_event_id: after.row['since_event_id'],
      evidence_refs: ['synthetic:receipt'],
      rollback_ref: 'synthetic:rollback',
    });
    const eventsAfter = await events();
    expect(eventsAfter.slice(0, -1)).toEqual(eventsBefore);
    expect(eventsAfter.at(-1)).toEqual({
      event_id: after.row['since_event_id'],
      from_state: 'scaffolded',
      to_state: 'simulated',
      initiator_ref: 'np-riley-chen',
      approvals: [{ role: 'architecture', approverRef: 'synthetic-reviewer' }],
      evidence_refs: ['synthetic:receipt'],
      rollback_ref: 'synthetic:rollback',
      synthetic: true,
    });

    const row = await intake(await snapshot());
    expect(row.currentState).toBe('simulated');
    expect(row.allowedTransitions.every((offer) => !offer.permitted)).toBe(true);
  });

  // what_bug_this_catches: a repeated request appending a second event or moving the grant again.
  it('refuses the same transition a second time without writing', async () => {
    const before = await grant();
    const eventsBefore = await events();
    const response = await transition(['receipt-current']);
    expect(response.status).toBe(403);
    expect(((await response.json()) as { status: string }).status).toBe('refused');
    expect(await grant()).toEqual(before);
    expect(await events()).toEqual(eventsBefore);
  });

  // what_bug_this_catches: a revoked administrator session still served from the cookie alone.
  it('stops serving once the administrator session row is revoked', async () => {
    await owner.query(
      `UPDATE identity.auth_session SET status = 'revoked', revoked_reason = 'db-test'
        WHERE tenant_id = $1 AND session_id = $2`,
      [tenantId, adminSessionId],
    );
    const before = await grant();
    expect((await snapshot()).status).toBe(503);
    const response = await transition(['receipt-current']);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'transition-unconfirmed' });
    expect(await grant()).toEqual(before);
  });
});
