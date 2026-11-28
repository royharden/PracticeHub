/**
 * V2 inbound disposition (WP-044). Contract: docs/contracts/thread-api-v2.md.
 *
 * Correlation = tenant + provider + provider event key + receiving address +
 * authority epoch. An inbound attaches to a person only when exactly one person
 * matches AND endpoint ownership is verified at the current epoch; everything else
 * is quarantined (unmatched / disputed / reverification-required) with an unowned,
 * pooled WorkItem and a running first_response timer — never attached by best
 * guess, never zero SLA exposure. Urgency is an input fact (the classifier is
 * WP-045); uncertain or absent urgency fails safe to urgent. The after-hours
 * auto-ack is a gated safe template and never emits an event that satisfies,
 * pauses, or resolves a clock.
 */

import { createHash } from 'node:crypto';

import {
  dueAtFor,
  type SlaPolicy,
  type WorkItemEvent,
  type WorkItemOpen,
  type WorkItemRisk,
} from '@practicehub/events';

import {
  pickInboundAutoAck,
  resolveApprovedTemplate,
  templateBlockedWork,
} from './template-policy.js';
import type {
  ApprovedTemplate,
  IdentityPosture,
  RailId,
  ThreadChannel,
  Urgency,
  VisibleWorkKind,
  VisibleWorkRequest,
} from './v2-contract.js';

export class InboundRoutingError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'InboundRoutingError';
  }
}

export type InboundSource = RailId | 'webchat';

/** Versioned urgency fact produced upstream (WP-045 classifier or keyword screen). */
export interface UrgencyFact {
  readonly level: 'urgent' | 'routine' | 'uncertain';
  readonly rulesetVersion: string;
  readonly source: string;
}

export const proxyScopes = ['scheduling', 'billing', 'clinical', 'general'] as const;
export type ProxyScope = (typeof proxyScopes)[number];

export interface ProxyClaim {
  /** The proxy (e.g. caregiver) who authored the message. */
  readonly actorRef: string;
  /** The patient the message is about. */
  readonly subjectRef: string;
  readonly relationship: string;
  readonly authorityRef: string;
  readonly status: 'active' | 'revoked' | 'expired' | 'insufficient';
  readonly scopes: readonly ProxyScope[];
}

export interface EndpointOwnership {
  readonly personRef: string;
  readonly status: 'verified' | 'unverified' | 'disputed' | 'reverification-required';
  readonly verifiedAtEpoch: number | null;
}

export interface IntakeRouting {
  readonly poolId: string;
  readonly serviceTier: string;
  /** Effective intake SLA policy; its first_response target starts the clock. */
  readonly policy: SlaPolicy;
}

export interface PriorDelivery {
  readonly correlationKey: string;
  readonly contentRef: string;
}

export interface InboundRoutingInput {
  readonly tenantId: string;
  readonly source: InboundSource;
  readonly providerEventKey: string;
  readonly receivingAddressRef: string;
  readonly endpointRef: string;
  readonly channel: ThreadChannel;
  readonly receivedAt: string;
  readonly contentRef: string;
  /** Current authority epoch of the receiving address/endpoint binding. */
  readonly authorityEpoch: number;
  /** Candidate persons for the sending endpoint (0, 1 or many). */
  readonly personMatches: readonly string[];
  readonly endpointOwnership: EndpointOwnership | null;
  readonly proxy: ProxyClaim | null;
  /** Staff/classifier fact about what the message is about; null = unknown. */
  readonly messageScope: ProxyScope | null;
  readonly urgency: UrgencyFact | null;
  /** Location after-hours state (location calendar owned upstream). */
  readonly afterHours: boolean;
  /** Outbound STOP is in force for this endpoint/channel. */
  readonly stopActive: boolean;
  readonly intake: IntakeRouting;
  readonly templates: readonly ApprovedTemplate[];
  readonly priorDeliveries: readonly PriorDelivery[];
}

export const quarantineReasons = [
  'no-person-match',
  'multiple-person-matches',
  'endpoint-unverified',
  'endpoint-epoch-stale',
  'endpoint-owner-mismatch',
  'endpoint-disputed',
  'endpoint-reverification-required',
  'proxy-sender-unverified',
  'proxy-authority-invalid',
] as const;
export type QuarantineReason = (typeof quarantineReasons)[number];

export const proxyFlags = [
  'proxy-authored',
  'out-of-proxy-scope',
  'proxy-sender-unverified',
  'proxy-authority-revoked',
  'proxy-authority-expired',
  'proxy-authority-insufficient',
] as const;
export type ProxyFlag = (typeof proxyFlags)[number];

export interface UrgencyScreen {
  readonly effective: Urgency;
  readonly inputLevel: UrgencyFact['level'] | null;
  /** True when uncertain/absent urgency was treated as urgent. */
  readonly failSafe: boolean;
  readonly rulesetVersion: string | null;
  readonly source: string | null;
}

export interface AutoAckPlan {
  readonly templateRef: string;
  readonly version: string;
  readonly channel: ThreadChannel;
  readonly endpointRef: string;
  readonly idempotencyKey: string;
  readonly purpose: 'treatment';
  readonly urgency: Urgency;
  /** An automated acknowledgement is never a human response or closure. */
  readonly countsAsHumanResponse: false;
  /** When the ack was planned (REQ-COMM-033 AC1 business hours / AC2 after hours). */
  readonly occasion: 'after-hours' | 'business-hours';
  /** Urgent or fail-safe content: the ack is an emergency redirect at any hour. */
  readonly emergencyRedirect: boolean;
}

export interface InboundRoutingDecision {
  readonly correlationKey: string;
  readonly receivedAt: string;
  readonly duplicate: boolean;
  readonly identityPosture: IdentityPosture;
  readonly quarantineReason: QuarantineReason | null;
  /** Verified owner of the sending endpoint, when matched. */
  readonly senderRef: string | null;
  /** Patient subject (distinct from the proxy actor). */
  readonly subjectRef: string | null;
  /** Author of the message; a proxy is never merged into the patient's voice. */
  readonly actorRef: string | null;
  /** Non-null only for a fully matched, authorized inbound. */
  readonly attachToSubjectRef: string | null;
  readonly attribution: 'self' | 'proxy' | 'unknown';
  /** Relationship and authority recorded from the ProxyClaim (REQ-COMM-010 AC1). */
  readonly proxyRelationship: string | null;
  readonly proxyAuthorityRef: string | null;
  readonly proxyFlags: readonly ProxyFlag[];
  readonly detailBlocked: boolean;
  /** Routing never widens proxy access, even for urgent escalation. */
  readonly accessWidened: false;
  readonly clinicalEscalation: boolean;
  readonly urgency: UrgencyScreen;
  readonly escalation: 'page-oncall' | 'urgent-queue' | 'none';
  /** Inbound stays readable for triage even after STOP. */
  readonly readableForTriage: true;
  readonly outboundSuppressed: boolean;
  readonly quarantineThreadId: string | null;
  readonly workItemOpen: WorkItemOpen | null;
  readonly timerEvents: readonly WorkItemEvent[];
  readonly visibleWork: readonly VisibleWorkRequest[];
  readonly autoAck: AutoAckPlan | null;
  readonly autoAckSkipped:
    'not-after-hours' | 'duplicate' | 'stop-active' | 'template-blocked' | null;
}

const zInstantPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

function required(value: string, field: string): void {
  if (value.trim() === '') throw new InboundRoutingError(`${field} is required`);
}

/** Deterministic correlation key (tenant, provider, event, receiving address, epoch). */
export function inboundCorrelationKey(input: {
  readonly tenantId: string;
  readonly source: InboundSource;
  readonly providerEventKey: string;
  readonly receivingAddressRef: string;
  readonly authorityEpoch: number;
}): string {
  return JSON.stringify([
    input.tenantId,
    input.source,
    input.providerEventKey,
    input.receivingAddressRef,
    input.authorityEpoch,
  ]);
}

const shortHash = (value: string): string =>
  createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 24);

interface SenderResolution {
  readonly posture: IdentityPosture;
  readonly senderRef: string | null;
  readonly reason: QuarantineReason | null;
}

function resolveSender(input: InboundRoutingInput): SenderResolution {
  const ownership = input.endpointOwnership;
  if (ownership?.status === 'disputed') {
    return { posture: 'disputed', senderRef: null, reason: 'endpoint-disputed' };
  }
  if (ownership?.status === 'reverification-required') {
    return {
      posture: 'reverification-required',
      senderRef: null,
      reason: 'endpoint-reverification-required',
    };
  }
  if (
    ownership?.status === 'verified' &&
    ownership.verifiedAtEpoch !== null &&
    ownership.verifiedAtEpoch !== input.authorityEpoch
  ) {
    return { posture: 'reverification-required', senderRef: null, reason: 'endpoint-epoch-stale' };
  }
  const matches = [...new Set(input.personMatches)];
  if (matches.length === 0) {
    return { posture: 'unmatched', senderRef: null, reason: 'no-person-match' };
  }
  if (matches.length > 1) {
    return { posture: 'unmatched', senderRef: null, reason: 'multiple-person-matches' };
  }
  const only = matches[0] as string;
  if (ownership === null || ownership.status !== 'verified' || ownership.verifiedAtEpoch === null) {
    return { posture: 'unmatched', senderRef: null, reason: 'endpoint-unverified' };
  }
  if (ownership.personRef !== only) {
    return { posture: 'disputed', senderRef: null, reason: 'endpoint-owner-mismatch' };
  }
  return { posture: 'matched', senderRef: only, reason: null };
}

function screenUrgency(fact: UrgencyFact | null): UrgencyScreen {
  if (fact !== null) {
    required(fact.rulesetVersion, 'urgency.rulesetVersion');
    required(fact.source, 'urgency.source');
  }
  const routine = fact?.level === 'routine';
  return {
    effective: routine ? 'routine' : 'urgent',
    inputLevel: fact?.level ?? null,
    failSafe: fact === null || fact.level === 'uncertain',
    rulesetVersion: fact?.rulesetVersion ?? null,
    source: fact?.source ?? null,
  };
}

function validate(input: InboundRoutingInput): void {
  for (const [field, value] of [
    ['tenantId', input.tenantId],
    ['providerEventKey', input.providerEventKey],
    ['receivingAddressRef', input.receivingAddressRef],
    ['endpointRef', input.endpointRef],
    ['contentRef', input.contentRef],
    ['intake.poolId', input.intake.poolId],
    ['intake.serviceTier', input.intake.serviceTier],
  ] as const) {
    required(value, field);
  }
  if (!zInstantPattern.test(input.receivedAt) || !Number.isFinite(Date.parse(input.receivedAt))) {
    throw new InboundRoutingError('receivedAt must be an ISO UTC instant (…Z)');
  }
  if (!Number.isSafeInteger(input.authorityEpoch) || input.authorityEpoch < 1) {
    throw new InboundRoutingError('authorityEpoch must be a positive integer');
  }
  if (input.proxy !== null && input.proxy.actorRef === input.proxy.subjectRef) {
    throw new InboundRoutingError('a proxy actor must be distinct from the patient subject');
  }
  if (input.proxy !== null) {
    // REQ-COMM-010 AC1: the relationship and authority are recorded, so both are required.
    required(input.proxy.relationship, 'proxy.relationship');
    required(input.proxy.authorityRef, 'proxy.authorityRef');
  }
}

/** Route one inbound delivery to a deterministic, idempotent disposition. */
export function routeInboundV2(input: InboundRoutingInput): InboundRoutingDecision {
  validate(input);
  const correlationKey = inboundCorrelationKey(input);
  const prior = input.priorDeliveries.find((entry) => entry.correlationKey === correlationKey);
  if (prior !== undefined && prior.contentRef !== input.contentRef) {
    throw new InboundRoutingError('duplicate provider delivery changed its content');
  }
  const duplicate = prior !== undefined;
  const urgency = screenUrgency(input.urgency);
  const sender = resolveSender(input);

  let posture = sender.posture;
  let reason = sender.reason;
  let subjectRef: string | null = sender.senderRef;
  let attachToSubjectRef: string | null = sender.senderRef;
  let attribution: InboundRoutingDecision['attribution'] =
    sender.senderRef === null ? 'unknown' : 'self';
  const flags: ProxyFlag[] = [];
  let detailBlocked = false;

  const proxy = input.proxy;
  if (proxy !== null) {
    attribution = 'proxy';
    subjectRef = proxy.subjectRef;
    attachToSubjectRef = null;
    if (sender.senderRef === null || sender.senderRef !== proxy.actorRef) {
      // A caregiver texting from a number not verified as theirs is held for
      // verification rather than treated as authorized (REQ-COMM-010 EX4).
      flags.push('proxy-sender-unverified');
      detailBlocked = true;
      if (posture === 'matched') posture = 'unmatched';
      reason = 'proxy-sender-unverified';
    } else if (proxy.status !== 'active') {
      flags.push(`proxy-authority-${proxy.status}`);
      detailBlocked = true;
      posture = 'reverification-required';
      reason = 'proxy-authority-invalid';
    } else {
      flags.push('proxy-authored');
      if (input.messageScope === null || !proxy.scopes.includes(input.messageScope)) {
        flags.push('out-of-proxy-scope');
      }
      attachToSubjectRef = proxy.subjectRef;
    }
  }
  const quarantined = attachToSubjectRef === null;
  const actorRef = proxy !== null ? proxy.actorRef : sender.senderRef;
  const urgent = urgency.effective === 'urgent';
  const clinicalEscalation =
    urgent && (detailBlocked || flags.includes('out-of-proxy-scope') || quarantined);

  const hash = shortHash(correlationKey);
  const quarantineThreadId = quarantined ? `thread-intake-${hash}` : null;
  let workItemOpen: WorkItemOpen | null = null;
  let timerEvents: readonly WorkItemEvent[] = [];
  const visibleWork: VisibleWorkRequest[] = [];

  if (quarantined && !duplicate && quarantineThreadId !== null) {
    const workItemId = `inbound-${hash}`;
    const responseDueAt = dueAtFor(input.intake.policy, 'first_response', input.receivedAt);
    const risk: WorkItemRisk = urgent ? 'urgent' : posture === 'unmatched' ? 'routine' : 'elevated';
    const kind: VisibleWorkKind =
      posture === 'unmatched' && reason !== 'proxy-sender-unverified'
        ? 'unmatched-intake'
        : 'identity-reverification';
    workItemOpen = {
      workItemId,
      origin: 'thread',
      subjectRef: `thread:${quarantineThreadId}`,
      purpose: kind,
      risk,
      serviceTier: input.intake.serviceTier,
      slaPolicyId: input.intake.policy.policyId,
      policyVersion: input.intake.policy.version,
      responseDueAt,
      poolId: input.intake.poolId,
      openedAt: input.receivedAt,
    };
    // Mirrors the WP-022 store's unmatched first-touch open sequence exactly.
    timerEvents = [
      { workItemId, eventSeq: 1, eventType: 'opened', occurredAt: input.receivedAt },
      { workItemId, eventSeq: 2, eventType: 'queued', occurredAt: input.receivedAt },
      {
        workItemId,
        eventSeq: 3,
        eventType: 'timer_started',
        occurredAt: input.receivedAt,
        timerType: 'first_response',
        dueAt: responseDueAt,
      },
    ];
    visibleWork.push({
      tenantId: input.tenantId,
      kind,
      idempotencyKey: JSON.stringify([input.tenantId, kind, correlationKey]),
      threadId: quarantineThreadId,
      subjectRef: posture === 'unmatched' ? null : subjectRef,
      reason: [reason ?? 'quarantined', ...flags].join(','),
      evidenceRefs: [input.contentRef, `endpoint:${input.endpointRef}`],
      risk,
      openedAt: input.receivedAt,
      ownerHint: input.intake.poolId,
    });
  }

  let autoAck: AutoAckPlan | null = null;
  let autoAckSkipped: InboundRoutingDecision['autoAckSkipped'] = null;
  // Every non-duplicate inbound is acknowledged at any hour (REQ-COMM-033): urgent
  // content always gets an emergency redirect; routine business-hours inbound gets
  // the disclosed-SLA ack. Paging/queue escalation is decided separately below.
  if (duplicate) {
    autoAckSkipped = 'duplicate';
  } else if (input.stopActive && input.channel === 'sms') {
    autoAckSkipped = 'stop-active';
  } else {
    const chosen = pickInboundAutoAck({
      effectiveUrgency: urgency.effective,
      identityPosture: quarantined ? posture : 'matched',
      afterHours: input.afterHours,
    });
    const gate = resolveApprovedTemplate(input.templates, {
      templateRef: chosen.templateRef,
      version: chosen.version,
      channel: input.channel,
      purpose: 'treatment',
      autoAck: true,
    });
    const ackKey = JSON.stringify([input.tenantId, 'auto-ack', correlationKey]);
    if (gate.ok) {
      autoAck = {
        templateRef: gate.template.templateRef,
        version: gate.template.version,
        channel: input.channel,
        endpointRef: input.endpointRef,
        idempotencyKey: ackKey,
        purpose: 'treatment',
        urgency: urgency.effective,
        countsAsHumanResponse: false,
        occasion: input.afterHours ? 'after-hours' : 'business-hours',
        emergencyRedirect: urgent,
      };
    } else {
      autoAckSkipped = 'template-blocked';
      visibleWork.push(
        templateBlockedWork({
          tenantId: input.tenantId,
          refusal: gate,
          intentKey: ackKey,
          threadId: quarantineThreadId,
          subjectRef: quarantined ? null : subjectRef,
          openedAt: input.receivedAt,
          ownerHint: input.intake.poolId,
          risk: urgent ? 'urgent' : 'elevated',
        }),
      );
    }
  }

  return Object.freeze({
    correlationKey,
    receivedAt: input.receivedAt,
    duplicate,
    identityPosture: quarantined && posture === 'matched' ? 'unmatched' : posture,
    quarantineReason: quarantined ? reason : null,
    senderRef: sender.senderRef,
    subjectRef,
    actorRef,
    attachToSubjectRef,
    attribution,
    proxyRelationship: proxy?.relationship ?? null,
    proxyAuthorityRef: proxy?.authorityRef ?? null,
    proxyFlags: Object.freeze(flags),
    detailBlocked,
    accessWidened: false,
    clinicalEscalation: duplicate ? false : clinicalEscalation,
    urgency: Object.freeze(urgency),
    escalation: duplicate || !urgent ? 'none' : input.afterHours ? 'page-oncall' : 'urgent-queue',
    readableForTriage: true,
    outboundSuppressed: input.stopActive,
    quarantineThreadId,
    workItemOpen: workItemOpen === null ? null : Object.freeze(workItemOpen),
    timerEvents: Object.freeze(timerEvents),
    visibleWork: Object.freeze(visibleWork),
    autoAck: autoAck === null ? null : Object.freeze(autoAck),
    autoAckSkipped,
  });
}

export interface CertifiedMatch {
  readonly personRef: string;
  readonly certifiedBy: string;
  readonly certifiedAt: string;
  readonly evidenceRef: string;
  readonly authorityEpoch: number;
}

export interface ProspectiveLink {
  readonly inboundCorrelationKey: string;
  readonly personRef: string;
  readonly certifiedBy: string;
  readonly evidenceRef: string;
  /** The link applies from certification forward; the original is never rewritten. */
  readonly effectiveFrom: string;
  readonly originalPosture: IdentityPosture;
  readonly rewritesOriginal: false;
}

/**
 * A later certified identity match links a quarantined inbound prospectively,
 * with evidence, at the current authority epoch. The original decision object is
 * not modified and still records its original posture.
 */
export function linkCertifiedMatch(
  original: InboundRoutingDecision,
  match: CertifiedMatch,
  currentAuthorityEpoch: number,
): ProspectiveLink {
  if (original.attachToSubjectRef !== null) {
    throw new InboundRoutingError('an attached inbound needs no certified link');
  }
  required(match.personRef, 'personRef');
  required(match.certifiedBy, 'certifiedBy');
  required(match.evidenceRef, 'evidenceRef');
  if (!zInstantPattern.test(match.certifiedAt)) {
    throw new InboundRoutingError('certifiedAt must be an ISO UTC instant (…Z)');
  }
  if (Date.parse(match.certifiedAt) < Date.parse(original.receivedAt)) {
    throw new InboundRoutingError('a certification cannot predate the inbound it links');
  }
  if (match.authorityEpoch !== currentAuthorityEpoch) {
    throw new InboundRoutingError('certification is not at the current authority epoch');
  }
  return Object.freeze({
    inboundCorrelationKey: original.correlationKey,
    personRef: match.personRef,
    certifiedBy: match.certifiedBy,
    evidenceRef: match.evidenceRef,
    effectiveFrom: match.certifiedAt,
    originalPosture: original.identityPosture,
    rewritesOriginal: false,
  });
}
