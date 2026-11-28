/**
 * Suppression evaluation, propagation, post-suppression sweep and STOP
 * channel switch (WP-044). Contract: docs/contracts/thread-api-v2.md; shapes
 * are the FROZEN ./v2-contract.ts.
 *
 * Directives are consumed as data (FWD-PDP-044-SUPPRESSION,
 * FWD-ID-044-DISPUTE) and are never copied into a provider-local source of
 * truth. Every matching directive is reported; the more restrictive state
 * always wins. Nothing but an explicit, logged re-enable lifts a STOP.
 */

import { consentPurposes } from '@practicehub/consent';

import {
  railIds,
  threadChannels,
  type EvaluateSuppression,
  type RailId,
  type SendPurpose,
  type SuppressionCheckInput,
  type SuppressionDecision,
  type SuppressionDirective,
  type SuppressionDirectiveKind,
  type ThreadChannel,
  type Urgency,
  type VisibleWorkRequest,
} from './v2-contract.js';

export class SuppressionInvariantError extends Error {
  override readonly name = 'SuppressionInvariantError';
}

export type StopDirective = Extract<SuppressionDirective, { readonly kind: 'stop' }>;

/** Deterministic report order: most restrictive kinds first. */
export const suppressionKindOrder = [
  'deceased-suppression',
  'endpoint-dispute',
  'wrong-person-freeze',
  'recycled-endpoint',
  'unsafe-contact',
  'stop',
] as const satisfies readonly SuppressionDirectiveKind[];

function requireRef(value: string | null | undefined, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new SuppressionInvariantError(`${field} is required`);
  }
  return value;
}

export function instantOf(value: string, field: string): number {
  const ms = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(ms)) {
    throw new SuppressionInvariantError(`${field} is not a valid instant`);
  }
  return ms;
}

function assertChannelScope(value: string, field: string): void {
  if (value !== 'all' && !(threadChannels as readonly string[]).includes(value)) {
    throw new SuppressionInvariantError(
      `${field} ${JSON.stringify(value)} is not a thread channel`,
    );
  }
}

function assertPurpose(value: string, field: string, extra: readonly string[]): void {
  if (!extra.includes(value) && !(consentPurposes as readonly string[]).includes(value)) {
    throw new SuppressionInvariantError(`${field} ${JSON.stringify(value)} is not a send purpose`);
  }
}

/** Runtime closed-shape check: directives arrive as data from other modules. */
export function assertDirectiveWellFormed(directive: SuppressionDirective): void {
  requireRef(directive.directiveId, 'directiveId');
  requireRef(directive.tenantId, 'tenantId');
  requireRef(directive.evidenceRef, `directive ${directive.directiveId} evidenceRef`);
  instantOf(directive.effectiveAt, `directive ${directive.directiveId} effectiveAt`);
  switch (directive.kind) {
    case 'stop':
      if (directive.personRef === null && directive.endpointRef === null) {
        throw new SuppressionInvariantError(
          `stop ${directive.directiveId} must scope a person and/or an endpoint`,
        );
      }
      assertChannelScope(directive.channel, 'stop channel');
      assertPurpose(directive.purpose, 'stop purpose', ['all', 'all-non-essential']);
      requireRef(directive.policyVersion, `stop ${directive.directiveId} policyVersion`);
      return;
    case 'deceased-suppression':
      requireRef(directive.personRef, 'deceased personRef');
      if (directive.vendorSidePropagationRequired !== true || directive.gracePeriodSends !== 0) {
        throw new SuppressionInvariantError(
          `deceased suppression ${directive.directiveId} must propagate vendor-side with zero grace`,
        );
      }
      return;
    case 'endpoint-dispute':
      requireRef(directive.endpointRef, 'dispute endpointRef');
      if (directive.suppressPersonRefs.length === 0) {
        throw new SuppressionInvariantError(
          `endpoint dispute ${directive.directiveId} must name the suppressed persons`,
        );
      }
      directive.suppressPersonRefs.forEach((ref, i) => requireRef(ref, `suppressPersonRefs[${i}]`));
      if (directive.resumeRequires !== 'human-endpoint-ownership-resolution') {
        throw new SuppressionInvariantError('endpoint dispute resumes only by human resolution');
      }
      return;
    case 'wrong-person-freeze':
      requireRef(directive.endpointRef, 'freeze endpointRef');
      requireRef(directive.personRef, 'freeze personRef');
      return;
    case 'recycled-endpoint':
      requireRef(directive.endpointRef, 'recycled endpointRef');
      requireRef(directive.priorPersonRef, 'recycled priorPersonRef');
      return;
    case 'unsafe-contact':
      requireRef(directive.personRef, 'unsafe-contact personRef');
      assertChannelScope(directive.channel, 'unsafe-contact channel');
      assertPurpose(directive.purpose, 'unsafe-contact purpose', ['all']);
      return;
    default: {
      const unknown: never = directive;
      throw new SuppressionInvariantError(
        `unknown suppression directive kind ${JSON.stringify((unknown as { kind: unknown }).kind)}`,
      );
    }
  }
}

/** The time-independent scope of one send, attempt or queue item. */
export interface SuppressionTarget {
  readonly tenantId: string;
  readonly personRef: string | null;
  readonly endpointRef: string;
  readonly channel: ThreadChannel;
  readonly purpose: SendPurpose;
  readonly urgency: Urgency;
}

function channelMatches(scope: ThreadChannel | 'all', channel: ThreadChannel): boolean {
  return scope === 'all' || scope === channel;
}

/** Marketing and treatment/operations are decided separately (REQ-COMM-005
 * AC3); an ambiguous STOP blocks everything but urgent treatment (022 EX1). */
function stopPurposeMatches(
  scope: StopDirective['purpose'],
  purpose: SendPurpose,
  urgency: Urgency,
): boolean {
  if (scope === 'all') return true;
  if (scope === 'all-non-essential') return !(purpose === 'treatment' && urgency === 'urgent');
  return scope === purpose;
}

/** Scope match only; `evaluateSuppression` adds the effective-time bound. */
export function directiveScopeMatches(
  directive: SuppressionDirective,
  target: SuppressionTarget,
): boolean {
  if (directive.tenantId !== target.tenantId) return false;
  switch (directive.kind) {
    case 'stop': {
      const personHit = directive.personRef !== null && directive.personRef === target.personRef;
      const endpointHit =
        directive.endpointRef !== null && directive.endpointRef === target.endpointRef;
      return (
        (personHit || endpointHit) &&
        channelMatches(directive.channel, target.channel) &&
        stopPurposeMatches(directive.purpose, target.purpose, target.urgency)
      );
    }
    case 'deceased-suppression':
      return target.personRef === directive.personRef;
    case 'endpoint-dispute':
      return (
        target.endpointRef === directive.endpointRef &&
        target.personRef !== null &&
        directive.suppressPersonRefs.includes(target.personRef)
      );
    case 'wrong-person-freeze':
    case 'recycled-endpoint':
      return target.endpointRef === directive.endpointRef && target.personRef !== null;
    case 'unsafe-contact':
      return (
        target.personRef === directive.personRef &&
        (directive.endpointRef === null || directive.endpointRef === target.endpointRef) &&
        channelMatches(directive.channel, target.channel) &&
        (directive.purpose === 'all' || directive.purpose === target.purpose)
      );
  }
}

function assertTarget(target: SuppressionTarget): void {
  requireRef(target.tenantId, 'tenantId');
  requireRef(target.endpointRef, 'endpointRef');
  if (!(threadChannels as readonly string[]).includes(target.channel)) {
    throw new SuppressionInvariantError(`channel ${JSON.stringify(target.channel)} is unknown`);
  }
  assertPurpose(target.purpose, 'purpose', []);
  if (target.urgency !== 'routine' && target.urgency !== 'urgent') {
    throw new SuppressionInvariantError(`urgency ${JSON.stringify(target.urgency)} is unknown`);
  }
}

function decisionOf(hits: readonly SuppressionDirective[]): SuppressionDecision {
  const kinds = new Set(hits.map((hit) => hit.kind));
  return {
    suppressed: hits.length > 0,
    directiveIds: [...new Set(hits.map((hit) => hit.directiveId))].sort(),
    kinds: suppressionKindOrder.filter((kind) => kinds.has(kind)),
  };
}

/**
 * A directive applies when its tenant matches, `attemptAt >= effectiveAt`
 * (zero grace) and its scope matches. Every matching directive is listed.
 */
export const evaluateSuppression: EvaluateSuppression = (
  input: SuppressionCheckInput,
  directives: readonly SuppressionDirective[],
): SuppressionDecision => {
  assertTarget(input);
  const attemptAt = instantOf(input.attemptAt, 'attemptAt');
  const hits = directives.filter((directive) => {
    assertDirectiveWellFormed(directive);
    return (
      directiveScopeMatches(directive, input) &&
      attemptAt >= instantOf(directive.effectiveAt, 'effectiveAt')
    );
  });
  return decisionOf(hits);
};

// ---------------------------------------------------------------------------
// Re-opt-in (REQ-COMM-024 EX2): only an explicit, logged action lifts a STOP
// ---------------------------------------------------------------------------

/** Signals that can never supersede or lift a newer revocation (005 EX1/EX2). */
export const nonReenablingSignals = [
  'inbound-message',
  'staff-tag',
  'list-import',
  'number-reassignment',
  'channel-switch',
  'workflow-enrollment',
  'staff-ownership',
  'scheduled-send-timestamp',
  'vendor-retry',
] as const;
export type NonReenablingSignal = (typeof nonReenablingSignals)[number];

export interface ExplicitReenableAction {
  readonly kind: 'explicit-reenable';
  readonly tenantId: string;
  readonly stopDirectiveId: string;
  readonly actorRef: string;
  readonly evidenceRef: string;
  /** The consent-ledger/audit append that records this deliberate act. */
  readonly auditRef: string;
  readonly occurredAt: string;
}

export type ReenableSignal =
  | ExplicitReenableAction
  | {
      readonly kind: NonReenablingSignal;
      readonly tenantId: string;
      readonly evidenceRef: string;
      readonly occurredAt: string;
    };

export type ReenableOutcome =
  | {
      readonly outcome: 'reenabled';
      readonly liftedDirectiveId: string;
      readonly actorRef: string;
      readonly auditRef: string;
      readonly occurredAt: string;
      readonly directives: readonly SuppressionDirective[];
    }
  | {
      readonly outcome: 'refused';
      readonly reason:
        | 'not-an-explicit-reenable'
        | 'unknown-stop-directive'
        | 'not-a-stop-directive'
        | 'precedes-revocation';
      readonly directives: readonly SuppressionDirective[];
    };

export function applyReenableSignal(
  directives: readonly SuppressionDirective[],
  signal: ReenableSignal,
): ReenableOutcome {
  directives.forEach(assertDirectiveWellFormed);
  if (signal.kind !== 'explicit-reenable') {
    if (!(nonReenablingSignals as readonly string[]).includes(signal.kind)) {
      throw new SuppressionInvariantError(
        `unknown re-enable signal ${JSON.stringify(signal.kind)}`,
      );
    }
    return { outcome: 'refused', reason: 'not-an-explicit-reenable', directives };
  }
  requireRef(signal.actorRef, 're-enable actorRef');
  requireRef(signal.evidenceRef, 're-enable evidenceRef');
  requireRef(signal.auditRef, 're-enable auditRef');
  const at = instantOf(signal.occurredAt, 're-enable occurredAt');
  const target = directives.find(
    (d) => d.tenantId === signal.tenantId && d.directiveId === signal.stopDirectiveId,
  );
  if (target === undefined) {
    return { outcome: 'refused', reason: 'unknown-stop-directive', directives };
  }
  if (target.kind !== 'stop') {
    return { outcome: 'refused', reason: 'not-a-stop-directive', directives };
  }
  if (at < instantOf(target.effectiveAt, 'effectiveAt')) {
    return { outcome: 'refused', reason: 'precedes-revocation', directives };
  }
  return {
    outcome: 'reenabled',
    liftedDirectiveId: target.directiveId,
    actorRef: signal.actorRef,
    auditRef: signal.auditRef,
    occurredAt: signal.occurredAt,
    directives: directives.filter((d) => d !== target),
  };
}

// ---------------------------------------------------------------------------
// Propagation across both CPaaS rails, ESP and local queues
// ---------------------------------------------------------------------------

export type PendingRail = RailId | 'local-queue';

/** Why an item is queued. None of these supersedes a newer revocation. */
export const pendingOrigins = [
  'direct',
  'workflow-enrollment',
  'staff-ownership',
  'scheduled-send',
  'vendor-retry',
  'staff-tag',
  'list-import',
  'number-reassignment',
  'channel-switch',
] as const;
export type PendingOrigin = (typeof pendingOrigins)[number];

export interface PendingSend extends SuppressionTarget {
  readonly intentKey: string;
  readonly rail: PendingRail;
  readonly scheduledAt: string;
  readonly state: 'queued' | 'attempting' | 'sent';
  /** Required exactly when `state === 'sent'`. */
  readonly sentAt: string | null;
  readonly origin: PendingOrigin;
}

export interface PendingCancellation {
  readonly intentKey: string;
  readonly rail: PendingRail;
  readonly scheduledAt: string;
  readonly origin: PendingOrigin;
}

export interface VendorCancellationRequest {
  readonly railId: RailId;
  readonly intentKey: string;
  readonly directiveId: string;
  readonly idempotencyKey: string;
  readonly request: 'cancel-unsent' | 'cancel-in-flight';
}

export interface PropagationReconciliation {
  readonly intentKey: string;
  readonly rail: PendingRail;
  readonly reason: 'in-flight-during-suppression';
}

export interface SentForIncidentAssessment {
  readonly intentKey: string;
  readonly rail: PendingRail;
  readonly sentAt: string;
  readonly sentAtOrAfterEffective: boolean;
}

export interface SuppressionPropagationPlan {
  readonly directiveId: string;
  readonly kind: SuppressionDirectiveKind;
  readonly effectiveAt: string;
  readonly cancelled: readonly PendingCancellation[];
  readonly vendorCancellationRequests: readonly VendorCancellationRequest[];
  readonly reconciliation: readonly PropagationReconciliation[];
  /** Sent items are preserved and listed, never deleted (REQ-COMM-011 AC2). */
  readonly incidentAssessment: readonly SentForIncidentAssessment[];
  readonly untouched: readonly string[];
  readonly vendorSidePropagationRequired: boolean;
}

function assertPendingWellFormed(item: PendingSend): void {
  requireRef(item.intentKey, 'intentKey');
  assertTarget(item);
  if (item.rail !== 'local-queue' && !(railIds as readonly string[]).includes(item.rail)) {
    throw new SuppressionInvariantError(`rail ${JSON.stringify(item.rail)} is unknown`);
  }
  if (!(pendingOrigins as readonly string[]).includes(item.origin)) {
    throw new SuppressionInvariantError(`origin ${JSON.stringify(item.origin)} is unknown`);
  }
  instantOf(item.scheduledAt, `${item.intentKey} scheduledAt`);
  if (item.state === 'sent') {
    instantOf(requireRef(item.sentAt, `${item.intentKey} sentAt`), `${item.intentKey} sentAt`);
  } else if (item.state === 'queued' || item.state === 'attempting') {
    if (item.sentAt !== null) {
      throw new SuppressionInvariantError(`${item.intentKey} is unsent but carries sentAt`);
    }
  } else {
    throw new SuppressionInvariantError(`${item.intentKey} state is unknown`);
  }
}

function vendorRequest(
  directive: SuppressionDirective,
  item: PendingSend,
  request: VendorCancellationRequest['request'],
): VendorCancellationRequest | null {
  if (item.rail === 'local-queue') return null;
  return {
    railId: item.rail,
    intentKey: item.intentKey,
    directiveId: directive.directiveId,
    idempotencyKey: JSON.stringify([
      directive.tenantId,
      'suppression-cancel',
      directive.directiveId,
      item.rail,
      item.intentKey,
    ]),
    request,
  };
}

/**
 * Cancel every unsent matching item on RAIL-003, RAIL-004, RAIL-009 and local
 * queues. An unsent item can only be attempted after the directive is known,
 * so a queued item is cancelled whatever its scheduled time or origin: no
 * workflow enrollment, staff ownership, scheduled timestamp, vendor retry,
 * tag, list import, number reassignment or channel switch supersedes a newer
 * revocation (REQ-COMM-005 AC2, EX1, EX2; 022 AC3; 043 EX3).
 */
export function planSuppressionPropagation(
  directive: SuppressionDirective,
  pending: readonly PendingSend[],
): SuppressionPropagationPlan {
  assertDirectiveWellFormed(directive);
  const effectiveAt = instantOf(directive.effectiveAt, 'effectiveAt');
  const seen = new Set<string>();
  const cancelled: PendingCancellation[] = [];
  const vendorCancellationRequests: VendorCancellationRequest[] = [];
  const reconciliation: PropagationReconciliation[] = [];
  const incidentAssessment: SentForIncidentAssessment[] = [];
  const untouched: string[] = [];
  for (const item of pending) {
    assertPendingWellFormed(item);
    if (seen.has(item.intentKey)) {
      throw new SuppressionInvariantError(`duplicate pending intent ${item.intentKey}`);
    }
    seen.add(item.intentKey);
    if (!directiveScopeMatches(directive, item)) {
      untouched.push(item.intentKey);
      continue;
    }
    if (item.state === 'sent') {
      const sentAt = item.sentAt ?? '';
      incidentAssessment.push({
        intentKey: item.intentKey,
        rail: item.rail,
        sentAt,
        sentAtOrAfterEffective: instantOf(sentAt, 'sentAt') >= effectiveAt,
      });
      continue;
    }
    if (item.state === 'attempting') {
      reconciliation.push({
        intentKey: item.intentKey,
        rail: item.rail,
        reason: 'in-flight-during-suppression',
      });
      const request = vendorRequest(directive, item, 'cancel-in-flight');
      if (request !== null) vendorCancellationRequests.push(request);
      continue;
    }
    cancelled.push({
      intentKey: item.intentKey,
      rail: item.rail,
      scheduledAt: item.scheduledAt,
      origin: item.origin,
    });
    const request = vendorRequest(directive, item, 'cancel-unsent');
    if (request !== null) vendorCancellationRequests.push(request);
  }
  return {
    directiveId: directive.directiveId,
    kind: directive.kind,
    effectiveAt: directive.effectiveAt,
    cancelled,
    vendorCancellationRequests,
    reconciliation,
    incidentAssessment,
    untouched,
    vendorSidePropagationRequired:
      vendorCancellationRequests.length > 0 || directive.kind === 'deceased-suppression',
  };
}

// ---------------------------------------------------------------------------
// Post-suppression sweep (005 AC5, 024 AC2/EX1, 043 EX3)
// ---------------------------------------------------------------------------

export interface SentRecord extends SuppressionTarget {
  readonly intentKey: string;
  readonly threadId: string | null;
  readonly rail: PendingRail;
  readonly sentAt: string;
  readonly receiptRef: string | null;
}

export interface SuppressionLeak {
  readonly intentKey: string;
  readonly directiveId: string;
  readonly kind: SuppressionDirectiveKind;
  readonly rail: PendingRail;
  readonly sentAt: string;
  readonly effectiveAt: string;
  /** A vendor-side send (retry queue outside local control). */
  readonly vendorSide: boolean;
  readonly preserved: true;
}

export interface PostSuppressionSweep {
  readonly leaks: readonly SuppressionLeak[];
  readonly incidents: readonly VisibleWorkRequest[];
}

export function sweepPostSuppression(
  sent: readonly SentRecord[],
  directives: readonly SuppressionDirective[],
  sweptAt: string,
): PostSuppressionSweep {
  instantOf(sweptAt, 'sweptAt');
  directives.forEach(assertDirectiveWellFormed);
  const leaks: SuppressionLeak[] = [];
  const incidents: VisibleWorkRequest[] = [];
  for (const record of sent) {
    requireRef(record.intentKey, 'intentKey');
    assertTarget(record);
    const sentAt = instantOf(record.sentAt, `${record.intentKey} sentAt`);
    for (const directive of directives) {
      if (
        !directiveScopeMatches(directive, record) ||
        sentAt < instantOf(directive.effectiveAt, 'effectiveAt')
      ) {
        continue;
      }
      const vendorSide = record.rail !== 'local-queue';
      leaks.push({
        intentKey: record.intentKey,
        directiveId: directive.directiveId,
        kind: directive.kind,
        rail: record.rail,
        sentAt: record.sentAt,
        effectiveAt: directive.effectiveAt,
        vendorSide,
        preserved: true,
      });
      incidents.push({
        tenantId: record.tenantId,
        kind: 'suppression-leak-incident',
        idempotencyKey: JSON.stringify([
          record.tenantId,
          'suppression-leak-incident',
          directive.directiveId,
          record.intentKey,
        ]),
        threadId: record.threadId,
        subjectRef: record.personRef,
        reason: vendorSide
          ? `post-${directive.kind} send on ${record.rail}: vendor-side leak outside local ` +
            'control; route to IT/security for vendor remediation'
          : `post-${directive.kind} send from the local queue`,
        evidenceRefs: [
          directive.evidenceRef,
          ...(record.receiptRef !== null ? [record.receiptRef] : []),
        ],
        risk: directive.kind === 'stop' ? 'urgent' : 'critical',
        openedAt: sweptAt,
        ownerHint: vendorSide ? 'it-security-vendor-remediation' : 'compliance-privacy-officer',
      });
    }
  }
  return { leaks, incidents };
}

// ---------------------------------------------------------------------------
// Mid-thread STOP with an open clinical matter (REQ-COMM-023)
// ---------------------------------------------------------------------------

export type ContinuationChannel = ThreadChannel | 'voice';

/** Preferred order for continuing care after texting halts (023 AC1). */
export const continuationPreference = [
  'voice',
  'secure_portal',
  'email_notification',
  'webchat',
] as const satisfies readonly ContinuationChannel[];

export interface ContinuationCandidate {
  readonly channel: ContinuationChannel;
  readonly endpointRef: string;
  readonly consented: boolean;
  readonly available: boolean;
}

export interface StopChannelSwitchInput {
  readonly tenantId: string;
  readonly threadId: string;
  readonly personRef: string;
  /** The open clinical matter, or null when none is open. */
  readonly matterRef: string | null;
  readonly stop: StopDirective;
  readonly urgency: Urgency;
  readonly stopConfirmationsSent: number;
  readonly confirmationPermitted: boolean;
  readonly candidates: readonly ContinuationCandidate[];
  readonly directives: readonly SuppressionDirective[];
  readonly detectedAt: string;
  readonly continueWithinMinutes: number;
  readonly ownerHint: string | null;
}

export interface StopChannelSwitchPlan {
  readonly textingHalted: true;
  /** Inbound after STOP stays readable for safety triage (023 EX2). */
  readonly inboundRemainsReadable: true;
  readonly stopConfirmation: 'send-single-confirmation' | 'already-confirmed' | 'not-permitted';
  readonly continuation: {
    readonly channel: ContinuationChannel;
    readonly endpointRef: string;
    readonly matterRef: string;
    readonly dueAt: string;
    readonly ownerHint: string | null;
  } | null;
  readonly escalation: VisibleWorkRequest | null;
  readonly matterLog: {
    readonly matterRef: string;
    readonly event: 'continued-via-allowed-channel' | 'no-reachable-channel';
    readonly stopDirectiveId: string;
    readonly at: string;
  } | null;
}

export function planStopChannelSwitch(input: StopChannelSwitchInput): StopChannelSwitchPlan {
  assertDirectiveWellFormed(input.stop);
  if (input.stop.channel !== 'sms' && input.stop.channel !== 'all') {
    throw new SuppressionInvariantError('a mid-thread texting STOP must scope sms or all');
  }
  if (input.stop.tenantId !== input.tenantId) {
    throw new SuppressionInvariantError('STOP directive tenant does not match the thread');
  }
  requireRef(input.threadId, 'threadId');
  requireRef(input.personRef, 'personRef');
  const detectedAt = instantOf(input.detectedAt, 'detectedAt');
  if (!Number.isSafeInteger(input.continueWithinMinutes) || input.continueWithinMinutes < 1) {
    throw new SuppressionInvariantError('continueWithinMinutes must be a positive integer');
  }
  if (!Number.isSafeInteger(input.stopConfirmationsSent) || input.stopConfirmationsSent < 0) {
    throw new SuppressionInvariantError('stopConfirmationsSent must be a non-negative integer');
  }
  const stopConfirmation = !input.confirmationPermitted
    ? 'not-permitted'
    : input.stopConfirmationsSent >= 1
      ? 'already-confirmed'
      : 'send-single-confirmation';
  if (input.matterRef === null) {
    return {
      textingHalted: true,
      inboundRemainsReadable: true,
      stopConfirmation,
      continuation: null,
      escalation: null,
      matterLog: null,
    };
  }
  const matterRef = input.matterRef;
  const directives = [...input.directives, input.stop];
  const allowed = input.candidates.filter((candidate) => {
    requireRef(candidate.endpointRef, 'candidate endpointRef');
    if (!candidate.consented || !candidate.available) return false;
    if (candidate.channel === 'voice') return true;
    if (channelMatches(input.stop.channel, candidate.channel)) return false;
    return !evaluateSuppression(
      {
        tenantId: input.tenantId,
        personRef: input.personRef,
        endpointRef: candidate.endpointRef,
        channel: candidate.channel,
        purpose: 'treatment',
        urgency: input.urgency,
        attemptAt: input.detectedAt,
      },
      directives,
    ).suppressed;
  });
  const chosen = continuationPreference
    .map((channel) => allowed.find((candidate) => candidate.channel === channel))
    .find((candidate) => candidate !== undefined);
  if (chosen === undefined) {
    return {
      textingHalted: true,
      inboundRemainsReadable: true,
      stopConfirmation,
      continuation: null,
      escalation: {
        tenantId: input.tenantId,
        kind: 'no-reachable-channel',
        idempotencyKey: JSON.stringify([
          input.tenantId,
          'no-reachable-channel',
          input.threadId,
          matterRef,
          input.stop.directiveId,
        ]),
        threadId: input.threadId,
        subjectRef: input.personRef,
        reason: 'STOP halted texting with an open clinical matter and no consented channel remains',
        evidenceRefs: [input.stop.evidenceRef],
        risk: 'urgent',
        openedAt: input.detectedAt,
        ownerHint: 'practice-manager-physician-review',
      },
      matterLog: {
        matterRef,
        event: 'no-reachable-channel',
        stopDirectiveId: input.stop.directiveId,
        at: input.detectedAt,
      },
    };
  }
  return {
    textingHalted: true,
    inboundRemainsReadable: true,
    stopConfirmation,
    continuation: {
      channel: chosen.channel,
      endpointRef: chosen.endpointRef,
      matterRef,
      dueAt: new Date(detectedAt + input.continueWithinMinutes * 60_000).toISOString(),
      ownerHint: input.ownerHint,
    },
    escalation: null,
    matterLog: {
      matterRef,
      event: 'continued-via-allowed-channel',
      stopDirectiveId: input.stop.directiveId,
      at: input.detectedAt,
    },
  };
}
