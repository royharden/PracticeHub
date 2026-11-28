/** Independent synthetic in-memory PKG99 probes; no live or durable effects. */
import type { PersonId } from '@practicehub/contracts';
import {
  CapabilityDeniedError,
  capabilityRegistryV1,
  type CapabilityGrant,
} from '@practicehub/platform-core';
import { describe, expect, it, vi } from 'vitest';
import { assembleRecordsExport, type GipaAuthorization } from '../../identity/src/gipa.js';
import { discloseRecordsCommand } from './commands/disclose-records.command.js';
import {
  closeDisclosure,
  disclosureAuditInput,
  type GeneticExportAuthorization,
  type RecordsExportGuard,
  type RecordsRequest,
} from './records.js';
import { blobRefFor, hashContent } from './blob.js';
import { emitAuditEvent, emptyChainState } from '../../audit-evidence/src/audit.js';

import { observeDisclosureAudit } from './disclosure-audit-observation.js';

const tenant = 'northwind-synthetic';
const subject = 'synthetic-reviewer0987-subject';
const ordinary = blobRefFor(hashContent('synthetic-reviewer0987-ordinary'));
const genetic = blobRefFor(hashContent('synthetic-reviewer0987-genetic'));
const billing = blobRefFor(hashContent('synthetic-reviewer0987-billing'));
const items = [
  { artifactRef: genetic, segment: 'clinical' as const, partitionTags: ['gipa-genetic'] as const },
  { artifactRef: billing, segment: 'billing' as const, partitionTags: [] },
  { artifactRef: ordinary, segment: 'clinical' as const, partitionTags: [] },
];
const grant: CapabilityGrant = {
  capabilityId: 'documents.records',
  tenantId: tenant,
  scope: {},
  state: 'simulated',
  sinceEventId: 'synthetic-reviewer0987-grant',
  evidenceRefs: ['synthetic-reviewer0987:evidence'],
  rollbackRef: 'registry-event-replay',
  synthetic: true,
};
const good: GeneticExportAuthorization = {
  authorizationId: 'synthetic-reviewer0987-auth',
  subjectPersonRef: subject,
  grantedOn: '2026-03-01',
  expiresOn: '2026-04-01',
  writtenEvidenceRef: 'synthetic-reviewer0987:written',
  status: 'active',
};
function request(overrides: Partial<RecordsRequest> = {}): RecordsRequest {
  return {
    requestId: 'reviewer0987-request',
    tenantId: tenant,
    subjectPersonRef: subject,
    recipientRef: 'synthetic-reviewer0987:recipient',
    purpose: 'subpoena-audit',
    requestedBy: 'synthetic-reviewer0987:staff',
    allowedSegments: ['clinical'],
    allowedPartitionTags: ['gipa-genetic'],
    sendDate: '2026-03-01',
    synthetic: true,
    ...overrides,
  };
}
function guard() {
  return vi.fn<RecordsExportGuard>((input) =>
    assembleRecordsExport({
      items: input.items,
      subjectPersonId: input.subjectPersonRef as PersonId,
      authorizations: input.authorizations.map((auth): GipaAuthorization => ({
        authorizationId: auth.authorizationId,
        tenantId: tenant,
        subjectPersonId: auth.subjectPersonRef as PersonId,
        scopeRef: 'synthetic-reviewer0987:scope',
        grantedOn: auth.grantedOn,
        expiresOn: auth.expiresOn,
        writtenEvidenceRef: auth.writtenEvidenceRef,
        status: auth.status,
        synthetic: true,
      })),
      sendDate: input.sendDate,
    }),
  );
}
describe('0987 independent real-policy adversarial probes', () => {
  it('searches past wrong-subject, revoked and expired entries to the valid grant-date entry', () => {
    // Catches first-entry-only checks and subject stamping; grant date is inclusive.
    const observed = guard();
    const auths = [
      {
        ...good,
        authorizationId: 'synthetic-reviewer0987-wrong',
        subjectPersonRef: 'synthetic-other-subject',
      },
      { ...good, authorizationId: 'synthetic-reviewer0987-revoked', status: 'revoked' as const },
      { ...good, authorizationId: 'synthetic-reviewer0987-expired', expiresOn: '2026-03-01' },
      good,
    ];
    const { result } = discloseRecordsCommand.invoke(
      capabilityRegistryV1,
      [grant],
      { tenantId: tenant, scope: {} },
      { request: request(), candidates: items, guard: observed, authorizations: auths },
    );
    expect(result.includedArtifactRefs).toEqual([ordinary, genetic]);
    expect(result.excludedOutOfScopeRefs).toEqual([billing]);
    expect(result.excludedGeneticRefs).toEqual([]);
    expect(result.geneticIncludedUnder).toEqual({
      authorizationRef: good.authorizationId,
      writtenEvidenceRef: good.writtenEvidenceRef,
    });
    expect(observed).toHaveBeenCalledTimes(1);
    expect(observed.mock.results[0]?.value.authorizationCheckedAt).toBe('send-time');
    const emitted = emitAuditEvent(emptyChainState, {
      ...disclosureAuditInput(result),
      auditId: 'reviewer0987-audit',
    });
    expect(emitted.record.detail).toEqual({
      'disclosure-id': result.disclosureId,
      'subject-ref': subject,
      'included-count': '2',
      'genetic-included': 'true',
    });
    expect(emitted.record.recipientRef).toBe(result.recipientRef);
    expect(emitted.record.partitionTags).toEqual(['gipa-genetic']);
    expect(closeDisclosure(result, 'synthetic-reviewer0987:delivery')).toEqual({
      ...result,
      closureStatus: 'closed-with-evidence',
      closureEvidenceRef: 'synthetic-reviewer0987:delivery',
    });
  });
  it('does not let valid genetic authorization override an excluded partition tag', () => {
    // Catches policy authorization bypassing the earlier request-scope filter.
    const observed = guard();
    const { result } = discloseRecordsCommand.invoke(
      capabilityRegistryV1,
      [grant],
      { tenantId: tenant, scope: {} },
      {
        request: request({ allowedPartitionTags: [] }),
        candidates: items,
        guard: observed,
        authorizations: [good],
      },
    );
    expect(observed.mock.calls[0]?.[0].items).toEqual([
      { artifactRef: ordinary, partitionTags: [] },
    ]);
    expect(result.includedArtifactRefs).toEqual([ordinary]);
    expect(result.excludedOutOfScopeRefs).toEqual([genetic, billing]);
    expect(result.excludedGeneticRefs).toEqual([]);
    // Actual included content must drive accounting even when authorization exists.
    const input = disclosureAuditInput(result);
    expect(input.detail['included-count']).toBe('1');
    expect(input.detail['genetic-included']).toBe('false');
    expect(input.partitionTags).toBeUndefined();
    expect(result.geneticIncludedUnder).toBeUndefined();
    expect(observed.mock.results[0]?.value.authorizationCheckedAt).toBe('send-time');
    expect(observed.mock.results[0]?.value.priorDisclosuresUnwound).toBe(false);
    const before = structuredClone(result);
    const emitted = emitAuditEvent(emptyChainState, {
      ...input,
      auditId: 'reviewer0987-unused-audit',
    });
    expect(emitted.record.detail).toEqual({
      'disclosure-id': result.disclosureId,
      'subject-ref': subject,
      'included-count': '1',
      'genetic-included': 'false',
    });
    expect(emitted.record.partitionTags).toBeUndefined();
    expect(emitted.record.recipientRef).toBe(result.recipientRef);
    expect(emitted.record.chainSeq).toBe(1);
    expect(emitted.record.prevHash).toBe('genesis');
    expect(emitted.state.get(tenant + '|2026-03-01')?.head).toBe(emitted.record.entryHash);
    expect(observeDisclosureAudit(result)).toMatchObject({
      status: 'observed',
      includedCount: '1',
      geneticIncluded: false,
    });
    expect(observeDisclosureAudit(result)).not.toHaveProperty('partitionTags');
    expect(() => closeDisclosure(result, '')).toThrow(/closureEvidenceRef/);
    expect(() => closeDisclosure(result, 'not a valid reference')).toThrow(/closureEvidenceRef/);
    const closed = closeDisclosure(result, 'synthetic-reviewer0987:unused-delivery');
    expect(closed).toEqual({
      ...result,
      closureStatus: 'closed-with-evidence',
      closureEvidenceRef: 'synthetic-reviewer0987:unused-delivery',
    });
    expect(() => closeDisclosure(closed, 'synthetic-reviewer0987:again')).toThrow(/already closed/);
    expect(result).toEqual(before);
  });
  it('wrong-subject first entry alone never releases genetic content', () => {
    const observed = guard();
    const { result } = discloseRecordsCommand.invoke(
      capabilityRegistryV1,
      [grant],
      { tenantId: tenant, scope: {} },
      {
        request: request(),
        candidates: items,
        guard: observed,
        authorizations: [{ ...good, subjectPersonRef: 'synthetic-other-subject' }],
      },
    );
    expect(result.includedArtifactRefs).toEqual([ordinary]);
    expect(result.excludedGeneticRefs).toEqual([genetic]);
    expect(result.geneticIncludedUnder).toBeUndefined();
    const input = disclosureAuditInput(result);
    expect(input.detail['genetic-included']).toBe('false');
    expect(input.partitionTags).toBeUndefined();
  });
  it('missing capability grant refuses before any real-policy call', () => {
    const observed = guard();
    expect(() =>
      discloseRecordsCommand.invoke(
        capabilityRegistryV1,
        [],
        { tenantId: tenant, scope: {} },
        { request: request(), candidates: items, guard: observed, authorizations: [good] },
      ),
    ).toThrow(CapabilityDeniedError);
    expect(observed).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'ordinary-only input',
      candidates: items.filter((item) => item.artifactRef === ordinary),
      included: [ordinary],
    },
    { name: 'empty input', candidates: [], included: [] },
  ])('does not report an unused valid authorization for $name', ({ candidates, included }) => {
    const observed = guard();
    const { result } = discloseRecordsCommand.invoke(
      capabilityRegistryV1,
      [grant],
      { tenantId: tenant, scope: {} },
      { request: request(), candidates, guard: observed, authorizations: [good] },
    );
    expect(result.includedArtifactRefs).toEqual(included);
    expect(result.excludedOutOfScopeRefs).toEqual([]);
    expect(result.excludedGeneticRefs).toEqual([]);
    expect(result.geneticIncludedUnder).toBeUndefined();
    expect(observed.mock.results[0]?.value.authorizationCheckedAt).toBe('send-time');
    expect(observed.mock.results[0]?.value.priorDisclosuresUnwound).toBe(false);
    const prior = structuredClone(result);
    const input = disclosureAuditInput(result);
    expect(input.detail['included-count']).toBe(String(included.length));
    expect(input.detail['genetic-included']).toBe('false');
    expect(input.partitionTags).toBeUndefined();
    const emitted = emitAuditEvent(emptyChainState, {
      ...input,
      auditId: 'reviewer0987-no-genetic-audit',
    });
    expect(emitted.record.detail).toEqual(input.detail);
    expect(emitted.record.partitionTags).toBeUndefined();
    expect(observeDisclosureAudit(result)).toMatchObject({
      status: 'observed',
      includedCount: String(included.length),
      geneticIncluded: false,
    });
    const closed = closeDisclosure(result, 'synthetic-reviewer0987:no-genetic-delivery');
    expect(closed).toEqual({
      ...result,
      closureStatus: 'closed-with-evidence',
      closureEvidenceRef: 'synthetic-reviewer0987:no-genetic-delivery',
    });
    expect(result).toEqual(prior);
  });
});
