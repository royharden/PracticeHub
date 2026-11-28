/**
 * Regression only. Investigation premise: signed evidence2
 * binds to execution2 (existing index.test.ts and records.test.ts controls).
 * records-search-api §2 is silent on numbering; this is not a quoted contract rule.
 */
import { capabilityRegistryV1, type CapabilityGrant } from '@practicehub/platform-core';
import { describe, expect, it } from 'vitest';

import { blobRefFor, contentByteLength, hashContent } from '../../../modules/documents/src/blob.js';
import { DocumentError } from '../../../modules/documents/src/document.js';
import { amendDocumentCommand } from '../../../modules/documents/src/commands/amend-document.command.js';
import type {
  SignatureEvidence,
  SignatureRequest,
} from '../../../modules/documents/src/esign-port.js';
import {
  appendDocumentVersion,
  currentVersion,
  type DocumentVersionInput,
} from '../../../modules/documents/src/records.js';
import { createEsignStub } from './index.js';

const tenantId = 'northwind-synthetic';
const documentId = 'nd-pkg105-esign';
const signedBytes = 'synthetic-pkg105-signed';
const observations: Record<string, unknown>[] = [];
const grant: CapabilityGrant = {
  capabilityId: 'documents.records',
  tenantId,
  scope: {},
  state: 'simulated',
  sinceEventId: 'synthetic-cap-pkg105-test-only',
  evidenceRefs: ['synthetic-gate:pkg105'],
  rollbackRef: 'registry-event-replay',
  synthetic: true,
};

function signedEvidence(versionNo: number): SignatureEvidence {
  const request: SignatureRequest = {
    requestId: 'nesr-pkg105-same-request',
    tenantId,
    documentId,
    versionNo,
    contentHash: hashContent(signedBytes),
    signerRefs: ['synthetic-patient:pkg105'],
    method: 'click-to-sign',
    synthetic: true,
  };
  const rail = createEsignStub('signed');
  const requested = rail.request(request);
  const polled = rail.poll(request.requestId);
  expect(polled).toBe(requested);
  expect(polled.status).toBe('signed');
  expect(polled.versionNo).toBe(versionNo);
  return polled;
}

function freshOriginal() {
  const content = 'synthetic-pkg105-original';
  return appendDocumentVersion([], {
    versionEventId: 'nv-pkg105-0001',
    tenantId,
    documentId,
    versionNo: 1,
    kind: 'original',
    blobRef: blobRefFor(hashContent(content)),
    contentHash: hashContent(content),
    contentBytes: contentByteLength(content),
    mediaType: 'application/pdf',
    actorRef: 'synthetic-portal:intake',
    occurredAt: '2026-03-09T08:00:00Z',
    synthetic: true,
  }).versions;
}

function execution(signature: SignatureEvidence): DocumentVersionInput {
  return {
    versionEventId: 'nv-pkg105-0002',
    tenantId,
    documentId,
    versionNo: 2,
    kind: 'esign-execution',
    blobRef: blobRefFor(hashContent(signedBytes)),
    contentHash: hashContent(signedBytes),
    contentBytes: contentByteLength(signedBytes),
    mediaType: 'application/pdf',
    supersedesVersionNo: 1,
    signature,
    actorRef: 'synthetic-esign:rail',
    occurredAt: '2026-03-09T08:30:00Z',
    synthetic: true,
  };
}

describe('PKG105 real signed evidence version binding under explicit 2->2 mapping', () => {
  it('matching signed evidence2/execution2 succeeds and preserves evidence', () => {
    const versions = freshOriginal();
    const before = structuredClone(versions);
    const evidence = signedEvidence(2);
    const evidenceBefore = structuredClone(evidence);
    const version = execution(evidence);
    const invocation = amendDocumentCommand.invoke(
      capabilityRegistryV1,
      [grant],
      { tenantId, scope: {} },
      { versions, version },
    );
    observations.push({
      branch: 'matching-2-2',
      requestedEvidenceVersion: 2,
      submittedVersion: 2,
      accepted: true,
      decision: invocation.decision,
      result: invocation.result,
      callerHistoryUnchanged: JSON.stringify(versions) === JSON.stringify(before),
    });
    expect(invocation.decision.allowed).toBe(true);
    expect(invocation.result.version).toEqual({ ...version, superseded: false });
    expect(invocation.result.version.signature).toBe(evidence);
    expect(invocation.result.version.signature).toEqual(evidenceBefore);
    expect(invocation.result.versions).toHaveLength(2);
    expect(currentVersion(invocation.result.versions)).toEqual(invocation.result.version);
    expect(currentVersion(invocation.result.versions)?.versionNo).toBe(2);
    expect(versions).toEqual(before);
    expect(currentVersion(versions)).toEqual(before[0]);
    expect(evidence).toEqual(evidenceBefore);
  });

  it('signed evidence3/execution2 must refuse under the declared mapping', () => {
    const versions = freshOriginal();
    const before = structuredClone(versions);
    const matching = signedEvidence(2);
    const evidence = signedEvidence(3);
    const evidenceBefore = structuredClone(evidence);
    const { versionNo: matchingNo, ...matchingFields } = matching;
    const { versionNo: mismatchedNo, ...mismatchedFields } = evidence;
    expect([matchingNo, mismatchedNo]).toEqual([2, 3]);
    expect(mismatchedFields).toEqual(matchingFields); // Only the real rail's version differs.
    let invocation: ReturnType<typeof amendDocumentCommand.invoke> | undefined;
    let failure: unknown;
    try {
      invocation = amendDocumentCommand.invoke(
        capabilityRegistryV1,
        [grant],
        { tenantId, scope: {} },
        { versions, version: execution(evidence) },
      );
    } catch (error) {
      failure = error;
    }
    observations.push({
      branch: 'mismatched-3-2',
      requestedEvidenceVersion: 3,
      submittedVersion: 2,
      accepted: invocation !== undefined,
      decision: invocation?.decision,
      result: invocation?.result,
      refusalName: failure instanceof Error ? failure.name : null,
      callerHistoryUnchanged: JSON.stringify(versions) === JSON.stringify(before),
    });
    // Check preservation BEFORE the intentional regression assertion so its result
    // remains known even when current production accepts the mismatched pair.
    expect(versions).toEqual(before);
    expect(currentVersion(versions)).toEqual(before[0]);
    expect(evidence).toEqual(evidenceBefore);
    expect(
      failure,
      'signed evidence.versionNo3 must not become esign-execution.versionNo2',
    ).toBeInstanceOf(DocumentError);
    expect(invocation).toBeUndefined();
  });
});
