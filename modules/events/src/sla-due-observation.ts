/**
 * Records one SLA due instant from the real due helper.
 * The result is not a started timer, an escalation, or authority to page.
 */

import {
  dueAtFor,
  slaTimerTypes,
  targetMinutesFor,
  type SlaPolicy,
  type SlaTimerType,
} from './sla.js';

export const slaDueRefusalCodes = ['target-undefined', 'invalid-instant', 'invalid-timer'] as const;
export type SlaDueRefusalCode = (typeof slaDueRefusalCodes)[number];

export interface SlaDueObserved {
  readonly status: 'observed';
  readonly timerType: SlaTimerType;
  readonly dueAt: string;
}

export interface SlaDueRefused {
  readonly status: 'refused';
  readonly code: SlaDueRefusalCode;
}

export type SlaDueObservation = SlaDueObserved | SlaDueRefused;

function refused(code: SlaDueRefusalCode): SlaDueRefused {
  return Object.freeze({ status: 'refused', code });
}

function isTimerType(value: unknown): value is SlaTimerType {
  return typeof value === 'string' && (slaTimerTypes as readonly string[]).includes(value);
}

export function observeSlaDue(
  policy: SlaPolicy,
  timerType: unknown,
  startedAtIso: unknown,
): SlaDueObservation {
  if (!isTimerType(timerType)) return refused('invalid-timer');

  let minutes: number | null;
  try {
    minutes = targetMinutesFor(policy, timerType);
  } catch {
    return refused('invalid-instant');
  }

  try {
    if (typeof startedAtIso !== 'string') return refused('invalid-instant');
    const dueAt = dueAtFor(policy, timerType, startedAtIso);
    if (minutes === null) return refused('target-undefined');
    return Object.freeze({ status: 'observed', timerType, dueAt });
  } catch {
    return refused(minutes === null ? 'target-undefined' : 'invalid-instant');
  }
}
