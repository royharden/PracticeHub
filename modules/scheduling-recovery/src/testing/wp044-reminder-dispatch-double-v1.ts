import type { ReminderDispatchPortV1 } from '../ports.js';
import {
  SchedulingRecoveryContractError,
  type ReminderDispatchRequest,
  type ReminderDispatchResult,
} from '../types.js';

export class Wp044ReminderDispatchDoubleV1 implements ReminderDispatchPortV1 {
  public readonly contractVersion = 'wp044-reminder-dispatch-port/v1' as const;
  public readonly doubleIdentity = 'wp044-reminder-dispatch-double/v1' as const;
  public readonly providerContractVersion = this.doubleIdentity;
  private readonly requestsByAttempt = new Map<string, ReminderDispatchRequest>();
  private readonly requestsByEffect = new Map<string, ReminderDispatchRequest>();
  private readonly resultsByAttempt = new Map<string, ReminderDispatchResult>();
  private readonly scripted = new Map<string, ReminderDispatchResult>();
  private readonly actualAttemptFacts = new Map<
    string,
    {
      readonly tenantId: string;
      readonly cycleId: string;
      readonly cycleVersion: number;
      readonly suppressionToken: string;
      readonly schedulingSourceVersion: number;
      readonly consent: 'allowed' | 'denied' | 'unavailable';
      readonly scheduling: 'eligible' | 'booked' | 'stopped' | 'expired' | 'stale';
    }
  >();
  private actualAttemptChecks = 0;
  private beforeEffect:
    ((request: ReminderDispatchRequest) => ReminderDispatchResult | null) | null = null;

  public script(tenantId: string, attemptId: string, result: ReminderDispatchResult): void {
    this.scripted.set(this.key(tenantId, attemptId), structuredClone(result));
  }

  private key(tenantId: string, id: string): string {
    return `${tenantId}\u001f${id}`;
  }

  public setActualAttemptFacts(facts: {
    readonly attemptId: string;
    readonly tenantId: string;
    readonly cycleId: string;
    readonly cycleVersion: number;
    readonly suppressionToken: string;
    readonly schedulingSourceVersion: number;
    readonly consent: 'allowed' | 'denied' | 'unavailable';
    readonly scheduling: 'eligible' | 'booked' | 'stopped' | 'expired' | 'stale';
  }): void {
    this.actualAttemptFacts.set(this.key(facts.tenantId, facts.attemptId), facts);
  }

  public actualAttemptCheckCount(): number {
    return this.actualAttemptChecks;
  }

  public setBeforeEffect(
    hook: ((request: ReminderDispatchRequest) => ReminderDispatchResult | null) | null,
  ): void {
    this.beforeEffect = hook;
  }

  public requests(): readonly ReminderDispatchRequest[] {
    return structuredClone([...this.requestsByAttempt.values()]);
  }

  public async dispatch(request: ReminderDispatchRequest): Promise<ReminderDispatchResult> {
    if (request.contractVersion !== this.contractVersion) {
      throw new SchedulingRecoveryContractError('unknown reminder dispatch contract version');
    }
    if (!request.consentDecision.allow || request.consentDecision.auditInput.decision !== 'allow') {
      throw new SchedulingRecoveryContractError(
        'dispatch refuses a denied or unauditable consent decision',
      );
    }
    const attemptKey = this.key(request.tenantId, request.attemptId);
    const effectKey = this.key(request.tenantId, request.effectKey);
    const priorRequest = this.requestsByAttempt.get(attemptKey);
    const priorResult = this.resultsByAttempt.get(attemptKey);
    if (priorRequest !== undefined) {
      if (JSON.stringify(priorRequest) !== JSON.stringify(request)) {
        throw new SchedulingRecoveryContractError(
          'stable attempt replay changed material identity',
        );
      }
      if (priorResult === undefined)
        throw new SchedulingRecoveryContractError('attempt result missing');
      return structuredClone(priorResult);
    }
    const priorEffect = this.requestsByEffect.get(effectKey);
    if (priorEffect !== undefined && priorEffect.attemptId !== request.attemptId) {
      throw new SchedulingRecoveryContractError(
        'fresh attempt may not recreate an existing effect identity',
      );
    }
    this.requestsByAttempt.set(attemptKey, structuredClone(request));
    this.requestsByEffect.set(effectKey, structuredClone(request));
    this.actualAttemptChecks += 1;
    const currentFacts = this.actualAttemptFacts.get(attemptKey) ?? {
      tenantId: request.tenantId,
      cycleId: '',
      cycleVersion: -1,
      suppressionToken: '',
      schedulingSourceVersion: -1,
      consent: 'unavailable' as const,
      scheduling: 'stale' as const,
    };
    const bindingMatches =
      currentFacts.tenantId === request.tenantId &&
      currentFacts.cycleId === request.cycleId &&
      currentFacts.cycleVersion === request.cycleVersion &&
      currentFacts.suppressionToken === request.suppressionToken &&
      currentFacts.schedulingSourceVersion === request.schedulingSourceVersion;
    if (
      !bindingMatches ||
      currentFacts.consent !== 'allowed' ||
      currentFacts.scheduling !== 'eligible'
    ) {
      const uncertain =
        !bindingMatches ||
        currentFacts.consent === 'unavailable' ||
        currentFacts.scheduling === 'stale';
      const suppressed: ReminderDispatchResult = {
        state: uncertain
          ? 'reconciliation-required'
          : currentFacts.scheduling === 'expired'
            ? 'expired'
            : 'suppressed',
        providerContractVersion: this.doubleIdentity,
        effectKey: request.effectKey,
        receiptRef: `synthetic:fenced:${request.attemptId}`,
        synthetic: true,
      };
      this.resultsByAttempt.set(attemptKey, suppressed);
      return structuredClone(suppressed);
    }
    const fenced = this.beforeEffect?.(request) ?? null;
    const result = fenced ??
      this.scripted.get(attemptKey) ?? {
        state: 'accepted-for-processing' as const,
        providerContractVersion: this.doubleIdentity,
        effectKey: request.effectKey,
        receiptRef: `synthetic:${request.attemptId}`,
        synthetic: true as const,
      };
    if (result.effectKey !== request.effectKey) {
      throw new SchedulingRecoveryContractError('dispatch result effect identity mismatch');
    }
    this.resultsByAttempt.set(attemptKey, structuredClone(result));
    return structuredClone(result);
  }

  public async lookup(input: {
    readonly tenantId: string;
    readonly attemptId: string;
    readonly effectKey: string;
  }): Promise<ReminderDispatchResult | null> {
    const result = this.resultsByAttempt.get(this.key(input.tenantId, input.attemptId));
    if (result === undefined) return null;
    if (result.effectKey !== input.effectKey) {
      throw new SchedulingRecoveryContractError('lookup effect identity mismatch');
    }
    return structuredClone(result);
  }
}
