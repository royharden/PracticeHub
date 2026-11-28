/**
 * Records the reassignment plan the real coverage helper returns for one window.
 * The result is not an executed reassignment.
 */

import * as coverage from './coverage.js';
import { OnCallError } from './oncall.js';

export interface CoveragePlanObservedV1 {
  readonly status: 'observed';
  readonly plan: readonly coverage.CoverageReassignment[];
}

export interface CoveragePlanRefusedV1 {
  readonly status: 'refused';
  readonly code: 'invalid-coverage';
}

export type CoveragePlanObservationV1 = CoveragePlanObservedV1 | CoveragePlanRefusedV1;

function refused(): CoveragePlanRefusedV1 {
  return Object.freeze({ status: 'refused', code: 'invalid-coverage' });
}

export function observeCoveragePlan(input: {
  readonly window: coverage.CoverageWindow;
  readonly ownedItems: readonly coverage.OwnedItemHandoff[];
}): CoveragePlanObservationV1 {
  try {
    const plan = coverage.planCoverageReassignment(input);
    return Object.freeze({ status: 'observed', plan });
  } catch (error) {
    if (error instanceof OnCallError) return refused();
    throw error;
  }
}
