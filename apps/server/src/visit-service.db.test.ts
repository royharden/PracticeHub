import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, expect, it } from 'vitest';

import type { AuthSession } from '../../../modules/identity/src/authn.js';
import { createTenantTransactionRunner } from '../../../packages/platform/src/tenant-transaction.js';
import { createScheduleService } from './schedule-service.js';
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

it('two openers of one booked appointment get one visit, and the schedule shows it checked in', async () => {
  const schedule = createScheduleService({
    transaction: runner.transaction,
    capability: { evaluate: () => Promise.resolve({ allowed: true }) },
    now: wholeSecondNow,
  });
  const desk = { tenantId: 'northwind-synthetic', actorRef: 'np-morgan-lee' };
  // Appointments stay in the database, so each run books on its own far-future day.
  const date = new Date(Date.UTC(2050, 0, 1) + Math.floor(Math.random() * 3000) * 86_400_000)
    .toISOString()
    .slice(0, 10);
  const booked = await schedule.book(desk, {
    requestId: randomUUID(),
    providerId: 'provider-synthetic-1',
    patientId: 'np-alex-rivera',
    date,
    time: '09:00',
  });
  if (booked.outcome !== 'booked') throw new Error(`not booked: ${JSON.stringify(booked)}`);
  const { appointmentId } = booked.appointment;

  const [first, second] = await Promise.all([
    service.openFromAppointment(clinician, { appointmentId }),
    service.openFromAppointment(clinician, { appointmentId }),
  ]);
  expect(second.visitId).toBe(first.visitId);
  const day = await schedule.day(desk, 'provider-synthetic-1', date);
  expect(day.appointments.map((entry) => entry.status)).toEqual(['checked-in']);
});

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
