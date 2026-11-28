import { pdpPolicyV1, type PdpActor } from '@practicehub/identity';
import { describe, expect, it } from 'vitest';

import {
  assertTrustedPortalAuthorizationAdapter,
  projectProxyContribution,
  TrustedPortalAuthorizationAdapter,
} from './proxy-intake-view.js';
import type { PortalAccessAuditPort, PortalAuthorizationContext } from './accessibility-types.js';

function auditPort(
  overrides: Partial<{ immutable: true; entryHash: string }> = {},
): PortalAccessAuditPort {
  return {
    append: async (input) => ({
      auditId: input.auditId,
      tenantId: input.tenantId,
      entryHash: 'a'.repeat(64),
      inputHash: createHash('sha256').update(JSON.stringify(input), 'utf8').digest('hex'),
      immutable: true,
      synthetic: true,
      ...overrides,
    }),
  };
}

function context(actor: PdpActor): PortalAuthorizationContext {
  return {
    policy: pdpPolicyV1,
    tenantId: 'northwind-synthetic',
    actor,
    subjectPersonId: 'np-casey-rivera' as never,
    purpose: 'patient-request',
    patientState: 'NV',
    stepUpSatisfied: true,
    occurredAt: '2026-09-12T10:00:00Z',
    auditIdPrefix: 'audit-synthetic',
  };
}

const authority = {
  tenantId: 'northwind-synthetic',
  authorityId: 'nar-alex-casey',
  version: 1,
  kind: 'guardian-minor' as const,
  granteePersonId: 'np-alex-rivera' as never,
  subjectPersonId: 'np-casey-rivera' as never,
  scope: [{ segment: 'scheduling' as const, actions: ['view', 'edit'] as const }],
  jurisdiction: 'NV',
  evidenceRef: 'synthetic-evidence:authority',
  effectiveDate: '2026-01-01',
  verifiedBy: 'synthetic-staff:reviewer',
  status: 'active' as const,
  decidedBy: 'synthetic-staff:reviewer',
  synthetic: true,
};

function proxy(status: 'active' | 'ended' = 'active'): PdpActor {
  return {
    kind: 'proxy',
    actorRef: 'synthetic-portal:np-alex-rivera',
    personId: 'np-alex-rivera' as never,
    authorityRecords: [{ ...authority, status }],
  };
}

describe('trusted portal PDP composition', () => {
  it('rejects structurally forged adapters and invalid immutable receipts', async () => {
    expect(() => assertTrustedPortalAuthorizationAdapter({ authorize: () => undefined })).toThrow(
      /trusted/,
    );
    const adapter = new TrustedPortalAuthorizationAdapter(auditPort({ entryHash: 'not-a-hash' }));
    await expect(
      adapter.authorize(
        context(proxy()),
        { namespace: 'base', fieldKey: 'location', segment: 'scheduling', actions: ['view'] },
        'view',
        1,
      ),
    ).rejects.toThrow(/receipt/);
  });

  it('evaluates the current tuple, so revoked authority cannot replay an earlier allow', async () => {
    const adapter = new TrustedPortalAuthorizationAdapter(auditPort());
    const row = {
      namespace: 'base' as const,
      fieldKey: 'location',
      segment: 'scheduling' as const,
      actions: ['view'] as const,
    };
    await expect(adapter.authorize(context(proxy()), row, 'view', 1)).resolves.toMatchObject({
      decision: 'allow',
    });
    await expect(adapter.authorize(context(proxy('ended')), row, 'view', 2)).resolves.toMatchObject(
      { decision: 'deny' },
    );
  });

  it('quarantines patient-only proxy input and never claims a chart mutation', () => {
    const projection = projectProxyContribution({
      decision: {
        namespace: 'health',
        fieldKey: 'health-goal',
        segment: 'confidential-adolescent',
        action: 'edit',
        decision: 'deny',
        denialCodes: ['patient-only-projection'],
        auditReceipt: {
          auditId: 'audit-1',
          tenantId: 'northwind-synthetic',
          entryHash: 'a'.repeat(64),
          inputHash: 'b'.repeat(64),
          immutable: true,
          synthetic: true,
        },
      },
      actorRef: 'synthetic-proxy:alex',
      patientOnly: true,
      patientSourceRef: 'patient-source:casey',
      proxySourceRef: 'proxy-source:alex',
    });
    expect(projection).toMatchObject({ outcome: 'quarantine-required', chartMutation: false });
    expect(projection.sourceRefs).toEqual(['proxy-source:alex', 'patient-source:casey']);
    expect(
      projectProxyContribution({
        decision: { ...projectionDecision('allow'), denialCodes: [] },
        actorRef: 'synthetic-proxy:alex',
        patientOnly: true,
        proxySourceRef: 'proxy-source:alex',
      }),
    ).toMatchObject({ outcome: 'quarantine-required', chartMutation: false });
  });

  it('adds and validates the genetic partition tag derived by the PDP', async () => {
    const patient: PdpActor = {
      kind: 'patient',
      actorRef: 'synthetic-patient:casey',
      personId: 'np-casey-rivera' as never,
    };
    const adapter = new TrustedPortalAuthorizationAdapter(auditPort());
    await expect(
      adapter.authorize(
        context(patient),
        { namespace: 'health', fieldKey: 'genetic-history', segment: 'genetic', actions: ['view'] },
        'view',
        3,
      ),
    ).resolves.toMatchObject({ segment: 'genetic' });
  });
});

function projectionDecision(decision: 'allow' | 'deny') {
  return {
    namespace: 'health' as const,
    fieldKey: 'health-goal',
    segment: 'confidential-adolescent' as const,
    action: 'edit' as const,
    decision,
    denialCodes: [] as readonly string[],
    auditReceipt: {
      auditId: 'audit-allow',
      tenantId: 'northwind-synthetic',
      entryHash: 'a'.repeat(64),
      inputHash: 'b'.repeat(64),
      immutable: true as const,
      synthetic: true as const,
    },
  };
}
import { createHash } from 'node:crypto';
