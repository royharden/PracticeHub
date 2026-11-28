/**
 * Records the document ids the real scoped search returns.
 * An unknown segment or partition tag is refused before that call.
 * The result is not an index.
 */

import { partitionTags } from './document.js';
import * as records from './records.js';

export interface ScopedSearchObservedV1 {
  readonly status: 'observed';
  readonly documentIds: readonly string[];
}

export interface ScopedSearchRefusedV1 {
  readonly status: 'refused';
  readonly code: 'invalid-search';
}

export type ScopedSearchObservationV1 = ScopedSearchObservedV1 | ScopedSearchRefusedV1;

interface SearchRowInput {
  readonly tenantId: string;
  readonly documentId: string;
  readonly versionNo: number;
  readonly docType: string;
  readonly searchTerms: string;
  readonly partitionTags: readonly unknown[];
  readonly segments: readonly unknown[];
}

interface ClearanceInput {
  readonly tenantId: string;
  readonly partitionClearances: readonly unknown[];
  readonly segmentClearances: readonly unknown[];
}

function refused(): ScopedSearchRefusedV1 {
  return Object.freeze({ status: 'refused', code: 'invalid-search' });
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

function isIndex(rows: readonly SearchRowInput[]): rows is readonly records.SearchIndexEntry[] {
  if (!Array.isArray(rows)) return false;
  const segments = records.recordSegments as readonly string[];
  const tags = partitionTags as readonly string[];
  for (let index = 0; index < rows.length; index += 1) {
    if (!Object.hasOwn(rows, index)) return false;
    const row = rows[index];
    if (row === undefined) return false;
    if (!everyKnown(row.segments, segments) || !everyKnown(row.partitionTags, tags)) return false;
  }
  return true;
}

function isClearance(clearance: ClearanceInput): clearance is records.SearchClearance {
  const segments = records.recordSegments as readonly string[];
  const tags = partitionTags as readonly string[];
  return (
    everyKnown(clearance.segmentClearances, segments) &&
    everyKnown(clearance.partitionClearances, tags)
  );
}

export function observeScopedSearch(
  index: readonly SearchRowInput[],
  query: string,
  clearance: ClearanceInput,
): ScopedSearchObservationV1 {
  if (!isIndex(index) || !isClearance(clearance)) return refused();
  const hits = records.scopedSearch(index, query, clearance);
  const documentIds: string[] = [];
  for (const hit of hits) documentIds.push(hit.documentId);
  return Object.freeze({ status: 'observed', documentIds });
}
