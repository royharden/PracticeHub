/**
 * Observes the preserved version order the real lineage helper returns.
 * An unknown kind or a non-integer version number is refused before that call.
 * This does not choose a current head.
 * FWD: choosing the current head.
 */

import * as records from './records.js';

export type VersionLineageObservation =
  | { readonly status: 'observed'; readonly versionNos: readonly number[] }
  | { readonly status: 'refused'; readonly code: 'invalid-lineage' };

const refused: { readonly status: 'refused'; readonly code: 'invalid-lineage' } = Object.freeze({
  status: 'refused',
  code: 'invalid-lineage',
});

function isRow(value: unknown): value is records.DocumentVersion {
  if (typeof value !== 'object' || value === null) return false;
  const row = value as Record<string, unknown>;
  const kind = row['kind'];
  const versionNo = row['versionNo'];
  return (
    typeof kind === 'string' &&
    (records.documentVersionKinds as readonly string[]).includes(kind) &&
    typeof versionNo === 'number' &&
    Number.isInteger(versionNo)
  );
}

export function observeVersionLineage(
  versions: unknown,
  tenantId: unknown,
  documentId: unknown,
): VersionLineageObservation {
  if (
    typeof tenantId !== 'string' ||
    typeof documentId !== 'string' ||
    !Array.isArray(versions) ||
    versions.some((row) => !isRow(row))
  ) {
    return refused;
  }
  return Object.freeze({
    status: 'observed',
    versionNos: Object.freeze(
      records.versionLineage(versions, tenantId, documentId).map((row) => row.versionNo),
    ),
  });
}
