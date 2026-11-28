import type {
  AuthorityOutcome,
  ConsentDecision,
  CanSendInput,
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

export interface ConsentDecisionPortV1 {
  readonly contractVersion: 'wp018-cansend-port/v1';
  canSend(input: CanSendInput): Promise<ConsentDecision>;
}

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
