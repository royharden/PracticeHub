import { createHash, randomBytes } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createMemberIntakeHandler } from './portal-intake-member-host.js';

// WP-043 on a real database: the member intake handler, as the staff entry builds it, over a
// real pool of the restricted application role, against the seeded governed intake (seed 025).
// The session rows this run inserts are removed afterwards by the owner role. The audit rows
// it appends stay: the audit log is a hash chain and is never edited, also not by a test.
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
const origin = 'http://127.0.0.1:20189';
const intakeRef = 'intake-member-seed-0001';
const patient = 'np-alex-rivera';
const run = randomBytes(6).toString('hex');
const memberSessionId = `nsn-member-dbtest-${run}`;
const staffSessionId = `nsn-staff-dbtest-${run}`;
const binding = randomBytes(32).toString('base64url');
const actorRef = `synthetic-portal:${patient}`;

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

// The staff entry's clock: whole seconds, no fraction (the audit record refuses a fraction).
const wholeSecondNow = () =>
  new Date(Math.floor(Date.now() / 1000) * 1000).toISOString().replace('.000Z', 'Z');

interface AuditRow {
  readonly audit_id: string;
  readonly stream: string;
  readonly action: string;
  readonly actor_ref: string;
  readonly subject_ref: string | null;
  readonly decision: string | null;
  readonly reason: string | null;
  readonly detail: Record<string, unknown>;
  readonly synthetic: boolean;
}

/** This tenant's audit rows, read as `practicehub_app` under row-level security, in chain order. */
async function audits(): Promise<AuditRow[]> {
  await reader.query('BEGIN READ ONLY');
  try {
    await reader.query(`SET LOCAL practicehub.tenant_id = '${tenantId}'`);
    const result = await reader.query(
      `SELECT audit_id, stream, action, actor_ref, subject_ref, decision, reason, detail, synthetic
         FROM audit_evidence.audit_event WHERE tenant_id = $1 ORDER BY chain_day, chain_seq`,
      [tenantId],
    );
    return result.rows as AuditRow[];
  } finally {
    await reader.query('ROLLBACK');
  }
}

/** Runs one request and returns the response with the audit rows it added. */
async function served(request: () => Promise<Response>) {
  const before = await audits();
  const response = await request();
  const after = await audits();
  expect(after.slice(0, before.length)).toEqual(before);
  return { response, added: after.slice(before.length) };
}

function sessionInsert(
  sessionId: string,
  person: string,
  principal: 'portal' | 'staff',
  account: string | null,
  device: string,
) {
  // Host clock, whole second, as the launcher writes it; never the database's now().
  const startedAt = wholeSecondNow();
  return owner.query(
    `INSERT INTO identity.auth_session
       (tenant_id, session_id, person_id, principal, staff_account_id, device_id,
        assurance, status, created_at, last_activity_at, step_up_at, revoked_reason, synthetic)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'active', $8, $8, $9, NULL, true)`,
    [
      tenantId,
      sessionId,
      person,
      principal,
      account,
      device,
      principal === 'portal' ? 'aal1' : 'aal2',
      startedAt,
      principal === 'portal' ? startedAt : null,
    ],
  );
}

function handlerFor(sessionId: string) {
  return createMemberIntakeHandler({
    origin,
    tenantId,
    member: { sessionId, binding, patientState: 'NV' },
    pool,
    now: wholeSecondNow,
  });
}

const handle = handlerFor(memberSessionId);
const memberCookie = `ph_member=${binding}`;

function page(
  options: {
    handler?: (request: Request) => Promise<Response>;
    cookie?: string | null;
    patientRef?: string;
    intake?: string;
  } = {},
) {
  const cookie = options.cookie === undefined ? memberCookie : options.cookie;
  return (options.handler ?? handle)(
    new Request(
      `${origin}/member/intake?intake=${options.intake ?? intakeRef}&patient=${options.patientRef ?? patient}`,
      cookie ? { headers: { cookie } } : {},
    ),
  );
}

beforeAll(async () => {
  await owner.connect();
  await reader.connect();
  await sessionInsert(memberSessionId, patient, 'portal', null, 'nde-alex-phone');
  await sessionInsert(
    staffSessionId,
    'np-morgan-lee',
    'staff',
    'nsa-morgan-lee',
    'nde-morgan-workstation',
  );
});

afterAll(async () => {
  try {
    await owner.query(
      'DELETE FROM identity.auth_session WHERE tenant_id = $1 AND session_id = ANY($2::text[])',
      [tenantId, [memberSessionId, staffSessionId]],
    );
  } finally {
    await pool.end();
    await reader.end();
    await owner.end();
  }
});

/** The one row an authenticated, refused lookup leaves: the session's own person and the
 * requested intake reference, never the requested patient. */
function denyRow(subjectRef: string) {
  return {
    audit_id: expect.stringMatching(/^portal-[0-9a-f-]{36}-refused$/),
    stream: 'access',
    action: 'portal-intake-view',
    actor_ref: actorRef,
    subject_ref: subjectRef,
    decision: 'deny',
    reason: 'patient-request',
    detail: { denial_code: 'intake-not-governed-by-requested-patient' },
    synthetic: true,
  };
}

describe('member intake over a real database', () => {
  // what_bug_this_catches: a page served from constants, or served without its access records.
  it("serves the member's own seeded intake and records each section decision", async () => {
    const { response, added } = await served(() => page());
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    const html = await response.text();
    expect(html).toContain('<html lang="en" dir="ltr">');
    // The member sees their own intake whole, the health field included.
    for (const field of ['contact email', 'location', 'urgency screen', 'health goal'])
      expect(html).toContain(`<li>${field}</li>`);
    // One policy decision per shown field, all for the member's own record.
    expect(added).toHaveLength((html.match(/<li>/g) ?? []).length);
    for (const row of added) {
      expect(row).toEqual({
        audit_id: expect.stringMatching(/^portal-[0-9a-f-]{36}-\d+$/),
        stream: 'access',
        action: expect.stringMatching(/^pdp-view-(clinical-notes|demographics|scheduling)$/),
        actor_ref: actorRef,
        subject_ref: patient,
        decision: 'allow',
        reason: 'patient-request',
        detail: { basis_ref: 'patient-self', policy_version: 'pdp-policy-v1' },
        synthetic: true,
      });
    }
  });

  // what_bug_this_catches: a request without the enrolled cookie reaching the audit log or a page.
  it('refuses a missing or wrong cookie and writes nothing', async () => {
    for (const cookie of [null, 'ph_member=' + 'x'.repeat(43), 'ph_staff=' + binding]) {
      const { response, added } = await served(() => page({ cookie }));
      expect(response.status).toBe(401);
      expect(added).toEqual([]);
    }
  });

  // what_bug_this_catches: a member reading an intake by naming another patient, unrecorded; or
  // the deny row failing a constraint of the real audit table.
  it("refuses another patient's id for the same intake and leaves exactly one deny row", async () => {
    const { response, added } = await served(() => page({ patientRef: 'np-casey-rivera' }));
    expect(response.status).toBe(403);
    expect(await response.text()).toBe('');
    expect(added).toEqual([denyRow(intakeRef)]);
    expect(JSON.stringify(added)).not.toContain('np-casey-rivera');

    // The refusal is on record in the member's own practice and invisible from the other one.
    const [denial] = added;
    if (!denial) throw new Error('Expected one denial audit row');
    const otherTenant = 'riverbend-synthetic';
    const controlId = 'rae-0001'; // Riverbend audit row from seed 009.
    const lookup = 'SELECT tenant_id, audit_id FROM audit_evidence.audit_event WHERE audit_id = $1';
    for (const tenant of [tenantId, otherTenant]) {
      await reader.query('BEGIN READ ONLY');
      try {
        await reader.query("SELECT set_config('practicehub.tenant_id', $1, true)", [tenant]);
        const visible = await reader.query(lookup, [denial.audit_id]);
        if (tenant === tenantId) {
          expect(visible.rows).toEqual([{ tenant_id: tenantId, audit_id: denial.audit_id }]);
        } else {
          expect(visible.rows).toEqual([]);
          const control = await reader.query(lookup, [controlId]);
          expect(control.rows).toEqual([{ tenant_id: otherTenant, audit_id: controlId }]);
        }
      } finally {
        await reader.query('ROLLBACK');
      }
    }
  });

  // what_bug_this_catches: a member intake that never reaches the front desk's queue, is not
  // bound to the member who sent it, or fails a constraint of the real intake tables.
  it("puts the member's own submitted intake in the front desk's queue", async () => {
    const requestId = `dbtest-${run}`;
    const submitted = `intake-${createHash('sha256')
      .update(`${tenantId}|${patient}|${requestId}`)
      .digest('hex')
      .slice(0, 24)}`;
    const portal = createMemberIntakeHandler({
      origin,
      tenantId,
      member: { sessionId: memberSessionId, binding, patientState: 'NV' },
      pool,
      now: wholeSecondNow,
      frontDeskSessionId: staffSessionId,
    });
    const { response, added } = await served(() =>
      portal(
        new Request(`${origin}/member/intake`, {
          method: 'POST',
          body: `requestId=${requestId}&contactEmail=alex%40synthetic.test&urgency=routine&healthGoal=sleep&consent=yes`,
          headers: {
            cookie: memberCookie,
            origin,
            'content-type': 'application/x-www-form-urlencoded',
          },
        }),
      ),
    );
    expect([response.status, response.headers.get('location')]).toEqual([303, '/member/intake']);
    expect(added.filter((row) => row.actor_ref === actorRef).map((row) => row.decision)).toEqual([
      'allow',
    ]);
    await reader.query('BEGIN READ ONLY');
    try {
      await reader.query(`SET LOCAL practicehub.tenant_id = '${tenantId}'`);
      const stored = await reader.query(
        `SELECT s.governed_person_ref, s.status, w.owner_ref, w.subject_ref
           FROM portal_intake.intake_submission s
           JOIN events.work_item w ON w.work_item_id = s.work_item_ref
          WHERE s.tenant_id = $1 AND s.intake_ref = $2`,
        [tenantId, submitted],
      );
      expect(stored.rows).toEqual([
        {
          governed_person_ref: patient,
          status: 'submitted',
          owner_ref: 'np-morgan-lee',
          subject_ref: submitted,
        },
      ]);
    } finally {
      await reader.query('ROLLBACK');
    }
    // The member then reads it back through the audited view route, as their own.
    expect((await page({ intake: submitted })).status).toBe(200);
  });

  it('refuses an intake that does not exist, with one deny row naming the asked reference', async () => {
    const missing = 'intake-member-none-0001';
    const { response, added } = await served(() => page({ intake: missing }));
    expect(response.status).toBe(403);
    expect(added).toEqual([denyRow(missing)]);
  });

  // what_bug_this_catches: the member cookie selecting a staff session row.
  it('refuses a staff session row enrolled as the member session', async () => {
    const { response, added } = await served(() => page({ handler: handlerFor(staffSessionId) }));
    expect(response.status).toBe(401);
    expect(added).toEqual([]);
  });

  // what_bug_this_catches: a valid cookie outliving its revoked database session.
  it('stops serving once the member session row is revoked', async () => {
    await owner.query(
      `UPDATE identity.auth_session SET status = 'revoked', revoked_reason = 'db-test'
        WHERE tenant_id = $1 AND session_id = $2`,
      [tenantId, memberSessionId],
    );
    const { response, added } = await served(() => page());
    expect(response.status).toBe(401);
    expect(added).toEqual([]);
  });
});
