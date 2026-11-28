import type { SchedulingRecoveryPortV1 } from '../ports.js';
import {
  SchedulingRecoveryContractError,
  assertIso,
  assertSafeVersion,
  type AuthorityOutcome,
  type EscalationDescriptor,
  type PendingSchedulingIntent,
  type PendingSchedulingIntentInput,
  type RawEvidence,
} from '../types.js';

interface RawEvidenceRow {
  readonly tenantId: string;
  readonly intentId: string;
  readonly version: number;
  readonly evidence: RawEvidence;
}

interface Snapshot {
  readonly intents: readonly PendingSchedulingIntent[];
  readonly escalations: readonly EscalationDescriptor[];
  readonly rawEvidence: readonly RawEvidenceRow[];
}

export class Wp040SchedulingRecoveryDoubleV1 implements SchedulingRecoveryPortV1 {
  public readonly contractVersion = 'wp040-scheduling-recovery-port/v1' as const;
  public readonly doubleIdentity = 'wp040-scheduling-recovery-double/v1' as const;
  private readonly intents = new Map<string, PendingSchedulingIntent>();
  private readonly leases = new Map<
    string,
    { readonly leaseId: string; readonly expiresAt: string; readonly monotonicExpiresAt: number }
  >();
  private readonly outcomes = new Map<string, AuthorityOutcome[]>();
  private readonly eligibility = new Map<
    string,
    {
      readonly cycleVersion: number;
      readonly suppressionToken: string;
      readonly schedulingSourceVersion: number;
      readonly state: 'eligible' | 'booked' | 'stopped' | 'expired' | 'stale';
    }
  >();
  private readonly escalationRows: EscalationDescriptor[] = [];
  private readonly rawEvidenceRows: RawEvidenceRow[] = [];

  private key(tenantId: string, id: string): string {
    return `${tenantId}\u001f${id}`;
  }

  public scriptOutcome(
    tenantId: string,
    intentId: string,
    ...outcomes: readonly AuthorityOutcome[]
  ): void {
    this.outcomes.set(this.key(tenantId, intentId), [...outcomes]);
  }

  public setReminderEligibility(
    input: {
      readonly tenantId: string;
      readonly cycleId: string;
      readonly cycleVersion: number;
      readonly suppressionToken: string;
      readonly schedulingSourceVersion: number;
    },
    value: 'eligible' | 'booked' | 'stopped' | 'expired' | 'stale',
  ): void {
    this.eligibility.set(this.key(input.tenantId, input.cycleId), {
      cycleVersion: input.cycleVersion,
      suppressionToken: input.suppressionToken,
      schedulingSourceVersion: input.schedulingSourceVersion,
      state: value,
    });
  }

  public escalations(): readonly EscalationDescriptor[] {
    return structuredClone(this.escalationRows);
  }

  public rawEvidenceFor(tenantId: string, intentId: string): readonly RawEvidenceRow[] {
    return structuredClone(
      this.rawEvidenceRows.filter((row) => row.tenantId === tenantId && row.intentId === intentId),
    );
  }

  public snapshot(): Snapshot {
    return {
      intents: structuredClone([...this.intents.values()]),
      escalations: structuredClone(this.escalationRows),
      rawEvidence: structuredClone(this.rawEvidenceRows),
    };
  }

  public rehydrate(snapshot: Snapshot): void {
    this.intents.clear();
    this.leases.clear();
    this.escalationRows.length = 0;
    this.rawEvidenceRows.length = 0;
    for (const intent of snapshot.intents)
      this.intents.set(this.key(intent.tenantId, intent.intentId), structuredClone(intent));
    this.escalationRows.push(...structuredClone(snapshot.escalations));
    this.rawEvidenceRows.push(...structuredClone(snapshot.rawEvidence));
  }

  public async recordPendingIntent(
    input: PendingSchedulingIntentInput,
  ): Promise<PendingSchedulingIntent> {
    const key = this.key(input.tenantId, input.intentId);
    const existing = this.intents.get(key);
    if (existing !== undefined) {
      const material = JSON.stringify({
        ...existing,
        state: undefined,
        version: undefined,
        attemptCount: undefined,
        nextAttemptAt: undefined,
        evidenceHistory: undefined,
      });
      if (material !== JSON.stringify(input)) {
        throw new SchedulingRecoveryContractError('idempotency conflict for pending intent');
      }
      return structuredClone(existing);
    }
    const intent: PendingSchedulingIntent = {
      ...structuredClone(input),
      state: 'pending',
      version: 1,
      attemptCount: 0,
      nextAttemptAt: input.requestedAt,
      evidenceHistory: [],
    };
    this.intents.set(key, intent);
    return structuredClone(intent);
  }

  public async claimIntent(input: {
    readonly tenantId: string;
    readonly intentId: string;
    readonly expectedVersion: number;
    readonly leaseId: string;
    readonly now: string;
    readonly leaseExpiresAt: string;
  }): Promise<boolean> {
    assertSafeVersion(input.expectedVersion, 'claimIntent.expectedVersion');
    assertIso(input.now, 'claimIntent.now');
    assertIso(input.leaseExpiresAt, 'claimIntent.leaseExpiresAt');
    const key = this.key(input.tenantId, input.intentId);
    const intent = this.intents.get(key);
    const currentLease = this.leases.get(key);
    const terminal =
      intent?.state === 'committed-once' ||
      intent?.state === 'cancelled' ||
      intent?.state === 'human-repair';
    const liveOtherLease =
      currentLease !== undefined &&
      performance.now() < currentLease.monotonicExpiresAt &&
      currentLease.leaseId !== input.leaseId;
    if (
      intent?.version !== input.expectedVersion ||
      terminal ||
      liveOtherLease ||
      Date.parse(input.leaseExpiresAt) <= Date.parse(input.now)
    ) {
      return false;
    }
    this.leases.set(key, {
      leaseId: input.leaseId,
      expiresAt: input.leaseExpiresAt,
      monotonicExpiresAt:
        performance.now() + (Date.parse(input.leaseExpiresAt) - Date.parse(input.now)),
    });
    return true;
  }

  public async readIntent(input: {
    readonly tenantId: string;
    readonly intentId: string;
  }): Promise<PendingSchedulingIntent | null> {
    const intent = this.intents.get(this.key(input.tenantId, input.intentId));
    return intent === undefined ? null : structuredClone(intent);
  }

  public async readAuthoritativeOutcome(
    intent: PendingSchedulingIntent,
  ): Promise<AuthorityOutcome> {
    const queue = this.outcomes.get(this.key(intent.tenantId, intent.intentId));
    const outcome = queue?.shift();
    if (outcome === undefined) {
      return {
        kind: 'unavailable',
        tenantId: intent.tenantId,
        patientRef: intent.patientRef,
        visitRef: intent.visitRef,
        operation: intent.operation,
        idempotencyKey: intent.idempotencyKey,
        providerContractVersion: this.doubleIdentity,
        authorityEpoch: intent.authorityEpoch,
        sourceVersion: intent.expectedSourceVersion,
        effectKey: intent.effectKey,
        synthetic: true,
      };
    }
    return structuredClone(outcome);
  }

  public async applyDisposition(input: {
    readonly tenantId: string;
    readonly intentId: string;
    readonly expectedVersion: number;
    readonly leaseId: string;
    readonly state: 'committed-once' | 'cancelled' | 'human-repair' | 'reconciliation-required';
    readonly evidenceRef: string;
    readonly nextAttemptAt?: string;
    readonly escalation?: EscalationDescriptor;
    readonly rawEvidence?: RawEvidence;
  }): Promise<PendingSchedulingIntent> {
    assertSafeVersion(input.expectedVersion, 'applyDisposition.expectedVersion');
    const key = this.key(input.tenantId, input.intentId);
    const current = this.intents.get(key);
    const lease = this.leases.get(key);
    if (
      current === undefined ||
      current.version !== input.expectedVersion ||
      lease?.leaseId !== input.leaseId ||
      performance.now() >= lease.monotonicExpiresAt
    ) {
      throw new SchedulingRecoveryContractError('stale worker may not apply disposition');
    }
    const updated: PendingSchedulingIntent = {
      ...current,
      state: input.state,
      version: current.version + 1,
      attemptCount: current.attemptCount + 1,
      nextAttemptAt: input.nextAttemptAt ?? current.nextAttemptAt,
      evidenceHistory: [...current.evidenceHistory, input.evidenceRef],
    };
    this.intents.set(key, updated);
    this.leases.delete(key);
    if (input.rawEvidence !== undefined) {
      this.rawEvidenceRows.push({
        tenantId: input.tenantId,
        intentId: input.intentId,
        version: updated.version,
        evidence: structuredClone(input.rawEvidence),
      });
    }
    if (
      input.escalation !== undefined &&
      !this.escalationRows.some(
        (row) =>
          row.tenantId === input.escalation?.tenantId &&
          row.escalationKey === input.escalation.escalationKey,
      )
    ) {
      this.escalationRows.push(structuredClone(input.escalation));
    }
    return structuredClone(updated);
  }

  public async acknowledgeEscalation(input: {
    readonly tenantId: string;
    readonly escalationKey: string;
  }): Promise<void> {
    const index = this.escalationRows.findIndex(
      (row) => row.tenantId === input.tenantId && row.escalationKey === input.escalationKey,
    );
    if (index >= 0) this.escalationRows.splice(index, 1);
  }

  public async listPendingEscalations(tenantId: string): Promise<readonly EscalationDescriptor[]> {
    return structuredClone(this.escalationRows.filter((row) => row.tenantId === tenantId));
  }

  public async checkReminderEligibility(input: {
    readonly tenantId: string;
    readonly cycleId: string;
    readonly cycleVersion: number;
    readonly suppressionToken: string;
    readonly schedulingSourceVersion: number;
    readonly asOf: string;
  }): Promise<'eligible' | 'booked' | 'stopped' | 'expired' | 'stale'> {
    if (
      input.cycleVersion < 0 ||
      input.schedulingSourceVersion < 0 ||
      input.suppressionToken.length === 0
    ) {
      return 'stale';
    }
    const registered = this.eligibility.get(this.key(input.tenantId, input.cycleId));
    if (
      registered === undefined ||
      registered.cycleVersion !== input.cycleVersion ||
      registered.suppressionToken !== input.suppressionToken ||
      registered.schedulingSourceVersion !== input.schedulingSourceVersion
    ) {
      return 'stale';
    }
    return registered.state;
  }
}
