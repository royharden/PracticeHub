/**
 * Records the projection the real open helper builds before any event.
 * The result is not a folded log.
 */

import * as workitem from './workitem.js';

export interface InitialWorkItemObservedV1 {
  readonly status: 'observed';
  readonly item: workitem.WorkItem;
}

export interface InitialWorkItemRefusedV1 {
  readonly status: 'refused';
  readonly code: 'invalid-open';
}

export type InitialWorkItemObservationV1 = InitialWorkItemObservedV1 | InitialWorkItemRefusedV1;

export interface InitialWorkItemOpenRequestV1 {
  readonly workItemId: unknown;
  readonly origin: unknown;
  readonly subjectRef?: unknown;
  readonly purpose: unknown;
  readonly risk: unknown;
  readonly serviceTier: unknown;
  readonly slaPolicyId: unknown;
  readonly policyVersion: unknown;
  readonly responseDueAt: unknown;
  readonly poolId: unknown;
  readonly openedAt: unknown;
}

function refused(): InitialWorkItemRefusedV1 {
  return Object.freeze({ status: 'refused', code: 'invalid-open' });
}

function isOrigin(value: unknown): value is workitem.WorkItemOrigin {
  return (
    typeof value === 'string' && (workitem.workItemOrigins as readonly string[]).includes(value)
  );
}

function isRisk(value: unknown): value is workitem.WorkItemRisk {
  return typeof value === 'string' && (workitem.workItemRisks as readonly string[]).includes(value);
}

export function observeInitialWorkItem(
  open: InitialWorkItemOpenRequestV1,
): InitialWorkItemObservationV1 {
  try {
    const origin = open.origin;
    const risk = open.risk;
    if (!isOrigin(origin) || !isRisk(risk)) {
      return refused();
    }
    const item = workitem.initialWorkItem(open as workitem.WorkItemOpen);
    return Object.freeze({ status: 'observed', item });
  } catch {
    return refused();
  }
}
