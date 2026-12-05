import type { ConsentDecisionPort } from './ports.js';
import {
  assertExactKeys,
  assertIso,
  assertSafeVersion,
  type ConsentDecision,
  type ConsentRowIdentity,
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

const decisionKeys = [
  'allow',
  'reason',
  'overlayObligations',
  'counselReviewPending',
  'auditInput',
];

function isValidConsentDecision(
  candidate: unknown,
  request: ReminderRequest,
  keys: readonly string[] = decisionKeys,
): candidate is ConsentDecision {
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) return false;
  const decision = candidate as Record<string, unknown>;
  try {
    assertExactKeys(decision, keys, 'ConsentDecision');
    for (const key of keys) {
      if (!(key in decision)) return false;
    }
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

/**
 * The canonical WP-018 key of a communication scope. Same format as
 * `canonicalConsentScopeKey` in modules/consent; `consent-composition.test.ts` compares the two.
 */
export function communicationScopeKey(scope: {
  readonly channel: string;
  readonly purpose: string;
}): string {
  return `communication|channel=${scope.channel}|purpose=${scope.purpose}`;
}

/**
 * A consent row carried in the request counts only when it is the row for this reminder's own
 * tenant, person, channel and purpose. The real WP-018 `canSend` reads only the row's state and
 * expiry, so an opted-in row of another tenant, person, channel or purpose would be allowed if
 * this check were left to the port. A mismatch is a contract fault, not an outage:
 * `consent-scope-mismatch`, nothing dispatched, no retry.
 */
function carriedRowInScope(request: ReminderRequest): boolean {
  const row = request.consent.state;
  return (
    row === null ||
    (row.tenantId === request.tenantId &&
      row.personRef === request.personRef &&
      row.channel === request.channel &&
      row.purpose === request.purpose &&
      row.scopeType === 'communication' &&
      row.scopeKey === communicationScopeKey(request))
  );
}

const rowIdentityKeys = [
  'tenantId',
  'personRef',
  'channel',
  'purpose',
  'scopeType',
  'scopeKey',
  'lastEventId',
  'quietHoursTz',
];

/** A v2 `decidedOn`: null, or exactly the row identity fields, all non-empty strings. */
function readRowIdentity(value: unknown): ConsentRowIdentity | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value) || value === undefined) return undefined;
  const row = value as Record<string, unknown>;
  try {
    assertExactKeys(row, rowIdentityKeys, 'ConsentRowIdentity');
  } catch {
    return undefined;
  }
  return rowIdentityKeys.every((key) => typeof row[key] === 'string' && row[key].trim() !== '')
    ? (row as unknown as ConsentRowIdentity)
    : undefined;
}

function rowIsReminderScope(row: ConsentRowIdentity, request: ReminderRequest): boolean {
  return (
    row.tenantId === request.tenantId &&
    row.personRef === request.personRef &&
    row.channel === request.channel &&
    row.purpose === request.purpose &&
    row.scopeType === 'communication' &&
    row.scopeKey === communicationScopeKey(request)
  );
}

export type EligibilityResult =
  | {
      readonly kind: 'allowed';
      readonly decision: ConsentDecision;
      readonly consentRow?: ConsentRowIdentity;
    }
  | {
      readonly kind: 'refused';
      readonly reason:
        | 'consent-service-unavailable'
        | 'untrusted-time-context'
        | 'ordinary-reminder-urgency'
        | 'consent-scope-mismatch';
    }
  | {
      readonly kind: 'denied';
      readonly decision: ConsentDecision;
      readonly consentRow?: ConsentRowIdentity | null;
    };

export async function evaluateReminderConsent(
  port: ConsentDecisionPort | null,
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
  if (!carriedRowInScope(request)) return { kind: 'refused', reason: 'consent-scope-mismatch' };
  if (port.contractVersion === 'wp018-cansend-port/v2') return evaluateV2(port, request);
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

/**
 * v2: the queued snapshot is not passed, and the decision must name the row it was made on.
 * A decision on any row but this reminder's own scope is refused, an allow included.
 */
async function evaluateV2(
  port: Extract<ConsentDecisionPort, { contractVersion: 'wp018-cansend-port/v2' }>,
  request: ReminderRequest,
): Promise<EligibilityResult> {
  // Every field of the queued consent input except the snapshot itself.
  const input = Object.fromEntries(
    Object.entries(request.consent).filter(([key]) => key !== 'state'),
  ) as Omit<typeof request.consent, 'state'>;
  const answer: unknown = await port.canSend({
    ...input,
    asOf: request.time.asOf,
    localHour: request.time.localHour,
  });
  if (!isValidConsentDecision(answer, request, [...decisionKeys, 'decidedOn'])) {
    return { kind: 'refused', reason: 'consent-service-unavailable' };
  }
  const { decidedOn, ...decision } = answer as ConsentDecision & { decidedOn: unknown };
  const row = readRowIdentity(decidedOn);
  if (row === undefined) return { kind: 'refused', reason: 'consent-service-unavailable' };
  if (row === null) {
    // No row: only "no consent on record" is a consistent answer.
    return decision.reason === 'no-consent-on-record' && !decision.allow
      ? { kind: 'denied', decision, consentRow: null }
      : { kind: 'refused', reason: 'consent-scope-mismatch' };
  }
  if (!rowIsReminderScope(row, request))
    return { kind: 'refused', reason: 'consent-scope-mismatch' };
  // Quiet hours are judged on the local hour the port was given. It must have been derived in
  // the current row's zone, not the queued snapshot's (the person may have moved).
  if (row.quietHoursTz !== request.time.timeZone) {
    return { kind: 'refused', reason: 'untrusted-time-context' };
  }
  return decision.allow
    ? { kind: 'allowed', decision, consentRow: row }
    : { kind: 'denied', decision, consentRow: row };
}
