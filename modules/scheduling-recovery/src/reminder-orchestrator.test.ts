import { describe, expect, it } from 'vitest';

import { computeReminderMaterialFingerprint, evidenceHash } from './identity.js';
import { processReminder, reconcileReminderHandoff } from './reminder-orchestrator.js';
import type { ConsentDecisionPortV1, ReminderDispatchPortV1 } from './ports.js';
import type { ConsentStateSnapshot, ReminderRequest } from './types.js';
import { Wp018CanSendDoubleV1 } from './testing/wp018-cansend-double-v1.js';
import { Wp040SchedulingRecoveryDoubleV1 } from './testing/wp040-scheduling-recovery-double-v1.js';
import { Wp044ReminderDispatchDoubleV1 } from './testing/wp044-reminder-dispatch-double-v1.js';

function state(currentState: ConsentStateSnapshot['currentState']): ConsentStateSnapshot {
  return {
    tenantId: 'tenant-a',
    personRef: 'patient-1',
    scopeKey: 'communication|channel=sms|purpose=operations',
    scopeType: 'communication',
    channel: 'sms',
    purpose: 'operations',
    currentState,
    effectiveAt: '2026-09-01T12:00:00.000Z',
    lastEventId: 'consent-event-1',
    quietHoursTz: 'America/New_York',
    jurisdiction: 'FL',
    synthetic: true,
  };
}

function readyDispatch(attemptId = 'attempt-1'): Wp044ReminderDispatchDoubleV1 {
  const dispatch = new Wp044ReminderDispatchDoubleV1();
  const input = request({ attemptId });
  dispatch.setActualAttemptFacts({
    attemptId,
    tenantId: input.tenantId,
    cycleId: input.cycleId,
    cycleVersion: input.cycleVersion,
    suppressionToken: input.suppressionToken,
    schedulingSourceVersion: input.schedulingSourceVersion,
    consent: 'allowed',
    scheduling: 'eligible',
  });
  return dispatch;
}

function readyScheduling(input = request()): Wp040SchedulingRecoveryDoubleV1 {
  const scheduling = new Wp040SchedulingRecoveryDoubleV1();
  scheduling.setReminderEligibility(
    {
      tenantId: input.tenantId,
      cycleId: input.cycleId,
      cycleVersion: input.cycleVersion,
      suppressionToken: input.suppressionToken,
      schedulingSourceVersion: input.schedulingSourceVersion,
    },
    'eligible',
  );
  return scheduling;
}

function request(overrides: Partial<ReminderRequest> = {}): ReminderRequest {
  const assembled: ReminderRequest = {
    tenantId: 'tenant-a',
    personRef: 'patient-1',
    appointmentRef: 'appointment-1',
    cycleId: 'cycle-1',
    cycleVersion: 4,
    suppressionToken: 'suppress-v4',
    reminderId: 'reminder-1',
    attemptId: 'attempt-1',
    effectKey: 'effect-reminder-1',
    idempotencyKey: 'idem-reminder-1',
    immutablePayloadFingerprint: '',
    templateRef: 'annual-recall',
    templateVersion: 'v1',
    channel: 'sms',
    purpose: 'operations',
    requestedAt: '2026-09-12T12:00:00.000Z',
    expiresAt: '2026-09-13T12:00:00.000Z',
    schedulingSourceVersion: 11,
    consent: {
      tenantId: 'tenant-a',
      personRef: 'patient-1',
      channel: 'sms',
      purpose: 'operations',
      state: state('opted_in'),
      urgency: 'routine',
      actorRef: 'reminder-worker',
      occurredAt: '2026-09-12T12:00:00.000Z',
      carrierStopSet: false,
      governingSourceAffirmative: true,
      overlay: {
        chdOptInRequired: false,
        chdSaleSeparateAuth: false,
        aiDisclosureRequired: false,
        counselReviewPending: false,
        defaultsApplied: false,
        obligations: ['retain-consent-evidence'],
      },
    },
    time: {
      asOf: '2026-09-12T12:00:00.000Z',
      timeZone: 'America/New_York',
      localHour: 8,
      trusted: true,
    },
    ...overrides,
  };
  return {
    ...assembled,
    immutablePayloadFingerprint:
      overrides.immutablePayloadFingerprint ?? computeReminderMaterialFingerprint(assembled),
  };
}

describe('consent-gated reminder orchestration', () => {
  it.each([
    [7, 'quiet-hours-deferred'],
    [8, 'accepted-for-processing'],
    [20, 'accepted-for-processing'],
    [21, 'quiet-hours-deferred'],
  ] as const)(
    'enforces the frozen quiet-hour edge at %i in the patient zone',
    async (localHour, expected) => {
      const scheduling = readyScheduling();
      const consent = new Wp018CanSendDoubleV1();
      const dispatch = readyDispatch();
      // The consent row's quietHoursTz is America/New_York, which is UTC-4 on this date.
      const instant = new Date(Date.UTC(2026, 8, 12, localHour + 4)).toISOString();
      const result = await processReminder(
        scheduling,
        consent,
        dispatch,
        request({
          requestedAt: instant,
          consent: { ...request().consent, occurredAt: instant },
          time: { asOf: instant, timeZone: 'America/New_York', localHour, trusted: true },
        }),
      );
      expect(result.reason).toBe(expected);
      if (expected === 'quiet-hours-deferred') {
        expect(result.work).toMatchObject({ retryRequired: true });
      }
      expect(dispatch.requests()).toHaveLength(expected === 'accepted-for-processing' ? 1 : 0);
    },
  );

  it('refuses a caller-chosen zone that differs from the consent quiet-hours zone', async () => {
    const dispatch = readyDispatch();
    // 11:00 UTC is 07:00 in the patient's America/New_York zone, a quiet hour there.
    const instant = '2026-09-12T11:00:00.000Z';
    await expect(
      processReminder(
        readyScheduling(),
        new Wp018CanSendDoubleV1(),
        dispatch,
        request({
          requestedAt: instant,
          consent: { ...request().consent, occurredAt: instant },
          time: { asOf: instant, timeZone: 'UTC', localHour: 11, trusted: true },
        }),
      ),
    ).resolves.toMatchObject({ outcome: 'suppressed', reason: 'untrusted-time-context' });
    expect(dispatch.requests()).toHaveLength(0);
  });

  it.each([
    ['opted_out', 'opted-out'],
    ['blocked', 'blocked'],
    ['expired', 'consent-expired'],
    ['pending', 'consent-pending'],
  ] as const)('suppresses %s consent without a dispatch call', async (currentState, reason) => {
    const scheduling = readyScheduling();
    const dispatch = readyDispatch();
    const base = request();
    const result = await processReminder(
      scheduling,
      new Wp018CanSendDoubleV1(),
      dispatch,
      request({ consent: { ...base.consent, state: state(currentState) } }),
    );
    expect(result).toMatchObject({ outcome: 'suppressed', reason });
    expect(dispatch.requests()).toHaveLength(0);
  });

  it.each([
    ['sms', 'suppressed', 'carrier-stop', 0],
    ['email', 'handed-off', 'accepted-for-processing', 1],
  ] as const)(
    'applies carrier STOP only on the governed channel: %s',
    async (channel, outcome, reason, sends) => {
      const dispatch = readyDispatch();
      const base = request();
      const result = await processReminder(
        readyScheduling(),
        new Wp018CanSendDoubleV1(),
        dispatch,
        request({
          channel,
          consent: {
            ...base.consent,
            channel,
            carrierStopSet: true,
            state: {
              ...state('opted_in'),
              channel,
              scopeKey: `communication|channel=${channel}|purpose=operations`,
            },
          },
        }),
      );
      expect(result).toMatchObject({ outcome, reason });
      if (outcome === 'suppressed') {
        expect(result.work).toMatchObject({ reason: 'carrier-stop', retryRequired: false });
      }
      expect(dispatch.requests()).toHaveLength(sends);
    },
  );

  it('fails closed on unavailable consent or untrusted timezone context', async () => {
    const scheduling = readyScheduling();
    const dispatch = readyDispatch();
    await expect(processReminder(scheduling, null, dispatch, request())).resolves.toMatchObject({
      outcome: 'suppressed',
      reason: 'consent-service-unavailable',
      workOwner: 'WP-022',
    });
    await expect(
      processReminder(
        scheduling,
        new Wp018CanSendDoubleV1(),
        dispatch,
        request({ time: { ...request().time, trusted: false } }),
      ),
    ).resolves.toMatchObject({ outcome: 'suppressed', reason: 'untrusted-time-context' });
    expect(dispatch.requests()).toHaveLength(0);
  });

  it.each([
    ['invalid-zone', { ...request().time, timeZone: 'Not/AZone' }],
    ['non-finite-hour', { ...request().time, localHour: Number.NaN }],
    [
      'non-literal-trust',
      { ...request().time, trusted: 'false' } as unknown as ReminderRequest['time'],
    ],
  ])('refuses malformed trusted time context: %s', async (_name, time) => {
    const dispatch = readyDispatch();
    await expect(
      processReminder(readyScheduling(), new Wp018CanSendDoubleV1(), dispatch, request({ time })),
    ).resolves.toMatchObject({ outcome: 'suppressed', reason: 'untrusted-time-context' });
    expect(dispatch.requests()).toHaveLength(0);
  });

  it('rejects a forged scheduling cycle version or suppression token', async () => {
    const forged = request({ cycleVersion: 999, suppressionToken: 'forged' });
    await expect(
      processReminder(readyScheduling(), new Wp018CanSendDoubleV1(), readyDispatch(), forged),
    ).resolves.toMatchObject({ outcome: 'suppressed', reason: 'suppressed', workOwner: 'WP-022' });
  });

  it('preserves overlay obligations and counsel-review state in the handoff', async () => {
    const scheduling = readyScheduling();
    const dispatch = readyDispatch();
    const base = request();
    const result = await processReminder(
      scheduling,
      new Wp018CanSendDoubleV1(),
      dispatch,
      request({
        consent: {
          ...base.consent,
          overlay: {
            chdOptInRequired: false,
            chdSaleSeparateAuth: false,
            aiDisclosureRequired: false,
            counselReviewPending: true,
            defaultsApplied: false,
            obligations: ['special-disclosure'],
          },
        },
      }),
    );
    expect(result.decision).toMatchObject({
      allow: true,
      overlayObligations: ['special-disclosure'],
      counselReviewPending: true,
    });
    expect(dispatch.requests()[0]?.consentDecision).toEqual(result.decision);
  });

  it('uses the same stable attempt/effect after an ambiguous handoff', async () => {
    const scheduling = readyScheduling();
    const dispatch = readyDispatch();
    dispatch.script('tenant-a', 'attempt-1', {
      state: 'unknown',
      providerContractVersion: dispatch.doubleIdentity,
      effectKey: 'effect-reminder-1',
      synthetic: true,
    });
    const first = await processReminder(
      scheduling,
      new Wp018CanSendDoubleV1(),
      dispatch,
      request(),
    );
    const replay = await processReminder(
      scheduling,
      new Wp018CanSendDoubleV1(),
      dispatch,
      request(),
    );
    expect(first.outcome).toBe('reconciliation-required');
    expect(replay.dispatch).toEqual(first.dispatch);
    expect(dispatch.requests()).toHaveLength(1);
    await expect(
      processReminder(
        scheduling,
        new Wp018CanSendDoubleV1(),
        dispatch,
        request({ immutablePayloadFingerprint: 'sha256:changed' }),
      ),
    ).rejects.toThrow('immutable payload fingerprint mismatch');
  });

  it.each([['STOP'], ['booking']] as const)(
    'keeps WP-044 truth when a crash after accepted-for-processing is replayed after %s',
    async (change) => {
      const scheduling = readyScheduling();
      const dispatch = readyDispatch();
      const first = await processReminder(
        scheduling,
        new Wp018CanSendDoubleV1(),
        dispatch,
        request(),
      );
      expect(first).toMatchObject({ outcome: 'handed-off', reason: 'accepted-for-processing' });
      const base = request();
      if (change === 'booking') {
        scheduling.setReminderEligibility(
          {
            tenantId: base.tenantId,
            cycleId: base.cycleId,
            cycleVersion: base.cycleVersion,
            suppressionToken: base.suppressionToken,
            schedulingSourceVersion: base.schedulingSourceVersion,
          },
          'booked',
        );
      }
      const replayed =
        change === 'STOP'
          ? request({ consent: { ...base.consent, state: state('opted_out') } })
          : base;
      const replay = await processReminder(
        scheduling,
        new Wp018CanSendDoubleV1(),
        dispatch,
        replayed,
      );
      expect(replay).toMatchObject({
        outcome: 'handed-off',
        reason: 'accepted-for-processing',
        dispatch: first.dispatch,
      });
      expect(replay.work).toBeUndefined();
      expect(dispatch.requests()).toHaveLength(1);
    },
  );

  it('keeps a suppressed replay accountable when the prior-handoff lookup fails', async () => {
    const dispatch = readyDispatch();
    dispatch.lookup = async () => {
      throw new Error('status store unavailable');
    };
    const base = request();
    await expect(
      processReminder(
        readyScheduling(),
        new Wp018CanSendDoubleV1(),
        dispatch,
        request({ consent: { ...base.consent, state: state('opted_out') } }),
      ),
    ).resolves.toMatchObject({
      outcome: 'reconciliation-required',
      work: { reason: 'prior-handoff-lookup-failed', retryRequired: true },
    });
    expect(dispatch.requests()).toHaveLength(0);
  });

  it('lets WP-044 suppress booking or STOP races under its effect fence', async () => {
    const scheduling = readyScheduling();
    const dispatch = readyDispatch();
    const base = request();
    const liveConsent = new Wp018CanSendDoubleV1();
    const racingConsent: ConsentDecisionPortV1 = {
      contractVersion: 'wp018-cansend-port/v1',
      canSend: async (input) => {
        const decision = await liveConsent.canSend(input);
        dispatch.setActualAttemptFacts({
          attemptId: base.attemptId,
          tenantId: base.tenantId,
          cycleId: base.cycleId,
          cycleVersion: base.cycleVersion,
          suppressionToken: base.suppressionToken,
          schedulingSourceVersion: base.schedulingSourceVersion,
          consent: 'denied',
          scheduling: 'booked',
        });
        return decision;
      },
    };
    const result = await processReminder(scheduling, racingConsent, dispatch, request());
    expect(result).toMatchObject({ outcome: 'suppressed', reason: 'suppressed' });
    expect(dispatch.requests()[0]).toMatchObject({
      cycleVersion: 4,
      suppressionToken: 'suppress-v4',
      schedulingSourceVersion: 11,
    });
    expect(dispatch.actualAttemptCheckCount()).toBe(1);
  });

  it('separates same textual attempt and effect identities across tenants', async () => {
    const scheduling = readyScheduling();
    const dispatch = readyDispatch();
    await processReminder(scheduling, new Wp018CanSendDoubleV1(), dispatch, request());
    const original = request();
    const tenantB = request({
      tenantId: 'tenant-b',
      consent: {
        ...original.consent,
        tenantId: 'tenant-b',
        state: { ...state('opted_in'), tenantId: 'tenant-b' },
      },
    });
    scheduling.setReminderEligibility(
      {
        tenantId: tenantB.tenantId,
        cycleId: tenantB.cycleId,
        cycleVersion: tenantB.cycleVersion,
        suppressionToken: tenantB.suppressionToken,
        schedulingSourceVersion: tenantB.schedulingSourceVersion,
      },
      'eligible',
    );
    dispatch.setActualAttemptFacts({
      attemptId: tenantB.attemptId,
      tenantId: tenantB.tenantId,
      cycleId: tenantB.cycleId,
      cycleVersion: tenantB.cycleVersion,
      suppressionToken: tenantB.suppressionToken,
      schedulingSourceVersion: tenantB.schedulingSourceVersion,
      consent: 'allowed',
      scheduling: 'eligible',
    });
    await expect(
      processReminder(scheduling, new Wp018CanSendDoubleV1(), dispatch, tenantB),
    ).resolves.toMatchObject({ outcome: 'handed-off' });
    expect(dispatch.requests()).toHaveLength(2);
  });

  it('rejects changed template scope and a fresh attempt on an existing effect', async () => {
    const scheduling = readyScheduling();
    const dispatch = readyDispatch();
    await processReminder(scheduling, new Wp018CanSendDoubleV1(), dispatch, request());
    const changed = request({ templateVersion: 'v2' });
    await expect(
      processReminder(scheduling, new Wp018CanSendDoubleV1(), dispatch, changed),
    ).resolves.toMatchObject({ outcome: 'reconciliation-required' });
    const fresh = request({ attemptId: 'attempt-2' });
    dispatch.setActualAttemptFacts({
      attemptId: fresh.attemptId,
      tenantId: fresh.tenantId,
      cycleId: fresh.cycleId,
      cycleVersion: fresh.cycleVersion,
      suppressionToken: fresh.suppressionToken,
      schedulingSourceVersion: fresh.schedulingSourceVersion,
      consent: 'allowed',
      scheduling: 'eligible',
    });
    await expect(
      processReminder(scheduling, new Wp018CanSendDoubleV1(), dispatch, fresh),
    ).resolves.toMatchObject({ outcome: 'reconciliation-required' });
  });

  it('fences an unknown dispatch state as reconciliation-required', async () => {
    const malformed: ReminderDispatchPortV1 = {
      contractVersion: 'wp044-reminder-dispatch-port/v1',
      providerContractVersion: 'wp044-reminder-dispatch-double/v1',
      dispatch: async (handoff) =>
        ({
          state: 'surprise-vendor-state',
          providerContractVersion: 'bad-v2',
          effectKey: handoff.effectKey,
          synthetic: true,
        }) as never,
      lookup: async () => null,
    };
    await expect(
      processReminder(readyScheduling(), new Wp018CanSendDoubleV1(), malformed, request()),
    ).resolves.toMatchObject({
      outcome: 'reconciliation-required',
      workOwner: 'WP-022',
    });
  });

  it('fails closed on a malformed consent decision or consent timestamp evidence', async () => {
    const live = new Wp018CanSendDoubleV1();
    const malformed: ConsentDecisionPortV1 = {
      contractVersion: 'wp018-cansend-port/v1',
      canSend: async (input) => ({
        ...(await live.canSend(input)),
        unexpected: true,
        auditInput: {
          ...(await live.canSend(input)).auditInput,
          occurredAt: 'bad',
        },
      }),
    };
    const dispatch = readyDispatch();
    await expect(
      processReminder(readyScheduling(), malformed, dispatch, request()),
    ).resolves.toMatchObject({
      outcome: 'suppressed',
      reason: 'consent-service-unavailable',
      work: { retryRequired: true },
    });
    expect(dispatch.requests()).toHaveLength(0);

    const base = request();
    const invalidEvidence = request({
      consent: {
        ...base.consent,
        occurredAt: 'not-a-date',
        state: {
          ...state('opted_in'),
          effectiveAt: 'not-a-date',
          expiresAt: 'also-not-a-date',
        },
      },
    });
    await expect(
      processReminder(readyScheduling(), live, readyDispatch(), invalidEvidence),
    ).resolves.toMatchObject({ outcome: 'suppressed', reason: 'consent-service-unavailable' });
  });

  it('keeps known-not-landed under accountable reconciliation ownership', async () => {
    const dispatch = readyDispatch();
    dispatch.script('tenant-a', 'attempt-1', {
      state: 'known-not-landed',
      providerContractVersion: dispatch.doubleIdentity,
      effectKey: 'effect-reminder-1',
      synthetic: true,
    });
    await expect(
      processReminder(readyScheduling(), new Wp018CanSendDoubleV1(), dispatch, request()),
    ).resolves.toMatchObject({
      outcome: 'reconciliation-required',
      reason: 'known-not-landed',
      workOwner: 'WP-022',
      work: { retryRequired: true },
    });
  });

  it('keeps unavailable actual-attempt facts under accountable reconciliation', async () => {
    await expect(
      processReminder(
        readyScheduling(),
        new Wp018CanSendDoubleV1(),
        new Wp044ReminderDispatchDoubleV1(),
        request(),
      ),
    ).resolves.toMatchObject({
      outcome: 'reconciliation-required',
      reason: 'reconciliation-required',
      workOwner: 'WP-022',
      work: { retryRequired: true },
    });
  });

  it('fences a valid-shaped dispatch provider version drift with hashed evidence', async () => {
    const dispatch = readyDispatch();
    dispatch.script('tenant-a', 'attempt-1', {
      state: 'landed',
      providerContractVersion: 'unexpected-v99',
      effectKey: 'effect-reminder-1',
      receiptRef: 'unexpected-receipt',
      synthetic: true,
    });
    const result = await processReminder(
      readyScheduling(),
      new Wp018CanSendDoubleV1(),
      dispatch,
      request(),
    );
    expect(result).toMatchObject({
      outcome: 'reconciliation-required',
      workOwner: 'WP-022',
      work: {
        reason: 'dispatch-provider-version-drift',
        retryRequired: true,
        rawEvidenceRef: 'dispatch-output:tenant-a:attempt-1',
      },
    });
    expect(result.work?.rawEnvelope).toContain('unexpected-v99');
    expect(result.work?.rawEvidenceHash).toBe(evidenceHash(result.work?.rawEnvelope ?? ''));
  });

  it('marks booking, STOP, expiry, and revoked consent as terminal no-send work', async () => {
    const base = request();
    for (const schedulingState of ['booked', 'stopped', 'expired'] as const) {
      const scheduling = readyScheduling();
      scheduling.setReminderEligibility(
        {
          tenantId: base.tenantId,
          cycleId: base.cycleId,
          cycleVersion: base.cycleVersion,
          suppressionToken: base.suppressionToken,
          schedulingSourceVersion: base.schedulingSourceVersion,
        },
        schedulingState,
      );
      await expect(
        processReminder(scheduling, new Wp018CanSendDoubleV1(), readyDispatch(), base),
      ).resolves.toMatchObject({
        workOwner: 'WP-022',
        work: { retryRequired: false },
      });
    }
    await expect(
      processReminder(
        readyScheduling(),
        new Wp018CanSendDoubleV1(),
        readyDispatch(),
        request({ consent: { ...base.consent, state: state('opted_out') } }),
      ),
    ).resolves.toMatchObject({
      reason: 'opted-out',
      work: { retryRequired: false },
    });
  });

  it('fails closed when CHD marketing affirmation is missing', async () => {
    const base = request();
    const consentWithoutAffirmation = {
      tenantId: base.consent.tenantId,
      personRef: base.consent.personRef,
      channel: base.consent.channel,
      purpose: base.consent.purpose,
      state: base.consent.state,
      urgency: base.consent.urgency,
      actorRef: base.consent.actorRef,
      occurredAt: base.consent.occurredAt,
      carrierStopSet: false,
      overlay: {
        chdOptInRequired: false,
        chdSaleSeparateAuth: false,
        aiDisclosureRequired: false,
        counselReviewPending: false,
        defaultsApplied: false,
        obligations: [],
      },
    };
    const decision = await new Wp018CanSendDoubleV1().canSend({
      ...consentWithoutAffirmation,
      state: {
        ...state('opted_in'),
        scopeKey: 'communication|channel=sms|purpose=marketing',
        purpose: 'marketing',
      },
      purpose: 'marketing',
      overlay: {
        chdOptInRequired: true,
        chdSaleSeparateAuth: false,
        aiDisclosureRequired: false,
        counselReviewPending: false,
        defaultsApplied: false,
        obligations: ['chd-opt-in'],
      },
      asOf: base.time.asOf,
      localHour: 12,
    });
    expect(decision).toMatchObject({ allow: false, reason: 'chd-opt-in-required' });
  });

  it('does not treat an unacknowledged handoff as known not landed', async () => {
    await expect(
      reconcileReminderHandoff(new Wp044ReminderDispatchDoubleV1(), {
        tenantId: 'tenant-a',
        personRef: 'person-a',
        cycleId: 'cycle-a',
        attemptId: 'missing-attempt',
        effectKey: 'effect-missing',
      }),
    ).resolves.toMatchObject({
      outcome: 'reconciliation-required',
      reason: 'unknown',
      workOwner: 'WP-022',
      work: {
        tenantId: 'tenant-a',
        personRef: 'person-a',
        cycleId: 'cycle-a',
        attemptId: 'missing-attempt',
        effectKey: 'effect-missing',
      },
    });
  });

  it('keeps ordinary reminders routine while the canSend double preserves urgent exceptions', async () => {
    const base = request();
    await expect(
      processReminder(
        readyScheduling(),
        new Wp018CanSendDoubleV1(),
        new Wp044ReminderDispatchDoubleV1(),
        request({ consent: { ...base.consent, urgency: 'urgent' } }),
      ),
    ).resolves.toMatchObject({
      outcome: 'suppressed',
      reason: 'ordinary-reminder-urgency',
    });
    const decision = await new Wp018CanSendDoubleV1().canSend({
      ...base.consent,
      state: {
        ...state('pending'),
        scopeKey: 'communication|channel=sms|purpose=treatment',
        purpose: 'treatment',
      },
      purpose: 'treatment',
      urgency: 'urgent',
      asOf: base.time.asOf,
      localHour: 22,
    });
    expect(decision.allow).toBe(true);
  });
});
