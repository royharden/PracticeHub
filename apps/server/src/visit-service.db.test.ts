import pg from 'pg';
import { afterAll, expect, it } from 'vitest';

import type { AuthSession } from '../../../modules/identity/src/authn.js';
import { createTenantTransactionRunner } from '../../../packages/platform/src/tenant-transaction.js';
import { wholeSecondNow } from './staff-main.js';
import { createVisitService } from './visit-service.js';

// Needs a prepared (migrated through 0080, seeded through 035) loopback database. Everything
// runs as the restricted app role, so the grants and row-level security are the real ones.
// Visits stay in the database; each run opens its own.
const pool = new pg.Pool({
  host: process.env['PRACTICEHUB_DB_HOST'] ?? '127.0.0.1',
  port: Number(process.env['PRACTICEHUB_DB_PORT'] ?? '55432'),
  database: 'practicehub',
  user: 'practicehub_app',
  password: 'practicehub_app_synthetic_local',
  max: 2,
});
const runner = createTenantTransactionRunner(pool);
const service = createVisitService({ transaction: runner.transaction, now: wholeSecondNow });
const staff = (tenantId: string, personId: string, staffAccountId: string) =>
  ({
    tenantId,
    personId,
    staffAccountId,
    principal: 'staff',
    status: 'active',
    synthetic: true,
  }) as AuthSession;
const clinician = staff('northwind-synthetic', 'np-dana-okafor', 'nsa-dana-okafor');
const frontDesk = staff('northwind-synthetic', 'np-morgan-lee', 'nsa-morgan-lee');
const otherPractice = staff('riverbend-synthetic', 'rb-taylor-quinn', 'rb-taylor-quinn');
const soap = (plan: string) => ({ subjective: 's', objective: 'o', assessment: 'a', plan });

afterAll(() => pool.end());

it('writes, signs and amends a visit note; front desk and the other practice get nothing', async () => {
  expect((await service.overview(clinician)).access).toEqual({
    read: true,
    write: true,
    sign: true,
  });
  const { visitId } = await service.open(clinician, { personId: 'np-alex-rivera' });
  expect((await service.save(clinician, { visitId, soap: soap('Rest.') })).status).toBe('draft');

  // Front desk sees that the visit exists, without its text, and cannot sign it.
  expect(await service.view(frontDesk, { visitId })).toMatchObject({
    patientName: 'Alex Rivera',
    content: 'withheld',
    notes: [],
  });
  await expect(service.sign(frontDesk, { visitId })).rejects.toThrow(
    'Your role cannot sign visit notes.',
  );

  expect((await service.sign(clinician, { visitId })).status).toBe('signed');
  await expect(service.save(clinician, { visitId, soap: soap('Changed.') })).rejects.toThrow(
    'only a draft can be edited',
  );
  const amended = await service.addendum(clinician, {
    visitId,
    reason: 'Patient called back',
    soap: soap('Rest and a call.'),
  });
  expect(amended.notes.map((note) => [note.kind, note.state, note.soap.plan])).toEqual([
    ['note', 'signed-in-authority', 'Rest.'],
    ['addendum', 'signed-in-authority', 'Rest and a call.'],
  ]);

  // Same visit id, other practice: row-level security shows it neither table.
  await expect(service.view(otherPractice, { visitId })).rejects.toThrow('unavailable');
  expect((await service.overview(otherPractice)).visits).toEqual([]);
  const seen = (tenantId: string) =>
    runner.transaction(tenantId, async (exec) => [
      (await exec.query('SELECT 1 FROM encounters.visit WHERE visit_id = $1', [visitId])).rows
        .length,
      (await exec.query('SELECT 1 FROM encounters.visit_note WHERE visit_id = $1', [visitId])).rows
        .length,
    ]);
  expect(await seen('northwind-synthetic')).toEqual([1, 2]);
  expect(await seen('riverbend-synthetic')).toEqual([0, 0]);

  const audit = await runner.transaction('northwind-synthetic', (exec) =>
    exec.query(
      `SELECT action, decision FROM audit_evidence.audit_event
        WHERE tenant_id = $1 AND subject_ref = $2 ORDER BY occurred_at, chain_seq`,
      ['northwind-synthetic', visitId],
    ),
  );
  expect(audit.rows.map((row) => `${String(row['action'])}:${String(row['decision'])}`)).toEqual([
    'visit-opened:allow',
    'visit-note-saved:allow',
    'visit-note-signed:deny',
    'visit-note-signed:allow',
    'visit-note-saved:deny',
    'visit-note-addendum-signed:allow',
  ]);
});
