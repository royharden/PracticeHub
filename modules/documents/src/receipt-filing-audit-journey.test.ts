import { createHash } from 'node:crypto';

import {
  CapabilityDeniedError,
  capabilityRegistryV1,
  foldCapabilityEvents,
  syntheticCapabilitySeedV1,
  type CapabilityGrant,
} from '@practicehub/platform-core';
import { describe, expect, it } from 'vitest';

import { emitAuditEvent, emptyChainState } from '../../audit-evidence/src/audit.js';
import { InMemoryBlobStore } from './blob.js';
import { fileDocumentCommand } from './commands/file-document.command.js';
import {
  documentFiledAuditInput,
  foldDocumentState,
  receiveDocument,
  resolveDocumentState,
  type DocumentEventInput,
} from './document.js';

const registry = capabilityRegistryV1;
const seededGrants: readonly CapabilityGrant[] = [
  ...syntheticCapabilitySeedV1.initialGrants,
  ...foldCapabilityEvents(registry, [], syntheticCapabilitySeedV1.events),
];

function receipt(tenantId = 'northwind-synthetic') {
  const bytes = 'synthetic intake: café — 東京';
  const store = new InMemoryBlobStore();
  const received = receiveDocument(store, [], {
    documentEventId: 'pkg98-received',
    documentId: 'pkg98-document',
    tenantId,
    source: 'portal_upload',
    bytes,
    mediaType: 'text/plain',
    pageCount: 1,
    actorRef: 'synthetic-intake:pkg98',
    occurredAt: '2026-10-30T12:00:00Z',
    synthetic: true,
  });
  const expectedHash = createHash('sha256').update(bytes, 'utf8').digest('hex');
  expect(received.blobRef).toBe(`blob://documents/${expectedHash}`);
  expect(store.get(received.blobRef)).toEqual({
    bytes,
    ref: received.blobRef,
    contentHash: expectedHash,
    contentBytes: Buffer.byteLength(bytes, 'utf8'),
    mediaType: 'text/plain',
  });
  expect(Buffer.byteLength(bytes, 'utf8')).toBeGreaterThan(bytes.length);
  expect(received.event.contentHash).toBe(expectedHash);
  expect(resolveDocumentState(received.log, tenantId, 'pkg98-document')).toMatchObject({
    status: 'received',
    blobRef: received.blobRef,
    contentHash: expectedHash,
    contentBytes: Buffer.byteLength(bytes, 'utf8'),
  });
  return { store, received, tenantId, expectedHash };
}

function filing(tenantId: string): DocumentEventInput {
  // No receipt fields are copied into this lifecycle event: contract section 2.
  return {
    documentEventId: 'pkg98-filed',
    documentId: 'pkg98-document',
    tenantId,
    eventType: 'filed',
    actorRef: 'synthetic-staff:pkg98',
    occurredAt: '2026-10-30T12:01:00Z',
    matchedPersonRef: 'synthetic-person:pkg98',
    evidenceRef: 'synthetic-evidence:pkg98-match',
    synthetic: true,
  };
}

function filedJourney() {
  const original = receipt();
  const beforeLog = structuredClone(original.received.log);
  const beforeSeeds = structuredClone(seededGrants);
  const testOnlyGrant: CapabilityGrant = {
    capabilityId: 'documents.intake',
    tenantId: original.tenantId,
    scope: {},
    state: 'simulated',
    sinceEventId: 'synthetic-pkg98-simulated',
    evidenceRefs: ['synthetic-gate:pkg98'],
    rollbackRef: 'registry-event-replay',
    synthetic: true,
  };
  const invocation = fileDocumentCommand.invoke(
    registry,
    [testOnlyGrant],
    { tenantId: original.tenantId, scope: {} },
    { log: original.received.log, event: filing(original.tenantId) },
  );
  expect(invocation.decision.allowed).toBe(true);
  expect(invocation.decision.capabilityId).toBe('documents.intake');
  expect(invocation.result.log).toHaveLength(2);
  expect(invocation.result.log.filter((event) => event.eventType === 'filed')).toHaveLength(1);
  expect(invocation.result.log[0]).toBe(original.received.event);
  expect(invocation.result.log[1]).toBe(invocation.result.event);
  expect(original.received.log).toEqual(beforeLog);
  expect(seededGrants).toEqual(beforeSeeds);
  const state = resolveDocumentState(invocation.result.log, original.tenantId, 'pkg98-document');
  expect(state).toEqual(
    foldDocumentState(invocation.result.log).get(`${original.tenantId}|pkg98-document`),
  );
  expect(state).toMatchObject({
    status: 'filed',
    matchedPersonRef: 'synthetic-person:pkg98',
    lastEventId: 'pkg98-filed',
    blobRef: original.received.blobRef,
    contentHash: original.expectedHash,
    contentBytes: original.received.event.contentBytes,
  });
  expect(invocation.result.event.evidenceRef).toBe('synthetic-evidence:pkg98-match');
  return { ...original, invocation };
}

describe('PKG98 real receipt -> gated filing -> audit journey', () => {
  it('files real multibyte receipt bytes while preserving the original integrity anchor', () => {
    filedJourney();
  });

  it('links the emitted allow audit hash to the original received bytes (regression)', () => {
    // what_bug_this_catches: a real filed event loses the receipt hash on the
    // command-to-audit seam, despite the folded projection retaining it.
    const { received, tenantId, expectedHash, invocation } = filedJourney();
    const input = documentFiledAuditInput(invocation.result.event, 'allow', invocation.result.log);
    const emitted = emitAuditEvent(emptyChainState, { ...input, auditId: 'pkg98-audit' });
    expect(emitted.record).toMatchObject({
      tenantId,
      stream: 'access',
      action: 'document-filed',
      subjectRef: 'synthetic-person:pkg98',
      actorRef: invocation.result.event.actorRef,
      decision: 'allow',
    });
    expect(emitted.record.detail?.['document-id']).toBe(received.event.documentId);
    expect(emitted.record.detail?.['content-hash']).toBe(expectedHash);
  });

  it.each([
    ['scaffolded', 'northwind-synthetic'],
    ['disabled', 'riverbend-synthetic'],
  ])(
    'refuses seeded %s filing without changing its fresh receipt or emitting allow',
    (state, tenantId) => {
      const { received, store } = receipt(tenantId);
      expect(
        seededGrants.some(
          (grant) =>
            grant.tenantId === tenantId &&
            grant.capabilityId === 'documents.intake' &&
            grant.state === state,
        ),
      ).toBe(true);
      const beforeLog = structuredClone(received.log);
      const beforeState = resolveDocumentState(received.log, tenantId, 'pkg98-document');
      const beforeBlob = store.get(received.blobRef);
      const beforeSeeds = structuredClone(seededGrants);
      // This consumer emits only after a successful invoke; the handler has no
      // audit sink. No automatic denied-audit persistence is claimed here.
      let allowEmissions = 0;
      expect(() => {
        const invocation = fileDocumentCommand.invoke(
          registry,
          seededGrants,
          { tenantId, scope: {} },
          { log: received.log, event: filing(tenantId) },
        );
        emitAuditEvent(emptyChainState, {
          ...documentFiledAuditInput(invocation.result.event, 'allow', invocation.result.log),
          auditId: 'pkg98-denied-audit',
        });
        allowEmissions += 1;
      }).toThrow(CapabilityDeniedError);
      expect(allowEmissions).toBe(0);
      expect(received.log).toEqual(beforeLog);
      expect(received.log).toHaveLength(1);
      expect(received.log.some((event) => event.eventType === 'filed')).toBe(false);
      expect(resolveDocumentState(received.log, tenantId, 'pkg98-document')).toEqual(beforeState);
      expect(store.get(received.blobRef)).toEqual(beforeBlob);
      expect(seededGrants).toEqual(beforeSeeds);
    },
  );
});
