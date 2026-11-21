/**
 * Records the hold deadline the real document clock returns.
 * The result is not a destruction and not a return.
 */

import { holdDeadline } from './document.js';

export interface HoldDeadlineObserved {
  readonly status: 'observed';
  readonly deadline: string;
}

export interface HoldDeadlineRefused {
  readonly status: 'refused';
  readonly code: 'invalid-deadline';
}

export type HoldDeadlineObservation = HoldDeadlineObserved | HoldDeadlineRefused;

function refused(): HoldDeadlineRefused {
  return Object.freeze({ status: 'refused', code: 'invalid-deadline' });
}

export function observeHoldDeadline(
  receivedAt: string,
  holdPeriodDays?: number,
): HoldDeadlineObservation {
  try {
    const deadline =
      holdPeriodDays === undefined
        ? holdDeadline(receivedAt)
        : holdDeadline(receivedAt, holdPeriodDays);
    return Object.freeze({ status: 'observed', deadline });
  } catch {
    return refused();
  }
}
