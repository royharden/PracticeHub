/**
 * Records which synthetic on-call rotation is effective for one location
 * on one caller-supplied calendar date. The result is not a published rotation.
 */

import * as oncall from './oncall.js';

const CALENDAR_DATE = /^\d{4}-\d{2}-\d{2}$/;

export interface RotationResolutionObservedV1 {
  readonly status: 'observed';
  readonly rotation: oncall.OnCallRotation | null;
}

export interface RotationResolutionRefusedV1 {
  readonly status: 'refused';
  readonly code: 'invalid-rotation';
}

export type RotationResolutionObservationV1 =
  | RotationResolutionObservedV1
  | RotationResolutionRefusedV1;

export interface RotationResolutionRequestV1 {
  readonly rotations: unknown;
  readonly locationId: unknown;
  readonly asOf?: unknown;
}

function refused(): RotationResolutionRefusedV1 {
  return Object.freeze({ status: 'refused', code: 'invalid-rotation' });
}

function isCalendarDate(value: unknown): value is string {
  return typeof value === 'string' && CALENDAR_DATE.test(value);
}

export function observeRotationResolution(
  input: RotationResolutionRequestV1,
): RotationResolutionObservationV1 {
  let asOf: string;
  try {
    if (!isCalendarDate(input.asOf)) {
      return refused();
    }
    asOf = input.asOf;
  } catch {
    return refused();
  }
  try {
    const rotation = oncall.resolveEffectiveRotation(
      input.rotations as readonly oncall.OnCallRotation[],
      input.locationId as string,
      asOf,
    );
    if (rotation === undefined) {
      return Object.freeze({ status: 'observed', rotation: null });
    }
    return Object.freeze({ status: 'observed', rotation });
  } catch (error) {
    if (error instanceof oncall.OnCallError) {
      return refused();
    }
    throw error;
  }
}
