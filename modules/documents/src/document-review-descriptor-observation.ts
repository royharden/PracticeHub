/**
 * Records the work descriptor the real document helper returns for a review row.
 * The result is not a work item.
 */

import { DocumentError, documentReviewDescriptor } from './document.js';
import type { DocumentStateRow } from './document.js';

export interface DocumentReviewObserved {
  readonly status: 'observed';
  readonly origin: string;
  readonly subjectRef: string;
  readonly tenantId: string;
  readonly summary: string;
}

export interface DocumentReviewRefused {
  readonly status: 'refused';
  readonly code: 'invalid-review';
}

export type DocumentReviewObservation = DocumentReviewObserved | DocumentReviewRefused;

const idPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;

function refused(): DocumentReviewRefused {
  return Object.freeze({ status: 'refused', code: 'invalid-review' });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Refuse a bad id or a non-synthetic row before documentReviewDescriptor. */
export function observeDocumentReviewDescriptor(row: unknown): DocumentReviewObservation {
  if (!isRecord(row)) return refused();
  const tenantId = row['tenantId'];
  const documentId = row['documentId'];
  if (typeof tenantId !== 'string' || !idPattern.test(tenantId)) return refused();
  if (typeof documentId !== 'string' || !idPattern.test(documentId)) return refused();
  if (row['synthetic'] !== true) return refused();
  try {
    const descriptor = documentReviewDescriptor(row as unknown as DocumentStateRow);
    return Object.freeze({
      status: 'observed',
      origin: descriptor.origin,
      subjectRef: descriptor.subjectRef,
      tenantId: descriptor.tenantId,
      summary: descriptor.summary,
    });
  } catch (error) {
    if (error instanceof DocumentError) return refused();
    throw error;
  }
}
