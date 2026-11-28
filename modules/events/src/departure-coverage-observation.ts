/**
 * Records the departure plan the real helper returns for one handoff.
 * The result is not an executed departure.
 */

import * as coverage from './coverage.js';
import { OnCallError } from './oncall.js';

export interface DepartureCoverageObservedV1 {
  readonly status: 'observed';
  readonly plan: coverage.DepartureCoveragePlan;
}

export interface DepartureCoverageRefusedV1 {
  readonly status: 'refused';
  readonly code: 'invalid-departure';
}

export type DepartureCoverageObservationV1 =
  | DepartureCoverageObservedV1
  | DepartureCoverageRefusedV1;

function refused(): DepartureCoverageRefusedV1 {
  return Object.freeze({ status: 'refused', code: 'invalid-departure' });
}

export function observeDepartureCoverage(input: {
  readonly handoffId: string;
  readonly departingOwnerRef: string;
  readonly coveringOwnerRef: string;
  readonly vacatedSlots: readonly coverage.DepartureVacate[];
  readonly ownedItems: readonly coverage.OwnedItemHandoff[];
  readonly generatedAt: string;
}): DepartureCoverageObservationV1 {
  try {
    const plan = coverage.planDepartureCoverage(input);
    return Object.freeze({ status: 'observed', plan });
  } catch (error) {
    if (error instanceof OnCallError) return refused();
    throw error;
  }
}
