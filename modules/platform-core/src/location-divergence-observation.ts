/**
 * Observes when the latest booking fact and the latest visit-start fact disagree.
 * A bad tenant, an empty source, or a parseable non-instant timestamp is refused
 * before that call. A grammar error becomes a refusal with no exception text.
 * This does not resolve a jurisdiction.
 */

import { TenancyInvariantError } from './tenancy.js';
import * as jurisdiction from './jurisdiction.js';

const tenantPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const isoUtcInstant = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export type LocationDivergenceObservation =
  | {
      readonly status: 'observed';
      readonly diverged: boolean;
      readonly booking: string;
      readonly visit: string;
      readonly retainedCount: number;
      readonly retained: readonly jurisdiction.LocationFact[];
    }
  | { readonly status: 'refused'; readonly code: 'invalid-divergence' };

const refused: { readonly status: 'refused'; readonly code: 'invalid-divergence' } = Object.freeze({
  status: 'refused',
  code: 'invalid-divergence',
});

function refusesBeforeCall(fact: unknown): boolean {
  if (typeof fact !== 'object' || fact === null) return true;
  const row = fact as {
    readonly tenantId?: unknown;
    readonly source?: unknown;
    readonly capturedAt?: unknown;
  };
  if (typeof row.tenantId !== 'string' || !tenantPattern.test(row.tenantId)) return true;
  if (typeof row.source !== 'string' || row.source.length === 0) return true;
  if (typeof row.capturedAt !== 'string') return false;
  if (isoUtcInstant.test(row.capturedAt)) return false;
  return !Number.isNaN(Date.parse(row.capturedAt));
}

function sideLabel(fact: jurisdiction.LocationFact | undefined): string {
  if (fact === undefined) return 'absent';
  if (fact.stateCode === null) return 'unknown';
  return fact.stateCode;
}

export function observeLocationDivergence(input: unknown): LocationDivergenceObservation {
  if (!Array.isArray(input) || input.some(refusesBeforeCall)) return refused;
  try {
    const divergence = jurisdiction.locationDivergence(
      input as readonly jurisdiction.LocationFact[],
    );
    return Object.freeze({
      status: 'observed',
      diverged: divergence.diverged,
      booking: sideLabel(divergence.bookingFact),
      visit: sideLabel(divergence.visitStartFact),
      retainedCount: divergence.retained.length,
      retained: divergence.retained,
    });
  } catch (error) {
    if (error instanceof TenancyInvariantError) return refused;
    throw error;
  }
}
