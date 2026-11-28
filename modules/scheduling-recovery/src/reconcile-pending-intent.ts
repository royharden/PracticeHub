import type { SchedulingRecoveryPortV1 } from './ports.js';
import { captureRawEvidence } from './identity.js';
import {
  SchedulingRecoveryContractError,
  assertIso,
  assertSafeVersion,
  operationKinds,
  type AuthorityOutcome,
  type EscalationDescriptor,
  type PendingSchedulingIntent,
  type RawEvidence,
} from './types.js';

const authorityKinds = new Set([
  'committed',
  'cancelled',
  'not-found',
  'conflict',
  'unavailable',
  'unknown',
  'version-drift',
  'malformed',
]);

function malformedOutcome(
  intent: PendingSchedulingIntent,
  evidence: RawEvidence,
): AuthorityOutcome {
  return {
    kind: 'malformed',
    tenantId: intent.tenantId,
    patientRef: intent.patientRef,
    visitRef: intent.visitRef,
    operation: intent.operation,
    idempotencyKey: intent.idempotencyKey,
    providerContractVersion: 'invalid-authority-output',
    authorityEpoch: intent.authorityEpoch,
    sourceVersion: intent.expectedSourceVersion,
    effectKey: intent.effectKey,
    synthetic: true,
    rawEvidenceRef: evidence.ref,
    rawEvidenceHash: evidence.sha256,
  };
}

function validateAuthorityOutcome(
  intent: PendingSchedulingIntent,
  candidate: unknown,
  evidence: RawEvidence,
): { readonly outcome: AuthorityOutcome; readonly valid: boolean } {
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
    return { outcome: malformedOutcome(intent, evidence), valid: false };
  }
  const value = candidate as Record<string, unknown>;
  const baseKeys = [
    'kind',
    'tenantId',
    'patientRef',
    'visitRef',
    'operation',
    'idempotencyKey',
    'providerContractVersion',
    'authorityEpoch',
    'sourceVersion',
    'effectKey',
    'synthetic',
  ];
  const kindKeys: Record<string, readonly string[]> = {
    committed: ['receiptRef'],
    cancelled: ['receiptRef'],
    'not-found': ['definitiveNegative', 'evidenceCursor'],
    conflict: [],
    unavailable: [],
    unknown: [],
    'version-drift': ['rawEvidenceRef', 'rawEvidenceHash'],
    malformed: ['rawEvidenceRef', 'rawEvidenceHash'],
  };
  const kind = value.kind;
  if (typeof kind !== 'string' || !authorityKinds.has(kind)) {
    return { outcome: malformedOutcome(intent, evidence), valid: false };
  }
  const allowed = new Set([...baseKeys, ...(kindKeys[kind] ?? [])]);
  const nonEmptyIdentity = [
    value.tenantId,
    value.patientRef,
    value.visitRef,
    value.idempotencyKey,
    value.providerContractVersion,
    value.effectKey,
  ].every((item) => typeof item === 'string' && item.trim().length > 0);
  const variantValid =
    (kind === 'committed' || kind === 'cancelled'
      ? typeof value.receiptRef === 'string' && value.receiptRef.trim().length > 0
      : true) &&
    (kind === 'not-found'
      ? typeof value.definitiveNegative === 'boolean' &&
        (value.evidenceCursor === undefined ||
          (typeof value.evidenceCursor === 'string' && value.evidenceCursor.trim().length > 0))
      : true) &&
    (kind === 'version-drift' || kind === 'malformed'
      ? typeof value.rawEvidenceRef === 'string' &&
        value.rawEvidenceRef.trim().length > 0 &&
        typeof value.rawEvidenceHash === 'string' &&
        value.rawEvidenceHash.trim().length > 0
      : true);
  if (
    !Object.keys(value).every((key) => allowed.has(key)) ||
    !baseKeys.every((key) => key in value) ||
    !nonEmptyIdentity ||
    typeof value.operation !== 'string' ||
    !operationKinds.includes(value.operation as (typeof operationKinds)[number]) ||
    !Number.isSafeInteger(value.authorityEpoch) ||
    !Number.isSafeInteger(value.sourceVersion) ||
    value.synthetic !== true ||
    !variantValid
  ) {
    return { outcome: malformedOutcome(intent, evidence), valid: false };
  }
  return { outcome: candidate as AuthorityOutcome, valid: true };
}

export interface ReconcilePolicy {
  readonly maxAttempts: number;
  readonly pinnedProviderContractVersion: string;
  readonly now: string;
  readonly leaseExpiresAt: string;
  readonly retryAt: (attempt: number) => string;
}

export type ReconcileResult =
  | { readonly kind: 'lease-lost' }
  | { readonly kind: 'closed'; readonly intent: PendingSchedulingIntent }
  | { readonly kind: 'pending'; readonly intent: PendingSchedulingIntent }
  | {
      readonly kind: 'escalated';
      readonly intent: PendingSchedulingIntent;
      readonly escalation: EscalationDescriptor;
    };

function escalation(
  intent: PendingSchedulingIntent,
  history: readonly string[],
  rawEvidence: RawEvidence,
): EscalationDescriptor {
  return {
    owner: 'WP-022',
    audience: ['operations', 'IT'],
    escalationKey: `scheduling-recovery:${intent.tenantId}:${intent.intentId}`,
    tenantId: intent.tenantId,
    intentId: intent.intentId,
    patientRef: intent.patientRef,
    visitRef: intent.visitRef,
    operation: intent.operation,
    idempotencyKey: intent.idempotencyKey,
    effectKey: intent.effectKey,
    patientPromise: intent.patientPromise,
    history,
    safeNextStep: 'Verify authoritative scheduling state before any new mutation.',
    retryRequired: true,
    rawEvidence,
  };
}

function evidenceLines(outcome: AuthorityOutcome, rawEvidence: RawEvidence): string[] {
  return [
    `outcome:${outcome.kind}`,
    `provider-contract:${outcome.providerContractVersion}`,
    `raw-evidence-ref:${rawEvidence.ref}`,
    `raw-evidence:${rawEvidence.sha256}`,
    ...(rawEvidence.providerEvidenceRef === undefined
      ? []
      : [`provider-evidence-ref:${rawEvidence.providerEvidenceRef}`]),
    ...(rawEvidence.providerAssertedHash === undefined
      ? []
      : [`provider-asserted-hash:${rawEvidence.providerAssertedHash}`]),
    ...(outcome.kind === 'committed' || outcome.kind === 'cancelled'
      ? [`receipt-ref:${outcome.receiptRef}`]
      : []),
  ];
}

export async function reconcilePendingIntent(
  port: SchedulingRecoveryPortV1,
  tenantId: string,
  intentId: string,
  expectedVersion: number,
  leaseId: string,
  policy: ReconcilePolicy,
): Promise<ReconcileResult> {
  if (port.contractVersion !== 'wp040-scheduling-recovery-port/v1') {
    throw new SchedulingRecoveryContractError('unsupported scheduling recovery port version');
  }
  assertSafeVersion(expectedVersion, 'expectedVersion');
  if (!Number.isSafeInteger(policy.maxAttempts) || policy.maxAttempts <= 0) {
    throw new SchedulingRecoveryContractError('maxAttempts must be a positive safe integer');
  }
  assertIso(policy.now, 'policy.now');
  assertIso(policy.leaseExpiresAt, 'policy.leaseExpiresAt');
  if (Date.parse(policy.leaseExpiresAt) <= Date.parse(policy.now)) {
    throw new SchedulingRecoveryContractError('lease must expire after policy.now');
  }
  if (
    !(await port.claimIntent({
      tenantId,
      intentId,
      expectedVersion,
      leaseId,
      now: policy.now,
      leaseExpiresAt: policy.leaseExpiresAt,
    }))
  ) {
    return { kind: 'lease-lost' };
  }
  const intent = await port.readIntent({ tenantId, intentId });
  if (intent === null) {
    return { kind: 'lease-lost' };
  }
  if (intent.tenantId !== tenantId || intent.intentId !== intentId) {
    throw new SchedulingRecoveryContractError('recovery store returned foreign intent identity');
  }
  if (intent.state === 'committed-once' || intent.state === 'cancelled') {
    return { kind: 'closed', intent };
  }
  if (intent.state === 'human-repair') {
    return { kind: 'lease-lost' };
  }
  let candidate: unknown;
  try {
    candidate = await port.readAuthoritativeOutcome(intent);
  } catch (error) {
    candidate = { readError: error instanceof Error ? error.message : String(error) };
  }
  // The evidence hash is computed here over the envelope actually received, never taken from it.
  const captured = captureRawEvidence(
    `authority-output:${tenantId}:${intentId}:v${intent.version}`,
    candidate,
  );
  const { outcome, valid } = validateAuthorityOutcome(intent, candidate, captured);
  const rawEvidence: RawEvidence =
    valid && (outcome.kind === 'version-drift' || outcome.kind === 'malformed')
      ? {
          ...captured,
          providerEvidenceRef: outcome.rawEvidenceRef,
          providerAssertedHash: outcome.rawEvidenceHash,
        }
      : captured;
  const lines = evidenceLines(outcome, rawEvidence);

  const escalate = async (current: readonly string[]): Promise<ReconcileResult> => {
    const item = escalation(intent, [...intent.evidenceHistory, ...current], rawEvidence);
    const updated = await port.applyDisposition({
      intentId,
      tenantId,
      expectedVersion: intent.version,
      leaseId,
      state: 'human-repair',
      evidenceRef: current.join('|'),
      escalation: item,
      rawEvidence,
    });
    return { kind: 'escalated', intent: updated, escalation: item };
  };

  // X-18: any envelope not from the pinned provider contract version is fenced with its evidence,
  // including a well-formed success envelope; the effect may have landed, so it is never accepted.
  if (
    outcome.kind === 'version-drift' ||
    outcome.kind === 'malformed' ||
    outcome.providerContractVersion !== policy.pinnedProviderContractVersion
  ) {
    return escalate([
      outcome.kind === 'malformed' ? 'authority-output-invalid' : 'x18-version-drift-fenced',
      ...lines,
    ]);
  }

  const identityMatches =
    outcome.synthetic === true &&
    Number.isSafeInteger(outcome.authorityEpoch) &&
    Number.isSafeInteger(outcome.sourceVersion) &&
    outcome.tenantId === intent.tenantId &&
    outcome.patientRef === intent.patientRef &&
    outcome.visitRef === intent.visitRef &&
    outcome.operation === intent.operation &&
    outcome.idempotencyKey === intent.idempotencyKey &&
    outcome.effectKey === intent.effectKey &&
    outcome.authorityEpoch === intent.authorityEpoch &&
    outcome.sourceVersion >= intent.expectedSourceVersion;

  if (
    !identityMatches ||
    outcome.kind === 'conflict' ||
    (outcome.kind === 'cancelled' && intent.operation !== 'cancel')
  ) {
    return escalate(['authority-identity-or-version-conflict', ...lines]);
  }

  if (
    outcome.kind === 'committed' ||
    (outcome.kind === 'cancelled' && intent.operation === 'cancel')
  ) {
    const updated = await port.applyDisposition({
      intentId,
      tenantId,
      expectedVersion: intent.version,
      leaseId,
      state: intent.operation === 'cancel' ? 'cancelled' : 'committed-once',
      evidenceRef: outcome.receiptRef,
    });
    return { kind: 'closed', intent: updated };
  }

  if (
    outcome.kind === 'not-found' &&
    intent.operation === 'cancel' &&
    outcome.definitiveNegative &&
    outcome.evidenceCursor !== undefined
  ) {
    const updated = await port.applyDisposition({
      intentId,
      tenantId,
      expectedVersion: intent.version,
      leaseId,
      state: 'cancelled',
      evidenceRef: outcome.evidenceCursor,
    });
    return { kind: 'closed', intent: updated };
  }

  // REQ-PLAT-006 AC3: unresolved divergence escalates once its SLA (the intent's expiry) is reached.
  const slaDeadline = Date.parse(intent.expiresAt);
  if (!Number.isFinite(slaDeadline) || Date.parse(policy.now) >= slaDeadline) {
    return escalate([`sla-expired:${intent.expiresAt}`, `outcome:${outcome.kind}`]);
  }
  const nextAttempt = intent.attemptCount + 1;
  if (nextAttempt >= policy.maxAttempts) {
    return escalate([`retry-limit:${policy.maxAttempts}`, `outcome:${outcome.kind}`]);
  }
  const nextAttemptAt = policy.retryAt(nextAttempt);
  assertIso(nextAttemptAt, 'retryAt result');
  if (Date.parse(nextAttemptAt) <= Date.parse(policy.now)) {
    throw new SchedulingRecoveryContractError('retryAt must advance beyond policy.now');
  }
  const updated = await port.applyDisposition({
    intentId,
    tenantId,
    expectedVersion: intent.version,
    leaseId,
    state: 'reconciliation-required',
    evidenceRef: `outcome:${outcome.kind}`,
    nextAttemptAt,
  });
  return { kind: 'pending', intent: updated };
}
