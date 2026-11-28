import type { ConsentDecisionPortV1 } from './ports.js';
import {
  assertExactKeys,
  assertIso,
  assertSafeVersion,
  type ConsentDecision,
  type ReminderRequest,
} from './types.js';

const consentDecisionReasons = new Set([
  'allowed',
  'no-consent-on-record',
  'opted-out',
  'blocked',
  'consent-expired',
  'chd-opt-in-required',
  'consent-pending',
  'quiet-hours-deferred',
  'carrier-stop',
]);

function isValidConsentDecision(
  candidate: unknown,
  request: ReminderRequest,
): candidate is ConsentDecision {
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) return false;
  const decision = candidate as Record<string, unknown>;
  try {
    assertExactKeys(
      decision,
      ['allow', 'reason', 'overlayObligations', 'counselReviewPending', 'auditInput'],
      'ConsentDecision',
    );
  } catch {
    return false;
  }
  if (
    typeof decision.allow !== 'boolean' ||
    typeof decision.reason !== 'string' ||
    !consentDecisionReasons.has(decision.reason) ||
    (decision.allow ? decision.reason !== 'allowed' : decision.reason === 'allowed') ||
    !Array.isArray(decision.overlayObligations) ||
    !decision.overlayObligations.every(
      (item) => typeof item === 'string' && item.trim().length > 0,
    ) ||
    typeof decision.counselReviewPending !== 'boolean' ||
    typeof decision.auditInput !== 'object' ||
    decision.auditInput === null ||
    Array.isArray(decision.auditInput)
  ) {
    return false;
  }
  const audit = decision.auditInput as Record<string, unknown>;
  try {
    assertExactKeys(
      audit,
      [
        'tenantId',
        'stream',
        'action',
        'actorRef',
        'occurredAt',
        'correlationRef',
        'decision',
        'detail',
        'synthetic',
      ],
      'ConsentAuditInput',
    );
  } catch {
    return false;
  }
  const expectedDecision = decision.allow ? 'allow' : 'deny';
  const expectedAction = decision.allow ? 'send-permitted' : 'send-refused';
  if (
    audit.tenantId !== request.tenantId ||
    audit.stream !== 'consent-event' ||
    audit.action !== expectedAction ||
    audit.actorRef !== request.consent.actorRef ||
    audit.occurredAt !== request.time.asOf ||
    audit.correlationRef !== `consent:${request.personRef}:${request.channel}:${request.purpose}` ||
    audit.decision !== expectedDecision ||
    audit.synthetic !== true ||
    typeof audit.detail !== 'object' ||
    audit.detail === null ||
    Array.isArray(audit.detail)
  ) {
    return false;
  }
  const detail = audit.detail as Record<string, unknown>;
  try {
    assertExactKeys(detail, ['channel', 'purpose', 'urgency', 'reason'], 'ConsentAuditDetail');
  } catch {
    return false;
  }
  return (
    detail.channel === request.channel &&
    detail.purpose === request.purpose &&
    detail.urgency === request.consent.urgency &&
    detail.reason === decision.reason
  );
}

export type EligibilityResult =
  | { readonly kind: 'allowed'; readonly decision: ConsentDecision }
  | {
      readonly kind: 'refused';
      readonly reason:
        'consent-service-unavailable' | 'untrusted-time-context' | 'ordinary-reminder-urgency';
    }
  | { readonly kind: 'denied'; readonly decision: ConsentDecision };

export async function evaluateReminderConsent(
  port: ConsentDecisionPortV1 | null,
  request: ReminderRequest,
): Promise<EligibilityResult> {
  assertIso(request.time.asOf, 'time.asOf');
  assertIso(request.requestedAt, 'requestedAt');
  assertIso(request.expiresAt, 'expiresAt');
  assertSafeVersion(request.cycleVersion, 'cycleVersion');
  assertSafeVersion(request.schedulingSourceVersion, 'schedulingSourceVersion');
  let derivedHour: number;
  try {
    const hour = new Intl.DateTimeFormat('en-US', {
      timeZone: request.time.timeZone,
      hour: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(new Date(request.time.asOf))
      .find((part) => part.type === 'hour')?.value;
    derivedHour = Number(hour);
  } catch {
    derivedHour = Number.NaN;
  }
  // Quiet hours are the patient's: the evaluated zone must be the consent row's quietHoursTz.
  const consentZone = request.consent.state === null ? null : request.consent.state.quietHoursTz;
  if (
    request.time.trusted !== true ||
    request.time.timeZone.trim().length === 0 ||
    (consentZone !== null && request.time.timeZone !== consentZone) ||
    !Number.isInteger(request.time.localHour) ||
    request.time.localHour < 0 ||
    request.time.localHour > 23 ||
    request.time.localHour !== derivedHour ||
    request.time.asOf !== request.requestedAt
  ) {
    return { kind: 'refused', reason: 'untrusted-time-context' };
  }
  if (port === null) {
    return { kind: 'refused', reason: 'consent-service-unavailable' };
  }
  if (request.consent.urgency !== 'routine') {
    return { kind: 'refused', reason: 'ordinary-reminder-urgency' };
  }
  const decision = await port.canSend({
    ...request.consent,
    asOf: request.time.asOf,
    localHour: request.time.localHour,
  });
  if (!isValidConsentDecision(decision, request)) {
    return { kind: 'refused', reason: 'consent-service-unavailable' };
  }
  return decision.allow ? { kind: 'allowed', decision } : { kind: 'denied', decision };
}
