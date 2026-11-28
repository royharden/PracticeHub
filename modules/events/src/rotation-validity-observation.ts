/**
 * Records whether one synthetic on-call rotation passes the real validator.
 * The result is not a published rotation.
 */

import * as oncall from './oncall.js';

export interface RotationValidityObservedV1 {
  readonly status: 'observed';
  readonly valid: true;
}

export interface RotationValidityRefusedV1 {
  readonly status: 'refused';
  readonly code: 'invalid-rotation';
}

export type RotationValidityObservationV1 =
  | RotationValidityObservedV1
  | RotationValidityRefusedV1;

function refused(): RotationValidityRefusedV1 {
  return Object.freeze({ status: 'refused', code: 'invalid-rotation' });
}

export function observeRotationValidity(
  rotation: oncall.OnCallRotation,
): RotationValidityObservationV1 {
  try {
    oncall.assertRotationValid(rotation);
  } catch (error) {
    if (error instanceof oncall.OnCallError) {
      return refused();
    }
    throw error;
  }
  return Object.freeze({ status: 'observed', valid: true });
}
