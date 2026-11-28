/**
 * Records the instant the real SLA clock shift returns.
 * The result is not a timer.
 */

import { addSeconds } from './sla.js';

export interface SlaAddSecondsObserved {
  readonly status: 'observed';
  readonly instant: string;
}

export interface SlaAddSecondsRefused {
  readonly status: 'refused';
  readonly code: 'invalid-instant';
}

export type SlaAddSecondsObservation = SlaAddSecondsObserved | SlaAddSecondsRefused;

const isoInstantPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

function refused(): SlaAddSecondsRefused {
  return Object.freeze({ status: 'refused', code: 'invalid-instant' });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isIsoInstant(value: unknown): value is string {
  return (
    typeof value === 'string' && isoInstantPattern.test(value) && !Number.isNaN(Date.parse(value))
  );
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Refuse before addSeconds. This does not round or start a timer. */
export function observeSlaAddSeconds(input: unknown): SlaAddSecondsObservation {
  if (!isRecord(input)) return refused();
  const instant = input['instant'];
  const seconds = input['seconds'];
  if (!isIsoInstant(instant) || !isFiniteNumber(seconds)) return refused();
  return Object.freeze({ status: 'observed', instant: addSeconds(instant, seconds) });
}
