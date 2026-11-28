/**
 * Observes the real governing-timer choice. It does not sort a worklist,
 * copy the live-timer filter, or release anything.
 * A bad instant or timer is refused before that call.
 * FWD: the worklist entry and the worklist sort.
 */

import { slaTimerStates, slaTimerTypes, type SlaTimer } from './sla.js';
import * as worklist from './worklist.js';

const isoUtcInstant = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export interface GoverningTimerObservedFields {
  readonly timerType: SlaTimer['timerType'];
  readonly dueAt: string;
  readonly pausedTotalSeconds: number;
}

export type GoverningTimerObservation =
  | { readonly status: 'observed'; readonly governing: GoverningTimerObservedFields | null }
  | { readonly status: 'refused'; readonly code: 'invalid-governing' };

const refused: { readonly status: 'refused'; readonly code: 'invalid-governing' } = Object.freeze({
  status: 'refused',
  code: 'invalid-governing',
});

function isIsoUtc(value: unknown): value is string {
  return typeof value === 'string' && isoUtcInstant.test(value) && !Number.isNaN(Date.parse(value));
}

function isTimer(value: unknown): value is SlaTimer {
  if (typeof value !== 'object' || value === null) return false;
  const timer = value as Record<string, unknown>;
  return (
    typeof timer['timerType'] === 'string' &&
    (slaTimerTypes as readonly string[]).includes(timer['timerType']) &&
    typeof timer['state'] === 'string' &&
    (slaTimerStates as readonly string[]).includes(timer['state']) &&
    typeof timer['pausedTotalSeconds'] === 'number' &&
    Number.isInteger(timer['pausedTotalSeconds']) &&
    timer['pausedTotalSeconds'] >= 0 &&
    isIsoUtc(timer['dueAt']) &&
    isIsoUtc(timer['startedAt'])
  );
}

export function observeGoverningTimer(timers: unknown, nowIso: unknown): GoverningTimerObservation {
  if (!isIsoUtc(nowIso) || !Array.isArray(timers) || timers.some((timer) => !isTimer(timer))) {
    return refused;
  }
  const selected = worklist.governingTimer(timers, nowIso);
  if (selected === null) return Object.freeze({ status: 'observed', governing: null });
  return Object.freeze({
    status: 'observed',
    governing: Object.freeze({
      timerType: selected.timerType,
      dueAt: selected.dueAt,
      pausedTotalSeconds: selected.pausedTotalSeconds,
    }),
  });
}
