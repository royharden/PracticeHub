/** PKG103: actual synthetic rail outcomes through the governed record amendment. */
import {
  CapabilityDeniedError,
  capabilityRegistryV1,
  foldCapabilityEvents,
  syntheticCapabilitySeedV1,
  type CapabilityGrant,
} from '@practicehub/platform-core';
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

const tenant = 'northwind-synthetic';
const documentId = 'nd-pkg103-esign';
const signerRefs = ['synthetic-patient:pkg103'];
const content = 'synthetic-pkg103-signed-artifact';
const registry = capabilityRegistryV1;
const seededGrants: readonly CapabilityGrant[] = [
  ...syntheticCapabilitySeedV1.initialGrants,
  ...foldCapabilityEvents(registry, [], syntheticCapabilitySeedV1.events),
];

function request(tenantId = tenant, requestedDocument = documentId): SignatureRequest {
  return {
    requestId: 'nesr-pkg103-0002',
    tenantId,
    documentId: requestedDocument,
    versionNo: 2,
    contentHash: hashContent(content),
    signerRefs: [...signerRefs],
    method: 'click-to-sign',
    synthetic: true,
  };
}

function original(tenantId = tenant) {
  const bytes = 'synthetic-pkg103-original';
  return appendDocumentVersion([], {
    versionEventId: 'nv-pkg103-0001',
    tenantId,
    documentId,
    versionNo: 1,
    kind: 'original',
    blobRef: blobRefFor(hashContent(bytes)),
    contentHash: hashContent(bytes),
    contentBytes: contentByteLength(bytes),
    mediaType: 'application/pdf',
    actorRef: 'synthetic-portal:intake',
    occurredAt: '2026-03-09T08:00:00Z',
    synthetic: true,
  }).versions;
}

function execution(signature: SignatureEvidence, tenantId = tenant): DocumentVersionInput {
  return {
    versionEventId: 'nv-pkg103-0002',
    tenantId,
    documentId,
    versionNo: 2,
    kind: 'esign-execution',
    blobRef: blobRefFor(hashContent(content)),
    contentHash: hashContent(content),
    contentBytes: contentByteLength(content),
    mediaType: 'application/pdf',
    supersedesVersionNo: 1,
    signature,
    actorRef: 'synthetic-esign:rail',
    occurredAt: '2026-03-09T08:30:00Z',
    synthetic: true,
  };
}

const simulatedGrant: CapabilityGrant = {
  capabilityId: 'documents.records',
  tenantId: tenant,
  scope: {},
  state: 'simulated',
  sinceEventId: 'synthetic-cap-pkg103-test-only',
  evidenceRefs: ['synthetic-gate:pkg103'],
  rollbackRef: 'registry-event-replay',
  synthetic: true,
};

describe('PKG103 gated e-sign simulator closure journey', () => {
  it('same-target signed request/poll closes only through the allowed amendment command', () => {
    const versions = original();
    const before = structuredClone(versions);
    const seedBefore = structuredClone(seededGrants);
    expect(currentVersion(versions)).toMatchObject({
      versionNo: 1,
      kind: 'original',
      superseded: false,
    });
    const rail = createEsignStub('signed');
    const signatureRequest = request();
    const transmitted = rail.request(signatureRequest);
    const evidence = rail.poll(signatureRequest.requestId);
    expect(evidence).toBe(transmitted);
    expect(evidence).toMatchObject({
      requestId: 'nesr-pkg103-0002',
      tenantId: tenant,
      documentId,
      versionNo: 2,
      status: 'signed',
      signerRefs,
      method: 'click-to-sign',
      synthetic: true,
      signedAt: '2026-03-09T08:30:00Z',
      evidenceRef: 'synthetic-esign-evidence:nesr-pkg103-0002',
    });
    expect(evidence.certificateHash).toMatch(/^[0-9a-f]{64}$/);
    const evidenceBefore = structuredClone(evidence);
    // Receiving a rail result alone does not append or move the input head.
    expect(versions).toEqual(before);
    expect(currentVersion(versions)?.versionNo).toBe(1);
    const invocation = amendDocumentCommand.invoke(
      registry,
      [simulatedGrant],
      { tenantId: tenant, scope: {} },
      { versions, version: execution(evidence) },
    );
    expect(invocation.decision.allowed).toBe(true);
    expect(invocation.decision.capabilityId).toBe('documents.records');
    expect(invocation.result.versions).toHaveLength(2);
    expect(invocation.result.version.signature).toBe(evidence);
    expect(invocation.result.version.signature).toEqual(evidenceBefore);
    expect(invocation.result.version.signature?.signerRefs).toEqual(signerRefs);
    expect(invocation.result.version.signature?.certificateHash).toBe(evidence.certificateHash);
    expect(currentVersion(invocation.result.versions)).toEqual(invocation.result.version);
    expect(currentVersion(invocation.result.versions)).toMatchObject({
      versionNo: 2,
      kind: 'esign-execution',
      supersedesVersionNo: 1,
    });
    expect(invocation.result.versions[0]).toEqual({ ...before[0], superseded: true });
    expect(versions).toEqual(before);
    expect(currentVersion(versions)?.versionNo).toBe(1);
    expect(evidence).toEqual(evidenceBefore);
    expect(seededGrants).toEqual(seedBefore);
  });

  it.each(['pending', 'declined'] as const)(
    '%s poll is not closure even with simulated authority',
    (scenario) => {
      const versions = original();
      const before = structuredClone(versions);
      const rail = createEsignStub(scenario);
      const transmitted = rail.request(request());
      const evidence = rail.poll('nesr-pkg103-0002');
      const evidenceBefore = structuredClone(evidence);
      expect(evidence).toBe(transmitted);
      expect(evidence.status).toBe(scenario);
      expect(evidence.certificateHash).toBeUndefined();
      expect(evidence.signedAt).toBeUndefined();
      let invocation: unknown;
      expect(() => {
        invocation = amendDocumentCommand.invoke(
          registry,
          [simulatedGrant],
          { tenantId: tenant, scope: {} },
          { versions, version: execution(evidence) },
        );
      }).toThrow(DocumentError);
      expect(invocation).toBeUndefined();
      expect(rail.poll('nesr-pkg103-0002')).toEqual(evidenceBefore);
      expect(versions).toEqual(before);
      expect(currentVersion(versions)).toEqual(before[0]);
      expect(versions.some((version) => version.kind === 'esign-execution')).toBe(false);
    },
  );

  it.each([
    { tenantId: tenant, state: 'scaffolded' },
    { tenantId: 'riverbend-synthetic', state: 'disabled' },
  ])('signed evidence does not bypass seeded $state capability', ({ tenantId, state }) => {
    const seedBefore = structuredClone(seededGrants);
    // The protective original is genuinely appended ungated for this denied tenant.
    const versions = original(tenantId);
    const before = structuredClone(versions);
    expect(
      seededGrants.some(
        (grant) =>
          grant.tenantId === tenantId &&
          grant.capabilityId === 'documents.records' &&
          grant.state === state,
      ),
    ).toBe(true);
    const rail = createEsignStub('signed');
    rail.request(request(tenantId));
    const evidence = rail.poll('nesr-pkg103-0002');
    const evidenceBefore = structuredClone(evidence);
    expect(evidence.status).toBe('signed');
    let invocation: unknown;
    expect(() => {
      invocation = amendDocumentCommand.invoke(
        registry,
        seededGrants,
        { tenantId, scope: {} },
        { versions, version: execution(evidence, tenantId) },
      );
    }).toThrow(CapabilityDeniedError);
    expect(invocation).toBeUndefined();
    expect(versions).toEqual(before);
    expect(currentVersion(versions)).toEqual(before[0]);
    expect(evidence).toEqual(evidenceBefore);
    expect(seededGrants).toEqual(seedBefore);
  });

  it.each([
    {
      label: 'different tenant',
      evidenceTenant: 'riverbend-synthetic',
      evidenceDocument: documentId,
    },
    { label: 'different document', evidenceTenant: tenant, evidenceDocument: 'nd-pkg103-other' },
  ])(
    'real signed evidence for $label refuses in the valid local command context',
    ({ evidenceTenant, evidenceDocument }) => {
      const versions = original();
      const before = structuredClone(versions);
      const rail = createEsignStub('signed');
      rail.request(request(evidenceTenant, evidenceDocument));
      const evidence = rail.poll('nesr-pkg103-0002');
      const evidenceBefore = structuredClone(evidence);
      expect(evidence.status).toBe('signed');
      expect(evidence.tenantId).toBe(evidenceTenant);
      expect(evidence.documentId).toBe(evidenceDocument);
      let invocation: unknown;
      expect(() => {
        invocation = amendDocumentCommand.invoke(
          registry,
          [simulatedGrant],
          { tenantId: tenant, scope: {} },
          { versions, version: execution(evidence) },
        );
      }).toThrow('signature evidence must be for this tenant and document');
      expect(invocation).toBeUndefined();
      expect(versions).toEqual(before);
      expect(currentVersion(versions)).toEqual(before[0]);
      expect(evidence).toEqual(evidenceBefore);
    },
  );

  it('unknown-request polling refuses and preserves original history', () => {
    const versions = original();
    const before = structuredClone(versions);
    const rail = createEsignStub('signed');
    let outcome: unknown;
    expect(() => {
      outcome = rail.poll('nesr-pkg103-unknown');
    }).toThrow('esign-sim has no outcome for request nesr-pkg103-unknown');
    expect(outcome).toBeUndefined();
    expect(versions).toEqual(before);
    expect(currentVersion(versions)).toEqual(before[0]);
  });
});
