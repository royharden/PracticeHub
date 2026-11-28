import type { SchedulingRecoveryPortV1 } from './ports.js';
import {
  SchedulingRecoveryContractError,
  assertIso,
  assertNonEmpty,
  assertSafeVersion,
  operationKinds,
  type PendingSchedulingIntent,
  type PendingSchedulingIntentInput,
} from './types.js';

export interface PendingIntentNotice {
  readonly status: 'not-confirmed';
  readonly intent: PendingSchedulingIntent;
  readonly patientPromise: string;
}

export function validatePendingIntent(input: PendingSchedulingIntentInput): void {
  for (const [field, value] of Object.entries({
    tenantId: input.tenantId,
    intentId: input.intentId,
    patientRef: input.patientRef,
    visitRef: input.visitRef,
    providerRef: input.providerRef,
    slotRef: input.slotRef,
    effectKey: input.effectKey,
    idempotencyKey: input.idempotencyKey,
    patientPromise: input.patientPromise,
  })) {
    assertNonEmpty(value, field);
  }
  if (!operationKinds.includes(input.operation)) {
    throw new SchedulingRecoveryContractError(`unknown operation ${String(input.operation)}`);
  }
  if (
    input.resourceRefs.length === 0 ||
    input.resourceRefs.some((ref) => ref.trim().length === 0)
  ) {
    throw new SchedulingRecoveryContractError('resourceRefs must contain non-empty references');
  }
  assertSafeVersion(input.authorityEpoch, 'authorityEpoch');
  assertSafeVersion(input.expectedSourceVersion, 'expectedSourceVersion');
  assertIso(input.requestedAt, 'requestedAt');
  assertIso(input.expiresAt, 'expiresAt');
}

export async function recordOutageIntent(
  port: SchedulingRecoveryPortV1,
  input: PendingSchedulingIntentInput,
): Promise<PendingIntentNotice> {
  if (port.contractVersion !== 'wp040-scheduling-recovery-port/v1') {
    throw new SchedulingRecoveryContractError('unsupported scheduling recovery port version');
  }
  validatePendingIntent(input);
  const intent = await port.recordPendingIntent(input);
  return { status: 'not-confirmed', intent, patientPromise: input.patientPromise };
}
