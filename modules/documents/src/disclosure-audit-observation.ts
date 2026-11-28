/**
 * Observes the audit input the real helper returns for a records disclosure.
 * A bad purpose, id, ref, instant, watermark, or blob ref is refused before that call.
 * This does not transmit or close a disclosure.
 */

import { isBlobRef } from './blob.js';
import * as records from './records.js';

const idPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const refPattern = /^[a-z0-9][a-z0-9:._/-]{0,199}$/;
const isoUtcInstant = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export type DisclosureAuditObservation =
  | {
      readonly status: 'observed';
      readonly stream: 'disclosure';
      readonly action: 'records-disclosed';
      readonly decision: 'allow';
      readonly purpose: records.DisclosurePurpose;
      readonly actorRef: string;
      readonly recipientRef: string;
      readonly occurredAt: string;
      readonly disclosureId: string;
      readonly subjectRef: string;
      readonly includedCount: string;
      readonly geneticIncluded: boolean;
      readonly partitionTags?: NonNullable<records.DisclosureAuditInput['partitionTags']>;
    }
  | { readonly status: 'refused'; readonly code: 'invalid-disclosure-audit' };

const refused: { readonly status: 'refused'; readonly code: 'invalid-disclosure-audit' } =
  Object.freeze({
    status: 'refused',
    code: 'invalid-disclosure-audit',
  });

function isId(value: unknown): value is string {
  return typeof value === 'string' && idPattern.test(value);
}

function isRef(value: unknown): value is string {
  return typeof value === 'string' && refPattern.test(value);
}

function isInstant(value: unknown): value is string {
  return typeof value === 'string' && isoUtcInstant.test(value) && !Number.isNaN(Date.parse(value));
}

function isBlobList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string' && isBlobRef(item));
}

function canObserve(value: unknown): value is records.RecordsDisclosure {
  if (typeof value !== 'object' || value === null) return false;
  const row = value as {
    readonly disclosureId?: unknown;
    readonly tenantId?: unknown;
    readonly subjectPersonRef?: unknown;
    readonly recipientRef?: unknown;
    readonly purpose?: unknown;
    readonly requestedBy?: unknown;
    readonly includedArtifactRefs?: unknown;
    readonly excludedOutOfScopeRefs?: unknown;
    readonly excludedGeneticRefs?: unknown;
    readonly geneticIncludedUnder?: unknown;
    readonly disclosedAt?: unknown;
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
  if (!isBlobList(row.excludedOutOfScopeRefs)) return false;
  if (!isBlobList(row.excludedGeneticRefs)) return false;
  if (!isInstant(row.disclosedAt)) return false;
  if (row.synthetic !== true) return false;
  if (row.geneticIncludedUnder !== undefined) {
    if (typeof row.geneticIncludedUnder !== 'object' || row.geneticIncludedUnder === null) {
      return false;
    }
    const genetic = row.geneticIncludedUnder as {
      readonly authorizationRef?: unknown;
      readonly writtenEvidenceRef?: unknown;
    };
    if (!isRef(genetic.authorizationRef) || !isRef(genetic.writtenEvidenceRef)) return false;
  }
  return true;
}

export function observeDisclosureAudit(input: unknown): DisclosureAuditObservation {
  if (!canObserve(input)) return refused;
  const audit = records.disclosureAuditInput(input);
  const disclosureId = audit.detail['disclosure-id'];
  const subjectRef = audit.detail['subject-ref'];
  const includedCount = audit.detail['included-count'];
  const geneticFlag = audit.detail['genetic-included'];
  if (
    disclosureId === undefined ||
    subjectRef === undefined ||
    includedCount === undefined ||
    geneticFlag === undefined
  ) {
    return refused;
  }
  return Object.freeze({
    status: 'observed',
    stream: audit.stream,
    action: audit.action,
    decision: audit.decision,
    purpose: audit.purpose,
    actorRef: audit.actorRef,
    recipientRef: audit.recipientRef,
    occurredAt: audit.occurredAt,
    disclosureId,
    subjectRef,
    includedCount,
    geneticIncluded: geneticFlag === 'true',
    ...(audit.partitionTags === undefined ? {} : { partitionTags: audit.partitionTags }),
  });
}
