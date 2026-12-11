import type { CapabilityGrant } from '@practicehub/platform-core';

import type { Queryable } from '../../../modules/events/src/store.js';
import {
  buildSectionAuthorityOverlay,
  definitionBindingHash,
  overlayContentHash,
} from '../../../modules/portal-intake/src/accessibility-preferences.js';
import type {
  AccessibilityPreferenceSetV1,
  PortalViewRequestV1,
  SectionAuthorityOverlayRowV1,
} from '../../../modules/portal-intake/src/accessibility-types.js';
import type { PersistedIntakeSubmission } from '../../../modules/portal-intake/src/intake-read-store.js';
import { syntheticPortalIntakeDefinition } from '../../../modules/portal-intake/src/seed-data.js';

// What the member page shows besides the stored intake. Only the grants are read from the
// database. No table holds the section overlay or a member's accessibility preferences yet, so
// those are the reviewed synthetic constants below, the same for every member.

const overlayVersion = 'overlay-v1';

/** One segment per definition field, plus the health-goal extension field. */
export function syntheticOverlayRows(): readonly SectionAuthorityOverlayRowV1[] {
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

export function syntheticOverlay(): Pick<PortalViewRequestV1, 'overlay' | 'overlayPin'> {
  const rows = syntheticOverlayRows();
  const overlayPin = {
    contractId: 'portal-section-authority-overlay-pin/v1' as const,
    overlayVersion,
    definitionBindingHash: definitionBindingHash(syntheticPortalIntakeDefinition, overlayVersion),
    overlayContentHash: overlayContentHash(rows),
    evidenceRef: 'synthetic-review:' + overlayVersion,
  };
  return {
    overlay: buildSectionAuthorityOverlay({
      definition: syntheticPortalIntakeDefinition,
      overlayVersion,
      rows,
      reviewedPin: overlayPin,
    }),
    overlayPin,
  };
}

/** Source-language default used until preferences are persisted: English, standard format. */
const defaultPreferences: AccessibilityPreferenceSetV1 = {
  contractId: 'portal-accessibility-preferences/v1',
  preferenceRef: 'pref-synthetic-default',
  version: 1,
  spokenLanguage: 'en',
  writtenLanguage: 'en',
  interpreter: 'declined',
  communicationFormat: 'standard',
  accommodations: [],
  source: 'staff-assisted',
  effectiveAt: '2026-09-12T10:00:00.000Z',
  recordedBy: 'synthetic-default',
  synthetic: true,
};

function grantFromRow(row: Record<string, unknown>): CapabilityGrant {
  return {
    capabilityId: row['capability_id'] as CapabilityGrant['capabilityId'],
    tenantId: row['tenant_id'] as string,
    scope: row['scope'] as CapabilityGrant['scope'],
    state: row['state'] as CapabilityGrant['state'],
    sinceEventId: row['since_event_id'] as string | null,
    evidenceRefs: row['evidence_refs'] as readonly string[],
    rollbackRef: row['rollback_ref'] as string,
    synthetic: row['synthetic'] as true,
  };
}

/** The tenant's root capability grants, as row-level security lets this transaction read them. */
export async function loadRootGrants(
  exec: Queryable,
  tenantId: string,
): Promise<readonly CapabilityGrant[]> {
  const grants = await exec.query(
    `SELECT tenant_id, capability_id, scope, state, since_event_id, evidence_refs,
            rollback_ref, synthetic
       FROM platform_core.capability_grant
      WHERE tenant_id = $1 AND scope_key = '(root)'`,
    [tenantId],
  );
  return grants.rows.map(grantFromRow);
}

/**
 * Presentation loader for the served member page. It runs inside the handler's tenant
 * transaction, so the grants it returns are the ones row-level security lets this tenant read.
 * A submission made against any other definition gets null, which the handler answers with 403.
 */
export async function loadSyntheticPresentation(
  exec: Queryable,
  submission: PersistedIntakeSubmission,
  patientState: string,
) {
  if (
    submission.definitionId !== syntheticPortalIntakeDefinition.definitionId ||
    submission.definitionVersion !== syntheticPortalIntakeDefinition.version
  )
    return null;
  return {
    page: {
      definition: syntheticPortalIntakeDefinition,
      ...syntheticOverlay(),
      preferences: defaultPreferences,
      language: {
        outcome: 'vetted-translation' as const,
        locale: defaultPreferences.writtenLanguage,
        translationVersion: 'catalog-v1',
      },
    },
    context: { patientState },
    grants: await loadRootGrants(exec, submission.tenantId),
  };
}
