import {
  capabilityRegistryV1,
  CapabilityDeniedError,
  type CapabilityGrant,
} from '@practicehub/platform-core';
import { describe, expect, it } from 'vitest';

import { blobRefFor, contentByteLength, hashContent } from './blob.js';
import { amendDocumentCommand } from './commands/amend-document.command.js';
import { appendDocumentVersion, currentVersion, type DocumentVersionInput } from './records.js';

const northwind = 'northwind-synthetic';
const riverbend = 'riverbend-synthetic';
const northwindContext = Object.freeze({ tenantId: northwind, scope: Object.freeze({}) });

function grant(tenantId: string, state: CapabilityGrant['state']): readonly CapabilityGrant[] {
  return Object.freeze([
    Object.freeze({
      capabilityId: 'documents.records',
      tenantId,
      scope: Object.freeze({}),
      state,
      sinceEventId: state === 'disabled' ? null : 'synthetic-cap:pkg104-northwind',
      evidenceRefs: Object.freeze(['synthetic-evidence:pkg104']),
      rollbackRef: 'synthetic-rollback:pkg104',
      synthetic: true,
    }),
  ]);
}

const authorizedNorthwindGrant = grant(northwind, 'simulated');

function fixtures(tenantId: string, label: string) {
  function version(versionNo: number, kind: DocumentVersionInput['kind']): DocumentVersionInput {
    const bytes = `synthetic-pkg104:${label}:v${versionNo}`;
    const contentHash = hashContent(bytes);
    return Object.freeze({
      tenantId,
      documentId: `pkg104-${label}`,
      versionEventId: `pkg104-${label}-v${versionNo}`,
      versionNo,
      kind,
      blobRef: blobRefFor(contentHash),
      contentHash,
      contentBytes: contentByteLength(bytes),
      mediaType: 'text/plain',
      actorRef: 'synthetic-staff:pkg104',
      occurredAt: '2026-03-05T10:00:00Z',
      synthetic: true,
      ...(kind === 'correction'
        ? {
            supersedesVersionNo: 1,
            reasonRef: 'synthetic-reason:pkg104-correction',
          }
        : {}),
    });
  }
  const original = appendDocumentVersion([], version(1, 'original'));
  return {
    versions: Object.freeze(original.versions.map((v) => Object.freeze(v))),
    correction: version(2, 'correction'),
  };
}

describe('PKG104 amendment authorized-context/payload tenant binding', () => {
  it('allows an otherwise valid Northwind correction with matching context/grant/result tenants', () => {
    const own = fixtures(northwind, 'northwind');
    const before = JSON.stringify(own);
    const invocation = amendDocumentCommand.invoke(
      capabilityRegistryV1,
      authorizedNorthwindGrant,
      northwindContext,
      { versions: own.versions, version: own.correction },
    );
    expect(invocation.decision).toMatchObject({
      allowed: true,
      tenantId: northwind,
      capabilityId: 'documents.records',
      grantState: 'simulated',
      minimumState: 'simulated',
    });
    expect(invocation.result.version).toEqual({ ...own.correction, superseded: false });
    expect(currentVersion(invocation.result.versions)).toBe(invocation.result.version);
    expect(invocation.result.versions.map((v) => v.tenantId)).toEqual([northwind, northwind]);
    expect(JSON.stringify(own)).toBe(before);
  });

  it('REFUSES a valid Riverbend correction under the same authorized Northwind context and grant', () => {
    // Required refusal stays failing if the command returns foreign content.
    // Assumption: the typed caller can supply context and payload independently.
    // This is not an HTTP/DB/RLS or authenticated end-user exploit demonstration.
    const own = fixtures(northwind, 'northwind');
    const foreign = fixtures(riverbend, 'riverbend');
    const before = JSON.stringify({ own, foreign, authorizedNorthwindGrant, northwindContext });
    // Prove otherwise-valid domain input without granting Riverbend authority.
    const domainControl = appendDocumentVersion(foreign.versions, foreign.correction);
    expect(domainControl.version).toEqual({ ...foreign.correction, superseded: false });
    const observed: {
      returned?: ReturnType<typeof amendDocumentCommand.invoke>;
      error?: unknown;
    } = {};
    try {
      observed.returned = amendDocumentCommand.invoke(
        capabilityRegistryV1,
        authorizedNorthwindGrant,
        northwindContext,
        { versions: foreign.versions, version: foreign.correction },
      );
    } catch (error) {
      observed.error = error;
    }
    // Assertions before the required regression failure preserve mutation checks.
    expect(JSON.stringify({ own, foreign, authorizedNorthwindGrant, northwindContext })).toBe(
      before,
    );
    expect(currentVersion(foreign.versions)?.versionNo).toBe(1);
    expect(currentVersion(own.versions)?.versionNo).toBe(1);
    console.info(
      'PKG104_CONTEXT_PAYLOAD_OBSERVATION ' +
        JSON.stringify({
          contextTenant: northwindContext.tenantId,
          grantTenants: authorizedNorthwindGrant.map((g) => g.tenantId),
          payloadTenant: foreign.correction.tenantId,
          returned: observed.returned ?? null,
          errorName: observed.error instanceof Error ? observed.error.name : null,
        }),
    );
    expect(
      observed.returned,
      'authorized context must not return a foreign amendment result',
    ).toBeUndefined();
    expect(observed.error, 'tenant mismatch must refuse before foreign result').toBeInstanceOf(
      Error,
    );
  });

  it('denies a matched disabled Riverbend context without treating it as the mismatch regression', () => {
    const foreign = fixtures(riverbend, 'riverbend-disabled');
    const disabled = grant(riverbend, 'disabled');
    const before = JSON.stringify({ foreign, disabled });
    let returned: ReturnType<typeof amendDocumentCommand.invoke> | undefined;
    try {
      expect(() => {
        returned = amendDocumentCommand.invoke(
          capabilityRegistryV1,
          disabled,
          { tenantId: riverbend, scope: {} },
          { versions: foreign.versions, version: foreign.correction },
        );
      }).toThrow(CapabilityDeniedError);
    } finally {
      expect(returned).toBeUndefined();
      expect(JSON.stringify({ foreign, disabled })).toBe(before);
      expect(currentVersion(foreign.versions)?.versionNo).toBe(1);
    }
  });
});
