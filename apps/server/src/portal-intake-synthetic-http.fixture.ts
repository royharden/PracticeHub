import {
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

import type { Queryable } from '../../../modules/events/src/store.js';
import type { PortalViewRequestV1 } from '../../../modules/portal-intake/src/accessibility-types.js';
import { collectionConsentEvidenceHash } from '../../../modules/portal-intake/src/intake.js';

import { syntheticPortalIntakeDefinition } from '../../../modules/portal-intake/src/seed-data.js';
import { createSyntheticPortalIntakeHttp } from './portal-intake-synthetic-http.js';
import { syntheticOverlay } from './portal-intake-synthetic-presentation.js';

// Shared by the handler test, the local ingress test and the axe check (apps/web/e2e), so all
// three exercise the HTML this handler really returns. No test-runner import: a mismatch throws,
// which the handler turns into a 500 that every caller's status assertion catches.
function same(actual: unknown, expected: unknown) {
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    throw Error('unexpected synthetic SQL parameters');
}

const registry = capabilityRegistryV1;
const seededGrants: readonly CapabilityGrant[] = [
  ...syntheticCapabilitySeedV1.initialGrants,
  ...foldCapabilityEvents(registry, [], syntheticCapabilitySeedV1.events),
];

function viewRequest(locale: string): PortalViewRequestV1 {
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
  return {
    intakeRef: evidence.intakeRef,
    prospectRef: evidence.prospectRef,
    definition: syntheticPortalIntakeDefinition,
    ...syntheticOverlay(),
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
      spokenLanguage: locale,
      writtenLanguage: locale,
      interpreter: 'preferred',
      communicationFormat: 'large-print',
      accommodations: ['keyboard-only'],
      source: 'patient',
      effectiveAt: '2026-09-12T10:00:00.000Z',
      recordedBy: 'person:casey',
      synthetic: true,
    },
    language: { outcome: 'vetted-translation', locale, translationVersion: 'catalog-v1' },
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

export interface PortalIntakeHarness {
  get(cookie?: string, subject?: string): Promise<Response>;
  handle(request: Request): Promise<Response>;
  readonly origin: string;
  /** Mutable modeled state: change it between requests to model a change in the database. */
  readonly current: { authority: AuthorityRecord; consent: string };
  readonly row: Record<string, unknown>;
  readonly audits: unknown[][];
  /** Refusal switches: no presentation; a failing audit insert; portal.intake only scaffolded. */
  readonly faults: { presentation: boolean; auditInsert: boolean; scaffolded: boolean };
  readonly activityUpdates: unknown[][];
  readonly patient: string;
  /** The modeled database: answers the handler's SQL from the state above. */
  readonly query: Queryable['query'];
  /** The opaque member cookie value this harness accepts. */
  readonly binding: string;
  readonly seededGrants: readonly CapabilityGrant[];
}

/** The locale is the member's written language; it decides the page language and direction. */
export function harness(locale = 'ar'): PortalIntakeHarness {
  const base = viewRequest(locale);
  const tenant = base.authorization.tenantId;
  const patient = base.authorization.subjectPersonId;
  const guardian = 'np-guardian' as AuthorityRecord['granteePersonId'];
  const at = base.authorization.occurredAt;
  const row = {
    tenant_id: tenant,
    session_id: 'session-member',
    person_id: guardian,
    principal: 'portal',
    staff_account_id: null,
    device_id: 'device-member',
    assurance: 'aal1',
    status: 'active',
    created_at: '2026-09-12T08:00:00Z',
    last_activity_at: at,
    step_up_at: null,
    synthetic: true,
    device_status: 'active',
    device_person_id: guardian,
  };
  const authority = establishProxyAuthority({
    record: {
      tenantId: tenant,
      authorityId: 'nar-http',
      version: 1,
      kind: 'guardian-minor',
      granteePersonId: guardian,
      subjectPersonId: patient,
      scope: [{ segment: 'scheduling', actions: ['view'] }],
      jurisdiction: 'NV',
      evidenceRef: 'synthetic-http-evidence',
      effectiveDate: '2026-01-01',
      status: 'pending-verification',
      decidedBy: 'synthetic-reviewer',
      synthetic: true,
    },
    relationshipVerified: true,
    verifiedBy: 'synthetic-reviewer',
    providerState: 'NV',
    packs: [],
  });
  if (authority.outcome !== 'established') throw Error('guardian setup');
  const current = { authority: authority.record, consent: 'collection-consent-granted' };
  const audits: unknown[][] = [];
  // Switches for the refusal paths: no presentation for the intake, a failing audit insert.
  const faults = { presentation: false, auditInsert: false, scaffolded: false };
  const activityUpdates: unknown[][] = [];
  const origin = 'http://127.0.0.1:20400';
  const handle = createSyntheticPortalIntakeHttp({
    origin,
    now: () => at,
    authenticateMember: async (value) =>
      value === 'synthetic-member-binding' ? { tenantId: tenant, sessionId: row.session_id } : null,
    transaction: async (tenantId, operation) => {
      same(tenantId, tenant);
      return operation({ query });
    },
    loadPresentation: async () =>
      faults.presentation
        ? null
        : {
            page: base,
            context: { patientState: 'NV' },
            grants: faults.scaffolded
              ? seededGrants.map((grant) =>
                  grant.capabilityId === 'portal.intake'
                    ? { ...grant, state: 'scaffolded' as const }
                    : grant,
                )
              : seededGrants,
          },
  });
  // Declared after its first use above; it runs only once a request arrives.
  async function query(
    sql: string,
    params: readonly unknown[] = [],
  ): ReturnType<Queryable['query']> {
    if (sql.includes('FROM identity.auth_session')) {
      same(params, [tenant, row.session_id]);
      return { rows: [row] };
    }
    if (sql.startsWith('UPDATE identity.auth_session')) {
      activityUpdates.push([...params]);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('FROM portal_intake.intake_submission')) {
      same(params, [tenant, base.intakeRef]);
      return {
        rows: [
          {
            tenant_id: tenant,
            intake_ref: base.intakeRef,
            prospect_ref: base.prospectRef,
            governed_person_ref: patient,
            definition_id: base.definition.definitionId,
            definition_version: base.definition.version,
            status: 'submitted',
            work_item_ref: 'synthetic-item',
            response_due_at: at,
            submitted_at: at,
            last_event_id: 'event-synthetic',
            synthetic: true,
          },
        ],
      };
    }
    if (sql.includes('FROM portal_intake.intake_event')) {
      const c = base.collectionConsent;
      return {
        rows: [
          {
            tenant_id: tenant,
            intake_ref: base.intakeRef,
            prospect_ref: base.prospectRef,
            event_type: current.consent,
            purpose: c.purpose,
            quiz_version: c.quizVersion,
            notice_version: c.noticeVersion,
            embedding_origin: c.embeddingOrigin,
            evidence_ref: c.evidenceRef,
            evidence_hash: c.evidenceHash,
            occurred_at: c.occurredAt,
            event_id: c.eventId,
            source_event_id: null,
            governed_person_ref: null,
            synthetic: true,
          },
        ],
      };
    }
    if (sql.includes('FROM identity.authority_record')) {
      same(params, [tenant, guardian, patient]);
      return { rows: [{ ...current.authority }] };
    }
    if (sql.includes('FROM audit_evidence.audit_event')) {
      const last = audits.at(-1);
      return { rows: last ? [{ chain_seq: last[22], entry_hash: last[24] }] : [] };
    }
    if (sql.includes('INSERT INTO audit_evidence.audit_event')) {
      if (faults.auditInsert) throw Error('synthetic audit store outage');
      audits.push([...params]);
      return { rows: [], rowCount: 1 };
    }
    throw Error('unexpected synthetic SQL: ' + sql);
  }
  function get(cookie = 'ph_member=synthetic-member-binding', subject: string = patient) {
    return handle(
      new Request(origin + '/member/intake?intake=' + base.intakeRef + '&patient=' + subject, {
        headers: { cookie },
      }),
    );
  }
  return {
    get,
    handle,
    origin,
    current,
    row,
    audits,
    faults,
    patient,
    activityUpdates,
    query,
    binding: 'synthetic-member-binding',
    seededGrants,
  };
}
