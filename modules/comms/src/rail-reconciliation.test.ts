import { describe, expect, it } from 'vitest';

import {
  ReconciliationError,
  foldAttemptReceipts,
  nextRetry,
  planChannelCascade,
  planRecoveryFlush,
  reconcileIntent,
  type AttemptRecord,
  type CascadeStep,
  type IntentView,
} from './rail-reconciliation.js';
import { intentHash, legalIntentTransitions } from './store-v2.js';
import {
  attemptIdFor,
  intentStates,
  railContracts,
  type EffectState,
  type ProviderReceipt,
  type ProviderResult,
  type RailId,
  type ReceiptOutcome,
  type SendIntent,
} from './v2-contract.js';

const tenantId = 'northwind-synthetic';

function intent(overrides: Partial<SendIntent> = {}): SendIntent {
  return {
    tenantId,
    threadId: 'thread-1',
    messageId: 'message-1',
    intentSeq: 1,
    idempotencyKey: 'intent-1',
    personRef: 'person-1',
    endpointRef: 'synthetic-phone:one',
    channel: 'sms',
    purpose: 'treatment',
    urgency: 'routine',
    payloadRef: 'payload:one',
    templateRef: 'template:lab-ready',
    templateVersion: 'v1',
    owningAddressRef: 'synthetic-number:northwind-main',
    authorityEpoch: 1,
    requestedAt: '2026-09-12T14:00:00Z',
    expiresAt: null,
    ...overrides,
  };
}

function result(
  subject: SendIntent,
  effectState: EffectState,
  overrides: Partial<ProviderResult> = {},
  railId: RailId = 'RAIL-003',
  ordinal = 1,
): ProviderResult {
  return {
    providerClass: railContracts[railId].providerClass,
    providerContractVersion: railContracts[railId].contractVersion,
    railId,
    attemptId: attemptIdFor(subject, railId, ordinal),
    effectKey: `effect:${railId}:${ordinal}`,
    receiptRef: null,
    status: effectState === 'landed' ? 'accepted' : 'uncertain',
    effectState,
    requiresReconciliation: effectState === 'unknown' || effectState === 'partial',
    retryAfterSeconds: null,
    synthetic: true,
    ...overrides,
  };
}

function attempt(
  subject: SendIntent,
  effectState: EffectState,
  railId: RailId = 'RAIL-003',
  ordinal = 1,
): AttemptRecord {
  const outcome = result(subject, effectState, {}, railId, ordinal);
  return {
    tenantId: subject.tenantId,
    idempotencyKey: subject.idempotencyKey,
    attemptId: outcome.attemptId,
    railId,
    result: outcome,
    occurredAt: '2026-09-12T14:00:05Z',
  };
}

function receipt(
  record: AttemptRecord,
  outcome: ReceiptOutcome,
  key: string,
  observedAt = '2026-09-12T14:00:10Z',
  overrides: Partial<ProviderReceipt> = {},
): ProviderReceipt {
  return {
    tenantId: record.tenantId,
    railId: record.railId,
    receiptEventKey: key,
    attemptId: record.attemptId,
    effectKey: record.result.effectKey,
    outcome,
    observedAt,
    providerSeq: null,
    synthetic: true,
    ...overrides,
  };
}

describe('foldAttemptReceipts', () => {
  it('starts from the provider result: landed is accepted, unknown must reconcile', () => {
    const subject = intent();
    expect(foldAttemptReceipts(attempt(subject, 'landed'), [])).toMatchObject({
      delivery: 'accepted',
      requiresReconciliation: false,
    });
    expect(foldAttemptReceipts(attempt(subject, 'unknown'), [])).toMatchObject({
      delivery: 'unknown',
      requiresReconciliation: true,
    });
    expect(foldAttemptReceipts(attempt(subject, 'not-landed'), []).delivery).toBe('failed');
  });

  it('converges on the same view whatever order the receipts arrive in', () => {
    const record = attempt(intent(), 'unknown');
    const failed = receipt(record, 'failed', 'r-1', '2026-09-12T14:00:10Z');
    const delivered = receipt(record, 'delivered', 'r-2', '2026-09-12T14:00:20Z');
    const stop = receipt(record, 'stop', 'r-3', '2026-09-12T14:00:30Z');
    const forward = foldAttemptReceipts(record, [failed, delivered, stop]);
    expect(foldAttemptReceipts(record, [stop, delivered, failed])).toEqual(forward);
    expect(forward).toMatchObject({
      effectState: 'landed',
      delivery: 'delivered',
      stopReceived: true,
      contradiction: false,
      receiptEventKeys: ['r-1', 'r-2', 'r-3'],
    });
  });

  it('never regresses a delivered effect: a later failure is a contradiction to reconcile', () => {
    const record = attempt(intent(), 'landed');
    const view = foldAttemptReceipts(record, [
      receipt(record, 'delivered', 'r-1', '2026-09-12T14:00:10Z'),
      receipt(record, 'bounced', 'r-2', '2026-09-12T14:00:20Z'),
    ]);
    expect(view).toMatchObject({
      effectState: 'landed',
      delivery: 'delivered',
      bounced: true,
      contradiction: true,
      requiresReconciliation: true,
    });
  });

  it('treats a redelivered receipt as one, and refuses a reused key with a changed payload', () => {
    const record = attempt(intent(), 'landed');
    const delivered = receipt(record, 'delivered', 'r-1');
    expect(foldAttemptReceipts(record, [delivered, { ...delivered }]).receiptEventKeys).toEqual([
      'r-1',
    ]);
    expect(() =>
      foldAttemptReceipts(record, [delivered, receipt(record, 'failed', 'r-1')]),
    ).toThrow(/duplicate receipt key changed its payload/);
  });

  it('refuses a receipt from another rail, effect, tenant or time before the attempt', () => {
    const record = attempt(intent(), 'landed');
    const foreign: Partial<ProviderReceipt>[] = [
      { railId: 'RAIL-004' },
      { effectKey: 'effect:other' },
      { tenantId: 'riverbend-synthetic' },
      { attemptId: 'other-attempt' },
    ];
    for (const overrides of foreign)
      expect(() =>
        foldAttemptReceipts(record, [receipt(record, 'delivered', 'r-1', undefined, overrides)]),
      ).toThrow(/does not correlate to the attempt effect/);
    expect(() =>
      foldAttemptReceipts(record, [receipt(record, 'delivered', 'r-1', '2026-09-12T13:59:00Z')]),
    ).toThrow(/predates its attempt/);
    expect(() =>
      foldAttemptReceipts(record, [receipt(record, 'delivered', 'r-1', 'not-a-time')]),
    ).toThrow(ReconciliationError);
  });
});

describe('reconcileIntent', () => {
  it('a late delivered receipt lands the intent and cancels every unsent fallback', () => {
    const subject = intent();
    const first = attempt(subject, 'unknown');
    const planned = [attemptIdFor(subject, 'RAIL-004', 1)];
    const before = reconcileIntent({
      intent: subject,
      attempts: [first],
      receipts: [],
      plannedUnsentAttemptIds: planned,
      cancelled: false,
    });
    expect(before).toMatchObject({ state: 'reconciling', cancelAttemptIds: [] });
    const after = reconcileIntent({
      intent: subject,
      attempts: [first],
      receipts: [receipt(first, 'delivered', 'r-1')],
      plannedUnsentAttemptIds: planned,
      cancelled: false,
    });
    expect(after).toMatchObject({
      state: 'landed',
      landedAttemptIds: [first.attemptId],
      cancelAttemptIds: planned,
      duplicateOutreach: false,
      requiresReconciliation: false,
    });
  });

  it('two landed attempts are duplicate outreach that must be reconciled', () => {
    const subject = intent();
    const view = reconcileIntent({
      intent: subject,
      attempts: [attempt(subject, 'landed'), attempt(subject, 'landed', 'RAIL-004')],
      receipts: [],
      plannedUnsentAttemptIds: [],
      cancelled: false,
    });
    expect(view).toMatchObject({
      state: 'landed',
      duplicateOutreach: true,
      requiresReconciliation: true,
    });
  });

  it('an unresolved attempt keeps a cancelled intent reconciling, never silently cancelled', () => {
    const subject = intent();
    const base = { intent: subject, receipts: [], plannedUnsentAttemptIds: [], cancelled: true };
    expect(reconcileIntent({ ...base, attempts: [attempt(subject, 'unknown')] }).state).toBe(
      'reconciling',
    );
    expect(reconcileIntent({ ...base, attempts: [attempt(subject, 'not-landed')] }).state).toBe(
      'cancelled',
    );
    expect(reconcileIntent({ ...base, attempts: [], cancelled: false }).state).toBe('prepared');
    expect(
      reconcileIntent({ ...base, attempts: [attempt(subject, 'not-landed')], cancelled: false })
        .state,
    ).toBe('failed');
  });

  it("refuses another intent's attempt, a repeated attempt, an orphan receipt and a planned attempt that already ran", () => {
    const subject = intent();
    const own = attempt(subject, 'landed');
    const base = { intent: subject, receipts: [], plannedUnsentAttemptIds: [], cancelled: false };
    expect(() =>
      reconcileIntent({ ...base, attempts: [{ ...own, idempotencyKey: 'intent-2' }] }),
    ).toThrow(/does not belong to the intent/);
    expect(() => reconcileIntent({ ...base, attempts: [own, own] })).toThrow(/recorded twice/);
    expect(() =>
      reconcileIntent({
        ...base,
        attempts: [own],
        receipts: [receipt(own, 'delivered', 'r-1', undefined, { attemptId: 'ghost' })],
      }),
    ).toThrow(/unknown attempt/);
    expect(() =>
      reconcileIntent({ ...base, attempts: [own], plannedUnsentAttemptIds: [own.attemptId] }),
    ).toThrow(/already has a recorded effect/);
  });
});

describe('nextRetry', () => {
  const policy = { maxAttempts: 3, baseSeconds: 30, capSeconds: 60 };
  const lastAttemptAt = '2026-09-12T14:00:00Z';
  const failure = (overrides: Partial<ProviderResult> = {}): ProviderResult =>
    result(intent(), 'not-landed', { status: 'unavailable', ...overrides });

  it('never retries blind: unknown and partial effects reconcile, landed stops', () => {
    for (const state of ['unknown', 'partial'] as const)
      expect(
        nextRetry({ policy, history: [result(intent(), state)], lastAttemptAt, expiresAt: null }),
      ).toEqual({ action: 'reconcile' });
    expect(
      nextRetry({ policy, history: [result(intent(), 'landed')], lastAttemptAt, expiresAt: null }),
    ).toEqual({ action: 'none' });
  });

  it('backs off exponentially to the cap and honours a longer retry-after', () => {
    expect(nextRetry({ policy, history: [failure()], lastAttemptAt, expiresAt: null })).toEqual({
      action: 'retry',
      ordinal: 2,
      notBefore: '2026-09-12T14:00:30.000Z',
    });
    expect(
      nextRetry({ policy, history: [failure(), failure()], lastAttemptAt, expiresAt: null }),
    ).toEqual({ action: 'retry', ordinal: 3, notBefore: '2026-09-12T14:01:00.000Z' });
    expect(
      nextRetry({
        policy,
        history: [failure({ status: 'throttled', retryAfterSeconds: 300 })],
        lastAttemptAt,
        expiresAt: null,
      }),
    ).toEqual({ action: 'retry', ordinal: 2, notBefore: '2026-09-12T14:05:00.000Z' });
  });

  it('ends in a hard failure: exhausted, permanent, or expired before the next attempt', () => {
    expect(
      nextRetry({
        policy,
        history: [failure(), failure(), failure()],
        lastAttemptAt,
        expiresAt: null,
      }),
    ).toEqual({ action: 'hard-failure', reason: 'attempts-exhausted' });
    for (const status of ['rejected', 'unauthorized', 'conflict', 'malformed'] as const)
      expect(
        nextRetry({ policy, history: [failure({ status })], lastAttemptAt, expiresAt: null }),
      ).toEqual({ action: 'hard-failure', reason: 'permanent-failure' });
    expect(
      nextRetry({
        policy,
        history: [failure()],
        lastAttemptAt,
        expiresAt: '2026-09-12T14:00:30Z',
      }),
    ).toEqual({ action: 'hard-failure', reason: 'intent-expired' });
  });

  it('refuses an invalid policy and an empty history', () => {
    expect(() =>
      nextRetry({
        policy: { ...policy, maxAttempts: 0 },
        history: [failure()],
        lastAttemptAt,
        expiresAt: null,
      }),
    ).toThrow(/retry policy is invalid/);
    expect(() =>
      nextRetry({
        policy: { ...policy, capSeconds: 10 },
        history: [failure()],
        lastAttemptAt,
        expiresAt: null,
      }),
    ).toThrow(/retry policy is invalid/);
    expect(() => nextRetry({ policy, history: [], lastAttemptAt, expiresAt: null })).toThrow(
      /requires a prior attempt/,
    );
  });
});

describe('planRecoveryFlush', () => {
  const view = (state: IntentView['state']): IntentView => ({
    state,
    attempts: [],
    landedAttemptIds: [],
    cancelAttemptIds: [],
    duplicateOutreach: false,
    requiresReconciliation: false,
  });
  const queued = (
    seq: number,
    state: IntentView['state'],
    overrides: Partial<SendIntent> = {},
  ) => ({
    intent: intent({ intentSeq: seq, idempotencyKey: `intent-${seq}`, ...overrides }),
    view: view(state),
  });
  const now = '2026-09-12T15:00:00Z';

  it('holds everything until the rail is positively healthy', () => {
    for (const railHealth of ['degraded', 'down'] as const)
      expect(
        planRecoveryFlush({
          queue: [queued(1, 'deferred')],
          railHealth,
          now,
          isSuppressed: () => false,
        }),
      ).toEqual({ held: true, flush: [], skipped: [] });
  });

  it('flushes in original intent order and skips landed, cancelled, expired and suppressed', () => {
    const plan = planRecoveryFlush({
      queue: [
        queued(5, 'deferred'),
        queued(2, 'landed'),
        queued(4, 'deferred', { expiresAt: '2026-09-12T14:30:00Z' }),
        queued(1, 'deferred'),
        queued(3, 'cancelled'),
        queued(6, 'deferred', { personRef: 'person-suppressed' }),
      ],
      railHealth: 'healthy',
      now,
      isSuppressed: (candidate) => candidate.personRef === 'person-suppressed',
    });
    expect(plan.held).toBe(false);
    expect(plan.flush.map((item) => item.intentSeq)).toEqual([1, 5]);
    expect(plan.skipped.map((item) => [item.intent.intentSeq, item.reason])).toEqual([
      [2, 'already-landed'],
      [3, 'cancelled'],
      [4, 'expired'],
      [6, 'suppressed'],
    ]);
  });

  it('refuses a queue whose intent sequence is not unique', () => {
    expect(() =>
      planRecoveryFlush({
        queue: [queued(1, 'deferred'), queued(1, 'deferred')],
        railHealth: 'healthy',
        now,
        isSuppressed: () => false,
      }),
    ).toThrow(/intent sequence is not unique/);
  });
});

describe('planChannelCascade', () => {
  const healthy = { secure_portal: 'healthy', email_notification: 'healthy' } as const;
  const none: ReadonlySet<CascadeStep> = new Set();

  it('takes the next consented, healthy, unexhausted channel in order', () => {
    const all = new Set<CascadeStep>([
      'voice-callback-task',
      'secure_portal',
      'email_notification',
    ]);
    expect(planChannelCascade({ consented: all, health: healthy, exhausted: none })).toEqual({
      next: 'voice-callback-task',
    });
    expect(
      planChannelCascade({
        consented: all,
        health: healthy,
        exhausted: new Set<CascadeStep>(['voice-callback-task']),
      }),
    ).toEqual({ next: 'secure_portal' });
    expect(
      planChannelCascade({
        consented: all,
        health: { secure_portal: 'down', email_notification: 'healthy' },
        exhausted: new Set<CascadeStep>(['voice-callback-task']),
      }),
    ).toEqual({ next: 'email_notification' });
  });

  it('never forces an unconsented channel: no consent is a recorded gap and a human task', () => {
    expect(planChannelCascade({ consented: none, health: healthy, exhausted: none })).toEqual({
      next: 'phone-outreach-task',
      consentGap: true,
      degradedDelivery: false,
    });
    // Email is healthy but unconsented; the consented portal is down.
    expect(
      planChannelCascade({
        consented: new Set<CascadeStep>(['secure_portal']),
        health: { secure_portal: 'down', email_notification: 'healthy' },
        exhausted: none,
      }),
    ).toEqual({ next: 'phone-outreach-task', consentGap: false, degradedDelivery: true });
  });
});

describe('v2 intent identity', () => {
  it('attempt ids are deterministic per intent, rail and ordinal', () => {
    const subject = intent();
    expect(attemptIdFor(subject, 'RAIL-003', 1)).toBe(attemptIdFor(intent(), 'RAIL-003', 1));
    const ids = new Set([
      attemptIdFor(subject, 'RAIL-003', 1),
      attemptIdFor(subject, 'RAIL-003', 2),
      attemptIdFor(subject, 'RAIL-004', 1),
      attemptIdFor(intent({ idempotencyKey: 'intent-2' }), 'RAIL-003', 1),
    ]);
    expect(ids.size).toBe(4);
    for (const ordinal of [0, -1, 1.5])
      expect(() => attemptIdFor(subject, 'RAIL-003', ordinal)).toThrow();
  });

  it('the intent hash covers every immutable field and ignores timestamp spelling', () => {
    const base = intentHash(intent());
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(intentHash(intent({ requestedAt: '2026-09-12T10:00:00-04:00' }))).toBe(base);
    const changes: Partial<SendIntent>[] = [
      { tenantId: 'riverbend-synthetic' },
      { idempotencyKey: 'intent-2' },
      { threadId: 'thread-2' },
      { messageId: 'message-2' },
      { intentSeq: 2 },
      { personRef: null },
      { endpointRef: 'synthetic-phone:two' },
      { channel: 'secure_portal' },
      { purpose: 'marketing' },
      { urgency: 'urgent' },
      { payloadRef: 'payload:two' },
      { templateRef: 'template:other' },
      { templateVersion: 'v2' },
      { owningAddressRef: 'synthetic-number:other' },
      { authorityEpoch: 2 },
      { requestedAt: '2026-09-12T14:00:01Z' },
      { expiresAt: '2026-09-13T14:00:00Z' },
    ];
    const hashes = new Set(changes.map((change) => intentHash(intent(change))));
    expect(hashes.size).toBe(changes.length);
    expect(hashes.has(base)).toBe(false);
  });

  it('landed and cancelled are terminal, and every transition names a known state', () => {
    expect(Object.keys(legalIntentTransitions).sort()).toEqual([...intentStates].sort());
    expect(legalIntentTransitions.landed).toEqual([]);
    expect(legalIntentTransitions.cancelled).toEqual([]);
    for (const targets of Object.values(legalIntentTransitions))
      for (const target of targets) expect(intentStates).toContain(target);
    // A blocked intent can only be cancelled; it can never go on to an attempt.
    expect(legalIntentTransitions.blocked).toEqual(['cancelled']);
  });
});
