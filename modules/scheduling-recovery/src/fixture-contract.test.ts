import { describe, expect, it } from 'vitest';

import { computeReminderMaterialFingerprint, evidenceHash } from './identity.js';
import { recordOutageIntent } from './outage-backlog.js';
import { reconcilePendingIntent, type ReconcilePolicy } from './reconcile-pending-intent.js';
import { processReminder, reconcileReminderHandoff } from './reminder-orchestrator.js';
import type {
  AuthorityOutcome,
  ConsentStateSnapshot,
  PendingSchedulingIntentInput,
  ReminderRequest,
} from './types.js';
import {
  clauseContracts,
  fixtureClasses,
  fixtureDisposition,
  loadFixture,
  type FixtureClass,
  type FixtureRequirement,
} from './testing/wp041-fixture-harness.js';
import { Wp018CanSendDoubleV1 } from './testing/wp018-cansend-double-v1.js';
import { Wp040SchedulingRecoveryDoubleV1 } from './testing/wp040-scheduling-recovery-double-v1.js';
import { Wp044ReminderDispatchDoubleV1 } from './testing/wp044-reminder-dispatch-double-v1.js';

// Each encoded disposition runs a different scenario per class (HAPPY/BOUNDARY/FAILURE/RECOVERY),
// exercising that clause's own trigger and outcome. Forwarded clauses name their owner package.

const PINNED = 'wp040-scheduling-recovery-double/v1';

const intent: PendingSchedulingIntentInput = {
  tenantId: 'fixture-tenant',
  intentId: 'fixture-intent',
  patientRef: 'fixture-patient',
  visitRef: 'fixture-visit',
  providerRef: 'fixture-provider',
  resourceRefs: ['fixture-room'],
  slotRef: 'fixture-slot',
  operation: 'create',
  effectKey: 'fixture-effect',
  idempotencyKey: 'fixture-idempotency',
  authorityEpoch: 1,
  expectedSourceVersion: 1,
  requestedAt: '2026-09-12T12:00:00.000Z',
  expiresAt: '2026-09-12T13:00:00.000Z',
  patientPromise: 'The requested change is pending and is not confirmed.',
};

function policyAt(now: string, overrides: Partial<ReconcilePolicy> = {}): ReconcilePolicy {
  const base = Date.parse(now);
  return {
    maxAttempts: 3,
    pinnedProviderContractVersion: PINNED,
    now,
    leaseExpiresAt: new Date(base + 60_000).toISOString(),
    retryAt: () => new Date(base + 300_000).toISOString(),
    ...overrides,
  };
}

function authority(
  kind: AuthorityOutcome['kind'],
  extra: Readonly<Record<string, unknown>> = {},
): AuthorityOutcome {
  const variant =
    kind === 'committed' || kind === 'cancelled'
      ? { receiptRef: 'fixture-receipt' }
      : kind === 'not-found'
        ? { definitiveNegative: true, evidenceCursor: 'fixture-cursor' }
        : kind === 'version-drift' || kind === 'malformed'
          ? {
              providerContractVersion: 'unexpected-v2',
              rawEvidenceRef: 'fixture:raw',
              rawEvidenceHash: 'sha256:fixture-raw',
            }
          : {};
  return {
    tenantId: intent.tenantId,
    patientRef: intent.patientRef,
    visitRef: intent.visitRef,
    operation: intent.operation,
    idempotencyKey: intent.idempotencyKey,
    providerContractVersion: PINNED,
    authorityEpoch: intent.authorityEpoch,
    sourceVersion: intent.expectedSourceVersion,
    effectKey: intent.effectKey,
    synthetic: true,
    kind,
    ...variant,
    ...extra,
  } as AuthorityOutcome;
}

async function recorded(): Promise<Wp040SchedulingRecoveryDoubleV1> {
  const port = new Wp040SchedulingRecoveryDoubleV1();
  await recordOutageIntent(port, intent);
  return port;
}

function restart(port: Wp040SchedulingRecoveryDoubleV1): Wp040SchedulingRecoveryDoubleV1 {
  const next = new Wp040SchedulingRecoveryDoubleV1();
  next.rehydrate(port.snapshot());
  return next;
}

function reconcile(
  port: Wp040SchedulingRecoveryDoubleV1,
  version: number,
  lease: string,
  policy: ReconcilePolicy = policyAt(intent.requestedAt),
) {
  return reconcilePendingIntent(port, intent.tenantId, intent.intentId, version, lease, policy);
}

function stored(port: Wp040SchedulingRecoveryDoubleV1) {
  return port.readIntent({ tenantId: intent.tenantId, intentId: intent.intentId });
}

function script(port: Wp040SchedulingRecoveryDoubleV1, ...outcomes: AuthorityOutcome[]): void {
  port.scriptOutcome(intent.tenantId, intent.intentId, ...outcomes);
}

function countReads(port: Wp040SchedulingRecoveryDoubleV1): () => number {
  const read = port.readAuthoritativeOutcome.bind(port);
  let reads = 0;
  port.readAuthoritativeOutcome = async (value) => {
    reads += 1;
    return read(value);
  };
  return () => reads;
}

function consentState(currentState: ConsentStateSnapshot['currentState']): ConsentStateSnapshot {
  return {
    tenantId: 'fixture-tenant',
    personRef: 'fixture-patient',
    scopeKey: 'communication|channel=sms|purpose=operations',
    scopeType: 'communication',
    channel: 'sms',
    purpose: 'operations',
    currentState,
    effectiveAt: '2026-09-01T12:00:00.000Z',
    lastEventId: 'fixture-consent',
    quietHoursTz: 'America/New_York',
    jurisdiction: 'FL',
    synthetic: true,
  };
}

function withFingerprint(request: ReminderRequest): ReminderRequest {
  return { ...request, immutablePayloadFingerprint: computeReminderMaterialFingerprint(request) };
}

function reminder(
  options: {
    readonly localHour?: number;
    readonly attempt?: string;
    readonly state?: ConsentStateSnapshot['currentState'];
  } = {},
): ReminderRequest {
  const localHour = options.localHour ?? 12;
  // The patient's quiet-hours zone is America/New_York, which is UTC-4 on this date.
  const instant = new Date(Date.UTC(2026, 8, 12, localHour + 4)).toISOString();
  const attempt = options.attempt ?? 'fixture-attempt';
  return withFingerprint({
    tenantId: 'fixture-tenant',
    personRef: 'fixture-patient',
    appointmentRef: 'fixture-appt',
    cycleId: 'fixture-cycle',
    cycleVersion: 1,
    suppressionToken: 'fixture-suppression-v1',
    reminderId: 'fixture-reminder',
    attemptId: attempt,
    effectKey: `effect-${attempt}`,
    idempotencyKey: `idem-${attempt}`,
    immutablePayloadFingerprint: '',
    templateRef: 'fixture-template',
    templateVersion: 'v1',
    channel: 'sms',
    purpose: 'operations',
    requestedAt: instant,
    expiresAt: '2026-09-13T12:00:00.000Z',
    schedulingSourceVersion: 1,
    consent: {
      tenantId: 'fixture-tenant',
      personRef: 'fixture-patient',
      channel: 'sms',
      purpose: 'operations',
      state: consentState(options.state ?? 'opted_in'),
      urgency: 'routine',
      actorRef: 'fixture-worker',
      occurredAt: instant,
      carrierStopSet: false,
      governingSourceAffirmative: true,
      overlay: {
        chdOptInRequired: false,
        chdSaleSeparateAuth: false,
        aiDisclosureRequired: false,
        counselReviewPending: false,
        defaultsApplied: false,
        obligations: [],
      },
    },
    time: { asOf: instant, timeZone: 'America/New_York', localHour, trusted: true },
  });
}

type CycleState = 'eligible' | 'booked' | 'stopped' | 'expired' | 'stale';

function setCycle(
  scheduling: Wp040SchedulingRecoveryDoubleV1,
  input: ReminderRequest,
  state: CycleState,
): void {
  scheduling.setReminderEligibility(
    {
      tenantId: input.tenantId,
      cycleId: input.cycleId,
      cycleVersion: input.cycleVersion,
      suppressionToken: input.suppressionToken,
      schedulingSourceVersion: input.schedulingSourceVersion,
    },
    state,
  );
}

function setFacts(
  dispatch: Wp044ReminderDispatchDoubleV1,
  input: ReminderRequest,
  scheduling: CycleState = 'eligible',
): void {
  dispatch.setActualAttemptFacts({
    attemptId: input.attemptId,
    tenantId: input.tenantId,
    cycleId: input.cycleId,
    cycleVersion: input.cycleVersion,
    suppressionToken: input.suppressionToken,
    schedulingSourceVersion: input.schedulingSourceVersion,
    consent: 'allowed',
    scheduling,
  });
}

function rig(input: ReminderRequest) {
  const scheduling = new Wp040SchedulingRecoveryDoubleV1();
  setCycle(scheduling, input, 'eligible');
  const dispatch = new Wp044ReminderDispatchDoubleV1();
  setFacts(dispatch, input);
  return { scheduling, dispatch, consent: new Wp018CanSendDoubleV1() };
}

// A carrier STOP recorded against the patient; it governs only the sms channel it arrived on.
function carrierStop(input: ReminderRequest, channel: 'sms' | 'email'): ReminderRequest {
  return withFingerprint({
    ...input,
    channel,
    consent: {
      ...input.consent,
      channel,
      carrierStopSet: true,
      state: {
        ...consentState('opted_in'),
        channel,
        scopeKey: `communication|channel=${channel}|purpose=operations`,
      },
    },
  });
}

function drifted(dispatch: Wp044ReminderDispatchDoubleV1, input: ReminderRequest): void {
  dispatch.script(input.tenantId, input.attemptId, {
    state: 'landed',
    providerContractVersion: 'unexpected-v2',
    effectKey: input.effectKey,
    receiptRef: 'drift-receipt',
    synthetic: true,
  });
}

// REQ-PLAT-006 AC1: unavailable authority records a pending intent and says "not confirmed".
async function outagePendingNotConfirmed(c: FixtureClass): Promise<void> {
  const port = new Wp040SchedulingRecoveryDoubleV1();
  if (c === 'HAPPY') {
    await expect(recordOutageIntent(port, intent)).resolves.toMatchObject({
      status: 'not-confirmed',
      patientPromise: intent.patientPromise,
      intent: { state: 'pending', idempotencyKey: intent.idempotencyKey, version: 1 },
    });
  } else if (c === 'BOUNDARY') {
    const first = await recordOutageIntent(port, intent);
    await expect(recordOutageIntent(port, intent)).resolves.toEqual(first);
    await expect(recordOutageIntent(port, { ...intent, slotRef: 'other-slot' })).rejects.toThrow(
      'idempotency conflict',
    );
    await expect(stored(port)).resolves.toMatchObject({ slotRef: intent.slotRef, version: 1 });
  } else if (c === 'FAILURE') {
    await expect(recordOutageIntent(port, { ...intent, idempotencyKey: ' ' })).rejects.toThrow(
      'idempotencyKey must be non-empty',
    );
    await expect(stored(port)).resolves.toBeNull();
  } else {
    const first = await recordOutageIntent(port, intent);
    const restarted = restart(port);
    await expect(stored(restarted)).resolves.toEqual(first.intent);
    await expect(recordOutageIntent(restarted, intent)).resolves.toMatchObject({
      status: 'not-confirmed',
      intent: { version: 1, state: 'pending' },
    });
  }
}

// REQ-SCH-002 AC1 (WP-041 part): the pending intent carries patient, visit, provider, resources,
// expiry and idempotency key before anything is shown; the authoritative hold is WP-040's.
async function pendingIntentCompleteness(c: FixtureClass): Promise<void> {
  const port = new Wp040SchedulingRecoveryDoubleV1();
  const required = {
    patientRef: intent.patientRef,
    visitRef: intent.visitRef,
    providerRef: intent.providerRef,
    resourceRefs: intent.resourceRefs,
    expiresAt: intent.expiresAt,
    idempotencyKey: intent.idempotencyKey,
  };
  if (c === 'HAPPY') {
    await expect(recordOutageIntent(port, intent)).resolves.toMatchObject({ intent: required });
  } else if (c === 'BOUNDARY') {
    await expect(
      recordOutageIntent(port, { ...intent, resourceRefs: ['fixture-room', ' '] }),
    ).rejects.toThrow('resourceRefs');
    await expect(
      recordOutageIntent(port, { ...intent, expiresAt: '2026-09-12T13:00:00Z' }),
    ).rejects.toThrow('expiresAt must be an ISO date-time');
    await expect(stored(port)).resolves.toBeNull();
  } else if (c === 'FAILURE') {
    await expect(recordOutageIntent(port, { ...intent, providerRef: '' })).rejects.toThrow(
      'providerRef must be non-empty',
    );
    await expect(stored(port)).resolves.toBeNull();
  } else {
    await recordOutageIntent(port, intent);
    await expect(stored(restart(port))).resolves.toMatchObject(required);
  }
}

// REQ-PLAT-006 AC2: recovery matches each pending action to authority: commit once or human repair.
async function authoritativeReconciliation(c: FixtureClass): Promise<void> {
  let port = await recorded();
  if (c === 'RECOVERY') port = restart(port);
  script(
    port,
    c === 'BOUNDARY'
      ? authority('committed', { sourceVersion: intent.expectedSourceVersion + 1 })
      : authority(c === 'FAILURE' ? 'unavailable' : 'committed'),
  );
  const result = await reconcile(
    port,
    1,
    `reconcile-${c}`,
    policyAt(intent.requestedAt, { maxAttempts: c === 'FAILURE' ? 1 : 3 }),
  );
  if (c === 'FAILURE') {
    expect(result.kind).toBe('escalated');
    await expect(stored(port)).resolves.toMatchObject({ state: 'human-repair' });
  } else {
    expect(result.kind).toBe('closed');
    await expect(stored(port)).resolves.toMatchObject({ state: 'committed-once', version: 2 });
  }
}

// REQ-PLAT-006 AC3: at SLA expiry, operations and IT receive history, promise and safe next step.
async function durableEscalationDescriptor(c: FixtureClass): Promise<void> {
  const deadline = intent.expiresAt;
  const late = policyAt('2026-09-12T13:05:00.000Z', { maxAttempts: 10 });
  const port = await recorded();
  if (c === 'HAPPY') {
    script(port, authority('unknown'), authority('unavailable'));
    await expect(reconcile(port, 1, 'sla-a')).resolves.toMatchObject({ kind: 'pending' });
    await expect(reconcile(port, 2, 'sla-b', late)).resolves.toMatchObject({
      kind: 'escalated',
      escalation: {
        audience: ['operations', 'IT'],
        patientPromise: intent.patientPromise,
        safeNextStep: 'Verify authoritative scheduling state before any new mutation.',
        history: ['outcome:unknown', `sla-expired:${deadline}`, 'outcome:unavailable'],
      },
    });
    await expect(port.listPendingEscalations(intent.tenantId)).resolves.toHaveLength(1);
  } else if (c === 'BOUNDARY') {
    script(port, authority('unavailable'), authority('unavailable'));
    await expect(
      reconcile(port, 1, 'edge-a', policyAt('2026-09-12T12:59:59.999Z', { maxAttempts: 10 })),
    ).resolves.toMatchObject({ kind: 'pending' });
    expect(port.escalations()).toHaveLength(0);
    await expect(
      reconcile(port, 2, 'edge-b', policyAt(deadline, { maxAttempts: 10 })),
    ).resolves.toMatchObject({
      kind: 'escalated',
      escalation: { history: expect.arrayContaining([`sla-expired:${deadline}`]) },
    });
  } else if (c === 'FAILURE') {
    script(port, authority('unavailable'), authority('unavailable'));
    const write = port.applyDisposition.bind(port);
    let failNext = true;
    port.applyDisposition = async (input) => {
      if (failNext) {
        failNext = false;
        throw new Error('escalation store unavailable');
      }
      return write(input);
    };
    await expect(reconcile(port, 1, 'sla-worker', late)).rejects.toThrow(
      'escalation store unavailable',
    );
    await expect(stored(port)).resolves.toMatchObject({ state: 'pending', version: 1 });
    expect(port.escalations()).toHaveLength(0);
    await expect(reconcile(port, 1, 'sla-worker', late)).resolves.toMatchObject({
      kind: 'escalated',
    });
    expect(port.escalations()).toHaveLength(1);
  } else {
    script(port, authority('unknown'));
    await expect(reconcile(port, 1, 'before-restart')).resolves.toMatchObject({ kind: 'pending' });
    const restarted = restart(port);
    script(restarted, authority('unavailable'));
    await expect(reconcile(restarted, 2, 'after-restart', late)).resolves.toMatchObject({
      kind: 'escalated',
      escalation: {
        history: ['outcome:unknown', `sla-expired:${deadline}`, 'outcome:unavailable'],
      },
    });
    await expect(restarted.listPendingEscalations(intent.tenantId)).resolves.toHaveLength(1);
  }
}

// REQ-PLAT-006 EX1: retries stop at the configured limit and never alternate create/cancel.
async function boundedNonAlternatingRetry(c: FixtureClass): Promise<void> {
  const port = await recorded();
  const at = (now: string, maxAttempts: number) => policyAt(now, { maxAttempts });
  if (c === 'HAPPY') {
    script(port, authority('unavailable'));
    await expect(reconcile(port, 1, 'retry', at(intent.requestedAt, 3))).resolves.toMatchObject({
      kind: 'pending',
      intent: { operation: 'create', attemptCount: 1, nextAttemptAt: '2026-09-12T12:05:00.000Z' },
    });
  } else if (c === 'BOUNDARY') {
    script(port, authority('unavailable'), authority('unavailable'));
    await expect(reconcile(port, 1, 'limit-a', at(intent.requestedAt, 2))).resolves.toMatchObject({
      kind: 'pending',
      intent: { attemptCount: 1 },
    });
    await expect(
      reconcile(port, 2, 'limit-b', at('2026-09-12T12:05:00.000Z', 2)),
    ).resolves.toMatchObject({
      kind: 'escalated',
      escalation: { operation: 'create', history: expect.arrayContaining(['retry-limit:2']) },
    });
  } else if (c === 'FAILURE') {
    await expect(recordOutageIntent(port, { ...intent, operation: 'cancel' })).rejects.toThrow(
      'idempotency conflict',
    );
    script(port, authority('unavailable'));
    await expect(reconcile(port, 1, 'limit-1', at(intent.requestedAt, 1))).resolves.toMatchObject({
      kind: 'escalated',
    });
    await expect(stored(port)).resolves.toMatchObject({
      operation: 'create',
      state: 'human-repair',
    });
  } else {
    script(port, authority('unavailable'));
    await expect(reconcile(port, 1, 'before', at(intent.requestedAt, 2))).resolves.toMatchObject({
      kind: 'pending',
    });
    const restarted = restart(port);
    script(restarted, authority('unavailable'));
    await expect(
      reconcile(restarted, 2, 'after', at('2026-09-12T12:05:00.000Z', 2)),
    ).resolves.toMatchObject({ kind: 'escalated' });
    await expect(stored(restarted)).resolves.toMatchObject({
      operation: 'create',
      attemptCount: 2,
    });
  }
}

// REQ-SCH-002 EX1: an unconfirmed write stays in reconciliation; no second booking before status.
async function unknownWriteReconciliationFence(c: FixtureClass): Promise<void> {
  const port = await recorded();
  if (c === 'HAPPY') {
    script(port, authority('unknown'));
    await expect(reconcile(port, 1, 'unknown')).resolves.toMatchObject({
      kind: 'pending',
      intent: { state: 'reconciliation-required', operation: 'create' },
    });
    expect(port.escalations()).toHaveLength(0);
  } else if (c === 'BOUNDARY') {
    script(port, authority('not-found'));
    await expect(reconcile(port, 1, 'not-found')).resolves.toMatchObject({
      kind: 'pending',
      intent: { state: 'reconciliation-required', operation: 'create' },
    });
  } else if (c === 'FAILURE') {
    port.readAuthoritativeOutcome = async () => {
      throw new Error('authority timeout');
    };
    const result = await reconcile(port, 1, 'timeout');
    if (result.kind !== 'escalated') throw new Error(`expected escalation, got ${result.kind}`);
    expect(result.escalation.rawEvidence?.envelope).toContain('authority timeout');
    await expect(stored(port)).resolves.toMatchObject({ state: 'human-repair' });
  } else {
    script(port, authority('unknown'));
    await expect(reconcile(port, 1, 'before')).resolves.toMatchObject({ kind: 'pending' });
    const restarted = restart(port);
    script(restarted, authority('committed'));
    await expect(
      reconcile(restarted, 2, 'after', policyAt('2026-09-12T12:05:00.000Z')),
    ).resolves.toMatchObject({ kind: 'closed' });
    await expect(
      reconcile(restarted, 3, 'replay', policyAt('2026-09-12T12:06:00.000Z')),
    ).resolves.toMatchObject({ kind: 'lease-lost' });
    await expect(stored(restarted)).resolves.toMatchObject({
      state: 'committed-once',
      evidenceHistory: ['outcome:unknown', 'fixture-receipt'],
    });
  }
}

// REQ-SCH-031 EX1 / REQ-SCH-033 AC1: every outbound attempt passes the consent gate at attempt time.
async function attemptTimeConsentGate(c: FixtureClass): Promise<void> {
  if (c === 'HAPPY') {
    const input = reminder();
    const { scheduling, dispatch, consent } = rig(input);
    await expect(processReminder(scheduling, consent, dispatch, input)).resolves.toMatchObject({
      outcome: 'handed-off',
      decision: { allow: true, reason: 'allowed' },
    });
    expect(dispatch.requests()).toHaveLength(1);
  } else if (c === 'BOUNDARY') {
    // Carrier STOP is channel-scoped: the same STOP flag does not suppress another channel.
    const otherChannel = carrierStop(reminder({ attempt: 'stop-email' }), 'email');
    const emailRig = rig(otherChannel);
    await expect(
      processReminder(emailRig.scheduling, emailRig.consent, emailRig.dispatch, otherChannel),
    ).resolves.toMatchObject({ outcome: 'handed-off', decision: { allow: true } });
    expect(emailRig.dispatch.requests()).toHaveLength(1);
    for (const [localHour, outcome, reason] of [
      [7, 'suppressed', 'quiet-hours-deferred'],
      [8, 'handed-off', 'accepted-for-processing'],
      [20, 'handed-off', 'accepted-for-processing'],
      [21, 'suppressed', 'quiet-hours-deferred'],
    ] as const) {
      const input = reminder({ localHour, attempt: `edge-${localHour}` });
      const { scheduling, dispatch, consent } = rig(input);
      await expect(processReminder(scheduling, consent, dispatch, input)).resolves.toMatchObject({
        outcome,
        reason,
      });
      expect(dispatch.requests()).toHaveLength(outcome === 'handed-off' ? 1 : 0);
    }
  } else if (c === 'FAILURE') {
    const stopped = carrierStop(reminder({ attempt: 'stop-sms' }), 'sms');
    const stopRig = rig(stopped);
    await expect(
      processReminder(stopRig.scheduling, stopRig.consent, stopRig.dispatch, stopped),
    ).resolves.toMatchObject({
      outcome: 'suppressed',
      reason: 'carrier-stop',
      work: { retryRequired: false },
    });
    expect(stopRig.dispatch.requests()).toHaveLength(0);
    const input = reminder({ state: 'opted_out' });
    const { scheduling, dispatch, consent } = rig(input);
    await expect(processReminder(scheduling, consent, dispatch, input)).resolves.toMatchObject({
      outcome: 'suppressed',
      reason: 'opted-out',
      work: { retryRequired: false },
    });
    await expect(processReminder(scheduling, null, dispatch, input)).resolves.toMatchObject({
      outcome: 'suppressed',
      reason: 'consent-service-unavailable',
      work: { retryRequired: true },
    });
    expect(dispatch.requests()).toHaveLength(0);
  } else {
    const unavailable = reminder({ attempt: 'recover-1' });
    const { scheduling, dispatch, consent } = rig(unavailable);
    await expect(processReminder(scheduling, null, dispatch, unavailable)).resolves.toMatchObject({
      outcome: 'suppressed',
      work: { retryRequired: true },
    });
    const fresh = reminder({ attempt: 'recover-2' });
    setFacts(dispatch, fresh);
    await expect(processReminder(scheduling, consent, dispatch, fresh)).resolves.toMatchObject({
      outcome: 'handed-off',
      decision: { allow: true },
    });
    expect(dispatch.requests().map((item) => item.attemptId)).toEqual(['recover-2']);
  }
}

// REQ-SCH-033 AC3: once the cycle is booked, no further reminder sends for it.
async function bookingSuppressionFence(c: FixtureClass): Promise<void> {
  const input = reminder();
  const { scheduling, dispatch, consent } = rig(input);
  if (c === 'HAPPY') {
    setCycle(scheduling, input, 'booked');
    await expect(processReminder(scheduling, consent, dispatch, input)).resolves.toMatchObject({
      outcome: 'suppressed',
      work: { reason: 'scheduling-booked', retryRequired: false },
    });
    expect(dispatch.requests()).toHaveLength(0);
  } else if (c === 'BOUNDARY') {
    setFacts(dispatch, input, 'booked');
    await expect(processReminder(scheduling, consent, dispatch, input)).resolves.toMatchObject({
      outcome: 'suppressed',
      dispatch: { state: 'suppressed' },
    });
    expect(dispatch.actualAttemptCheckCount()).toBe(1);
  } else if (c === 'FAILURE') {
    const forged = withFingerprint({ ...input, suppressionToken: 'forged-token' });
    await expect(processReminder(scheduling, consent, dispatch, forged)).resolves.toMatchObject({
      outcome: 'suppressed',
      work: { reason: 'scheduling-stale', retryRequired: true },
    });
    expect(dispatch.requests()).toHaveLength(0);
  } else {
    const first = await processReminder(scheduling, consent, dispatch, input);
    expect(first).toMatchObject({ outcome: 'handed-off', reason: 'accepted-for-processing' });
    setCycle(scheduling, input, 'booked');
    const replay = await processReminder(scheduling, consent, dispatch, input);
    expect(replay).toMatchObject({ outcome: 'handed-off', dispatch: first.dispatch });
    expect(replay.work).toBeUndefined();
    expect(dispatch.requests()).toHaveLength(1);
  }
}

// X-18 AC1: a divergent provider version is fenced with WP-041-computed evidence, never accepted.
async function versionDriftEvidenceFence(c: FixtureClass): Promise<void> {
  const port = await recorded();
  const escalated = async (target: Wp040SchedulingRecoveryDoubleV1) => {
    const result = await reconcile(target, 1, `x18-${c}`);
    if (result.kind !== 'escalated') throw new Error(`expected escalation, got ${result.kind}`);
    const evidence = result.escalation.rawEvidence;
    expect(evidence?.sha256).toBe(evidenceHash(evidence?.envelope ?? ''));
    expect(evidence?.envelope).toContain('unexpected-v2');
    return result;
  };
  if (c === 'HAPPY') {
    script(port, authority('version-drift'));
    const result = await escalated(port);
    expect(result.escalation.history).toEqual(
      expect.arrayContaining([
        'x18-version-drift-fenced',
        'provider-asserted-hash:sha256:fixture-raw',
      ]),
    );
  } else if (c === 'BOUNDARY') {
    script(port, authority('committed', { providerContractVersion: 'unexpected-v2' }));
    const result = await escalated(port);
    expect(result.escalation.history).toEqual(
      expect.arrayContaining([
        'x18-version-drift-fenced',
        'outcome:committed',
        'receipt-ref:fixture-receipt',
      ]),
    );
    await expect(stored(port)).resolves.toMatchObject({ state: 'human-repair' });
  } else if (c === 'FAILURE') {
    script(port, authority('version-drift', { rawEvidenceHash: 'not-a-hash' }));
    const result = await escalated(port);
    expect(result.escalation.history).toContain('provider-asserted-hash:not-a-hash');
    expect(result.escalation.history).not.toContain('raw-evidence:not-a-hash');
  } else {
    script(port, authority('version-drift'));
    const result = await escalated(port);
    const restarted = restart(port);
    expect(restarted.escalations()[0]?.rawEvidence).toEqual(result.escalation.rawEvidence);
    expect(restarted.rawEvidenceFor(intent.tenantId, intent.intentId)).toEqual([
      expect.objectContaining({ evidence: result.escalation.rawEvidence }),
    ]);
  }
}

// X-18 EX1: after drift there is no blind retry: no second authority read, dispatch or effect.
async function versionDriftNoBlindRetry(c: FixtureClass): Promise<void> {
  if (c === 'HAPPY' || c === 'RECOVERY') {
    const port = await recorded();
    script(port, authority('version-drift'));
    await expect(reconcile(port, 1, 'drift')).resolves.toMatchObject({ kind: 'escalated' });
    const target = c === 'RECOVERY' ? restart(port) : port;
    const reads = countReads(target);
    await expect(
      reconcile(target, 2, 'retry', policyAt('2026-09-12T12:05:00.000Z')),
    ).resolves.toMatchObject({ kind: 'lease-lost' });
    expect(reads()).toBe(0);
    expect(target.escalations()).toHaveLength(1);
    return;
  }
  const input = reminder();
  const { scheduling, dispatch, consent } = rig(input);
  drifted(dispatch, input);
  const first = await processReminder(scheduling, consent, dispatch, input);
  expect(first).toMatchObject({
    outcome: 'reconciliation-required',
    work: { reason: 'dispatch-provider-version-drift', retryRequired: true },
  });
  expect(first.work?.rawEnvelope).toContain('unexpected-v2');
  if (c === 'BOUNDARY') {
    await expect(processReminder(scheduling, consent, dispatch, input)).resolves.toMatchObject({
      outcome: 'reconciliation-required',
    });
  } else {
    await expect(
      reconcileReminderHandoff(dispatch, {
        tenantId: input.tenantId,
        personRef: input.personRef,
        cycleId: input.cycleId,
        attemptId: input.attemptId,
        effectKey: input.effectKey,
      }),
    ).resolves.toMatchObject({
      outcome: 'reconciliation-required',
      work: { reason: 'dispatch-provider-version-drift' },
    });
  }
  expect(dispatch.requests()).toHaveLength(1);
}

const scenarios: Readonly<Record<string, (c: FixtureClass) => Promise<void>>> = {
  'outage-pending-not-confirmed': outagePendingNotConfirmed,
  'pending-intent-completeness': pendingIntentCompleteness,
  'authoritative-reconciliation': authoritativeReconciliation,
  'durable-escalation-descriptor': durableEscalationDescriptor,
  'bounded-non-alternating-retry': boundedNonAlternatingRetry,
  'unknown-write-reconciliation-fence': unknownWriteReconciliationFence,
  'attempt-time-consent-gate': attemptTimeConsentGate,
  'booking-suppression-fence': bookingSuppressionFence,
  'version-drift-evidence-fence': versionDriftEvidenceFence,
  'version-drift-no-blind-retry': versionDriftNoBlindRetry,
};

describe('WP-041 four-class fixture contract', () => {
  for (const requirement of Object.keys(clauseContracts) as FixtureRequirement[]) {
    for (const fixtureClass of fixtureClasses) {
      it(`${requirement} ${fixtureClass} executes every encoded clause or names its owner`, async () => {
        const fixture = loadFixture(requirement, fixtureClass);
        expect(fixture.contracts).toEqual([
          'wp040-scheduling-recovery-double/v1',
          'wp018-cansend-double/v1',
          'wp044-reminder-dispatch-double/v1',
        ]);
        for (const clause of fixture.clauses) {
          const disposition = fixtureDisposition(requirement, clause);
          if (disposition.startsWith('forward:')) {
            expect(disposition).toMatch(/^forward:WP-\d{3}$/);
            continue;
          }
          const scenario = scenarios[disposition];
          if (scenario === undefined) {
            throw new Error(`unimplemented fixture disposition ${disposition}`);
          }
          await scenario(fixtureClass);
        }
      });
    }
  }

  it('rejects unknown clauses rather than silently treating them as covered', () => {
    expect(() => fixtureDisposition('REQ-PLAT-006', 'AC99')).toThrow('unknown fixture clause');
  });

  it('maps every encoded disposition to an executable scenario', () => {
    const encoded = Object.values(clauseContracts).flatMap((clauses) =>
      Object.values(clauses).filter((value) => !value.startsWith('forward:')),
    );
    expect(encoded.filter((value) => scenarios[value] === undefined)).toEqual([]);
  });
});
