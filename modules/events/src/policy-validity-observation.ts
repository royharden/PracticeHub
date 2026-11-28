/**
 * Records whether one synthetic SLA policy passes the real validator.
 * The result is not a published policy.
 */

import * as sla from './sla.js';

export interface SlaPolicyValidityObservedV1 {
  readonly status: 'observed';
  readonly valid: true;
}

export interface SlaPolicyValidityRefusedV1 {
  readonly status: 'refused';
  readonly code: 'invalid-policy';
}

export type SlaPolicyValidityObservationV1 =
  | SlaPolicyValidityObservedV1
  | SlaPolicyValidityRefusedV1;

function refused(): SlaPolicyValidityRefusedV1 {
  return Object.freeze({ status: 'refused', code: 'invalid-policy' });
}

export function observeSlaPolicyValidity(policy: sla.SlaPolicy): SlaPolicyValidityObservationV1 {
  try {
    sla.assertPolicyValid(policy);
  } catch (error) {
    if (error instanceof sla.SlaError) {
      return refused();
    }
    throw error;
  }
  return Object.freeze({ status: 'observed', valid: true });
}
