/** Pure pending action. Pending is not accepted, executed, or persisted. */
import {
  capabilityStates,
  initialCapabilityDimensions,
  type CapabilityApproval,
  type CapabilityDimension,
  type CapabilityId,
  type CapabilityScope,
  type CapabilityState,
  type CapabilityTransitionDenial,
  type CapabilityTransitionRequest,
} from './capability.js';
import { type ActivationConsolePreparationV1 } from './activation-console-request-preparation.js';

export const activationConsoleActionUnreadableCode = 'action-request-unreadable';

export type ActivationConsoleActionRequestV1 =
  | {
      readonly status: 'pending';
      readonly label: 'pending';
      readonly tenantId: string;
      readonly request: CapabilityTransitionRequest;
    }
  | {
      readonly status: 'not-staged';
      readonly reasons: readonly CapabilityTransitionDenial[];
    };

const notStaged = (): ActivationConsoleActionRequestV1 => ({
  status: 'not-staged',
  reasons: [
    {
      code: activationConsoleActionUnreadableCode,
      message: activationConsoleActionUnreadableCode,
    },
  ],
});

function isPlain(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function own(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function bounded(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

function isCapabilityId(value: unknown): value is CapabilityId {
  if (!bounded(value)) return false;
  const dot = value.indexOf('.');
  return dot > 0 && dot < value.length - 1;
}

function isState(value: unknown): value is CapabilityState {
  return capabilityStates.some((state) => state === value);
}

function copyScope(value: unknown): CapabilityScope | undefined {
  if (!isPlain(value)) return undefined;
  const scope: Partial<Record<CapabilityDimension, string>> = {};
  for (const dimension of initialCapabilityDimensions) {
    if (!Object.hasOwn(value, dimension)) continue;
    const entry = value[dimension];
    if (!bounded(entry)) return undefined;
    scope[dimension] = entry;
  }
  return scope;
}

function copyApprovals(value: unknown): readonly CapabilityApproval[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const approvals: CapabilityApproval[] = [];
  for (const item of value) {
    if (!isPlain(item)) return undefined;
    const approverRef = own(item, 'approverRef');
    const role = own(item, 'role');
    if (!bounded(approverRef) || !bounded(role)) return undefined;
    approvals.push({ approverRef, role });
  }
  return approvals;
}

function copyEvidence(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const evidenceRefs: string[] = [];
  for (const item of value) {
    if (!bounded(item)) return undefined;
    evidenceRefs.push(item);
  }
  return evidenceRefs;
}

function copyOptional(record: Record<string, unknown>, key: string): string | undefined | null {
  if (!Object.hasOwn(record, key)) return undefined;
  const value = record[key];
  if (value === undefined) return undefined;
  return bounded(value) ? value : null;
}

function stageRefused(record: Record<string, unknown>): ActivationConsoleActionRequestV1 {
  const reasons = own(record, 'reasons');
  if (!Array.isArray(reasons) || reasons.length === 0) return notStaged();
  const copied: CapabilityTransitionDenial[] = [];
  for (const reason of reasons) {
    if (!isPlain(reason)) return notStaged();
    const code = own(reason, 'code');
    const message = own(reason, 'message');
    if (!bounded(code) || !bounded(message)) return notStaged();
    copied.push({ code, message });
  }
  return { status: 'not-staged', reasons: copied };
}

function stagePrepared(record: Record<string, unknown>): ActivationConsoleActionRequestV1 {
  const requestRecord = own(record, 'request');
  if (!isPlain(requestRecord)) return notStaged();
  const tenantId = own(requestRecord, 'tenantId');
  const capabilityId = own(requestRecord, 'capabilityId');
  const fromState = own(requestRecord, 'fromState');
  const toState = own(requestRecord, 'toState');
  const initiatorRef = own(requestRecord, 'initiatorRef');
  const scope = copyScope(own(requestRecord, 'scope'));
  const approvals = copyApprovals(own(requestRecord, 'approvals'));
  const evidenceRefs = copyEvidence(own(requestRecord, 'evidenceRefs'));
  const rollbackRef = copyOptional(requestRecord, 'rollbackRef');
  const reviewRef = copyOptional(requestRecord, 'reviewRef');
  const reason = copyOptional(requestRecord, 'reason');
  const targetRaw = copyOptional(requestRecord, 'targetCapabilityId');
  if (
    !bounded(tenantId) ||
    !isCapabilityId(capabilityId) ||
    scope === undefined ||
    !isState(fromState) ||
    !isState(toState) ||
    !bounded(initiatorRef) ||
    approvals === undefined ||
    evidenceRefs === undefined ||
    rollbackRef === null ||
    reviewRef === null ||
    reason === null ||
    (targetRaw !== undefined && (targetRaw === null || !isCapabilityId(targetRaw)))
  ) {
    return notStaged();
  }
  const targetCapabilityId = targetRaw === undefined ? undefined : targetRaw;
  const request: CapabilityTransitionRequest = {
    tenantId,
    capabilityId,
    scope,
    fromState,
    toState,
    initiatorRef,
    approvals,
    evidenceRefs,
    ...(rollbackRef !== undefined ? { rollbackRef } : {}),
    ...(reviewRef !== undefined ? { reviewRef } : {}),
    ...(targetCapabilityId !== undefined ? { targetCapabilityId } : {}),
    ...(reason !== undefined ? { reason } : {}),
  };
  return { status: 'pending', label: 'pending', tenantId, request };
}

function stage(value: unknown): ActivationConsoleActionRequestV1 {
  if (!isPlain(value)) return notStaged();
  const status = own(value, 'status');
  if (status === 'refused') return stageRefused(value);
  if (status === 'prepared') return stagePrepared(value);
  return notStaged();
}

/**
 * Turns an already prepared activation transition into a pending action request.
 * Tenant is copied only from the prepared request. Client tenant and authority
 * fields are ignored. A throw or malformed value becomes one fixed not-staged
 * code, and exception text is not copied.
 */
export function requestActivationConsoleActionV1(
  source: ActivationConsolePreparationV1 | (() => ActivationConsolePreparationV1),
): ActivationConsoleActionRequestV1 {
  try {
    return stage(typeof source === 'function' ? source() : source);
  } catch {
    return notStaged();
  }
}
