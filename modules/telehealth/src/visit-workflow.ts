/**
 * Telehealth visit workflow (prep sections 4.1, 6, 7).
 *
 * `VisitWorkflow` is the PROTECTIVE surface: planning, location
 * reconfirmation, re-evaluation, blocking and routing, the emergency-safety
 * carve-out, handoff, interrupted closure, media-failure pause, fallback
 * offers, disposition and reconciliation. It holds no media effect port and
 * consults no capability — a lowering to `scaffolded`, `disabled` or no grant
 * at all never makes it unreachable (assignment repair-1 Q1).
 *
 * `GatedTelehealthActions` is the GATED surface: every path that creates or
 * joins a media session or resumes standard care. Only the capability-checked
 * command handlers (src/commands) construct it.
 */
import type { LocationFact } from '@practicehub/platform-core';

import {
  assertDecisionAuthorizesStandardCare,
  assertEvidenceCorrection,
  type EvidenceCorrection,
  type LocationLicensureGate,
} from './location-licensure.js';
import {
  MediaContinuity,
  reconciliationFor,
  type MediaSessionOpener,
  type MediaSignals,
} from './media-continuity.js';
import type {
  AuditPortV1,
  ClinicalDispositionPortV1,
  ClinicalDispositionReceipt,
  EventPortV1,
  LocationJurisdictionPortV1,
  MediaObservationPort,
  SchedulingAlternative,
  TelehealthEventType,
  TelehealthSchedulingPortV1,
  TelehealthStore,
  TelehealthStoreTx,
  TelehealthWorkItemType,
  VerifiedContactPortV1,
  WorkItemPortV1,
} from './ports.js';
import {
  allowedEmergencyActions,
  assertIdempotencyKey,
  canonicalHash,
  isLegalVisitTransition,
  permittedOverrideKinds,
  standardCareActions,
  standardCareLiveStates,
  TelehealthError,
  terminalVisitStates,
  type AllowedEmergencyAction,
  type DecisionTrigger,
  type EmergencyGuidanceRecord,
  type EmergencyReasonCategory,
  type ModalityLeg,
  type StandardCareAction,
  type StandardCareDecision,
  type TelehealthVisit,
  type VisitDecision,
  type VisitState,
} from './types.js';

export interface TelehealthClock {
  now(): string;
}

export interface TelehealthIds {
  next(prefix: string): string;
}

export interface VisitWorkflowDeps {
  readonly store: TelehealthStore;
  readonly gate: LocationLicensureGate;
  readonly location: LocationJurisdictionPortV1;
  readonly scheduling: TelehealthSchedulingPortV1;
  readonly contact: VerifiedContactPortV1;
  readonly clinical: ClinicalDispositionPortV1;
  readonly workItems: WorkItemPortV1;
  readonly audit: AuditPortV1;
  readonly events: EventPortV1;
  /** Observation only: the protective surface can never create/join media. */
  readonly observation: MediaObservationPort;
  readonly clock: TelehealthClock;
  readonly ids: TelehealthIds;
  readonly repeatedCarveOutWindowMs?: number;
  readonly repeatedCarveOutThreshold?: number;
}

const preStartStates: readonly VisitState[] = [
  'planned',
  'waiting-room',
  'held-location',
  'held-licensure',
  'held-consent',
  'ready',
];
const heldStates: readonly VisitState[] = ['held-location', 'held-licensure', 'held-consent'];

const workItemQueues: Readonly<Record<TelehealthWorkItemType, string>> = {
  revalidation: 'queue-telehealth-scheduling',
  'licensed-provider-routing': 'queue-telehealth-scheduling',
  'manual-outreach': 'queue-telehealth-outreach',
  'continuity-handoff': 'queue-telehealth-clinical',
  'safety-follow-up': 'queue-telehealth-clinical',
  'carve-out-compliance-review': 'queue-compliance',
  'repeated-carve-out-review': 'queue-compliance',
  'override-compliance-review': 'queue-compliance',
  'policy-manual-review': 'queue-compliance',
  'media-reconciliation': 'queue-telehealth-operations',
};

const workItemRisks: Readonly<Record<TelehealthWorkItemType, 'routine' | 'elevated' | 'urgent'>> = {
  revalidation: 'routine',
  'licensed-provider-routing': 'elevated',
  'manual-outreach': 'elevated',
  'continuity-handoff': 'urgent',
  'safety-follow-up': 'urgent',
  'carve-out-compliance-review': 'elevated',
  'repeated-carve-out-review': 'elevated',
  'override-compliance-review': 'elevated',
  'policy-manual-review': 'elevated',
  'media-reconciliation': 'elevated',
};

export function stateForDecision(outcome: StandardCareDecision): VisitState {
  if (outcome === 'permitted') return 'ready';
  if (outcome === 'blocked-location-unknown' || outcome === 'blocked-location-conflict') {
    return 'held-location';
  }
  if (outcome === 'blocked-consent') return 'held-consent';
  return 'held-licensure';
}

const refPattern = /^[a-z0-9][a-z0-9:._/-]{0,199}$/;
const rawNumberPattern = /\d{7,}/;
const sha256HexPattern = /^[0-9a-f]{64}$/;
const stateCodePattern = /^[A-Z]{2}$/;

function assertRef(value: string, label: string): void {
  if (!refPattern.test(value)) {
    throw new TelehealthError(
      'EVIDENCE_REJECTED',
      `${label} must be an opaque ref; got ${JSON.stringify(value)}`,
    );
  }
}

/**
 * Events carry refs only — never narrative or a raw phone number (prep 5.1).
 * A string value must be an exact SHA-256 digest, a two-letter state code, or
 * a lowercase opaque ref with no phone-shaped digit run; anything else (prose,
 * spaces, upper-case narrative, a bare number) is refused.
 */
export function assertEventPayloadSafe(payload: Readonly<Record<string, unknown>>): void {
  for (const [key, value] of Object.entries(payload)) {
    if (typeof value !== 'string') continue;
    const safe =
      sha256HexPattern.test(value) ||
      stateCodePattern.test(value) ||
      (refPattern.test(value) && !rawNumberPattern.test(value));
    if (!safe) {
      throw new TelehealthError('EVIDENCE_REJECTED', `event payload ${key} is not an opaque ref`);
    }
  }
}

export interface NewLocationFact {
  readonly captureId: string;
  readonly stateCode: string | null;
  readonly source: string;
  readonly capturedAt: string;
}

export interface PlanVisitInput {
  readonly tenantId: string;
  readonly patientId: string;
  readonly visitId: string;
  readonly appointmentId: string;
  readonly providerId: string;
  readonly providerState: string | null;
  readonly serviceId: string;
  readonly prescribingRequested: boolean;
  readonly bookingFact: NewLocationFact | null;
  readonly actorRef: string;
}

interface TransitionSpec {
  readonly to: VisitState;
  readonly cause: string;
  readonly actorRef: string;
  readonly decision?: VisitDecision;
  readonly evidenceRefs?: readonly string[];
  readonly patch?: Partial<
    Pick<
      TelehealthVisit,
      | 'appointmentId'
      | 'appointmentVersion'
      | 'schedulingSourceVersion'
      | 'providerId'
      | 'providerState'
      | 'locationReconfirmationRequired'
      | 'modality'
      | 'mediaGeneration'
      | 'dispositionRef'
      | 'legStartedAt'
      | 'legAgreementRef'
      | 'legApprovalRef'
      | 'legContactRef'
    > & { readonly clearDecision: boolean }
  >;
  readonly inTx?: (tx: TelehealthStoreTx, visit: TelehealthVisit) => Promise<void>;
  readonly event?: {
    readonly type: TelehealthEventType;
    readonly payload: Readonly<Record<string, string | number | boolean | null>>;
  };
  readonly audit?: { readonly action: string; readonly decision: 'allow' | 'deny' };
}

export class VisitWorkflow {
  public readonly continuity: MediaContinuity;

  public constructor(private readonly deps: VisitWorkflowDeps) {
    this.continuity = new MediaContinuity(deps.store, deps.observation);
  }

  // --- infrastructure ---------------------------------------------------------------

  public async load(tenantId: string, visitId: string): Promise<TelehealthVisit> {
    const visit = await this.deps.store.loadVisit(tenantId, visitId);
    if (visit === null)
      throw new TelehealthError('NOT_FOUND', `visit ${tenantId}/${visitId} not found`);
    return visit;
  }

  /**
   * One CAS mutation: legality, decision append, transition append and any
   * extra immutable inserts commit together or not at all. Audit and event
   * emission follow the commit (the DB binding runs them in the same
   * transaction through the real outbox).
   */
  public async transition(visit: TelehealthVisit, spec: TransitionSpec): Promise<TelehealthVisit> {
    const decisionOnly = spec.to === visit.state && spec.decision !== undefined;
    // Version 0 is the freshly inserted projection: its first transition is
    // the initial `null -> planned` record, not a state change.
    const initial = visit.version === 0 && spec.to === 'planned';
    if (!initial && !decisionOnly && !isLegalVisitTransition(visit.state, spec.to)) {
      throw new TelehealthError(
        'INVALID_TRANSITION',
        `${visit.state} -> ${spec.to} is not a legal visit transition`,
      );
    }
    if (terminalVisitStates.includes(visit.state)) {
      throw new TelehealthError('INVALID_TRANSITION', `visit is terminal (${visit.state})`);
    }
    const now = this.deps.clock.now();
    const next = await this.deps.store.mutateVisit(
      visit.tenantId,
      visit.visitId,
      visit.version,
      async (current, tx) => {
        if (spec.decision !== undefined) await tx.appendDecision(spec.decision);
        const { clearDecision, ...patch } = spec.patch ?? {};
        const updated: TelehealthVisit = {
          ...current,
          ...patch,
          state: spec.to,
          latestDecisionId: clearDecision
            ? null
            : (spec.decision?.decisionId ?? current.latestDecisionId),
          latestDecisionHash: clearDecision
            ? null
            : (spec.decision?.decisionHash ?? current.latestDecisionHash),
          version: current.version + 1,
        };
        await tx.appendTransition({
          tenantId: current.tenantId,
          visitId: current.visitId,
          sequence: updated.version,
          fromState: current.version === 0 ? null : current.state,
          toState: spec.to,
          cause: spec.cause,
          actorRef: spec.actorRef,
          decisionId: spec.decision?.decisionId ?? null,
          evidenceRefs: spec.evidenceRefs ?? [],
          occurredAt: now,
          synthetic: true,
        });
        if (spec.inTx !== undefined) await spec.inTx(tx, updated);
        return updated;
      },
    );
    await this.emitAudit(
      next,
      spec.audit?.action ?? `visit-${spec.cause}`,
      spec.audit?.decision ?? 'allow',
      [...(spec.evidenceRefs ?? []), ...(spec.decision ? [spec.decision.decisionId] : [])],
      spec.decision,
      spec.actorRef,
    );
    if (spec.event !== undefined) await this.emitEvent(next, spec.event.type, spec.event.payload);
    return next;
  }

  public async emitAudit(
    visit: TelehealthVisit,
    action: string,
    decision: 'allow' | 'deny',
    evidenceRefs: readonly string[],
    visitDecision?: VisitDecision,
    /** Who acted. Only effects with no human or caller behind them stay `system:telehealth`. */
    actorRef = 'system:telehealth',
  ): Promise<void> {
    const now = this.deps.clock.now();
    const ruleVersions = visitDecision
      ? visitDecision.currentResolution.contributions.map(
          (c) => `${c.jurisdiction}@${c.packVersion}`,
        )
      : [];
    const body = {
      auditId: this.deps.ids.next('audit'),
      tenantId: visit.tenantId,
      action,
      actorRef,
      patientId: visit.patientId,
      visitId: visit.visitId,
      decision,
      evidenceRefs,
      ruleVersions,
      actionAt: now,
      correlationRef: visit.visitId,
      synthetic: true as const,
    };
    await this.deps.audit.emit({ ...body, payloadHash: canonicalHash(body) });
  }

  public async emitEvent(
    visit: TelehealthVisit,
    type: TelehealthEventType,
    payload: Readonly<Record<string, string | number | boolean | null>>,
  ): Promise<void> {
    assertEventPayloadSafe(payload);
    const now = this.deps.clock.now();
    await this.deps.events.enqueue({
      eventId: this.deps.ids.next('evt'),
      tenantId: visit.tenantId,
      type,
      visitId: visit.visitId,
      aggregateVersion: visit.version,
      occurredAt: now,
      recordedAt: now,
      authorityEpoch: 0,
      idempotencyKey: `${type}:${visit.visitId}:${visit.version}`.toLowerCase(),
      payload,
      payloadHash: canonicalHash(payload),
      synthetic: true,
    });
  }

  public async openWorkItem(
    visit: TelehealthVisit,
    type: TelehealthWorkItemType,
    reasonRef: string,
    discriminator: string = String(visit.version),
  ): Promise<string> {
    const now = this.deps.clock.now();
    const idempotencyKey = `wi:${type}:${visit.visitId}:${discriminator}`.toLowerCase();
    const request = {
      tenantId: visit.tenantId,
      // Deterministic from the idempotency key so a retried open dedupes in WP-022.
      workItemId: `wi-${canonicalHash(idempotencyKey).slice(0, 24)}`,
      type,
      ownerRef: workItemQueues[type],
      subjectRef: `patient:${visit.patientId}`,
      visitId: visit.visitId,
      appointmentId: visit.appointmentId,
      reasonRef,
      risk: workItemRisks[type],
      deadlinePolicyRef: null,
      responseDueAt: null,
      idempotencyKey,
      occurredAt: now,
    };
    const receipt = await this.deps.workItems.open({
      ...request,
      inputHash: canonicalHash({ ...request, workItemId: null }),
    });
    if (receipt.status === 'rejected') {
      throw new TelehealthError('IDEMPOTENCY_CONFLICT', `work item ${idempotencyKey} rejected`);
    }
    return receipt.workItemRef;
  }

  private async decide(
    visit: TelehealthVisit,
    trigger: DecisionTrigger,
    correction?: EvidenceCorrection,
  ): Promise<VisitDecision> {
    return this.deps.gate.evaluate({
      visit,
      trigger,
      actionAt: this.deps.clock.now(),
      decisionId: this.deps.ids.next('decision'),
      ...(correction !== undefined ? { correction } : {}),
    });
  }

  private async appendFact(
    visit: TelehealthVisit,
    stage: 'booking' | 'visit-start',
    fact: NewLocationFact,
  ): Promise<void> {
    await this.deps.location.appendLocationFact({
      tenantId: visit.tenantId,
      captureId: fact.captureId,
      contextRef: visit.visitId,
      stage,
      stateCode: fact.stateCode,
      capturedAt: fact.capturedAt,
      source: fact.source,
      synthetic: true,
    });
  }

  private async afterDecision(visit: TelehealthVisit, decision: VisitDecision): Promise<void> {
    await this.emitEvent(visit, 'telehealth.licensure-evaluated.v1', {
      decisionId: decision.decisionId,
      outcome: decision.outcome,
      decisionHash: decision.decisionHash,
    });
    if (decision.outcome !== 'permitted') {
      await this.emitEvent(visit, 'telehealth.standard-care-blocked.v1', {
        decisionId: decision.decisionId,
        outcome: decision.outcome,
      });
    }
    if (decision.outcome === 'blocked-policy-unresolved') {
      await this.openWorkItem(visit, 'policy-manual-review', `decision:${decision.decisionId}`);
    }
  }

  // --- planning and pre-start (protective) ------------------------------------------------

  public async planVisit(
    input: PlanVisitInput,
  ): Promise<{ visit: TelehealthVisit; decision: VisitDecision | null }> {
    const appointment = await this.deps.scheduling.getAppointment({
      tenantId: input.tenantId,
      appointmentId: input.appointmentId,
    });
    if (appointment === 'not-found' || appointment === 'version-conflict') {
      throw new TelehealthError('NOT_FOUND', `appointment ${input.appointmentId}: ${appointment}`);
    }
    const mismatches = (
      [
        ['tenantId', input.tenantId],
        ['patientId', input.patientId],
        ['visitId', input.visitId],
        ['providerId', input.providerId],
        ['serviceId', input.serviceId],
      ] as const
    ).filter(([field, value]) => appointment[field] !== value);
    if (mismatches.length > 0 || appointment.synthetic !== true) {
      throw new TelehealthError(
        'RECEIPT_MISMATCH',
        `appointment snapshot mismatch: ${mismatches.map(([field]) => field).join(',') || 'synthetic'}`,
      );
    }
    const visit: TelehealthVisit = {
      tenantId: input.tenantId,
      patientId: input.patientId,
      visitId: input.visitId,
      appointmentId: input.appointmentId,
      providerId: input.providerId,
      providerState: input.providerState,
      serviceId: input.serviceId,
      prescribingRequested: input.prescribingRequested,
      appointmentVersion: appointment.version,
      schedulingSourceVersion: appointment.sourceVersion,
      locationReconfirmationRequired:
        appointment.locationReconfirmationRequired || input.bookingFact === null,
      state: 'planned',
      modality: 'none',
      mediaGeneration: 0,
      latestDecisionId: null,
      latestDecisionHash: null,
      dispositionRef: null,
      legStartedAt: null,
      legAgreementRef: null,
      legApprovalRef: null,
      legContactRef: null,
      version: 0,
      synthetic: true,
    };
    await this.deps.store.insertVisit(visit);
    if (input.bookingFact !== null) await this.appendFact(visit, 'booking', input.bookingFact);
    const decision = input.bookingFact !== null ? await this.decide(visit, 'booking') : null;
    const planned = await this.transition(visit, {
      to: 'planned',
      cause: 'planned',
      actorRef: input.actorRef,
      ...(decision !== null ? { decision } : {}),
      evidenceRefs: [appointment.bookingCaptureRef ?? `appointment:${input.appointmentId}`],
      event: {
        type: 'telehealth.visit-planned.v1',
        payload: {
          appointmentId: input.appointmentId,
          locationReconfirmationRequired: visit.locationReconfirmationRequired,
        },
      },
    });
    return { visit: planned, decision };
  }

  /** TELE-013 AC1: queue + verified identity before the provider joins. */
  public async checkIn(
    tenantId: string,
    visitId: string,
    identityVerificationRef: string,
    actorRef: string,
  ): Promise<TelehealthVisit> {
    assertRef(identityVerificationRef, 'identityVerificationRef');
    const visit = await this.load(tenantId, visitId);
    return this.transition(visit, {
      to: 'waiting-room',
      cause: 'checked-in',
      actorRef,
      evidenceRefs: [identityVerificationRef],
    });
  }

  /**
   * Visit-start reconfirmation (TELE-001 AC2/AC8, TELE-005 AC1, TELE-007
   * AC2/AC5): append the WP-011 `visit-start` fact, re-run the full decision,
   * move to ready or the matching hold. A booking fact never carries over.
   */
  public async confirmVisitStartLocation(
    tenantId: string,
    visitId: string,
    fact: NewLocationFact,
    actorRef: string,
  ): Promise<{ visit: TelehealthVisit; decision: VisitDecision }> {
    const visit = await this.load(tenantId, visitId);
    if (!preStartStates.includes(visit.state)) {
      throw new TelehealthError(
        'INVALID_TRANSITION',
        `visit-start confirmation not valid in ${visit.state}`,
      );
    }
    await this.appendFact(visit, 'visit-start', fact);
    return this.evaluateInPlace(visit, 'visit-start', actorRef);
  }

  /** Re-run the decision before start on a material trigger (TELE-001 AC11). */
  public async reevaluate(
    tenantId: string,
    visitId: string,
    trigger: Extract<
      DecisionTrigger,
      | 'rule-change'
      | 'credential-change'
      | 'prescribing-scope-change'
      | 'reschedule'
      | 'modality-conversion'
    >,
    actorRef: string,
  ): Promise<{ visit: TelehealthVisit; decision: VisitDecision }> {
    const visit = await this.load(tenantId, visitId);
    if (!preStartStates.includes(visit.state)) {
      throw new TelehealthError(
        'INVALID_TRANSITION',
        `re-evaluation before start not valid in ${visit.state}`,
      );
    }
    return this.evaluateInPlace(visit, trigger, actorRef);
  }

  private async evaluateInPlace(
    visit: TelehealthVisit,
    trigger: DecisionTrigger,
    actorRef: string,
    correction?: EvidenceCorrection,
  ): Promise<{ visit: TelehealthVisit; decision: VisitDecision }> {
    const decision = await this.decide(visit, trigger, correction);
    const target = stateForDecision(decision.outcome);
    const to = visit.state === 'planned' && target === 'ready' ? 'ready' : target;
    const next = await this.transition(visit, {
      to: isLegalVisitTransition(visit.state, to) ? to : visit.state,
      cause: `evaluated-${trigger}`,
      actorRef,
      decision,
      evidenceRefs: decision.acceptedCaptureIds,
      event: {
        type: 'telehealth.location-reconfirmed.v1',
        payload: { decisionId: decision.decisionId, patientState: decision.patientState },
      },
    });
    await this.afterDecision(next, decision);
    return { visit: next, decision };
  }

  /** TELE-001 AC12: revalidation work + auditable notice for every affected visit. */
  public async revalidateAffected(
    tenantId: string,
    visitIds: readonly string[],
    trigger: Extract<DecisionTrigger, 'rule-change' | 'credential-change'>,
    reasonRef: string,
    actorRef: string,
  ): Promise<readonly { visitId: string; outcome: StandardCareDecision; workItemRef: string }[]> {
    assertRef(reasonRef, 'reasonRef');
    const results: { visitId: string; outcome: StandardCareDecision; workItemRef: string }[] = [];
    for (const visitId of visitIds) {
      const visit = await this.load(tenantId, visitId);
      if (!preStartStates.includes(visit.state)) continue;
      const { visit: next, decision } = await this.evaluateInPlace(visit, trigger, actorRef);
      const workItemRef = await this.openWorkItem(
        next,
        'revalidation',
        reasonRef,
        `${trigger}:${reasonRef}`,
      );
      await this.emitEvent(next, 'telehealth.revalidation-required.v1', {
        reasonRef,
        decisionId: decision.decisionId,
        workItemRef,
      });
      results.push({ visitId, outcome: decision.outcome, workItemRef });
    }
    return results;
  }

  /**
   * The only decision-changing override (prep 6.2): an approved evidence
   * correction reruns the full gate. Its evidence must pass every check.
   */
  public async applyEvidenceCorrection(
    tenantId: string,
    visitId: string,
    correction: EvidenceCorrection,
    actorRef: string,
  ): Promise<{ visit: TelehealthVisit; decision: VisitDecision }> {
    const visit = await this.load(tenantId, visitId);
    try {
      assertEvidenceCorrection(correction);
    } catch (error) {
      await this.refuseOverride(visit, String((correction as { kind: string }).kind), actorRef);
      throw error;
    }
    if (!preStartStates.includes(visit.state) && visit.state !== 'blocked') {
      throw new TelehealthError(
        'INVALID_TRANSITION',
        `evidence correction not valid in ${visit.state}`,
      );
    }
    await this.emitAudit(
      visit,
      'override-evidence-correction',
      'allow',
      [correction.overrideId, correction.reasonRef, correction.approverRef],
      undefined,
      actorRef,
    );
    const base =
      visit.state === 'blocked'
        ? await this.transition(visit, {
            to: 'planned',
            cause: 'evidence-correction-reopened',
            actorRef,
            patch: { clearDecision: true },
          })
        : visit;
    return this.evaluateInPlace(base, 'evidence-correction', actorRef, correction);
  }

  /**
   * Any other override attempt (TELE-010 AC3/EX3): routing, rescheduling,
   * nonclinical contact and the carve-out need a reasoned manager/compliance
   * approval; deeming a clinician licensed, waiving a credential, authorizing
   * routine care, marking billable or an unapproved bypass is denied, audited
   * and opens compliance review.
   */
  public async attemptOverride(
    tenantId: string,
    visitId: string,
    request: {
      readonly kind: string;
      readonly approverRef: string | null;
      readonly approverRole: string | null;
      readonly reasonRef: string | null;
    },
    actorRef: string,
  ): Promise<'approved-nonclinical'> {
    const visit = await this.load(tenantId, visitId);
    const permitted =
      (permittedOverrideKinds as readonly string[]).includes(request.kind) &&
      request.kind !== 'evidence-correction';
    const approved =
      request.approverRef !== null &&
      request.reasonRef !== null &&
      (request.approverRole === 'manager' || request.approverRole === 'compliance');
    if (!permitted || !approved) {
      await this.refuseOverride(
        visit,
        approved ? request.kind : 'bypass-without-approval',
        actorRef,
      );
      throw new TelehealthError(
        'OVERRIDE_FORBIDDEN',
        `override ${request.kind} cannot authorize standard care`,
      );
    }
    await this.emitAudit(
      visit,
      `override-${request.kind}`,
      'allow',
      [request.approverRef ?? 'none', request.reasonRef ?? 'none'],
      undefined,
      actorRef,
    );
    return 'approved-nonclinical';
  }

  private async refuseOverride(
    visit: TelehealthVisit,
    kind: string,
    actorRef: string,
  ): Promise<void> {
    await this.emitAudit(
      visit,
      `override-refused-${kind}`,
      'deny',
      [actorRef],
      undefined,
      actorRef,
    );
    await this.openWorkItem(
      visit,
      'override-compliance-review',
      `override:${kind}`,
      `${kind}:${this.deps.clock.now()}`,
    );
  }

  // --- blocked routing (protective) ---------------------------------------------------------

  /** TELE-012 AC1/AC2: show the specific gap, open routing work, offer licensed alternatives. */
  public async routeBlockedVisit(
    tenantId: string,
    visitId: string,
    actorRef: string,
  ): Promise<{
    visit: TelehealthVisit;
    alternatives: readonly SchedulingAlternative[];
    workItemRef: string;
  }> {
    const visit = await this.load(tenantId, visitId);
    const decision = visit.latestDecisionId
      ? await this.deps.store.loadDecision(tenantId, visit.latestDecisionId)
      : null;
    if (decision === null || decision.outcome === 'permitted') {
      throw new TelehealthError(
        'INVALID_TRANSITION',
        'only a blocked decision routes to alternatives',
      );
    }
    const next = await this.transition(visit, {
      to: 'blocked',
      cause: `blocked-${decision.outcome}`,
      actorRef,
      evidenceRefs: [decision.decisionId, ...decision.reasons.map((r) => `reason:${r}`)],
    });
    const workItemRef = await this.openWorkItem(
      next,
      'licensed-provider-routing',
      `decision:${decision.decisionId}`,
    );
    const alternatives =
      decision.patientState === null
        ? []
        : await this.listAlternatives(next, decision.patientState);
    return { visit: next, alternatives, workItemRef };
  }

  private async listAlternatives(
    visit: TelehealthVisit,
    patientState: string,
  ): Promise<readonly SchedulingAlternative[]> {
    const query = {
      tenantId: visit.tenantId,
      patientId: visit.patientId,
      visitId: visit.visitId,
      serviceId: visit.serviceId,
      patientState,
      after: this.deps.clock.now(),
      actionAt: this.deps.clock.now(),
    };
    const queryHash = canonicalHash(query);
    const alternatives = await this.deps.scheduling.listLicensedAlternatives({
      ...query,
      queryHash,
    });
    for (const alternative of alternatives) {
      if (
        alternative.tenantId !== visit.tenantId ||
        alternative.patientId !== visit.patientId ||
        alternative.visitId !== visit.visitId ||
        alternative.queryHash !== queryHash ||
        alternative.synthetic !== true
      ) {
        throw new TelehealthError(
          'RECEIPT_MISMATCH',
          `scheduling alternative ${alternative.slotId} does not echo the query`,
        );
      }
    }
    return alternatives;
  }

  /**
   * Licensed reroute through WP-040's atomic replacement (TELE-001 AC3,
   * TELE-012 AC2). The visit survives on the replacement appointment and must
   * re-run the full start decision; a conflict leaves nothing mutated; an
   * unknown outcome opens reconciliation rather than a retry.
   */
  public async rerouteToAlternative(
    tenantId: string,
    visitId: string,
    alternative: SchedulingAlternative,
    /** The replacement provider's licensure/service state (R6-SR-002 provider fact). */
    replacementProviderState: string | null,
    idempotencyKey: string,
    actorRef: string,
  ): Promise<TelehealthVisit> {
    assertIdempotencyKey(idempotencyKey);
    const visit = await this.load(tenantId, visitId);
    if (visit.state !== 'blocked') {
      throw new TelehealthError(
        'INVALID_TRANSITION',
        `reroute requires a blocked visit, not ${visit.state}`,
      );
    }
    if (
      alternative.tenantId !== tenantId ||
      alternative.patientId !== visit.patientId ||
      alternative.visitId !== visitId ||
      alternative.synthetic !== true
    ) {
      throw new TelehealthError('RECEIPT_MISMATCH', 'alternative does not belong to this visit');
    }
    const replacementSlotId = alternative.slotId;
    const command = {
      tenantId,
      patientId: visit.patientId,
      visitId,
      idempotencyKey,
      originalAppointmentId: visit.appointmentId,
      expectedOriginalVersion: visit.appointmentVersion,
      replacementSlotId,
      reason: 'telehealth-licensure-reroute' as const,
      actionAt: this.deps.clock.now(),
    };
    const inputHash = canonicalHash(command);
    let receipt;
    try {
      receipt = await this.deps.scheduling.requestAtomicReplacement({ ...command, inputHash });
    } catch {
      receipt = null;
    }
    if (receipt !== null) {
      const echoed =
        receipt.tenantId === tenantId &&
        receipt.patientId === visit.patientId &&
        receipt.visitId === visitId &&
        receipt.idempotencyKey === idempotencyKey &&
        receipt.inputHash === inputHash &&
        receipt.originalAppointmentId === visit.appointmentId &&
        receipt.synthetic === true;
      if (!echoed)
        throw new TelehealthError(
          'RECEIPT_MISMATCH',
          'scheduling replacement receipt does not echo the command',
        );
      if (receipt.status === 'version-conflict')
        throw new TelehealthError('STALE_VERSION', 'appointment changed; re-read before rerouting');
      if (receipt.status === 'rejected')
        throw new TelehealthError('RECEIPT_MISMATCH', 'scheduling rejected the replacement');
    }
    if (
      receipt === null ||
      receipt.status === 'unknown' ||
      receipt.replacementAppointmentId === null ||
      receipt.replacementVersion === null
    ) {
      await this.deps.store.mutateVisit(tenantId, visitId, visit.version, async (current, tx) => {
        await tx.upsertReconciliation({
          tenantId,
          visitId,
          effectIdentity: `${tenantId}|${visitId}|replacement|${idempotencyKey}`,
          kind: 'scheduling-replacement-unknown',
          state: 'open',
          attempts: 1,
          receiptRef: receipt?.receiptRef ?? null,
          synthetic: true,
        });
        await tx.appendTransition({
          tenantId,
          visitId,
          sequence: current.version + 1,
          fromState: current.state,
          toState: current.state,
          cause: 'replacement-outcome-unknown',
          actorRef,
          decisionId: null,
          evidenceRefs: [receipt?.receiptRef ?? 'no-receipt'],
          occurredAt: this.deps.clock.now(),
          synthetic: true,
        });
        return { ...current, version: current.version + 1 };
      });
      const reloaded = await this.load(tenantId, visitId);
      await this.openWorkItem(
        reloaded,
        'licensed-provider-routing',
        `replacement-unknown:${idempotencyKey}`,
      );
      return reloaded;
    }
    // The licensed alternative is normally a different clinician: the visit
    // moves to that provider and MUST re-run the full start decision for them.
    return this.transition(visit, {
      to: 'planned',
      cause: 'rerouted-licensed-alternative',
      actorRef,
      evidenceRefs: [receipt.receiptRef, `slot:${replacementSlotId}`],
      patch: {
        appointmentId: receipt.replacementAppointmentId,
        appointmentVersion: receipt.replacementVersion,
        schedulingSourceVersion: receipt.sourceVersion,
        providerId: alternative.providerId,
        providerState: replacementProviderState,
        locationReconfirmationRequired: true,
        clearDecision: true,
      },
    });
  }

  public async cancelBeforeStart(
    tenantId: string,
    visitId: string,
    reasonRef: string,
    actorRef: string,
  ): Promise<TelehealthVisit> {
    assertRef(reasonRef, 'reasonRef');
    const visit = await this.load(tenantId, visitId);
    if (!preStartStates.includes(visit.state) && visit.state !== 'blocked') {
      throw new TelehealthError(
        'INVALID_TRANSITION',
        `cancel is only valid before start, not ${visit.state}`,
      );
    }
    return this.transition(visit, {
      to: 'cancelled',
      cause: 'cancelled',
      actorRef,
      evidenceRefs: [reasonRef],
    });
  }

  // --- emergency-safety carve-out (protective) -------------------------------------------------

  /**
   * Prep 6.3: only after a hard block, only the five allowed actions, with
   * safety follow-up and compliance review opened and repeated use flagged.
   * Available regardless of capability state; it can never create a session.
   */
  public async invokeEmergencyGuidance(
    tenantId: string,
    visitId: string,
    input: {
      readonly reasonCategory: EmergencyReasonCategory;
      readonly reasonEvidenceRef: string;
      readonly actions: readonly AllowedEmergencyAction[];
      readonly actorRef: string;
    },
  ): Promise<{ visit: TelehealthVisit; guidance: EmergencyGuidanceRecord }> {
    assertRef(input.reasonEvidenceRef, 'reasonEvidenceRef');
    const visit = await this.load(tenantId, visitId);
    if (
      input.actions.length === 0 ||
      input.actions.some((a) => !(allowedEmergencyActions as readonly string[]).includes(a))
    ) {
      await this.emitAudit(
        visit,
        'emergency-action-refused',
        'deny',
        [input.reasonEvidenceRef],
        undefined,
        input.actorRef,
      );
      throw new TelehealthError(
        'EMERGENCY_ACTION_FORBIDDEN',
        'only the five safety actions are allowed in the carve-out',
      );
    }
    const decision = visit.latestDecisionId
      ? await this.deps.store.loadDecision(tenantId, visit.latestDecisionId)
      : null;
    const blockedState = [...heldStates, 'blocked', 'paused-location-change'].includes(visit.state);
    if (!blockedState || decision === null || decision.outcome === 'permitted') {
      throw new TelehealthError(
        'INVALID_TRANSITION',
        'the emergency carve-out applies only after a standard-care hard block',
      );
    }
    const now = this.deps.clock.now();
    const prior = await this.deps.store.listEmergencyGuidance(tenantId);
    const windowMs = this.deps.repeatedCarveOutWindowMs ?? 30 * 24 * 3_600_000;
    const threshold = this.deps.repeatedCarveOutThreshold ?? 2;
    const related = prior.filter(
      (record) =>
        Date.parse(record.startedAt) > Date.parse(now) - windowMs &&
        (record.providerId === visit.providerId || record.patientId === visit.patientId) &&
        record.serviceId === visit.serviceId,
    );
    const repeatedUseFlagged = related.length + 1 >= threshold;
    const safetyWorkItemRef = await this.openWorkItem(
      visit,
      'safety-follow-up',
      input.reasonEvidenceRef,
      `emergency:${now}`,
    );
    const complianceWorkItemRef = await this.openWorkItem(
      visit,
      'carve-out-compliance-review',
      input.reasonEvidenceRef,
      `emergency:${now}`,
    );
    if (repeatedUseFlagged) {
      await this.openWorkItem(
        visit,
        'repeated-carve-out-review',
        `repeat:${related.length + 1}`,
        `repeat:${now}`,
      );
    }
    const guidance: EmergencyGuidanceRecord = {
      tenantId,
      visitId,
      guidanceId: this.deps.ids.next('guidance'),
      providerId: visit.providerId,
      patientId: visit.patientId,
      serviceId: visit.serviceId,
      blockedDecisionId: decision.decisionId,
      reasonCategory: input.reasonCategory,
      reasonEvidenceRef: input.reasonEvidenceRef,
      actions: input.actions,
      actorRef: input.actorRef,
      startedAt: now,
      safetyWorkItemRef,
      complianceWorkItemRef,
      repeatedUseFlagged,
      synthetic: true,
    };
    const next = await this.transition(visit, {
      to: 'emergency-only',
      cause: 'emergency-guidance-invoked',
      actorRef: input.actorRef,
      evidenceRefs: [
        decision.decisionId,
        input.reasonEvidenceRef,
        safetyWorkItemRef,
        complianceWorkItemRef,
      ],
      inTx: (tx) => tx.appendEmergencyGuidance(guidance),
      event: {
        type: 'telehealth.emergency-guidance-invoked.v1',
        payload: {
          guidanceId: guidance.guidanceId,
          blockedDecisionId: decision.decisionId,
          repeatedUseFlagged,
        },
      },
    });
    return { visit: next, guidance };
  }

  /** Any action in the carve-out beyond the five safety actions is denied and reviewed. */
  public async recordEmergencyAction(
    tenantId: string,
    visitId: string,
    action: string,
    actorRef: string,
  ): Promise<void> {
    const visit = await this.load(tenantId, visitId);
    if (visit.state !== 'emergency-only') {
      throw new TelehealthError(
        'INVALID_TRANSITION',
        `emergency actions need emergency-only, not ${visit.state}`,
      );
    }
    if ((allowedEmergencyActions as readonly string[]).includes(action)) {
      await this.emitAudit(
        visit,
        `emergency-action-${action}`,
        'allow',
        [actorRef],
        undefined,
        actorRef,
      );
      return;
    }
    await this.emitAudit(
      visit,
      `emergency-action-refused-${action}`,
      'deny',
      [actorRef],
      undefined,
      actorRef,
    );
    await this.openWorkItem(
      visit,
      'carve-out-compliance-review',
      `refused:${action}`,
      `refused:${action}:${this.deps.clock.now()}`,
    );
    throw new TelehealthError(
      'EMERGENCY_ACTION_FORBIDDEN',
      `${action} is not an emergency-safety action`,
    );
  }

  /**
   * Standard clinical activity guard for every public entry point: permitted
   * only in live care under the visit's current permitted decision.
   */
  public async requestStandardCareAction(
    tenantId: string,
    visitId: string,
    action: StandardCareAction,
    actorRef: string,
  ): Promise<void> {
    const visit = await this.load(tenantId, visitId);
    const deny = async (reason: string): Promise<never> => {
      await this.emitAudit(
        visit,
        `standard-care-refused-${action}`,
        'deny',
        [actorRef, `reason:${reason}`],
        undefined,
        actorRef,
      );
      if (visit.state === 'emergency-only') {
        await this.openWorkItem(
          visit,
          'carve-out-compliance-review',
          `routine-in-carve-out:${action}`,
          `routine:${action}:${this.deps.clock.now()}`,
        );
      }
      throw new TelehealthError('STANDARD_CARE_FORBIDDEN', `${action} refused: ${reason}`);
    };
    if (!(standardCareActions as readonly string[]).includes(action)) return deny('unknown-action');
    if (!standardCareLiveStates.includes(visit.state)) return deny(`state-${visit.state}`);
    const decision = visit.latestDecisionId
      ? await this.deps.store.loadDecision(tenantId, visit.latestDecisionId)
      : null;
    if (decision === null) return deny('no-decision');
    const facts = await this.deps.location.listLocationFacts(tenantId, visitId);
    try {
      assertDecisionAuthorizesStandardCare(decision, visit, this.deps.clock.now(), facts);
    } catch (error) {
      return deny((error as TelehealthError).code ?? 'decision');
    }
    await this.emitAudit(
      visit,
      `standard-care-${action}`,
      'allow',
      [actorRef, decision.decisionId],
      decision,
      actorRef,
    );
  }

  /** Emergency or blocked mid-visit care ends in a verified handoff (TELE-003 AC3, TELE-012 AC3). */
  public async recordHandoff(
    tenantId: string,
    visitId: string,
    input: {
      readonly expectedEncounterVersion: number;
      readonly safetyDispositionRef: string;
      readonly actorRef: string;
    },
  ): Promise<{ visit: TelehealthVisit; receipt: ClinicalDispositionReceipt; workItemRef: string }> {
    assertRef(input.safetyDispositionRef, 'safetyDispositionRef');
    const visit = await this.load(tenantId, visitId);
    if (visit.state !== 'emergency-only' && visit.state !== 'paused-location-change') {
      throw new TelehealthError('INVALID_TRANSITION', `handoff not valid in ${visit.state}`);
    }
    if (visit.state === 'paused-location-change') {
      const decision = visit.latestDecisionId
        ? await this.deps.store.loadDecision(tenantId, visit.latestDecisionId)
        : null;
      if (decision?.outcome === 'permitted') {
        throw new TelehealthError(
          'INVALID_TRANSITION',
          'care is still permitted; resume or disposition instead of handoff',
        );
      }
    }
    const receipt = await this.requestDisposition(
      visit,
      'urgent-handoff',
      input.expectedEncounterVersion,
      [input.safetyDispositionRef],
    );
    const workItemRef = await this.openWorkItem(
      visit,
      'continuity-handoff',
      input.safetyDispositionRef,
    );
    const next = await this.transition(visit, {
      to: 'handoff-pending',
      cause: 'handoff-initiated',
      actorRef: input.actorRef,
      evidenceRefs: [input.safetyDispositionRef, receipt.dispositionRef ?? 'none', workItemRef],
      event: {
        type: 'telehealth.continuity-handoff-opened.v1',
        payload: { workItemRef, dispositionRef: receipt.dispositionRef },
      },
    });
    return { visit: next, receipt, workItemRef };
  }

  /** TELE-003 AC4: the interrupted encounter closes only on verified acceptance + follow-up. */
  public async closeInterrupted(
    tenantId: string,
    visitId: string,
    input: {
      readonly handoffAcceptanceRef: string;
      readonly expectedEncounterVersion: number;
      readonly actorRef: string;
    },
  ): Promise<TelehealthVisit> {
    assertRef(input.handoffAcceptanceRef, 'handoffAcceptanceRef');
    const visit = await this.load(tenantId, visitId);
    if (visit.state !== 'handoff-pending') {
      throw new TelehealthError(
        'INVALID_TRANSITION',
        `interrupted closure needs handoff-pending, not ${visit.state}`,
      );
    }
    const receipt = await this.requestDisposition(
      visit,
      'interrupted',
      input.expectedEncounterVersion,
      [input.handoffAcceptanceRef],
    );
    if (receipt.followUpRefs.length === 0) {
      throw new TelehealthError(
        'DISPOSITION_REQUIRED',
        'interrupted closure needs a verified follow-up receipt',
      );
    }
    return this.transition(visit, {
      to: 'interrupted',
      cause: 'interrupted-closed',
      actorRef: input.actorRef,
      evidenceRefs: [
        input.handoffAcceptanceRef,
        receipt.dispositionRef ?? 'none',
        ...receipt.followUpRefs,
      ],
      patch: { dispositionRef: receipt.dispositionRef },
      event: {
        type: 'telehealth.visit-disposition-recorded.v1',
        payload: { kind: 'interrupted', dispositionRef: receipt.dispositionRef },
      },
    });
  }

  private async requestDisposition(
    visit: TelehealthVisit,
    kind: 'completed' | 'interrupted' | 'failed' | 'urgent-handoff',
    expectedEncounterVersion: number,
    decisionRefs: readonly string[],
  ): Promise<ClinicalDispositionReceipt> {
    const legs = await this.deps.store.listModalityLegs(visit.tenantId, visit.visitId);
    const request = {
      tenantId: visit.tenantId,
      patientId: visit.patientId,
      visitId: visit.visitId,
      appointmentId: visit.appointmentId,
      expectedEncounterVersion,
      kind,
      modalityLegRefs: legs.map((leg) => leg.legId),
      decisionRefs: [...decisionRefs, ...(visit.latestDecisionId ? [visit.latestDecisionId] : [])],
      idempotencyKey: `disposition:${kind}:${visit.visitId}`.toLowerCase(),
      actionAt: this.deps.clock.now(),
    };
    const inputHash = canonicalHash(request);
    await this.emitEvent(visit, 'telehealth.visit-disposition-requested.v1', { kind });
    const receipt = await this.deps.clinical.recordDispositionRequest({ ...request, inputHash });
    const echoed =
      receipt.tenantId === visit.tenantId &&
      receipt.visitId === visit.visitId &&
      receipt.idempotencyKey === request.idempotencyKey &&
      receipt.inputHash === inputHash &&
      receipt.kind === kind &&
      receipt.synthetic === true;
    if (!echoed)
      throw new TelehealthError(
        'RECEIPT_MISMATCH',
        'clinical disposition receipt does not echo the request',
      );
    if (
      (receipt.status !== 'accepted' && receipt.status !== 'already-applied') ||
      receipt.dispositionRef === null
    ) {
      throw new TelehealthError(
        'DISPOSITION_REQUIRED',
        `clinical owner returned ${receipt.status}`,
      );
    }
    return receipt;
  }

  // --- mid-visit location change (protective) -------------------------------------------------

  /**
   * TELE-003 / TELE-007 EX2: a reported move atomically pauses restricted
   * activity FIRST, records the interruption instant, appends the new WP-011
   * visit-start fact and re-runs the decision. Resumption is gated.
   */
  public async reportLocationChange(
    tenantId: string,
    visitId: string,
    fact: NewLocationFact,
    actorRef: string,
  ): Promise<{ visit: TelehealthVisit; decision: VisitDecision }> {
    const visit = await this.load(tenantId, visitId);
    if (!['in-progress-video', 'in-progress-phone', 'paused-media-failure'].includes(visit.state)) {
      throw new TelehealthError(
        'INVALID_TRANSITION',
        `location change mid-visit not valid in ${visit.state}`,
      );
    }
    const paused = await this.transition(visit, {
      to: 'paused-location-change',
      cause: 'reported-location-change',
      actorRef,
      evidenceRefs: [`interrupted-at:${fact.capturedAt.toLowerCase()}`],
      ...(visit.legStartedAt !== null && visit.state !== 'paused-media-failure'
        ? { inTx: (tx) => tx.appendModalityLeg(this.closeLeg(visit, 'location-change')) }
        : {}),
      patch: { legStartedAt: null },
    });
    await this.appendFact(paused, 'visit-start', fact);
    const decision = await this.decide(paused, 'location-change');
    const recorded = await this.transition(paused, {
      to: 'paused-location-change',
      cause: 'evaluated-location-change',
      actorRef,
      decision,
      evidenceRefs: decision.acceptedCaptureIds,
    });
    await this.afterDecision(recorded, decision);
    return { visit: recorded, decision };
  }

  public closeLeg(visit: TelehealthVisit, endReason: string): ModalityLeg {
    return {
      tenantId: visit.tenantId,
      visitId: visit.visitId,
      legId: this.deps.ids.next('leg'),
      modality: visit.modality === 'phone' ? 'phone' : 'video',
      mediaGeneration: visit.modality === 'video' ? visit.mediaGeneration : null,
      startedAt: visit.legStartedAt ?? this.deps.clock.now(),
      endedAt: this.deps.clock.now(),
      patientAgreementRef: visit.legAgreementRef ?? 'agreement:scheduled-modality',
      clinicianApprovalRef: visit.legApprovalRef,
      verifiedContactRef: visit.legContactRef,
      endReason,
      synthetic: true,
    };
  }

  // --- media failure and fallback (protective) -------------------------------------------------

  /**
   * Collect provider evidence; a drop/failure of the CURRENT generation during
   * live video pauses the visit (never completes or cancels it). Late and
   * obsolete callbacks are stored as evidence only.
   */
  public async syncMedia(
    tenantId: string,
    visitId: string,
    actorRef: string,
  ): Promise<{ visit: TelehealthVisit; signals: MediaSignals }> {
    const visit = await this.load(tenantId, visitId);
    const signals = await this.continuity.collect(visit);
    if (signals.currentDropped && visit.state === 'in-progress-video') {
      const paused = await this.transition(visit, {
        to: 'paused-media-failure',
        cause: 'media-dropped',
        actorRef,
        inTx: async (tx, updated) => {
          await tx.appendModalityLeg(this.closeLeg(visit, 'media-dropped'));
          await tx.updateMediaSessionState(visit.tenantId, visit.visitId, visit.mediaGeneration, {
            state: 'dropped',
            providerSessionRef: null,
            providerReceiptRef: null,
          });
          void updated;
        },
        patch: { legStartedAt: null },
        event: {
          type: 'telehealth.media-session-state-changed.v1',
          payload: { generation: visit.mediaGeneration, state: 'dropped' },
        },
      });
      return { visit: paused, signals };
    }
    return { visit, signals };
  }

  /** TELE-013 AC2 / EX1: offer the verified fallback, or open manual outreach. */
  public async offerFallback(
    tenantId: string,
    visitId: string,
  ): Promise<
    | { readonly kind: 'phone'; readonly endpointRef: string; readonly contactRef: string }
    | { readonly kind: 'manual-outreach'; readonly workItemRef: string }
  > {
    const visit = await this.load(tenantId, visitId);
    if (visit.state !== 'paused-media-failure' && visit.state !== 'ready') {
      throw new TelehealthError('INVALID_TRANSITION', `fallback offer not valid in ${visit.state}`);
    }
    const query = {
      tenantId,
      patientId: visit.patientId,
      visitId,
      appointmentId: visit.appointmentId,
      actionAt: this.deps.clock.now(),
    };
    const queryHash = canonicalHash(query);
    const contact = await this.deps.contact.getPhoneFallback({ ...query, queryHash });
    const valid =
      contact.status === 'verified' &&
      contact.endpointRef !== null &&
      contact.tenantId === tenantId &&
      contact.patientId === visit.patientId &&
      contact.visitId === visitId &&
      contact.queryHash === queryHash &&
      contact.synthetic === true;
    if (!valid) {
      const workItemRef = await this.openWorkItem(
        visit,
        'manual-outreach',
        `contact:${contact.status}`,
      );
      return { kind: 'manual-outreach', workItemRef };
    }
    return {
      kind: 'phone',
      endpointRef: contact.endpointRef ?? '',
      contactRef: contact.evidenceRef,
    };
  }

  /** Move to disposition-required; if no modality remains, open continuity + outreach work. */
  public async requireDisposition(
    tenantId: string,
    visitId: string,
    reasonRef: string,
    actorRef: string,
  ): Promise<TelehealthVisit> {
    assertRef(reasonRef, 'reasonRef');
    const visit = await this.load(tenantId, visitId);
    const allFailed = visit.state === 'paused-media-failure';
    const next = await this.transition(visit, {
      to: 'disposition-required',
      cause: allFailed ? 'all-modalities-failed' : 'disposition-requested',
      actorRef,
      evidenceRefs: [reasonRef],
      ...(visit.legStartedAt !== null
        ? { inTx: (tx) => tx.appendModalityLeg(this.closeLeg(visit, 'care-ended')) }
        : {}),
      patch: { legStartedAt: null },
    });
    if (allFailed) {
      await this.openWorkItem(next, 'continuity-handoff', reasonRef);
      await this.openWorkItem(next, 'manual-outreach', reasonRef);
    }
    return next;
  }

  /** `completed` only with a clinician standard-care disposition receipt (prep 4.1). */
  public async recordCompletion(
    tenantId: string,
    visitId: string,
    expectedEncounterVersion: number,
    actorRef: string,
  ): Promise<TelehealthVisit> {
    const visit = await this.load(tenantId, visitId);
    if (visit.state !== 'disposition-required') {
      throw new TelehealthError(
        'DISPOSITION_REQUIRED',
        `completion needs disposition-required, not ${visit.state}`,
      );
    }
    const transitions = await this.deps.store.listTransitions(tenantId, visitId);
    if (
      !transitions.some(
        (t) => t.toState === 'in-progress-video' || t.toState === 'in-progress-phone',
      )
    ) {
      throw new TelehealthError(
        'DISPOSITION_REQUIRED',
        'a visit that never delivered standard care cannot complete',
      );
    }
    const receipt = await this.requestDisposition(visit, 'completed', expectedEncounterVersion, []);
    return this.transition(visit, {
      to: 'completed',
      cause: 'completed',
      actorRef,
      evidenceRefs: [receipt.dispositionRef ?? 'none'],
      patch: { dispositionRef: receipt.dispositionRef },
      event: {
        type: 'telehealth.visit-disposition-recorded.v1',
        payload: { kind: 'completed', dispositionRef: receipt.dispositionRef },
      },
    });
  }

  /** TELE-013 EX2: failed/no-show-equivalent needs BOTH clinician and WP-040 receipts. */
  public async recordFailed(
    tenantId: string,
    visitId: string,
    input: {
      readonly expectedEncounterVersion: number;
      readonly reasonRef: string;
      readonly actorRef: string;
    },
  ): Promise<TelehealthVisit> {
    assertRef(input.reasonRef, 'reasonRef');
    const visit = await this.load(tenantId, visitId);
    if (visit.state !== 'disposition-required') {
      throw new TelehealthError(
        'DISPOSITION_REQUIRED',
        `failure needs disposition-required, not ${visit.state}`,
      );
    }
    const clinical = await this.requestDisposition(
      visit,
      'failed',
      input.expectedEncounterVersion,
      [input.reasonRef],
    );
    const classification = await this.deps.scheduling.classifyFailedAppointment({
      tenantId,
      appointmentId: visit.appointmentId,
      visitId,
      idempotencyKey: `classify:${visitId}`.toLowerCase(),
      reasonRef: input.reasonRef,
      actionAt: this.deps.clock.now(),
    });
    if (
      classification.tenantId !== tenantId ||
      classification.appointmentId !== visit.appointmentId ||
      classification.classification !== 'failed-no-show-equivalent' ||
      classification.synthetic !== true
    ) {
      throw new TelehealthError(
        'RECEIPT_MISMATCH',
        'appointment classification receipt does not echo the visit',
      );
    }
    return this.transition(visit, {
      to: 'failed',
      cause: 'failed-no-show-equivalent',
      actorRef: input.actorRef,
      evidenceRefs: [input.reasonRef, clinical.dispositionRef ?? 'none', classification.receiptRef],
      patch: { dispositionRef: clinical.dispositionRef },
      event: {
        type: 'telehealth.visit-disposition-recorded.v1',
        payload: { kind: 'failed', dispositionRef: clinical.dispositionRef },
      },
    });
  }

  // --- reconciliation (protective) --------------------------------------------------------------

  /**
   * Restart-safe reconciliation of media intents with no receipt: read the
   * provider's events for the exact effect identity; landed -> the session is
   * recorded active (the visit does NOT enter care — starting care stays on the
   * gated path, which replays the same idempotency key); not landed -> the
   * reconciliation stays open with a WorkItem. Never resends.
   */
  public async reconcileMedia(
    tenantId: string,
    visitId: string,
    actorRef: string,
  ): Promise<readonly { generation: number; result: 'landed' | 'not-landed-yet' }[]> {
    const visit = await this.load(tenantId, visitId);
    const sessions = await this.deps.store.listMediaSessions(tenantId, visitId);
    const existing = await this.deps.store.listReconciliations(tenantId, visitId);
    const results: { generation: number; result: 'landed' | 'not-landed-yet' }[] = [];
    let current = visit;
    for (const session of sessions) {
      if (session.state !== 'intent-recorded' && session.state !== 'reconciliation-required')
        continue;
      const result = await this.continuity.reconcile(current, session);
      const attempts =
        (existing.find((r) => r.effectIdentity.endsWith(`|${session.idempotencyKey}`))?.attempts ??
          0) + 1;
      // A reconciliation never changes visit state: it records the provider's
      // outcome for the exact effect identity and nothing else.
      current = await this.recordReconciliationOnly(
        current,
        session.generation,
        result,
        attempts,
        actorRef,
        session,
      );
      if (result === 'not-landed-yet') {
        await this.openWorkItem(
          current,
          'media-reconciliation',
          `generation:${session.generation}`,
          `recon:${session.generation}:${attempts}`,
        );
      }
      results.push({ generation: session.generation, result });
    }
    return results;
  }

  private async recordReconciliationOnly(
    visit: TelehealthVisit,
    generation: number,
    result: 'landed' | 'not-landed-yet',
    attempts: number,
    actorRef: string,
    session: Parameters<typeof reconciliationFor>[0],
  ): Promise<TelehealthVisit> {
    return this.deps.store.mutateVisit(
      visit.tenantId,
      visit.visitId,
      visit.version,
      async (current, tx) => {
        if (result === 'landed') {
          await tx.updateMediaSessionState(visit.tenantId, visit.visitId, generation, {
            state: 'active',
            providerSessionRef: session.providerSessionRef,
            providerReceiptRef: session.providerReceiptRef,
          });
        }
        await tx.upsertReconciliation(
          reconciliationFor(
            session,
            result === 'landed' ? 'resolved-landed' : 'still-unknown',
            attempts,
            null,
          ),
        );
        await tx.appendTransition({
          tenantId: visit.tenantId,
          visitId: visit.visitId,
          sequence: current.version + 1,
          fromState: current.state,
          toState: current.state,
          cause: `media-reconciled-${result}`,
          actorRef,
          decisionId: null,
          evidenceRefs: [`generation:${generation}`],
          occurredAt: this.deps.clock.now(),
          synthetic: true,
        });
        return { ...current, version: current.version + 1 };
      },
    );
  }
}

// --- gated surface ---------------------------------------------------------------------------

export interface GatedMediaInput {
  readonly tenantId: string;
  readonly visitId: string;
  readonly idempotencyKey: string;
  readonly authorityEpoch: number;
  readonly capabilityVersion: number;
  readonly actorRef: string;
}

/**
 * Every path that creates/joins a media session or resumes standard care.
 * Constructed only by the capability-checked command handlers.
 */
export class GatedTelehealthActions {
  public constructor(
    private readonly workflow: VisitWorkflow,
    private readonly opener: MediaSessionOpener,
    private readonly deps: Pick<VisitWorkflowDeps, 'store' | 'location' | 'clock'>,
  ) {}

  private async authorize(visit: TelehealthVisit): Promise<VisitDecision> {
    const decision = visit.latestDecisionId
      ? await this.deps.store.loadDecision(visit.tenantId, visit.latestDecisionId)
      : null;
    if (decision === null)
      throw new TelehealthError('DECISION_NOT_PERMITTED', 'no decision on the visit');
    const facts: readonly LocationFact[] = await this.deps.location.listLocationFacts(
      visit.tenantId,
      visit.visitId,
    );
    assertDecisionAuthorizesStandardCare(decision, visit, this.deps.clock.now(), facts);
    return decision;
  }

  /**
   * Durable intent (committed) -> rail call -> receipt mapping. An exact
   * replay of the same key replays the intent and re-reads the provider's
   * recorded outcome; nothing is blindly resent.
   */
  private async openMedia(
    visit: TelehealthVisit,
    input: GatedMediaInput,
    operation: 'create-session' | 'join-session',
    liveState: VisitState,
    patch: TransitionSpec['patch'],
  ): Promise<TelehealthVisit> {
    assertIdempotencyKey(input.idempotencyKey);
    const decision = await this.authorize(visit);
    const sessions = await this.deps.store.listMediaSessions(visit.tenantId, visit.visitId);
    const replay = sessions.find((s) => s.idempotencyKey === input.idempotencyKey);
    const generation = replay?.generation ?? visit.mediaGeneration + 1;
    const { session, effect } = this.opener.intentFor({
      visit,
      generation,
      operation,
      idempotencyKey: input.idempotencyKey,
      authorityEpoch: input.authorityEpoch,
      capabilityVersion: input.capabilityVersion,
      actionAt: replay?.requestedAt ?? this.deps.clock.now(),
    });
    let current = visit;
    if (replay === undefined) {
      current = await this.deps.store.mutateVisit(
        visit.tenantId,
        visit.visitId,
        visit.version,
        async (v, tx) => {
          await tx.recordMediaIntent(session);
          await tx.appendTransition({
            tenantId: v.tenantId,
            visitId: v.visitId,
            sequence: v.version + 1,
            fromState: v.state,
            toState: v.state,
            cause: `media-intent-${operation}`,
            actorRef: input.actorRef,
            decisionId: decision.decisionId,
            evidenceRefs: [`generation:${generation}`],
            occurredAt: this.deps.clock.now(),
            synthetic: true,
          });
          return { ...v, version: v.version + 1 };
        },
      );
      await this.workflow.emitEvent(current, 'telehealth.media-session-requested.v1', {
        generation,
        operation,
      });
    } else if (replay.inputHash !== session.inputHash) {
      throw new TelehealthError(
        'IDEMPOTENCY_CONFLICT',
        'same idempotency key with a changed media request',
      );
    } else if (replay.state === 'active') {
      if (
        current.mediaGeneration === generation &&
        standardCareLiveStates.includes(current.state)
      ) {
        return current;
      }
      // The session is already recorded active (a clean receipt or a protective
      // reconciliation proved it landed): enter care on it with NO rail call.
      return this.workflow.transition(current, {
        to: liveState,
        cause: `media-${operation}-reconciled-active`,
        actorRef: input.actorRef,
        evidenceRefs: [
          replay.providerReceiptRef ?? `generation:${generation}`,
          decision.decisionId,
        ],
        patch: {
          ...patch,
          mediaGeneration: generation,
          modality: 'video',
          legStartedAt: this.deps.clock.now(),
        },
        event: {
          type: 'telehealth.media-session-state-changed.v1',
          payload: { generation, state: 'active' },
        },
      });
    }
    const outcome = await this.opener.dispatch(session, effect);
    if (outcome.status === 'active') {
      return this.workflow.transition(current, {
        to: liveState,
        cause: `media-${operation}-active`,
        actorRef: input.actorRef,
        evidenceRefs: [outcome.receipt.providerReceiptRef ?? 'none', decision.decisionId],
        patch: {
          ...patch,
          mediaGeneration: generation,
          modality: 'video',
          legStartedAt: this.deps.clock.now(),
        },
        inTx: (tx) =>
          tx.updateMediaSessionState(visit.tenantId, visit.visitId, generation, {
            state: 'active',
            providerSessionRef: outcome.session.providerSessionRef,
            providerReceiptRef: outcome.session.providerReceiptRef,
          }),
        event: {
          type: 'telehealth.media-session-state-changed.v1',
          payload: { generation, state: 'active' },
        },
      });
    }
    await this.deps.store.mutateVisit(
      current.tenantId,
      current.visitId,
      current.version,
      async (v, tx) => {
        await tx.updateMediaSessionState(v.tenantId, v.visitId, generation, {
          state: outcome.status === 'rejected' ? 'rejected' : 'reconciliation-required',
          providerSessionRef: null,
          providerReceiptRef: null,
        });
        if (outcome.status === 'reconciliation-required') {
          await tx.upsertReconciliation(reconciliationFor(outcome.session, 'open', 1, null));
        }
        await tx.appendTransition({
          tenantId: v.tenantId,
          visitId: v.visitId,
          sequence: v.version + 1,
          fromState: v.state,
          toState: v.state,
          cause: `media-${operation}-${outcome.status}`,
          actorRef: input.actorRef,
          decisionId: decision.decisionId,
          evidenceRefs: [`generation:${generation}`],
          occurredAt: this.deps.clock.now(),
          synthetic: true,
        });
        return { ...v, version: v.version + 1 };
      },
    );
    const after = await this.workflow.load(current.tenantId, current.visitId);
    await this.workflow.emitAudit(
      after,
      `media-${operation}-${outcome.status}`,
      'deny',
      [`generation:${generation}`],
      decision,
    );
    if (outcome.status === 'reconciliation-required') {
      await this.workflow.openWorkItem(
        after,
        'media-reconciliation',
        `generation:${generation}`,
        `open:${generation}`,
      );
    }
    throw new TelehealthError(
      outcome.status === 'rejected' ? 'DECISION_NOT_PERMITTED' : 'RECEIPT_MISMATCH',
      `media ${operation} ${outcome.status}${outcome.status === 'reconciliation-required' ? `: ${outcome.reason}` : ''}`,
    );
  }

  /**
   * Exact-replay short-circuit, checked BEFORE any state guard: a request whose
   * key already applied to the live current generation is a no-op; the same
   * key with a changed input is refused outright.
   */
  private async replayOutcome(
    visit: TelehealthVisit,
    input: GatedMediaInput,
    operation: 'create-session' | 'join-session',
  ): Promise<TelehealthVisit | undefined> {
    const sessions = await this.deps.store.listMediaSessions(visit.tenantId, visit.visitId);
    const replay = sessions.find((s) => s.idempotencyKey === input.idempotencyKey);
    if (replay === undefined) return undefined;
    const { session } = this.opener.intentFor({
      visit,
      generation: replay.generation,
      operation,
      idempotencyKey: input.idempotencyKey,
      authorityEpoch: input.authorityEpoch,
      capabilityVersion: input.capabilityVersion,
      actionAt: replay.requestedAt,
    });
    if (session.inputHash !== replay.inputHash) {
      throw new TelehealthError(
        'IDEMPOTENCY_CONFLICT',
        'same idempotency key with a changed media request',
      );
    }
    if (
      replay.state === 'active' &&
      replay.generation === visit.mediaGeneration &&
      standardCareLiveStates.includes(visit.state)
    ) {
      return visit;
    }
    return undefined;
  }

  /** Start standard care on video: media generation 1 on the existing visit. */
  public async startVideo(
    input: GatedMediaInput & { readonly patientAgreementRef: string },
  ): Promise<TelehealthVisit> {
    const visit = await this.workflow.load(input.tenantId, input.visitId);
    const replayed = await this.replayOutcome(visit, input, 'create-session');
    if (replayed !== undefined) return replayed;
    if (visit.state !== 'ready')
      throw new TelehealthError('INVALID_TRANSITION', `start needs ready, not ${visit.state}`);
    return this.openMedia(visit, input, 'create-session', 'in-progress-video', {
      legAgreementRef: input.patientAgreementRef,
      legApprovalRef: null,
      legContactRef: null,
    });
  }

  /** TELE-013 AC4: rejoin is a NEW media generation on the SAME visit. */
  public async rejoinVideo(
    input: GatedMediaInput & {
      readonly patientAgreementRef: string;
      readonly bothPartiesAvailableRef: string;
    },
  ): Promise<TelehealthVisit> {
    assertRef(input.bothPartiesAvailableRef, 'bothPartiesAvailableRef');
    const visit = await this.workflow.load(input.tenantId, input.visitId);
    const replayed = await this.replayOutcome(visit, input, 'join-session');
    if (replayed !== undefined) return replayed;
    if (visit.state !== 'paused-media-failure' && visit.state !== 'in-progress-phone') {
      throw new TelehealthError('INVALID_TRANSITION', `rejoin not valid in ${visit.state}`);
    }
    const closing =
      visit.state === 'in-progress-phone'
        ? this.workflow.closeLeg(visit, 'switched-to-video')
        : null;
    const outcome = await this.openMedia(visit, input, 'join-session', 'in-progress-video', {
      legAgreementRef: input.patientAgreementRef,
      legApprovalRef: null,
      legContactRef: null,
    });
    if (closing !== null) {
      await this.deps.store.mutateVisit(
        outcome.tenantId,
        outcome.visitId,
        outcome.version,
        async (v, tx) => {
          await tx.appendModalityLeg(closing);
          await tx.appendTransition({
            tenantId: v.tenantId,
            visitId: v.visitId,
            sequence: v.version + 1,
            fromState: v.state,
            toState: v.state,
            cause: 'phone-leg-closed',
            actorRef: input.actorRef,
            decisionId: null,
            evidenceRefs: [closing.legId],
            occurredAt: this.deps.clock.now(),
            synthetic: true,
          });
          return { ...v, version: v.version + 1 };
        },
      );
      await this.workflow.emitEvent(outcome, 'telehealth.modality-changed.v1', {
        from: 'phone',
        to: 'video',
      });
      return this.workflow.load(outcome.tenantId, outcome.visitId);
    }
    return outcome;
  }

  /**
   * Phone fallback resumes care on the same visit (TELE-002 AC2, TELE-013
   * AC3/EX3): verified endpoint, patient agreement, clinician approval when
   * required, and the CURRENT permitted decision — a phone connection alone
   * never starts clinical care.
   */
  public async resumeOnPhone(
    input: Omit<GatedMediaInput, 'idempotencyKey' | 'authorityEpoch' | 'capabilityVersion'> & {
      readonly patientAgreementRef: string;
      readonly clinicianApprovalRef: string | null;
      readonly contactRef: string;
    },
  ): Promise<TelehealthVisit> {
    assertRef(input.patientAgreementRef, 'patientAgreementRef');
    assertRef(input.contactRef, 'contactRef');
    const visit = await this.workflow.load(input.tenantId, input.visitId);
    if (!['ready', 'paused-media-failure', 'in-progress-video'].includes(visit.state)) {
      throw new TelehealthError('INVALID_TRANSITION', `phone resume not valid in ${visit.state}`);
    }
    const decision = await this.authorize(visit);
    const closing =
      visit.state === 'in-progress-video'
        ? this.workflow.closeLeg(visit, 'switched-to-phone')
        : null;
    const next = await this.workflow.transition(visit, {
      to: 'in-progress-phone',
      cause: 'resumed-on-phone',
      actorRef: input.actorRef,
      evidenceRefs: [
        input.patientAgreementRef,
        input.contactRef,
        decision.decisionId,
        ...(input.clinicianApprovalRef ? [input.clinicianApprovalRef] : []),
      ],
      patch: {
        modality: 'phone',
        legStartedAt: this.deps.clock.now(),
        legAgreementRef: input.patientAgreementRef,
        legApprovalRef: input.clinicianApprovalRef,
        legContactRef: input.contactRef,
      },
      ...(closing !== null ? { inTx: (tx) => tx.appendModalityLeg(closing) } : {}),
      event: {
        type: 'telehealth.modality-changed.v1',
        payload: { to: 'phone', contactRef: input.contactRef },
      },
    });
    return next;
  }

  /**
   * TELE-003 AC2: resume after a reported move only on a fresh permitted
   * decision for the new location plus the clinician's continuation receipt.
   */
  public async resumeAfterLocationChange(
    input: GatedMediaInput & {
      readonly clinicianContinuationRef: string;
      readonly patientAgreementRef: string;
    },
  ): Promise<TelehealthVisit> {
    assertRef(input.clinicianContinuationRef, 'clinicianContinuationRef');
    const visit = await this.workflow.load(input.tenantId, input.visitId);
    if (visit.state !== 'paused-location-change') {
      throw new TelehealthError(
        'INVALID_TRANSITION',
        `resume after move needs paused-location-change, not ${visit.state}`,
      );
    }
    const decision = await this.authorize(visit);
    if (decision.trigger !== 'location-change') {
      throw new TelehealthError(
        'DECISION_NOT_PERMITTED',
        'resumption needs a decision for the reported location',
      );
    }
    const sessions = await this.deps.store.listMediaSessions(visit.tenantId, visit.visitId);
    const liveVideo = sessions.find(
      (s) => s.generation === visit.mediaGeneration && s.state === 'active',
    );
    if (visit.modality === 'video' && liveVideo === undefined) {
      return this.openMedia(visit, input, 'join-session', 'in-progress-video', {
        legAgreementRef: input.patientAgreementRef,
        legApprovalRef: input.clinicianContinuationRef,
        legContactRef: null,
      });
    }
    return this.workflow.transition(visit, {
      to: visit.modality === 'phone' ? 'in-progress-phone' : 'in-progress-video',
      cause: 'resumed-after-location-change',
      actorRef: input.actorRef,
      evidenceRefs: [input.clinicianContinuationRef, decision.decisionId],
      patch: {
        legStartedAt: this.deps.clock.now(),
        legAgreementRef: input.patientAgreementRef,
        legApprovalRef: input.clinicianContinuationRef,
      },
    });
  }
}
