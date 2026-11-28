/**
 * `wp040-scheduling-port/v1` synthetic double (assignment ruling 5). Package
 * local, network-free, synthetic-only and version-pinned. It creates no
 * appointment/hold/resource/waitlist tables and imports no WP-040 source. It
 * cannot close scheduling parity: once WP-040 is canonical, the same corpus
 * must pass against the integrated WP-040 API, including the atomic
 * replacement and the two-client proof.
 *
 * The double never exposes its maps for mutation and never reports a
 * replacement as committed without issuing a receipt; the original appointment
 * stays live until the replacement commits.
 */
import {
  WP040_SCHEDULING_PORT_V1,
  type AppointmentClassificationReceipt,
  type AppointmentSnapshot,
  type SchedulingAlternative,
  type SchedulingReplacementReceipt,
  type TelehealthSchedulingPortV1,
} from '../ports.js';
import { canonicalHash } from '../types.js';

export const WP040_SCHEDULING_DOUBLE_V1 = 'wp040-scheduling-double/v1' as const;

export interface SchedulingSlot {
  readonly tenantId: string;
  readonly slotId: string;
  readonly providerId: string;
  readonly serviceId: string;
  readonly licensedStates: readonly string[];
  readonly kind: SchedulingAlternative['kind'];
  readonly startsAt: string;
}

export type SchedulingDoubleMode = 'normal' | 'timeout' | 'ambiguous' | 'wrong-tenant-receipt';

type ReplacementCommand = Parameters<TelehealthSchedulingPortV1['requestAtomicReplacement']>[0];

export class Wp040SchedulingDoubleV1 implements TelehealthSchedulingPortV1 {
  public readonly contractId = WP040_SCHEDULING_PORT_V1;
  public readonly doubleId = WP040_SCHEDULING_DOUBLE_V1;
  public readonly synthetic = true as const;
  public readonly network = 'none' as const;
  public readonly calls: { readonly method: string; readonly input: unknown }[] = [];
  private readonly appointments = new Map<string, AppointmentSnapshot>();
  private readonly replacements = new Map<
    string,
    { readonly inputHash: string; readonly receipt: SchedulingReplacementReceipt }
  >();
  private readonly classifications = new Map<string, AppointmentClassificationReceipt>();
  private sequence = 0;

  public constructor(
    appointments: readonly AppointmentSnapshot[],
    private readonly slots: readonly SchedulingSlot[],
    public readonly sourceVersion = 1,
    private mode: SchedulingDoubleMode = 'normal',
  ) {
    for (const appointment of appointments) {
      if (appointment.synthetic !== true) throw new Error('SCHEDULING_DOUBLE_SYNTHETIC_ONLY');
      this.appointments.set(`${appointment.tenantId}/${appointment.appointmentId}`, appointment);
    }
  }

  public setMode(mode: SchedulingDoubleMode): void {
    this.mode = mode;
  }

  public getAppointment(ref: {
    readonly tenantId: string;
    readonly appointmentId: string;
    readonly expectedVersion?: number;
  }): Promise<AppointmentSnapshot | 'not-found' | 'version-conflict'> {
    this.calls.push({ method: 'getAppointment', input: ref });
    const found = this.appointments.get(`${ref.tenantId}/${ref.appointmentId}`);
    if (found === undefined) return Promise.resolve('not-found');
    if (ref.expectedVersion !== undefined && found.version !== ref.expectedVersion) {
      return Promise.resolve('version-conflict');
    }
    return Promise.resolve(found);
  }

  public listLicensedAlternatives(
    query: Parameters<TelehealthSchedulingPortV1['listLicensedAlternatives']>[0],
  ): Promise<readonly SchedulingAlternative[]> {
    this.calls.push({ method: 'listLicensedAlternatives', input: query });
    const after = Date.parse(query.after);
    return Promise.resolve(
      this.slots
        .filter(
          (slot) =>
            slot.tenantId === query.tenantId &&
            slot.serviceId === query.serviceId &&
            Date.parse(slot.startsAt) > after &&
            // In-person/waitlist/referral are always offerable; a telehealth
            // slot only when the provider is licensed in the patient state.
            (slot.kind !== 'licensed-telehealth' ||
              slot.licensedStates.includes(query.patientState)),
        )
        .map((slot) => ({
          tenantId: query.tenantId,
          patientId: query.patientId,
          visitId: query.visitId,
          slotId: slot.slotId,
          providerId: slot.providerId,
          patientState: query.patientState,
          kind: slot.kind,
          startsAt: slot.startsAt,
          queryHash: query.queryHash,
          sourceVersion: this.sourceVersion,
          actionAt: query.actionAt,
          synthetic: true,
        })),
    );
  }

  public requestAtomicReplacement(
    command: ReplacementCommand,
  ): Promise<SchedulingReplacementReceipt> {
    this.calls.push({ method: 'requestAtomicReplacement', input: command });
    if (this.mode === 'timeout') return Promise.reject(new Error('SCHEDULING_TIMEOUT'));
    const key = `${command.tenantId}/${command.idempotencyKey}`;
    const prior = this.replacements.get(key);
    const base = {
      tenantId: this.mode === 'wrong-tenant-receipt' ? 'riverbend-synthetic' : command.tenantId,
      patientId: command.patientId,
      visitId: command.visitId,
      idempotencyKey: command.idempotencyKey,
      originalAppointmentId: command.originalAppointmentId,
      replacementSlotId: command.replacementSlotId,
      sourceVersion: this.sourceVersion,
      inputHash: command.inputHash,
      actionAt: command.actionAt,
      synthetic: true,
    };
    if (prior !== undefined) {
      if (prior.inputHash !== command.inputHash) {
        return Promise.resolve({
          ...base,
          status: 'rejected',
          replacementAppointmentId: null,
          replacementVersion: null,
          receiptRef: `receipt-rejected-${canonicalHash(command).slice(0, 12)}`,
        });
      }
      return Promise.resolve({ ...prior.receipt, status: 'already-applied' });
    }
    if (this.mode === 'ambiguous') {
      return Promise.resolve({
        ...base,
        status: 'unknown',
        replacementAppointmentId: null,
        replacementVersion: null,
        receiptRef: `receipt-unknown-${command.idempotencyKey}`,
      });
    }
    const originalKey = `${command.tenantId}/${command.originalAppointmentId}`;
    const original = this.appointments.get(originalKey);
    if (original === undefined || original.version !== command.expectedOriginalVersion) {
      // Two-client race: the loser sees a version conflict, never a dual booking.
      return Promise.resolve({
        ...base,
        status: 'version-conflict',
        replacementAppointmentId: null,
        replacementVersion: null,
        receiptRef: `receipt-conflict-${command.idempotencyKey}`,
      });
    }
    const slot = this.slots.find(
      (candidate) =>
        candidate.tenantId === command.tenantId && candidate.slotId === command.replacementSlotId,
    );
    if (slot === undefined) {
      return Promise.resolve({
        ...base,
        status: 'rejected',
        replacementAppointmentId: null,
        replacementVersion: null,
        receiptRef: `receipt-no-slot-${command.idempotencyKey}`,
      });
    }
    this.sequence += 1;
    const replacementAppointmentId = `appt-repl-${this.sequence}-${command.visitId}`;
    const replacement: AppointmentSnapshot = {
      ...original,
      appointmentId: replacementAppointmentId,
      providerId: slot.providerId,
      version: 1,
      status: 'booked',
      locationReconfirmationRequired: true,
      observedAt: command.actionAt,
    };
    // Commit: the replacement exists before the original is released.
    this.appointments.set(`${command.tenantId}/${replacementAppointmentId}`, replacement);
    this.appointments.set(originalKey, {
      ...original,
      status: 'cancelled',
      version: original.version + 1,
    });
    const receipt: SchedulingReplacementReceipt = {
      ...base,
      status: 'committed',
      replacementAppointmentId,
      replacementVersion: 1,
      receiptRef: `receipt-replacement-${this.sequence}`,
    };
    this.replacements.set(key, { inputHash: command.inputHash, receipt });
    return Promise.resolve(receipt);
  }

  public classifyFailedAppointment(
    command: Parameters<TelehealthSchedulingPortV1['classifyFailedAppointment']>[0],
  ): Promise<AppointmentClassificationReceipt> {
    this.calls.push({ method: 'classifyFailedAppointment', input: command });
    const key = `${command.tenantId}/${command.idempotencyKey}`;
    const prior = this.classifications.get(key);
    if (prior !== undefined) return Promise.resolve(prior);
    const receipt: AppointmentClassificationReceipt = {
      tenantId: command.tenantId,
      appointmentId: command.appointmentId,
      classification: 'failed-no-show-equivalent',
      receiptRef: `receipt-classified-${command.appointmentId}`,
      sourceVersion: this.sourceVersion,
      synthetic: true,
    };
    const apptKey = `${command.tenantId}/${command.appointmentId}`;
    const appointment = this.appointments.get(apptKey);
    if (appointment !== undefined) {
      this.appointments.set(apptKey, {
        ...appointment,
        status: 'failed-no-show-equivalent',
        version: appointment.version + 1,
      });
    }
    this.classifications.set(key, receipt);
    return Promise.resolve(receipt);
  }

  /** Read-only view for assertions (a copy — never the live map). */
  public snapshot(): readonly AppointmentSnapshot[] {
    return [...this.appointments.values()];
  }
}
