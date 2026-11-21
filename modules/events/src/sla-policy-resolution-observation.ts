/**
 * Records the SLA policy the real resolver selects for one tier on one date.
 * The result is not a published policy.
 */

import * as sla from './sla.js';

export interface SlaPolicyResolutionObservedV1 {
  readonly status: 'observed';
  readonly policy: sla.SlaPolicy | null;
}

export interface SlaPolicyResolutionRefusedV1 {
  readonly status: 'refused';
  readonly code: 'invalid-resolution';
}

export type SlaPolicyResolutionObservationV1 =
  | SlaPolicyResolutionObservedV1
  | SlaPolicyResolutionRefusedV1;

const calendarDate = /^\d{4}-\d{2}-\d{2}$/;

function refused(): SlaPolicyResolutionRefusedV1 {
  return Object.freeze({ status: 'refused', code: 'invalid-resolution' });
}

export function observeSlaPolicyResolution(
  policies: readonly sla.SlaPolicy[],
  memberTier: string,
  asOf: string,
): SlaPolicyResolutionObservationV1 {
  if (typeof asOf !== 'string' || !calendarDate.test(asOf)) return refused();
  if (typeof memberTier !== 'string' || !Array.isArray(policies)) return refused();
  try {
    const selected = sla.resolveSlaPolicy(policies, memberTier, asOf);
    return Object.freeze({ status: 'observed', policy: selected ?? null });
  } catch {
    return refused();
  }
}
