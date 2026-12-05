import type {
  AuthorityOutcome,
  ConsentDecision,
  ConsentDecisionV2,
  CanSendInput,
  CanSendInputV2,
  EscalationDescriptor,
  PendingSchedulingIntent,
  PendingSchedulingIntentInput,
  RawEvidence,
  ReminderDispatchRequest,
  ReminderDispatchResult,
} from './types.js';

export interface SchedulingRecoveryPortV1 {
  readonly contractVersion: 'wp040-scheduling-recovery-port/v1';
  recordPendingIntent(input: PendingSchedulingIntentInput): Promise<PendingSchedulingIntent>;
  claimIntent(input: {
    readonly tenantId: string;
    readonly intentId: string;
    readonly expectedVersion: number;
    readonly leaseId: string;
    readonly now: string;
    readonly leaseExpiresAt: string;
  }): Promise<boolean>;
  readIntent(input: {
    readonly tenantId: string;
    readonly intentId: string;
  }): Promise<PendingSchedulingIntent | null>;
  readAuthoritativeOutcome(intent: PendingSchedulingIntent): Promise<AuthorityOutcome>;
  applyDisposition(input: {
    readonly tenantId: string;
    readonly intentId: string;
    readonly expectedVersion: number;
    readonly leaseId: string;
    readonly state: 'committed-once' | 'cancelled' | 'human-repair' | 'reconciliation-required';
    readonly evidenceRef: string;
    readonly nextAttemptAt?: string;
    readonly escalation?: EscalationDescriptor;
    readonly rawEvidence?: RawEvidence;
  }): Promise<PendingSchedulingIntent>;
  acknowledgeEscalation(input: {
    readonly tenantId: string;
    readonly escalationKey: string;
  }): Promise<void>;
  listPendingEscalations(tenantId: string): Promise<readonly EscalationDescriptor[]>;
  checkReminderEligibility(input: {
    readonly tenantId: string;
    readonly cycleId: string;
    readonly cycleVersion: number;
    readonly suppressionToken: string;
    readonly schedulingSourceVersion: number;
    readonly asOf: string;
  }): Promise<'eligible' | 'booked' | 'stopped' | 'expired' | 'stale'>;
}

/**
 * Binding requirements (v1 cannot enforce them: the decision carries no row identity):
 * - Decide on the CURRENT consent row, read from the consent ledger at the time of this call,
 *   for exactly `input.tenantId`, `input.personRef`, `input.channel` and `input.purpose`.
 * - `input.state` is the snapshot queued with the reminder and may be stale. Do not decide on
 *   it and do not pass it through to WP-018 `canSend`; replace it with the row just read, or
 *   null when there is none. The orchestrator only checks that the queued snapshot belongs to
 *   the reminder's own scope before calling the port.
 * - WP-018 `canSend` reads the row's state and expiry only. Selecting the row of the right
 *   tenant, person and scope is this port's job.
 */
export interface ConsentDecisionPortV1 {
  readonly contractVersion: 'wp018-cansend-port/v1';
  canSend(input: CanSendInput): Promise<ConsentDecision>;
}

/**
 * v2: the port reads the CURRENT consent row for `input.tenantId`, `personRef`, `channel` and
 * `purpose` at call time (no snapshot is passed) and says which row it decided on. The
 * orchestrator suppresses a decision made on any other row (`consent-scope-mismatch`), and an
 * allow without a row. A real binding (WP-044 row items) implements this version.
 */
export interface ConsentDecisionPortV2 {
  readonly contractVersion: 'wp018-cansend-port/v2';
  canSend(input: CanSendInputV2): Promise<ConsentDecisionV2>;
}

export type ConsentDecisionPort = ConsentDecisionPortV1 | ConsentDecisionPortV2;

export interface ReminderDispatchPortV1 {
  readonly contractVersion: 'wp044-reminder-dispatch-port/v1';
  readonly providerContractVersion: string;
  dispatch(request: ReminderDispatchRequest): Promise<ReminderDispatchResult>;
  lookup(input: {
    readonly tenantId: string;
    readonly attemptId: string;
    readonly effectKey: string;
  }): Promise<ReminderDispatchResult | null>;
}
