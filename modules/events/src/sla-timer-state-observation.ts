/**
 * Records the state the real SLA timer function returns for one synthetic timer.
 * The result is not a due instant and not an escalation.
 */

import { computeTimerState, slaTimerStates, slaTimerTypes } from './sla.js';
import type { SlaTimer, SlaTimerState } from './sla.js';

export interface SlaTimerStateObserved {
  readonly status: 'observed';
  readonly state: SlaTimerState;
}

export interface SlaTimerStateRefused {
  readonly status: 'refused';
  readonly code: 'invalid-state';
}

export type SlaTimerStateObservation = SlaTimerStateObserved | SlaTimerStateRefused;

const isoInstantPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

function refused(): SlaTimerStateRefused {
  return Object.freeze({ status: 'refused', code: 'invalid-state' });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isListed<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value);
}

function isIsoInstant(value: unknown): value is string {
  return (
    typeof value === 'string' && isoInstantPattern.test(value) && !Number.isNaN(Date.parse(value))
  );
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function parseTimer(value: unknown): SlaTimer | null {
  if (!isRecord(value)) return null;
  const timerType = value['timerType'];
  const state = value['state'];
  const startedAt = value['startedAt'];
  const dueAt = value['dueAt'];
  const pausedTotalSeconds = value['pausedTotalSeconds'];
  if (!isListed(timerType, slaTimerTypes) || !isListed(state, slaTimerStates)) return null;
  if (!isIsoInstant(startedAt) || !isIsoInstant(dueAt) || !isNonNegativeInteger(pausedTotalSeconds))
    return null;
  return { timerType, startedAt, dueAt, pausedTotalSeconds, state };
}

/** Refuse before computeTimerState, including instants met and paused would not read. */
export function observeSlaTimerState(timer: unknown, now: unknown): SlaTimerStateObservation {
  const parsed = parseTimer(timer);
  if (parsed === null || !isIsoInstant(now)) return refused();
  return Object.freeze({ status: 'observed', state: computeTimerState(parsed, now) });
}
