/**
 * Location + licensure standard-care gate (prep sections 4.2, 4.4, 6.1-6.2).
 *
 * Composition, never emulation: patient state selection and the strictest-law
 * resolution are the real WP-011 functions (`locationDivergence`,
 * `resolutionBasisFromFacts`, `resolveJurisdiction`, `jurisdictionPacksV1`).
 * This module adds only what WP-011 does not decide: which captured facts are
 * admissible evidence for this visit, whether the provider actually holds
 * authority in the patient-presence state for this service, whether consent
 * and policy interpretation are current, and the hashed decision snapshot.
 *
 * Every failure mode is a hard block — no warning can become permission.
 */
import {
  assertLocationFactWellFormed,
  jurisdictionPacksV1,
  resolutionBasisFromFacts,
  resolveJurisdiction,
  type JurisdictionResolution,
  type LocationFact,
} from '@practicehub/platform-core';

import {
  LOCATION_JURISDICTION_PORT_V1,
  type LocationJurisdictionPortV1,
  type PolicyInterpretationEvidenceV1,
  type PolicyInterpretationPortV1,
  type ProviderLicensureEvidenceV1,
  type ProviderLicensurePortV1,
  type TelehealthConsentEvidenceV1,
  type TelehealthConsentPortV1,
} from './ports.js';
import {
  canonicalHash,
  instantMs,
  TelehealthError,
  type ConsentEvidenceRef,
  type DecisionTrigger,
  type LicensureEvidenceRef,
  type RejectedLocationEvidence,
  type StandardCareDecision,
  type TelehealthVisit,
  type VisitDecision,
} from './types.js';

// --- Location evidence admissibility ---------------------------------------

/** A patient or clinician statement of current physical presence. */
export const authoritativeLocationSources = [
  'patient-attestation',
  'verbal-confirmation',
  'phone-confirmation',
] as const;
/** Signals that may corroborate or contradict, but never establish, presence. */
export const corroboratingLocationSources = ['device-geolocation', 'network-signal'] as const;
/** REQ-TELE-001 EX6: never sufficient to establish physical location. */
export const inferentialLocationSources = [
  'home-address',
  'billing-address',
  'phone-number',
  'ip-address',
] as const;

type Authoritative = (typeof authoritativeLocationSources)[number];
type Corroborating = (typeof corroboratingLocationSources)[number];

const isAuthoritative = (source: string): source is Authoritative =>
  (authoritativeLocationSources as readonly string[]).includes(source);
const isCorroborating = (source: string): source is Corroborating =>
  (corroboratingLocationSources as readonly string[]).includes(source);
const isInferential = (source: string): boolean =>
  (inferentialLocationSources as readonly string[]).includes(source);

export interface ScreenedLocationEvidence {
  readonly accepted: readonly LocationFact[];
  readonly corroborating: readonly LocationFact[];
  readonly rejected: readonly RejectedLocationEvidence[];
}

/**
 * Admissibility screen (prep 4.2): wrong tenant, wrong context, future-dated
 * (relative to trusted actionAt), malformed, inferential or conflicting
 * duplicate captures are retained as rejected evidence and never govern.
 */
export function screenLocationFacts(input: {
  readonly tenantId: string;
  readonly visitId: string;
  readonly actionAt: string;
  readonly facts: readonly LocationFact[];
}): ScreenedLocationEvidence {
  const actionMs = instantMs(input.actionAt, 'actionAt');
  const accepted: LocationFact[] = [];
  const corroborating: LocationFact[] = [];
  const rejected: RejectedLocationEvidence[] = [];
  const seen = new Map<string, string>();
  for (const fact of input.facts) {
    try {
      assertLocationFactWellFormed(fact);
    } catch {
      rejected.push({ captureId: String(fact.captureId), reason: 'malformed' });
      continue;
    }
    if (fact.tenantId !== input.tenantId) {
      rejected.push({ captureId: fact.captureId, reason: 'wrong-tenant' });
      continue;
    }
    if (fact.contextRef !== input.visitId) {
      rejected.push({ captureId: fact.captureId, reason: 'wrong-context' });
      continue;
    }
    if (Date.parse(fact.capturedAt) > actionMs) {
      rejected.push({ captureId: fact.captureId, reason: 'future-dated' });
      continue;
    }
    const fingerprint = canonicalHash(fact);
    const prior = seen.get(fact.captureId);
    if (prior !== undefined) {
      if (prior !== fingerprint) {
        rejected.push({ captureId: fact.captureId, reason: 'duplicate-capture-conflict' });
      }
      continue;
    }
    seen.set(fact.captureId, fingerprint);
    if (isInferential(fact.source)) {
      rejected.push({ captureId: fact.captureId, reason: 'inferential-source' });
    } else if (isCorroborating(fact.source)) {
      corroborating.push(fact);
    } else if (isAuthoritative(fact.source)) {
      accepted.push(fact);
    } else {
      rejected.push({ captureId: fact.captureId, reason: 'malformed' });
    }
  }
  // A captureId accepted once and later seen with different bytes is itself
  // untrustworthy: drop the accepted copy too (no input-order dependence).
  const conflicted = new Set(
    rejected.filter((r) => r.reason === 'duplicate-capture-conflict').map((r) => r.captureId),
  );
  return {
    accepted: accepted.filter((fact) => !conflicted.has(fact.captureId)),
    corroborating: corroborating.filter((fact) => !conflicted.has(fact.captureId)),
    rejected,
  };
}

export type LocationSelection =
  | {
      readonly status: 'resolved';
      readonly governing: LocationFact;
      readonly booking: LocationFact | null;
      readonly diverged: boolean;
    }
  | {
      readonly status: 'unknown' | 'conflict';
      readonly reason: string;
      readonly booking: LocationFact | null;
    };

const latestAt = (facts: readonly LocationFact[]): number =>
  Math.max(...facts.map((fact) => Date.parse(fact.capturedAt)));

/**
 * Deterministic governing-fact selection. At booking the latest authoritative
 * booking fact governs; at every later trigger only a visit-start fact may
 * govern (a booking fact never silently carries over: TELE-001 EX2, TELE-004
 * EX2, TELE-007 EX4). Equal-timestamp disagreement and a later disagreeing
 * corroborating signal are conflicts (TELE-007 EX3), never resolved in the
 * patient's favor and never by input order.
 */
export function selectGoverningLocation(
  stage: 'booking' | 'visit-start',
  screened: ScreenedLocationEvidence,
): LocationSelection {
  const bookingFacts = screened.accepted.filter((fact) => fact.stage === 'booking');
  const booking =
    bookingFacts.length === 0
      ? null
      : (pickUniqueLatest(bookingFacts) ?? bookingFacts[bookingFacts.length - 1] ?? null);
  const pool =
    stage === 'booking' ? bookingFacts : screened.accepted.filter((f) => f.stage === 'visit-start');
  if (pool.length === 0) {
    return {
      status: 'unknown',
      reason: stage === 'booking' ? 'no-booking-location' : 'no-visit-start-confirmation',
      booking,
    };
  }
  const latest = latestAt(pool);
  const tied = pool.filter((fact) => Date.parse(fact.capturedAt) === latest);
  const states = new Set(tied.map((fact) => fact.stateCode));
  if (states.size > 1) {
    return { status: 'conflict', reason: 'equal-time-location-conflict', booking };
  }
  const governing = [...tied].sort((a, b) => (a.captureId < b.captureId ? -1 : 1))[0];
  if (governing === undefined) {
    return { status: 'unknown', reason: 'no-governing-fact', booking };
  }
  if (governing.stateCode === null) {
    return { status: 'unknown', reason: 'patient-state-unknown', booking };
  }
  const contradicting = screened.corroborating.filter(
    (fact) =>
      fact.stage === governing.stage &&
      Date.parse(fact.capturedAt) >= latest &&
      fact.stateCode !== governing.stateCode,
  );
  if (contradicting.length > 0) {
    return { status: 'conflict', reason: 'corroboration-conflicts-with-attestation', booking };
  }
  return {
    status: 'resolved',
    governing,
    booking,
    diverged: booking !== null && booking.stateCode !== governing.stateCode,
  };
}

function pickUniqueLatest(facts: readonly LocationFact[]): LocationFact | undefined {
  const latest = latestAt(facts);
  return [...facts]
    .filter((fact) => Date.parse(fact.capturedAt) === latest)
    .sort((a, b) => (a.captureId < b.captureId ? -1 : 1))[0];
}

// --- Policy calendar date ----------------------------------------------------

/**
 * Frozen per-jurisdiction policy time zone (prep 4.1): calendar rule-pack
 * selection uses the jurisdiction-local date of the trusted actionAt. Unknown
 * or unpacked states fall back to UTC — they block regardless.
 */
export const jurisdictionPolicyTimeZones: Readonly<Record<string, string>> = {
  NV: 'America/Los_Angeles',
  FL: 'America/New_York',
  IL: 'America/Chicago',
  MN: 'America/Chicago',
};

export function policyAsOfDateFor(stateCode: string | null, actionAt: string): string {
  const zone = (stateCode === null ? undefined : jurisdictionPolicyTimeZones[stateCode]) ?? 'UTC';
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(instantMs(actionAt, 'actionAt')));
}

// --- Real WP-011 binding -------------------------------------------------------

/** The forwarded WP-011 capture API (FWD-LOC-011-TELEHEALTH-CAPTURE-API). */
export interface Wp011LocationCaptureApi {
  append(fact: LocationFact): Promise<{ readonly captureId: string }>;
  list(tenantId: string, contextRef: string): Promise<readonly LocationFact[]>;
}

/**
 * Production port: resolution delegates to WP-011 exactly; capture append/list
 * delegate to the WP-011-owned API. Telehealth holds no platform_core grant.
 */
export class Wp011LocationJurisdictionPort implements LocationJurisdictionPortV1 {
  public readonly contractId = LOCATION_JURISDICTION_PORT_V1;

  public constructor(private readonly capture: Wp011LocationCaptureApi) {}

  public appendLocationFact(fact: LocationFact): Promise<{ readonly captureId: string }> {
    return this.capture.append(fact);
  }

  public listLocationFacts(tenantId: string, contextRef: string): Promise<readonly LocationFact[]> {
    return this.capture.list(tenantId, contextRef);
  }

  public resolveTelehealthLicensure(input: {
    readonly providerState: string | null;
    readonly facts: readonly LocationFact[];
    readonly policyAsOfDate: string;
  }): JurisdictionResolution {
    return resolveWithWp011(input.providerState, input.facts, input.policyAsOfDate);
  }
}

/** The exact WP-011 composition every binding (real or recording) must use. */
export function resolveWithWp011(
  providerState: string | null,
  facts: readonly LocationFact[],
  policyAsOfDate: string,
): JurisdictionResolution {
  return resolveJurisdiction(
    jurisdictionPacksV1,
    resolutionBasisFromFacts(providerState, facts),
    'telehealth-licensure',
    policyAsOfDate,
  );
}

// --- Evidence validation -------------------------------------------------------

function licensureProblems(
  evidence: ProviderLicensureEvidenceV1,
  expect: {
    readonly tenantId: string;
    readonly providerId: string;
    readonly jurisdiction: string;
    readonly queryHash: string;
    readonly actionAt: string;
  },
): readonly string[] {
  const problems: string[] = [];
  if (evidence.tenantId !== expect.tenantId) problems.push('licensure-wrong-tenant');
  if (evidence.providerId !== expect.providerId) problems.push('licensure-wrong-provider');
  // A provider's home/base state is never proof of authority elsewhere (prep 4.4).
  if (evidence.jurisdiction !== expect.jurisdiction) problems.push('licensure-wrong-jurisdiction');
  if (evidence.queryHash !== expect.queryHash) problems.push('licensure-query-hash-mismatch');
  if (evidence.synthetic !== true) problems.push('licensure-not-synthetic');
  const action = instantMs(expect.actionAt, 'actionAt');
  // An unparseable instant must block: NaN comparisons are false, so test for it first.
  const licensureObserved = Date.parse(evidence.observedAt);
  if (Number.isNaN(licensureObserved)) problems.push('licensure-observed-invalid');
  else if (licensureObserved > action) problems.push('licensure-observed-in-future');
  if (!(Date.parse(evidence.validThrough) > action)) problems.push('licensure-evidence-stale');
  return problems;
}

type LicensureOutcome =
  | { readonly outcome: 'ok'; readonly ref: LicensureEvidenceRef; readonly validThrough: string }
  | {
      readonly outcome: Exclude<StandardCareDecision, 'permitted'>;
      readonly reasons: readonly string[];
      readonly ref: LicensureEvidenceRef | null;
    };

function judgeLicensure(
  evidence: ProviderLicensureEvidenceV1 | 'missing' | 'ambiguous',
  context: {
    readonly tenantId: string;
    readonly providerId: string;
    readonly jurisdiction: string;
    readonly serviceId: string;
    readonly prescribingRequested: boolean;
    readonly queryHash: string;
    readonly actionAt: string;
  },
): LicensureOutcome {
  if (evidence === 'missing' || evidence === 'ambiguous') {
    return {
      outcome: 'blocked-license-missing',
      reasons: [`licensure-${evidence}`],
      ref: null,
    };
  }
  const ref: LicensureEvidenceRef = {
    providerId: evidence.providerId,
    jurisdiction: evidence.jurisdiction,
    credentialKind: evidence.credentialKind,
    evidenceRef: evidence.evidenceRef,
    receiptRef: evidence.receiptRef,
    sourceVersion: evidence.sourceVersion,
    effectiveAt: evidence.effectiveAt,
    expiresAt: evidence.expiresAt,
  };
  const integrity = licensureProblems(evidence, context);
  if (integrity.length > 0) {
    return { outcome: 'blocked-license-missing', reasons: integrity, ref };
  }
  const action = instantMs(context.actionAt, 'actionAt');
  // Inclusive start, exclusive expiry: effectiveAt <= actionAt < expiresAt.
  if (evidence.status === 'expired' || !(action < Date.parse(evidence.expiresAt))) {
    return { outcome: 'blocked-license-expired', reasons: ['licensure-expired'], ref };
  }
  if (evidence.status !== 'active') {
    return {
      outcome: 'blocked-license-missing',
      reasons: [`licensure-status-${evidence.status}`],
      ref,
    };
  }
  if (!(Date.parse(evidence.effectiveAt) <= action)) {
    return { outcome: 'blocked-license-missing', reasons: ['licensure-not-yet-effective'], ref };
  }
  if (!evidence.serviceIds.includes(context.serviceId)) {
    return { outcome: 'blocked-service-restriction', reasons: ['service-not-authorized'], ref };
  }
  if (context.prescribingRequested && !evidence.prescribingAllowed) {
    return {
      outcome: 'blocked-prescribing-restriction',
      reasons: ['prescribing-not-authorized'],
      ref,
    };
  }
  return {
    outcome: 'ok',
    ref,
    validThrough:
      Date.parse(evidence.validThrough) < Date.parse(evidence.expiresAt)
        ? evidence.validThrough
        : evidence.expiresAt,
  };
}

function consentProblems(
  evidence: TelehealthConsentEvidenceV1,
  expect: {
    readonly tenantId: string;
    readonly patientId: string;
    readonly visitId: string;
    readonly appointmentId: string;
    readonly jurisdiction: string;
    readonly queryHash: string;
    readonly actionAt: string;
  },
): readonly string[] {
  const problems: string[] = [];
  if (evidence.tenantId !== expect.tenantId) problems.push('consent-wrong-tenant');
  if (evidence.patientId !== expect.patientId) problems.push('consent-wrong-patient');
  if (evidence.visitId !== expect.visitId) problems.push('consent-wrong-visit');
  if (evidence.appointmentId !== expect.appointmentId) problems.push('consent-wrong-appointment');
  if (evidence.queryHash !== expect.queryHash) problems.push('consent-query-hash-mismatch');
  if (evidence.synthetic !== true) problems.push('consent-not-synthetic');
  const action = instantMs(expect.actionAt, 'actionAt');
  const consentObserved = Date.parse(evidence.observedAt);
  if (Number.isNaN(consentObserved)) problems.push('consent-observed-invalid');
  else if (consentObserved > action) problems.push('consent-observed-in-future');
  if (!(Date.parse(evidence.validThrough) > action)) problems.push('consent-evidence-stale');
  if (evidence.status !== 'accepted') problems.push(`consent-${evidence.status}`);
  // TELE-011 AC3 / EX2: consent is validated against the ACTUAL visit-start state.
  if (evidence.jurisdiction !== expect.jurisdiction) problems.push('consent-wrong-state');
  // TELE-011 EX3: a superseded form version is stale, never still valid.
  if (evidence.formVersion !== evidence.currentFormVersion) problems.push('consent-form-outdated');
  // Written as not (captured <= action) so an unparseable capture time also blocks.
  if (evidence.capturedAt === null || !(Date.parse(evidence.capturedAt) <= action)) {
    problems.push('consent-capture-time-invalid');
  }
  return problems;
}

function interpretationProblems(
  evidence: PolicyInterpretationEvidenceV1 | 'none',
  expect: {
    readonly tenantId: string;
    readonly jurisdiction: string;
    readonly packVersion: number;
    readonly queryHash: string;
    readonly actionAt: string;
  },
): readonly string[] {
  if (evidence === 'none') return [`policy-interpretation-missing-${expect.jurisdiction}`];
  const problems: string[] = [];
  if (evidence.tenantId !== expect.tenantId) problems.push('interpretation-wrong-tenant');
  if (evidence.jurisdiction !== expect.jurisdiction) problems.push('interpretation-wrong-state');
  if (evidence.packVersion !== expect.packVersion) problems.push('interpretation-wrong-version');
  if (evidence.topic !== 'telehealth-licensure') problems.push('interpretation-wrong-topic');
  if (evidence.queryHash !== expect.queryHash) problems.push('interpretation-query-mismatch');
  if (evidence.status !== 'approved') problems.push('interpretation-withdrawn');
  if (evidence.approverRole !== 'compliance') problems.push('interpretation-wrong-approver');
  if (evidence.synthetic !== true) problems.push('interpretation-not-synthetic');
  const action = instantMs(expect.actionAt, 'actionAt');
  if (!(Date.parse(evidence.effectiveAt) <= action)) problems.push('interpretation-not-effective');
  if (!(Date.parse(evidence.validThrough) > action)) problems.push('interpretation-stale');
  return problems;
}

// --- The gate ----------------------------------------------------------------------

/**
 * Evidence correction (prep 6.2): the ONLY override that can change a decision.
 * It attaches new, independently verifiable licensure evidence; the complete
 * decision then reruns and that evidence must pass every check the roster
 * evidence would. Anything else labelled an override cannot reach this gate.
 */
export interface EvidenceCorrection {
  readonly overrideId: string;
  readonly kind: 'evidence-correction';
  readonly approverRef: string;
  readonly approverRole: 'manager' | 'compliance';
  readonly reasonRef: string;
  readonly correctedLicensure: ProviderLicensureEvidenceV1;
}

export interface LocationLicensurePorts {
  readonly location: LocationJurisdictionPortV1;
  readonly licensure: ProviderLicensurePortV1;
  readonly consent: TelehealthConsentPortV1;
  /**
   * Read-only and absent by default (assignment repair-2 condition 4): with no
   * bound interpretation port every draft-pack decision is
   * `blocked-policy-unresolved`, so no production permission path exists until
   * FWD-POL-011-TELEHEALTH-INTERPRETATION is discharged or packs are signed.
   */
  readonly policy?: PolicyInterpretationPortV1;
}

export interface GateContext {
  readonly visit: Pick<
    TelehealthVisit,
    | 'tenantId'
    | 'patientId'
    | 'visitId'
    | 'appointmentId'
    | 'providerId'
    | 'providerState'
    | 'serviceId'
    | 'prescribingRequested'
  >;
  readonly trigger: DecisionTrigger;
  /** Trusted server/database instant; client clocks are evidence only. */
  readonly actionAt: string;
  readonly decisionId: string;
  readonly correction?: EvidenceCorrection;
}

const blockPrecedence: readonly StandardCareDecision[] = [
  'blocked-location-unknown',
  'blocked-location-conflict',
  'blocked-policy-unresolved',
  'blocked-license-missing',
  'blocked-license-expired',
  'blocked-service-restriction',
  'blocked-prescribing-restriction',
  'blocked-consent',
];

export class LocationLicensureGate {
  public constructor(private readonly ports: LocationLicensurePorts) {}

  /**
   * Full standard-care evaluation (prep 6.1 steps 1-7). Returns an immutable,
   * hashed decision; `permitted` only when location is verified and resolved,
   * policy is signed or interpreted, licensure/registration/compact evidence is
   * active for the service (and prescribing when requested), and consent is
   * current for the actual state. Capability is checked separately by the
   * gated command — this decision never grants media authority by itself.
   */
  public async evaluate(context: GateContext): Promise<VisitDecision> {
    const { visit, actionAt } = context;
    if (context.correction !== undefined) assertEvidenceCorrection(context.correction);
    const facts = await this.ports.location.listLocationFacts(visit.tenantId, visit.visitId);
    const screened = screenLocationFacts({
      tenantId: visit.tenantId,
      visitId: visit.visitId,
      actionAt,
      facts,
    });
    const stage = context.trigger === 'booking' ? 'booking' : 'visit-start';
    const selection = selectGoverningLocation(stage, screened);
    const blocks = new Map<StandardCareDecision, string[]>();
    const block = (outcome: StandardCareDecision, reason: string): void => {
      blocks.set(outcome, [...(blocks.get(outcome) ?? []), reason]);
    };

    const patientState = selection.status === 'resolved' ? selection.governing.stateCode : null;
    const bookingState = selection.booking?.stateCode ?? null;
    if (selection.status === 'unknown') block('blocked-location-unknown', selection.reason);
    if (selection.status === 'conflict') block('blocked-location-conflict', selection.reason);

    const policyAsOfDate = policyAsOfDateFor(patientState, actionAt);
    const governingFacts =
      selection.status === 'resolved'
        ? [...(selection.booking ? [selection.booking] : []), selection.governing]
        : [];
    const currentResolution = this.ports.location.resolveTelehealthLicensure({
      providerState: visit.providerState,
      facts: governingFacts,
      policyAsOfDate,
    });
    if (selection.status === 'resolved') {
      // Verify the real WP-011 selection agrees with ours (never assumed).
      const basis = resolutionBasisFromFacts(visit.providerState, governingFacts);
      if (basis.patientState !== patientState) {
        throw new TelehealthError(
          'EVIDENCE_REJECTED',
          `WP-011 basis ${String(basis.patientState)} disagrees with governing ${String(patientState)}`,
        );
      }
    }
    // TELE-007 AC3: booking-state policy retained as comparison evidence; the
    // stricter union of both states' obligations controls.
    const bookingResolution =
      selection.status === 'resolved' && selection.diverged && selection.booking
        ? this.ports.location.resolveTelehealthLicensure({
            providerState: visit.providerState,
            facts: [selection.booking],
            policyAsOfDate: policyAsOfDateFor(bookingState, actionAt),
          })
        : null;
    const combinedObligations = [
      ...new Set([...currentResolution.obligations, ...(bookingResolution?.obligations ?? [])]),
    ].sort();

    // Only a RESOLVED location can be unpacked/defaulted policy; an unknown or
    // conflicting location is already blocked for that precise reason, and a
    // defaults side effect must never mask a conflict as "unknown".
    if (
      selection.status === 'resolved' &&
      (currentResolution.defaultsApplied || currentResolution.missingPacks.length > 0)
    ) {
      block(
        'blocked-policy-unresolved',
        currentResolution.missingPacks.length > 0
          ? `unpacked-jurisdiction-${currentResolution.missingPacks.join('-')}`
          : 'jurisdiction-defaults-applied',
      );
    }

    let validThrough = Number.POSITIVE_INFINITY;
    const interpretationRefs: string[] = [];
    if (currentResolution.counselReviewPending || bookingResolution?.counselReviewPending) {
      const contributions = [
        ...currentResolution.contributions,
        ...(bookingResolution?.contributions ?? []),
      ].filter((c) => c.fact !== 'floor' && c.packStatus !== 'counsel-signed');
      const keys = new Map<string, { jurisdiction: string; packVersion: number }>();
      for (const c of contributions) {
        keys.set(`${c.jurisdiction}@${c.packVersion}`, {
          jurisdiction: c.jurisdiction,
          packVersion: c.packVersion,
        });
      }
      const policyPort = this.ports.policy;
      if (policyPort === undefined)
        block('blocked-policy-unresolved', 'policy-interpretation-port-unbound');
      for (const { jurisdiction, packVersion } of [...keys.values()].sort((a, b) =>
        a.jurisdiction < b.jurisdiction ? -1 : 1,
      )) {
        if (jurisdiction === 'unknown') {
          block('blocked-policy-unresolved', 'unknown-jurisdiction-cannot-be-interpreted');
          continue;
        }
        if (policyPort === undefined) continue;
        const query = {
          tenantId: visit.tenantId,
          jurisdiction,
          topic: 'telehealth-licensure' as const,
          packVersion,
          actionAt,
        };
        const queryHash = canonicalHash(query);
        const evidence = await policyPort.getApprovedInterpretation({ ...query, queryHash });
        const problems = interpretationProblems(evidence, {
          tenantId: visit.tenantId,
          jurisdiction,
          packVersion,
          queryHash,
          actionAt,
        });
        if (problems.length > 0 || evidence === 'none') {
          for (const problem of problems) block('blocked-policy-unresolved', problem);
        } else {
          interpretationRefs.push(evidence.approvalRef);
          validThrough = Math.min(validThrough, Date.parse(evidence.validThrough));
        }
      }
    }

    let licensureRef: LicensureEvidenceRef | null = null;
    if (patientState !== null) {
      const licensureQuery = {
        tenantId: visit.tenantId,
        providerId: visit.providerId,
        jurisdiction: patientState,
        serviceId: visit.serviceId,
        actionAt,
        policyAsOfDate,
      };
      const queryHash = canonicalHash(licensureQuery);
      const evidence =
        context.correction !== undefined
          ? context.correction.correctedLicensure
          : await this.ports.licensure.resolveAsOf({ ...licensureQuery, queryHash });
      const judged = judgeLicensure(evidence, {
        tenantId: visit.tenantId,
        providerId: visit.providerId,
        jurisdiction: patientState,
        serviceId: visit.serviceId,
        prescribingRequested: visit.prescribingRequested,
        queryHash,
        actionAt,
      });
      licensureRef = judged.ref;
      if (judged.outcome === 'ok') {
        validThrough = Math.min(validThrough, Date.parse(judged.validThrough));
      } else {
        for (const reason of judged.reasons) block(judged.outcome, reason);
      }
    } else {
      block('blocked-license-missing', 'no-patient-state-for-licensure');
    }

    let consentRef: ConsentEvidenceRef | null = null;
    if (patientState !== null) {
      const consentQuery = {
        tenantId: visit.tenantId,
        patientId: visit.patientId,
        visitId: visit.visitId,
        appointmentId: visit.appointmentId,
        actionAt,
        jurisdiction: patientState,
      };
      const queryHash = canonicalHash(consentQuery);
      const evidence = await this.ports.consent.getCurrentEvidence({ ...consentQuery, queryHash });
      const problems = consentProblems(evidence, { ...consentQuery, queryHash });
      consentRef = {
        evidenceRef: evidence.evidenceRef,
        receiptRef: evidence.receiptRef,
        jurisdiction: evidence.jurisdiction,
        formVersion: evidence.formVersion,
        sourceVersion: evidence.sourceVersion,
      };
      if (problems.length > 0) {
        for (const problem of problems) block('blocked-consent', problem);
      } else {
        validThrough = Math.min(validThrough, Date.parse(evidence.validThrough));
      }
    }

    const outcome = blockPrecedence.find((candidate) => blocks.has(candidate)) ?? 'permitted';
    const reasons = blockPrecedence.flatMap((candidate) => blocks.get(candidate) ?? []);
    const inputHash = canonicalHash({
      trigger: context.trigger,
      actionAt,
      policyAsOfDate,
      visit,
      facts: facts.map((fact) => canonicalHash(fact)),
      licensure: licensureRef,
      consent: consentRef,
      interpretations: interpretationRefs,
      correction: context.correction?.overrideId ?? null,
    });
    const body = {
      decisionId: context.decisionId,
      tenantId: visit.tenantId,
      visitId: visit.visitId,
      trigger: context.trigger,
      outcome,
      reasons,
      providerId: visit.providerId,
      serviceId: visit.serviceId,
      prescribingRequested: visit.prescribingRequested,
      providerState: visit.providerState,
      patientState,
      bookingState,
      policyAsOfDate,
      actionAt,
      currentResolution,
      bookingResolution,
      combinedObligations,
      acceptedCaptureIds: governingFacts.map((fact) => fact.captureId),
      rejectedEvidence: screened.rejected,
      licensure: licensureRef,
      consent: consentRef,
      policyInterpretationRefs: interpretationRefs,
      overrideRef: context.correction?.overrideId ?? null,
      validThrough:
        outcome === 'permitted' && Number.isFinite(validThrough)
          ? new Date(validThrough).toISOString()
          : actionAt,
      inputHash,
      synthetic: true as const,
    };
    return { ...body, decisionHash: canonicalHash(body) };
  }
}

/** Refuses every override that is not an approved, reasoned evidence correction. */
export function assertEvidenceCorrection(correction: EvidenceCorrection): void {
  if ((correction as { readonly kind: string }).kind !== 'evidence-correction') {
    throw new TelehealthError(
      'OVERRIDE_FORBIDDEN',
      `override kind ${JSON.stringify((correction as { readonly kind: string }).kind)} cannot change a standard-care decision`,
    );
  }
  if (!['manager', 'compliance'].includes(correction.approverRole)) {
    throw new TelehealthError(
      'OVERRIDE_FORBIDDEN',
      'evidence correction needs manager/compliance approval',
    );
  }
  if (correction.reasonRef.length === 0 || correction.approverRef.length === 0) {
    throw new TelehealthError(
      'OVERRIDE_FORBIDDEN',
      'evidence correction needs approver and reason refs',
    );
  }
}

/**
 * The only way a decision authorizes standard care: permitted, bound to this
 * visit's latest decision id and hash, evaluated at a non-booking trigger, the
 * same provider/service, evidence still valid at `now`, and the location
 * evidence unchanged since evaluation (start-versus-movement race).
 */
export function assertDecisionAuthorizesStandardCare(
  decision: VisitDecision,
  visit: Pick<
    TelehealthVisit,
    'tenantId' | 'visitId' | 'providerId' | 'serviceId' | 'latestDecisionId' | 'latestDecisionHash'
  >,
  now: string,
  currentFacts: readonly LocationFact[],
): void {
  const fail = (message: string): never => {
    throw new TelehealthError('DECISION_NOT_PERMITTED', message);
  };
  if (decision.outcome !== 'permitted') fail(`decision is ${decision.outcome}`);
  if (decision.tenantId !== visit.tenantId || decision.visitId !== visit.visitId) {
    fail('decision belongs to another visit');
  }
  if (
    decision.decisionId !== visit.latestDecisionId ||
    decision.decisionHash !== visit.latestDecisionHash
  ) {
    fail('decision is not the visit latest decision');
  }
  if (decision.trigger === 'booking') fail('a booking decision never authorizes clinical start');
  if (decision.providerId !== visit.providerId || decision.serviceId !== visit.serviceId) {
    fail('decision provider/service differs from the visit');
  }
  if (!(instantMs(now, 'now') < Date.parse(decision.validThrough))) {
    throw new TelehealthError('DECISION_STALE', 'decision evidence expired before this action');
  }
  const visitStart = currentFacts.filter(
    (fact) =>
      fact.tenantId === visit.tenantId &&
      fact.contextRef === visit.visitId &&
      fact.stage === 'visit-start',
  );
  const newest = visitStart.reduce((max, fact) => Math.max(max, Date.parse(fact.capturedAt)), 0);
  // Fails closed: an unparseable fact or decision time makes either side NaN.
  if (!(newest <= Date.parse(decision.actionAt))) {
    throw new TelehealthError('DECISION_STALE', 'a newer location fact supersedes the decision');
  }
}
