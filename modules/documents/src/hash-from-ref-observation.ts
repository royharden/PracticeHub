/**
 * Records the content hash the real blob helper reads from a ref.
 * The result is not stored bytes.
 */

import { BlobStoreError, hashFromRef } from './blob.js';

export interface HashFromRefObserved {
  readonly status: 'observed';
  readonly hash: string;
}

export interface HashFromRefRefused {
  readonly status: 'refused';
  readonly code: 'invalid-blob-hash';
}

export type HashFromRefObservation = HashFromRefObserved | HashFromRefRefused;

function refused(): HashFromRefRefused {
  return Object.freeze({ status: 'refused', code: 'invalid-blob-hash' });
}

/** Refuse a non-string ref before hashFromRef. A bad string is the helper's refusal. */
export function observeHashFromRef(ref: unknown): HashFromRefObservation {
  if (typeof ref !== 'string') return refused();
  try {
    return Object.freeze({ status: 'observed', hash: hashFromRef(ref) });
  } catch (error) {
    if (error instanceof BlobStoreError) return refused();
    throw error;
  }
}
