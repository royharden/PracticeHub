import {
  canSend,
  canonicalConsentScopeKey,
  type CanSendInput,
  type ConsentAuditInput,
  type ConsentDecision,
  type ConsentPurpose,
  type ConsentStateRow,
} from '@practicehub/consent';
import { holdingReplyEvents, type ContextPackage, type WorkItemEvent } from '@practicehub/events';

import { tenantScopedKey, type DeliveryState, type Thread } from './thread.js';

export interface MessageSendRequest {
  readonly tenantId: string;
  readonly threadId: string;
  readonly messageId: string;
  readonly payloadRef: string;
  readonly channel: 'sms';
  readonly requestedAt: string;
}

export interface MessageSendResult {
  readonly status:
    | 'accepted'
    | 'deduplicated'
    | 'uncertain'
    | 'rejected'
    | 'throttled'
    | 'unauthorized'
    | 'conflict'
    | 'unavailable'
    | 'malformed';
  readonly effectKey: string;
  readonly receiptRef: string | null;
  readonly requiresReconciliation: boolean;
  readonly deliveryState: DeliveryState;
  readonly retryAfterSeconds?: number | null;
  readonly synthetic: true;
}

export interface CpaasPort {
  sendMessage(request: MessageSendRequest): Promise<MessageSendResult>;
}

export interface ConsentAttemptScope {
  readonly tenantId: string;
  readonly personRef: string;
  readonly channel: 'sms';
  readonly purpose: ConsentPurpose;
  /** The attempt instant from `now()`, never the request's `occurredAt`. A ledger binding
   * should return the current row; one that reads point-in-time must read at this instant. */
  readonly asOf: string;
}

export interface AccountableMessagePorts {
  readonly cpaas: CpaasPort;
  appendConsentAudit(input: ConsentAuditInput): Promise<void>;
  /**
   * The current folded communication-scope consent for exactly this tenant, person, channel
   * and purpose, read from the ledger at the send attempt (never the caller's snapshot).
   * Returns null when nothing is on record, which denies. Required: a caller cannot opt out
   * of the fence.
   */
  readConsentAtAttempt(scope: ConsentAttemptScope): Promise<ConsentStateRow | null>;
  /**
   * The clock at the send attempt. The request's `occurredAt` is fixed when the request is
   * built and can be older than a revocation or an expiry that is already in force when the
   * provider is about to be called. Required.
   */
  now(): string;
  appendTaskEventsOnce(
    tenantId: string,
    idempotencyKey: string,
    events: readonly WorkItemEvent[],
  ): Promise<void>;
}

export interface SendOutcome {
  readonly consent: ConsentDecision;
  readonly rail: MessageSendResult | null;
  readonly taskEvents: readonly WorkItemEvent[];
}

export async function sendAccountableMessage(
  ports: AccountableMessagePorts,
  input: {
    readonly thread: Thread;
    readonly consent: CanSendInput;
    readonly actorRef: string;
    readonly messageId: string;
    readonly payloadRef: string;
    readonly occurredAt: string;
    readonly holding?: { readonly resolutionDueAt: string; readonly taskBaseSeq: number };
  },
): Promise<SendOutcome> {
  if (input.thread.status !== 'open') throw new Error('cannot send on a resolved thread');
  if (input.thread.personRef === null || input.thread.personRef !== input.consent.personRef) {
    throw new Error('send requires an exactly matched thread person');
  }
  if (input.thread.tenantId !== input.consent.tenantId) {
    throw new Error('cross-tenant consent is forbidden');
  }
  if (
    input.consent.channel !== input.thread.channel ||
    input.consent.channel !== 'sms' ||
    input.consent.purpose !== input.thread.purpose
  ) {
    throw new Error('consent scope does not match the actual thread send');
  }
  const requireOwnScope = (state: ConsentStateRow | null): void => {
    if (
      state !== null &&
      (state.tenantId !== input.thread.tenantId ||
        state.personRef !== input.thread.personRef ||
        state.scopeType !== 'communication' ||
        state.channel !== input.thread.channel ||
        state.purpose !== input.thread.purpose ||
        state.scopeKey !==
          canonicalConsentScopeKey({
            channel: input.thread.channel,
            purpose: input.thread.purpose,
            type: 'communication',
          }))
    ) {
      throw new Error('consent state does not match the actual thread send');
    }
  };
  const decide = (state: ConsentStateRow | null, at: string): ConsentDecision =>
    canSend({
      ...input.consent,
      state,
      actorRef: input.actorRef,
      asOf: at,
      occurredAt: at,
    });

  requireOwnScope(input.consent.state);
  const consent = decide(input.consent.state, input.occurredAt);
  await ports.appendConsentAudit(consent.auditInput);
  if (!consent.allow) return { consent, rail: null, taskEvents: [] };

  // Send-attempt fence. The caller's snapshot can be stale by now: consent may have been
  // revoked while the decision above was being audited. Read it again and decide again;
  // a refusal here is audited and nothing reaches the transport. A failed read or a
  // state for another person or scope throws, which also sends nothing. Both the read and
  // the decision use the attempt clock, so a revocation or an expiry dated after the
  // request but already in force is seen.
  const attemptAt = ports.now();
  const atAttempt = await ports.readConsentAtAttempt({
    tenantId: input.thread.tenantId,
    personRef: input.thread.personRef,
    channel: 'sms',
    purpose: input.thread.purpose,
    asOf: attemptAt,
  });
  requireOwnScope(atAttempt);
  const fenced = decide(atAttempt, attemptAt);
  if (!fenced.allow) {
    await ports.appendConsentAudit(fenced.auditInput);
    return { consent: fenced, rail: null, taskEvents: [] };
  }
  // Nothing is awaited between the decision above and this call.

  const rail = await ports.cpaas.sendMessage({
    tenantId: input.thread.tenantId,
    threadId: input.thread.threadId,
    messageId: input.messageId,
    payloadRef: input.payloadRef,
    channel: 'sms',
    requestedAt: input.occurredAt,
  });
  const railRecorded =
    (rail.status === 'accepted' || rail.status === 'deduplicated') &&
    (rail.deliveryState === 'accepted' || rail.deliveryState === 'delivered');
  const taskEvents =
    input.holding && railRecorded
      ? holdingReplyEvents({
          workItemId: input.thread.workItemId,
          baseSeq: input.holding.taskBaseSeq,
          occurredAt: input.occurredAt,
          actorRef: input.actorRef,
          resolutionDueAt: input.holding.resolutionDueAt,
        })
      : [];
  if (taskEvents.length > 0) {
    await ports.appendTaskEventsOnce(
      input.thread.tenantId,
      tenantScopedKey(
        input.thread.tenantId,
        JSON.stringify([input.thread.threadId, input.messageId, 'holding']),
      ),
      taskEvents,
    );
  }
  return { consent, rail, taskEvents };
}

export function claimThreadEvents(input: {
  readonly thread: Thread;
  readonly taskBaseSeq: number;
  readonly actorRef: string;
  readonly occurredAt: string;
  readonly context: ContextPackage;
}): readonly WorkItemEvent[] {
  if (input.thread.status === 'resolved') throw new Error('a resolved thread is not claimable');
  if (input.thread.ownerRef !== null && !input.thread.escalated) throw new Error('already claimed');
  const takingOver = input.thread.ownerRef !== null;
  return [
    {
      workItemId: input.thread.workItemId,
      eventSeq: input.taskBaseSeq + 1,
      eventType: takingOver ? 'reassigned' : 'claimed',
      occurredAt: input.occurredAt,
      actorRef: input.actorRef,
      ...(takingOver ? { fromOwnerRef: input.thread.ownerRef ?? undefined } : {}),
      toOwnerRef: input.actorRef,
      reason: takingOver ? 'escalation' : 'claim',
      contextPackage: input.context,
    },
  ];
}

export function escalationNotificationKeys(input: {
  readonly tenantId: string;
  readonly threadId: string;
  readonly step: number;
}): { readonly primary: string; readonly fallback: string } {
  const base = tenantScopedKey(input.tenantId, `${input.threadId}:escalation:${input.step}`);
  return { primary: `${base}:push`, fallback: `${base}:sms` };
}
