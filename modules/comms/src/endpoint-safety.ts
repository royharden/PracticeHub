/**
 * Endpoint safety (WP-044): outbound recipient preflight, wrong-person
 * containment, recycled-number severance, safe fallback after a bounce or
 * unsafe destination, and outbound proxy scope. Contract:
 * docs/contracts/thread-api-v2.md; shapes are the FROZEN ./v2-contract.ts.
 *
 * Every block happens before any provider call. A wrong-person report yields
 * only the structural `wrong-disclosure` intake; breach adjudication is WP-098.
 */

import {
  directiveScopeMatches,
  evaluateSuppression,
  instantOf,
  planSuppressionPropagation,
  type PendingSend,
  type StopDirective,
  type SuppressionPropagationPlan,
} from './suppression.js';
import type {
  SendPurpose,
  SuppressionDirective,
  ThreadChannel,
  Urgency,
  VisibleWorkRequest,
} from './v2-contract.js';

export class EndpointSafetyError extends Error {
  override readonly name = 'EndpointSafetyError';
}

function requireRef(value: string | null | undefined, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new EndpointSafetyError(`${field} is required`);
  }
  return value;
}

function at(value: string, field: string): number {
  try {
    return instantOf(value, field);
  } catch {
    throw new EndpointSafetyError(`${field} is not a valid instant`);
  }
}

function key(...parts: readonly (string | null)[]): string {
  return JSON.stringify(parts);
}

// ---------------------------------------------------------------------------
// Outbound destination / name preflight (REQ-COMM-011, 037 AC1-AC4, EX1)
// ---------------------------------------------------------------------------

export const lowConfidenceSignals = [
  'recent-reassignment',
  'duplicate-identity-match',
  'shared-number',
] as const;
export type LowConfidenceSignal = (typeof lowConfidenceSignals)[number];

export interface RecipientConfirmation {
  /** Only an explicit human act; auto-dismiss or timeout defaults never count. */
  readonly mode: 'explicit';
  readonly actorRef: string;
  readonly confirmedAt: string;
  readonly personRef: string;
  readonly endpointRef: string;
  readonly contentRef: string;
  /** The content preview the actor was actually shown (037 AC3). */
  readonly surfacedPreview: string;
}

export interface RecipientPreflightInput {
  readonly tenantId: string;
  readonly threadId: string;
  readonly actorRef: string;
  readonly attemptedAt: string;
  readonly intended: {
    readonly personRef: string;
    readonly displayName: string;
    readonly endpointRef: string;
  };
  /** What the destination currently resolves to on record. */
  readonly bound: {
    readonly personRef: string | null;
    readonly displayName: string;
    readonly endpointRef: string;
    readonly boundSince: string;
  };
  readonly lowConfidence: readonly LowConfidenceSignal[];
  readonly content: {
    readonly contentRef: string;
    readonly renderedPreview: string;
    readonly containsPhi: boolean;
  };
  readonly confirmation: RecipientConfirmation | null;
}

export type NearMissCatch = 'destination-mismatch' | 'name-mismatch' | 'low-identity-confidence';

export interface NearMissRecord {
  readonly tenantId: string;
  readonly threadId: string;
  readonly actorRef: string;
  readonly caught: NearMissCatch;
  readonly action: 'blocked-by-preflight' | 'cancelled' | 'corrected';
  readonly contentRef: string;
  readonly at: string;
  readonly idempotencyKey: string;
}

export type RecipientPreflightDecision =
  | {
      readonly decision: 'blocked';
      readonly reason: 'destination-mismatch' | 'name-mismatch';
      readonly providerCallPermitted: false;
      readonly nearMiss: NearMissRecord;
    }
  | {
      readonly decision: 'confirm-recipient-required';
      readonly providerCallPermitted: false;
      readonly signals: readonly LowConfidenceSignal[];
      readonly confirmationRejected:
        | 'none-supplied'
        | 'not-explicit'
        | 'after-attempt'
        | 'recipient-mismatch'
        | 'content-mismatch'
        | 'content-not-surfaced';
      readonly prompt: {
        readonly believedOwnerPersonRef: string | null;
        readonly believedOwnerSince: string;
        readonly contentRef: string;
        readonly contentPreview: string;
        readonly containsPhi: boolean;
      };
    }
  | {
      readonly decision: 'allow';
      readonly providerCallPermitted: true;
      readonly confirmedBy: string | null;
    };

function normalizedName(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function recordNearMiss(input: {
  readonly tenantId: string;
  readonly threadId: string;
  readonly actorRef: string;
  readonly caught: NearMissCatch;
  readonly action: NearMissRecord['action'];
  readonly contentRef: string;
  readonly at: string;
}): NearMissRecord {
  requireRef(input.tenantId, 'tenantId');
  requireRef(input.threadId, 'threadId');
  requireRef(input.actorRef, 'actorRef');
  requireRef(input.contentRef, 'contentRef');
  at(input.at, 'near-miss at');
  return {
    ...input,
    idempotencyKey: key(
      input.tenantId,
      'near-miss',
      input.threadId,
      input.contentRef,
      input.caught,
      input.at,
    ),
  };
}

function confirmationProblem(
  input: RecipientPreflightInput,
):
  | Extract<
      RecipientPreflightDecision,
      { decision: 'confirm-recipient-required' }
    >['confirmationRejected']
  | null {
  const confirmation = input.confirmation;
  if (confirmation === null) return 'none-supplied';
  if ((confirmation.mode as string) !== 'explicit' || confirmation.actorRef.trim() === '') {
    return 'not-explicit';
  }
  if (at(confirmation.confirmedAt, 'confirmedAt') > at(input.attemptedAt, 'attemptedAt')) {
    return 'after-attempt';
  }
  if (
    confirmation.personRef !== input.intended.personRef ||
    confirmation.endpointRef !== input.intended.endpointRef
  ) {
    return 'recipient-mismatch';
  }
  if (confirmation.contentRef !== input.content.contentRef) return 'content-mismatch';
  if (confirmation.surfacedPreview !== input.content.renderedPreview) {
    return 'content-not-surfaced';
  }
  return null;
}

/** Runs before any provider call; nothing here ever defaults to allow. */
export function preflightRecipient(input: RecipientPreflightInput): RecipientPreflightDecision {
  requireRef(input.tenantId, 'tenantId');
  requireRef(input.threadId, 'threadId');
  requireRef(input.actorRef, 'actorRef');
  requireRef(input.intended.personRef, 'intended personRef');
  requireRef(input.intended.endpointRef, 'intended endpointRef');
  requireRef(input.bound.endpointRef, 'bound endpointRef');
  requireRef(input.content.contentRef, 'contentRef');
  at(input.attemptedAt, 'attemptedAt');
  at(input.bound.boundSince, 'boundSince');
  for (const signal of input.lowConfidence) {
    if (!(lowConfidenceSignals as readonly string[]).includes(signal)) {
      throw new EndpointSafetyError(`unknown identity-confidence signal ${JSON.stringify(signal)}`);
    }
  }
  const mismatch: 'destination-mismatch' | 'name-mismatch' | null =
    input.intended.endpointRef !== input.bound.endpointRef ||
    input.bound.personRef !== input.intended.personRef
      ? 'destination-mismatch'
      : normalizedName(input.intended.displayName) !== normalizedName(input.bound.displayName)
        ? 'name-mismatch'
        : null;
  if (mismatch !== null) {
    return {
      decision: 'blocked',
      reason: mismatch,
      providerCallPermitted: false,
      nearMiss: recordNearMiss({
        tenantId: input.tenantId,
        threadId: input.threadId,
        actorRef: input.actorRef,
        caught: mismatch,
        action: 'blocked-by-preflight',
        contentRef: input.content.contentRef,
        at: input.attemptedAt,
      }),
    };
  }
  if (input.lowConfidence.length === 0) {
    return { decision: 'allow', providerCallPermitted: true, confirmedBy: null };
  }
  const problem = confirmationProblem(input);
  if (problem !== null) {
    return {
      decision: 'confirm-recipient-required',
      providerCallPermitted: false,
      signals: [...new Set(input.lowConfidence)],
      confirmationRejected: problem,
      prompt: {
        believedOwnerPersonRef: input.bound.personRef,
        believedOwnerSince: input.bound.boundSince,
        contentRef: input.content.contentRef,
        contentPreview: input.content.renderedPreview,
        containsPhi: input.content.containsPhi,
      },
    };
  }
  return {
    decision: 'allow',
    providerCallPermitted: true,
    confirmedBy: input.confirmation?.actorRef ?? null,
  };
}

// ---------------------------------------------------------------------------
// Wrong-person report after a send (013 AC1/AC2; 025/026 containment half)
// ---------------------------------------------------------------------------

export interface WrongPersonReport {
  readonly tenantId: string;
  readonly directiveId: string;
  readonly endpointRef: string;
  /** The patient whose content reached the wrong person. */
  readonly personRef: string;
  readonly threadId: string | null;
  readonly reportedBy: string;
  readonly reportSource: 'staff' | 'patient' | 'recipient' | 'carrier';
  readonly reportedAt: string;
  readonly evidence: {
    readonly carrierEvidenceRefs: readonly string[];
    readonly sentContentRefs: readonly string[];
    readonly receiptRefs: readonly string[];
    readonly accessLinkRefs: readonly string[];
    readonly recipientResponseRefs: readonly string[];
    readonly windowStart: string;
    readonly windowEnd: string;
  };
}

/** Structural intake for WP-098 (`FWD-MERGE-098-BREACH`); never a determination. */
export interface WrongDisclosureIntake {
  readonly intakeKind: 'wrong-disclosure';
  readonly intakeVersion: 'v1';
  readonly tenantId: string;
  readonly discoveredAt: string;
  readonly intendedPersonRef: string;
  readonly endpointRef: string;
  readonly reportSource: WrongPersonReport['reportSource'];
  readonly evidenceRefs: readonly string[];
  readonly adjudicated: false;
  readonly forwardOwner: 'WP-098';
}

export interface WrongPersonContainment {
  readonly directive: Extract<SuppressionDirective, { readonly kind: 'wrong-person-freeze' }>;
  readonly inboundQuarantine: {
    readonly tenantId: string;
    readonly endpointRef: string;
    readonly from: string;
    readonly disposition: 'quarantine-as-unmatched';
    readonly attachToPriorThread: false;
  };
  readonly preservedEvidence: WrongPersonReport['evidence'] & { readonly preserved: true };
  readonly privacyEvaluation: VisibleWorkRequest;
  readonly breachIntake: WrongDisclosureIntake;
  /** Patient-specific sibling intents: cancelled, reconciled or listed. */
  readonly siblingHold: SuppressionPropagationPlan;
  /** Non-patient-specific intents to the same endpoint are held as well. */
  readonly heldUnmatchedIntentKeys: readonly string[];
}

export function reportWrongPerson(
  report: WrongPersonReport,
  pending: readonly PendingSend[],
): WrongPersonContainment {
  requireRef(report.tenantId, 'tenantId');
  requireRef(report.directiveId, 'directiveId');
  requireRef(report.endpointRef, 'endpointRef');
  requireRef(report.personRef, 'personRef');
  requireRef(report.reportedBy, 'reportedBy');
  const reportedAt = at(report.reportedAt, 'reportedAt');
  const windowStart = at(report.evidence.windowStart, 'windowStart');
  const windowEnd = at(report.evidence.windowEnd, 'windowEnd');
  if (windowStart > windowEnd || windowEnd > reportedAt) {
    throw new EndpointSafetyError(
      'evidence window must be ordered and end at or before the report',
    );
  }
  const evidenceRefs = [
    ...report.evidence.carrierEvidenceRefs,
    ...report.evidence.sentContentRefs,
    ...report.evidence.receiptRefs,
    ...report.evidence.accessLinkRefs,
    ...report.evidence.recipientResponseRefs,
  ];
  evidenceRefs.forEach((ref, i) => requireRef(ref, `evidence[${i}]`));
  if (report.evidence.sentContentRefs.length === 0) {
    throw new EndpointSafetyError('a wrong-person report must identify the sent content');
  }
  const evidenceRef = evidenceRefs[0] ?? report.directiveId;
  const directive = {
    kind: 'wrong-person-freeze' as const,
    directiveId: report.directiveId,
    tenantId: report.tenantId,
    endpointRef: report.endpointRef,
    personRef: report.personRef,
    effectiveAt: report.reportedAt,
    evidenceRef,
  };
  const siblingHold = planSuppressionPropagation(directive, pending);
  const heldUnmatchedIntentKeys = pending
    .filter(
      (item) =>
        item.tenantId === report.tenantId &&
        item.endpointRef === report.endpointRef &&
        item.personRef === null &&
        item.state !== 'sent',
    )
    .map((item) => item.intentKey);
  return {
    directive,
    inboundQuarantine: {
      tenantId: report.tenantId,
      endpointRef: report.endpointRef,
      from: report.reportedAt,
      disposition: 'quarantine-as-unmatched',
      attachToPriorThread: false,
    },
    preservedEvidence: Object.freeze({ ...report.evidence, preserved: true as const }),
    privacyEvaluation: {
      tenantId: report.tenantId,
      kind: 'privacy-evaluation',
      idempotencyKey: key(report.tenantId, 'privacy-evaluation', report.directiveId),
      threadId: report.threadId,
      subjectRef: report.personRef,
      reason: `wrong-person report (${report.reportSource}); endpoint frozen pending privacy evaluation`,
      evidenceRefs,
      risk: 'critical',
      openedAt: report.reportedAt,
      ownerHint: 'compliance-privacy-officer',
    },
    breachIntake: {
      intakeKind: 'wrong-disclosure',
      intakeVersion: 'v1',
      tenantId: report.tenantId,
      discoveredAt: report.reportedAt,
      intendedPersonRef: report.personRef,
      endpointRef: report.endpointRef,
      reportSource: report.reportSource,
      evidenceRefs,
      adjudicated: false,
      forwardOwner: 'WP-098',
    },
    siblingHold,
    heldUnmatchedIntentKeys,
  };
}

// ---------------------------------------------------------------------------
// Recycled number (013 AC3/EX1, 037 EX2, 005 EX1)
// ---------------------------------------------------------------------------

export const ownershipSignals = [
  'carrier-reassignment-notice',
  'port-out-event',
  'new-holder-report',
  'resolves-to-different-person',
] as const;
export type OwnershipSignal = (typeof ownershipSignals)[number];

export interface NewOwnershipSignal {
  readonly tenantId: string;
  readonly directiveId: string;
  readonly endpointRef: string;
  readonly priorPersonRef: string;
  readonly signal: OwnershipSignal;
  readonly evidenceRef: string;
  readonly observedAt: string;
  readonly priorThreadIds: readonly string[];
  readonly authorityEpoch: number;
}

export interface RecycledEndpointContainment {
  readonly directive: Extract<SuppressionDirective, { readonly kind: 'recycled-endpoint' }>;
  readonly severance: {
    readonly endpointRef: string;
    readonly priorPersonRef: string;
    readonly priorThreadIds: readonly string[];
    readonly continuitySevered: true;
    readonly priorHistoryPreserved: true;
    readonly priorHistoryExposedToNewHolder: false;
    readonly nextAuthorityEpoch: number;
    readonly newBindingRequires: 'independent-reverification';
  };
  readonly reverification: VisibleWorkRequest;
}

export function handleNewOwnershipSignal(signal: NewOwnershipSignal): RecycledEndpointContainment {
  requireRef(signal.tenantId, 'tenantId');
  requireRef(signal.directiveId, 'directiveId');
  requireRef(signal.endpointRef, 'endpointRef');
  requireRef(signal.priorPersonRef, 'priorPersonRef');
  requireRef(signal.evidenceRef, 'evidenceRef');
  at(signal.observedAt, 'observedAt');
  if (!(ownershipSignals as readonly string[]).includes(signal.signal)) {
    throw new EndpointSafetyError(`unknown ownership signal ${JSON.stringify(signal.signal)}`);
  }
  if (!Number.isSafeInteger(signal.authorityEpoch) || signal.authorityEpoch < 1) {
    throw new EndpointSafetyError('authorityEpoch must be a positive integer');
  }
  return {
    directive: {
      kind: 'recycled-endpoint',
      directiveId: signal.directiveId,
      tenantId: signal.tenantId,
      endpointRef: signal.endpointRef,
      priorPersonRef: signal.priorPersonRef,
      effectiveAt: signal.observedAt,
      evidenceRef: signal.evidenceRef,
    },
    severance: Object.freeze({
      endpointRef: signal.endpointRef,
      priorPersonRef: signal.priorPersonRef,
      priorThreadIds: Object.freeze([...signal.priorThreadIds]),
      continuitySevered: true as const,
      priorHistoryPreserved: true as const,
      priorHistoryExposedToNewHolder: false as const,
      nextAuthorityEpoch: signal.authorityEpoch + 1,
      newBindingRequires: 'independent-reverification' as const,
    }),
    reverification: {
      tenantId: signal.tenantId,
      kind: 'identity-reverification',
      idempotencyKey: key(signal.tenantId, 'recycled-endpoint', signal.directiveId),
      threadId: null,
      subjectRef: null,
      reason: `new ownership signal (${signal.signal}) severed endpoint continuity`,
      evidenceRefs: [signal.evidenceRef],
      risk: 'elevated',
      openedAt: signal.observedAt,
      ownerHint: null,
    },
  };
}

export const bindingPaths = [
  'independent-verification',
  'stop-reply',
  'inbound-reply',
  'staff-tag',
  'list-import',
  'number-reassignment',
  'channel-switch',
] as const;
export type BindingPath = (typeof bindingPaths)[number];

export interface EndpointBindingRequest {
  readonly tenantId: string;
  readonly endpointRef: string;
  readonly candidatePersonRef: string;
  readonly path: BindingPath;
  readonly evidenceRef: string | null;
  readonly verifiedAt: string;
  /** New contact consent recorded for the verified holder (013 AC3). */
  readonly newConsentRef: string | null;
  readonly directives: readonly SuppressionDirective[];
}

export type EndpointBindingDecision =
  | {
      readonly outcome: 'bound';
      readonly endpointRef: string;
      readonly personRef: string;
      readonly consentRef: string;
      readonly resolvesDirectiveIds: readonly string[];
      readonly priorHistoryExposed: false;
    }
  | {
      readonly outcome: 'refused';
      readonly reason:
        | 'reply-does-not-prove-identity'
        | 'staff-override-not-permitted'
        | 'independent-evidence-required'
        | 'verification-precedes-signal'
        | 'new-consent-required';
    };

/** A new thread binds to a recycled or frozen endpoint only after independent
 * reverification and fresh consent; replies and staff shortcuts never bind. */
export function bindRecycledEndpoint(request: EndpointBindingRequest): EndpointBindingDecision {
  requireRef(request.tenantId, 'tenantId');
  requireRef(request.endpointRef, 'endpointRef');
  requireRef(request.candidatePersonRef, 'candidatePersonRef');
  const verifiedAt = at(request.verifiedAt, 'verifiedAt');
  if (!(bindingPaths as readonly string[]).includes(request.path)) {
    throw new EndpointSafetyError(`unknown binding path ${JSON.stringify(request.path)}`);
  }
  if (request.path === 'stop-reply' || request.path === 'inbound-reply') {
    return { outcome: 'refused', reason: 'reply-does-not-prove-identity' };
  }
  if (request.path !== 'independent-verification') {
    return { outcome: 'refused', reason: 'staff-override-not-permitted' };
  }
  if (request.evidenceRef === null || request.evidenceRef.trim() === '') {
    return { outcome: 'refused', reason: 'independent-evidence-required' };
  }
  const blocking = request.directives.filter(
    (d) =>
      d.tenantId === request.tenantId &&
      (d.kind === 'recycled-endpoint' || d.kind === 'wrong-person-freeze') &&
      d.endpointRef === request.endpointRef,
  );
  if (blocking.some((d) => verifiedAt < at(d.effectiveAt, 'effectiveAt'))) {
    return { outcome: 'refused', reason: 'verification-precedes-signal' };
  }
  if (request.newConsentRef === null || request.newConsentRef.trim() === '') {
    return { outcome: 'refused', reason: 'new-consent-required' };
  }
  return {
    outcome: 'bound',
    endpointRef: request.endpointRef,
    personRef: request.candidatePersonRef,
    consentRef: request.newConsentRef,
    resolvesDirectiveIds: blocking.map((d) => d.directiveId).sort(),
    priorHistoryExposed: false,
  };
}

/** A STOP reply proves only the endpoint, never who replied (013 EX1): the
 * resulting directive is endpoint-scoped and blocks every person on it. */
export function stopFromEndpointReply(input: {
  readonly tenantId: string;
  readonly directiveId: string;
  readonly endpointRef: string;
  readonly channel: ThreadChannel;
  readonly purpose: StopDirective['purpose'];
  readonly receivedAt: string;
  readonly evidenceRef: string;
  readonly policyVersion: string;
  readonly candidatePersonRefs: readonly string[];
}): {
  readonly directive: StopDirective;
  readonly provesIdentity: false;
  readonly candidatePersonRefs: readonly string[];
} {
  requireRef(input.endpointRef, 'endpointRef');
  at(input.receivedAt, 'receivedAt');
  return {
    directive: {
      kind: 'stop',
      directiveId: input.directiveId,
      tenantId: input.tenantId,
      personRef: null,
      endpointRef: input.endpointRef,
      channel: input.channel,
      purpose: input.purpose,
      effectiveAt: input.receivedAt,
      evidenceRef: input.evidenceRef,
      policyVersion: input.policyVersion,
    },
    provesIdentity: false,
    candidatePersonRefs: [...input.candidatePersonRefs].sort(),
  };
}

// ---------------------------------------------------------------------------
// Proxy authority (010 AC3, EX1, EX3) and safe fallback (017, 011 EX1/EX2)
// ---------------------------------------------------------------------------

export const contentClasses = [
  'clinical',
  'scheduling',
  'financial',
  'neutral-notification',
] as const;
export type ContentClass = (typeof contentClasses)[number];

export interface ProxyAuthority {
  readonly proxyAuthorityRef: string;
  readonly actorRef: string;
  readonly subjectPersonRef: string;
  readonly purposes: readonly SendPurpose[];
  readonly contentClasses: readonly ContentClass[];
  readonly validFrom: string;
  readonly expiresAt: string | null;
  readonly revokedAt: string | null;
}

export type ProxyAuthorityProblem =
  | 'proxy-authority-missing'
  | 'proxy-subject-mismatch'
  | 'proxy-not-yet-valid'
  | 'proxy-revoked'
  | 'proxy-expired'
  | 'proxy-scope-insufficient';

function proxyAuthorityProblem(
  authority: ProxyAuthority | null,
  actorRef: string,
  subjectPersonRef: string,
  purpose: SendPurpose,
  contentClass: ContentClass,
  evaluatedAt: number,
): ProxyAuthorityProblem | null {
  if (authority === null) return 'proxy-authority-missing';
  if (authority.actorRef !== actorRef || authority.subjectPersonRef !== subjectPersonRef) {
    return 'proxy-subject-mismatch';
  }
  if (evaluatedAt < at(authority.validFrom, 'validFrom')) return 'proxy-not-yet-valid';
  if (authority.revokedAt !== null && evaluatedAt >= at(authority.revokedAt, 'revokedAt')) {
    return 'proxy-revoked';
  }
  if (authority.expiresAt !== null && evaluatedAt >= at(authority.expiresAt, 'expiresAt')) {
    return 'proxy-expired';
  }
  if (!authority.purposes.includes(purpose) || !authority.contentClasses.includes(contentClass)) {
    return 'proxy-scope-insufficient';
  }
  return null;
}

export interface ProxyReplyScopeInput {
  readonly tenantId: string;
  readonly threadId: string;
  readonly subjectPersonRef: string;
  readonly audience: { readonly kind: 'patient' | 'proxy'; readonly actorRef: string };
  readonly proxyAuthority: ProxyAuthority | null;
  readonly replyPurpose: SendPurpose;
  readonly contentClass: ContentClass;
  readonly evaluatedAt: string;
}

export type ProxyReplyScopeDecision =
  | { readonly outcome: 'allow' }
  | {
      readonly outcome: 'blocked-detail';
      readonly reason: ProxyAuthorityProblem;
      readonly reverification: VisibleWorkRequest;
      /** Revoked mid-conversation: the care team is told the number is no
       * longer authorized (010 EX3). */
      readonly careTeamAlert: boolean;
    };

/** Checked before an authorized human sends a reply to a proxy audience. */
export function checkProxyReplyScope(input: ProxyReplyScopeInput): ProxyReplyScopeDecision {
  requireRef(input.tenantId, 'tenantId');
  requireRef(input.threadId, 'threadId');
  requireRef(input.subjectPersonRef, 'subjectPersonRef');
  requireRef(input.audience.actorRef, 'audience actorRef');
  const evaluatedAt = at(input.evaluatedAt, 'evaluatedAt');
  if (input.audience.kind === 'patient') {
    if (input.audience.actorRef !== input.subjectPersonRef) {
      throw new EndpointSafetyError('a patient audience must be the thread subject');
    }
    return { outcome: 'allow' };
  }
  const problem = proxyAuthorityProblem(
    input.proxyAuthority,
    input.audience.actorRef,
    input.subjectPersonRef,
    input.replyPurpose,
    input.contentClass,
    evaluatedAt,
  );
  if (problem === null) return { outcome: 'allow' };
  return {
    outcome: 'blocked-detail',
    reason: problem,
    careTeamAlert: problem === 'proxy-revoked',
    reverification: {
      tenantId: input.tenantId,
      kind: 'identity-reverification',
      idempotencyKey: key(
        input.tenantId,
        'proxy-reverification',
        input.threadId,
        input.audience.actorRef,
        problem,
      ),
      threadId: input.threadId,
      subjectRef: input.subjectPersonRef,
      reason: `proxy reply blocked: ${problem}; requester routed to re-verification`,
      evidenceRefs: input.proxyAuthority !== null ? [input.proxyAuthority.proxyAuthorityRef] : [],
      risk: 'elevated',
      openedAt: input.evaluatedAt,
      ownerHint: null,
    },
  };
}

export type FallbackRelationship =
  'self' | 'proxy' | 'guarantor' | 'household' | 'employer' | 'unknown';

export interface FallbackCandidate {
  readonly candidateRef: string;
  readonly endpointRef: string;
  readonly channel: ThreadChannel;
  readonly relationship: FallbackRelationship;
  /** Informational only: shared address, prior payment and the like are
   * never authority for delivery (REQ-COMM-017 EX1). */
  readonly claimedBasis: readonly (
    | 'household-relationship'
    | 'shared-address'
    | 'prior-payment'
    | 'guarantor-status'
    | 'prior-proxy'
  )[];
  readonly endpointVerifiedAt: string | null;
  readonly consented: boolean;
  readonly guarantorScope: 'financial-only' | 'financial-and-scheduling' | null;
  readonly proxyAuthority: ProxyAuthority | null;
}

export type FallbackRejection =
  | 'failed-destination'
  | 'relationship-not-authority'
  | 'guarantor-financial-only'
  | 'safe-contact-restriction'
  | 'endpoint-not-verified'
  | 'no-consent'
  | 'suppressed'
  | ProxyAuthorityProblem;

export interface FallbackEvaluationInput {
  readonly tenantId: string;
  readonly personRef: string;
  readonly threadId: string | null;
  readonly trigger: 'email-bounce' | 'unsafe-destination';
  readonly failedEndpointRef: string;
  readonly contentClass: ContentClass;
  readonly purpose: SendPurpose;
  readonly urgency: Urgency;
  readonly evaluatedAt: string;
  readonly candidates: readonly FallbackCandidate[];
  readonly directives: readonly SuppressionDirective[];
}

export type FallbackAuthority =
  'verified-self-endpoint' | 'current-proxy-authority' | 'financial-guarantor';

export type FallbackDecision =
  | {
      readonly outcome: 'fallback-permitted';
      readonly candidateRef: string;
      readonly endpointRef: string;
      readonly channel: ThreadChannel;
      readonly authority: FallbackAuthority;
      readonly rejected: readonly {
        readonly candidateRef: string;
        readonly reason: FallbackRejection;
      }[];
    }
  | {
      readonly outcome: 'contact-recovery';
      readonly work: VisibleWorkRequest;
      readonly rejected: readonly {
        readonly candidateRef: string;
        readonly reason: FallbackRejection;
      }[];
    };

function hasSafeContactRestriction(input: FallbackEvaluationInput, atMs: number): boolean {
  return input.directives.some(
    (d) =>
      d.kind === 'unsafe-contact' &&
      d.tenantId === input.tenantId &&
      d.personRef === input.personRef &&
      atMs >= at(d.effectiveAt, 'effectiveAt'),
  );
}

/** `candidateRef` is the candidate person/actor ref (a proxy's own STOP applies). */
function rejectionFor(
  input: FallbackEvaluationInput,
  candidate: FallbackCandidate,
  evaluatedAt: number,
): FallbackRejection | FallbackAuthority {
  if (candidate.endpointRef === input.failedEndpointRef) return 'failed-destination';
  const sensitive = input.contentClass === 'clinical' || input.contentClass === 'scheduling';
  let authority: FallbackAuthority;
  switch (candidate.relationship) {
    case 'self':
      authority = 'verified-self-endpoint';
      break;
    case 'proxy': {
      if (sensitive && hasSafeContactRestriction(input, evaluatedAt)) {
        return 'safe-contact-restriction';
      }
      const problem = proxyAuthorityProblem(
        candidate.proxyAuthority,
        candidate.candidateRef,
        input.personRef,
        input.purpose,
        input.contentClass,
        evaluatedAt,
      );
      if (problem !== null) return problem;
      authority = 'current-proxy-authority';
      break;
    }
    case 'guarantor':
      if (sensitive && hasSafeContactRestriction(input, evaluatedAt)) {
        return 'safe-contact-restriction';
      }
      if (input.contentClass !== 'financial') {
        return candidate.guarantorScope === 'financial-only'
          ? 'guarantor-financial-only'
          : 'relationship-not-authority';
      }
      if (candidate.guarantorScope === null) return 'relationship-not-authority';
      authority = 'financial-guarantor';
      break;
    case 'household':
    case 'employer':
    case 'unknown':
      return sensitive && hasSafeContactRestriction(input, evaluatedAt)
        ? 'safe-contact-restriction'
        : 'relationship-not-authority';
  }
  if (
    candidate.endpointVerifiedAt === null ||
    at(candidate.endpointVerifiedAt, 'endpointVerifiedAt') > evaluatedAt
  ) {
    return 'endpoint-not-verified';
  }
  if (!candidate.consented) return 'no-consent';
  const suppression = evaluateSuppression(
    {
      tenantId: input.tenantId,
      personRef: authority === 'verified-self-endpoint' ? input.personRef : candidate.candidateRef,
      endpointRef: candidate.endpointRef,
      channel: candidate.channel,
      purpose: input.purpose,
      urgency: input.urgency,
      attemptAt: input.evaluatedAt,
    },
    input.directives,
  );
  const patientScoped = input.directives.some(
    (d) =>
      directiveScopeMatches(d, {
        tenantId: input.tenantId,
        personRef: input.personRef,
        endpointRef: candidate.endpointRef,
        channel: candidate.channel,
        purpose: input.purpose,
        urgency: input.urgency,
      }) && evaluatedAt >= at(d.effectiveAt, 'effectiveAt'),
  );
  if (suppression.suppressed || patientScoped) return 'suppressed';
  return authority;
}

/**
 * After a bounce or an unsafe destination: household relationship, shared
 * address, prior payment or guarantor status never authorize clinical
 * delivery; a proxy needs current authority and scope; otherwise a staff
 * contact-recovery task opens (urgent with no safe channel: clinician-led).
 */
export function evaluateFallbackContact(input: FallbackEvaluationInput): FallbackDecision {
  requireRef(input.tenantId, 'tenantId');
  requireRef(input.personRef, 'personRef');
  requireRef(input.failedEndpointRef, 'failedEndpointRef');
  const evaluatedAt = at(input.evaluatedAt, 'evaluatedAt');
  if (!(contentClasses as readonly string[]).includes(input.contentClass)) {
    throw new EndpointSafetyError(`unknown content class ${JSON.stringify(input.contentClass)}`);
  }
  const rejected: { candidateRef: string; reason: FallbackRejection }[] = [];
  for (const candidate of input.candidates) {
    requireRef(candidate.candidateRef, 'candidateRef');
    requireRef(candidate.endpointRef, 'candidate endpointRef');
    const verdict = rejectionFor(input, candidate, evaluatedAt);
    if (
      verdict === 'verified-self-endpoint' ||
      verdict === 'current-proxy-authority' ||
      verdict === 'financial-guarantor'
    ) {
      return {
        outcome: 'fallback-permitted',
        candidateRef: candidate.candidateRef,
        endpointRef: candidate.endpointRef,
        channel: candidate.channel,
        authority: verdict,
        rejected,
      };
    }
    rejected.push({ candidateRef: candidate.candidateRef, reason: verdict });
  }
  const urgentClinical = input.urgency === 'urgent' && input.contentClass === 'clinical';
  return {
    outcome: 'contact-recovery',
    rejected,
    work: {
      tenantId: input.tenantId,
      kind: 'contact-recovery',
      idempotencyKey: key(
        input.tenantId,
        'contact-recovery',
        input.personRef,
        input.failedEndpointRef,
        input.trigger,
      ),
      threadId: input.threadId,
      subjectRef: input.personRef,
      reason: urgentClinical
        ? `${input.trigger}: urgent clinical content with no safe digital channel; ` +
          'clinician-led contact planning, never routine voicemail or release'
        : `${input.trigger}: no authorized fallback endpoint; staff contact recovery`,
      evidenceRefs: [input.failedEndpointRef],
      risk: urgentClinical ? 'urgent' : 'elevated',
      openedAt: input.evaluatedAt,
      ownerHint: urgentClinical ? 'clinician-led-contact-planning' : 'authorized-staff',
    },
  };
}

export interface PendingNotification {
  readonly notificationRef: string;
  readonly payloadRef: string;
  readonly contentClass: ContentClass;
  readonly containsPhi: boolean;
  readonly createdAt: string;
  /** Null when the notification stays relevant until acted on. */
  readonly relevantUntil: string | null;
}

export interface PendingNotificationDisposition {
  readonly notificationRef: string;
  readonly action: 'deliver-to-new-endpoint' | 'reissue-as-neutral-notification' | 'retire-stale';
  /** The original payload is forwarded only when it carries no PHI. */
  readonly forwardsOriginalPayload: boolean;
}

/** A newly verified endpoint re-evaluates old pending notifications; stale or
 * PHI-bearing payloads are never forwarded as-is (REQ-COMM-017 AC3). */
export function reevaluatePendingOnNewEndpoint(input: {
  readonly newEndpointRef: string;
  readonly verifiedAt: string;
  readonly pending: readonly PendingNotification[];
}): readonly PendingNotificationDisposition[] {
  requireRef(input.newEndpointRef, 'newEndpointRef');
  const verifiedAt = at(input.verifiedAt, 'verifiedAt');
  return input.pending.map((item) => {
    requireRef(item.notificationRef, 'notificationRef');
    at(item.createdAt, 'createdAt');
    const relevant =
      item.relevantUntil === null || at(item.relevantUntil, 'relevantUntil') > verifiedAt;
    if (!relevant) {
      return {
        notificationRef: item.notificationRef,
        action: 'retire-stale',
        forwardsOriginalPayload: false,
      };
    }
    if (item.containsPhi) {
      return {
        notificationRef: item.notificationRef,
        action: 'reissue-as-neutral-notification',
        forwardsOriginalPayload: false,
      };
    }
    return {
      notificationRef: item.notificationRef,
      action: 'deliver-to-new-endpoint',
      forwardsOriginalPayload: true,
    };
  });
}
