/** PKG105: compare signed evidence with the submitted successor, never its predecessor. */
import { capabilityRegistryV1, type CapabilityGrant } from '@practicehub/platform-core';
import { describe, expect, it } from 'vitest';

import { blobRefFor, contentByteLength, hashContent } from '../../../modules/documents/src/blob.js';
import { DocumentError } from '../../../modules/documents/src/document.js';
import { amendDocumentCommand } from '../../../modules/documents/src/commands/amend-document.command.js';
import {
  appendDocumentVersion,
  currentVersion,
  type DocumentVersionInput,
} from '../../../modules/documents/src/records.js';
import { createEsignStub } from './index.js';

const tenantId = 'northwind-synthetic';
const documentId = 'nd-pkg105-successor';
const signedContent = 'synthetic-pkg105-successor-signed';
const grant: CapabilityGrant = {
  capabilityId: 'documents.records',
  tenantId,
  scope: {},
  state: 'simulated',
  sinceEventId: 'synthetic-cap-pkg105-successor',
  evidenceRefs: ['synthetic-gate:pkg105-successor'],
  rollbackRef: 'registry-event-replay',
  synthetic: true,
};

function versionInput(versionNo: number, kind: DocumentVersionInput['kind']): DocumentVersionInput {
  const content =
    kind === 'esign-execution' ? signedContent : `synthetic-pkg105-version-${versionNo}`;
  const hash = hashContent(content);
  return {
    versionEventId: `nv-pkg105-successor-${versionNo}`,
    tenantId,
    documentId,
    versionNo,
    kind,
    blobRef: blobRefFor(hash),
    contentHash: hash,
    contentBytes: contentByteLength(content),
    mediaType: 'application/pdf',
    actorRef: 'synthetic-staff:pkg105',
    occurredAt: '2026-03-09T08:30:00Z',
    synthetic: true,
    ...(versionNo > 1 ? { supersedesVersionNo: versionNo - 1 } : {}),
  };
}

function originalAndAmendment() {
  const original = appendDocumentVersion([], versionInput(1, 'original')).versions;
  return appendDocumentVersion(original, versionInput(2, 'amendment')).versions;
}

function signedEvidence(versionNo: number) {
  const rail = createEsignStub('signed');
  const requested = rail.request({
    requestId: 'nesr-pkg105-successor',
    tenantId,
    documentId,
    versionNo,
    contentHash: hashContent(signedContent),
    signerRefs: ['synthetic-patient:pkg105-successor'],
    method: 'click-to-sign',
    synthetic: true,
  });
  const polled = rail.poll('nesr-pkg105-successor');
  expect(polled).toBe(requested);
  expect(polled).toMatchObject({ status: 'signed', versionNo });
  return polled;
}

describe('PKG105 successor evidence binding', () => {
  it('signed3/execution3 succeeds over predecessor2 and preserves the full caller lineage and evidence', () => {
    const versions = originalAndAmendment();
    const before = structuredClone(versions);
    const priorHead = currentVersion(versions);
    const evidence = signedEvidence(3);
    const evidenceBefore = structuredClone(evidence);
    const version = { ...versionInput(3, 'esign-execution'), signature: evidence };
    const versionBefore = structuredClone(version);
    const invocation = amendDocumentCommand.invoke(
      capabilityRegistryV1,
      [grant],
      { tenantId, scope: {} },
      { versions, version },
    );
    expect(invocation.decision.allowed).toBe(true);
    expect(Object.keys(invocation).sort()).toEqual(['decision', 'result']);
    expect(Object.keys(invocation.result).sort()).toEqual(['version', 'versions']);
    expect(invocation.result.version).toEqual({ ...versionBefore, superseded: false });
    expect(invocation.result.version.signature).toBe(evidence);
    expect(invocation.result.versions).toEqual([
      before[0],
      { ...before[1], superseded: true },
      invocation.result.version,
    ]);
    expect(currentVersion(invocation.result.versions)).toBe(invocation.result.version);
    expect(versions).toEqual(before);
    expect(currentVersion(versions)).toBe(priorHead);
    expect(version).toEqual(versionBefore);
    expect(version.signature).toBe(evidence);
    expect(evidence).toEqual(evidenceBefore);
  });

  it.each([
    { evidenceVersion: 2, label: 'lower/predecessor' },
    { evidenceVersion: 4, label: 'higher' },
  ])(
    '$label signed$evidenceVersion/execution3 refuses without result, history changes, or evidence rewriting',
    ({ evidenceVersion }) => {
      const versions = originalAndAmendment();
      const before = structuredClone(versions);
      const priorHead = currentVersion(versions);
      const matching = signedEvidence(3);
      const evidence = signedEvidence(evidenceVersion);
      const { versionNo: matchingVersion, ...matchingFields } = matching;
      const { versionNo: mismatchedVersion, ...mismatchedFields } = evidence;
      expect([matchingVersion, mismatchedVersion]).toEqual([3, evidenceVersion]);
      expect(mismatchedFields).toEqual(matchingFields);
      const evidenceBefore = structuredClone(evidence);
      const version = { ...versionInput(3, 'esign-execution'), signature: evidence };
      const versionBefore = structuredClone(version);
      let invocation: ReturnType<typeof amendDocumentCommand.invoke> | undefined;
      let failure: unknown;
      try {
        invocation = amendDocumentCommand.invoke(
          capabilityRegistryV1,
          [grant],
          { tenantId, scope: {} },
          { versions, version },
        );
      } catch (error) {
        failure = error;
      }
      expect(versions).toEqual(before);
      expect(currentVersion(versions)).toBe(priorHead);
      expect(version).toEqual(versionBefore);
      expect(version.signature).toBe(evidence);
      expect(evidence).toEqual(evidenceBefore);
      expect(failure).toBeInstanceOf(DocumentError);
      expect((failure as DocumentError).message).toBe(
        'signature evidence must be for this execution version',
      );
      expect(invocation).toBeUndefined();
    },
  );
});
