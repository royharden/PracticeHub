/**
 * Records the audit input the real helper returns for a filed document event.
 * The result is not an audit row and it does not file a document.
 */

import { DocumentError, documentFiledAuditInput, partitionTags } from './document.js';
import type { DocumentEvent } from './document.js';

export interface DocumentFiledAuditObserved {
  readonly status: 'observed';
  readonly stream: string;
  readonly action: string;
  readonly decision: 'allow' | 'deny';
  readonly reason: string;
  readonly actorRef: string;
  readonly occurredAt: string;
  readonly subjectRef: string;
  readonly documentId: string;
  readonly contentHash: string;
  readonly partitionTags?: readonly string[];
}

export interface DocumentFiledAuditRefused {
  readonly status: 'refused';
  readonly code: 'invalid-audit';
}

export type DocumentFiledAuditObservation = DocumentFiledAuditObserved | DocumentFiledAuditRefused;

const idPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const refPattern = /^[a-z0-9][a-z0-9:._/-]{0,199}$/;
const sha256Pattern = /^[0-9a-f]{64}$/;
const isoInstantPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

function refused(): DocumentFiledAuditRefused {
  return Object.freeze({ status: 'refused', code: 'invalid-audit' });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isDecision(value: unknown): value is 'allow' | 'deny' {
  return value === 'allow' || value === 'deny';
}

function hashAllowed(value: unknown): boolean {
  if (value === undefined) return true;
  return typeof value === 'string' && sha256Pattern.test(value);
}

function tagsAllowed(value: unknown): boolean {
  if (value === undefined) return true;
  if (!Array.isArray(value)) return false;
  return value.every(
    (tag) => typeof tag === 'string' && partitionTags.some((allowed) => allowed === tag),
  );
}

/**
 * Explicit log context is required, as on documentFiledAuditInput. The producer
 * validates the receipt anchor and actual filed identity; this wrapper exposes
 * only an observation or a frozen refusal, without exception text.
 */
export function observeDocumentFiledAuditInput(
  event: unknown,
  decision: unknown,
  log: unknown,
): DocumentFiledAuditObservation {
  if (!isRecord(event) || !isDecision(decision) || !Array.isArray(log) || !log.every(isRecord))
    return refused();
  const tenantId = event['tenantId'];
  const documentId = event['documentId'];
  const actorRef = event['actorRef'];
  const matchedPersonRef = event['matchedPersonRef'];
  const occurredAt = event['occurredAt'];
  if (typeof tenantId !== 'string' || !idPattern.test(tenantId)) return refused();
  if (typeof documentId !== 'string' || !idPattern.test(documentId)) return refused();
  if (typeof actorRef !== 'string' || !refPattern.test(actorRef)) return refused();
  if (typeof matchedPersonRef !== 'string' || !refPattern.test(matchedPersonRef)) return refused();
  if (typeof occurredAt !== 'string' || !isoInstantPattern.test(occurredAt)) return refused();
  if (!hashAllowed(event['contentHash'])) return refused();
  if (event['synthetic'] !== true) return refused();
  if (!tagsAllowed(event['partitionTags'])) return refused();
  try {
    const audit = documentFiledAuditInput(
      event as unknown as DocumentEvent,
      decision,
      log as unknown as readonly DocumentEvent[],
    );
    const observedDocumentId = audit.detail['document-id'];
    const observedHash = audit.detail['content-hash'];
    if (observedDocumentId === undefined || observedHash === undefined) return refused();
    const observed: DocumentFiledAuditObserved = {
      status: 'observed',
      stream: audit.stream,
      action: audit.action,
      decision: audit.decision,
      reason: audit.reason,
      actorRef: audit.actorRef,
      occurredAt: audit.occurredAt,
      subjectRef: audit.subjectRef,
      documentId: observedDocumentId,
      contentHash: observedHash,
    };
    if (audit.partitionTags === undefined) return Object.freeze(observed);
    return Object.freeze({
      ...observed,
      partitionTags: Object.freeze([...audit.partitionTags]),
    });
  } catch (error) {
    if (error instanceof DocumentError) return refused();
    throw error;
  }
}
