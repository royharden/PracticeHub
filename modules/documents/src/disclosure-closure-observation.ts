/**
 * Observes the closed disclosure the real helper returns for one transmitted row.
 * A disclosure the producer would copy without re-checking is refused before that call.
 * A second close or a bad evidence ref becomes a refusal with no exception text.
 * This does not destroy a record.
 */

import { isBlobRef } from './blob.js';
import { DocumentError } from './document.js';
import * as records from './records.js';

const idPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const refPattern = /^[a-z0-9][a-z0-9:._/-]{0,199}$/;
const isoUtcInstant = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const closureStatuses = ['transmitted', 'closed-with-evidence'] as const;

export type DisclosureClosureObservation =
  | {
      readonly status: 'observed';
      readonly disclosureId: string;
      readonly closureStatus: records.RecordsDisclosure['closureStatus'];
      readonly closureEvidenceRef: string;
    }
  | { readonly status: 'refused'; readonly code: 'invalid-closure' };

const refused: { readonly status: 'refused'; readonly code: 'invalid-closure' } = Object.freeze({
  status: 'refused',
  code: 'invalid-closure',
});

function isId(value: unknown): value is string {
  return typeof value === 'string' && idPattern.test(value);
}

function isRef(value: unknown): value is string {
  return typeof value === 'string' && refPattern.test(value);
}

function isInstant(value: unknown): value is string {
  if (typeof value !== 'string' || !isoUtcInstant.test(value)) return false;
  const instant = new Date(value);
  return (
    !Number.isNaN(instant.getTime()) &&
    instant.toISOString().slice(0, 19) === value.slice(0, 19)
  );
}

function isBlobList(value: unknown): value is readonly string[] {
  if (!Array.isArray(value)) return false;
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) return false;
    const item: unknown = value[index];
    if (typeof item !== 'string' || !isBlobRef(item)) return false;
  }
  return true;
}

function canClose(value: unknown): value is records.RecordsDisclosure {
  if (typeof value !== 'object' || value === null) return false;
  const row = value as {
    readonly disclosureId?: unknown;
    readonly tenantId?: unknown;
    readonly subjectPersonRef?: unknown;
    readonly recipientRef?: unknown;
    readonly purpose?: unknown;
    readonly requestedBy?: unknown;
    readonly includedArtifactRefs?: unknown;
    readonly disclosedAt?: unknown;
    readonly closureStatus?: unknown;
    readonly synthetic?: unknown;
  };
  if (!isId(row.disclosureId) || !isId(row.tenantId)) return false;
  if (!isRef(row.subjectPersonRef) || !isRef(row.recipientRef) || !isRef(row.requestedBy)) {
    return false;
  }
  if (
    typeof row.purpose !== 'string' ||
    !(records.disclosurePurposes as readonly string[]).includes(row.purpose)
  ) {
    return false;
  }
  if (!isBlobList(row.includedArtifactRefs)) return false;
  if (!isInstant(row.disclosedAt)) return false;
  if (
    typeof row.closureStatus !== 'string' ||
    !(closureStatuses as readonly string[]).includes(row.closureStatus)
  ) {
    return false;
  }
  if (row.synthetic !== true) return false;
  return true;
}

export function observeDisclosureClosure(
  disclosure: unknown,
  closureEvidenceRef: unknown,
): DisclosureClosureObservation {
  if (typeof closureEvidenceRef !== 'string' || !canClose(disclosure)) return refused;
  try {
    const closed = records.closeDisclosure(disclosure, closureEvidenceRef);
    if (closed.closureEvidenceRef === undefined) return refused;
    return Object.freeze({
      status: 'observed',
      disclosureId: closed.disclosureId,
      closureStatus: closed.closureStatus,
      closureEvidenceRef: closed.closureEvidenceRef,
    });
  } catch (error) {
    if (error instanceof DocumentError) return refused;
    throw error;
  }
}
