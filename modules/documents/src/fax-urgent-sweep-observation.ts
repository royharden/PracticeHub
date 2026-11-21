/**
 * Observes which urgent fax descriptors are due, and in what order.
 * A negative signal, a purpose other than urgent-fax-review, a missing watermark,
 * an empty idempotency key, or a non-instant receivedAt is refused before that call.
 * A grammar error becomes a refusal with no exception text.
 * This does not open a work item.
 */

import { DocumentError } from './document.js';
import * as fax from './fax-routing.js';

const isoUtcInstant = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export type FaxUrgentSweepObservation =
  | { readonly status: 'observed'; readonly documentIds: readonly string[] }
  | { readonly status: 'refused'; readonly code: 'invalid-sweep' };

const refused: { readonly status: 'refused'; readonly code: 'invalid-sweep' } = Object.freeze({
  status: 'refused',
  code: 'invalid-sweep',
});

function isInstant(value: unknown): value is string {
  return typeof value === 'string' && isoUtcInstant.test(value) && !Number.isNaN(Date.parse(value));
}

function refusesBeforeCall(row: unknown): boolean {
  if (typeof row !== 'object' || row === null) return true;
  const item = row as {
    readonly signal?: unknown;
    readonly purpose?: unknown;
    readonly synthetic?: unknown;
    readonly idempotencyKey?: unknown;
    readonly receivedAt?: unknown;
  };
  if (
    typeof item.signal !== 'string' ||
    item.signal === 'negative' ||
    !(fax.faxUrgencySignals as readonly string[]).includes(item.signal)
  ) {
    return true;
  }
  if (item.purpose !== 'urgent-fax-review') return true;
  if (item.synthetic !== true) return true;
  if (typeof item.idempotencyKey !== 'string' || item.idempotencyKey.length === 0) return true;
  if (!isInstant(item.receivedAt)) return true;
  return false;
}

export function observeFaxUrgentSweep(pending: unknown, asOf: unknown): FaxUrgentSweepObservation {
  if (typeof asOf !== 'string' || !Array.isArray(pending) || pending.some(refusesBeforeCall)) {
    return refused;
  }
  try {
    const swept = fax.sweepUrgentFaxReviews(
      pending as readonly fax.FaxUrgentWorkDescriptor[],
      asOf,
    );
    return Object.freeze({
      status: 'observed',
      documentIds: swept.map((item) => item.documentId),
    });
  } catch (error) {
    if (error instanceof DocumentError) return refused;
    throw error;
  }
}
