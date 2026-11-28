import {
  capabilityRegistryV1,
  CapabilityDeniedError,
  type CapabilityGrant,
} from '@practicehub/platform-core';
import { describe, expect, it } from 'vitest';

import { blobRefFor, contentByteLength, hashContent } from './blob.js';
import {
  amendDocumentCommand,
  type AmendDocumentCommandInput,
} from './commands/amend-document.command.js';
import { DocumentError } from './document.js';
import {
  appendDocumentVersion,
  currentVersion,
  versionLineage,
  type DocumentVersion,
  type DocumentVersionInput,
} from './records.js';

const northwind = 'northwind-synthetic';
const riverbend = 'riverbend-synthetic';
const tenants = [northwind, riverbend] as const;
const gatedKinds = ['amendment', 'correction', 'esign-execution'] as const;
const directions = [
  { tenantId: northwind, foreignTenantId: riverbend },
  { tenantId: riverbend, foreignTenantId: northwind },
];

function authority(tenantId: string, state: CapabilityGrant['state'] = 'simulated') {
  const context = Object.freeze({ tenantId, scope: Object.freeze({}) });
  const grants: readonly CapabilityGrant[] = Object.freeze([
    Object.freeze({
      capabilityId: 'documents.records',
      tenantId,
      scope: Object.freeze({}),
      state,
      sinceEventId: state === 'disabled' ? null : 'synthetic-cap:pkg104-history',
      evidenceRefs: Object.freeze(['synthetic-evidence:pkg104-history']),
      rollbackRef: 'synthetic-rollback:pkg104-history',
      synthetic: true,
    }),
  ]);
  return Object.freeze({ context, grants });
}

function version(
  tenantId: string,
  documentId: string,
  kind: DocumentVersionInput['kind'],
  versionNo = kind === 'original' ? 1 : 2,
): DocumentVersionInput {
  const bytes = `synthetic-pkg104-history:${documentId}:${kind}:${versionNo}`;
  const contentHash = hashContent(bytes);
  return Object.freeze({
    tenantId,
    documentId,
    versionEventId: `${documentId}-v${versionNo}`,
    kind,
    versionNo,
    blobRef: blobRefFor(contentHash),
    contentHash,
    contentBytes: contentByteLength(bytes),
    mediaType: 'text/plain',
    actorRef: 'synthetic-staff:pkg104-history',
    occurredAt: '2026-03-05T10:00:00Z',
    synthetic: true,
    ...(gatedKinds.some((gated) => gated === kind) ? { supersedesVersionNo: 1 } : {}),
    ...(kind === 'correction' ? { reasonRef: 'synthetic-reason:pkg104-history' } : {}),
    ...(kind === 'statement-of-disagreement' ? { concernsVersionNo: 1 } : {}),
    ...(kind === 'esign-execution'
      ? {
          signature: Object.freeze({
            requestId: 'synthetic-request:pkg104-history',
            tenantId,
            documentId,
            versionNo,
            status: 'signed' as const,
            signerRefs: Object.freeze(['synthetic-signer:pkg104']),
            method: 'click-to-sign' as const,
            certificateHash: 'a'.repeat(64),
            signedAt: '2026-03-05T10:00:00Z',
            evidenceRef: 'synthetic-signature:pkg104',
            synthetic: true as const,
          }),
        }
      : {}),
  });
}

function history(tenantId: string, documentId: string): readonly DocumentVersion[] {
  return Object.freeze(
    appendDocumentVersion([], version(tenantId, documentId, 'original')).versions.map((row) =>
      Object.freeze(row),
    ),
  );
}

function refusal(
  auth: ReturnType<typeof authority>,
  input: AmendDocumentCommandInput,
  message: string,
) {
  const before = JSON.stringify({ auth, input });
  let returned: ReturnType<typeof amendDocumentCommand.invoke> | undefined;
  expect(() => {
    returned = amendDocumentCommand.invoke(capabilityRegistryV1, auth.grants, auth.context, input);
  }).toThrow(new DocumentError(message));
  expect(returned).toBeUndefined();
  expect(JSON.stringify({ auth, input })).toBe(before);
}

describe('PKG104 staged authorized tenant payload and whole-history policy', () => {
  it.each(directions)(
    'refuses payload $foreignTenantId under $tenantId authority',
    ({ tenantId, foreignTenantId }) => {
      // what_bug_this_catches: authority for one tenant paired with a foreign result.
      const versions = history(foreignTenantId, 'pkg104-payload');
      const payload = version(foreignTenantId, 'pkg104-payload', 'correction');
      expect(appendDocumentVersion(versions, payload).version.kind).toBe('correction');
      refusal(
        authority(tenantId),
        Object.freeze({ versions, version: payload }),
        'amendDocument version must belong to the authorized tenant',
      );
      expect(currentVersion(versions)?.versionNo).toBe(1);
    },
  );

  for (const { tenantId, foreignTenantId } of directions) {
    for (const foreignDocument of ['pkg104-own', 'pkg104-foreign-document']) {
      it.each([0, 1, 2])(
        `refuses ${foreignTenantId}/${foreignDocument} row at position %i under ${tenantId}`,
        (position) => {
          // what_bug_this_catches: checking only payload, head, first/last row, or document.
          const own = history(tenantId, 'pkg104-own');
          const other = history(tenantId, 'pkg104-other');
          const foreign = history(foreignTenantId, foreignDocument);
          const rows = [...own, ...other];
          rows.splice(position, 0, ...foreign);
          const versions = Object.freeze(rows);
          const input = Object.freeze({
            versions,
            version: version(tenantId, 'pkg104-own', 'correction'),
          });
          // The unmodified domain accepts this collection; refusal is the command boundary.
          const domain = appendDocumentVersion(versions, input.version);
          expect(domain.versions.some((row) => row.tenantId === foreignTenantId)).toBe(true);
          refusal(
            authority(tenantId),
            input,
            'amendDocument history must belong to the authorized tenant',
          );
          expect(versions).toHaveLength(3);
          expect(currentVersion(own)?.versionNo).toBe(1);
          expect(currentVersion(foreign)?.versionNo).toBe(1);
        },
      );
    }
  }

  it.each(tenants)('preserves other-document rows in the same %s collection', (tenantId) => {
    // what_bug_this_catches: over-restricting to one document, filtering history,
    // or choosing the unrelated document's higher head instead of the payload document.
    const own = history(tenantId, 'pkg104-own');
    const other = appendDocumentVersion(
      history(tenantId, 'pkg104-other'),
      version(tenantId, 'pkg104-other', 'amendment', 9),
    );
    const otherRows = other.versions.map((row) => Object.freeze(row));
    const [otherOriginal, otherHead] = otherRows;
    if (otherOriginal === undefined || otherHead === undefined) {
      throw new Error('expected two fixture versions for the other document');
    }
    const versions = Object.freeze([otherOriginal, ...own, otherHead]);
    const input = Object.freeze({
      versions,
      version: version(tenantId, 'pkg104-own', 'correction'),
    });
    const auth = authority(tenantId);
    const before = JSON.stringify({ auth, input });
    const invocation = amendDocumentCommand.invoke(
      capabilityRegistryV1,
      auth.grants,
      auth.context,
      input,
    );
    expect(invocation.decision).toMatchObject({ allowed: true, tenantId });
    expect(invocation.result.versions).toHaveLength(4);
    expect(invocation.result.versions[0]).toBe(otherRows[0]);
    expect(invocation.result.versions[2]).toBe(otherRows[1]);
    expect(versionLineage(invocation.result.versions, tenantId, 'pkg104-other')).toEqual(
      other.versions,
    );
    const ownLineage = versionLineage(invocation.result.versions, tenantId, 'pkg104-own');
    expect(ownLineage).toEqual([{ ...own[0], superseded: true }, invocation.result.version]);
    expect(currentVersion(ownLineage)).toBe(invocation.result.version);
    expect(invocation.result.version.versionNo).toBe(2);
    expect(JSON.stringify({ auth, input })).toBe(before);
    expect(currentVersion(own)?.versionNo).toBe(1);
  });

  for (const tenantId of tenants) {
    it.each(gatedKinds)(
      `allows matched ${tenantId} %s and keeps caller inputs unchanged`,
      (kind) => {
        const input = Object.freeze({
          versions: history(tenantId, 'pkg104-matched'),
          version: version(tenantId, 'pkg104-matched', kind),
        });
        const auth = authority(tenantId);
        const before = JSON.stringify({ input, auth });
        const invocation = amendDocumentCommand.invoke(
          capabilityRegistryV1,
          auth.grants,
          auth.context,
          input,
        );
        expect(invocation.decision).toMatchObject({
          allowed: true,
          tenantId,
          capabilityId: 'documents.records',
          minimumState: 'simulated',
          grantState: 'simulated',
        });
        expect(Object.keys(invocation).sort()).toEqual(['decision', 'result']);
        expect(Object.keys(invocation.result).sort()).toEqual(['version', 'versions']);
        expect(invocation.result.version).toEqual({ ...input.version, superseded: false });
        expect(invocation.result.versions).toEqual([
          { ...input.versions[0], superseded: true },
          invocation.result.version,
        ]);
        expect(invocation.result.version).not.toBe(input.version);
        expect(currentVersion(invocation.result.versions)).toBe(invocation.result.version);
        expect(invocation.result.version.signature).toBe(input.version.signature);
        expect(JSON.stringify({ input, auth })).toBe(before);
        expect(currentVersion(input.versions)?.versionNo).toBe(1);
      },
    );

    it.each(gatedKinds)(`denies ${tenantId} %s before the handler reads any input`, (kind) => {
      // what_bug_this_catches: tenant/domain validation moved ahead of requireCapability.
      const auth = authority(tenantId, 'disabled');
      const before = JSON.stringify(auth);
      const foreignTenant = tenantId === northwind ? riverbend : northwind;
      const foreignHistory = history(foreignTenant, 'pkg104-disabled');
      const foreignVersion = version(foreignTenant, 'pkg104-disabled', kind);
      let reads = 0;
      const input: AmendDocumentCommandInput = Object.freeze({
        get versions() {
          reads += 1;
          return foreignHistory;
        },
        get version() {
          reads += 1;
          return foreignVersion;
        },
      });
      let returned: ReturnType<typeof amendDocumentCommand.invoke> | undefined;
      expect(() => {
        returned = amendDocumentCommand.invoke(
          capabilityRegistryV1,
          auth.grants,
          auth.context,
          input,
        );
      }).toThrow(CapabilityDeniedError);
      expect(reads).toBe(0);
      expect(returned).toBeUndefined();
      expect(JSON.stringify(auth)).toBe(before);
      expect(currentVersion(foreignHistory)?.versionNo).toBe(1);
    });
  }

  it.each(['original', 'statement-of-disagreement'] as const)(
    'keeps %s on the existing ungated append path',
    (kind) => {
      const versions =
        kind === 'original' ? Object.freeze([]) : history(northwind, 'pkg104-protective');
      const payload = version(northwind, 'pkg104-protective', kind);
      const before = JSON.stringify({ versions, payload });
      expect(appendDocumentVersion(versions, payload).version.kind).toBe(kind);
      refusal(
        authority(northwind),
        Object.freeze({ versions, version: payload }),
        `amendDocument handles record-altering versions only; ${JSON.stringify(kind)} ` +
          'is a protective/patient-right write — append it ungated',
      );
      expect(JSON.stringify({ versions, payload })).toBe(before);
    },
  );
});
