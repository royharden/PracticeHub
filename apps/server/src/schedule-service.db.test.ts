import pg from 'pg';
import { afterAll, expect, it } from 'vitest';

import { createTenantTransactionRunner } from '../../../packages/platform/src/tenant-transaction.js';
import { createScheduleService } from './schedule-service.js';
import { wholeSecondNow } from './staff-main.js';

// Needs a prepared (migrated through 0081, seeded) loopback database. Everything runs as the
// restricted app role, so the grants, row-level security and reservation triggers are the real
// ones. Appointments stay in the database: each run works on its own far-future day.
const pool = new pg.Pool({
  host: process.env['PRACTICEHUB_DB_HOST'] ?? '127.0.0.1',
  port: Number(process.env['PRACTICEHUB_DB_PORT'] ?? '55432'),
  database: 'practicehub',
  user: 'practicehub_app',
  password: 'practicehub_app_synthetic_local',
  max: 2,
});
const runner = createTenantTransactionRunner(pool);
const service = createScheduleService({
  transaction: runner.transaction,
  capability: { evaluate: () => Promise.resolve({ allowed: true }) },
  now: wholeSecondNow,
});
const northwind = { tenantId: 'northwind-synthetic', actorRef: 'np-morgan-lee' };
const riverbend = { tenantId: 'riverbend-synthetic', actorRef: 'rb-taylor-quinn' };
const providerId = 'provider-synthetic-1';
const date = new Date(Date.UTC(2041, 0, 1) + Math.floor(Math.random() * 3000) * 86_400_000)
  .toISOString()
  .slice(0, 10);
const run = Math.random().toString(36).slice(2, 10);

afterAll(() => pool.end());

it('books, refuses a double booking, moves and cancels; the other practice sees an empty day', async () => {
  const booked = await service.book(northwind, {
    requestId: `dbtest-${run}-a`,
    providerId,
    patientId: 'np-alex-rivera',
    date,
    time: '09:00',
  });
  expect(booked).toMatchObject({
    outcome: 'booked',
    appointment: { patientName: 'Alex Rivera', time: '09:00', version: 1 },
  });
  if (booked.outcome !== 'booked') throw new Error('booking refused');

  const double = await service.book(northwind, {
    requestId: `dbtest-${run}-b`,
    providerId,
    patientId: 'np-casey-rivera',
    date,
    time: '09:00',
  });
  expect(double).toMatchObject({ outcome: 'refused', code: 'provider-conflict' });

  const moved = await service.move(northwind, {
    appointmentId: booked.appointment.appointmentId,
    expectedVersion: 1,
    date,
    time: '10:30',
  });
  expect(moved).toMatchObject({ outcome: 'moved', appointment: { time: '10:30' } });
  if (moved.outcome !== 'moved') throw new Error('move refused');
  expect((await service.day(northwind, providerId, date)).appointments).toEqual([
    moved.appointment,
  ]);

  // Same provider id, same day, other practice: row-level security shows it nothing.
  expect((await service.day(riverbend, providerId, date)).appointments).toEqual([]);
  expect(
    await service.cancel(riverbend, {
      appointmentId: moved.appointment.appointmentId,
      expectedVersion: 1,
    }),
  ).toMatchObject({ outcome: 'refused', code: 'appointment-unavailable' });

  expect(
    await service.cancel(northwind, {
      appointmentId: moved.appointment.appointmentId,
      expectedVersion: 1,
    }),
  ).toMatchObject({ outcome: 'cancelled' });
  expect((await service.day(northwind, providerId, date)).appointments).toEqual([]);

  const audit = await runner.transaction(northwind.tenantId, (exec) =>
    exec.query(
      `SELECT action, decision FROM audit_evidence.audit_event
        WHERE tenant_id = $1 AND subject_ref = ANY($2::text[]) ORDER BY occurred_at, chain_seq`,
      [northwind.tenantId, [booked.appointment.appointmentId, moved.appointment.appointmentId]],
    ),
  );
  expect(audit.rows.map((row) => `${String(row['action'])}:${String(row['decision'])}`)).toEqual([
    'appointment-book:allow',
    'appointment-move:allow',
    'appointment-cancel:allow',
  ]);
});
