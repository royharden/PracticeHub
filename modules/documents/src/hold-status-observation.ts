/**
 * Records the hold state the real document clock returns.
 * The result is not a destroy-or-return choice.
 */

import { computeHoldStatus, type DocumentStateRow, type HoldStatus } from './document.js';

export interface HoldStatusObserved {
  readonly status: 'observed';
  readonly hold: HoldStatus;
}

export interface HoldStatusRefused {
  readonly status: 'refused';
  readonly code: 'invalid-hold';
}

export type HoldStatusObservation = HoldStatusObserved | HoldStatusRefused;

function refused(): HoldStatusRefused {
  return Object.freeze({ status: 'refused', code: 'invalid-hold' });
}

export function observeHoldStatus(row: DocumentStateRow, asOf: string): HoldStatusObservation {
  try {
    return Object.freeze({ status: 'observed', hold: computeHoldStatus(row, asOf) });
  } catch {
    return refused();
  }
}
