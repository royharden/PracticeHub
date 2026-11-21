/**
 * Records the calendar date the shared as-of helper accepts.
 * The caller supplies asOf. The result is not a selected version.
 */

import { EffectiveDatingError, resolveEffectiveAsOf } from './effective-dating.js';

export interface EffectiveAsOfObserved {
  readonly status: 'observed';
  readonly asOf: string;
}

export interface EffectiveAsOfRefused {
  readonly status: 'refused';
  readonly code: 'invalid-as-of';
}

export type EffectiveAsOfObservation = EffectiveAsOfObserved | EffectiveAsOfRefused;

function refused(): EffectiveAsOfRefused {
  return Object.freeze({ status: 'refused', code: 'invalid-as-of' });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Refuse a missing asOf before resolveEffectiveAsOf. A bad string is the helper's refusal. */
export function observeEffectiveAsOf(input: unknown): EffectiveAsOfObservation {
  if (!isRecord(input)) return refused();
  const asOf = input['asOf'];
  if (typeof asOf !== 'string') return refused();
  try {
    return Object.freeze({ status: 'observed', asOf: resolveEffectiveAsOf(asOf) });
  } catch (error) {
    if (error instanceof EffectiveDatingError) return refused();
    throw error;
  }
}
