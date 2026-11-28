/** PKG-99: synthetic in-memory journey; no outbound send or durable audit sink. */
import type { PersonId } from '@practicehub/contracts';
import {
  CapabilityDeniedError,
  capabilityRegistryV1,
  foldCapabilityEvents,
  syntheticCapabilitySeedV1,
  type CapabilityGrant,
} from '@practicehub/platform-core';
import { describe, expect, it, vi } from 'vitest';

import { emitAuditEvent, emptyChainState } from '../../audit-evidence/src/audit.js';
import { assembleRecordsExport, type GipaAuthorization } from '../../identity/src/gipa.js';
import { blobRefFor, hashContent } from './blob.js';
import { discloseRecordsCommand } from './commands/disclose-records.command.js';
import {
  closeDisclosure,
  disclosureAuditInput,
  type GeneticExportAuthorization,
  type RecordsDisclosure,
  type RecordsExportGuard,
  type RecordsExportItem,
  type RecordsRequest,
} from './records.js';

const tenant = 'northwind-synthetic';
const subject = 'synthetic-pkg99-subject';
const clinical = blobRefFor(hashContent('synthetic-pkg99-clinical'));
const genetic = blobRefFor(hashContent('synthetic-pkg99-genetic'));
const billing = blobRefFor(hashContent('synthetic-pkg99-billing'));
const candidates: readonly RecordsExportItem[] = [
  { artifactRef: clinical, partitionTags: [], segment: 'clinical' },
  { artifactRef: genetic, partitionTags: ['gipa-genetic'], segment: 'clinical' },
  { artifactRef: billing, partitionTags: [], segment: 'billing' },
];
const simulatedGrant: CapabilityGrant = {
  capabilityId: 'documents.records',
  tenantId: tenant,
  scope: {},
  state: 'simulated',
  sinceEventId: 'synthetic-pkg99-grant',
  evidenceRefs: ['synthetic-test-only:pkg99'],
  rollbackRef: 'registry-event-replay',
  synthetic: true,
};
const seededGrants: readonly CapabilityGrant[] = [
  ...syntheticCapabilitySeedV1.initialGrants,
  ...foldCapabilityEvents(capabilityRegistryV1, [], syntheticCapabilitySeedV1.events),
];
const activeAuthorization: GeneticExportAuthorization = {
  authorizationId: 'synthetic-pkg99-auth',
  subjectPersonRef: subject,
  grantedOn: '2026-03-01',
  expiresOn: '2026-04-01',
  writtenEvidenceRef: 'synthetic-written-auth:pkg99',
  status: 'active',
};

function requestFor(id: string, sendDate: string, tenantId = tenant): RecordsRequest {
  return {
    requestId: `pkg99-${id}`,
    tenantId,
    subjectPersonRef: subject,
    recipientRef: 'synthetic-recipient:pkg99',
    purpose: 'subpoena-audit',
    requestedBy: 'synthetic-staff:pkg99',
    allowedSegments: ['clinical'],
    allowedPartitionTags: ['gipa-genetic'],
    sendDate,
    synthetic: true,
  };
}

function observedRealGuard() {
  const guard = vi.fn<RecordsExportGuard>((request) => {
    const assembly = assembleRecordsExport({
      items: request.items,
      subjectPersonId: request.subjectPersonRef as PersonId,
      authorizations: request.authorizations.map((authorization): GipaAuthorization => ({
        authorizationId: authorization.authorizationId,
        tenantId: tenant,
        // Preserve the authorization's own subject, never replace it with the request's.
        subjectPersonId: authorization.subjectPersonRef as PersonId,
        scopeRef: 'synthetic-scope:pkg99-genetic',
        grantedOn: authorization.grantedOn,
        expiresOn: authorization.expiresOn,
        writtenEvidenceRef: authorization.writtenEvidenceRef,
        status: authorization.status,
        synthetic: true,
      })),
      sendDate: request.sendDate,
    });
    return assembly;
  });
  return guard;
}

function assertAccountingAndClosure(
  disclosure: RecordsDisclosure,
  request: RecordsRequest,
  geneticAllowed: boolean,
) {
  const included = geneticAllowed ? [clinical, genetic] : [clinical];
  expect(disclosure).toEqual({
    disclosureId: request.requestId,
    tenantId: request.tenantId,
    subjectPersonRef: subject,
    recipientRef: request.recipientRef,
    purpose: 'subpoena-audit',
    requestedBy: request.requestedBy,
    includedArtifactRefs: included,
    excludedOutOfScopeRefs: [billing],
    excludedGeneticRefs: geneticAllowed ? [] : [genetic],
    ...(geneticAllowed
      ? {
          geneticIncludedUnder: {
            authorizationRef: activeAuthorization.authorizationId,
            writtenEvidenceRef: activeAuthorization.writtenEvidenceRef,
          },
        }
      : {}),
    disclosedAt: `${request.sendDate}T00:00:00Z`,
    closureStatus: 'transmitted',
    synthetic: true,
  });
  expect(disclosure.closureEvidenceRef).toBeUndefined();

  const input = disclosureAuditInput(disclosure);
  const expectedAudit = {
    tenantId: tenant,
    stream: 'disclosure',
    action: 'records-disclosed',
    actorRef: request.requestedBy,
    occurredAt: `${request.sendDate}T00:00:00Z`,
    decision: 'allow',
    recipientRef: request.recipientRef,
    purpose: 'subpoena-audit',
    detail: {
      'disclosure-id': request.requestId,
      'subject-ref': subject,
      'included-count': geneticAllowed ? '2' : '1',
      'genetic-included': geneticAllowed ? 'true' : 'false',
    },
    ...(geneticAllowed ? { partitionTags: ['gipa-genetic'] } : {}),
    synthetic: true,
  };
  expect(input).toEqual(expectedAudit);
  const emitted = emitAuditEvent(emptyChainState, {
    ...input,
    auditId: `audit-${request.requestId}`,
  });
  expect(emitted.record).toMatchObject(expectedAudit);
  expect(emitted.record.partitionTags).toEqual(geneticAllowed ? ['gipa-genetic'] : undefined);
  expect(emitted.record.chainSeq).toBe(1);
  expect(emitted.record.prevHash).toBe('genesis');
  expect(emitted.state.get(`${tenant}|${request.sendDate}`)?.head).toBe(emitted.record.entryHash);

  for (const invalidEvidence of ['', 'not a valid reference']) {
    expect(() => closeDisclosure(disclosure, invalidEvidence)).toThrow(/closureEvidenceRef/);
  }
  const evidence = `synthetic-delivery-evidence:${request.requestId}`;
  const closed = closeDisclosure(disclosure, evidence);
  expect(closed).toEqual({
    ...disclosure,
    closureStatus: 'closed-with-evidence',
    closureEvidenceRef: evidence,
  });
  expect(closed.includedArtifactRefs).toEqual(included);
  expect(closed.excludedOutOfScopeRefs).toEqual([billing]);
  expect(closed.excludedGeneticRefs).toEqual(geneticAllowed ? [] : [genetic]);
  expect(() => closeDisclosure(closed, 'synthetic-delivery-evidence:again')).toThrow(
    /already closed/,
  );
  expect(disclosure.closureStatus).toBe('transmitted');
  expect(disclosure.closureEvidenceRef).toBeUndefined();
}

describe('PKG-99 capability -> real send-time policy -> accounting -> evidenced closure', () => {
  it('reevaluates the same authorization in a distinct invocation after expiry; prior stands', () => {
    // Catches cached authorization/disclosure reuse across separately dated commands.
    const guard = observedRealGuard();
    const firstRequest = requestFor('before-expiry', '2026-03-15');
    const first = discloseRecordsCommand.invoke(
      capabilityRegistryV1,
      [simulatedGrant],
      { tenantId: tenant, scope: {} },
      { request: firstRequest, candidates, guard, authorizations: [activeAuthorization] },
    );
    expect(first.decision.allowed).toBe(true);
    expect(first.decision.capabilityId).toBe('documents.records');
    assertAccountingAndClosure(first.result, firstRequest, true);
    const prior = structuredClone(first.result);

    const secondRequest = requestFor('after-expiry', '2026-04-02');
    const second = discloseRecordsCommand.invoke(
      capabilityRegistryV1,
      [simulatedGrant],
      { tenantId: tenant, scope: {} },
      { request: secondRequest, candidates, guard, authorizations: [activeAuthorization] },
    );
    expect(second.decision.allowed).toBe(true);
    assertAccountingAndClosure(second.result, secondRequest, false);
    expect(guard).toHaveBeenCalledTimes(2);
    expect(guard.mock.calls.map(([request]) => request.sendDate)).toEqual([
      '2026-03-15',
      '2026-04-02',
    ]);
    expect(
      guard.mock.calls.map(([request]) => request.items.map((item) => item.artifactRef)),
    ).toEqual([
      [clinical, genetic],
      [clinical, genetic],
    ]);
    expect(guard.mock.results.map((result) => result.value.authorizationCheckedAt)).toEqual([
      'send-time',
      'send-time',
    ]);
    expect(first.result).toEqual(prior);
    expect(first.result).not.toBe(second.result);
  });

  it.each([
    {
      name: 'on the exclusive expiry boundary',
      sendDate: '2026-04-01',
      auths: [activeAuthorization],
    },
    { name: 'before the grant date', sendDate: '2026-02-28', auths: [activeAuthorization] },
    { name: 'without an authorization', sendDate: '2026-03-15', auths: [] },
    {
      name: 'with a revoked authorization',
      sendDate: '2026-03-15',
      auths: [{ ...activeAuthorization, status: 'revoked' as const }],
    },
    {
      name: 'with another subject authorization',
      sendDate: '2026-03-15',
      auths: [{ ...activeAuthorization, subjectPersonRef: 'synthetic-pkg99-other-subject' }],
    },
  ])(
    'excludes genetic $name and accounts/closes only the actual included clinical set',
    ({ sendDate, auths }) => {
      // Wrong-subject case catches the legacy adapter's request-subject stamping.
      const guard = observedRealGuard();
      const request = requestFor('refusal-variant', sendDate);
      const invocation = discloseRecordsCommand.invoke(
        capabilityRegistryV1,
        [simulatedGrant],
        { tenantId: tenant, scope: {} },
        { request, candidates, guard, authorizations: auths },
      );
      expect(invocation.decision.allowed).toBe(true);
      expect(guard).toHaveBeenCalledExactlyOnceWith({
        items: candidates.slice(0, 2).map(({ artifactRef, partitionTags }) => ({
          artifactRef,
          partitionTags,
        })),
        subjectPersonRef: subject,
        authorizations: auths,
        sendDate,
      });
      expect(guard.mock.results[0]?.value.authorizationCheckedAt).toBe('send-time');
      assertAccountingAndClosure(invocation.result, request, false);
    },
  );

  it.each([
    { name: 'scaffolded', tenantId: tenant },
    { name: 'disabled', tenantId: 'riverbend-synthetic' },
  ])(
    'the seeded $name capability refuses before the real guard or follow-up steps',
    ({ tenantId }) => {
      const guard = observedRealGuard();
      const completed: RecordsDisclosure[] = [];
      const audits: ReturnType<typeof emitAuditEvent>[] = [];
      const closures: RecordsDisclosure[] = [];
      expect(() => {
        const { result } = discloseRecordsCommand.invoke(
          capabilityRegistryV1,
          seededGrants,
          { tenantId, scope: {} },
          {
            request: requestFor('denied', '2026-03-15', tenantId),
            candidates,
            guard,
            authorizations: [activeAuthorization],
          },
        );
        completed.push(result);
        audits.push(
          emitAuditEvent(emptyChainState, {
            ...disclosureAuditInput(result),
            auditId: 'audit-pkg99-denied',
          }),
        );
        closures.push(closeDisclosure(result, 'synthetic-delivery-evidence:denied'));
      }).toThrow(CapabilityDeniedError);
      expect(guard).not.toHaveBeenCalled();
      expect(completed).toEqual([]);
      expect(audits).toEqual([]);
      expect(closures).toEqual([]);
    },
  );
});
