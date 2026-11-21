/**
 * Records the comparison number the real worklist order returns.
 * An unknown SLA state is refused before that call.
 * The result is not a sorted list.
 */

import * as worklist from './worklist.js';

const knownSlaStates = ['breached', 'escalated', 'approaching', 'none'] as const;

export interface WorklistCompareObservedV1 {
  readonly status: 'observed';
  readonly order: number;
}

export interface WorklistCompareRefusedV1 {
  readonly status: 'refused';
  readonly code: 'invalid-compare';
}

export type WorklistCompareObservationV1 =
  | WorklistCompareObservedV1
  | WorklistCompareRefusedV1;

function refused(): WorklistCompareRefusedV1 {
  return Object.freeze({ status: 'refused', code: 'invalid-compare' });
}

function isKnownSlaState(value: unknown): value is worklist.WorklistSlaState {
  return typeof value === 'string' && (knownSlaStates as readonly string[]).includes(value);
}

function isEntry(value: unknown): value is worklist.WorklistEntry {
  if (typeof value !== 'object' || value === null) return false;
  return isKnownSlaState((value as { readonly slaState?: unknown }).slaState);
}

export function observeWorklistCompare(
  left: unknown,
  right: unknown,
): WorklistCompareObservationV1 {
  if (!isEntry(left) || !isEntry(right)) return refused();
  return Object.freeze({
    status: 'observed',
    order: worklist.compareWorklistEntries(left, right),
  });
}
