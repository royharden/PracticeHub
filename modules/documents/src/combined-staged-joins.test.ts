/** PKG106: one selected source tree, synthetic in-memory integration only. */
import { createHash } from 'node:crypto';
import type { PersonId } from '@practicehub/contracts';
import {
  capabilityRegistryV1,
  CapabilityDeniedError,
  type CapabilityGrant,
} from '@practicehub/platform-core';
import { describe, expect, it } from 'vitest';
import { createEsignStub } from '../../../sims/esign-sim/src/index.js';
import { emitAuditEvent, emptyChainState } from '../../audit-evidence/src/audit.js';
import { assembleRecordsExport, type GipaAuthorization } from '../../identity/src/gipa.js';
import { InMemoryBlobStore } from './blob.js';
import { amendDocumentCommand } from './commands/amend-document.command.js';
import { discloseRecordsCommand } from './commands/disclose-records.command.js';
import { fileDocumentCommand } from './commands/file-document.command.js';
import { documentFiledAuditInput, DocumentError, receiveDocument } from './document.js';
import { observeDocumentFiledAuditInput } from './document-filed-audit-observation.js';
import {
  appendDocumentVersion,
  currentVersion,
  disclosureAuditInput,
  type DocumentVersionInput,
  type GeneticExportAuthorization,
  type RecordsExportGuard,
} from './records.js';

const tenantId = 'northwind-synthetic';
const context = { tenantId, scope: {} };
const documentId = 'pkg106-document';
const subject = 'synthetic-person:pkg106';
const bytes = 'synthetic PKG106: café 東京';
const signedBytes = 'synthetic PKG106 signed: naïve ✓';
const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
const authorization: GeneticExportAuthorization = {
  authorizationId: 'synthetic-auth:pkg106',
  subjectPersonRef: subject,
  grantedOn: '2026-03-01',
  expiresOn: '2026-04-01',
  writtenEvidenceRef: 'synthetic-written:pkg106',
  status: 'active',
};
function grants(
  capabilityId: CapabilityGrant['capabilityId'],
  state: CapabilityGrant['state'] = 'simulated',
): readonly CapabilityGrant[] {
  return [
    {
      capabilityId,
      tenantId,
      scope: {},
      state,
      sinceEventId: 'synthetic-cap:pkg106',
      evidenceRefs: ['synthetic-evidence:pkg106'],
      rollbackRef: 'registry-event-replay',
      synthetic: true,
    },
  ];
}
const guard: RecordsExportGuard = (input) =>
  assembleRecordsExport({
    items: input.items,
    subjectPersonId: input.subjectPersonRef as PersonId,
    sendDate: input.sendDate,
    authorizations: input.authorizations.map((auth): GipaAuthorization => ({
      authorizationId: auth.authorizationId,
      tenantId,
      subjectPersonId: auth.subjectPersonRef as PersonId,
      scopeRef: 'synthetic-scope:pkg106',
      grantedOn: auth.grantedOn,
      expiresOn: auth.expiresOn,
      writtenEvidenceRef: auth.writtenEvidenceRef,
      status: auth.status,
      synthetic: true,
    })),
  });

function intake() {
  const store = new InMemoryBlobStore();
  const received = receiveDocument(store, [], {
    documentEventId: 'pkg106-received',
    documentId,
    tenantId,
    source: 'portal_upload',
    bytes,
    mediaType: 'text/plain',
    pageCount: 1,
    actorRef: 'synthetic-intake:pkg106',
    occurredAt: '2026-03-09T08:00:00Z',
    synthetic: true,
  });
  expect(received.blobRef).toBe(`blob://documents/${digest(bytes)}`);
  expect(received.event.contentBytes).toBe(Buffer.byteLength(bytes, 'utf8'));
  expect(store.get(received.blobRef).bytes).toBe(bytes);
  const filed = fileDocumentCommand.invoke(
    capabilityRegistryV1,
    grants('documents.intake'),
    context,
    {
      log: received.log,
      event: {
        documentEventId: 'pkg106-filed',
        documentId,
        tenantId,
        eventType: 'filed',
        matchedPersonRef: subject,
        evidenceRef: 'synthetic-match:pkg106',
        actorRef: 'synthetic-staff:pkg106',
        occurredAt: '2026-03-09T08:01:00Z',
        synthetic: true,
      },
    },
  );
  const audit = emitAuditEvent(emptyChainState, {
    ...documentFiledAuditInput(filed.result.event, 'allow', filed.result.log),
    auditId: 'pkg106-filed-audit',
  });
  expect(audit.record.detail?.['content-hash']).toBe(digest(bytes));
  expect(
    observeDocumentFiledAuditInput(filed.result.event, 'allow', filed.result.log),
  ).toMatchObject({ status: 'observed', contentHash: digest(bytes) });
  const stat = store.get(received.blobRef);
  const original = appendDocumentVersion([], {
    versionEventId: 'pkg106-v1',
    tenantId,
    documentId,
    versionNo: 1,
    kind: 'original',
    blobRef: stat.ref,
    contentHash: stat.contentHash,
    contentBytes: stat.contentBytes,
    mediaType: stat.mediaType,
    actorRef: 'synthetic-staff:pkg106',
    occurredAt: '2026-03-09T08:02:00Z',
    synthetic: true,
  });
  return { store, received, filed, audit, original };
}

function signedVersion(store: InMemoryBlobStore, evidenceVersion = 2): DocumentVersionInput {
  const stat = store.put({ bytes: signedBytes, mediaType: 'text/plain', synthetic: true });
  expect(stat.contentHash).toBe(digest(signedBytes));
  expect(stat.contentBytes).toBe(Buffer.byteLength(signedBytes, 'utf8'));
  const rail = createEsignStub('signed');
  const transmitted = rail.request({
    requestId: 'pkg106-sign',
    tenantId,
    documentId,
    versionNo: evidenceVersion,
    contentHash: stat.contentHash,
    signerRefs: [subject],
    method: 'click-to-sign',
    synthetic: true,
  });
  const signature = rail.poll('pkg106-sign');
  expect(signature).toBe(transmitted);
  return {
    versionEventId: 'pkg106-v2',
    tenantId,
    documentId,
    versionNo: 2,
    kind: 'esign-execution',
    blobRef: stat.ref,
    contentHash: stat.contentHash,
    contentBytes: stat.contentBytes,
    mediaType: stat.mediaType,
    supersedesVersionNo: 1,
    signature,
    actorRef: 'synthetic-esign:pkg106',
    occurredAt: '2026-03-09T08:30:00Z',
    synthetic: true,
  };
}

describe('PKG106 combined staged receive/file/audit -> signed amendment -> send-time disclosure', () => {
  it.each([false, true])(
    'preserves receipt and evidence while genetic content included=%s controls semantic audit',
    (includeGenetic) => {
      const journey = intake();
      const version = signedVersion(journey.store);
      const signatureBefore = structuredClone(version.signature);
      const historyBefore = structuredClone(journey.original.versions);
      const amended = amendDocumentCommand.invoke(
        capabilityRegistryV1,
        grants('documents.records'),
        context,
        { versions: journey.original.versions, version },
      );
      expect(amended.result.version.signature).toBe(version.signature);
      expect(version.signature).toEqual(signatureBefore);
      expect(currentVersion(amended.result.versions)).toBe(amended.result.version);
      expect(journey.original.versions).toEqual(historyBefore);
      const request = {
        requestId: 'pkg106-disclosure',
        tenantId,
        subjectPersonRef: subject,
        recipientRef: 'synthetic-recipient:pkg106',
        purpose: 'subpoena-audit' as const,
        requestedBy: 'synthetic-staff:pkg106',
        allowedSegments: ['clinical'] as const,
        allowedPartitionTags: includeGenetic ? (['gipa-genetic'] as const) : [],
        sendDate: '2026-03-15',
        synthetic: true as const,
      };
      const disclosed = discloseRecordsCommand.invoke(
        capabilityRegistryV1,
        grants('documents.records'),
        context,
        {
          request,
          candidates: [
            { artifactRef: journey.received.blobRef, partitionTags: [], segment: 'clinical' },
            {
              artifactRef: amended.result.version.blobRef,
              partitionTags: ['gipa-genetic'],
              segment: 'clinical',
            },
          ],
          guard,
          authorizations: [authorization],
        },
      );
      expect(disclosed.result.includedArtifactRefs).toEqual(
        includeGenetic
          ? [journey.received.blobRef, amended.result.version.blobRef]
          : [journey.received.blobRef],
      );
      expect(disclosed.result.excludedOutOfScopeRefs).toEqual(
        includeGenetic ? [] : [amended.result.version.blobRef],
      );
      expect(disclosed.result.geneticIncludedUnder).toEqual(
        includeGenetic
          ? {
              authorizationRef: authorization.authorizationId,
              writtenEvidenceRef: authorization.writtenEvidenceRef,
            }
          : undefined,
      );
      const audit = emitAuditEvent(journey.audit.state, {
        ...disclosureAuditInput(disclosed.result),
        auditId: 'pkg106-disclosed-audit',
      });
      expect(audit.record.detail?.['genetic-included']).toBe(includeGenetic ? 'true' : 'false');
      expect(audit.record.detail?.['included-count']).toBe(includeGenetic ? '2' : '1');
      expect(audit.record.partitionTags).toEqual(includeGenetic ? ['gipa-genetic'] : undefined);
      expect(journey.store.get(journey.received.blobRef).bytes).toBe(bytes);
      expect(journey.store.get(amended.result.version.blobRef).bytes).toBe(signedBytes);
    },
  );

  it('refuses missing authoritative receipt context without manufacturing a hash or allow audit', () => {
    const { filed } = intake();
    const before = structuredClone(filed.result.log);
    expect(() => documentFiledAuditInput(filed.result.event, 'allow', [])).toThrow(DocumentError);
    expect(observeDocumentFiledAuditInput(filed.result.event, 'allow', [])).toEqual({
      status: 'refused',
      code: 'invalid-audit',
    });
    expect(filed.result.log).toEqual(before);
  });

  it.each(['payload', 'history'] as const)(
    'refuses a foreign %s under authorized context after real intake',
    (branch) => {
      const own = intake();
      const version = signedVersion(own.store);
      const foreign = appendDocumentVersion([], {
        ...own.original.version,
        tenantId: 'riverbend-synthetic',
      }).versions;
      const versions =
        branch === 'history' ? [...own.original.versions, ...foreign] : own.original.versions;
      const candidate =
        branch === 'payload' ? { ...version, tenantId: 'riverbend-synthetic' } : version;
      const before = structuredClone({ versions, candidate });
      expect(() =>
        amendDocumentCommand.invoke(capabilityRegistryV1, grants('documents.records'), context, {
          versions,
          version: candidate,
        }),
      ).toThrow(
        branch === 'payload'
          ? 'amendDocument version must belong to the authorized tenant'
          : 'amendDocument history must belong to the authorized tenant',
      );
      expect({ versions, candidate }).toEqual(before);
    },
  );

  it('refuses actual signed evidence3 for execution2 without changing receipt/history/evidence', () => {
    const own = intake();
    const version = signedVersion(own.store, 3);
    const before = structuredClone({ versions: own.original.versions, version });
    expect(() =>
      amendDocumentCommand.invoke(capabilityRegistryV1, grants('documents.records'), context, {
        versions: own.original.versions,
        version,
      }),
    ).toThrow('signature evidence must be for this execution version');
    expect({ versions: own.original.versions, version }).toEqual(before);
    expect(own.store.get(own.received.blobRef).bytes).toBe(bytes);
  });

  it('a signed rail outcome cannot bypass a scaffolded record capability', () => {
    const own = intake();
    const version = signedVersion(own.store);
    const before = structuredClone(own.original.versions);
    expect(() =>
      amendDocumentCommand.invoke(
        capabilityRegistryV1,
        grants('documents.records', 'scaffolded'),
        context,
        { versions: own.original.versions, version },
      ),
    ).toThrow(CapabilityDeniedError);
    expect(own.original.versions).toEqual(before);
    expect(currentVersion(own.original.versions)?.versionNo).toBe(1);
  });
});
