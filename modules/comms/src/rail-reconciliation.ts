/**
 * Provider-neutral receipt, retry and recovery folds (WP-044, thread API v2).
 *
 * The application owns attempt and delivery truth: receipts are folded onto the
 * exact attempt effect they correlate to, never trusted across rails, and never
 * allowed to regress a delivered effect. `unknown`/`partial` results always
 * reconcile rather than retry or fail over blind. Nothing here emits WorkItem or
 * SLA events: recovery and retries never restart, satisfy or pause a clock.
 */

import type {
  EffectState,
  IntentState,
  ProviderReceipt,
  ProviderResult,
  RailId,
  SendIntent,
} from './v2-contract.js';

export class ReconciliationError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'ReconciliationError';
  }
}

export type AttemptDelivery = 'unknown' | 'accepted' | 'delivered' | 'failed';

export interface AttemptRecord {
  readonly tenantId: string;
  readonly idempotencyKey: string;
  readonly attemptId: string;
  readonly railId: RailId;
  readonly result: ProviderResult;
  readonly occurredAt: string;
}

export interface AttemptView {
  readonly attemptId: string;
  readonly railId: RailId;
  readonly effectState: EffectState;
  readonly delivery: AttemptDelivery;
  readonly stopReceived: boolean;
  readonly bounced: boolean;
  readonly complained: boolean;
  /** A failure receipt arrived after a delivered one: evidence conflicts. */
  readonly contradiction: boolean;
  readonly receiptEventKeys: readonly string[];
  readonly requiresReconciliation: boolean;
}

function instant(value: string, label: string): number {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new ReconciliationError(`${label} is not a valid instant`);
  return ms;
}

function receiptOrder(left: ProviderReceipt, right: ProviderReceipt): number {
  const byTime = instant(left.observedAt, 'observedAt') - instant(right.observedAt, 'observedAt');
  if (byTime !== 0) return byTime;
  const bySeq = (left.providerSeq ?? -1) - (right.providerSeq ?? -1);
  if (bySeq !== 0) return bySeq;
  return left.receiptEventKey < right.receiptEventKey ? -1 : 1;
}

function sameReceipt(left: ProviderReceipt, right: ProviderReceipt): boolean {
  return (
    left.tenantId === right.tenantId &&
    left.railId === right.railId &&
    left.attemptId === right.attemptId &&
    left.effectKey === right.effectKey &&
    left.outcome === right.outcome &&
    instant(left.observedAt, 'observedAt') === instant(right.observedAt, 'observedAt') &&
    left.providerSeq === right.providerSeq
  );
}

function initialDelivery(effectState: EffectState): AttemptDelivery {
  if (effectState === 'landed') return 'accepted';
  if (effectState === 'not-landed') return 'failed';
  return 'unknown';
}

/**
 * Folds receipts onto one attempt. Duplicate deliveries of the same receipt are
 * idempotent; a reused receipt key with a different payload is refused.
 * Out-of-order receipts converge on the same view regardless of arrival order.
 */
export function foldAttemptReceipts(
  attempt: AttemptRecord,
  receipts: readonly ProviderReceipt[],
): AttemptView {
  if (attempt.result.attemptId !== attempt.attemptId || attempt.result.railId !== attempt.railId) {
    throw new ReconciliationError('attempt result does not correlate to its attempt');
  }
  const attemptAt = instant(attempt.occurredAt, 'occurredAt');
  const unique = new Map<string, ProviderReceipt>();
  for (const receipt of receipts) {
    if (
      receipt.synthetic !== true ||
      receipt.tenantId !== attempt.tenantId ||
      receipt.railId !== attempt.railId ||
      receipt.attemptId !== attempt.attemptId ||
      receipt.effectKey !== attempt.result.effectKey
    ) {
      throw new ReconciliationError('receipt does not correlate to the attempt effect');
    }
    if (instant(receipt.observedAt, 'observedAt') < attemptAt) {
      throw new ReconciliationError('receipt predates its attempt');
    }
    const prior = unique.get(receipt.receiptEventKey);
    if (prior !== undefined && !sameReceipt(prior, receipt)) {
      throw new ReconciliationError('duplicate receipt key changed its payload');
    }
    unique.set(receipt.receiptEventKey, receipt);
  }

  let effectState = attempt.result.effectState;
  let delivery = initialDelivery(effectState);
  let stopReceived = false;
  let bounced = false;
  let complained = false;
  let contradiction = false;
  const ordered = [...unique.values()].sort(receiptOrder);
  for (const receipt of ordered) {
    switch (receipt.outcome) {
      case 'delivered':
        effectState = 'landed';
        delivery = 'delivered';
        break;
      case 'failed':
      case 'undeliverable':
      case 'bounced':
        if (receipt.outcome === 'bounced') bounced = true;
        if (delivery === 'delivered') {
          contradiction = true;
        } else {
          effectState = 'not-landed';
          delivery = 'failed';
        }
        break;
      case 'complained':
        complained = true;
        break;
      case 'stop':
        stopReceived = true;
        break;
    }
  }
  return {
    attemptId: attempt.attemptId,
    railId: attempt.railId,
    effectState,
    delivery,
    stopReceived,
    bounced,
    complained,
    contradiction,
    receiptEventKeys: ordered.map((receipt) => receipt.receiptEventKey),
    requiresReconciliation: effectState === 'unknown' || effectState === 'partial' || contradiction,
  };
}

export interface IntentView {
  readonly state: IntentState;
  readonly attempts: readonly AttemptView[];
  readonly landedAttemptIds: readonly string[];
  /** Planned-but-unsent attempts that must be cancelled in the same unit of work. */
  readonly cancelAttemptIds: readonly string[];
  /** More than one attempt landed: contradictory duplicate outreach to reconcile. */
  readonly duplicateOutreach: boolean;
  readonly requiresReconciliation: boolean;
}

/**
 * The intent-level view over every attempt and receipt. A late delivered
 * receipt for any attempt lands the intent and cancels every unsent fallback
 * attempt atomically (REQ-COMM-006 AC3, REQ-COMM-039 AC4).
 */
export function reconcileIntent(input: {
  readonly intent: SendIntent;
  readonly attempts: readonly AttemptRecord[];
  readonly receipts: readonly ProviderReceipt[];
  readonly plannedUnsentAttemptIds: readonly string[];
  readonly cancelled: boolean;
}): IntentView {
  const byAttempt = new Map<string, ProviderReceipt[]>();
  for (const attempt of input.attempts) {
    if (
      attempt.tenantId !== input.intent.tenantId ||
      attempt.idempotencyKey !== input.intent.idempotencyKey
    ) {
      throw new ReconciliationError('attempt does not belong to the intent');
    }
    if (byAttempt.has(attempt.attemptId)) {
      throw new ReconciliationError('attempt recorded twice');
    }
    byAttempt.set(attempt.attemptId, []);
  }
  for (const receipt of input.receipts) {
    const bucket = byAttempt.get(receipt.attemptId);
    if (bucket === undefined) throw new ReconciliationError('receipt names an unknown attempt');
    bucket.push(receipt);
  }
  const views = input.attempts.map((attempt) =>
    foldAttemptReceipts(attempt, byAttempt.get(attempt.attemptId) ?? []),
  );
  const landed = views.filter((view) => view.effectState === 'landed');
  const unresolved = views.some((view) => view.requiresReconciliation);
  const duplicateOutreach = landed.length > 1;
  let state: IntentState;
  if (landed.length > 0) state = 'landed';
  else if (unresolved) state = 'reconciling';
  else if (input.cancelled) state = 'cancelled';
  else if (views.length > 0) state = 'failed';
  else state = 'prepared';
  const known = new Set(byAttempt.keys());
  for (const planned of input.plannedUnsentAttemptIds) {
    if (known.has(planned)) {
      throw new ReconciliationError('a planned-unsent attempt already has a recorded effect');
    }
  }
  return {
    state,
    attempts: views,
    landedAttemptIds: landed.map((view) => view.attemptId),
    cancelAttemptIds:
      state === 'landed' || state === 'cancelled' ? input.plannedUnsentAttemptIds : [],
    duplicateOutreach,
    requiresReconciliation: unresolved || duplicateOutreach,
  };
}

export interface RetryPolicy {
  readonly maxAttempts: number;
  readonly baseSeconds: number;
  readonly capSeconds: number;
}

export type RetryDecision =
  | { readonly action: 'none' }
  | { readonly action: 'reconcile' }
  | { readonly action: 'retry'; readonly ordinal: number; readonly notBefore: string }
  | {
      readonly action: 'hard-failure';
      readonly reason: 'attempts-exhausted' | 'permanent-failure' | 'intent-expired';
    };

const permanentStatuses: ReadonlySet<ProviderResult['status']> = new Set([
  'rejected',
  'unauthorized',
  'conflict',
  'malformed',
]);

/**
 * The bounded retry ladder for one rail (REQ-COMM-006 AC1, REQ-COMM-039 AC2/EX3,
 * REQ-COMM-043 EX2). Retries reuse the intent's idempotency key (a new ordinal
 * only names the attempt), back off exponentially up to a cap, and always honour
 * a provider's retry-after hint. Exhaustion is a hard failure for a named owner,
 * never an indefinite loop.
 */
export function nextRetry(input: {
  readonly policy: RetryPolicy;
  readonly history: readonly ProviderResult[];
  readonly lastAttemptAt: string;
  readonly expiresAt: string | null;
}): RetryDecision {
  const { policy, history } = input;
  if (
    !Number.isSafeInteger(policy.maxAttempts) ||
    policy.maxAttempts < 1 ||
    !(policy.baseSeconds > 0) ||
    !(policy.capSeconds >= policy.baseSeconds)
  ) {
    throw new ReconciliationError('retry policy is invalid');
  }
  const last = history[history.length - 1];
  if (last === undefined) throw new ReconciliationError('retry requires a prior attempt');
  if (last.effectState === 'landed') return { action: 'none' };
  if (last.effectState === 'unknown' || last.effectState === 'partial') {
    return { action: 'reconcile' };
  }
  if (permanentStatuses.has(last.status)) {
    return { action: 'hard-failure', reason: 'permanent-failure' };
  }
  if (history.length >= policy.maxAttempts) {
    return { action: 'hard-failure', reason: 'attempts-exhausted' };
  }
  const backoff = Math.min(policy.capSeconds, policy.baseSeconds * 2 ** (history.length - 1));
  const delaySeconds = Math.max(backoff, last.retryAfterSeconds ?? 0);
  const notBeforeMs = instant(input.lastAttemptAt, 'lastAttemptAt') + delaySeconds * 1000;
  if (input.expiresAt !== null && instant(input.expiresAt, 'expiresAt') <= notBeforeMs) {
    return { action: 'hard-failure', reason: 'intent-expired' };
  }
  return {
    action: 'retry',
    ordinal: history.length + 1,
    notBefore: new Date(notBeforeMs).toISOString(),
  };
}

export type RailHealth = 'healthy' | 'degraded' | 'down';

export interface QueuedIntent {
  readonly intent: SendIntent;
  readonly view: IntentView;
}

export type FlushSkipReason = 'already-landed' | 'cancelled' | 'expired' | 'suppressed';

/**
 * Recovery after an outage (REQ-COMM-039 AC1/AC4, REQ-COMM-036 AC3): nothing
 * flushes until health is positively restored; the durable queue flushes in
 * original intent order; already-landed, cancelled, expired and suppressed
 * intents are skipped with evidence. Every flushed intent is still preflighted
 * again at attempt time by the orchestrator.
 */
export function planRecoveryFlush(input: {
  readonly queue: readonly QueuedIntent[];
  readonly railHealth: RailHealth;
  readonly now: string;
  readonly isSuppressed: (intent: SendIntent) => boolean;
}): {
  readonly held: boolean;
  readonly flush: readonly SendIntent[];
  readonly skipped: readonly { readonly intent: SendIntent; readonly reason: FlushSkipReason }[];
} {
  const seen = new Set<string>();
  for (const { intent } of input.queue) {
    const key = JSON.stringify([intent.tenantId, intent.intentSeq]);
    if (seen.has(key)) throw new ReconciliationError('intent sequence is not unique');
    seen.add(key);
  }
  if (input.railHealth !== 'healthy') return { held: true, flush: [], skipped: [] };
  const now = instant(input.now, 'now');
  const ordered = [...input.queue].sort(
    (left, right) =>
      left.intent.intentSeq - right.intent.intentSeq ||
      (left.intent.idempotencyKey < right.intent.idempotencyKey ? -1 : 1),
  );
  const flush: SendIntent[] = [];
  const skipped: { readonly intent: SendIntent; readonly reason: FlushSkipReason }[] = [];
  for (const { intent, view } of ordered) {
    if (view.state === 'landed') skipped.push({ intent, reason: 'already-landed' });
    else if (view.state === 'cancelled') skipped.push({ intent, reason: 'cancelled' });
    else if (intent.expiresAt !== null && instant(intent.expiresAt, 'expiresAt') <= now) {
      skipped.push({ intent, reason: 'expired' });
    } else if (input.isSuppressed(intent)) skipped.push({ intent, reason: 'suppressed' });
    else flush.push(intent);
  }
  return { held: false, flush, skipped };
}

export type CascadeStep = 'voice-callback-task' | 'secure_portal' | 'email_notification';
export const cascadeOrder: readonly CascadeStep[] = [
  'voice-callback-task',
  'secure_portal',
  'email_notification',
];

export type CascadeDecision =
  | { readonly next: CascadeStep }
  | {
      readonly next: 'phone-outreach-task';
      readonly consentGap: boolean;
      readonly degradedDelivery: boolean;
    };

/**
 * The fallback cascade when SMS stays down past its hold window (REQ-COMM-039
 * AC3/EX1/EX2): the next permitted channel in order, each only with its own
 * current consent and a healthy rail; never a forced send on an unconsented
 * channel. With no consented channel the result records the consent gap; with
 * consented channels all unavailable the message stays queued and delivery is
 * reported degraded. Either way a named human outreach task follows.
 */
export function planChannelCascade(input: {
  readonly consented: ReadonlySet<CascadeStep>;
  readonly health: Readonly<Record<'secure_portal' | 'email_notification', RailHealth>>;
  readonly exhausted: ReadonlySet<CascadeStep>;
}): CascadeDecision {
  let anyConsented = false;
  for (const step of cascadeOrder) {
    if (!input.consented.has(step)) continue;
    anyConsented = true;
    if (input.exhausted.has(step)) continue;
    if (step !== 'voice-callback-task' && input.health[step] !== 'healthy') continue;
    return { next: step };
  }
  return { next: 'phone-outreach-task', consentGap: !anyConsented, degradedDelivery: anyConsented };
}
