/**
 * Records the target minutes the real SLA helper exposes for one timer type.
 * The result is not a started timer and not an escalation.
 */

import {
  slaTimerTypes,
  targetMinutesFor,
  type SlaPolicy,
  type SlaTimerType,
} from './sla.js';

export interface SlaTargetObserved {
  readonly status: 'observed';
  readonly timerType: SlaTimerType;
  readonly minutes: number | null;
}

export interface SlaTargetRefused {
  readonly status: 'refused';
  readonly code: 'invalid-target';
}

export type SlaTargetObservation = SlaTargetObserved | SlaTargetRefused;

function refused(): SlaTargetRefused {
  return Object.freeze({ status: 'refused', code: 'invalid-target' });
}

function isTimerType(value: unknown): value is SlaTimerType {
  return typeof value === 'string' && (slaTimerTypes as readonly string[]).includes(value);
}

function guardValue(policy: SlaPolicy, timerType: SlaTimerType): unknown {
  if (timerType === 'first_response') return policy.firstResponseTargetMinutes;
  if (timerType === 'next_response') return policy.nextResponseTargetMinutes;
  return policy.resolutionTargetMinutes;
}

function acceptable(timerType: SlaTimerType, raw: unknown): boolean {
  if (timerType === 'resolution' && raw === null) return true;
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 0;
}

export function observeSlaTarget(policy: SlaPolicy, timerType: unknown): SlaTargetObservation {
  if (!isTimerType(timerType)) return refused();
  let raw: unknown;
  try {
    raw = guardValue(policy, timerType);
  } catch {
    return refused();
  }
  if (!acceptable(timerType, raw)) return refused();
  try {
    const minutes = targetMinutesFor(policy, timerType);
    return Object.freeze({ status: 'observed', timerType, minutes });
  } catch {
    return refused();
  }
}
