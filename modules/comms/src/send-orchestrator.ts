/**
 * Provider-neutral send orchestration with known-not-landed-only failover
 * (WP-044, thread API v2; NFR-1 second rail).
 *
 * Order at every attempt: persisted immutable intent -> fresh attempt-time
 * facts -> preflight (audited, recorded) -> facts and preflight again at the
 * send (the fence) -> exactly one external effect -> correlated attempt record
 * -> receipt/reconciliation. `unknown`/`partial` never fail over blind. Failover
 * keeps thread, message, payload/template version, owning address and authority
 * epoch; a secondary that cannot use the same send-authoritative address, or
 * that shares the primary's upstream, is blocked with visible work. Nothing here
 * emits SLA events: sends, deferrals and failures never satisfy or restart a
 * clock.
 */

import type { ConsentAuditInput } from '@practicehub/consent';

import { preflightAttempt, type PreflightDeps } from './preflight.js';
import type { ThreadV2 } from './thread-v2.js';
import {
  attemptIdFor,
  railContracts,
  type IntentState,
  type PreflightDecision,
  type PreflightDenial,
  type PreflightFacts,
  type ProviderResult,
  type RailId,
  type SendIntent,
  type VisibleWorkKind,
  type VisibleWorkRequest,
} from './v2-contract.js';

export interface RailSendRequest {
  readonly tenantId: string;
  readonly threadId: string;
  readonly messageId: string;
  readonly attemptId: string;
  readonly payloadRef: string;
  readonly templateRef: string;
  readonly templateVersion: string;
  readonly owningAddressRef: string;
  readonly authorityEpoch: number;
  readonly requestedAt: string;
}

export interface SendRail {
  send(request: RailSendRequest): Promise<ProviderResult>;
}

export interface SendPorts {
  /** Idempotent. Returns the persisted state when the intent already exists. */
  persistIntent(
    intent: SendIntent,
  ): Promise<{ readonly created: boolean; readonly state: IntentState }>;
  /** Atomic compare-and-set: prepared|deferred -> attempting. False when another
   * run already holds the intent; that run owns its effects. */
  claimIntent(intent: SendIntent): Promise<boolean>;
  /**
   * The attempts already recorded for this intent on this rail, plus one. Every send gets
   * a fresh attempt id from it, so a retry after a throttled answer is a new attempt (a new
   * provider idempotency key, a new attempt row), never a replay of the throttled one.
   */
  nextAttemptOrdinal(input: {
    readonly intent: SendIntent;
    readonly railId: RailId;
  }): Promise<number>;
  loadFacts(input: {
    readonly intent: SendIntent;
    readonly railId: RailId;
    readonly attemptAt: string;
  }): Promise<PreflightFacts>;
  appendConsentAudit(input: ConsentAuditInput): Promise<void>;
  recordDecision(input: {
    readonly intent: SendIntent;
    readonly railId: RailId;
    readonly attemptId: string;
    readonly decision: PreflightDecision;
  }): Promise<void>;
  recordAttempt(input: {
    readonly intent: SendIntent;
    readonly result: ProviderResult;
    readonly occurredAt: string;
  }): Promise<void>;
  setIntentState(input: {
    readonly intent: SendIntent;
    readonly state: IntentState;
    readonly reason: string;
  }): Promise<void>;
  queueReconciliation(input: {
    readonly intent: SendIntent;
    readonly railId: RailId;
    readonly attemptId: string;
    readonly result: ProviderResult | null;
  }): Promise<void>;
  openVisibleWork(request: VisibleWorkRequest): Promise<void>;
  now(): string;
}

export type RoutedOutcome =
  | 'primary'
  | 'secondary'
  | 'deferred'
  | 'blocked'
  | 'retry'
  | 'reconciliation'
  | 'failed'
  | 'already-persisted';

export interface RoutedSendResult {
  readonly outcome: RoutedOutcome;
  readonly primary: ProviderResult | null;
  readonly secondary: ProviderResult | null;
  readonly denial: PreflightDenial | 'failover-blocked' | null;
  readonly nextOpenAt: string | null;
  readonly retryAfterSeconds: number | null;
}

export class SendAuthorityError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'SendAuthorityError';
  }
}

/**
 * Not-landed statuses that never rotate rails: configuration or contract faults,
 * and a provider/carrier `rejected`, which the retry ladder also treats as
 * permanent. Re-sending a rejection from the same address on another provider is
 * the rail rotation REQ-COMM-015 EX1 forbids. Only `unavailable` fails over.
 */
const nonFailoverStatuses: ReadonlySet<ProviderResult['status']> = new Set([
  'rejected',
  'unauthorized',
  'conflict',
  'malformed',
]);

const denialWork: Readonly<Partial<Record<PreflightDenial, VisibleWorkKind>>> = {
  'expired-before-open': 'quiet-hours-expiry',
  'intent-expired': 'quiet-hours-expiry',
  'invalid-timezone': 'contact-recovery',
  'template-unapproved': 'template-blocked',
  'endpoint-not-verified': 'identity-reverification',
  'baa-ineligible': 'hard-failure',
  'campaign-unregistered': 'hard-failure',
  'address-not-authoritative': 'hard-failure',
  'rail-down': 'degraded-rail',
  'thread-authority-mismatch': 'identity-reverification',
};

function correlated(result: ProviderResult, railId: RailId, attemptId: string): boolean {
  const contract = railContracts[railId];
  return (
    result.synthetic === true &&
    result.railId === railId &&
    result.attemptId === attemptId &&
    result.providerClass === contract.providerClass &&
    result.providerContractVersion === contract.contractVersion &&
    typeof result.effectKey === 'string' &&
    result.effectKey !== '' &&
    (result.effectState === 'landed' ||
      result.effectState === 'not-landed' ||
      result.requiresReconciliation)
  );
}

const terminalOrInFlight: ReadonlySet<IntentState> = new Set([
  'attempting',
  'reconciling',
  'landed',
  'failed',
  'cancelled',
  'blocked',
]);

export async function sendWithFailover(input: {
  readonly deps: PreflightDeps;
  readonly ports: SendPorts;
  readonly thread: ThreadV2;
  readonly intent: SendIntent;
  readonly actorRef: string;
  readonly primary: { readonly railId: RailId; readonly rail: SendRail };
  readonly secondary: { readonly railId: RailId; readonly rail: SendRail } | null;
  readonly autoAckReply?: { readonly inboundReceivedAt: string } | null;
}): Promise<RoutedSendResult> {
  const { ports, intent, thread } = input;
  if (intent.tenantId !== thread.tenantId || intent.threadId !== thread.threadId) {
    throw new SendAuthorityError('intent does not belong to this thread');
  }
  if (input.secondary !== null && input.secondary.railId === input.primary.railId) {
    throw new SendAuthorityError('failover requires a distinct secondary rail');
  }
  const done = (
    outcome: RoutedOutcome,
    extra: Partial<Omit<RoutedSendResult, 'outcome'>> = {},
  ): RoutedSendResult => ({
    outcome,
    primary: extra.primary ?? null,
    secondary: extra.secondary ?? null,
    denial: extra.denial ?? null,
    nextOpenAt: extra.nextOpenAt ?? null,
    retryAfterSeconds: extra.retryAfterSeconds ?? null,
  });

  const persisted = await ports.persistIntent(intent);
  // On a restart that finds `attempting`, this is the attempt that may have been made but
  // never recorded; otherwise it is the next attempt to make.
  const primaryAttemptId = attemptIdFor(
    intent,
    input.primary.railId,
    await ports.nextAttemptOrdinal({ intent, railId: input.primary.railId }),
  );

  const work = async (kind: VisibleWorkKind, reason: string, evidenceRefs: readonly string[]) =>
    ports.openVisibleWork({
      tenantId: intent.tenantId,
      kind,
      idempotencyKey: JSON.stringify([intent.tenantId, intent.idempotencyKey, kind]),
      threadId: intent.threadId,
      subjectRef: intent.personRef,
      reason,
      evidenceRefs,
      risk: intent.urgency === 'urgent' ? 'urgent' : 'elevated',
      openedAt: ports.now(),
      ownerHint: thread.ownerRef,
    });

  if (!persisted.created && terminalOrInFlight.has(persisted.state)) {
    // Restart/replay: the intent already owns its effects; never a second one.
    if (persisted.state === 'attempting') {
      // A run that stopped between its claim and its attempt record may hide a
      // real effect: reconcile by attempt id instead of stranding the intent.
      await ports.queueReconciliation({
        intent,
        railId: input.primary.railId,
        attemptId: primaryAttemptId,
        result: null,
      });
      await work('reconciliation', 'restart found an in-flight attempt', [primaryAttemptId]);
    }
    return done('already-persisted');
  }
  if (!(await ports.claimIntent(intent))) return done('already-persisted');

  const preflight = (railId: RailId, facts: PreflightFacts, attemptAt: string) =>
    preflightAttempt(input.deps, {
      intent,
      thread,
      railId,
      facts,
      attemptAt,
      actorRef: input.actorRef,
      autoAckReply: input.autoAckReply ?? null,
    });

  const decide = async (railId: RailId, attemptId: string) => {
    const attemptAt = ports.now();
    const facts = await ports.loadFacts({ intent, railId, attemptAt });
    const decision = preflight(railId, facts, attemptAt);
    if (decision.consent !== null) await ports.appendConsentAudit(decision.consent.auditInput);
    await ports.recordDecision({ intent, railId, attemptId, decision });
    return { decision, facts };
  };

  /**
   * The send-attempt fence and the one external effect. The allow decision above was
   * audited and recorded, and the ledger may have moved during those writes (a revocation,
   * a STOP, quiet hours closing). The facts are therefore read again and decided again
   * here, and nothing is awaited between that decision and the provider call. A refusal is
   * audited and recorded, and the rail is never called.
   */
  const send = async (
    railId: RailId,
    rail: SendRail,
    attemptId: string,
  ): Promise<ProviderResult | { readonly refused: PreflightDecision } | null> => {
    const fenceAt = ports.now();
    const fenced = preflight(
      railId,
      await ports.loadFacts({ intent, railId, attemptAt: fenceAt }),
      fenceAt,
    );
    if (!fenced.allow) {
      if (fenced.consent !== null) await ports.appendConsentAudit(fenced.consent.auditInput);
      await ports.recordDecision({ intent, railId, attemptId, decision: fenced });
      return { refused: fenced };
    }
    const result = await rail.send({
      tenantId: intent.tenantId,
      threadId: intent.threadId,
      messageId: intent.messageId,
      attemptId,
      payloadRef: intent.payloadRef,
      templateRef: intent.templateRef,
      templateVersion: intent.templateVersion,
      owningAddressRef: intent.owningAddressRef,
      authorityEpoch: intent.authorityEpoch,
      requestedAt: ports.now(),
    });
    if (!correlated(result, railId, attemptId)) {
      // An uncorrelated answer may still hide a real effect: reconcile, never retry.
      await ports.queueReconciliation({ intent, railId, attemptId, result: null });
      await ports.setIntentState({
        intent,
        state: 'reconciling',
        reason: 'uncorrelated provider answer',
      });
      await work('reconciliation', `uncorrelated ${railId} response`, [attemptId]);
      return null;
    }
    await ports.recordAttempt({ intent, result, occurredAt: ports.now() });
    return result;
  };

  const denied = async (decision: PreflightDecision): Promise<RoutedSendResult> => {
    const denial = decision.denial ?? 'thread-authority-mismatch';
    if (denial === 'quiet-hours-deferred') {
      await ports.setIntentState({ intent, state: 'deferred', reason: denial });
      return done('deferred', { denial, nextOpenAt: decision.window?.nextOpenAt ?? null });
    }
    await ports.setIntentState({ intent, state: 'blocked', reason: denial });
    const kind =
      denial === 'consent-denied' || denial === 'suppressed'
        ? intent.purpose === 'marketing'
          ? null
          : 'consent-gap-outreach'
        : (denialWork[denial] ?? 'hard-failure');
    if (kind !== null) {
      await work(kind, denial, decision.suppression?.directiveIds ?? []);
    }
    return done('blocked', { denial });
  };

  // Primary attempt.
  const first = await decide(input.primary.railId, primaryAttemptId);
  let primary: ProviderResult | null = null;
  let failoverReason: string;
  if (!first.decision.allow) {
    // Only an unavailable primary rail may route to the secondary before any
    // effect; eligibility failures (BAA, registration, address) never rotate.
    if (first.decision.denial !== 'rail-down' || input.secondary === null) {
      return denied(first.decision);
    }
    failoverReason = 'primary rail down before any effect';
  } else {
    const sent = await send(input.primary.railId, input.primary.rail, primaryAttemptId);
    if (sent === null) return done('reconciliation');
    if ('refused' in sent) {
      // The rail went down between the decision and the send. No effect was made, so this
      // routes like a rail that was already down at the decision. Any other refusal at the
      // fence (consent, suppression, quiet hours, eligibility) never rotates rails.
      if (sent.refused.denial !== 'rail-down' || input.secondary === null) {
        return denied(sent.refused);
      }
      failoverReason = 'primary rail down before any effect';
    } else {
      primary = sent;
      if (primary.effectState === 'landed') {
        await ports.setIntentState({
          intent,
          state: 'landed',
          reason: `landed on ${primary.railId}`,
        });
        return done('primary', { primary });
      }
      if (primary.effectState === 'unknown' || primary.effectState === 'partial') {
        await ports.queueReconciliation({
          intent,
          railId: primary.railId,
          attemptId: primaryAttemptId,
          result: primary,
        });
        await ports.setIntentState({ intent, state: 'reconciling', reason: primary.effectState });
        return done('reconciliation', { primary });
      }
      if (primary.status === 'throttled') {
        await ports.setIntentState({ intent, state: 'deferred', reason: 'throttled' });
        return done('retry', { primary, retryAfterSeconds: primary.retryAfterSeconds });
      }
      if (nonFailoverStatuses.has(primary.status) || input.secondary === null) {
        await ports.setIntentState({ intent, state: 'failed', reason: primary.status });
        await work('hard-failure', `primary ${primary.status}`, [primary.effectKey]);
        return done('failed', { primary });
      }
      failoverReason = `primary known not-landed (${primary.status})`;
    }
  }

  // Failover: a fresh preflight on the secondary at its own attempt instant.
  const secondaryRail = input.secondary;
  if (secondaryRail === null) return done('failed', { primary });
  const secondaryAttemptId = attemptIdFor(
    intent,
    secondaryRail.railId,
    await ports.nextAttemptOrdinal({ intent, railId: secondaryRail.railId }),
  );
  const second = await decide(secondaryRail.railId, secondaryAttemptId);
  const primaryUpstream = first.facts.rails.find(
    (candidate) => candidate.railId === input.primary.railId,
  )?.upstreamRef;
  const secondaryUpstream = second.facts.rails.find(
    (candidate) => candidate.railId === secondaryRail.railId,
  )?.upstreamRef;
  if (primaryUpstream !== undefined && primaryUpstream === secondaryUpstream) {
    await ports.setIntentState({ intent, state: 'blocked', reason: 'shared upstream' });
    await work('failover-blocked', 'secondary shares the degraded upstream', [failoverReason]);
    return done('blocked', { primary, denial: 'failover-blocked' });
  }
  if (!second.decision.allow) {
    if (second.decision.denial === 'address-not-authoritative') {
      // A new number must never masquerade as thread continuity.
      await ports.setIntentState({ intent, state: 'blocked', reason: 'address-not-authoritative' });
      await work('failover-blocked', 'secondary cannot use the owning address', [failoverReason]);
      return done('blocked', { primary, denial: 'failover-blocked' });
    }
    const result = await denied(second.decision);
    return { ...result, primary };
  }
  const secondSent = await send(secondaryRail.railId, secondaryRail.rail, secondaryAttemptId);
  if (secondSent === null) return done('reconciliation', { primary });
  if ('refused' in secondSent) {
    const result = await denied(secondSent.refused);
    return { ...result, primary };
  }
  const secondary = secondSent;
  if (secondary.effectState === 'landed') {
    await ports.setIntentState({
      intent,
      state: 'landed',
      reason: `landed on ${secondary.railId}`,
    });
    return done('secondary', { primary, secondary });
  }
  if (secondary.effectState === 'unknown' || secondary.effectState === 'partial') {
    await ports.queueReconciliation({
      intent,
      railId: secondary.railId,
      attemptId: secondaryAttemptId,
      result: secondary,
    });
    await ports.setIntentState({ intent, state: 'reconciling', reason: secondary.effectState });
    return done('reconciliation', { primary, secondary });
  }
  if (secondary.status === 'throttled') {
    await ports.setIntentState({ intent, state: 'deferred', reason: 'secondary throttled' });
    return done('retry', { primary, secondary, retryAfterSeconds: secondary.retryAfterSeconds });
  }
  await ports.setIntentState({ intent, state: 'failed', reason: `secondary ${secondary.status}` });
  await work('hard-failure', 'both rails known not-landed', [
    ...(primary !== null ? [primary.effectKey] : []),
    secondary.effectKey,
  ]);
  return done('failed', { primary, secondary });
}
