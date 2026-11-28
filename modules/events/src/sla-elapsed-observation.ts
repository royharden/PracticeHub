/**
 * Records active minutes from the real SLA clock for one synthetic timer.
 * That clock already subtracts accrued pause and clamps at zero.
 * The result is not a timer state and not an escalation.
 */

import * as sla from './sla.js';

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export interface SlaElapsedObservedV1 {
  readonly status: 'observed';
  readonly minutes: number;
}

export interface SlaElapsedRefusedV1 {
  readonly status: 'refused';
  readonly code: 'invalid-elapsed';
}

export type SlaElapsedObservationV1 = SlaElapsedObservedV1 | SlaElapsedRefusedV1;

export interface SlaElapsedRequestV1 {
  readonly timerType: unknown;
  readonly state: unknown;
  readonly startedAt: unknown;
  readonly now: unknown;
  readonly pausedTotalSeconds: unknown;
}

function refused(): SlaElapsedRefusedV1 {
  return Object.freeze({ status: 'refused', code: 'invalid-elapsed' });
}

function isTimerType(value: unknown): value is sla.SlaTimerType {
  return typeof value === 'string' && (sla.slaTimerTypes as readonly string[]).includes(value);
}

function isState(value: unknown): value is sla.SlaTimerState {
  return typeof value === 'string' && (sla.slaTimerStates as readonly string[]).includes(value);
}

function isInstant(value: unknown): value is string {
  return typeof value === 'string' && ISO_UTC.test(value) && !Number.isNaN(Date.parse(value));
}

function isPausedSeconds(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

export function observeSlaElapsed(input: SlaElapsedRequestV1): SlaElapsedObservationV1 {
  try {
    const timerType = input.timerType;
    const state = input.state;
    const startedAt = input.startedAt;
    const now = input.now;
    const pausedTotalSeconds = input.pausedTotalSeconds;
    if (
      !isTimerType(timerType) ||
      !isState(state) ||
      !isPausedSeconds(pausedTotalSeconds) ||
      !isInstant(startedAt) ||
      !isInstant(now)
    ) {
      return refused();
    }
    const minutes = sla.activeElapsedMinutes(
      {
        timerType,
        state,
        startedAt,
        dueAt: startedAt,
        pausedTotalSeconds,
      },
      now,
    );
    return Object.freeze({ status: 'observed', minutes });
  } catch {
    return refused();
  }
}
