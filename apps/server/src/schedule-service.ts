import { createHash, randomUUID } from 'node:crypto';

import { appendAuditRecord, type Queryable } from '../../../modules/events/src/store.js';
import type { SchedulingCapabilityPort } from '../../../modules/scheduling/src/ports.js';
import type { SchedulingOperation } from '../../../modules/scheduling/src/types.js';

/** The authenticated front-desk session, resolved by the host. Never read from the browser. */
export interface ScheduleActor {
  readonly tenantId: string;
  readonly actorRef: string;
}

export interface ScheduleDependencies {
  /** Restricted app role, SET LOCAL tenant, one real transaction, rollback on throw. */
  transaction<T>(tenantId: string, operation: (exec: Queryable) => Promise<T>): Promise<T>;
  /** The scheduling module's own capability port; asked at the moment of each write. */
  readonly capability: SchedulingCapabilityPort;
  /** Server clock as a whole-second UTC instant. */
  now(): string;
  /** Tells the patient about a booking or a cancellation. Absent: nothing is sent. */
  readonly notifier?: ScheduleNotifier;
}

/** What became of the patient's message. The booking stands either way. */
export interface ScheduleNotice {
  readonly sent: boolean;
  /** Why nothing was sent, in the sender's own words (for example a consent refusal). */
  readonly reason: string | null;
}
export interface ScheduleNotification {
  readonly kind: 'reminder' | 'cancelled';
  readonly patientId: string;
  /** The same appointment and kind is the same message: a resend is never a second send. */
  readonly requestId: string;
}
export interface ScheduleNotifier {
  notify(actor: ScheduleActor, notification: ScheduleNotification): Promise<ScheduleNotice>;
}
export interface ScheduleAppointment {
  readonly appointmentId: string;
  readonly version: number;
  readonly providerId: string;
  readonly patientId: string;
  readonly patientName: string;
  readonly date: string;
  readonly time: string;
}
export interface ScheduleOptions {
  readonly slotMinutes: number;
  readonly times: readonly string[];
  readonly providers: readonly { readonly providerId: string }[];
  readonly patients: readonly { readonly patientId: string; readonly name: string }[];
}
export interface ScheduleDay {
  readonly providerId: string;
  readonly date: string;
  readonly appointments: readonly ScheduleAppointment[];
}
export type ScheduleRefusalCode =
  | 'provider-conflict'
  | 'patient-conflict'
  | 'resource-conflict'
  | 'version-conflict'
  | 'appointment-unavailable'
  | 'request-reused'
  | 'unknown-provider'
  | 'unknown-patient'
  | 'capability-denied';
export type ScheduleOutcome =
  | {
      readonly outcome: 'booked' | 'moved' | 'cancelled';
      readonly appointment: ScheduleAppointment;
      /** Present when a notifier is bound: whether the patient's message went out. */
      readonly notice?: ScheduleNotice;
    }
  | { readonly outcome: 'refused'; readonly code: ScheduleRefusalCode; readonly message: string };

export interface BookRequest {
  readonly requestId: string;
  readonly providerId: string;
  readonly patientId: string;
  readonly date: string;
  readonly time: string;
}
export interface MoveRequest {
  readonly appointmentId: string;
  readonly expectedVersion: number;
  readonly date: string;
  readonly time: string;
}
export interface CancelRequest {
  readonly appointmentId: string;
  readonly expectedVersion: number;
}
export interface ScheduleService {
  options(actor: ScheduleActor): Promise<ScheduleOptions>;
  day(actor: ScheduleActor, providerId: string, date: string): Promise<ScheduleDay>;
  book(actor: ScheduleActor, request: BookRequest): Promise<ScheduleOutcome>;
  move(actor: ScheduleActor, request: MoveRequest): Promise<ScheduleOutcome>;
  cancel(actor: ScheduleActor, request: CancelRequest): Promise<ScheduleOutcome>;
  /** Records that a connection of the wrong role asked for the schedule and was refused. */
  refuseRole(actor: ScheduleActor, role: string): Promise<void>;
}

export class ScheduleRequestError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'ScheduleRequestError';
  }
}

/** Matches the seeded `routine-visit` constraint bundle: 30-minute visits. */
export const slotMinutes = 30;
const firstSlotMinute = 8 * 60;
const lastSlotMinute = 16 * 60 + 30;
const serviceId = 'routine-visit';
const locationId = 'location-synthetic-1';
/** A move or cancel is checked before its appointment, and so its provider, is read. */
const anyProvider = '*';

const pad = (value: number) => String(value).padStart(2, '0');

/** Every bookable start time in a practice day, as `HH:MM`. */
export function dayTimes(): string[] {
  const times: string[] = [];
  for (let minute = firstSlotMinute; minute <= lastSlotMinute; minute += slotMinutes) {
    times.push(`${pad(Math.floor(minute / 60))}:${pad(minute % 60)}`);
  }
  return times;
}

/** A real calendar date, or null. The practice day is kept in UTC so it never shifts. */
export function dayInterval(date: string): { start: string; end: string } | null {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const start = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(start) || new Date(start).toISOString().slice(0, 10) !== date) return null;
  return {
    start: new Date(start).toISOString(),
    end: new Date(start + 86_400_000).toISOString(),
  };
}

/** The half-open interval of one visit, or null when the date or time is not a bookable slot. */
export function slotInterval(date: string, time: string): { start: string; end: string } | null {
  const day = dayInterval(date);
  if (day === null || typeof time !== 'string' || !dayTimes().includes(time)) return null;
  const start = Date.parse(`${date}T${time}:00Z`);
  return {
    start: new Date(start).toISOString(),
    end: new Date(start + slotMinutes * 60_000).toISOString(),
  };
}

/** One reason per refused booking: the provider first, then the patient, then the room. */
export function conflictRefusal(
  kinds: readonly string[],
  time: string,
): { code: ScheduleRefusalCode; message: string } | null {
  if (kinds.includes('provider'))
    return {
      code: 'provider-conflict',
      message: `The provider already has an appointment at ${time}. Choose another time.`,
    };
  if (kinds.includes('patient'))
    return {
      code: 'patient-conflict',
      message: `This patient already has an appointment at ${time}. Choose another time.`,
    };
  if (kinds.includes('resource'))
    return {
      code: 'resource-conflict',
      message: `The room is already in use at ${time}. Choose another time.`,
    };
  return null;
}

function derivedId(...parts: readonly string[]): string {
  return `appt-${createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 24)}`;
}

function refused(code: ScheduleRefusalCode, message: string): ScheduleOutcome {
  return { outcome: 'refused', code, message };
}

const ref = (value: unknown, pattern: RegExp): value is string =>
  typeof value === 'string' && pattern.test(value);
const idPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const appointmentPattern = /^appt-[a-f0-9]{24}$/;

interface AppointmentRow {
  readonly appointmentId: string;
  readonly version: number;
  readonly providerId: string;
  readonly patientId: string;
  readonly resourceIds: readonly string[];
  readonly state: string;
  readonly start: string;
}

function appointmentRow(row: Record<string, unknown>): AppointmentRow {
  return {
    appointmentId: String(row['appointment_id']),
    version: Number(row['version']),
    providerId: String(row['provider_id']),
    patientId: String(row['patient_id']),
    resourceIds: row['resource_ids'] as string[],
    state: String(row['state']),
    start: new Date(row['starts_at'] as string | Date).toISOString(),
  };
}

const appointmentColumns = `appointment_id, version, provider_id, patient_id, resource_ids, state,
  lower(appointment_range) AS starts_at`;

export function createScheduleService(deps: ScheduleDependencies): ScheduleService {
  async function patients(exec: Queryable, tenantId: string): Promise<Map<string, string>> {
    const result = await exec.query(
      `SELECT DISTINCT ON (p.person_id) p.person_id, n.given_name, n.family_name
         FROM identity.person p
         JOIN identity.person_name n ON n.tenant_id = p.tenant_id AND n.person_id = p.person_id
        WHERE p.tenant_id = $1 AND p.synthetic
        ORDER BY p.person_id, (n.name_kind = 'affirmed') DESC, n.revision DESC`,
      [tenantId],
    );
    return new Map(
      result.rows.map((row) => [
        String(row['person_id']),
        `${String(row['given_name'])} ${String(row['family_name'])}`,
      ]),
    );
  }

  async function resources(exec: Queryable, tenantId: string, type: 'provider' | 'room') {
    const result = await exec.query(
      `SELECT resource_id FROM sched.resource
        WHERE tenant_id = $1 AND resource_type = $2 AND active AND synthetic
        ORDER BY resource_id`,
      [tenantId, type],
    );
    return result.rows.map((row) => String(row['resource_id']));
  }

  function view(row: AppointmentRow, names: ReadonlyMap<string, string>): ScheduleAppointment {
    return {
      appointmentId: row.appointmentId,
      version: row.version,
      providerId: row.providerId,
      patientId: row.patientId,
      patientName: names.get(row.patientId) ?? row.patientId,
      date: row.start.slice(0, 10),
      time: row.start.slice(11, 16),
    };
  }

  /** Every change and every refusal leaves an audit row in the same transaction. */
  async function audit(
    exec: Queryable,
    actor: ScheduleActor,
    at: string,
    action: string,
    subjectRef: string,
    refusal?: ScheduleRefusalCode,
  ): Promise<void> {
    await appendAuditRecord(exec, {
      auditId: `sched-${randomUUID()}`,
      tenantId: actor.tenantId,
      stream: 'access',
      action,
      actorRef: actor.actorRef,
      occurredAt: at,
      subjectRef,
      decision: refusal === undefined ? 'allow' : 'deny',
      reason: 'operations',
      ...(refusal === undefined ? {} : { detail: { refusal } }),
      synthetic: true,
    });
  }

  /** Runs one write. A refusal is a returned value, so its audit row commits with it. */
  async function write(
    actor: ScheduleActor,
    operation: SchedulingOperation,
    action: string,
    subjectRef: string,
    providerId: string,
    change: (exec: Queryable, at: string) => Promise<ScheduleOutcome>,
  ): Promise<ScheduleOutcome> {
    const at = deps.now();
    return deps.transaction(actor.tenantId, async (exec) => {
      const decision = await deps.capability.evaluate({
        capability:
          operation === 'cancel-appointment' ? 'scheduling.protective' : 'scheduling.booking',
        operation,
        phase: 'enqueue',
        scope: { tenantId: actor.tenantId, locationId, providerId, resourceIds: [] },
      });
      const outcome = decision.allowed
        ? await change(exec, at)
        : refused('capability-denied', 'Scheduling is switched off for this practice.');
      await audit(
        exec,
        actor,
        at,
        action,
        outcome.outcome === 'refused' ? subjectRef : outcome.appointment.appointmentId,
        outcome.outcome === 'refused' ? outcome.code : undefined,
      );
      return outcome;
    });
  }

  /**
   * Runs after the change has committed, so a message problem never undoes an appointment and a
   * refused change sends nothing. The sender decides consent and quiet hours and audits its own
   * refusals; here its answer is only carried back to the page.
   */
  async function notified(
    actor: ScheduleActor,
    outcome: ScheduleOutcome,
    kind: ScheduleNotification['kind'],
  ): Promise<ScheduleOutcome> {
    if (deps.notifier === undefined || outcome.outcome === 'refused') return outcome;
    const { appointmentId, patientId } = outcome.appointment;
    let notice: ScheduleNotice;
    try {
      notice = await deps.notifier.notify(actor, {
        kind,
        patientId,
        requestId: `${kind}-${appointmentId}`,
      });
    } catch {
      notice = { sent: false, reason: 'unavailable' };
    }
    return { ...outcome, notice };
  }

  /** Serialises every writer on these subjects, then names who is already booked in the slot. */
  async function conflicts(
    exec: Queryable,
    tenantId: string,
    subjects: readonly { kind: string; id: string }[],
    slot: { start: string; end: string },
    exceptAppointmentId: string,
  ): Promise<string[]> {
    await exec.query('SELECT sched.lock_reservation_subjects($1, $2::jsonb)', [
      tenantId,
      JSON.stringify(subjects),
    ]);
    const result = await exec.query(
      `SELECT DISTINCT subject_kind FROM sched.resource_reservation
        WHERE tenant_id = $1 AND state IN ('held','booked')
          AND reservation_range && tstzrange($2::timestamptz, $3::timestamptz, '[)')
          AND appointment_id IS DISTINCT FROM $4
          AND (subject_kind, subject_id) IN (SELECT * FROM unnest($5::text[], $6::text[]))`,
      [
        tenantId,
        slot.start,
        slot.end,
        exceptAppointmentId,
        subjects.map((subject) => subject.kind),
        subjects.map((subject) => subject.id),
      ],
    );
    return result.rows.map((row) => String(row['subject_kind']));
  }

  async function insertBooked(
    exec: Queryable,
    tenantId: string,
    at: string,
    appointment: Omit<AppointmentRow, 'state' | 'version'>,
    end: string,
    predecessorId: string | null,
  ): Promise<void> {
    await exec.query(
      `INSERT INTO sched.appointment
        (tenant_id, appointment_id, patient_id, location_id, provider_id, service_id,
         resource_ids, appointment_range, state, version, authority_epoch, source_version,
         predecessor_appointment_id, created_at, synthetic)
       VALUES ($1,$2,$3,$4,$5,$6,$7::text[],tstzrange($8::timestamptz,$9::timestamptz,'[)'),
         'booked',1,1,1,$10,$11,true)`,
      [
        tenantId,
        appointment.appointmentId,
        appointment.patientId,
        locationId,
        appointment.providerId,
        serviceId,
        [...appointment.resourceIds],
        appointment.start,
        end,
        predecessorId,
        at,
      ],
    );
    const subjects = [
      ['provider', appointment.providerId],
      ['patient', appointment.patientId],
      ...appointment.resourceIds.map((id) => ['resource', id]),
    ];
    for (const [index, [kind, id]] of subjects.entries()) {
      await exec.query(
        `INSERT INTO sched.resource_reservation
          (tenant_id, reservation_id, subject_kind, subject_id, reservation_range, state,
           appointment_id, created_at, synthetic)
         VALUES ($1,$2,$3,$4,tstzrange($5::timestamptz,$6::timestamptz,'[)'),'booked',$7,$8,true)`,
        [
          tenantId,
          `${appointment.appointmentId}-${index}`,
          kind,
          id,
          appointment.start,
          end,
          appointment.appointmentId,
          at,
        ],
      );
    }
  }

  /** The appointment row first, then its reservations: the binding trigger reads the parent. */
  async function retire(
    exec: Queryable,
    tenantId: string,
    appointmentId: string,
    state: 'cancelled' | 'superseded',
  ): Promise<void> {
    await exec.query(
      `UPDATE sched.appointment SET state = $3, version = version + 1
        WHERE tenant_id = $1 AND appointment_id = $2`,
      [tenantId, appointmentId, state],
    );
    await exec.query(
      `UPDATE sched.resource_reservation SET state = 'cancelled'
        WHERE tenant_id = $1 AND appointment_id = $2 AND state = 'booked'`,
      [tenantId, appointmentId],
    );
  }

  /** Locks the booked appointment the caller last read, or says why it cannot be changed. */
  async function current(
    exec: Queryable,
    tenantId: string,
    request: { appointmentId: string; expectedVersion: number },
  ): Promise<AppointmentRow | ScheduleOutcome> {
    const result = await exec.query(
      `SELECT ${appointmentColumns} FROM sched.appointment
        WHERE tenant_id = $1 AND appointment_id = $2 FOR UPDATE`,
      [tenantId, request.appointmentId],
    );
    const row = result.rows[0] === undefined ? undefined : appointmentRow(result.rows[0]);
    if (row === undefined || row.state !== 'booked')
      return refused('appointment-unavailable', 'This appointment is no longer booked.');
    if (row.version !== request.expectedVersion)
      return refused(
        'version-conflict',
        'This appointment changed since the day was loaded. Refresh and try again.',
      );
    return row;
  }

  function changeRequest(request: { appointmentId: string; expectedVersion: number }): void {
    if (
      !ref(request.appointmentId, appointmentPattern) ||
      !Number.isSafeInteger(request.expectedVersion) ||
      request.expectedVersion < 1
    )
      throw new ScheduleRequestError('Invalid appointment reference');
  }

  return {
    async refuseRole(actor, role) {
      const at = deps.now();
      await deps.transaction(actor.tenantId, (exec) =>
        appendAuditRecord(exec, {
          auditId: `sched-${randomUUID()}`,
          tenantId: actor.tenantId,
          stream: 'access',
          action: 'schedule-open',
          actorRef: actor.actorRef,
          occurredAt: at,
          subjectRef: 'schedule',
          decision: 'deny',
          reason: 'operations',
          detail: { refusal: 'role-refused', role: /^[a-z-]{1,32}$/.test(role) ? role : 'unknown' },
          synthetic: true,
        }),
      );
    },

    async options(actor) {
      return deps.transaction(actor.tenantId, async (exec) => ({
        slotMinutes,
        times: dayTimes(),
        providers: (await resources(exec, actor.tenantId, 'provider')).map((providerId) => ({
          providerId,
        })),
        patients: [...(await patients(exec, actor.tenantId))].map(([patientId, name]) => ({
          patientId,
          name,
        })),
      }));
    },

    async day(actor, providerId, date) {
      const interval = dayInterval(date);
      if (!ref(providerId, idPattern) || interval === null)
        throw new ScheduleRequestError('Invalid provider or date');
      return deps.transaction(actor.tenantId, async (exec) => {
        const result = await exec.query(
          `SELECT ${appointmentColumns} FROM sched.appointment
            WHERE tenant_id = $1 AND provider_id = $2 AND state = 'booked'
              AND appointment_range && tstzrange($3::timestamptz, $4::timestamptz, '[)')
            ORDER BY lower(appointment_range)`,
          [actor.tenantId, providerId, interval.start, interval.end],
        );
        const names = await patients(exec, actor.tenantId);
        return {
          providerId,
          date,
          appointments: result.rows.map((row) => view(appointmentRow(row), names)),
        };
      });
    },

    async book(actor, request) {
      const slot = slotInterval(request.date, request.time);
      if (
        !ref(request.requestId, /^[a-z0-9-]{1,48}$/) ||
        !ref(request.providerId, idPattern) ||
        !ref(request.patientId, idPattern) ||
        slot === null
      )
        throw new ScheduleRequestError('Invalid booking');
      const appointmentId = derivedId(actor.tenantId, actor.actorRef, request.requestId);
      const outcome = await write(
        actor,
        'commit-booking',
        'appointment-book',
        appointmentId,
        request.providerId,
        async (exec, at) => {
          const names = await patients(exec, actor.tenantId);
          if (!(await resources(exec, actor.tenantId, 'provider')).includes(request.providerId))
            return refused('unknown-provider', 'This provider is not available at this practice.');
          if (!names.has(request.patientId))
            return refused('unknown-patient', 'This patient is not registered at this practice.');
          const room = (await resources(exec, actor.tenantId, 'room'))[0];
          if (room === undefined)
            return refused('resource-conflict', 'No room is available at this practice.');
          const wanted = {
            appointmentId,
            providerId: request.providerId,
            patientId: request.patientId,
            resourceIds: [room],
            start: slot.start,
          };
          const prior = await exec.query(
            `SELECT ${appointmentColumns} FROM sched.appointment
            WHERE tenant_id = $1 AND appointment_id = $2`,
            [actor.tenantId, appointmentId],
          );
          if (prior.rows[0] !== undefined) {
            // A resend of the same booking answers with the booking it already made.
            const existing = appointmentRow(prior.rows[0]);
            return existing.state === 'booked' &&
              existing.providerId === wanted.providerId &&
              existing.patientId === wanted.patientId &&
              existing.start === wanted.start
              ? { outcome: 'booked', appointment: view(existing, names) }
              : refused('request-reused', 'This booking request was already used. Start again.');
          }
          const refusal = conflictRefusal(
            await conflicts(
              exec,
              actor.tenantId,
              [
                { kind: 'provider', id: wanted.providerId },
                { kind: 'patient', id: wanted.patientId },
                { kind: 'resource', id: room },
              ],
              slot,
              appointmentId,
            ),
            request.time,
          );
          if (refusal !== null) return refused(refusal.code, refusal.message);
          await insertBooked(exec, actor.tenantId, at, wanted, slot.end, null);
          return {
            outcome: 'booked',
            appointment: view({ ...wanted, state: 'booked', version: 1 }, names),
          };
        },
      );
      return notified(actor, outcome, 'reminder');
    },

    async move(actor, request) {
      changeRequest(request);
      const slot = slotInterval(request.date, request.time);
      if (slot === null) throw new ScheduleRequestError('Invalid new time');
      const outcome = await write(
        actor,
        'replace-appointment',
        'appointment-move',
        request.appointmentId,
        anyProvider,
        async (exec, at) => {
          const original = await current(exec, actor.tenantId, request);
          if ('outcome' in original) return original;
          const refusal = conflictRefusal(
            await conflicts(
              exec,
              actor.tenantId,
              [
                { kind: 'provider', id: original.providerId },
                { kind: 'patient', id: original.patientId },
                ...original.resourceIds.map((id) => ({ kind: 'resource', id })),
              ],
              slot,
              original.appointmentId,
            ),
            request.time,
          );
          // Refused before anything changes, so the original appointment stays exactly as it was.
          if (refusal !== null) return refused(refusal.code, refusal.message);
          const replacement = {
            ...original,
            appointmentId: derivedId(original.appointmentId, String(original.version)),
            start: slot.start,
          };
          await retire(exec, actor.tenantId, original.appointmentId, 'superseded');
          await insertBooked(
            exec,
            actor.tenantId,
            at,
            replacement,
            slot.end,
            original.appointmentId,
          );
          return {
            outcome: 'moved',
            appointment: view(
              { ...replacement, state: 'booked', version: 1 },
              await patients(exec, actor.tenantId),
            ),
          };
        },
      );
      // The moved appointment is a new one, so the patient gets a reminder for the new time.
      return notified(actor, outcome, 'reminder');
    },

    async cancel(actor, request) {
      changeRequest(request);
      const outcome = await write(
        actor,
        'cancel-appointment',
        'appointment-cancel',
        request.appointmentId,
        anyProvider,
        async (exec) => {
          const original = await current(exec, actor.tenantId, request);
          if ('outcome' in original) return original;
          await retire(exec, actor.tenantId, original.appointmentId, 'cancelled');
          return {
            outcome: 'cancelled',
            appointment: view(
              { ...original, state: 'cancelled', version: original.version + 1 },
              await patients(exec, actor.tenantId),
            ),
          };
        },
      );
      return notified(actor, outcome, 'cancelled');
    },
  };
}
