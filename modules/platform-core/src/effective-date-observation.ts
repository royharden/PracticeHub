/**
 * Records whether one string is a real calendar date.
 * The result is not a selected version and not today's date.
 */

import { isEffectiveDate } from './effective-dating.js';

export interface EffectiveDateObserved {
  readonly status: 'observed';
  readonly valid: boolean;
}

export type EffectiveDateObservation = EffectiveDateObserved;

/** A false result is an observation. The caller supplies the string. */
export function observeEffectiveDate(value: string): EffectiveDateObservation {
  return Object.freeze({ status: 'observed', valid: isEffectiveDate(value) });
}
