import { describe, expect, it } from 'vitest';

import type { Queryable } from '../../../modules/events/src/store.js';
import {
  conflictRefusal,
  createScheduleService,
  dayInterval,
  dayTimes,
  slotInterval,
} from './schedule-service.js';
import { createScheduleHttp } from './schedule-http.js';

const actor = { tenantId: 'northwind-synthetic', actorRef: 'np-morgan-lee' };

describe('schedule slots', () => {
  it('offers 30-minute starts from 08:00 to 16:30', () => {
    const times = dayTimes();
    expect(times[0]).toBe('08:00');
    expect(times.at(-1)).toBe('16:30');
    expect(times).toHaveLength(18);
  });

  it('turns a date and time into one half-open 30-minute visit', () => {
    expect(slotInterval('2026-12-07', '09:30')).toEqual({
      start: '2026-12-07T09:30:00.000Z',
      end: '2026-12-07T10:00:00.000Z',
    });
  });

  it('refuses a time off the grid, outside the day, or on a date that does not exist', () => {
    expect(slotInterval('2026-12-07', '09:15')).toBeNull();
    expect(slotInterval('2026-12-07', '17:00')).toBeNull();
    expect(slotInterval('2026-02-30', '09:00')).toBeNull();
    expect(dayInterval('07/12/2026')).toBeNull();
  });
});

describe('double booking reason', () => {
  it('names the provider first, then the patient, then the room', () => {
    expect(conflictRefusal(['resource', 'patient', 'provider'], '09:00')?.code).toBe(
      'provider-conflict',
    );
    expect(conflictRefusal(['resource', 'patient'], '09:00')?.code).toBe('patient-conflict');
    expect(conflictRefusal(['resource'], '09:00')?.message).toContain('room is already in use');
    expect(conflictRefusal([], '09:00')).toBeNull();
  });
});

/** Answers the service's reads from fixed rows and records every statement it was sent. */
function database(rows: (sql: string) => Array<Record<string, unknown>>) {
  const statements: string[] = [];
  const exec: Queryable = {
    query: (sql) => {
      statements.push(sql);
      return Promise.resolve({ rows: rows(sql) });
    },
  };
  return { exec, statements };
}

function service(exec: Queryable, allowed = true) {
  return createScheduleService({
    transaction: (_tenantId, operation) => operation(exec),
    capability: { evaluate: () => Promise.resolve({ allowed }) },
    now: () => '2026-12-05T12:00:00Z',
  });
}

const booking = {
  requestId: 'request-1',
  providerId: 'provider-synthetic-1',
  patientId: 'np-alex-rivera',
  date: '2026-12-07',
  time: '09:00',
};

function seeded(sql: string): Array<Record<string, unknown>> {
  if (sql.includes('identity.person'))
    return [{ person_id: 'np-alex-rivera', given_name: 'Alex', family_name: 'Rivera' }];
  // The provider list and the room list are the same read; one row serves both here.
  if (sql.includes('FROM sched.resource\n')) return [{ resource_id: 'provider-synthetic-1' }];
  return [];
}

describe('schedule writes', () => {
  it('refuses a double booking with the reason, writes no appointment, and audits the refusal', async () => {
    const db = database((sql) =>
      sql.includes('FROM sched.resource_reservation')
        ? [{ subject_kind: 'provider' }]
        : seeded(sql),
    );
    const outcome = await service(db.exec).book(actor, booking);
    expect(outcome).toMatchObject({ outcome: 'refused', code: 'provider-conflict' });
    expect(db.statements.some((sql) => sql.includes('INSERT INTO sched.appointment'))).toBe(false);
    expect(db.statements.some((sql) => sql.includes('audit_event'))).toBe(true);
  });

  it('refuses every write while the capability is off, before reading or changing the schedule', async () => {
    const db = database(seeded);
    const outcome = await service(db.exec, false).book(actor, booking);
    expect(outcome).toMatchObject({ outcome: 'refused', code: 'capability-denied' });
    expect(db.statements.some((sql) => sql.includes('sched.'))).toBe(false);
  });

  it('refuses to move an appointment that changed since it was read', async () => {
    const db = database((sql) =>
      sql.includes('FOR UPDATE')
        ? [
            {
              appointment_id: 'appt-000000000000000000000001',
              version: 2,
              provider_id: 'provider-synthetic-1',
              patient_id: 'np-alex-rivera',
              resource_ids: ['room-synthetic-1'],
              state: 'booked',
              starts_at: '2026-12-07T09:00:00Z',
            },
          ]
        : seeded(sql),
    );
    const outcome = await service(db.exec).move(actor, {
      appointmentId: 'appt-000000000000000000000001',
      expectedVersion: 1,
      date: '2026-12-07',
      time: '10:00',
    });
    expect(outcome).toMatchObject({ outcome: 'refused', code: 'version-conflict' });
    expect(db.statements.some((sql) => sql.startsWith('UPDATE'))).toBe(false);
  });

  it('refuses to cancel an appointment whose visit is already open', async () => {
    const appointmentId = 'appt-000000000000000000000001';
    const db = database((sql) => {
      if (sql.includes('FOR UPDATE'))
        return [
          {
            appointment_id: appointmentId,
            version: 1,
            provider_id: 'provider-synthetic-1',
            patient_id: 'np-alex-rivera',
            resource_ids: ['room-synthetic-1'],
            state: 'booked',
            starts_at: '2026-12-07T09:00:00Z',
          },
        ];
      if (sql.includes('FROM encounters.visit v'))
        return [{ appointment_id: appointmentId, note_state: null }];
      return seeded(sql);
    });
    const outcome = await service(db.exec).cancel(actor, { appointmentId, expectedVersion: 1 });
    expect(outcome).toMatchObject({ outcome: 'refused', code: 'appointment-unavailable' });
    expect(outcome).toMatchObject({ message: expect.stringContaining('already checked in') });
    expect(db.statements.some((sql) => sql.startsWith('UPDATE'))).toBe(false);
  });
});

describe('schedule day', () => {
  it('shows each booked appointment as booked, checked in once its visit is open, or seen once signed', async () => {
    const appointment = (id: string, time: string) => ({
      appointment_id: `appt-00000000000000000000000${id}`,
      version: 1,
      provider_id: 'provider-synthetic-1',
      patient_id: 'np-alex-rivera',
      resource_ids: ['room-synthetic-1'],
      state: 'booked',
      starts_at: `2026-12-07T${time}:00Z`,
    });
    const db = database((sql) => {
      if (sql.includes('FROM sched.appointment'))
        return [appointment('1', '09:00'), appointment('2', '09:30'), appointment('3', '10:00')];
      if (sql.includes('FROM encounters.visit v'))
        return [
          { appointment_id: 'appt-000000000000000000000002', note_state: null },
          { appointment_id: 'appt-000000000000000000000003', note_state: 'signed-in-authority' },
        ];
      return seeded(sql);
    });
    const day = await service(db.exec).day(actor, 'provider-synthetic-1', '2026-12-07');
    expect(day.appointments.map((entry) => entry.status)).toEqual(['booked', 'checked-in', 'seen']);
    // One stage read for the whole day, and only booked rows are asked for.
    expect(db.statements.filter((sql) => sql.includes('FROM encounters.visit v'))).toHaveLength(1);
    expect(db.statements.find((sql) => sql.includes('FROM sched.appointment'))).toContain(
      "state = 'booked'",
    );
  });
});

describe('schedule door', () => {
  it('refuses a member connection with a 403 and an audit row, before any schedule read', async () => {
    const db = database(seeded);
    const handle = createScheduleHttp(service(db.exec));
    const response = await handle(
      new Request('http://127.0.0.1:20022/api/schedule/options'),
      actor,
      'member',
    );
    expect(response.status).toBe(403);
    expect(db.statements.some((sql) => sql.includes('audit_event'))).toBe(true);
    expect(db.statements.some((sql) => sql.includes('identity.person'))).toBe(false);
  });
});
