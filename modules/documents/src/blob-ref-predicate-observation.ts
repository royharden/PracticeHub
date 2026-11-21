/**
 * Records whether a string matches the real blob-ref grammar.
 * The result is not stored bytes.
 */

import { isBlobRef } from './blob.js';

export interface BlobRefPredicateObserved {
  readonly status: 'observed';
  readonly isBlobRef: boolean;
}

export interface BlobRefPredicateRefused {
  readonly status: 'refused';
  readonly code: 'invalid-blob-ref';
}

export type BlobRefPredicateObservation = BlobRefPredicateObserved | BlobRefPredicateRefused;

function refused(): BlobRefPredicateRefused {
  return Object.freeze({ status: 'refused', code: 'invalid-blob-ref' });
}

/** Refuse a non-string before isBlobRef. A grammar miss is an observed false. */
export function observeBlobRefPredicate(value: unknown): BlobRefPredicateObservation {
  if (typeof value !== 'string') return refused();
  const matches = isBlobRef(value);
  return Object.freeze({ status: 'observed', isBlobRef: matches });
}
