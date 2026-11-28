import { describe, expect, it } from 'vitest';

import {
  foldAttemptReceipts,
  nextRetry,
  planChannelCascade,
  planRecoveryFlush,
  reconcileIntent,
  type AttemptRecord,
  type IntentView,
} from './rail-reconciliation.js';
import type { ProviderReceipt, ProviderResult, RailId, SendIntent } from './v2-contract.js';

const tenantId = 'northwind-synthetic';

function intent(seq = 1, overrides: Partial<SendIntent> = {}): SendIntent {
  return {
    tenantId,
    threadId: 'thread-william-001',
    messageId: `message-${seq}`,
    intentSeq: seq,
    idempotencyKey: `intent-${seq}`,
    personRef: 'person-william-001',
    endpointRef: 'synthetic-phone:william',
    channel: 'sms',
    purpose: 'treatment',
    urgency: 'routine',
    payloadRef: `payload:${seq}`,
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
  railId: RailId,
  attemptId: string,
  effectState: ProviderResult['effectState'],
  status: ProviderResult['status'] = effectState === 'landed'
    ? 'accepted'
    : effectState === 'not-landed'
      ? 'unavailable'
      : 'uncertain',
  retryAfterSeconds: number | null = null,
): ProviderResult {
  return {
    providerClass: railId === 'RAIL-004' ? 'telnyx-class' : 'twilio-class',
    providerContractVersion:
      railId === 'RAIL-004' ? 'telnyx-class-sim-contract-v1' : 'cpaas-api-v1',
    railId,
    attemptId,
    effectKey: `effect:${attemptId}`,
    receiptRef: null,
    status,
    effectState,
    requiresReconciliation: effectState === 'unknown' || effectState === 'partial',
    retryAfterSeconds,
    synthetic: true,
  };
}

function attempt(
  railId: RailId,
  attemptId: string,
  effectState: ProviderResult['effectState'],
  owner: SendIntent = intent(),
): AttemptRecord {
  return {
    tenantId: owner.tenantId,
    idempotencyKey: owner.idempotencyKey,
    attemptId,
    railId,
    result: result(railId, attemptId, effectState),
    occurredAt: '2026-09-12T14:00:00Z',
  };
}

function receipt(
  target: AttemptRecord,
  key: string,
  outcome: ProviderReceipt['outcome'],
  observedAt: string,
  providerSeq: number | null = null,
): ProviderReceipt {
  return {
    tenantId: target.tenantId,
    railId: target.railId,
    receiptEventKey: key,
    attemptId: target.attemptId,
    effectKey: target.result.effectKey,
    outcome,
    observedAt,
    providerSeq,
    synthetic: true,
  };
}

describe('receipt folding', () => {
  it('REQ-COMM-006 AC3: a late delivered receipt converges an unknown attempt to landed', () => {
    const primary = attempt('RAIL-003', 'a-1', 'unknown');
    const view = foldAttemptReceipts(primary, [
      receipt(primary, 'r-1', 'delivered', '2026-09-12T15:00:00Z'),
    ]);
    expect(view).toMatchObject({
      effectState: 'landed',
      delivery: 'delivered',
      requiresReconciliation: false,
    });
  });

  it('REQ-COMM-006 EX1: carrier acceptance alone is accepted, not delivered', () => {
    const view = foldAttemptReceipts(attempt('RAIL-003', 'a-1', 'landed'), []);
    expect(view.delivery).toBe('accepted');
  });

  it('keeps duplicate receipts idempotent and refuses a reused key with a changed payload', () => {
    const primary = attempt('RAIL-003', 'a-1', 'unknown');
    const once = receipt(primary, 'r-1', 'delivered', '2026-09-12T15:00:00Z');
    expect(foldAttemptReceipts(primary, [once, once]).receiptEventKeys).toEqual(['r-1']);
    expect(() => foldAttemptReceipts(primary, [once, { ...once, outcome: 'failed' }])).toThrow(
      /changed its payload/,
    );
  });

  it('converges out-of-order receipts to the same view and never regresses delivered', () => {
    const primary = attempt('RAIL-003', 'a-1', 'unknown');
    const delivered = receipt(primary, 'r-2', 'delivered', '2026-09-12T15:05:00Z');
    const failed = receipt(primary, 'r-1', 'failed', '2026-09-12T15:00:00Z');
    const lateFailure = receipt(primary, 'r-3', 'failed', '2026-09-12T15:10:00Z');
    expect(foldAttemptReceipts(primary, [delivered, failed])).toEqual(
      foldAttemptReceipts(primary, [failed, delivered]),
    );
    const contradicted = foldAttemptReceipts(primary, [delivered, lateFailure]);
    expect(contradicted).toMatchObject({
      effectState: 'landed',
      delivery: 'delivered',
      contradiction: true,
      requiresReconciliation: true,
    });
  });

  it('refuses receipts that correlate to another attempt, rail, tenant or predate the attempt', () => {
    const primary = attempt('RAIL-003', 'a-1', 'unknown');
    const good = receipt(primary, 'r-1', 'delivered', '2026-09-12T15:00:00Z');
    for (const bad of [
      { ...good, attemptId: 'a-2' },
      { ...good, railId: 'RAIL-004' as const },
      { ...good, tenantId: 'riverbend-synthetic' },
      { ...good, effectKey: 'effect:other' },
    ]) {
      expect(() => foldAttemptReceipts(primary, [bad])).toThrow(/correlate/);
    }
    expect(() =>
      foldAttemptReceipts(primary, [{ ...good, observedAt: '2026-09-12T13:00:00Z' }]),
    ).toThrow(/predates/);
  });

  it('records STOP, bounce and complaint receipts as suppression evidence', () => {
    const email = attempt('RAIL-009', 'e-1', 'landed');
    const view = foldAttemptReceipts(email, [
      receipt(email, 'r-1', 'bounced', '2026-09-12T15:00:00Z'),
      receipt(email, 'r-2', 'complained', '2026-09-12T16:00:00Z'),
      receipt(email, 'r-3', 'stop', '2026-09-12T16:30:00Z'),
    ]);
    expect(view).toMatchObject({
      bounced: true,
      complained: true,
      stopReceived: true,
      effectState: 'not-landed',
    });
  });
});

describe('intent reconciliation', () => {
  it('REQ-COMM-039 AC4: a late primary delivery lands the intent and cancels unsent fallback', () => {
    const primary = attempt('RAIL-003', 'a-1', 'unknown');
    const view = reconcileIntent({
      intent: intent(),
      attempts: [primary],
      receipts: [receipt(primary, 'r-1', 'delivered', '2026-09-12T15:00:00Z')],
      plannedUnsentAttemptIds: ['b-1'],
      cancelled: false,
    });
    expect(view).toMatchObject({ state: 'landed', cancelAttemptIds: ['b-1'] });
  });

  it('REQ-COMM-006 AC3: two landed attempts are contradictory duplicate outreach to reconcile', () => {
    const view = reconcileIntent({
      intent: intent(),
      attempts: [attempt('RAIL-003', 'a-1', 'landed'), attempt('RAIL-004', 'b-1', 'landed')],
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

  it('keeps an unresolved attempt reconciling and never cancels fallback on it', () => {
    const view = reconcileIntent({
      intent: intent(),
      attempts: [attempt('RAIL-003', 'a-1', 'partial')],
      receipts: [],
      plannedUnsentAttemptIds: ['b-1'],
      cancelled: false,
    });
    expect(view).toMatchObject({ state: 'reconciling', cancelAttemptIds: [] });
  });

  it('refuses attempts from another intent and receipts for unknown attempts', () => {
    const foreign = attempt('RAIL-003', 'a-1', 'landed', intent(2));
    expect(() =>
      reconcileIntent({
        intent: intent(),
        attempts: [foreign],
        receipts: [],
        plannedUnsentAttemptIds: [],
        cancelled: false,
      }),
    ).toThrow(/belong/);
    const own = attempt('RAIL-003', 'a-1', 'unknown');
    expect(() =>
      reconcileIntent({
        intent: intent(),
        attempts: [own],
        receipts: [{ ...receipt(own, 'r-1', 'delivered', '2026-09-12T15:00:00Z'), attemptId: 'x' }],
        plannedUnsentAttemptIds: [],
        cancelled: false,
      }),
    ).toThrow(/unknown attempt/);
  });

  it('reports failed only when every recorded attempt is known not-landed', () => {
    const view = reconcileIntent({
      intent: intent(),
      attempts: [
        attempt('RAIL-003', 'a-1', 'not-landed'),
        attempt('RAIL-004', 'b-1', 'not-landed'),
      ],
      receipts: [],
      plannedUnsentAttemptIds: [],
      cancelled: false,
    });
    expect(view.state).toBe('failed');
  });
});

describe('retry ladder', () => {
  const policy = { maxAttempts: 3, baseSeconds: 30, capSeconds: 120 };
  const at = '2026-09-12T14:00:00.000Z';

  it('REQ-COMM-006 AC1 / REQ-COMM-039 AC2: backs off exponentially under one idempotency key', () => {
    expect(
      nextRetry({
        policy,
        history: [result('RAIL-003', 'a-1', 'not-landed')],
        lastAttemptAt: at,
        expiresAt: null,
      }),
    ).toEqual({ action: 'retry', ordinal: 2, notBefore: '2026-09-12T14:00:30.000Z' });
    expect(
      nextRetry({
        policy,
        history: [result('RAIL-003', 'a-1', 'not-landed'), result('RAIL-003', 'a-2', 'not-landed')],
        lastAttemptAt: at,
        expiresAt: null,
      }),
    ).toEqual({ action: 'retry', ordinal: 3, notBefore: '2026-09-12T14:01:00.000Z' });
  });

  it('REQ-COMM-043 EX2: honours a provider throttle hint instead of retrying into it', () => {
    expect(
      nextRetry({
        policy,
        history: [result('RAIL-003', 'a-1', 'not-landed', 'throttled', 600)],
        lastAttemptAt: at,
        expiresAt: null,
      }),
    ).toEqual({ action: 'retry', ordinal: 2, notBefore: '2026-09-12T14:10:00.000Z' });
  });

  it('REQ-COMM-039 EX3: exhausting the ladder is a hard failure, never a loop', () => {
    const history = [1, 2, 3].map((n) => result('RAIL-003', `a-${n}`, 'not-landed'));
    expect(nextRetry({ policy, history, lastAttemptAt: at, expiresAt: null })).toEqual({
      action: 'hard-failure',
      reason: 'attempts-exhausted',
    });
  });

  it('never retries an unknown or partial effect blind, and stops on permanent failure', () => {
    for (const state of ['unknown', 'partial'] as const) {
      expect(
        nextRetry({
          policy,
          history: [result('RAIL-003', 'a-1', state)],
          lastAttemptAt: at,
          expiresAt: null,
        }),
      ).toEqual({ action: 'reconcile' });
    }
    expect(
      nextRetry({
        policy,
        history: [result('RAIL-003', 'a-1', 'not-landed', 'rejected')],
        lastAttemptAt: at,
        expiresAt: null,
      }),
    ).toEqual({ action: 'hard-failure', reason: 'permanent-failure' });
  });

  it('REQ-COMM-014 EX1: a retry that would land after expiry is a hard failure, not stale content', () => {
    expect(
      nextRetry({
        policy,
        history: [result('RAIL-003', 'a-1', 'not-landed')],
        lastAttemptAt: at,
        expiresAt: '2026-09-12T14:00:30.000Z',
      }),
    ).toEqual({ action: 'hard-failure', reason: 'intent-expired' });
  });
});

describe('outage recovery flush', () => {
  const view = (state: IntentView['state']): IntentView => ({
    state,
    attempts: [],
    landedAttemptIds: [],
    cancelAttemptIds: [],
    duplicateOutreach: false,
    requiresReconciliation: false,
  });

  it('REQ-COMM-039 AC1: holds the durable queue until health is positively restored', () => {
    for (const railHealth of ['down', 'degraded'] as const) {
      expect(
        planRecoveryFlush({
          queue: [{ intent: intent(1), view: view('prepared') }],
          railHealth,
          now: '2026-09-12T15:00:00Z',
          isSuppressed: () => false,
        }),
      ).toEqual({ held: true, flush: [], skipped: [] });
    }
  });

  it('REQ-COMM-039 AC4: flushes in original order and skips landed, cancelled, expired and suppressed', () => {
    const plan = planRecoveryFlush({
      queue: [
        { intent: intent(5), view: view('prepared') },
        { intent: intent(2), view: view('landed') },
        { intent: intent(4, { expiresAt: '2026-09-12T14:30:00Z' }), view: view('prepared') },
        { intent: intent(1), view: view('prepared') },
        { intent: intent(3), view: view('cancelled') },
        { intent: intent(6), view: view('prepared') },
      ],
      railHealth: 'healthy',
      now: '2026-09-12T15:00:00Z',
      isSuppressed: (candidate) => candidate.intentSeq === 6,
    });
    expect(plan.flush.map((entry) => entry.intentSeq)).toEqual([1, 5]);
    expect(plan.skipped.map((entry) => [entry.intent.intentSeq, entry.reason])).toEqual([
      [2, 'already-landed'],
      [3, 'cancelled'],
      [4, 'expired'],
      [6, 'suppressed'],
    ]);
  });

  it('refuses an ambiguous queue with a repeated intent sequence', () => {
    expect(() =>
      planRecoveryFlush({
        queue: [
          { intent: intent(1), view: view('prepared') },
          { intent: intent(1, { idempotencyKey: 'other' }), view: view('prepared') },
        ],
        railHealth: 'healthy',
        now: '2026-09-12T15:00:00Z',
        isSuppressed: () => false,
      }),
    ).toThrow(/not unique/);
  });
});

describe('fallback channel cascade', () => {
  const healthy = { secure_portal: 'healthy', email_notification: 'healthy' } as const;

  it('REQ-COMM-039 AC3: cascades in order over consented, healthy channels only', () => {
    expect(
      planChannelCascade({
        consented: new Set(['secure_portal', 'email_notification']),
        health: healthy,
        exhausted: new Set(),
      }),
    ).toEqual({ next: 'secure_portal' });
    expect(
      planChannelCascade({
        consented: new Set(['voice-callback-task', 'email_notification']),
        health: healthy,
        exhausted: new Set(['voice-callback-task']),
      }),
    ).toEqual({ next: 'email_notification' });
  });

  it('REQ-COMM-039 EX1: consented fallbacks all unavailable stay queued with a manual task', () => {
    expect(
      planChannelCascade({
        consented: new Set(['email_notification']),
        health: { secure_portal: 'healthy', email_notification: 'down' },
        exhausted: new Set(),
      }),
    ).toEqual({ next: 'phone-outreach-task', consentGap: false, degradedDelivery: true });
  });

  it('REQ-COMM-039 EX2: no fallback consent never force-sends and records the consent gap', () => {
    expect(
      planChannelCascade({ consented: new Set(), health: healthy, exhausted: new Set() }),
    ).toEqual({ next: 'phone-outreach-task', consentGap: true, degradedDelivery: false });
  });
});
