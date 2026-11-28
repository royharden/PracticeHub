/**
 * Observes the destroy-or-return choice the real hold helper returns.
 * An unknown source is refused before that call.
 * A missing hold or a bad instant becomes a refusal with no exception text.
 * This does not destroy or return a document.
 * FWD: the retention engine that would carry out a destruction.
 */

import * as documents from './document.js';

export type HoldDispositionObservation =
  | {
      readonly status: 'observed';
      readonly expired: boolean;
      readonly disposition: documents.Disposition;
    }
  | { readonly status: 'refused'; readonly code: 'invalid-disposition' };

const refused: { readonly status: 'refused'; readonly code: 'invalid-disposition' } = Object.freeze(
  {
    status: 'refused',
    code: 'invalid-disposition',
  },
);

function isKnownSource(value: unknown): value is documents.DocumentSource {
  return (
    typeof value === 'string' && (documents.documentSources as readonly string[]).includes(value)
  );
}

function isRow(value: unknown): value is documents.DocumentStateRow {
  if (typeof value !== 'object' || value === null) return false;
  return isKnownSource((value as { readonly source?: unknown }).source);
}

export function observeHoldDisposition(row: unknown, asOf: unknown): HoldDispositionObservation {
  if (typeof asOf !== 'string' || !isRow(row)) return refused;
  try {
    const decision = documents.dispositionAtHoldExpiry(row, asOf);
    return Object.freeze({
      status: 'observed',
      expired: decision.expired,
      disposition: decision.recommendedDisposition,
    });
  } catch (error) {
    if (error instanceof documents.DocumentError) return refused;
    throw error;
  }
}
