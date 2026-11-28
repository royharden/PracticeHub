import type { ConsentDecisionPortV1 } from '../ports.js';
import {
  SchedulingRecoveryContractError,
  assertExactKeys,
  assertIso,
  assertNonEmpty,
  type CanSendInput,
  type ConsentDecision,
  type ConsentReason,
} from '../types.js';

export class Wp018CanSendDoubleV1 implements ConsentDecisionPortV1 {
  public readonly contractVersion = 'wp018-cansend-port/v1' as const;
  public readonly doubleIdentity = 'wp018-cansend-double/v1' as const;

  public async canSend(input: CanSendInput): Promise<ConsentDecision> {
    assertExactKeys(
      input as unknown as Record<string, unknown>,
      [
        'tenantId',
        'personRef',
        'channel',
        'purpose',
        'state',
        'urgency',
        'asOf',
        'localHour',
        'carrierStopSet',
        'overlay',
        'governingSourceAffirmative',
        'actorRef',
        'occurredAt',
      ],
      'CanSendInput',
    );
    for (const [field, value] of Object.entries({
      tenantId: input.tenantId,
      personRef: input.personRef,
      actorRef: input.actorRef,
    })) {
      assertNonEmpty(value, field);
    }
    assertIso(input.asOf, 'CanSendInput.asOf');
    assertIso(input.occurredAt, 'CanSendInput.occurredAt');
    if (
      input.occurredAt !== input.asOf ||
      !['sms', 'voice', 'ai_voice', 'email', 'fax', 'portal'].includes(input.channel) ||
      !['treatment', 'payment', 'operations', 'marketing'].includes(input.purpose) ||
      !['routine', 'urgent'].includes(input.urgency) ||
      (input.localHour !== undefined &&
        (!Number.isInteger(input.localHour) || input.localHour < 0 || input.localHour > 23)) ||
      (input.carrierStopSet !== undefined && typeof input.carrierStopSet !== 'boolean') ||
      (input.governingSourceAffirmative !== undefined &&
        typeof input.governingSourceAffirmative !== 'boolean')
    ) {
      throw new SchedulingRecoveryContractError('invalid CanSendInput values');
    }
    if (
      input.state !== null &&
      (input.state.tenantId !== input.tenantId ||
        input.state.personRef !== input.personRef ||
        input.state.channel !== input.channel ||
        input.state.purpose !== input.purpose)
    ) {
      throw new SchedulingRecoveryContractError('consent projection scope mismatch');
    }
    if (input.state !== null) {
      assertExactKeys(
        input.state as unknown as Record<string, unknown>,
        [
          'tenantId',
          'personRef',
          'scopeKey',
          'scopeType',
          'channel',
          'purpose',
          'recipientRef',
          'recordType',
          'currentState',
          'effectiveAt',
          'expiresAt',
          'lastEventId',
          'quietHoursTz',
          'jurisdiction',
          'synthetic',
        ],
        'ConsentStateRow',
      );
      if (
        !['opted_in', 'opted_out', 'pending', 'expired', 'blocked'].includes(
          input.state.currentState,
        ) ||
        input.state.synthetic !== true ||
        input.state.scopeType !== 'communication' ||
        !['NV', 'FL', 'IL', 'MN', 'virtual'].includes(input.state.jurisdiction)
      ) {
        throw new SchedulingRecoveryContractError('invalid consent projection state');
      }
      for (const [field, value] of Object.entries({
        scopeKey: input.state.scopeKey,
        lastEventId: input.state.lastEventId,
        quietHoursTz: input.state.quietHoursTz,
      })) {
        assertNonEmpty(value, `ConsentStateRow.${field}`);
      }
      assertIso(input.state.effectiveAt, 'ConsentStateRow.effectiveAt');
      if (input.state.expiresAt !== undefined) {
        assertIso(input.state.expiresAt, 'ConsentStateRow.expiresAt');
      }
      if (Date.parse(input.state.effectiveAt) > Date.parse(input.asOf)) {
        throw new SchedulingRecoveryContractError('consent is not yet effective');
      }
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: input.state.quietHoursTz }).format(
          new Date(input.asOf),
        );
      } catch {
        throw new SchedulingRecoveryContractError('invalid consent quiet-hours timezone');
      }
    }
    if (input.overlay !== undefined) {
      assertExactKeys(
        input.overlay as unknown as Record<string, unknown>,
        [
          'chdOptInRequired',
          'chdSaleSeparateAuth',
          'aiDisclosureRequired',
          'counselReviewPending',
          'defaultsApplied',
          'obligations',
        ],
        'CommunicationOverlay',
      );
      if (
        typeof input.overlay.chdOptInRequired !== 'boolean' ||
        typeof input.overlay.chdSaleSeparateAuth !== 'boolean' ||
        typeof input.overlay.aiDisclosureRequired !== 'boolean' ||
        typeof input.overlay.counselReviewPending !== 'boolean' ||
        typeof input.overlay.defaultsApplied !== 'boolean' ||
        !Array.isArray(input.overlay.obligations) ||
        !input.overlay.obligations.every(
          (item) => typeof item === 'string' && item.trim().length > 0,
        )
      ) {
        throw new SchedulingRecoveryContractError('invalid communication overlay values');
      }
    }
    const overlayObligations = input.overlay?.obligations ?? [];
    const counselReviewPending = input.overlay?.counselReviewPending ?? false;
    const decide = (allow: boolean, reason: ConsentDecision['reason']): ConsentDecision => ({
      allow,
      reason,
      overlayObligations,
      counselReviewPending,
      auditInput: {
        tenantId: input.tenantId,
        stream: 'consent-event',
        action: allow ? 'send-permitted' : 'send-refused',
        actorRef: input.actorRef,
        occurredAt: input.occurredAt,
        correlationRef: `consent:${input.personRef}:${input.channel}:${input.purpose}`,
        decision: allow ? 'allow' : 'deny',
        detail: {
          channel: input.channel,
          purpose: input.purpose,
          urgency: input.urgency,
          reason,
        },
        synthetic: true,
      },
    });
    let reason: ConsentReason = 'allowed';
    if (input.state === null) reason = 'no-consent-on-record';
    else if (input.state.currentState === 'opted_out') reason = 'opted-out';
    else if (input.state.currentState === 'blocked') reason = 'blocked';
    else if (
      input.state.currentState === 'expired' ||
      (input.state.expiresAt !== undefined &&
        Date.parse(input.state.expiresAt) <= Date.parse(input.asOf))
    )
      reason = 'consent-expired';
    else if (
      input.purpose === 'marketing' &&
      input.overlay?.chdOptInRequired === true &&
      input.governingSourceAffirmative !== true
    )
      reason = 'chd-opt-in-required';
    else if (input.state.currentState === 'pending' && input.urgency !== 'urgent')
      reason = 'consent-pending';
    else if (
      input.localHour !== undefined &&
      (input.localHour < 8 || input.localHour >= 21) &&
      !(input.urgency === 'urgent' && input.purpose === 'treatment')
    )
      reason = 'quiet-hours-deferred';
    else if (input.channel === 'sms' && input.carrierStopSet === true) reason = 'carrier-stop';
    return decide(reason === 'allowed', reason as ConsentDecision['reason']);
  }
}
