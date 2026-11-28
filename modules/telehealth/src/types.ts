/**
 * WP-048 telehealth visit orchestration — frozen vocabulary.
 * Contract: docs/contracts/telehealth-api-v1.md (private). Design of record:
 * agentops/build/requests/D7-WP-048-parallel-prep.md sections 4-7, as accepted
 * by review 0015 and ruled in assignments/D14-WP-048-build.md.
 *
 * Telehealth owns the visit state machine, the location/licensure decision
 * record, the standard-encounter hard block, the emergency-safety carve-out,
 * media-session continuity and failure/recovery. It never owns the
 * appointment (WP-040), the location fact (WP-011), the credential (provider
 * roster), consent (WP-018), the signed encounter (clinical owner), WorkItems
 * (WP-022) or delivery (WP-021): those arrive through versioned ports.
 */
import { createHash } from 'node:crypto';

import type { JurisdictionResolution } from '@practicehub/platform-core';

export const TELEHEALTH_CAPABILITY_ID = 'telehealth.media-session' as const;
export const TELEHEALTH_MODULE = 'telehealth' as const;
/** AUTH-017 / M12 bind every authority-bearing media effect (assignment ruling 3). */
export const TELEHEALTH_AUTHORITY_ID = 'AUTH-017' as const;
export const TELEHEALTH_RAIL_ID = 'RAIL-006' as const;

export const visitStates = [
  'planned',
  'waiting-room',
  'held-location',
  'held-licensure',
  'held-consent',
  'ready',
  'in-progress-video',
  'in-progress-phone',
  'paused-media-failure',
  'paused-location-change',
  'blocked',
  'emergency-only',
  'handoff-pending',
  'disposition-required',
  'interrupted',
  'failed',
  'completed',
  'cancelled',
] as const;
export type VisitState = (typeof visitStates)[number];

export const standardCareDecisions = [
  'permitted',
  'blocked-location-unknown',
  'blocked-location-conflict',
  'blocked-license-missing',
  'blocked-license-expired',
  'blocked-service-restriction',
  'blocked-prescribing-restriction',
  'blocked-consent',
  'blocked-policy-unresolved',
] as const;
export type StandardCareDecision = (typeof standardCareDecisions)[number];

/** The only five actions the emergency-safety carve-out may perform (prep 6.3). */
export const allowedEmergencyActions = [
  'give-immediate-safety-guidance',
  'direct-911',
  'direct-local-emergency-department',
  'direct-urgent-care',
  'remain-connected-until-handoff',
] as const;
export type AllowedEmergencyAction = (typeof allowedEmergencyActions)[number];

/**
 * Clinical activity the carve-out and every blocked state must refuse. A
 * request naming any of these while standard care is not permitted is denied,
 * audited and opens compliance review (REQ-TELE-012 EX2).
 */
export const standardCareActions = [
  'diagnose',
  'treat',
  'order',
  'prescribe',
  'bill',
  'sign-routine-documentation',
  'complete-routine-visit',
] as const;
export type StandardCareAction = (typeof standardCareActions)[number];

export const terminalVisitStates: readonly VisitState[] = [
  'interrupted',
  'failed',
  'completed',
  'cancelled',
];

/** States in which a standard clinical encounter is live on some modality. */
export const standardCareLiveStates: readonly VisitState[] = [
  'in-progress-video',
  'in-progress-phone',
];

/**
 * Explicit transition table: anything absent is refused. `completed` is only
 * reachable from disposition-required with a clinician receipt; the
 * emergency-only path can only end `interrupted` through handoff-pending; a
 * media callback never drives a terminal transition (prep 4.1).
 */
export const visitTransitions: Readonly<Record<VisitState, readonly VisitState[]>> = {
  planned: [
    'waiting-room',
    'held-location',
    'held-licensure',
    'held-consent',
    'ready',
    'cancelled',
  ],
  'waiting-room': [
    'held-location',
    'held-licensure',
    'held-consent',
    'ready',
    'blocked',
    'cancelled',
  ],
  'held-location': [
    'held-location',
    'held-licensure',
    'held-consent',
    'ready',
    'blocked',
    'emergency-only',
    'cancelled',
  ],
  'held-licensure': [
    'held-location',
    'held-licensure',
    'held-consent',
    'ready',
    'blocked',
    'emergency-only',
    'cancelled',
  ],
  'held-consent': [
    'held-location',
    'held-licensure',
    'held-consent',
    'ready',
    'blocked',
    'emergency-only',
    'cancelled',
  ],
  ready: [
    'in-progress-video',
    'in-progress-phone',
    'held-location',
    'held-licensure',
    'held-consent',
    'cancelled',
  ],
  'in-progress-video': [
    'in-progress-phone',
    'paused-media-failure',
    'paused-location-change',
    'disposition-required',
  ],
  'in-progress-phone': [
    'in-progress-video',
    'paused-media-failure',
    'paused-location-change',
    'disposition-required',
  ],
  'paused-media-failure': [
    'in-progress-video',
    'in-progress-phone',
    'paused-location-change',
    'disposition-required',
  ],
  'paused-location-change': [
    'in-progress-video',
    'in-progress-phone',
    'handoff-pending',
    'emergency-only',
  ],
  blocked: ['planned', 'emergency-only', 'cancelled'],
  'emergency-only': ['handoff-pending'],
  'handoff-pending': ['interrupted'],
  'disposition-required': ['completed', 'failed'],
  interrupted: [],
  failed: [],
  completed: [],
  cancelled: [],
};

export function isLegalVisitTransition(from: VisitState, to: VisitState): boolean {
  return visitTransitions[from].includes(to);
}

export type DecisionTrigger =
  | 'booking'
  | 'visit-start'
  | 'reschedule'
  | 'modality-conversion'
  | 'location-change'
  | 'rule-change'
  | 'credential-change'
  | 'prescribing-scope-change'
  | 'evidence-correction';

export type TelehealthModality = 'none' | 'video' | 'phone';

export interface VisitIdentity {
  readonly tenantId: string;
  readonly patientId: string;
  readonly visitId: string;
  readonly appointmentId: string;
}

/** Current workflow projection — never the appointment or signed-encounter SoT. */
export interface TelehealthVisit extends VisitIdentity {
  readonly providerId: string;
  readonly providerState: string | null;
  readonly serviceId: string;
  readonly prescribingRequested: boolean;
  readonly appointmentVersion: number;
  readonly schedulingSourceVersion: number;
  /** WP-040 provisional-booking marker (prep 2.2): no clinical authority. */
  readonly locationReconfirmationRequired: boolean;
  readonly state: VisitState;
  readonly modality: TelehealthModality;
  readonly mediaGeneration: number;
  readonly latestDecisionId: string | null;
  readonly latestDecisionHash: string | null;
  readonly dispositionRef: string | null;
  /**
   * The open modality leg. Legs are inserted immutably only when they close
   * (prep 5.2: never updated in place while called append-only), so the open
   * leg's start and agreement refs live on the projection until then.
   */
  readonly legStartedAt: string | null;
  readonly legAgreementRef: string | null;
  readonly legApprovalRef: string | null;
  readonly legContactRef: string | null;
  readonly version: number;
  readonly synthetic: true;
}

export interface RejectedLocationEvidence {
  readonly captureId: string;
  readonly reason:
    | 'wrong-tenant'
    | 'wrong-context'
    | 'future-dated'
    | 'malformed'
    | 'duplicate-capture-conflict'
    | 'inferential-source';
}

export interface LicensureEvidenceRef {
  readonly providerId: string;
  readonly jurisdiction: string;
  readonly credentialKind: 'license' | 'telehealth-registration' | 'compact-privilege';
  readonly evidenceRef: string;
  readonly receiptRef: string;
  readonly sourceVersion: number;
  readonly effectiveAt: string;
  readonly expiresAt: string;
}

export interface ConsentEvidenceRef {
  readonly evidenceRef: string;
  readonly receiptRef: string;
  readonly jurisdiction: string;
  readonly formVersion: string;
  readonly sourceVersion: number;
}

/** Append-only evaluation fact: the complete decision snapshot plus its hash. */
export interface VisitDecision {
  readonly decisionId: string;
  readonly tenantId: string;
  readonly visitId: string;
  readonly trigger: DecisionTrigger;
  readonly outcome: StandardCareDecision;
  readonly reasons: readonly string[];
  readonly providerId: string;
  readonly serviceId: string;
  readonly prescribingRequested: boolean;
  readonly providerState: string | null;
  readonly patientState: string | null;
  readonly bookingState: string | null;
  readonly policyAsOfDate: string;
  readonly actionAt: string;
  readonly currentResolution: JurisdictionResolution;
  readonly bookingResolution: JurisdictionResolution | null;
  readonly combinedObligations: readonly string[];
  readonly acceptedCaptureIds: readonly string[];
  readonly rejectedEvidence: readonly RejectedLocationEvidence[];
  readonly licensure: LicensureEvidenceRef | null;
  readonly consent: ConsentEvidenceRef | null;
  readonly policyInterpretationRefs: readonly string[];
  readonly overrideRef: string | null;
  /**
   * Earliest validity bound across every evidence input (licensure, consent,
   * interpretation). A decision never authorizes an action at or after it —
   * staleness is evidence-driven, never an assumed clock window.
   */
  readonly validThrough: string;
  readonly inputHash: string;
  readonly decisionHash: string;
  readonly synthetic: true;
}

export interface VisitTransition {
  readonly tenantId: string;
  readonly visitId: string;
  readonly sequence: number;
  readonly fromState: VisitState | null;
  readonly toState: VisitState;
  readonly cause: string;
  readonly actorRef: string;
  readonly decisionId: string | null;
  readonly evidenceRefs: readonly string[];
  readonly occurredAt: string;
  readonly synthetic: true;
}

export type MediaSessionState =
  'intent-recorded' | 'active' | 'rejected' | 'reconciliation-required' | 'dropped' | 'ended';

export interface MediaSessionRecord {
  readonly tenantId: string;
  readonly visitId: string;
  readonly generation: number;
  readonly mediaSessionId: string;
  readonly operation: 'create-session' | 'join-session';
  readonly idempotencyKey: string;
  readonly inputHash: string;
  readonly authorityEpoch: number;
  readonly capabilityVersion: number;
  readonly adapterContractId: string;
  readonly adapterMode: 'synthetic' | 'real';
  readonly state: MediaSessionState;
  readonly providerSessionRef: string | null;
  readonly providerReceiptRef: string | null;
  readonly requestedAt: string;
  readonly synthetic: true;
}

export interface MediaEventRecord {
  readonly tenantId: string;
  readonly providerEventId: string;
  readonly visitId: string;
  readonly generation: number;
  readonly mediaSessionId: string;
  readonly kind: 'created' | 'joined' | 'left' | 'dropped' | 'ended' | 'failed';
  readonly providerEventVersion: number;
  readonly occurredAt: string;
  readonly recordedAt: string;
  readonly receiptRef: string;
  readonly payloadHash: string;
  /** Evidence-only: arrived for an obsolete generation or after the visit moved on. */
  readonly late: boolean;
  readonly advanced: boolean;
  readonly synthetic: true;
}

export interface ModalityLeg {
  readonly tenantId: string;
  readonly visitId: string;
  readonly legId: string;
  readonly modality: 'video' | 'phone' | 'in-person-attempt';
  readonly mediaGeneration: number | null;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly patientAgreementRef: string;
  readonly clinicianApprovalRef: string | null;
  readonly verifiedContactRef: string | null;
  readonly endReason: string;
  readonly synthetic: true;
}

export interface EmergencyGuidanceRecord {
  readonly tenantId: string;
  readonly visitId: string;
  readonly guidanceId: string;
  /** Repeated-use analysis keys (REQ-TELE-012 EX2); never suppresses a record. */
  readonly providerId: string;
  readonly patientId: string;
  readonly serviceId: string;
  readonly blockedDecisionId: string;
  readonly reasonCategory: EmergencyReasonCategory;
  /** Free-text evidence stays behind a ref; no narrative inline (prep 5.2). */
  readonly reasonEvidenceRef: string;
  readonly actions: readonly AllowedEmergencyAction[];
  readonly actorRef: string;
  readonly startedAt: string;
  readonly safetyWorkItemRef: string;
  readonly complianceWorkItemRef: string;
  readonly repeatedUseFlagged: boolean;
  readonly synthetic: true;
}

export type EmergencyReasonCategory =
  | 'patient-reported-emergency'
  | 'clinician-observed-emergency'
  | 'no-licensed-provider-safety-pathway';

export type ReconciliationKind =
  'media-unknown-outcome' | 'media-late-callback' | 'scheduling-replacement-unknown';

export interface ReconciliationRecord {
  readonly tenantId: string;
  readonly visitId: string;
  readonly effectIdentity: string;
  readonly kind: ReconciliationKind;
  readonly state: 'open' | 'resolved-landed' | 'resolved-not-landed' | 'still-unknown';
  readonly attempts: number;
  readonly receiptRef: string | null;
  readonly synthetic: true;
}

/**
 * Manager/compliance override (prep 6.2, frozen by assignment ruling 7): it
 * may only attach new independently verifiable evidence (then the full
 * decision reruns), or authorize routing, rescheduling, nonclinical contact or
 * the carve-out. It can never deem a clinician licensed, waive an expired or
 * revoked credential, authorize routine care or mark a visit billable.
 */
export const permittedOverrideKinds = [
  'evidence-correction',
  'routing',
  'reschedule',
  'nonclinical-contact',
  'emergency-carve-out',
] as const;
export type PermittedOverrideKind = (typeof permittedOverrideKinds)[number];

export const forbiddenOverrideKinds = [
  'deem-licensed',
  'waive-expired-credential',
  'authorize-routine-care',
  'mark-billable',
  'bypass-without-approval',
] as const;
export type ForbiddenOverrideKind = (typeof forbiddenOverrideKinds)[number];

export class TelehealthError extends Error {
  public constructor(
    readonly code: TelehealthErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = 'TelehealthError';
  }
}

export type TelehealthErrorCode =
  | 'INVALID_TRANSITION'
  | 'STALE_VERSION'
  | 'DECISION_NOT_PERMITTED'
  | 'DECISION_STALE'
  | 'RECEIPT_MISMATCH'
  | 'EVIDENCE_REJECTED'
  | 'IDEMPOTENCY_CONFLICT'
  | 'STANDARD_CARE_FORBIDDEN'
  | 'EMERGENCY_ACTION_FORBIDDEN'
  | 'OVERRIDE_FORBIDDEN'
  | 'DISPOSITION_REQUIRED'
  | 'PROTECTIVE_ROUTE_EFFECT'
  | 'NOT_SYNTHETIC'
  | 'UNKNOWN_OPERATION'
  | 'NOT_FOUND';

const lowerKeyPattern = /^[a-z0-9][a-z0-9:._/-]{0,199}$/;

/** Idempotency keys are PracticeHub-generated and lowercase (prep 4.1). */
export function assertIdempotencyKey(key: string): void {
  if (!lowerKeyPattern.test(key)) {
    throw new TelehealthError(
      'IDEMPOTENCY_CONFLICT',
      `idempotency key must match ${lowerKeyPattern.source}; received ${JSON.stringify(key)}`,
    );
  }
}

export function assertSynthetic(value: { readonly synthetic: boolean }, label: string): void {
  if (value.synthetic !== true) {
    throw new TelehealthError('NOT_SYNTHETIC', `${label} is missing the synthetic watermark`);
  }
}

/** Stable JSON: keys sorted at every depth, undefined dropped, arrays kept in order. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) out[key] = sortKeys(entry);
    }
    return out;
  }
  return value;
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function canonicalHash(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

/** Instant comparison over parsed milliseconds; malformed instants are refused. */
export function instantMs(value: string, label: string): number {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    throw new TelehealthError('EVIDENCE_REJECTED', `${label} must be an instant; got ${value}`);
  }
  return ms;
}
