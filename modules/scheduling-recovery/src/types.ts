export const operationKinds = ['create', 'cancel', 'reschedule'] as const;
export type OperationKind = (typeof operationKinds)[number];

export type IntentState =
  'pending' | 'reconciliation-required' | 'committed-once' | 'cancelled' | 'human-repair';

export interface PendingSchedulingIntentInput {
  readonly tenantId: string;
  readonly intentId: string;
  readonly patientRef: string;
  readonly visitRef: string;
  readonly providerRef: string;
  readonly resourceRefs: readonly string[];
  readonly slotRef: string;
  readonly operation: OperationKind;
  readonly effectKey: string;
  readonly idempotencyKey: string;
  readonly authorityEpoch: number;
  readonly expectedSourceVersion: number;
  readonly requestedAt: string;
  readonly expiresAt: string;
  readonly patientPromise: string;
}

export interface PendingSchedulingIntent extends PendingSchedulingIntentInput {
  readonly state: IntentState;
  readonly version: number;
  readonly attemptCount: number;
  readonly nextAttemptAt: string;
  readonly evidenceHistory: readonly string[];
}

export interface AuthorityIdentity {
  readonly tenantId: string;
  readonly patientRef: string;
  readonly visitRef: string;
  readonly operation: OperationKind;
  readonly idempotencyKey: string;
  readonly providerContractVersion: string;
  readonly authorityEpoch: number;
  readonly sourceVersion: number;
  readonly effectKey: string;
  readonly synthetic: true;
}

export type AuthorityOutcome = AuthorityIdentity &
  (
    | {
        readonly kind: 'committed';
        readonly receiptRef: string;
      }
    | {
        readonly kind: 'cancelled';
        readonly receiptRef: string;
      }
    | {
        readonly kind: 'not-found';
        readonly definitiveNegative: boolean;
        readonly evidenceCursor?: string;
      }
    | {
        readonly kind: 'conflict' | 'unavailable' | 'unknown';
      }
    | {
        readonly kind: 'version-drift' | 'malformed';
        readonly rawEvidenceRef: string;
        readonly rawEvidenceHash: string;
      }
  );

export interface RawEvidence {
  readonly ref: string;
  readonly sha256: string;
  readonly envelope: string;
  readonly providerEvidenceRef?: string;
  readonly providerAssertedHash?: string;
}

export interface EscalationDescriptor {
  readonly owner: 'WP-022';
  readonly audience: readonly ['operations', 'IT'];
  readonly escalationKey: string;
  readonly tenantId: string;
  readonly intentId: string;
  readonly patientRef: string;
  readonly visitRef: string;
  readonly operation: OperationKind;
  readonly idempotencyKey: string;
  readonly effectKey: string;
  readonly patientPromise: string;
  readonly history: readonly string[];
  readonly safeNextStep: string;
  readonly retryRequired: true;
  readonly rawEvidence?: RawEvidence;
}

export type ConsentChannel = 'sms' | 'voice' | 'ai_voice' | 'email' | 'fax' | 'portal';
export type ConsentPurpose = 'treatment' | 'payment' | 'operations' | 'marketing';
export type ConsentState = 'opted_in' | 'opted_out' | 'pending' | 'expired' | 'blocked';
export type ConsentJurisdiction = 'NV' | 'FL' | 'IL' | 'MN' | 'virtual';
export type ConsentRecordType = 'general' | 'genetic' | 'mental-health' | 'substance-use' | 'all';

export interface ConsentStateSnapshot {
  readonly tenantId: string;
  readonly personRef: string;
  readonly scopeKey: string;
  readonly scopeType: 'communication' | 'disclosure';
  readonly channel?: ConsentChannel;
  readonly purpose: ConsentPurpose;
  readonly recipientRef?: string;
  readonly recordType?: ConsentRecordType;
  readonly currentState: ConsentState;
  readonly effectiveAt: string;
  readonly expiresAt?: string;
  readonly lastEventId: string;
  readonly quietHoursTz: string;
  readonly jurisdiction: ConsentJurisdiction;
  readonly synthetic: true;
}

export interface CommunicationOverlaySnapshot {
  readonly chdOptInRequired: boolean;
  readonly chdSaleSeparateAuth: boolean;
  readonly aiDisclosureRequired: boolean;
  readonly counselReviewPending: boolean;
  readonly defaultsApplied: boolean;
  readonly obligations: readonly string[];
}

export interface ConsentAuditInput {
  readonly tenantId: string;
  readonly stream: 'consent-event';
  readonly action: string;
  readonly actorRef: string;
  readonly occurredAt: string;
  readonly correlationRef: string;
  readonly decision: 'allow' | 'deny';
  readonly detail: Readonly<Record<string, string>>;
  readonly synthetic: true;
}

export type ConsentReason =
  | 'allowed'
  | 'no-consent-on-record'
  | 'opted-out'
  | 'blocked'
  | 'consent-expired'
  | 'chd-opt-in-required'
  | 'consent-pending'
  | 'quiet-hours-deferred'
  | 'carrier-stop'
  | 'consent-service-unavailable'
  | 'untrusted-time-context'
  | 'ordinary-reminder-urgency'
  | 'consent-scope-mismatch';

export interface CanSendInput {
  readonly tenantId: string;
  readonly personRef: string;
  readonly channel: ConsentChannel;
  readonly purpose: ConsentPurpose;
  readonly state: ConsentStateSnapshot | null;
  readonly urgency: 'routine' | 'urgent';
  readonly asOf: string;
  readonly localHour?: number;
  readonly carrierStopSet?: boolean;
  readonly overlay?: CommunicationOverlaySnapshot;
  readonly governingSourceAffirmative?: boolean;
  readonly actorRef: string;
  readonly occurredAt: string;
}

export interface ConsentDecision {
  readonly allow: boolean;
  readonly reason: Exclude<
    ConsentReason,
    | 'consent-service-unavailable'
    | 'untrusted-time-context'
    | 'ordinary-reminder-urgency'
    | 'consent-scope-mismatch'
  >;
  readonly overlayObligations: readonly string[];
  readonly counselReviewPending: boolean;
  readonly auditInput: ConsentAuditInput;
}

/** v2 input: the queued consent snapshot is not passed. The port reads the current row itself. */
export type CanSendInputV2 = Omit<CanSendInput, 'state'>;

/** The consent row a v2 decision was made on. */
export interface ConsentRowIdentity {
  readonly tenantId: string;
  readonly personRef: string;
  readonly channel: ConsentChannel;
  readonly purpose: ConsentPurpose;
  readonly scopeType: 'communication' | 'disclosure';
  readonly scopeKey: string;
  readonly lastEventId: string;
  /** The row's own zone: the reminder's local hour must have been derived in it. */
  readonly quietHoursTz: string;
}

export interface ConsentDecisionV2 extends ConsentDecision {
  /** The row the decision was made on; null only when no row exists (`no-consent-on-record`). */
  readonly decidedOn: ConsentRowIdentity | null;
}

export interface ReminderTimeContext {
  readonly asOf: string;
  readonly timeZone: string;
  readonly localHour: number;
  readonly trusted: boolean;
}

export interface ReminderRequest {
  readonly tenantId: string;
  readonly personRef: string;
  readonly appointmentRef: string;
  readonly cycleId: string;
  readonly cycleVersion: number;
  readonly suppressionToken: string;
  readonly reminderId: string;
  readonly attemptId: string;
  readonly effectKey: string;
  readonly idempotencyKey: string;
  readonly immutablePayloadFingerprint: string;
  readonly templateRef: string;
  readonly templateVersion: string;
  readonly channel: ConsentChannel;
  readonly purpose: ConsentPurpose;
  readonly requestedAt: string;
  readonly expiresAt: string;
  readonly schedulingSourceVersion: number;
  readonly consent: Omit<CanSendInput, 'localHour' | 'asOf'>;
  readonly time: ReminderTimeContext;
}

export interface ReminderDispatchRequest {
  readonly contractVersion: 'wp044-reminder-dispatch-port/v1';
  readonly tenantId: string;
  readonly personRef: string;
  readonly appointmentRef: string;
  readonly cycleId: string;
  readonly cycleVersion: number;
  readonly suppressionToken: string;
  readonly reminderId: string;
  readonly attemptId: string;
  readonly effectKey: string;
  readonly idempotencyKey: string;
  readonly immutablePayloadFingerprint: string;
  readonly templateRef: string;
  readonly templateVersion: string;
  readonly channel: ConsentChannel;
  readonly purpose: ConsentPurpose;
  readonly requestedAt: string;
  readonly expiresAt: string;
  readonly schedulingSourceVersion: number;
  readonly consentDecision: ConsentDecision;
}

export type ReminderDispatchState =
  | 'accepted-for-processing'
  | 'suppressed'
  | 'expired'
  | 'known-not-landed'
  | 'unknown'
  | 'landed'
  | 'reconciliation-required';

export interface ReminderDispatchResult {
  readonly state: ReminderDispatchState;
  readonly providerContractVersion: string;
  readonly effectKey: string;
  readonly receiptRef?: string;
  readonly synthetic: true;
}

export interface ReminderDescriptor {
  readonly outcome: 'handed-off' | 'suppressed' | 'expired' | 'reconciliation-required';
  readonly reason: ConsentReason | ReminderDispatchState;
  readonly attemptId: string;
  readonly effectKey: string;
  readonly auditOwner: 'audit-evidence';
  readonly workOwner?: 'WP-022';
  readonly work?: ReminderWorkDescriptor;
  readonly decision?: ConsentDecision;
  /** v2 ports only: the consent row the decision was made on. */
  readonly consentRow?: ConsentRowIdentity | null;
  readonly dispatch?: ReminderDispatchResult;
}

export interface ReminderWorkDescriptor {
  readonly owner: 'WP-022';
  readonly workKey: string;
  readonly tenantId: string;
  readonly personRef: string;
  readonly cycleId: string;
  readonly attemptId: string;
  readonly effectKey: string;
  readonly reason: string;
  readonly safeNextStep: string;
  readonly retryRequired: boolean;
  readonly rawEvidenceRef?: string;
  readonly rawEvidenceHash?: string;
  readonly rawEnvelope?: string;
}

export interface ReminderHandoffLookup {
  readonly tenantId: string;
  readonly personRef: string;
  readonly cycleId: string;
  readonly attemptId: string;
  readonly effectKey: string;
}

export class SchedulingRecoveryContractError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'SchedulingRecoveryContractError';
  }
}

export function assertNonEmpty(value: string, field: string): void {
  if (value.trim().length === 0) {
    throw new SchedulingRecoveryContractError(`${field} must be non-empty`);
  }
}

export function assertIso(value: string, field: string): void {
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString() !== value
  ) {
    throw new SchedulingRecoveryContractError(`${field} must be an ISO date-time`);
  }
}

export function assertSafeVersion(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new SchedulingRecoveryContractError(`${field} must be a non-negative safe integer`);
  }
}

export function assertExactKeys(
  value: Readonly<Record<string, unknown>>,
  allowed: readonly string[],
  shape: string,
): void {
  const extras = Object.keys(value).filter((key) => !allowed.includes(key));
  if (extras.length > 0) {
    throw new SchedulingRecoveryContractError(`${shape} has unknown fields: ${extras.join(',')}`);
  }
}
