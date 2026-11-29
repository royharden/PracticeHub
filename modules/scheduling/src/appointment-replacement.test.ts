import { describe, expect, it } from 'vitest';

import { Increment2Engine } from './inc2/engine.js';
import type { SchedulingProviderPort } from './ports.js';
import { SchedulingService } from './scheduling-service.js';
import { RecordingAuthorityPort } from './testing/recording-authority-port.js';
import { RecordingCapabilityPort } from './testing/recording-capability-port.js';
import { AthenaSchedulingDoubleV1 } from './testing/wp032-athena-scheduling-double-v1.js';
import type { Appointment, ReplaceAppointmentCommand, SlotOffer } from './types.js';

const policy = {
  version: 'policy-v1',
  acceptingNewPatients: true,
  capturedAt: '2026-09-12T12:00:00.000Z',
} as const;
const authority = { mode: 'active', epoch: 3, sourceVersion: 7 } as const;
const now = '2026-09-12T12:00:00.000Z';

function offer(overrides: Partial<SlotOffer> = {}): SlotOffer {
  return {
    slotId: 'slot-1',
    tenantId: 'tenant-1',
    locationId: 'location-1',
    providerId: 'provider-1',
    resourceIds: ['room-1'],
    serviceId: 'service-1',
    start: '2026-09-13T14:00:00.000Z',
    end: '2026-09-13T14:30:00.000Z',
    policy,
    adapterId: 'wp032-athena-scheduling-double/v1',
    adapterMode: 'synthetic',
    sourceVersion: 7,
    ...overrides,
  };
}

const laterSlot = offer({
  slotId: 'slot-2',
  providerId: 'provider-2',
  resourceIds: ['room-2'],
  start: '2026-09-14T09:00:00.000Z',
  end: '2026-09-14T09:30:00.000Z',
});
const otherSlot = offer({
  slotId: 'slot-3',
  providerId: 'provider-3',
  resourceIds: ['room-3'],
  start: '2026-09-15T09:00:00.000Z',
  end: '2026-09-15T09:30:00.000Z',
});

async function book(
  service: SchedulingService,
  slot: SlotOffer,
  patientId: string,
  key: string,
): Promise<Appointment> {
  const held = await service.holdSlot({
    idempotencyKey: `hold-${key}`,
    offer: slot,
    patientId,
    authority,
    prerequisites: { state: 'complete' },
    now,
    holdDurationMinutes: 30,
  });
  const booked = await service.commitBooking({
    idempotencyKey: `commit-${key}`,
    holdId: held.hold.holdId,
    scope: slot,
    expectedSourceVersion: slot.sourceVersion,
    authority,
    currentPolicy: policy,
    now,
  });
  return booked.appointment;
}

function replaceCommand(
  original: Appointment,
  overrides: Partial<ReplaceAppointmentCommand> = {},
): ReplaceAppointmentCommand {
  return {
    idempotencyKey: 'replace-1',
    originalAppointmentId: original.appointmentId,
    expectedOriginalVersion: original.version,
    offer: laterSlot,
    patientId: original.patientId,
    authority,
    prerequisites: { state: 'complete' },
    reason: 'telehealth-failure-reschedule',
    now,
    ...overrides,
  };
}

function setup(capability = new RecordingCapabilityPort()) {
  const provider = new AthenaSchedulingDoubleV1();
  const service = new SchedulingService(capability, provider);
  return { provider, service, capability };
}

function bookedFor(service: SchedulingService, patientId: string): Appointment[] {
  return [...service.appointments.values()].filter(
    (appointment) => appointment.patientId === patientId && appointment.state === 'booked',
  );
}

function replaceAttempts(provider: AthenaSchedulingDoubleV1): number {
  return provider.attempts.filter(({ operation }) => operation === 'replace').length;
}

describe('SchedulingService.getAppointment', () => {
  it('returns a versioned copy, hides other tenants and reports a stale version', async () => {
    // what_bug_this_catches: a read that leaks another tenant's appointment, ignores the
    // expected version, or hands out the stored record itself.
    const { service } = setup();
    const original = await book(service, offer(), 'patient-1', 'a');
    const ref = { tenantId: 'tenant-1', appointmentId: original.appointmentId };

    const view = service.getAppointment(ref);
    if (typeof view === 'string') throw new Error(view);
    expect(view.appointment).toEqual(original);
    expect(view.appointment.version).toBe(1);
    expect(view.sourceVersion).toBe(8);
    expect(view.receiptId).toMatch(/^synthetic-receipt-/);
    view.appointment.state = 'cancelled';
    expect(service.appointments.get(original.appointmentId)?.state).toBe('booked');

    expect(service.getAppointment({ ...ref, expectedVersion: 1 })).not.toBe('version-conflict');
    expect(service.getAppointment({ ...ref, expectedVersion: 2 })).toBe('version-conflict');
    expect(service.getAppointment({ ...ref, tenantId: 'tenant-2' })).toBe('not-found');
    expect(service.getAppointment({ ...ref, appointmentId: 'missing' })).toBe('not-found');
  });

  it('raises the version on every change', async () => {
    const { service } = setup();
    const original = await book(service, offer(), 'patient-1', 'a');
    await service.cancelAppointment(original.appointmentId, original, authority, 'cancel-a');
    const view = service.getAppointment({
      tenantId: 'tenant-1',
      appointmentId: original.appointmentId,
      expectedVersion: 2,
    });
    if (typeof view === 'string') throw new Error(view);
    expect(view.appointment.state).toBe('cancelled');
  });
});

describe('SchedulingService.replaceAppointment', () => {
  it('books the replacement and releases the original with one provider effect', async () => {
    // what_bug_this_catches: a replace built from a commit and a cancel, which can leave the
    // patient with two bookings when the second call fails.
    const { service, provider, capability } = setup();
    const original = await book(service, offer(), 'patient-1', 'a');
    const before = provider.attempts.length;
    capability.requests.length = 0;

    const result = await service.replaceAppointment(replaceCommand(original));

    if (result.status !== 'committed') throw new Error(result.status);
    expect(provider.attempts.slice(before).map(({ operation }) => operation)).toEqual(['replace']);
    expect(result.original).toMatchObject({ state: 'superseded', version: 2 });
    expect(result.replacement).toMatchObject({
      state: 'booked',
      version: 1,
      patientId: 'patient-1',
      providerId: 'provider-2',
      start: laterSlot.start,
      predecessorAppointmentId: original.appointmentId,
    });
    expect(result.receipt.appointmentId).toBe(result.replacement.appointmentId);
    expect(bookedFor(service, 'patient-1').map(({ appointmentId }) => appointmentId)).toEqual([
      result.replacement.appointmentId,
    ]);
    // Booking authority on the replacement scope, protective authority on the original scope.
    expect(
      capability.requests.map(({ capability: name, operation, phase, scope }) => [
        name,
        operation,
        phase,
        scope.providerId,
      ]),
    ).toEqual([
      ['scheduling.booking', 'replace-appointment', 'enqueue', 'provider-2'],
      ['scheduling.booking', 'replace-appointment', 'drain', 'provider-2'],
      ['scheduling.protective', 'replace-appointment', 'enqueue', 'provider-1'],
      ['scheduling.protective', 'replace-appointment', 'drain', 'provider-1'],
    ]);
    const view = service.getAppointment({
      tenantId: 'tenant-1',
      appointmentId: result.replacement.appointmentId,
    });
    if (typeof view === 'string') throw new Error(view);
    expect(view.sourceVersion).toBe(8);
  });

  it('lets the replacement overlap the original it releases, but nothing else', async () => {
    // what_bug_this_catches: the original blocking its own replacement, or the exclusion
    // letting the replacement through another patient's booking.
    const { service, provider } = setup();
    const original = await book(service, offer(), 'patient-1', 'a');
    const taken = offer({ slotId: 'slot-4', providerId: 'provider-4', resourceIds: ['room-4'] });
    await book(service, taken, 'patient-2', 'b');

    const blocked = await service.replaceAppointment(
      replaceCommand(original, { idempotencyKey: 'into-taken', offer: taken }),
    );
    expect(blocked).toMatchObject({ status: 'rejected', code: 'PROVIDER_CONFLICT' });
    expect(replaceAttempts(provider)).toBe(0);
    expect(service.appointments.get(original.appointmentId)).toEqual(original);

    const sameTime = offer({ slotId: 'slot-5', providerId: 'provider-5', resourceIds: ['room-5'] });
    const moved = await service.replaceAppointment(
      replaceCommand(original, { idempotencyKey: 'same-time', offer: sameTime }),
    );
    expect(moved.status).toBe('committed');
    expect(bookedFor(service, 'patient-1')).toHaveLength(1);
  });

  it('answers a repeat with the first result and refuses a reused key', async () => {
    const { service, provider } = setup();
    const original = await book(service, offer(), 'patient-1', 'a');
    const first = await service.replaceAppointment(replaceCommand(original));
    if (first.status !== 'committed') throw new Error(first.status);

    const repeat = await service.replaceAppointment(replaceCommand(original));
    expect(repeat).toEqual({ ...first, status: 'already-applied' });

    const reused = await service.replaceAppointment(replaceCommand(original, { offer: otherSlot }));
    expect(reused).toMatchObject({ status: 'rejected', code: 'IDEMPOTENCY_CONFLICT' });
    expect(replaceAttempts(provider)).toBe(1);
    expect(bookedFor(service, 'patient-1')).toHaveLength(1);
  });

  it('compares the caller input hash as part of the command', async () => {
    const { service, provider } = setup();
    const original = await book(service, offer(), 'patient-1', 'a');
    const hashed = replaceCommand(original, { inputHash: 'hash-a' });
    expect((await service.replaceAppointment(hashed)).status).toBe('committed');
    expect((await service.replaceAppointment(hashed)).status).toBe('already-applied');
    expect(await service.replaceAppointment({ ...hashed, inputHash: 'hash-b' })).toMatchObject({
      status: 'rejected',
      code: 'IDEMPOTENCY_CONFLICT',
    });
    expect(replaceAttempts(provider)).toBe(1);
  });

  it('gives two racing callers one commit and one version conflict', async () => {
    // what_bug_this_catches: both callers replacing the same original, i.e. two bookings.
    const { service, provider } = setup();
    const original = await book(service, offer(), 'patient-1', 'a');

    const outcomes = await Promise.all([
      service.replaceAppointment(replaceCommand(original, { idempotencyKey: 'race-a' })),
      service.replaceAppointment(
        replaceCommand(original, { idempotencyKey: 'race-b', offer: otherSlot }),
      ),
    ]);

    expect(outcomes.map(({ status }) => status).sort()).toEqual(['committed', 'version-conflict']);
    expect(outcomes.find(({ status }) => status === 'version-conflict')).toEqual({
      status: 'version-conflict',
      currentVersion: 2,
    });
    expect(replaceAttempts(provider)).toBe(1);
    expect(bookedFor(service, 'patient-1')).toHaveLength(1);
  });

  it('reports a stale version without touching the provider', async () => {
    const { service, provider } = setup();
    const original = await book(service, offer(), 'patient-1', 'a');
    const result = await service.replaceAppointment(
      replaceCommand(original, { expectedOriginalVersion: 2 }),
    );
    expect(result).toEqual({ status: 'version-conflict', currentVersion: 1 });
    expect(replaceAttempts(provider)).toBe(0);
    expect(service.appointments.get(original.appointmentId)).toEqual(original);
  });

  it('keeps the original booked and blocks blind retries when the outcome is unknown', async () => {
    // what_bug_this_catches: releasing the original, or retrying, after a provider timeout.
    const { service, provider } = setup();
    const original = await book(service, offer(), 'patient-1', 'a');
    provider.failNextReplaceWith('timeout');

    const unknown = await service.replaceAppointment(replaceCommand(original));
    expect(unknown.status).toBe('unknown');
    expect(service.appointments.get(original.appointmentId)).toEqual(original);
    expect(service.appointments).toHaveLength(1);
    expect(service.reconciliation).toHaveLength(1);

    expect((await service.replaceAppointment(replaceCommand(original))).status).toBe('unknown');
    const other = await service.replaceAppointment(
      replaceCommand(original, { idempotencyKey: 'second-try', offer: otherSlot }),
    );
    expect(other).toMatchObject({ status: 'rejected', code: 'RECONCILIATION_REQUIRED' });
    expect(replaceAttempts(provider)).toBe(1);
    expect(bookedFor(service, 'patient-1')).toHaveLength(1);
  });

  async function unknownReplacement() {
    const context = setup();
    const original = await book(context.service, offer(), 'patient-1', 'a');
    context.provider.failNextReplaceWith('timeout');
    const unknown = await context.service.replaceAppointment(replaceCommand(original));
    if (unknown.status !== 'unknown') throw new Error(unknown.status);
    return { ...context, original, effectIdentity: unknown.effectIdentity };
  }

  async function holdsWorkOnBothProviders(service: SchedulingService): Promise<void> {
    for (const [index, providerId] of ['provider-1', 'provider-2'].entries()) {
      await expect(
        service.holdSlot({
          idempotencyKey: `after-reconcile-${index}`,
          offer: offer({
            slotId: `free-${index}`,
            providerId,
            resourceIds: [`free-room-${index}`],
            start: `2026-09-2${index}T09:00:00.000Z`,
            end: `2026-09-2${index}T09:30:00.000Z`,
          }),
          patientId: `patient-9${index}`,
          authority,
          prerequisites: { state: 'complete' },
          now,
          holdDurationMinutes: 30,
        }),
      ).resolves.toMatchObject({ hold: { state: 'live' } });
    }
  }

  it('finishes an unknown replacement when the provider receipt is reconciled', async () => {
    // what_bug_this_catches: an unknown replacement with no way out: the original left booked
    // although the provider replaced it, and its scope blocked for good.
    const { service, provider, original, effectIdentity } = await unknownReplacement();

    const outcome = await service.reconcileReceipt({
      idempotencyKey: 'reconcile-replace',
      receipt: {
        receiptId: 'provider-receipt-late',
        tenantId: 'tenant-1',
        effectIdentity,
        adapterId: provider.adapterId,
        adapterMode: provider.adapterMode,
        authorityEpoch: 3,
        sourceVersion: 8,
      },
      expectedEffectIdentity: effectIdentity,
      expectedAuthorityEpoch: 3,
      currentSourceVersion: 8,
      patientId: 'patient-1',
      scope: laterSlot,
      authority,
    });

    expect(outcome).toBe('accepted');
    expect(service.appointments.get(original.appointmentId)).toMatchObject({
      state: 'superseded',
      version: 2,
    });
    const live = bookedFor(service, 'patient-1');
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({
      providerId: 'provider-2',
      start: laterSlot.start,
      predecessorAppointmentId: original.appointmentId,
    });
    // The same command now answers with the reconciled result instead of `unknown`.
    const repeat = await service.replaceAppointment(replaceCommand(original));
    expect(repeat).toMatchObject({
      status: 'already-applied',
      replacement: { appointmentId: live[0]?.appointmentId },
      receipt: { receiptId: 'provider-receipt-late' },
    });
    expect(replaceAttempts(provider)).toBe(1);
    await holdsWorkOnBothProviders(service);
  });

  it('drops an unknown replacement the provider confirms never happened', async () => {
    // what_bug_this_catches: clearing only one of the two blocked scopes, or releasing the
    // original although nothing replaced it.
    const { service, provider, original, effectIdentity } = await unknownReplacement();

    await expect(
      service.reconcileReplacementNotApplied({ effectIdentity: 'no-such-effect', authority }),
    ).rejects.toMatchObject({ code: 'RECONCILIATION_REQUIRED' });
    await service.reconcileReplacementNotApplied({ effectIdentity, authority });

    expect(service.appointments.get(original.appointmentId)).toEqual(original);
    expect(service.appointments).toHaveLength(1);
    await holdsWorkOnBothProviders(service);
    // Closed means closed, and the same command may now be sent again.
    await expect(
      service.reconcileReplacementNotApplied({ effectIdentity, authority }),
    ).rejects.toMatchObject({ code: 'RECONCILIATION_REQUIRED' });
    expect((await service.replaceAppointment(replaceCommand(original))).status).toBe('committed');
    expect(replaceAttempts(provider)).toBe(2);
    expect(bookedFor(service, 'patient-1')).toHaveLength(1);
  });

  function lateReceipt(
    service: SchedulingService,
    provider: AthenaSchedulingDoubleV1,
    effectIdentity: string,
    key: string,
  ) {
    return service.reconcileReceipt({
      idempotencyKey: key,
      receipt: {
        receiptId: `provider-receipt-${key}`,
        tenantId: 'tenant-1',
        effectIdentity,
        adapterId: provider.adapterId,
        adapterMode: provider.adapterMode,
        authorityEpoch: 3,
        sourceVersion: 8,
      },
      expectedEffectIdentity: effectIdentity,
      expectedAuthorityEpoch: 3,
      currentSourceVersion: 8,
      patientId: 'patient-1',
      scope: laterSlot,
      authority,
    });
  }

  it('quarantines a receipt that arrives after the replacement was closed as never applied', async () => {
    // what_bug_this_catches: accepting the receipt silently while the service keeps the
    // original booked, so service and provider disagree without anyone being told.
    const { service, provider, original, effectIdentity } = await unknownReplacement();
    await service.reconcileReplacementNotApplied({ effectIdentity, authority });

    expect(await lateReceipt(service, provider, effectIdentity, 'late')).toBe('quarantined');
    expect(service.reconciliation.at(-1)).toEqual({
      effectIdentity,
      reason: 'receipt-after-replacement-confirmed-not-applied',
    });
    expect(service.appointments.get(original.appointmentId)).toEqual(original);
    expect(service.appointments).toHaveLength(1);
  });

  it('finishes a resend that is unknown again after "not applied"', async () => {
    // what_bug_this_catches: the resend reusing the closed effect id, so its real receipt is
    // quarantined, nothing is applied and both scopes stay blocked for good.
    const { service, provider, original, effectIdentity } = await unknownReplacement();
    await service.reconcileReplacementNotApplied({ effectIdentity, authority });
    provider.failNextReplaceWith('timeout');

    const resend = await service.replaceAppointment(replaceCommand(original));
    expect(resend).toEqual({ status: 'unknown', effectIdentity });
    expect(await lateReceipt(service, provider, effectIdentity, 'resend')).toBe('accepted');

    expect([...service.appointments.values()].map(({ state }) => state)).toEqual([
      'superseded',
      'booked',
    ]);
    await holdsWorkOnBothProviders(service);
  });

  it('refuses "not applied" when a receipt finished the replacement while it waited', async () => {
    // what_bug_this_catches: telling the caller "not applied" succeeded although the
    // replacement was booked meanwhile.
    const { service, provider, effectIdentity } = await unknownReplacement();
    // Both read the pending replacement before either finishes its authorization; the receipt,
    // started first, finishes first.
    const [receipt, notApplied] = await Promise.allSettled([
      lateReceipt(service, provider, effectIdentity, 'race'),
      service.reconcileReplacementNotApplied({ effectIdentity, authority }),
    ]);

    expect(receipt).toEqual({ status: 'fulfilled', value: 'accepted' });
    expect(notApplied).toMatchObject({
      status: 'rejected',
      reason: { code: 'RECONCILIATION_REQUIRED' },
    });
    expect(bookedFor(service, 'patient-1')).toHaveLength(1);
    expect([...service.appointments.values()].map(({ state }) => state)).toEqual([
      'superseded',
      'booked',
    ]);
  });

  it('authorizes the original scope as well when a receipt finishes a replacement', async () => {
    const { service, provider, effectIdentity } = await unknownReplacement();
    const capability = new RecordingCapabilityPort();
    // Swap in a recording port for the reconcile only.
    Object.assign(service, { capability });

    expect(await lateReceipt(service, provider, effectIdentity, 'scopes')).toBe('accepted');
    expect(
      capability.requests.map(({ operation, phase, scope }) => [
        operation,
        phase,
        scope.providerId,
      ]),
    ).toEqual([
      ['reconcile-receipt', 'enqueue', 'provider-2'],
      ['reconcile-receipt', 'drain', 'provider-2'],
      ['reconcile-receipt', 'enqueue', 'provider-1'],
      ['reconcile-receipt', 'drain', 'provider-1'],
    ]);
  });

  it('treats a receipt for another effect as unknown, not as a commit', async () => {
    const honest = new AthenaSchedulingDoubleV1();
    const forged: SchedulingProviderPort = {
      adapterId: honest.adapterId,
      adapterMode: honest.adapterMode,
      hold: (request) => honest.hold(request),
      commit: (request) => honest.commit(request),
      release: (request) => honest.release(request),
      cancel: (request) => honest.cancel(request),
      replace: async (request) => ({
        ...(await honest.replace(request)),
        tenantId: 'tenant-2',
      }),
    };
    const service = new SchedulingService(new RecordingCapabilityPort(), forged);
    const original = await book(service, offer(), 'patient-1', 'a');

    expect((await service.replaceAppointment(replaceCommand(original))).status).toBe('unknown');
    expect(service.appointments.get(original.appointmentId)).toEqual(original);
    expect(service.appointments).toHaveLength(1);
  });

  it('changes nothing on a definite provider refusal and allows the same command again', async () => {
    const { service, provider } = setup();
    const original = await book(service, offer(), 'patient-1', 'a');
    provider.failNextReplaceWith('conflict');

    const refused = await service.replaceAppointment(replaceCommand(original));
    expect(refused).toMatchObject({ status: 'rejected' });
    expect(service.appointments.get(original.appointmentId)).toEqual(original);
    expect(service.appointments).toHaveLength(1);

    expect((await service.replaceAppointment(replaceCommand(original))).status).toBe('committed');
    expect(bookedFor(service, 'patient-1')).toHaveLength(1);
  });

  it('applies the booking rules before any provider effect', async () => {
    // what_bug_this_catches: a replacement skipping capability, authority, prerequisite or
    // ownership checks that a normal booking has to pass.
    const cases: Array<[string, Partial<ReplaceAppointmentCommand>, string]> = [
      ['another patient', { patientId: 'patient-2' }, 'SLOT_NO_LONGER_AVAILABLE'],
      [
        'another tenant',
        { offer: { ...laterSlot, tenantId: 'tenant-2' } },
        'SLOT_NO_LONGER_AVAILABLE',
      ],
      [
        'unmet prerequisites',
        { prerequisites: { state: 'blocked' } },
        'CLINICAL_PREREQUISITE_UNMET',
      ],
      ['an empty reason', { reason: ' ' }, 'SOURCE_VERSION_STALE'],
      [
        'a closed policy',
        { offer: { ...laterSlot, policy: { ...policy, acceptingNewPatients: false } } },
        'POLICY_REVALIDATION_REQUIRED',
      ],
    ];
    for (const [label, overrides, code] of cases) {
      const { service, provider } = setup();
      const original = await book(service, offer(), 'patient-1', 'a');
      const result = await service.replaceAppointment(replaceCommand(original, overrides));
      expect(result, label).toMatchObject({ status: 'rejected', code });
      expect(replaceAttempts(provider), label).toBe(0);
      expect(service.appointments.get(original.appointmentId), label).toEqual(original);
    }

    const denied = setup();
    const original = await book(denied.service, offer(), 'patient-1', 'a');
    const revoking = new SchedulingService(
      new RecordingCapabilityPort([{ allowed: true }, { allowed: false, reason: 'revoked' }]),
      denied.provider,
    );
    revoking.appointments.set(original.appointmentId, structuredClone(original));
    expect(await revoking.replaceAppointment(replaceCommand(original))).toMatchObject({
      status: 'rejected',
      code: 'CAPABILITY_DENIED',
    });

    const shadow = new SchedulingService(
      new RecordingCapabilityPort(),
      denied.provider,
      new RecordingAuthorityPort([{ mode: 'shadow', epoch: 3, sourceVersion: 7 }]),
    );
    shadow.appointments.set(original.appointmentId, structuredClone(original));
    expect(await shadow.replaceAppointment(replaceCommand(original))).toMatchObject({
      status: 'rejected',
      code: 'AUTHORITY_NOT_ACTIVE',
    });
    expect(replaceAttempts(denied.provider)).toBe(0);
  });

  it('refuses to replace an appointment that is no longer booked', async () => {
    const { service, provider } = setup();
    const original = await book(service, offer(), 'patient-1', 'a');
    await service.cancelAppointment(original.appointmentId, original, authority, 'cancel-a');
    const result = await service.replaceAppointment(
      replaceCommand(original, { expectedOriginalVersion: 2 }),
    );
    expect(result).toMatchObject({ status: 'rejected', code: 'SLOT_NO_LONGER_AVAILABLE' });
    expect(replaceAttempts(provider)).toBe(0);
    expect(bookedFor(service, 'patient-1')).toHaveLength(0);
  });
});

describe('SchedulingService.classifyFailedAppointment', () => {
  const command = (appointment: Appointment) => ({
    idempotencyKey: 'classify-1',
    tenantId: appointment.tenantId,
    appointmentId: appointment.appointmentId,
    reasonRef: 'media-failure-ref',
    authority,
  });

  it('marks the visit failed, not a no-show, and frees the slot', async () => {
    // what_bug_this_catches: a platform failure landing in the patient's no-show history.
    const { service, provider, capability } = setup();
    const original = await book(service, offer(), 'patient-1', 'a');
    const before = provider.attempts.length;
    capability.requests.length = 0;

    const receipt = await service.classifyFailedAppointment(command(original));

    expect(receipt).toMatchObject({
      classification: 'failed-no-show-equivalent',
      receiptRef: `classification|tenant-1|${original.appointmentId}|v2`,
      sourceVersion: 8,
      appointment: {
        state: 'failed-no-show-equivalent',
        version: 2,
        failureReasonRef: 'media-failure-ref',
      },
    });
    expect(capability.requests.map(({ capability: name, operation }) => [name, operation])).toEqual(
      [
        ['scheduling.protective', 'classify-failed-appointment'],
        ['scheduling.protective', 'classify-failed-appointment'],
      ],
    );
    expect(provider.attempts).toHaveLength(before);
    expect(await service.classifyFailedAppointment(command(original))).toEqual(receipt);

    const engine = new Increment2Engine(
      { currentBundle: () => null, providerRecord: () => null },
      { list: () => [] },
    );
    // The engine reads the current state itself: the caller holds no copy that could be stale.
    const failed = { tenantId: 'tenant-1', appointmentId: original.appointmentId, reader: service };
    expect(() => engine.recordNoShow('patient-1', original.end, false, failed)).toThrow(
      'A failed visit is not a patient no-show.',
    );
    const stillBooked = await book(service, laterSlot, 'patient-1', 'still-booked');
    const booked = { ...failed, appointmentId: stillBooked.appointmentId };
    expect(() => engine.recordNoShow('patient-2', stillBooked.end, false, booked)).toThrow(
      'another patient',
    );
    expect(() =>
      engine.recordNoShow('patient-1', stillBooked.end, false, { ...booked, tenantId: 'tenant-2' }),
    ).toThrow('not found');
    expect(engine.noShowPatterns).toHaveLength(0);
    engine.recordNoShow('patient-1', stillBooked.end, false, booked);
    expect(engine.noShowPatterns).toHaveLength(1);
    await service.cancelAppointment(stillBooked.appointmentId, stillBooked, authority, 'cancel-b');
    expect(() => engine.recordNoShow('patient-1', stillBooked.end, false, booked)).toThrow(
      'Only a booked appointment can be a no-show.',
    );
    expect(engine.noShowPatterns).toHaveLength(1);

    // The failed appointment no longer holds its slot.
    await expect(book(service, offer(), 'patient-2', 'b')).resolves.toMatchObject({
      state: 'booked',
    });
  });

  it('refuses another tenant, a missing reason and an appointment that is not booked', async () => {
    const { service } = setup();
    const original = await book(service, offer(), 'patient-1', 'a');
    await expect(
      service.classifyFailedAppointment({ ...command(original), tenantId: 'tenant-2' }),
    ).rejects.toMatchObject({ code: 'SLOT_NO_LONGER_AVAILABLE' });
    await expect(
      service.classifyFailedAppointment({ ...command(original), reasonRef: '' }),
    ).rejects.toMatchObject({ code: 'CAPABILITY_DENIED' });
    expect(service.appointments.get(original.appointmentId)).toEqual(original);

    await service.classifyFailedAppointment(command(original));
    await expect(
      service.classifyFailedAppointment({ ...command(original), idempotencyKey: 'classify-2' }),
    ).rejects.toMatchObject({ code: 'SLOT_NO_LONGER_AVAILABLE' });
    expect(
      await service.replaceAppointment(replaceCommand(original, { expectedOriginalVersion: 2 })),
    ).toMatchObject({ status: 'rejected', code: 'SLOT_NO_LONGER_AVAILABLE' });
  });

  it('stops when the capability is denied', async () => {
    const provider = new AthenaSchedulingDoubleV1();
    const booking = new SchedulingService(new RecordingCapabilityPort(), provider);
    const original = await book(booking, offer(), 'patient-1', 'a');
    const denied = new SchedulingService(
      new RecordingCapabilityPort([{ allowed: false, reason: 'not-permitted' }]),
      provider,
    );
    denied.appointments.set(original.appointmentId, structuredClone(original));
    await expect(denied.classifyFailedAppointment(command(original))).rejects.toMatchObject({
      code: 'CAPABILITY_DENIED',
    });
    expect(denied.appointments.get(original.appointmentId)).toEqual(original);
  });
});
