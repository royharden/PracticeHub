/**
 * Pure projection of one refresh outcome onto the previous activation snapshot.
 * Admitted is a copy, not an execution grant and not a transition.
 * FWD-WP077-AUTHORITATIVE-EXECUTION remains the real refresh port.
 */
import type { ActivationConsoleSnapshotV1 } from './activation-console-read-model.js';

export const REFRESH_REFUSED_TEXT = 'Refresh refused.' as const;

export interface ActivationRefreshRejectedV1 {
  readonly outcome: 'rejected';
  readonly error?: unknown;
}

export interface ActivationRefreshResolvedV1 {
  readonly outcome: 'resolved';
  readonly snapshot: ActivationConsoleSnapshotV1;
}

export type ActivationRefreshOutcomeV1 = ActivationRefreshRejectedV1 | ActivationRefreshResolvedV1;

export interface ActivationRefreshRetainedV1 {
  readonly status: 'retained';
  readonly code: 'refresh-unavailable' | 'tenant-mismatch';
  readonly publicText: typeof REFRESH_REFUSED_TEXT;
  readonly snapshot: ActivationConsoleSnapshotV1;
}

export interface ActivationRefreshAdmittedV1 {
  readonly status: 'admitted';
  readonly snapshot: ActivationConsoleSnapshotV1;
}

export type ActivationRefreshProjectionV1 =
  ActivationRefreshRetainedV1 | ActivationRefreshAdmittedV1;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function blank(value: string): boolean {
  return value.trim() === '';
}

function stringList(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    return undefined;
  }
  return Object.freeze([...value]);
}

function copySnapshot(snapshot: ActivationConsoleSnapshotV1): ActivationConsoleSnapshotV1 {
  const modules = snapshot.modules.map((module) => {
    const allowedTransitions = module.allowedTransitions.map((transition) =>
      Object.freeze({
        targetState: transition.targetState,
        permitted: transition.permitted,
        reasons: Object.freeze([...transition.reasons]),
        requiredApprovals: Object.freeze([...transition.requiredApprovals]),
        requiredEvidence: Object.freeze([...transition.requiredEvidence]),
      }),
    );
    return Object.freeze({
      moduleId: module.moduleId,
      currentState: module.currentState,
      allowedTransitions: Object.freeze(allowedTransitions),
    });
  });
  return Object.freeze({
    tenantId: snapshot.tenantId,
    modules: Object.freeze(modules),
  });
}

function retained(
  code: ActivationRefreshRetainedV1['code'],
  snapshot: ActivationConsoleSnapshotV1,
): ActivationRefreshRetainedV1 {
  return Object.freeze({
    status: 'retained',
    code,
    publicText: REFRESH_REFUSED_TEXT,
    snapshot,
  });
}

function copyResolved(snapshot: Record<string, unknown>): ActivationConsoleSnapshotV1 | undefined {
  const modulesValue = snapshot['modules'];
  if (typeof snapshot['tenantId'] !== 'string' || !Array.isArray(modulesValue)) {
    return undefined;
  }
  const modules = [];
  for (const module of modulesValue) {
    if (
      !isRecord(module) ||
      typeof module['moduleId'] !== 'string' ||
      typeof module['currentState'] !== 'string' ||
      !Array.isArray(module['allowedTransitions'])
    ) {
      return undefined;
    }
    const allowedTransitions = [];
    for (const transition of module['allowedTransitions']) {
      if (
        !isRecord(transition) ||
        typeof transition['targetState'] !== 'string' ||
        typeof transition['permitted'] !== 'boolean'
      ) {
        return undefined;
      }
      const reasons = stringList(transition['reasons']);
      const requiredApprovals = stringList(transition['requiredApprovals']);
      const requiredEvidence = stringList(transition['requiredEvidence']);
      if (
        reasons === undefined ||
        requiredApprovals === undefined ||
        requiredEvidence === undefined
      ) {
        return undefined;
      }
      allowedTransitions.push(
        Object.freeze({
          targetState: transition['targetState'],
          permitted: transition['permitted'],
          reasons,
          requiredApprovals,
          requiredEvidence,
        }),
      );
    }
    modules.push(
      Object.freeze({
        moduleId: module['moduleId'],
        currentState: module['currentState'],
        allowedTransitions: Object.freeze(allowedTransitions),
      }),
    );
  }
  return Object.freeze({
    tenantId: snapshot['tenantId'],
    modules: Object.freeze(modules),
  });
}

/**
 * Projects a refresh outcome. Rejected, thrown, and malformed outcomes keep the
 * previous snapshot. A foreign or blank tenant is not copied into the result.
 */
export function projectActivationConsoleRefreshRefusalV1(
  boundTenantId: string,
  previous: ActivationConsoleSnapshotV1,
  outcome: unknown,
): ActivationRefreshProjectionV1 {
  const previousCopy = copySnapshot(previous);
  if (blank(boundTenantId)) {
    return retained('tenant-mismatch', previousCopy);
  }
  try {
    if (!isRecord(outcome) || outcome['outcome'] === 'rejected') {
      return retained('refresh-unavailable', previousCopy);
    }
    if (outcome['outcome'] !== 'resolved') {
      return retained('refresh-unavailable', previousCopy);
    }
    const snapshot = outcome['snapshot'];
    if (!isRecord(snapshot) || typeof snapshot['tenantId'] !== 'string') {
      return retained('refresh-unavailable', previousCopy);
    }
    if (blank(snapshot['tenantId']) || snapshot['tenantId'] !== boundTenantId) {
      return retained('tenant-mismatch', previousCopy);
    }
    const admitted = copyResolved(snapshot);
    if (admitted === undefined) {
      return retained('refresh-unavailable', previousCopy);
    }
    return Object.freeze({ status: 'admitted', snapshot: admitted });
  } catch {
    return retained('refresh-unavailable', previousCopy);
  }
}
