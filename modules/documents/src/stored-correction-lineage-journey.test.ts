import {
  capabilityRegistryV1,
  CapabilityDeniedError,
  type CapabilityGrant,
} from '@practicehub/platform-core';
import { describe, expect, it } from 'vitest';

import { InMemoryBlobStore } from './blob.js';
import { amendDocumentCommand } from './commands/amend-document.command.js';
import { DocumentError } from './document.js';
import {
  appendDocumentVersion,
  currentVersion,
  versionLineage,
  type DocumentVersion,
  type DocumentVersionInput,
} from './records.js';

const tenant = 'northwind-synthetic';
const documentId = 'pkg102-document';
const context = Object.freeze({ tenantId: tenant, scope: Object.freeze({}) });
// Independent literal UTF-8 lengths and SHA-256 fixtures, not the blob helpers.
const originalContent = {
  bytes: 'synthetic original: caf\u00e9 \u2603',
  length: 29,
  hash: '85bc18122ad14213a4ca26ca3d6e710f318b267866bf9b9cae147ac199a3a5dc',
};
const correctionContent = {
  bytes: 'synthetic corrected: na\u00efve \u2713',
  length: 31,
  hash: '8eb7664050f207d518fc6d7e4eeb426a9360cd57a94fb758350504412ab9f8bd',
};
const disagreementContent = {
  bytes: 'synthetic disagreement: r\u00e9sum\u00e9 \u2206',
  length: 36,
  hash: 'bcfc96d5a351b157becf04eabbe09e0d112539654c75c269f0b7b4678c1c78a0',
};

function storedVersion(
  store: InMemoryBlobStore,
  content: typeof originalContent,
  fields: Pick<DocumentVersionInput, 'versionEventId' | 'versionNo' | 'kind'> &
    Partial<
      Pick<
        DocumentVersionInput,
        'tenantId' | 'documentId' | 'supersedesVersionNo' | 'concernsVersionNo' | 'reasonRef'
      >
    >,
): DocumentVersionInput {
  const stat = store.put({ bytes: content.bytes, mediaType: 'text/plain', synthetic: true });
  expect(stat).toEqual({
    ref: `blob://documents/${content.hash}`,
    contentHash: content.hash,
    contentBytes: content.length,
    mediaType: 'text/plain',
  });
  // Anchors come from actual put results; literals above are independent oracles.
  return Object.freeze({
    tenantId: tenant,
    documentId,
    blobRef: stat.ref,
    contentHash: stat.contentHash,
    contentBytes: stat.contentBytes,
    mediaType: stat.mediaType,
    actorRef: 'synthetic-staff:pkg102',
    occurredAt: '2026-03-05T10:00:00Z',
    synthetic: true,
    ...fields,
  });
}

function frozenHistory(versions: readonly DocumentVersion[]): readonly DocumentVersion[] {
  return Object.freeze(versions.map((version) => Object.freeze(version)));
}

function original(store: InMemoryBlobStore) {
  const input = storedVersion(store, originalContent, {
    versionEventId: 'pkg102-original',
    versionNo: 1,
    kind: 'original',
  });
  const result = appendDocumentVersion([], input);
  return {
    input,
    version: Object.freeze(result.version),
    versions: frozenHistory(result.versions),
  };
}

function correction(store: InMemoryBlobStore): DocumentVersionInput {
  return storedVersion(store, correctionContent, {
    versionEventId: 'pkg102-correction',
    versionNo: 2,
    kind: 'correction',
    supersedesVersionNo: 1,
    reasonRef: 'synthetic-reason:pkg102-correction',
  });
}

function grants(state: CapabilityGrant['state']): readonly CapabilityGrant[] {
  return Object.freeze([
    Object.freeze({
      capabilityId: 'documents.records',
      tenantId: tenant,
      scope: Object.freeze({}),
      state,
      sinceEventId: 'synthetic-cap:pkg102',
      evidenceRefs: Object.freeze(['synthetic-evidence:pkg102']),
      rollbackRef: 'synthetic-rollback:pkg102',
      synthetic: true,
    }),
  ]);
}

function expectStored(
  store: InMemoryBlobStore,
  version: DocumentVersion,
  content: typeof originalContent,
) {
  expect(store.get(version.blobRef)).toEqual({
    ref: version.blobRef,
    contentHash: content.hash,
    contentBytes: content.length,
    mediaType: 'text/plain',
    bytes: content.bytes,
  });
  expect(version.blobRef).toBe(`blob://documents/${content.hash}`);
  expect(version.contentHash).toBe(content.hash);
  expect(version.contentBytes).toBe(content.length);
}

describe('PKG102 stored UTF-8 -> gated correction -> preserved lineage', () => {
  it('returns a corrected head and retains retrievable original bytes without mutating the caller log', () => {
    // Catches disconnected/invented anchors, overwrite of the source object/bytes,
    // missing supersession, and a head/lineage disconnected from the command result.
    const store = new InMemoryBlobStore();
    const first = original(store);
    const candidate = correction(store);
    const before = JSON.stringify({ first, candidate });
    const originalBlob = store.get(first.version.blobRef);
    const invocation = amendDocumentCommand.invoke(
      capabilityRegistryV1,
      grants('simulated'),
      context,
      Object.freeze({ versions: first.versions, version: candidate }),
    );
    expect(invocation.decision).toMatchObject({
      allowed: true,
      tenantId: tenant,
      capabilityId: 'documents.records',
      minimumState: 'simulated',
      grantState: 'simulated',
      checkpoint: 'drain',
      sinceEventId: 'synthetic-cap:pkg102',
    });
    expect(invocation.result.version).toEqual({ ...candidate, superseded: false });
    const lineage = versionLineage(invocation.result.versions, tenant, documentId);
    expect(lineage).toEqual([{ ...first.version, superseded: true }, invocation.result.version]);
    expect(lineage.map((v) => v.versionNo)).toEqual([1, 2]);
    expect(currentVersion(lineage)).toBe(invocation.result.version);
    expect(currentVersion(lineage)?.kind).toBe('correction');
    expect(currentVersion(first.versions)).toBe(first.version);
    expect(first.version.superseded).toBe(false);
    expect(lineage[0]).not.toBe(first.version);
    for (const version of lineage) {
      expectStored(store, version, version.versionNo === 1 ? originalContent : correctionContent);
    }
    expect(store.get(first.version.blobRef)).toEqual(originalBlob);
    expect(JSON.stringify({ first, candidate })).toBe(before);
  });

  it.each(['scaffolded', 'disabled'] as const)(
    'keeps the original after %s denial and appends patient disagreement ungated',
    (state) => {
      // Candidate bytes are prepared before the denied command; only the version
      // append is gated. The patient's disagreement must not inherit that gate.
      const store = new InMemoryBlobStore();
      const first = original(store);
      const candidate = correction(store);
      const grant = grants(state);
      const before = JSON.stringify({ first, candidate, grant });
      let returned: ReturnType<typeof amendDocumentCommand.invoke> | undefined;
      expect(() => {
        returned = amendDocumentCommand.invoke(capabilityRegistryV1, grant, context, {
          versions: first.versions,
          version: candidate,
        });
      }).toThrow(CapabilityDeniedError);
      expect(returned).toBeUndefined();
      expect(currentVersion(first.versions)).toBe(first.version);
      expect(store.has(candidate.blobRef)).toBe(true);
      expect(store.get(candidate.blobRef).bytes).toBe(correctionContent.bytes);

      const statement = storedVersion(store, disagreementContent, {
        versionEventId: `pkg102-disagreement-${state}`,
        versionNo: 2,
        kind: 'statement-of-disagreement',
        concernsVersionNo: 1,
      });
      const appended = appendDocumentVersion(first.versions, statement);
      const lineage = versionLineage(appended.versions, tenant, documentId);
      expect(lineage).toEqual([first.version, { ...statement, superseded: false }]);
      expect(appended.version.concernsVersionNo).toBe(1);
      expect(appended.version.supersedesVersionNo).toBeUndefined();
      expect(currentVersion(lineage)).toBe(first.version);
      expectStored(store, first.version, originalContent);
      expectStored(store, appended.version, disagreementContent);
      expect(lineage.some((v) => v.blobRef === candidate.blobRef)).toBe(false);
      expect(JSON.stringify({ first, candidate, grant })).toBe(before);
    },
  );

  it('refuses a reasonless correction for the missing reason and preserves the original head/bytes', () => {
    const store = new InMemoryBlobStore();
    const first = original(store);
    const valid = correction(store);
    const { reasonRef: omittedReason, ...withoutReason } = valid;
    expect(omittedReason).toBe('synthetic-reason:pkg102-correction');
    const candidate = Object.freeze({ ...withoutReason, versionEventId: 'pkg102-reasonless' });
    const before = JSON.stringify({ first, candidate });
    expect(() =>
      amendDocumentCommand.invoke(capabilityRegistryV1, grants('simulated'), context, {
        versions: first.versions,
        version: candidate,
      }),
    ).toThrow(
      new DocumentError('a correction records its reason (REQ-DOC-003 — the amendment basis)'),
    );
    expect(currentVersion(first.versions)).toBe(first.version);
    expect(versionLineage(first.versions, tenant, documentId)).toEqual([first.version]);
    expectStored(store, first.version, originalContent);
    expect(JSON.stringify({ first, candidate })).toBe(before);
  });

  it('refuses a stale correction against returned v2 for head mismatch rather than invalid identifiers', () => {
    const store = new InMemoryBlobStore();
    const first = original(store);
    const accepted = amendDocumentCommand.invoke(
      capabilityRegistryV1,
      grants('simulated'),
      context,
      { versions: first.versions, version: correction(store) },
    ).result;
    const history = frozenHistory(accepted.versions);
    const stale = Object.freeze({
      ...correction(store),
      versionEventId: 'pkg102-stale-v3',
      versionNo: 3,
    });
    const before = JSON.stringify({ first, history, stale });
    expect(() =>
      amendDocumentCommand.invoke(capabilityRegistryV1, grants('simulated'), context, {
        versions: history,
        version: stale,
      }),
    ).toThrow(new DocumentError('a correction must supersede the current head (v2); got v1'));
    expect(currentVersion(history)).toBe(accepted.version);
    expect(versionLineage(history, tenant, documentId).map((v) => v.versionNo)).toEqual([1, 2]);
    expectStored(store, accepted.version, correctionContent);
    expectStored(store, first.version, originalContent);
    expect(JSON.stringify({ first, history, stale })).toBe(before);
  });

  it('scopes preserved lineage by both tenant and document before asking for a current head', () => {
    // Foreign records share version numbers and one tenant/document key in turn.
    // Scoping belongs to versionLineage, never automatic currentVersion isolation.
    const store = new InMemoryBlobStore();
    const first = original(store);
    const accepted = amendDocumentCommand.invoke(
      capabilityRegistryV1,
      grants('simulated'),
      context,
      { versions: first.versions, version: correction(store) },
    ).result;
    const otherDocInput = storedVersion(store, originalContent, {
      versionEventId: 'pkg102-other-document',
      versionNo: 1,
      kind: 'original',
      documentId: 'pkg102-other-document',
    });
    const otherTenantInput = storedVersion(store, disagreementContent, {
      versionEventId: 'pkg102-other-tenant',
      versionNo: 1,
      kind: 'original',
      tenantId: 'riverbend-synthetic',
    });
    const otherDoc = appendDocumentVersion([], otherDocInput).version;
    const otherTenant = appendDocumentVersion([], otherTenantInput).version;
    const mixed = frozenHistory([otherTenant, otherDoc, ...accepted.versions]);
    const before = JSON.stringify(mixed);
    const own = versionLineage(mixed, tenant, documentId);
    expect(own).toEqual([{ ...first.version, superseded: true }, accepted.version]);
    expect(own.every((v) => v.tenantId === tenant && v.documentId === documentId)).toBe(true);
    expect(currentVersion(own)).toBe(accepted.version);
    expect(versionLineage(mixed, tenant, 'pkg102-other-document')).toEqual([otherDoc]);
    expect(versionLineage(mixed, 'riverbend-synthetic', documentId)).toEqual([otherTenant]);
    expect(versionLineage(mixed, 'unknown-synthetic', documentId)).toEqual([]);
    expect(versionLineage(mixed, tenant, 'pkg102-missing')).toEqual([]);
    for (const version of own) {
      expectStored(store, version, version.versionNo === 1 ? originalContent : correctionContent);
    }
    expectStored(store, accepted.version, correctionContent);
    expect(JSON.stringify(mixed)).toBe(before);
  });
});
