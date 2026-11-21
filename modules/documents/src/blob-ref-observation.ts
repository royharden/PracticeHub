/**
 * Records the content-addressed ref the real helper builds from one hash.
 * The result is not stored bytes.
 */

import { BlobStoreError, blobRefFor } from './blob.js';

export interface BlobRefObserved {
  readonly status: 'observed';
  readonly ref: string;
}

export interface BlobRefRefused {
  readonly status: 'refused';
  readonly code: 'invalid-blob-ref';
}

export type BlobRefObservation = BlobRefObserved | BlobRefRefused;

function refused(): BlobRefRefused {
  return Object.freeze({ status: 'refused', code: 'invalid-blob-ref' });
}

/** Refuse a non-string hash before blobRefFor. A bad string is the helper's refusal. */
export function observeBlobRef(hash: unknown): BlobRefObservation {
  if (typeof hash !== 'string') return refused();
  try {
    return Object.freeze({ status: 'observed', ref: blobRefFor(hash) });
  } catch (error) {
    if (error instanceof BlobStoreError) return refused();
    throw error;
  }
}
