import {
  CapabilityDeniedError,
  capabilityRegistryV1,
  foldCapabilityEvents,
  syntheticCapabilitySeedV1,
  type CapabilityGrant,
} from '@practicehub/platform-core';
import {
  establishProxyAuthority,
  pdpPolicyV1,
  type AuthorityRecord,
  type PdpActor,
} from '@practicehub/identity';
import { describe, expect, it } from 'vitest';

import {
  buildSectionAuthorityOverlay,
  definitionBindingHash,
  overlayContentHash,
} from './accessibility-preferences.js';
import type { PortalViewRequestV1, SectionAuthorityOverlayRowV1 } from './accessibility-types.js';
import { collectionConsentEvidenceHash } from './intake.js';
import { TrustedPortalAuthorizationAdapter } from './proxy-intake-view.js';
import { syntheticPortalIntakeDefinition } from './seed-data.js';
import { renderIntakeViewCommand } from './commands/render-intake-view.command.js';

const registry = capabilityRegistryV1;
const seededGrants: readonly CapabilityGrant[] = [
  ...syntheticCapabilitySeedV1.initialGrants,
  ...foldCapabilityEvents(registry, [], syntheticCapabilitySeedV1.events),
];

const grant = (state: CapabilityGrant['state']): CapabilityGrant => ({
  capabilityId: 'portal.intake',
  tenantId: 'northwind-synthetic',
  scope: {},
  state,
  sinceEventId: null,
  evidenceRefs: ['synthetic-evidence:portal-intake'],
  rollbackRef: 'registry-event-replay',
  synthetic: true,
});

function seededState(tenantId: string): CapabilityGrant['state'] | undefined {
  return seededGrants
    .filter(
      (candidate) => candidate.capabilityId === 'portal.intake' && candidate.tenantId === tenantId,
    )
    .at(-1)?.state;
}

function overlayRows(): readonly SectionAuthorityOverlayRowV1[] {
  return [
    ...syntheticPortalIntakeDefinition.fields.map((field) => ({
      namespace: 'base' as const,
      fieldKey: field.key,
      segment:
        field.visibilitySegment === 'clinical'
          ? ('clinical-notes' as const)
          : ['routing-preference', 'location', 'service-interest'].includes(field.key)
            ? ('scheduling' as const)
            : ('demographics' as const),
      actions: ['view', 'edit'] as const,
    })),
    {
      namespace: 'health',
      fieldKey: 'health-goal',
      segment: 'clinical-notes',
      actions: ['view', 'edit'],
    },
  ];
}

function viewRequest(): PortalViewRequestV1 {
  const evidence = {
    intakeRef: 'intake-command-001',
    prospectRef: 'prospect-command-001',
    decision: 'granted' as const,
    quizVersion: syntheticPortalIntakeDefinition.version,
    noticeVersion: 'privacy-v1',
    embeddingOrigin: 'https://synthetic.test',
    occurredAt: '2026-09-12T10:00:00Z',
  };
  const actor: PdpActor = {
    kind: 'patient',
    actorRef: 'synthetic-patient:casey',
    personId: 'np-casey' as never,
  };
  const rows = overlayRows();
  const overlayPin = {
    contractId: 'portal-section-authority-overlay-pin/v1' as const,
    overlayVersion: 'overlay-v1',
    definitionBindingHash: definitionBindingHash(syntheticPortalIntakeDefinition, 'overlay-v1'),
    overlayContentHash: overlayContentHash(rows),
    evidenceRef: 'synthetic-review:overlay-v1',
  };
  return {
    intakeRef: evidence.intakeRef,
    prospectRef: evidence.prospectRef,
    definition: syntheticPortalIntakeDefinition,
    overlay: buildSectionAuthorityOverlay({
      definition: syntheticPortalIntakeDefinition,
      overlayVersion: 'overlay-v1',
      rows,
      reviewedPin: overlayPin,
    }),
    overlayPin,
    collectionConsent: {
      eventId: 'consent-command-001',
      tenantId: 'northwind-synthetic',
      ...evidence,
      purpose: 'quiz-collection',
      evidenceRef: 'evidence:consent-command-001',
      evidenceHash: collectionConsentEvidenceHash(evidence),
      synthetic: true,
    },
    preferences: {
      contractId: 'portal-accessibility-preferences/v1',
      preferenceRef: 'pref-command-001',
      version: 1,
      spokenLanguage: 'ar',
      writtenLanguage: 'ar',
      interpreter: 'preferred',
      communicationFormat: 'large-print',
      accommodations: ['keyboard-only'],
      source: 'patient',
      effectiveAt: '2026-09-12T10:00:00.000Z',
      recordedBy: 'person:casey',
      synthetic: true,
    },
    language: { outcome: 'vetted-translation', locale: 'ar', translationVersion: 'catalog-v1' },
    authorization: {
      policy: pdpPolicyV1,
      tenantId: 'northwind-synthetic',
      actor,
      subjectPersonId: actor.personId,
      purpose: 'patient-request',
      stepUpSatisfied: true,
      occurredAt: '2026-09-12T10:00:00Z',
      auditIdPrefix: 'audit-command',
    },
    actorRole: 'prospect',
    operation: 'render',
    synthetic: true,
  };
}

// Records every audit append so a denial can prove the handler never ran.
function recordingAuthorization(): {
  adapter: TrustedPortalAuthorizationAdapter;
  appends: unknown[];
} {
  const appends: unknown[] = [];
  const adapter = new TrustedPortalAuthorizationAdapter({
    append: async (input) => {
      appends.push(input);
      const { createHash } = await import('node:crypto');
      return {
        auditId: input.auditId,
        tenantId: input.tenantId,
        entryHash: 'b'.repeat(64),
        inputHash: createHash('sha256').update(JSON.stringify(input), 'utf8').digest('hex'),
        immutable: true,
        synthetic: true,
      };
    },
  });
  return { adapter, appends };
}

describe('render intake command authority boundary', () => {
  it('is bound to portal.intake at the simulated floor', () => {
    expect(renderIntakeViewCommand).toMatchObject({
      capabilityId: 'portal.intake',
      minimumState: 'simulated',
    });
  });

  it('reads the seeded registry: Northwind simulated, Riverbend disabled', () => {
    expect(seededState('northwind-synthetic')).toBe('simulated');
    expect(seededState('riverbend-synthetic')).toBe('disabled');
  });

  it('denies a grant below the simulated floor before the handler renders', () => {
    const { adapter, appends } = recordingAuthorization();
    expect(() =>
      renderIntakeViewCommand.invoke(
        registry,
        [grant('scaffolded')],
        { tenantId: 'northwind-synthetic', scope: {} },
        { trustedAuthorization: adapter, request: viewRequest() },
      ),
    ).toThrow(CapabilityDeniedError);
    expect(appends).toHaveLength(0);
  });

  it('allows the seeded Northwind grant at the floor and renders through the trusted adapter', async () => {
    const { adapter, appends } = recordingAuthorization();
    const invocation = renderIntakeViewCommand.invoke(
      registry,
      seededGrants,
      { tenantId: 'northwind-synthetic', scope: {} },
      { trustedAuthorization: adapter, request: viewRequest() },
    );
    expect(invocation.decision).toMatchObject({ allowed: true, capabilityId: 'portal.intake' });
    const state = await invocation.result;
    expect(state).toMatchObject({ documentLanguage: 'ar', direction: 'rtl' });
    expect(state.fields).toHaveLength(
      syntheticPortalIntakeDefinition.fields.length +
        syntheticPortalIntakeDefinition.healthFields.length,
    );
    // One audit-backed decision per rendered segment; the denials above record none.
    expect(appends.length).toBeGreaterThan(0);
  });

  it('keeps the Riverbend tenant disabled', () => {
    const { adapter, appends } = recordingAuthorization();
    expect(() =>
      renderIntakeViewCommand.invoke(
        registry,
        seededGrants,
        { tenantId: 'riverbend-synthetic', scope: {} },
        { trustedAuthorization: adapter, request: viewRequest() },
      ),
    ).toThrow(CapabilityDeniedError);
    expect(appends).toHaveLength(0);
  });
});

it('returns only authorized proxy fields and refuses a view outside the same patient grant', async () => {
  const request = viewRequest();
  const { adapter, appends } = recordingAuthorization();
  const guardian = 'np-alex-rivera' as AuthorityRecord['granteePersonId'];
  const patient = 'np-casey' as AuthorityRecord['subjectPersonId'];

  async function render(actions: readonly ('view' | 'edit')[]) {
    const authority = establishProxyAuthority({
      record: {
        tenantId: request.authorization.tenantId,
        authorityId: 'nar-command-synthetic',
        version: 1,
        kind: 'guardian-minor',
        granteePersonId: guardian,
        subjectPersonId: patient,
        scope: [{ segment: 'scheduling', actions }],
        jurisdiction: 'NV',
        evidenceRef: 'synthetic-evidence:relationship',
        effectiveDate: '2026-01-01',
        status: 'pending-verification',
        decidedBy: 'synthetic-staff:reviewer',
        synthetic: true,
      },
      relationshipVerified: true,
      verifiedBy: 'synthetic-staff:reviewer',
      providerState: 'NV',
      packs: [],
    });
    if (authority.outcome !== 'established') throw new Error('synthetic authority setup failed');
    return renderIntakeViewCommand.invoke(
      registry,
      seededGrants,
      { tenantId: request.authorization.tenantId, scope: {} },
      {
        trustedAuthorization: adapter,
        request: {
          ...request,
          authorization: {
            ...request.authorization,
            actor: {
              kind: 'proxy',
              actorRef: 'synthetic-portal:alex',
              personId: guardian,
              authorityRecords: [authority.record],
            },
            subjectPersonId: patient,
            patientState: 'NV',
            auditIdPrefix: 'audit-proxy-' + actions.join('-'),
          },
        },
      },
    ).result;
  }

  const allowed = await render(['view']);
  const firstAuditCount = appends.length;
  const refused = await render(['edit']);
  expect(allowed.fields.map((field) => field.fieldKey).sort()).toEqual([
    'location',
    'service-interest',
  ]);
  expect(allowed).toMatchObject({
    documentLanguage: 'ar',
    direction: 'rtl',
    simulatedEffectCount: 0,
  });
  expect(appends.slice(0, firstAuditCount)).toContainEqual(
    expect.objectContaining({
      actorRef: 'synthetic-portal:alex',
      subjectRef: patient,
      action: 'pdp-view-scheduling',
      decision: 'allow',
    }),
  );
  expect(allowed.fields.every((field) => field.visible)).toBe(true);
  expect(refused.fields).toEqual([]);
  expect(refused.simulatedEffectCount).toBe(0);
  const refusalAudits = appends.slice(firstAuditCount);
  expect(refusalAudits).toHaveLength(overlayRows().length);
  for (const audit of refusalAudits) {
    expect(audit).toMatchObject({
      actorRef: 'synthetic-portal:alex',
      subjectRef: patient,
      decision: 'deny',
    });
  }
});
