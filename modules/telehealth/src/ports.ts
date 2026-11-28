/**
 * WP-048 consumer ports (prep sections 4.2-4.6, frozen as tuples by assignment
 * ruling 7). Every query binds tenant + subject + visit + action time + query
 * hash; every result echoes them plus source version, observation/validity and
 * receipt. Telehealth rejects mismatched, future, stale or ambiguous results
 * before any effect (location-licensure.ts / media-continuity.ts).
 *
 * The WP-040 scheduling, provider-licensure and RAIL-006 video ports are
 * satisfied in this increment by named, network-free, versioned synthetic
 * doubles under src/testing; a double is never a production default and never
 * closes provider parity (assignment rulings 5-6).
 */
import type { JurisdictionResolution, LocationFact } from '@practicehub/platform-core';

import type {
  EmergencyGuidanceRecord,
  MediaEventRecord,
  MediaSessionRecord,
  ModalityLeg,
  ReconciliationRecord,
  TelehealthVisit,
  VisitDecision,
  VisitTransition,
} from './types.js';

// --- WP-011 composition (prep 4.2) ---------------------------------------

export const LOCATION_JURISDICTION_PORT_V1 = 'wp011-location-jurisdiction-port/v1' as const;

export interface LocationJurisdictionPortV1 {
  readonly contractId: typeof LOCATION_JURISDICTION_PORT_V1;
  /**
   * Append one fact. Production binding: the WP-011-owned capture API
   * (proposed FWD-LOC-011-TELEHEALTH-CAPTURE-API); telehealth holds no write
   * grant on platform_core.location_capture.
   */
  appendLocationFact(fact: LocationFact): Promise<{ readonly captureId: string }>;
  listLocationFacts(tenantId: string, contextRef: string): Promise<readonly LocationFact[]>;
  /** Delegates to WP-011 resolutionBasisFromFacts + resolveJurisdiction exactly. */
  resolveTelehealthLicensure(input: {
    readonly providerState: string | null;
    readonly facts: readonly LocationFact[];
    readonly policyAsOfDate: string;
  }): JurisdictionResolution;
}

// --- WP-040 scheduling seam (prep 4.3) ------------------------------------

export const WP040_SCHEDULING_PORT_V1 = 'wp040-scheduling-port/v1' as const;

export interface AppointmentSnapshot {
  readonly tenantId: string;
  readonly patientId: string;
  readonly visitId: string;
  readonly appointmentId: string;
  readonly providerId: string;
  readonly serviceId: string;
  readonly version: number;
  readonly sourceVersion: number;
  readonly status: 'provisional' | 'booked' | 'cancelled' | 'failed-no-show-equivalent';
  readonly locationReconfirmationRequired: boolean;
  readonly bookingCaptureRef: string | null;
  readonly observedAt: string;
  readonly synthetic: boolean;
}

export interface SchedulingAlternative {
  readonly tenantId: string;
  readonly patientId: string;
  readonly visitId: string;
  readonly slotId: string;
  readonly providerId: string;
  readonly patientState: string;
  readonly kind: 'licensed-telehealth' | 'in-person' | 'waitlist' | 'referral';
  readonly startsAt: string;
  readonly queryHash: string;
  readonly sourceVersion: number;
  readonly actionAt: string;
  readonly synthetic: boolean;
}

export interface SchedulingReplacementReceipt {
  readonly tenantId: string;
  readonly patientId: string;
  readonly visitId: string;
  readonly idempotencyKey: string;
  readonly originalAppointmentId: string;
  readonly replacementAppointmentId: string | null;
  readonly replacementSlotId: string;
  readonly status: 'committed' | 'already-applied' | 'version-conflict' | 'rejected' | 'unknown';
  readonly replacementVersion: number | null;
  readonly sourceVersion: number;
  readonly inputHash: string;
  readonly actionAt: string;
  readonly receiptRef: string;
  readonly synthetic: boolean;
}

export interface AppointmentClassificationReceipt {
  readonly tenantId: string;
  readonly appointmentId: string;
  readonly classification: 'failed-no-show-equivalent';
  readonly receiptRef: string;
  readonly sourceVersion: number;
  readonly synthetic: boolean;
}

export interface TelehealthSchedulingPortV1 {
  readonly contractId: typeof WP040_SCHEDULING_PORT_V1;
  getAppointment(ref: {
    readonly tenantId: string;
    readonly appointmentId: string;
    readonly expectedVersion?: number;
  }): Promise<AppointmentSnapshot | 'not-found' | 'version-conflict'>;
  listLicensedAlternatives(query: {
    readonly tenantId: string;
    readonly patientId: string;
    readonly visitId: string;
    readonly serviceId: string;
    readonly patientState: string;
    readonly after: string;
    readonly actionAt: string;
    readonly queryHash: string;
  }): Promise<readonly SchedulingAlternative[]>;
  requestAtomicReplacement(command: {
    readonly tenantId: string;
    readonly patientId: string;
    readonly visitId: string;
    readonly idempotencyKey: string;
    readonly originalAppointmentId: string;
    readonly expectedOriginalVersion: number;
    readonly replacementSlotId: string;
    readonly reason: 'telehealth-licensure-reroute' | 'telehealth-failure-reschedule';
    readonly actionAt: string;
    readonly inputHash: string;
  }): Promise<SchedulingReplacementReceipt>;
  /** WP-040 owns the failed/no-show-equivalent classification (prep 4.1, TELE-013 EX2). */
  classifyFailedAppointment(command: {
    readonly tenantId: string;
    readonly appointmentId: string;
    readonly visitId: string;
    readonly idempotencyKey: string;
    readonly reasonRef: string;
    readonly actionAt: string;
  }): Promise<AppointmentClassificationReceipt>;
}

// --- Provider licensure (prep 4.4) ----------------------------------------

export const PROVIDER_LICENSURE_PORT_V1 = 'provider-licensure-port/v1' as const;

export interface ProviderLicensureEvidenceV1 {
  readonly tenantId: string;
  readonly providerId: string;
  readonly jurisdiction: string;
  readonly credentialKind: 'license' | 'telehealth-registration' | 'compact-privilege';
  readonly status: 'active' | 'expired' | 'suspended' | 'revoked' | 'unknown';
  readonly effectiveAt: string;
  readonly expiresAt: string;
  readonly serviceIds: readonly string[];
  readonly prescribingAllowed: boolean;
  readonly sourceVersion: number;
  readonly evidenceRef: string;
  readonly receiptRef: string;
  readonly observedAt: string;
  readonly validThrough: string;
  readonly queryHash: string;
  readonly synthetic: boolean;
}

export interface ProviderLicensureQuery {
  readonly tenantId: string;
  readonly providerId: string;
  readonly jurisdiction: string;
  readonly serviceId: string;
  readonly actionAt: string;
  readonly policyAsOfDate: string;
  readonly queryHash: string;
}

export interface ProviderLicensurePortV1 {
  readonly contractId: typeof PROVIDER_LICENSURE_PORT_V1;
  resolveAsOf(
    query: ProviderLicensureQuery,
  ): Promise<ProviderLicensureEvidenceV1 | 'missing' | 'ambiguous'>;
}

// --- Compliance-approved interpretation of draft packs (prep 6.1, EW-025) --

export const POLICY_INTERPRETATION_PORT_V1 = 'telehealth-policy-interpretation-port/v1' as const;

/**
 * While every WP-011 pack is `draft` (EW-025 pending counsel), standard care is
 * a hard block unless an approved manual interpretation binds the exact
 * jurisdiction/topic/pack version. Absent, stale or mismatched evidence keeps
 * the block (`blocked-policy-unresolved`).
 */
export interface PolicyInterpretationEvidenceV1 {
  readonly tenantId: string;
  readonly jurisdiction: string;
  readonly topic: 'telehealth-licensure';
  readonly packVersion: number;
  readonly status: 'approved' | 'withdrawn';
  readonly approverRole: 'compliance';
  readonly approvalRef: string;
  readonly effectiveAt: string;
  readonly validThrough: string;
  readonly sourceVersion: number;
  readonly queryHash: string;
  readonly synthetic: boolean;
}

export interface PolicyInterpretationPortV1 {
  readonly contractId: typeof POLICY_INTERPRETATION_PORT_V1;
  getApprovedInterpretation(query: {
    readonly tenantId: string;
    readonly jurisdiction: string;
    readonly topic: 'telehealth-licensure';
    readonly packVersion: number;
    readonly actionAt: string;
    readonly queryHash: string;
  }): Promise<PolicyInterpretationEvidenceV1 | 'none'>;
}

// --- RAIL-006 media (prep 4.5) --------------------------------------------

export const RAIL006_VIDEO_PORT_V1 = 'rail006-video-port/v1' as const;

export interface MediaEffectRequest {
  readonly tenantId: string;
  readonly patientId: string;
  readonly visitId: string;
  readonly appointmentId: string;
  readonly mediaSessionId: string;
  readonly generation: number;
  readonly operation: 'create-session' | 'join-session';
  readonly idempotencyKey: string;
  readonly actionAt: string;
  readonly authorityEpoch: number;
  readonly capabilityVersion: number;
  readonly inputHash: string;
  readonly synthetic: boolean;
}

export interface MediaEffectReceipt {
  readonly tenantId: string;
  readonly patientId: string;
  readonly visitId: string;
  readonly appointmentId: string;
  readonly mediaSessionId: string;
  readonly generation: number;
  readonly operation: MediaEffectRequest['operation'];
  readonly idempotencyKey: string;
  readonly inputHash: string;
  readonly actionAt: string;
  readonly status: 'accepted' | 'already-applied' | 'rejected' | 'unknown';
  readonly providerSessionRef?: string;
  readonly providerReceiptRef?: string;
  readonly providerVersion: string;
  readonly observedAt: string;
  readonly synthetic: boolean;
}

export interface MediaCursor {
  readonly tenantId: string;
  readonly patientId: string;
  readonly visitId: string;
  readonly appointmentId: string;
  readonly mediaSessionId: string;
  readonly generation: number;
  readonly afterProviderEventId?: string;
  readonly authorityEpoch: number;
}

export interface MediaCallbackEvent {
  readonly tenantId: string;
  readonly visitId: string;
  readonly mediaSessionId: string;
  readonly generation: number;
  readonly providerEventId: string;
  readonly providerEventVersion: number;
  readonly kind: 'created' | 'joined' | 'left' | 'dropped' | 'ended' | 'failed';
  readonly participantRef?: string;
  readonly occurredAt: string;
  readonly recordedAt: string;
  readonly receiptRef: string;
  readonly payloadHash: string;
  readonly authorityEpoch: number;
  readonly synthetic: boolean;
}

export interface MediaEventPage {
  readonly cursor: MediaCursor;
  readonly events: readonly MediaCallbackEvent[];
  readonly nextCursor?: MediaCursor;
  readonly providerVersion: string;
  readonly observedAt: string;
}

export interface VideoMediaPortV1 {
  readonly contractId: typeof RAIL006_VIDEO_PORT_V1;
  readonly railId: 'RAIL-006';
  readonly authorityId: 'AUTH-017';
  readonly adapterMode: 'synthetic' | 'real';
  createSession(request: MediaEffectRequest): Promise<MediaEffectReceipt>;
  joinSession(request: MediaEffectRequest): Promise<MediaEffectReceipt>;
  fetchSessionEvents(cursor: MediaCursor): Promise<MediaEventPage>;
}

/**
 * Gated side (assignment repair-1, Q1 condition 1): only the capability-checked
 * command handlers ever hold a port that can create or join a session.
 */
export type MediaSessionEffectPort = Pick<
  VideoMediaPortV1,
  'contractId' | 'railId' | 'authorityId' | 'adapterMode' | 'createSession' | 'joinSession'
>;

/** Protective side: observation only — structurally unable to create or join a session. */
export type MediaObservationPort = Pick<
  VideoMediaPortV1,
  'contractId' | 'railId' | 'authorityId' | 'adapterMode' | 'fetchSessionEvents'
>;

/**
 * Runtime narrowing for the protective side: the returned object has no
 * `createSession`/`joinSession` property at all, so even an unchecked cast from
 * a protective path cannot reach a media effect.
 */
export function observationOnly(port: MediaObservationPort): MediaObservationPort {
  return Object.freeze({
    contractId: port.contractId,
    railId: port.railId,
    authorityId: port.authorityId,
    adapterMode: port.adapterMode,
    fetchSessionEvents: (cursor: MediaCursor) => port.fetchSessionEvents(cursor),
  });
}

// --- Other consumer tuples (prep 4.6) --------------------------------------

export interface SubjectQuery {
  readonly tenantId: string;
  readonly patientId: string;
  readonly visitId: string;
  readonly appointmentId: string;
  readonly actionAt: string;
  readonly queryHash: string;
}

export interface EvidenceEcho extends SubjectQuery {
  readonly sourceVersion: number;
  readonly observedAt: string;
  readonly validThrough: string;
  readonly evidenceRef: string;
  readonly receiptRef: string;
  readonly synthetic: boolean;
}

export interface TelehealthConsentEvidenceV1 extends EvidenceEcho {
  readonly consentType: 'telehealth-informed';
  readonly jurisdiction: string;
  readonly formVersion: string;
  /** The currently required form version for the jurisdiction (TELE-011 EX3). */
  readonly currentFormVersion: string;
  readonly status: 'accepted' | 'refused' | 'missing' | 'revoked';
  readonly capturedAt: string | null;
  readonly actorRef: string | null;
  readonly channel: 'e-signature' | 'verbal-with-documentation' | null;
}

export interface TelehealthConsentPortV1 {
  readonly contractId: 'telehealth-consent-port/v1';
  getCurrentEvidence(
    query: SubjectQuery & { readonly jurisdiction: string },
  ): Promise<TelehealthConsentEvidenceV1>;
}

export interface VerifiedContactEvidenceV1 extends EvidenceEcho {
  readonly status: 'verified' | 'invalid' | 'missing' | 'revoked';
  /** Opaque endpoint ref — never a raw number or household inference. */
  readonly endpointRef: string | null;
  readonly verificationVersion: number;
}

export interface VerifiedContactPortV1 {
  readonly contractId: 'verified-contact-port/v1';
  getPhoneFallback(query: SubjectQuery): Promise<VerifiedContactEvidenceV1>;
}

export interface ClinicalDispositionRequest {
  readonly tenantId: string;
  readonly patientId: string;
  readonly visitId: string;
  readonly appointmentId: string;
  readonly expectedEncounterVersion: number;
  readonly kind: 'completed' | 'interrupted' | 'failed' | 'urgent-handoff';
  readonly modalityLegRefs: readonly string[];
  readonly decisionRefs: readonly string[];
  readonly idempotencyKey: string;
  readonly inputHash: string;
  readonly actionAt: string;
}

export interface ClinicalDispositionReceipt {
  readonly tenantId: string;
  readonly visitId: string;
  readonly idempotencyKey: string;
  readonly inputHash: string;
  readonly kind: ClinicalDispositionRequest['kind'];
  readonly status: 'accepted' | 'already-applied' | 'version-conflict' | 'rejected';
  readonly encounterRef: string | null;
  readonly dispositionRef: string | null;
  readonly encounterVersion: number;
  readonly followUpRefs: readonly string[];
  readonly synthetic: boolean;
}

export interface ClinicalDispositionPortV1 {
  readonly contractId: 'clinical-disposition-port/v1';
  /** Telehealth never signs the note; the clinical owner returns the receipt. */
  recordDispositionRequest(
    request: ClinicalDispositionRequest,
  ): Promise<ClinicalDispositionReceipt>;
}

export type TelehealthWorkItemType =
  | 'revalidation'
  | 'licensed-provider-routing'
  | 'manual-outreach'
  | 'continuity-handoff'
  | 'safety-follow-up'
  | 'carve-out-compliance-review'
  | 'repeated-carve-out-review'
  | 'override-compliance-review'
  | 'policy-manual-review'
  | 'media-reconciliation';

export interface WorkItemOpenRequest {
  readonly tenantId: string;
  readonly workItemId: string;
  readonly type: TelehealthWorkItemType;
  readonly ownerRef: string;
  readonly subjectRef: string;
  readonly visitId: string;
  readonly appointmentId: string;
  readonly reasonRef: string;
  readonly risk: 'routine' | 'elevated' | 'urgent' | 'critical';
  readonly deadlinePolicyRef: string | null;
  readonly responseDueAt: string | null;
  readonly idempotencyKey: string;
  readonly inputHash: string;
  readonly occurredAt: string;
}

export interface WorkItemReceipt {
  readonly tenantId: string;
  readonly workItemId: string;
  readonly idempotencyKey: string;
  readonly status: 'accepted' | 'already-applied' | 'rejected';
  readonly workItemRef: string;
  readonly version: number;
}

export interface WorkItemPortV1 {
  readonly contractId: 'workitem-port/v1';
  open(request: WorkItemOpenRequest): Promise<WorkItemReceipt>;
}

export interface TelehealthAuditRecord {
  readonly auditId: string;
  readonly tenantId: string;
  readonly action: string;
  readonly actorRef: string;
  readonly patientId: string;
  readonly visitId: string;
  readonly decision: 'allow' | 'deny';
  readonly evidenceRefs: readonly string[];
  readonly ruleVersions: readonly string[];
  readonly actionAt: string;
  readonly correlationRef: string;
  readonly payloadHash: string;
  readonly synthetic: true;
}

export interface AuditPortV1 {
  readonly contractId: 'audit-port/v1';
  /** Always available: a capability lowering never disables audit (prep 2.5). */
  emit(record: TelehealthAuditRecord): Promise<{ readonly receiptRef: string }>;
}

export const telehealthEventTypes = [
  'telehealth.visit-planned.v1',
  'telehealth.location-reconfirmed.v1',
  'telehealth.licensure-evaluated.v1',
  'telehealth.standard-care-blocked.v1',
  'telehealth.emergency-guidance-invoked.v1',
  'telehealth.media-session-requested.v1',
  'telehealth.media-session-state-changed.v1',
  'telehealth.modality-changed.v1',
  'telehealth.continuity-handoff-opened.v1',
  'telehealth.visit-disposition-requested.v1',
  'telehealth.visit-disposition-recorded.v1',
  'telehealth.revalidation-required.v1',
] as const;
export type TelehealthEventType = (typeof telehealthEventTypes)[number];

export interface TelehealthEvent {
  readonly eventId: string;
  readonly tenantId: string;
  readonly type: TelehealthEventType;
  readonly visitId: string;
  readonly aggregateVersion: number;
  readonly occurredAt: string;
  readonly recordedAt: string;
  readonly authorityEpoch: number;
  readonly idempotencyKey: string;
  /** Evidence refs only — never clinical narrative or raw phone numbers. */
  readonly payload: Readonly<Record<string, string | number | boolean | null>>;
  readonly payloadHash: string;
  readonly synthetic: true;
}

export interface EventPortV1 {
  readonly contractId: 'event-port/v1';
  enqueue(event: TelehealthEvent): Promise<void>;
}

// --- Durable telehealth state (the `telehealth` schema) --------------------

/**
 * Transaction-scoped persistence. `mutateVisit` runs under the visit lock and
 * compares the expected CAS version; a mismatch throws STALE_VERSION and
 * leaves no partial mutation. Appends are immutable inserts; an exact replay
 * of an idempotent intent is a no-op and a changed payload is refused.
 */
export interface TelehealthStore {
  loadVisit(tenantId: string, visitId: string): Promise<TelehealthVisit | null>;
  insertVisit(visit: TelehealthVisit): Promise<void>;
  mutateVisit(
    tenantId: string,
    visitId: string,
    expectedVersion: number,
    apply: (visit: TelehealthVisit, tx: TelehealthStoreTx) => Promise<TelehealthVisit>,
  ): Promise<TelehealthVisit>;
  loadDecision(tenantId: string, decisionId: string): Promise<VisitDecision | null>;
  listTransitions(tenantId: string, visitId: string): Promise<readonly VisitTransition[]>;
  listMediaSessions(tenantId: string, visitId: string): Promise<readonly MediaSessionRecord[]>;
  listMediaEvents(tenantId: string, visitId: string): Promise<readonly MediaEventRecord[]>;
  listModalityLegs(tenantId: string, visitId: string): Promise<readonly ModalityLeg[]>;
  listEmergencyGuidance(tenantId: string): Promise<readonly EmergencyGuidanceRecord[]>;
  listReconciliations(tenantId: string, visitId: string): Promise<readonly ReconciliationRecord[]>;
  /** Visits with a media intent that has no mapped receipt (restart recovery). */
  listPendingMediaReconciliation(tenantId: string): Promise<readonly string[]>;
  /** Out-of-transaction evidence insert for callbacks that never advance state. */
  appendMediaEvidence(event: MediaEventRecord): Promise<'inserted' | 'duplicate'>;
}

export interface TelehealthStoreTx {
  appendDecision(decision: VisitDecision): Promise<void>;
  appendTransition(transition: VisitTransition): Promise<void>;
  recordMediaIntent(session: MediaSessionRecord): Promise<'inserted' | 'replayed'>;
  updateMediaSessionState(
    tenantId: string,
    visitId: string,
    generation: number,
    next: Pick<MediaSessionRecord, 'state' | 'providerSessionRef' | 'providerReceiptRef'>,
  ): Promise<void>;
  appendMediaEvent(event: MediaEventRecord): Promise<'inserted' | 'duplicate'>;
  appendModalityLeg(leg: ModalityLeg): Promise<void>;
  appendEmergencyGuidance(record: EmergencyGuidanceRecord): Promise<void>;
  upsertReconciliation(record: ReconciliationRecord): Promise<void>;
}
