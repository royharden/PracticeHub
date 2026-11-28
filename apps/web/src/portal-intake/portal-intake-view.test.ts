import {
  capabilityRegistryV1,
  foldCapabilityEvents,
  syntheticCapabilitySeedV1,
  type CapabilityGrant,
} from '@practicehub/platform-core';
import {
  establishProxyAuthority,
  issuePortalSession,
  pdpPolicyV1,
  type AuthorityRecord,
  type PdpActor,
} from '@practicehub/identity';
import { expect, it } from 'vitest';

import {
  buildSectionAuthorityOverlay,
  definitionBindingHash,
  overlayContentHash,
} from '../../../../modules/portal-intake/src/accessibility-preferences.js';
import type {
  PortalViewRequestV1,
  SectionAuthorityOverlayRowV1,
} from '../../../../modules/portal-intake/src/accessibility-types.js';
import { collectionConsentEvidenceHash } from '../../../../modules/portal-intake/src/intake.js';
import { TrustedPortalAuthorizationAdapter } from '../../../../modules/portal-intake/src/proxy-intake-view.js';
import { syntheticPortalIntakeDefinition } from '../../../../modules/portal-intake/src/seed-data.js';
import { renderSyntheticPortalPage } from './portal-intake-view.js';

const registry = capabilityRegistryV1;
const seededGrants: readonly CapabilityGrant[] = [
  ...syntheticCapabilitySeedV1.initialGrants,
  ...foldCapabilityEvents(registry, [], syntheticCapabilitySeedV1.events),
];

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

function portalSession(personId: AuthorityRecord['subjectPersonId']) {
  const atIso = '2026-09-12T10:00:00Z';
  const tenantId = 'northwind-synthetic' as Parameters<typeof issuePortalSession>[0]['tenantId'];
  return issuePortalSession({
    personId,
    tenantId,
    sessionId: 'portal-session-synthetic',
    atIso,
    synthetic: true,
    device: {
      personId,
      tenantId,
      deviceId: 'device-synthetic',
      label: 'synthetic',
      status: 'active',
      firstSeenAt: atIso,
      synthetic: true,
    },
    consumedChallenge: {
      personId,
      tenantId,
      challengeId: 'challenge-synthetic',
      endpointId: 'endpoint-synthetic',
      purpose: 'portal-login',
      method: 'otp',
      issuedAt: atIso,
      consumedAt: atIso,
      expiresAt: '2026-09-12T10:05:00Z',
      attemptCount: 1,
      maxAttempts: 3,
      synthetic: true,
    },
  });
}

it('renders the patient page and refuses a different patient, intake or inactive session before auditing', async () => {
  const request = viewRequest();
  const session = portalSession(request.authorization.subjectPersonId);
  const { adapter, appends } = recordingAuthorization();
  const binding = { session, request, trustedAuthorization: adapter, grants: seededGrants };
  const selection = { patientRef: session.personId, intakeRef: request.intakeRef };
  expect(
    await renderSyntheticPortalPage({ ...selection, patientRef: 'other' }, async () => binding),
  ).toBeNull();
  expect(
    await renderSyntheticPortalPage({ ...selection, intakeRef: 'other' }, async () => binding),
  ).toBeNull();
  expect(
    await renderSyntheticPortalPage(selection, async () => ({
      ...binding,
      session: { ...session, status: 'revoked' },
    })),
  ).toBeNull();
  expect(appends).toHaveLength(0);
  const html = await renderSyntheticPortalPage(selection, async () => binding);
  expect(html).toContain('lang="ar" dir="rtl"');
  expect(html).toContain('href="#main-content"');
  expect(html).toContain('<li>health goal</li>');
});

it('renders the two authorized fields for a verified proxy and refuses edit-only scope', async () => {
  const request = viewRequest();
  const guardian = 'np-alex-rivera' as AuthorityRecord['granteePersonId'];
  const patient = request.authorization.subjectPersonId;
  const session = portalSession(guardian);
  const { adapter, appends } = recordingAuthorization();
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
    return renderSyntheticPortalPage(
      { intakeRef: request.intakeRef, patientRef: patient },
      async () => ({
        session,
        grants: seededGrants,
        trustedAuthorization: adapter,
        request: {
          ...request,
          authorization: {
            ...request.authorization,
            patientState: 'NV',
            actor: {
              kind: 'proxy',
              actorRef: 'synthetic-portal:alex',
              personId: guardian,
              authorityRecords: [authority.record],
            },
          },
        },
      }),
    );
  }
  const html = await render(['view']);
  expect(html?.match(/<li>.*?<\/li>/g)).toEqual(['<li>location</li>', '<li>service interest</li>']);
  const before = appends.length;
  expect(await render(['edit'])).toBeNull();
  const denials = appends.slice(before);
  expect(denials).toHaveLength(overlayRows().length);
  for (const decision of denials)
    expect(decision).toMatchObject({ subjectRef: patient, decision: 'deny' });
});
