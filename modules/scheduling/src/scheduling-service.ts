import type {
  AuthorityRequest,
  SchedulingAuthorityPort,
  SchedulingCapabilityPort,
  SchedulingClock,
  SchedulingProviderPort,
} from './ports.js';
import { ScopedAsyncLock } from './scoped-async-lock.js';
import {
  SchedulingError,
  type Appointment,
  type AppointmentView,
  type AuthorityContext,
  type BookingReceipt,
  type ClassifyFailedAppointmentCommand,
  type ClinicalPrerequisites,
  type CommitBookingCommand,
  type FailedAppointmentClassification,
  type Hold,
  type HoldSlotCommand,
  type PolicySnapshot,
  type ReplaceAppointmentCommand,
  type ReplaceAppointmentResult,
  type SchedulingOperation,
  type SchedulingScope,
  type SlotOffer,
  type TimeInterval,
  type WaitlistEntry,
  type WorkItemObligation,
} from './types.js';

type CommandOutcome<T> =
  | { state: 'complete'; fingerprint: string; result: T }
  | { state: 'indeterminate'; fingerprint: string; effectIdentity: string };

class CommandAuthorityPort implements SchedulingAuthorityPort {
  async evaluate(request: AuthorityRequest): Promise<AuthorityContext> {
    return structuredClone(request.expected);
  }
}

class SystemSchedulingClock implements SchedulingClock {
  now(): string {
    return new Date().toISOString();
  }
}

export interface HoldResult {
  hold: Hold;
  receipt: BookingReceipt;
}

export interface BookingResult {
  appointment: Appointment;
  receipt: BookingReceipt;
  warnings: readonly string[];
}

export interface ReconcileReceiptCommand {
  idempotencyKey: string;
  receipt: BookingReceipt;
  expectedEffectIdentity: string;
  expectedAuthorityEpoch: number;
  currentSourceVersion: number;
  patientId: string;
  scope: SchedulingScope;
  authority: AuthorityContext;
}

interface PendingReplacement {
  command: ReplaceAppointmentCommand;
  mapKey: string;
  fingerprint: string;
  originalScope: SchedulingScope;
}

export class SchedulingService {
  readonly holds = new Map<string, Hold>();
  readonly appointments = new Map<string, Appointment>();
  readonly waitlist = new Map<string, WaitlistEntry>();
  readonly obligations: WorkItemObligation[] = [];
  readonly reconciliation: Array<{ effectIdentity: string; reason: string }> = [];

  private readonly idempotentResults = new Map<string, CommandOutcome<unknown>>();
  private readonly receiptEffects = new Set<string>();
  private readonly pendingReplacements = new Map<string, PendingReplacement>();
  /** Unknown replacements closed as never applied. A later receipt for one is quarantined. */
  private readonly replacementsNotApplied = new Set<string>();
  private readonly appointmentReceipts = new Map<
    string,
    { receiptId: string; sourceVersion: number }
  >();
  private readonly indeterminateScopeKeys = new Set<string>();
  private readonly locks = new ScopedAsyncLock();
  private sequence = 0;

  constructor(
    private readonly capability: SchedulingCapabilityPort,
    private readonly provider: SchedulingProviderPort,
    private readonly authority: SchedulingAuthorityPort = new CommandAuthorityPort(),
    private readonly clock: SchedulingClock = new SystemSchedulingClock(),
  ) {}

  searchAvailability(offers: readonly SlotOffer[], patientId: string): SlotOffer[] {
    return offers.filter((offer) => {
      try {
        this.assertFiniteInterval(offer);
        this.assertNoConflict(offer, patientId);
        return true;
      } catch (error) {
        if (error instanceof SchedulingError) return false;
        throw error;
      }
    });
  }

  async holdSlot(command: HoldSlotCommand): Promise<HoldResult> {
    const snapshot = structuredClone(command);
    this.validateHoldCommand(snapshot);
    return this.locks.run(this.scopeLockKeys(snapshot.offer, snapshot.patientId), () =>
      this.holdSlotLocked(snapshot),
    );
  }

  private async holdSlotLocked(command: HoldSlotCommand): Promise<HoldResult> {
    const fingerprint = JSON.stringify(command);
    const mapKey = this.idempotencyMapKey(command.offer.tenantId, command.idempotencyKey);
    const replay = this.replay<HoldResult>(mapKey, fingerprint);
    if (replay !== undefined) return replay;
    this.assertScopeNotIndeterminate(command.offer, command.patientId);

    this.assertBookable(
      command.offer,
      command.patientId,
      command.prerequisites,
      command.idempotencyKey,
    );

    await this.authorize('scheduling.booking', 'hold-slot', command.offer, command.authority, true);
    const observedAt = this.clock.now();
    this.assertStrictInstant(observedAt);
    this.expireHolds(command.offer.tenantId, observedAt);
    this.assertNoConflict(command.offer, command.patientId);
    const effectIdentity = this.effectIdentity('hold-slot', command.offer, command.idempotencyKey);
    let receipt: BookingReceipt;
    try {
      receipt = await this.provider.hold({
        effectIdentity,
        offer: command.offer,
        patientId: command.patientId,
        authorityEpoch: command.authority.epoch,
      });
      this.assertReceipt(receipt, {
        tenantId: command.offer.tenantId,
        effectIdentity,
        authorityEpoch: command.authority.epoch,
        minimumSourceVersion: command.offer.sourceVersion,
      });
    } catch (error) {
      this.recordProviderFailure(
        mapKey,
        fingerprint,
        effectIdentity,
        error,
        command.offer,
        command.patientId,
      );
      throw error;
    }
    this.sequence += 1;
    const hold: Hold = {
      ...command.offer,
      holdId: `hold-${this.sequence}`,
      patientId: command.patientId,
      expiresAt: new Date(
        Date.parse(observedAt) + command.holdDurationMinutes * 60_000,
      ).toISOString(),
      authorityEpoch: command.authority.epoch,
      state: 'live',
    };
    const result = { hold, receipt };
    this.holds.set(hold.holdId, hold);
    this.remember(mapKey, fingerprint, result);
    return structuredClone(result);
  }

  async commitBooking(command: CommitBookingCommand): Promise<BookingResult> {
    const snapshot = structuredClone(command);
    this.validateAuthority(snapshot.authority);
    this.validateScope(snapshot.scope);
    this.assertStrictInstant(snapshot.now);
    if (
      !Number.isSafeInteger(snapshot.expectedSourceVersion) ||
      snapshot.expectedSourceVersion < 0
    ) {
      throw new SchedulingError(
        'SOURCE_VERSION_STALE',
        'Source version must be a nonnegative integer.',
      );
    }
    const hold = this.holds.get(snapshot.holdId);
    const keys = [
      `hold:${snapshot.scope.tenantId}:${snapshot.holdId}`,
      ...this.scopeLockKeys(snapshot.scope, hold?.patientId ?? 'unknown-patient'),
    ];
    return this.locks.run(keys, () => this.commitBookingLocked(snapshot));
  }

  private async commitBookingLocked(command: CommitBookingCommand): Promise<BookingResult> {
    const fingerprint = JSON.stringify(command);
    const mapKey = this.idempotencyMapKey(command.scope.tenantId, command.idempotencyKey);
    const replay = this.replay<BookingResult>(mapKey, fingerprint);
    if (replay !== undefined) return replay;

    const hold = this.holds.get(command.holdId);
    if (hold !== undefined) this.assertScopeNotIndeterminate(command.scope, hold.patientId);
    if (hold === undefined || hold.state !== 'live') {
      throw new SchedulingError('SLOT_NO_LONGER_AVAILABLE', 'The hold is not live.');
    }
    this.assertSameScope(command.scope, hold);
    if (command.authority.epoch !== hold.authorityEpoch) {
      throw new SchedulingError('AUTHORITY_EPOCH_STALE', 'The hold authority epoch is stale.');
    }
    if (command.expectedSourceVersion !== hold.sourceVersion) {
      throw new SchedulingError('SOURCE_VERSION_STALE', 'The expected source version is stale.');
    }
    const observedAt = this.clock.now();
    this.assertStrictInstant(observedAt);
    if (Date.parse(observedAt) >= Date.parse(hold.expiresAt)) {
      hold.state = 'expired';
      throw new SchedulingError('HOLD_EXPIRED', 'The hold has expired.');
    }

    await this.authorize('scheduling.booking', 'commit-booking', hold, command.authority, true);
    const effectIdentity = this.effectIdentity('commit-booking', hold, command.idempotencyKey);
    let receipt: BookingReceipt;
    try {
      receipt = await this.provider.commit({
        effectIdentity,
        holdId: hold.holdId,
        tenantId: hold.tenantId,
        authorityEpoch: command.authority.epoch,
        expectedSourceVersion: command.expectedSourceVersion,
      });
      this.assertReceipt(receipt, {
        tenantId: hold.tenantId,
        effectIdentity,
        authorityEpoch: command.authority.epoch,
        minimumSourceVersion: command.expectedSourceVersion,
      });
    } catch (error) {
      this.recordProviderFailure(mapKey, fingerprint, effectIdentity, error, hold, hold.patientId);
      if (this.isIndeterminateProviderError(error)) hold.state = 'indeterminate';
      throw error;
    }

    this.sequence += 1;
    const appointment: Appointment = {
      appointmentId: `appointment-${this.sequence}`,
      tenantId: hold.tenantId,
      locationId: hold.locationId,
      providerId: hold.providerId,
      resourceIds: [...hold.resourceIds],
      patientId: hold.patientId,
      serviceId: hold.serviceId,
      start: hold.start,
      end: hold.end,
      state: 'booked',
      version: 1,
    };
    const warnings = this.policyWarnings(hold.policy, command.currentPolicy);
    hold.state = 'converted';
    receipt.appointmentId = appointment.appointmentId;
    this.appointments.set(appointment.appointmentId, appointment);
    this.noteReceipt(appointment.appointmentId, receipt);
    const result = { appointment, receipt, warnings };
    this.remember(mapKey, fingerprint, result);
    return structuredClone(result);
  }

  async releaseHold(
    holdId: string,
    scope: SchedulingScope,
    authority: AuthorityContext,
    idempotencyKey: string,
  ): Promise<BookingReceipt> {
    const trustedScope = structuredClone(scope);
    this.validateScope(trustedScope);
    this.validateAuthority(authority);
    return this.locks.run(
      [`hold:${trustedScope.tenantId}:${holdId}`, ...this.scopeLockKeys(trustedScope)],
      () => this.releaseHoldLocked(holdId, trustedScope, authority, idempotencyKey),
    );
  }

  private async releaseHoldLocked(
    holdId: string,
    scope: SchedulingScope,
    authority: AuthorityContext,
    idempotencyKey: string,
  ): Promise<BookingReceipt> {
    const fingerprint = JSON.stringify({ holdId, scope, authority, idempotencyKey });
    const mapKey = this.idempotencyMapKey(scope.tenantId, idempotencyKey);
    const replay = this.replay<BookingReceipt>(mapKey, fingerprint);
    if (replay !== undefined) return replay;
    const hold = this.holds.get(holdId);
    if (hold === undefined || hold.state !== 'live') {
      throw new SchedulingError('SLOT_NO_LONGER_AVAILABLE', 'The hold is not live.');
    }
    this.assertSameScope(scope, hold);
    await this.authorize('scheduling.protective', 'release-hold', hold, authority, false);
    const effectIdentity = this.effectIdentity('release-hold', hold, idempotencyKey);
    let receipt: BookingReceipt;
    try {
      receipt = await this.provider.release({
        effectIdentity,
        tenantId: hold.tenantId,
        targetId: holdId,
        authorityEpoch: authority.epoch,
      });
      this.assertReceipt(receipt, {
        tenantId: hold.tenantId,
        effectIdentity,
        authorityEpoch: authority.epoch,
        minimumSourceVersion: 0,
      });
    } catch (error) {
      this.recordProviderFailure(mapKey, fingerprint, effectIdentity, error, hold, hold.patientId);
      throw error;
    }
    hold.state = 'released';
    this.remember(mapKey, fingerprint, receipt);
    return structuredClone(receipt);
  }

  async cancelAppointment(
    appointmentId: string,
    scope: SchedulingScope,
    authority: AuthorityContext,
    idempotencyKey: string,
  ): Promise<BookingReceipt> {
    const trustedScope = structuredClone(scope);
    this.validateScope(trustedScope);
    this.validateAuthority(authority);
    const appointment = this.appointments.get(appointmentId);
    return this.locks.run(
      [
        `appointment:${trustedScope.tenantId}:${appointmentId}`,
        ...this.scopeLockKeys(trustedScope, appointment?.patientId),
      ],
      () => this.cancelAppointmentLocked(appointmentId, trustedScope, authority, idempotencyKey),
    );
  }

  private async cancelAppointmentLocked(
    appointmentId: string,
    scope: SchedulingScope,
    authority: AuthorityContext,
    idempotencyKey: string,
  ): Promise<BookingReceipt> {
    const fingerprint = JSON.stringify({ appointmentId, scope, authority, idempotencyKey });
    const mapKey = this.idempotencyMapKey(scope.tenantId, idempotencyKey);
    const replay = this.replay<BookingReceipt>(mapKey, fingerprint);
    if (replay !== undefined) return replay;
    const appointment = this.appointments.get(appointmentId);
    if (appointment === undefined || appointment.state !== 'booked') {
      throw new SchedulingError('SLOT_NO_LONGER_AVAILABLE', 'The appointment is not booked.');
    }
    this.assertSameScope(scope, appointment);
    await this.authorize(
      'scheduling.protective',
      'cancel-appointment',
      appointment,
      authority,
      false,
    );
    const effectIdentity = this.effectIdentity('cancel-appointment', appointment, idempotencyKey);
    let receipt: BookingReceipt;
    try {
      receipt = await this.provider.cancel({
        effectIdentity,
        tenantId: appointment.tenantId,
        targetId: appointmentId,
        authorityEpoch: authority.epoch,
      });
      this.assertReceipt(receipt, {
        tenantId: appointment.tenantId,
        effectIdentity,
        authorityEpoch: authority.epoch,
        minimumSourceVersion: 0,
      });
    } catch (error) {
      this.recordProviderFailure(
        mapKey,
        fingerprint,
        effectIdentity,
        error,
        appointment,
        appointment.patientId,
      );
      throw error;
    }
    appointment.state = 'cancelled';
    appointment.version += 1;
    receipt.appointmentId = appointmentId;
    this.noteReceipt(appointmentId, receipt);
    this.remember(mapKey, fingerprint, receipt);
    return structuredClone(receipt);
  }

  /** Read one appointment by id. Another tenant's appointment is `not-found`. */
  getAppointment(ref: {
    tenantId: string;
    appointmentId: string;
    expectedVersion?: number;
  }): AppointmentView | 'not-found' | 'version-conflict' {
    const appointment = this.appointments.get(ref.appointmentId);
    if (appointment === undefined || appointment.tenantId !== ref.tenantId) return 'not-found';
    if (ref.expectedVersion !== undefined && ref.expectedVersion !== appointment.version) {
      return 'version-conflict';
    }
    const latest = this.appointmentReceipts.get(ref.appointmentId);
    return {
      appointment: structuredClone(appointment),
      sourceVersion: latest?.sourceVersion ?? 0,
      receiptId: latest?.receiptId ?? null,
    };
  }

  /**
   * Moves a booked appointment to another slot as one effect. The original stays booked until
   * the provider confirms the replacement; on any other outcome nothing here changes. Two
   * callers racing on the same original end with one `committed` and one `version-conflict`.
   */
  async replaceAppointment(command: ReplaceAppointmentCommand): Promise<ReplaceAppointmentResult> {
    const snapshot = structuredClone(command);
    try {
      this.validateScope(snapshot.offer);
      this.validateAuthority(snapshot.authority);
      this.assertStrictInstant(snapshot.now);
      this.assertStrictInstant(snapshot.offer.policy.capturedAt);
      if (
        snapshot.idempotencyKey.trim().length === 0 ||
        snapshot.originalAppointmentId.trim().length === 0 ||
        snapshot.patientId.trim().length === 0 ||
        snapshot.reason.trim().length === 0 ||
        snapshot.offer.slotId.trim().length === 0 ||
        snapshot.offer.serviceId.trim().length === 0 ||
        snapshot.offer.policy.version.trim().length === 0 ||
        !Number.isSafeInteger(snapshot.offer.sourceVersion) ||
        snapshot.offer.sourceVersion < 0 ||
        !Number.isSafeInteger(snapshot.expectedOriginalVersion) ||
        snapshot.expectedOriginalVersion < 1
      ) {
        throw new SchedulingError(
          'SOURCE_VERSION_STALE',
          'Replacement identity and versions are invalid.',
        );
      }
    } catch (error) {
      return this.rejectedReplacement(error);
    }
    const original = this.appointments.get(snapshot.originalAppointmentId);
    const keys = [
      `appointment:${snapshot.offer.tenantId}:${snapshot.originalAppointmentId}`,
      ...this.scopeLockKeys(snapshot.offer, snapshot.patientId),
      ...(original === undefined ? [] : this.scopeLockKeys(original, original.patientId)),
    ];
    return this.locks.run(keys, async () => {
      try {
        return await this.replaceAppointmentLocked(snapshot);
      } catch (error) {
        return this.rejectedReplacement(error);
      }
    });
  }

  private async replaceAppointmentLocked(
    command: ReplaceAppointmentCommand,
  ): Promise<ReplaceAppointmentResult> {
    const tenantId = command.offer.tenantId;
    const fingerprint = JSON.stringify(command);
    const mapKey = this.idempotencyMapKey(tenantId, command.idempotencyKey);
    const prior = this.idempotentResults.get(mapKey);
    if (prior !== undefined) {
      if (prior.fingerprint !== fingerprint) {
        throw new SchedulingError(
          'IDEMPOTENCY_CONFLICT',
          'The idempotency key was reused for a different command.',
        );
      }
      if (prior.state === 'indeterminate') {
        return { status: 'unknown', effectIdentity: prior.effectIdentity };
      }
      const first = structuredClone(prior.result as ReplaceAppointmentResult);
      return first.status === 'committed' ? { ...first, status: 'already-applied' } : first;
    }

    const original = this.appointments.get(command.originalAppointmentId);
    if (
      original === undefined ||
      original.tenantId !== tenantId ||
      original.patientId !== command.patientId
    ) {
      throw new SchedulingError(
        'SLOT_NO_LONGER_AVAILABLE',
        'The original appointment was not found for this tenant and patient.',
      );
    }
    if (original.version !== command.expectedOriginalVersion) {
      return { status: 'version-conflict', currentVersion: original.version };
    }
    if (original.state !== 'booked') {
      throw new SchedulingError('SLOT_NO_LONGER_AVAILABLE', 'The original is not booked.');
    }
    this.assertScopeNotIndeterminate(command.offer, command.patientId);
    this.assertScopeNotIndeterminate(original, original.patientId);
    this.assertBookable(
      command.offer,
      command.patientId,
      command.prerequisites,
      command.idempotencyKey,
    );
    await this.authorize(
      'scheduling.booking',
      'replace-appointment',
      command.offer,
      command.authority,
      true,
    );
    await this.authorize(
      'scheduling.protective',
      'replace-appointment',
      original,
      command.authority,
      false,
    );
    const observedAt = this.clock.now();
    this.assertStrictInstant(observedAt);
    this.expireHolds(tenantId, observedAt);
    // The original is released by the same effect, so it does not block its own replacement.
    this.assertNoConflict(command.offer, command.patientId, original.appointmentId);

    const effectIdentity = this.effectIdentity(
      'replace-appointment',
      command.offer,
      command.idempotencyKey,
    );
    let receipt: BookingReceipt;
    try {
      receipt = await this.provider.replace({
        effectIdentity,
        tenantId,
        originalAppointmentId: original.appointmentId,
        expectedOriginalVersion: command.expectedOriginalVersion,
        offer: command.offer,
        patientId: command.patientId,
        authorityEpoch: command.authority.epoch,
      });
      this.assertReceipt(receipt, {
        tenantId,
        effectIdentity,
        authorityEpoch: command.authority.epoch,
        minimumSourceVersion: command.offer.sourceVersion,
      });
    } catch (error) {
      this.recordProviderFailure(
        mapKey,
        fingerprint,
        effectIdentity,
        error,
        command.offer,
        command.patientId,
      );
      if (!this.isIndeterminateProviderError(error)) throw error;
      // Either booking may be the live one at the provider: block the original's scope too.
      for (const lockKey of this.scopeLockKeys(original, original.patientId)) {
        this.indeterminateScopeKeys.add(lockKey);
      }
      // Kept so that reconciliation can finish or drop exactly this replacement. A resend after
      // "not applied" reuses the effect id; it is a live effect again, not a closed one.
      this.replacementsNotApplied.delete(effectIdentity);
      this.pendingReplacements.set(effectIdentity, {
        command,
        mapKey,
        fingerprint,
        originalScope: {
          tenantId,
          locationId: original.locationId,
          providerId: original.providerId,
          resourceIds: [...original.resourceIds],
        },
      });
      return { status: 'unknown', effectIdentity };
    }
    this.replacementsNotApplied.delete(effectIdentity);
    return structuredClone(this.applyReplacement(command, receipt, mapKey, fingerprint));
  }

  /**
   * One synchronous step: there is no await between booking the replacement and releasing the
   * original, so no reader of this service ever sees both booked or neither.
   */
  private applyReplacement(
    command: ReplaceAppointmentCommand,
    receipt: BookingReceipt,
    mapKey: string,
    fingerprint: string,
  ): ReplaceAppointmentResult {
    const tenantId = command.offer.tenantId;
    const original = this.appointments.get(command.originalAppointmentId);
    if (original === undefined) {
      throw new SchedulingError('RECONCILIATION_REQUIRED', 'The original appointment is gone.');
    }
    this.sequence += 1;
    const replacement: Appointment = {
      appointmentId: `appointment-${this.sequence}`,
      tenantId,
      locationId: command.offer.locationId,
      providerId: command.offer.providerId,
      resourceIds: [...command.offer.resourceIds],
      patientId: command.patientId,
      serviceId: command.offer.serviceId,
      start: command.offer.start,
      end: command.offer.end,
      state: 'booked',
      version: 1,
      predecessorAppointmentId: original.appointmentId,
    };
    // Only a reconciled replacement can find the original changed (it was cancelled or
    // classified while the outcome was unknown). The provider released it either way.
    if (original.state === 'booked') {
      original.state = 'superseded';
      original.version += 1;
    }
    receipt.appointmentId = replacement.appointmentId;
    this.appointments.set(replacement.appointmentId, replacement);
    this.noteReceipt(replacement.appointmentId, receipt);
    this.noteReceipt(original.appointmentId, receipt);
    const result: ReplaceAppointmentResult = {
      status: 'committed',
      original: structuredClone(original),
      replacement,
      receipt,
    };
    this.remember(mapKey, fingerprint, result);
    return result;
  }

  /**
   * Closes an `unknown` replacement that the provider confirms did NOT happen. The original
   * stays booked, both scopes are usable again and the same command may be sent again.
   * A replacement that DID happen is closed with `reconcileReceipt` and the provider's receipt.
   */
  async reconcileReplacementNotApplied(command: {
    effectIdentity: string;
    authority: AuthorityContext;
  }): Promise<void> {
    this.validateAuthority(command.authority);
    const pending = this.pendingReplacements.get(command.effectIdentity);
    if (pending === undefined) {
      throw new SchedulingError(
        'RECONCILIATION_REQUIRED',
        'No unknown replacement has this effect.',
      );
    }
    for (const scope of [pending.command.offer, pending.originalScope]) {
      await this.authorize(
        'scheduling.protective',
        'reconcile-receipt',
        scope,
        command.authority,
        false,
      );
    }
    if (this.pendingReplacements.get(command.effectIdentity) !== pending) {
      // A receipt was reconciled meanwhile: the replacement was applied, not dropped.
      throw new SchedulingError(
        'RECONCILIATION_REQUIRED',
        'The replacement was reconciled as applied while this call waited.',
      );
    }
    this.settlePendingReplacement(command.effectIdentity, pending);
    this.replacementsNotApplied.add(command.effectIdentity);
    this.idempotentResults.delete(pending.mapKey);
    this.reconciliation.push({
      effectIdentity: command.effectIdentity,
      reason: 'replacement-confirmed-not-applied',
    });
  }

  private settlePendingReplacement(effectIdentity: string, pending: PendingReplacement): void {
    this.pendingReplacements.delete(effectIdentity);
    for (const key of [
      ...this.scopeLockKeys(pending.command.offer, pending.command.patientId),
      ...this.scopeLockKeys(pending.originalScope, pending.command.patientId),
    ]) {
      this.indeterminateScopeKeys.delete(key);
    }
  }

  private rejectedReplacement(error: unknown): ReplaceAppointmentResult {
    return {
      status: 'rejected',
      code: error instanceof SchedulingError ? error.code : 'SLOT_NO_LONGER_AVAILABLE',
      message: this.errorMessage(error),
    };
  }

  /**
   * Marks a booked appointment as failed for a platform or media reason. This is not a no-show:
   * `Increment2Engine.recordNoShow` refuses an appointment in this state.
   */
  async classifyFailedAppointment(
    command: ClassifyFailedAppointmentCommand,
  ): Promise<FailedAppointmentClassification> {
    const snapshot = structuredClone(command);
    this.validateAuthority(snapshot.authority);
    if (
      snapshot.idempotencyKey.trim().length === 0 ||
      snapshot.tenantId.trim().length === 0 ||
      snapshot.appointmentId.trim().length === 0 ||
      snapshot.reasonRef.trim().length === 0
    ) {
      throw new SchedulingError('CAPABILITY_DENIED', 'Classification identity is incomplete.');
    }
    const known = this.appointments.get(snapshot.appointmentId);
    return this.locks.run(
      [
        `appointment:${snapshot.tenantId}:${snapshot.appointmentId}`,
        ...(known === undefined ? [] : this.scopeLockKeys(known, known.patientId)),
      ],
      async () => {
        const fingerprint = JSON.stringify(snapshot);
        const mapKey = this.idempotencyMapKey(snapshot.tenantId, snapshot.idempotencyKey);
        const replay = this.replay<FailedAppointmentClassification>(mapKey, fingerprint);
        if (replay !== undefined) return replay;
        const appointment = this.appointments.get(snapshot.appointmentId);
        if (
          appointment === undefined ||
          appointment.tenantId !== snapshot.tenantId ||
          appointment.state !== 'booked'
        ) {
          throw new SchedulingError('SLOT_NO_LONGER_AVAILABLE', 'The appointment is not booked.');
        }
        await this.authorize(
          'scheduling.protective',
          'classify-failed-appointment',
          appointment,
          snapshot.authority,
          false,
        );
        appointment.state = 'failed-no-show-equivalent';
        appointment.version += 1;
        appointment.failureReasonRef = snapshot.reasonRef;
        const result: FailedAppointmentClassification = {
          classification: 'failed-no-show-equivalent',
          appointment: structuredClone(appointment),
          receiptRef: `classification|${appointment.tenantId}|${appointment.appointmentId}|v${appointment.version}`,
          sourceVersion:
            this.appointmentReceipts.get(appointment.appointmentId)?.sourceVersion ?? 0,
        };
        this.remember(mapKey, fingerprint, result);
        return structuredClone(result);
      },
    );
  }

  async reconcileReceipt(
    command: ReconcileReceiptCommand,
  ): Promise<'accepted' | 'duplicate' | 'quarantined'> {
    const fingerprint = JSON.stringify(command);
    const mapKey = this.idempotencyMapKey(command.scope.tenantId, command.idempotencyKey);
    this.validateScope(command.scope);
    this.validateAuthority(command.authority);
    if (
      !Number.isSafeInteger(command.expectedAuthorityEpoch) ||
      command.expectedAuthorityEpoch < 0 ||
      !Number.isSafeInteger(command.currentSourceVersion) ||
      command.currentSourceVersion < 0
    ) {
      throw new SchedulingError(
        'SOURCE_VERSION_STALE',
        'Receipt versions must be nonnegative integers.',
      );
    }
    const replay = this.replay<'accepted' | 'duplicate' | 'quarantined'>(mapKey, fingerprint);
    if (replay !== undefined) return replay;
    await this.authorize(
      'scheduling.protective',
      'reconcile-receipt',
      command.scope,
      command.authority,
      false,
    );
    // Finishing an unknown replacement also releases the original: authorize its scope too.
    const pendingScope = this.pendingReplacements.get(
      command.receipt.effectIdentity,
    )?.originalScope;
    if (pendingScope !== undefined) {
      await this.authorize(
        'scheduling.protective',
        'reconcile-receipt',
        pendingScope,
        command.authority,
        false,
      );
    }
    this.assertReceipt(command.receipt, {
      tenantId: command.scope.tenantId,
      effectIdentity: command.expectedEffectIdentity,
      authorityEpoch: command.expectedAuthorityEpoch,
      minimumSourceVersion: 0,
    });
    if (command.receipt.sourceVersion < command.currentSourceVersion) {
      this.reconciliation.push({
        effectIdentity: command.receipt.effectIdentity,
        reason: 'SOURCE_VERSION_STALE',
      });
      this.remember(mapKey, fingerprint, 'quarantined');
      return 'quarantined';
    }
    if (
      this.replacementsNotApplied.has(command.receipt.effectIdentity) &&
      !this.pendingReplacements.has(command.receipt.effectIdentity)
    ) {
      // The provider now reports an effect that was confirmed as never applied: do not apply
      // it, and flag the contradiction for a human.
      this.reconciliation.push({
        effectIdentity: command.receipt.effectIdentity,
        reason: 'receipt-after-replacement-confirmed-not-applied',
      });
      this.remember(mapKey, fingerprint, 'quarantined');
      return 'quarantined';
    }
    if (this.receiptEffects.has(command.receipt.effectIdentity)) {
      this.remember(mapKey, fingerprint, 'duplicate');
      return 'duplicate';
    }
    this.receiptEffects.add(command.receipt.effectIdentity);
    for (const key of this.scopeLockKeys(command.scope, command.patientId)) {
      this.indeterminateScopeKeys.delete(key);
    }
    // The receipt of an unknown replacement: finish it (book the replacement, release the
    // original) and free the original's scope as well.
    const pending = this.pendingReplacements.get(command.receipt.effectIdentity);
    if (pending !== undefined) {
      this.settlePendingReplacement(command.receipt.effectIdentity, pending);
      this.applyReplacement(
        pending.command,
        structuredClone(command.receipt),
        pending.mapKey,
        pending.fingerprint,
      );
    }
    this.remember(mapKey, fingerprint, 'accepted');
    return 'accepted';
  }

  addWaitlistEntry(entry: WaitlistEntry): void {
    this.assertFiniteInterval(entry.requestedInterval);
    if (entry.state === 'offered') {
      if (entry.offerExpiresAt === undefined) {
        throw new SchedulingError(
          'SLOT_NO_LONGER_AVAILABLE',
          'Offered waitlist entry needs expiry.',
        );
      }
      this.assertStrictInstant(entry.offerExpiresAt);
    }
    if (
      (entry.originalAppointmentId === undefined) !==
      (entry.originalAppointmentVersion === undefined)
    ) {
      throw new SchedulingError(
        'CAPABILITY_DENIED',
        'Waitlist original identity and version must be supplied together.',
      );
    }
    this.waitlist.set(entry.waitlistEntryId, structuredClone(entry));
  }

  takeVerificationObligation(obligationId: string): void {
    const obligation = this.obligations.find(
      (candidate) => candidate.obligationId === obligationId,
    );
    if (obligation === undefined || obligation.state !== 'open') {
      throw new SchedulingError('SLOT_NO_LONGER_AVAILABLE', 'Verification obligation is not open.');
    }
    obligation.state = 'taken';
  }

  resolveVerificationObligation(obligationId: string): void {
    const obligation = this.obligations.find(
      (candidate) => candidate.obligationId === obligationId,
    );
    if (obligation === undefined || obligation.state !== 'taken') {
      throw new SchedulingError(
        'SLOT_NO_LONGER_AVAILABLE',
        'Verification obligation is not taken.',
      );
    }
    obligation.state = 'resolved';
  }

  async acceptWaitlistReplacement(
    waitlistEntryId: string,
    holdCommand: HoldSlotCommand,
    commitCommand: CommitBookingCommand,
  ): Promise<BookingResult> {
    const heldInput = structuredClone(holdCommand);
    const commitInput = structuredClone(commitCommand);
    this.validateHoldCommand(heldInput);
    this.validateScope(commitInput.scope);
    this.validateAuthority(commitInput.authority);
    const sagaFingerprint = JSON.stringify({ waitlistEntryId, heldInput, commitInput });
    const sagaMapKey = this.idempotencyMapKey(
      heldInput.offer.tenantId,
      `waitlist:${waitlistEntryId}:${commitInput.idempotencyKey}`,
    );
    return this.locks.run(
      [
        `waitlist:${heldInput.offer.tenantId}:${waitlistEntryId}`,
        ...this.scopeLockKeys(heldInput.offer, heldInput.patientId),
      ],
      () =>
        this.acceptWaitlistReplacementLocked(
          waitlistEntryId,
          heldInput,
          commitInput,
          sagaMapKey,
          sagaFingerprint,
        ),
    );
  }

  private async acceptWaitlistReplacementLocked(
    waitlistEntryId: string,
    holdCommand: HoldSlotCommand,
    commitCommand: CommitBookingCommand,
    sagaMapKey: string,
    sagaFingerprint: string,
  ): Promise<BookingResult> {
    const replay = this.replay<BookingResult>(sagaMapKey, sagaFingerprint);
    if (replay !== undefined) return replay;
    const entry = this.waitlist.get(waitlistEntryId);
    if (entry === undefined || entry.state !== 'offered') {
      throw new SchedulingError('SLOT_NO_LONGER_AVAILABLE', 'The waitlist entry is not active.');
    }
    const observedAt = this.clock.now();
    this.assertStrictInstant(observedAt);
    if (
      entry.offerExpiresAt === undefined ||
      Date.parse(observedAt) >= Date.parse(entry.offerExpiresAt)
    ) {
      throw new SchedulingError('HOLD_EXPIRED', 'The waitlist offer has expired.');
    }
    if (
      entry.tenantId !== holdCommand.offer.tenantId ||
      entry.patientId !== holdCommand.patientId
    ) {
      throw new SchedulingError(
        'CAPABILITY_DENIED',
        'Waitlist replacement identity does not match the offered booking.',
      );
    }
    const original =
      entry.originalAppointmentId === undefined
        ? undefined
        : this.appointments.get(entry.originalAppointmentId);
    if (
      entry.originalAppointmentId !== undefined &&
      (original === undefined ||
        original.tenantId !== entry.tenantId ||
        original.patientId !== entry.patientId ||
        original.state !== 'booked' ||
        original.version !== entry.originalAppointmentVersion)
    ) {
      throw new SchedulingError(
        'CAPABILITY_DENIED',
        'Waitlist replacement original appointment does not match the entry.',
      );
    }
    if (
      Date.parse(holdCommand.offer.start) < Date.parse(entry.requestedInterval.start) ||
      Date.parse(holdCommand.offer.end) > Date.parse(entry.requestedInterval.end)
    ) {
      throw new SchedulingError(
        'CAPABILITY_DENIED',
        'Replacement offer does not satisfy the waitlist interval.',
      );
    }
    const held = await this.holdSlotLocked(holdCommand);
    let result: BookingResult;
    try {
      result = await this.commitBookingLocked({ ...commitCommand, holdId: held.hold.holdId });
    } catch (error) {
      if (!this.isIndeterminateProviderError(error)) {
        const storedHold = this.holds.get(held.hold.holdId);
        if (storedHold?.state === 'live') storedHold.state = 'released';
      }
      throw error;
    }
    if (original !== undefined) {
      try {
        await this.cancelAppointmentLocked(
          original.appointmentId,
          original,
          commitCommand.authority,
          `${commitCommand.idempotencyKey}:cancel-original`,
        );
      } catch (cancellationError) {
        try {
          await this.cancelAppointmentLocked(
            result.appointment.appointmentId,
            result.appointment,
            commitCommand.authority,
            `${commitCommand.idempotencyKey}:compensate-replacement`,
          );
        } catch (compensationError) {
          this.reconciliation.push({
            effectIdentity: `${entry.tenantId}|${waitlistEntryId}|partial-replacement`,
            reason: `original-cancel:${this.errorMessage(cancellationError)};replacement-compensation:${this.errorMessage(compensationError)}`,
          });
        }
        const compensatedEffectIdentity = `${entry.tenantId}|${waitlistEntryId}|compensated-replacement`;
        this.idempotentResults.set(sagaMapKey, {
          state: 'indeterminate',
          fingerprint: sagaFingerprint,
          effectIdentity: compensatedEffectIdentity,
        });
        this.reconciliation.push({
          effectIdentity: compensatedEffectIdentity,
          reason: `waitlist-replacement-terminal-after-original-cancel:${this.errorMessage(cancellationError)}`,
        });
        throw cancellationError;
      }
      original.state = 'superseded';
      result.appointment.predecessorAppointmentId = original.appointmentId;
      this.appointments.set(result.appointment.appointmentId, result.appointment);
    }
    entry.state = 'fulfilled';
    this.remember(sagaMapKey, sagaFingerprint, result);
    return result;
  }

  /** The booking rules shared by a hold and an atomic replacement. */
  private assertBookable(
    offer: SlotOffer,
    patientId: string,
    prerequisites: ClinicalPrerequisites,
    idempotencyKey: string,
  ): void {
    this.assertFiniteInterval(offer);
    if (!offer.policy.acceptingNewPatients) {
      throw new SchedulingError(
        'POLICY_REVALIDATION_REQUIRED',
        'The offer policy does not allow a new patient hold.',
        { policyVersion: offer.policy.version },
      );
    }
    if (prerequisites.state !== 'complete') {
      if (prerequisites.state === 'needs-verification') {
        const obligationId = `wp022:${offer.tenantId}:${idempotencyKey}`;
        if (!this.obligations.some((obligation) => obligation.obligationId === obligationId)) {
          this.obligations.push({
            obligationId,
            type: 'WP-022',
            reason: 'needs-verification',
            tenantId: offer.tenantId,
            patientId,
            ownerRef: 'scheduler-verification',
            state: 'open',
          });
        }
      }
      throw new SchedulingError(
        'CLINICAL_PREREQUISITE_UNMET',
        'Clinical prerequisites are not complete.',
        { state: prerequisites.state, reason: prerequisites.reason },
      );
    }
  }

  private noteReceipt(appointmentId: string, receipt: BookingReceipt): void {
    const previous = this.appointmentReceipts.get(appointmentId);
    this.appointmentReceipts.set(appointmentId, {
      receiptId: receipt.receiptId,
      sourceVersion: Math.max(previous?.sourceVersion ?? 0, receipt.sourceVersion),
    });
  }

  private async authorize(
    capability: 'scheduling.booking' | 'scheduling.protective',
    operation: SchedulingOperation,
    scope: SchedulingScope,
    expectedAuthority: AuthorityContext,
    requireActive: boolean,
  ): Promise<void> {
    for (const phase of ['enqueue', 'drain'] as const) {
      const decision = await this.capability.evaluate({ capability, operation, phase, scope });
      if (decision.allowed !== true) {
        throw new SchedulingError('CAPABILITY_DENIED', 'Scheduling capability denied.', {
          phase,
          reason: decision.reason,
        });
      }
      const authority = await this.authority.evaluate({
        operation,
        phase,
        scope,
        expected: expectedAuthority,
      });
      if (requireActive && authority.mode !== 'active') {
        throw new SchedulingError(
          'AUTHORITY_NOT_ACTIVE',
          'Only active scheduling authority may create holds or bookings.',
          { phase, mode: authority.mode },
        );
      }
      if (authority.epoch !== expectedAuthority.epoch) {
        throw new SchedulingError(
          'AUTHORITY_EPOCH_STALE',
          'Authority epoch changed before effect.',
          {
            phase,
            expectedEpoch: expectedAuthority.epoch,
            observedEpoch: authority.epoch,
          },
        );
      }
    }
  }

  private validateHoldCommand(command: HoldSlotCommand): void {
    this.validateScope(command.offer);
    this.validateAuthority(command.authority);
    this.assertStrictInstant(command.now);
    this.assertStrictInstant(command.offer.policy.capturedAt);
    if (
      command.idempotencyKey.trim().length === 0 ||
      command.patientId.trim().length === 0 ||
      command.offer.slotId.trim().length === 0 ||
      command.offer.serviceId.trim().length === 0 ||
      command.offer.policy.version.trim().length === 0 ||
      !Number.isSafeInteger(command.offer.sourceVersion) ||
      command.offer.sourceVersion < 0
    ) {
      throw new SchedulingError(
        'SOURCE_VERSION_STALE',
        'Hold identity and source version are invalid.',
      );
    }
    if (
      !Number.isSafeInteger(command.holdDurationMinutes) ||
      command.holdDurationMinutes <= 0 ||
      command.holdDurationMinutes > 24 * 60
    ) {
      throw new SchedulingError(
        'SLOT_NO_LONGER_AVAILABLE',
        'Hold duration must be a positive whole number no greater than 24 hours.',
      );
    }
  }

  private validateAuthority(authority: AuthorityContext): void {
    if (
      !Number.isSafeInteger(authority.epoch) ||
      authority.epoch < 0 ||
      !Number.isSafeInteger(authority.sourceVersion) ||
      authority.sourceVersion < 0
    ) {
      throw new SchedulingError(
        'AUTHORITY_EPOCH_STALE',
        'Authority versions must be nonnegative integers.',
      );
    }
  }

  private validateScope(scope: SchedulingScope): void {
    const identities = [scope.tenantId, scope.locationId, scope.providerId];
    if (
      identities.some((identity) => identity.trim().length === 0) ||
      scope.resourceIds.length === 0 ||
      scope.resourceIds.some((identity) => identity.trim().length === 0) ||
      new Set(scope.resourceIds).size !== scope.resourceIds.length
    ) {
      throw new SchedulingError(
        'CAPABILITY_DENIED',
        'Scheduling scope is incomplete or ambiguous.',
      );
    }
  }

  private assertSameScope(expected: SchedulingScope, actual: SchedulingScope): void {
    const expectedResources = [...expected.resourceIds].sort();
    const actualResources = [...actual.resourceIds].sort();
    if (
      expected.tenantId !== actual.tenantId ||
      expected.locationId !== actual.locationId ||
      expected.providerId !== actual.providerId ||
      JSON.stringify(expectedResources) !== JSON.stringify(actualResources)
    ) {
      throw new SchedulingError(
        'CAPABILITY_DENIED',
        'Scheduling scope does not match stored state.',
      );
    }
  }

  private scopeLockKeys(scope: SchedulingScope, patientId?: string): string[] {
    return [
      `provider:${scope.tenantId}:${scope.providerId}`,
      ...(patientId === undefined ? [] : [`patient:${scope.tenantId}:${patientId}`]),
      ...scope.resourceIds.map((resourceId) => `resource:${scope.tenantId}:${resourceId}`),
    ];
  }

  private assertNoConflict(
    interval: SlotOffer,
    patientId: string,
    releasedAppointmentId?: string,
  ): void {
    const active: Array<{
      tenantId: string;
      providerId: string;
      patientId: string;
      resourceIds: readonly string[];
      start: string;
      end: string;
    }> = [
      ...[...this.holds.values()].filter((hold) => hold.state === 'live'),
      ...[...this.appointments.values()].filter(
        (appointment) =>
          appointment.state === 'booked' && appointment.appointmentId !== releasedAppointmentId,
      ),
    ];
    for (const candidate of active) {
      if (candidate.tenantId !== interval.tenantId || !this.overlaps(candidate, interval)) continue;
      if (candidate.patientId === patientId) {
        throw new SchedulingError(
          'PATIENT_CONFLICT',
          'Patient already has an overlapping reservation.',
        );
      }
      if (candidate.providerId === interval.providerId) {
        throw new SchedulingError(
          'PROVIDER_CONFLICT',
          'Provider already has an overlapping reservation.',
        );
      }
      if (candidate.resourceIds.some((resourceId) => interval.resourceIds.includes(resourceId))) {
        throw new SchedulingError(
          'RESOURCE_CONFLICT',
          'Resource already has an overlapping reservation.',
        );
      }
    }
  }

  private assertFiniteInterval(interval: TimeInterval): void {
    this.assertStrictInstant(interval.start);
    this.assertStrictInstant(interval.end);
    const start = Date.parse(interval.start);
    const end = Date.parse(interval.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) {
      throw new SchedulingError(
        'SLOT_NO_LONGER_AVAILABLE',
        'Interval must be finite and nonempty.',
      );
    }
  }

  private assertStrictInstant(value: string): void {
    const parsed = Date.parse(value);
    const rfc3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
    if (!Number.isFinite(parsed) || !rfc3339.test(value)) {
      throw new SchedulingError(
        'SLOT_NO_LONGER_AVAILABLE',
        'Timestamp must be a finite RFC 3339 instant.',
      );
    }
  }

  private overlaps(left: TimeInterval, right: TimeInterval): boolean {
    return (
      Date.parse(left.start) < Date.parse(right.end) &&
      Date.parse(right.start) < Date.parse(left.end)
    );
  }

  private expireHolds(tenantId: string, now: string): void {
    for (const hold of this.holds.values()) {
      if (
        hold.tenantId === tenantId &&
        hold.state === 'live' &&
        Date.parse(now) >= Date.parse(hold.expiresAt)
      ) {
        hold.state = 'expired';
      }
    }
  }

  private policyWarnings(held: PolicySnapshot, current: PolicySnapshot): string[] {
    if (held.version === current.version) return [];
    return [`policy-changed-after-authoritative-hold:${held.version}->${current.version}`];
  }

  private effectIdentity(
    operation: SchedulingOperation,
    scope: SchedulingScope & Partial<TimeInterval>,
    idempotencyKey: string,
  ): string {
    return [
      scope.tenantId,
      scope.providerId,
      [...scope.resourceIds].sort().join(','),
      scope.start ?? '',
      scope.end ?? '',
      operation,
      idempotencyKey,
    ].join('|');
  }

  private idempotencyMapKey(tenantId: string, idempotencyKey: string): string {
    return `${tenantId}|${idempotencyKey}`;
  }

  private replay<T>(key: string, fingerprint: string): T | undefined {
    const existing = this.idempotentResults.get(key);
    if (existing === undefined) return undefined;
    if (existing.fingerprint !== fingerprint) {
      throw new SchedulingError(
        'IDEMPOTENCY_CONFLICT',
        'The idempotency key was reused for a different command.',
      );
    }
    if (existing.state === 'indeterminate') {
      throw new SchedulingError(
        'RECONCILIATION_REQUIRED',
        'The prior provider outcome is indeterminate; reconcile before retry.',
        { effectIdentity: existing.effectIdentity },
      );
    }
    return structuredClone(existing.result as T);
  }

  private remember<T>(key: string, fingerprint: string, result: T): void {
    this.idempotentResults.set(key, {
      state: 'complete',
      fingerprint,
      result: structuredClone(result),
    });
  }

  private recordProviderFailure(
    key: string,
    fingerprint: string,
    effectIdentity: string,
    error: unknown,
    scope: SchedulingScope,
    patientId?: string,
  ): void {
    this.reconciliation.push({ effectIdentity, reason: this.errorMessage(error) });
    if (this.isIndeterminateProviderError(error)) {
      this.idempotentResults.set(key, { state: 'indeterminate', fingerprint, effectIdentity });
      for (const lockKey of this.scopeLockKeys(scope, patientId)) {
        this.indeterminateScopeKeys.add(lockKey);
      }
    }
  }

  private assertScopeNotIndeterminate(scope: SchedulingScope, patientId?: string): void {
    const blocked = this.scopeLockKeys(scope, patientId).find((key) =>
      this.indeterminateScopeKeys.has(key),
    );
    if (blocked !== undefined) {
      throw new SchedulingError(
        'RECONCILIATION_REQUIRED',
        'A prior effect on this scheduling scope is indeterminate.',
        { blockedScope: blocked },
      );
    }
  }

  private isIndeterminateProviderError(error: unknown): boolean {
    if (typeof error !== 'object' || error === null || !('outcomeIndeterminate' in error)) {
      return true;
    }
    return error.outcomeIndeterminate !== false;
  }

  private assertReceipt(
    receipt: BookingReceipt,
    expected: {
      tenantId: string;
      effectIdentity: string;
      authorityEpoch: number;
      minimumSourceVersion: number;
    },
  ): void {
    if (
      receipt.tenantId !== expected.tenantId ||
      receipt.effectIdentity !== expected.effectIdentity ||
      receipt.authorityEpoch !== expected.authorityEpoch ||
      receipt.sourceVersion < expected.minimumSourceVersion ||
      receipt.adapterId !== this.provider.adapterId ||
      receipt.adapterMode !== this.provider.adapterMode
    ) {
      throw new SchedulingError(
        'RECONCILIATION_REQUIRED',
        'Provider receipt does not match the requested effect boundary.',
      );
    }
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : 'unknown-provider-failure';
  }
}
