/**
 * Records whether the real search-index checker accepts one row.
 * An unknown segment or partition tag is refused before that call.
 * The result is not a search.
 */

import { DocumentError, partitionTags } from './document.js';
import * as records from './records.js';

export interface SearchIndexEntryObservedV1 {
  readonly status: 'observed';
  readonly wellFormed: true;
}

export interface SearchIndexEntryRefusedV1 {
  readonly status: 'refused';
  readonly code: 'invalid-index';
}

export type SearchIndexEntryObservationV1 =
  | SearchIndexEntryObservedV1
  | SearchIndexEntryRefusedV1;

interface SearchIndexObservationInput {
  readonly tenantId: string;
  readonly documentId: string;
  readonly versionNo: number;
  readonly docType: string;
  readonly searchTerms: string;
  readonly partitionTags: readonly unknown[];
  readonly segments: readonly unknown[];
}

function refused(): SearchIndexEntryRefusedV1 {
  return Object.freeze({ status: 'refused', code: 'invalid-index' });
}

function everyKnown(values: readonly unknown[], allowed: readonly string[]): boolean {
  if (!Array.isArray(values)) return false;
  for (let index = 0; index < values.length; index += 1) {
    if (!Object.hasOwn(values, index)) return false;
    const value = values[index];
    if (typeof value !== 'string' || !allowed.includes(value)) return false;
  }
  return true;
}

function isEntry(entry: SearchIndexObservationInput): entry is records.SearchIndexEntry {
  return (
    everyKnown(entry.segments, records.recordSegments as readonly string[]) &&
    everyKnown(entry.partitionTags, partitionTags as readonly string[])
  );
}

export function observeSearchIndexEntry(
  entry: SearchIndexObservationInput,
): SearchIndexEntryObservationV1 {
  if (!isEntry(entry)) return refused();
  try {
    records.assertSearchIndexEntryWellFormed(entry);
    return Object.freeze({ status: 'observed', wellFormed: true });
  } catch (error) {
    if (error instanceof DocumentError) return refused();
    throw error;
  }
}
