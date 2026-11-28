/**
 * Observes the timers the real event fold builds from one log.
 * A thrown SlaError becomes a refusal with no timers and no exception text.
 * This function takes no now, so it does not recompute breach.
 * FWD: the breach function.
 */

import { SlaError, type SlaTimer } from './sla.js';
import { foldTimers, type WorkItemEvent } from './workitem.js';

export type TimerFoldObservation =
  | { readonly status: 'observed'; readonly timers: readonly SlaTimer[] }
  | { readonly status: 'refused'; readonly code: 'invalid-fold' };

const refused: { readonly status: 'refused'; readonly code: 'invalid-fold' } = Object.freeze({
  status: 'refused',
  code: 'invalid-fold',
});

export function observeTimerFold(events: readonly WorkItemEvent[]): TimerFoldObservation {
  try {
    return Object.freeze({ status: 'observed', timers: foldTimers(events) });
  } catch (error) {
    if (error instanceof SlaError) return refused;
    throw error;
  }
}
