/**
 * On-call page transport (WP-044; FWD-ONCALL-044-PAGE). WP-023 decides WHO is
 * on call (`resolveOnCall`); this module decides HOW the page travels and what
 * happens when it does not land or is not acknowledged.
 *
 * Deterministic planners over injected ports: every page carries an idempotency
 * key derived from (tenant, incident, audience, tier, target, transport), so a
 * replay re-issues the same effects. A null on-call resolution is a critical
 * coverage gap, never a silent skip; primary transport failure falls back to
 * voice; total failure escalates to leadership; an exhausted chain pages all
 * managers, hands off to the answering service and opens an incident with the
 * full unacknowledged timeline. Only a clinical acknowledgement stops paging.
 */

import {
  addSeconds,
  buildMorningHandoff,
  resolveOnCall,
  type ContextPackage,
  type CoverageHandoff,
  type OnCallSlot,
  type WorkItemRisk,
} from '@practicehub/events';

import { NO_HUMAN_REACHED_GUIDANCE } from './template-policy.js';
import type { VisibleWorkKind, VisibleWorkRequest } from './v2-contract.js';

export class PagingError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'PagingError';
  }
}

export const pageTransports = ['push', 'sms', 'voice', 'email'] as const;
export type PageTransport = (typeof pageTransports)[number];
export type PageTransportResult = 'delivered' | 'failed' | 'vendor-down';
export type PageAudience = 'tier' | 'leadership' | 'page-all';

export interface PageTier {
  readonly tierIndex: number;
  readonly label: string;
  readonly slots: readonly OnCallSlot[];
  readonly requiredServiceScope?: string;
}

export interface PagingPolicy {
  readonly ackTimeoutMinutes: number;
  readonly primaryTransport: 'push' | 'sms';
  /** Ordered fallbacks; must include voice (REQ-COMM-001 EX5). */
  readonly alternateTransports: readonly PageTransport[];
  readonly tiers: readonly PageTier[];
  readonly leadershipRefs: readonly string[];
  readonly managerRefs: readonly string[];
  readonly answeringServiceRef: string;
  readonly answeringServiceScriptRef: string;
}

export interface PageIncident {
  readonly tenantId: string;
  readonly incidentKey: string;
  readonly threadId: string | null;
  readonly workItemId: string;
  readonly subjectRef: string | null;
  /** The member's callback path handed to the answering service. */
  readonly memberCallbackRef: string;
  readonly contextPackageRef: string;
  readonly openedAt: string;
}

export interface PageSend {
  readonly idempotencyKey: string;
  readonly tenantId: string;
  readonly incidentKey: string;
  readonly audience: PageAudience;
  readonly tierIndex: number | null;
  readonly targetRef: string;
  readonly transport: PageTransport;
  readonly contextPackageRef: string;
  readonly sentAt: string;
}

export interface AnsweringServiceHandoff {
  readonly idempotencyKey: string;
  readonly tenantId: string;
  readonly incidentKey: string;
  readonly answeringServiceRef: string;
  readonly memberCallbackRef: string;
  readonly scriptRef: string;
  readonly handedOffAt: string;
}

export interface PagingPorts {
  sendPage(send: PageSend): Promise<PageTransportResult>;
  handoffToAnsweringService(handoff: AnsweringServiceHandoff): Promise<'accepted' | 'unreachable'>;
}

export interface PageAttemptRecord {
  readonly idempotencyKey: string;
  readonly audience: PageAudience;
  readonly tierIndex: number | null;
  readonly targetRef: string;
  readonly transport: PageTransport;
  readonly at: string;
  readonly result: PageTransportResult;
}

export type TimelineOutcome =
  | 'awaiting-ack'
  | 'no-ack'
  | 'undeliverable'
  | 'coverage-gap'
  | 'acknowledged'
  | 'stopped'
  | 'notified';

export interface PageTimelineEntry {
  readonly audience: PageAudience;
  readonly tierIndex: number | null;
  readonly targetRef: string | null;
  readonly pagedAt: string;
  readonly ackDueAt: string | null;
  readonly deliveredVia: PageTransport | null;
  readonly outcome: TimelineOutcome;
}

export interface UnacknowledgedEntry {
  readonly audience: PageAudience;
  readonly tierIndex: number | null;
  readonly targetRef: string | null;
  readonly pagedAt: string;
  readonly outcome: TimelineOutcome;
  readonly noAckSeconds: number;
}

export interface PagingState {
  readonly incident: PageIncident;
  readonly status: 'paging' | 'acknowledged' | 'chain-exhausted' | 'no-human-reached';
  readonly currentTier: number | null;
  readonly attempts: readonly PageAttemptRecord[];
  readonly timeline: readonly PageTimelineEntry[];
  readonly visibleWork: readonly VisibleWorkRequest[];
  readonly acknowledgement: {
    readonly responderRef: string;
    readonly at: string;
    readonly tierIndex: number | null;
  } | null;
  readonly nonClinicalAcks: readonly { readonly responderRef: string; readonly at: string }[];
  /** Set when the primary paging path itself failed or its vendor was down. */
  readonly primaryPathFailed: boolean;
  readonly answeringService: 'not-engaged' | 'accepted' | 'unreachable';
  readonly memberGuidance: { readonly templateRef: string; readonly version: string } | null;
  readonly incidentTimeline: readonly UnacknowledgedEntry[] | null;
}

const zInstantPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

function assertInstant(value: string, label: string): number {
  if (!zInstantPattern.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new PagingError(`${label} must be an ISO UTC instant (…Z)`);
  }
  return Date.parse(value);
}

export function assertPagingPolicy(policy: PagingPolicy): void {
  if (!Number.isFinite(policy.ackTimeoutMinutes) || policy.ackTimeoutMinutes <= 0) {
    throw new PagingError('ackTimeoutMinutes must be positive');
  }
  if (policy.tiers.length === 0) throw new PagingError('a paging chain needs at least one tier');
  policy.tiers.forEach((tier, index) => {
    if (tier.tierIndex !== index) throw new PagingError('tiers must be ordered 0..n-1');
  });
  if (!policy.alternateTransports.includes('voice')) {
    throw new PagingError('alternate transports must include voice');
  }
  if (policy.alternateTransports.includes(policy.primaryTransport)) {
    throw new PagingError('an alternate transport must differ from the primary');
  }
  if (policy.leadershipRefs.length === 0 || policy.managerRefs.length === 0) {
    throw new PagingError('leadership and manager fallbacks must be provisioned');
  }
  if (policy.answeringServiceRef.trim() === '' || policy.answeringServiceScriptRef.trim() === '') {
    throw new PagingError('answering-service handoff must be provisioned');
  }
}

/** Deterministic page effect key. */
export function pageKey(
  incident: PageIncident,
  audience: PageAudience,
  tierIndex: number | null,
  targetRef: string,
  transport: PageTransport,
): string {
  return JSON.stringify([
    incident.tenantId,
    incident.incidentKey,
    audience,
    tierIndex,
    targetRef,
    transport,
  ]);
}

function work(
  incident: PageIncident,
  kind: VisibleWorkKind,
  discriminator: string,
  reason: string,
  risk: WorkItemRisk,
  at: string,
  evidenceRefs: readonly string[],
  ownerHint: string | null,
): VisibleWorkRequest {
  return {
    tenantId: incident.tenantId,
    kind,
    idempotencyKey: JSON.stringify([incident.tenantId, kind, incident.incidentKey, discriminator]),
    threadId: incident.threadId,
    subjectRef: incident.subjectRef,
    reason,
    evidenceRefs: [incident.contextPackageRef, ...evidenceRefs],
    risk,
    openedAt: at,
    ownerHint,
  };
}

async function deliverLadder(
  ports: PagingPorts,
  policy: PagingPolicy,
  state: PagingState,
  target: {
    readonly audience: PageAudience;
    readonly tierIndex: number | null;
    readonly ref: string;
  },
  at: string,
): Promise<{ readonly state: PagingState; readonly via: PageTransport | null }> {
  const attempts = [...state.attempts];
  let primaryPathFailed = state.primaryPathFailed;
  let via: PageTransport | null = null;
  for (const transport of [policy.primaryTransport, ...policy.alternateTransports]) {
    const idempotencyKey = pageKey(
      state.incident,
      target.audience,
      target.tierIndex,
      target.ref,
      transport,
    );
    const result = await ports.sendPage({
      idempotencyKey,
      tenantId: state.incident.tenantId,
      incidentKey: state.incident.incidentKey,
      audience: target.audience,
      tierIndex: target.tierIndex,
      targetRef: target.ref,
      transport,
      contextPackageRef: state.incident.contextPackageRef,
      sentAt: at,
    });
    attempts.push({
      idempotencyKey,
      audience: target.audience,
      tierIndex: target.tierIndex,
      targetRef: target.ref,
      transport,
      at,
      result,
    });
    if (transport === policy.primaryTransport && result !== 'delivered') primaryPathFailed = true;
    if (result === 'delivered') {
      via = transport;
      break;
    }
  }
  return { state: { ...state, attempts, primaryPathFailed }, via };
}

async function notifyLeadership(
  ports: PagingPorts,
  policy: PagingPolicy,
  state: PagingState,
  at: string,
): Promise<PagingState> {
  let next = state;
  for (const ref of [...policy.leadershipRefs].sort()) {
    const delivered = await deliverLadder(
      ports,
      policy,
      next,
      { audience: 'leadership', tierIndex: null, ref },
      at,
    );
    next = {
      ...delivered.state,
      timeline: [
        ...delivered.state.timeline,
        {
          audience: 'leadership',
          tierIndex: null,
          targetRef: ref,
          pagedAt: at,
          ackDueAt: null,
          deliveredVia: delivered.via,
          outcome: delivered.via === null ? 'undeliverable' : 'notified',
        },
      ],
    };
  }
  return next;
}

/** Page tiers from `fromTier` onward until one is delivered, else exhaust the chain. */
async function pageFromTier(
  ports: PagingPorts,
  policy: PagingPolicy,
  state: PagingState,
  fromTier: number,
  at: string,
): Promise<PagingState> {
  let next = state;
  for (let index = fromTier; index < policy.tiers.length; index += 1) {
    const tier = policy.tiers[index] as PageTier;
    const resolved = resolveOnCall(tier.slots, {
      atIso: at,
      ...(tier.requiredServiceScope === undefined
        ? {}
        : { requiredServiceScope: tier.requiredServiceScope }),
    });
    if (resolved === null) {
      next = {
        ...next,
        timeline: [
          ...next.timeline,
          {
            audience: 'tier',
            tierIndex: index,
            targetRef: null,
            pagedAt: at,
            ackDueAt: null,
            deliveredVia: null,
            outcome: 'coverage-gap',
          },
        ],
        visibleWork: [
          ...next.visibleWork,
          work(
            next.incident,
            'coverage-gap',
            `tier-${index}`,
            `no qualified on-call for tier ${tier.label}`,
            'critical',
            at,
            [],
            policy.leadershipRefs[0] ?? null,
          ),
        ],
      };
      next = await notifyLeadership(ports, policy, next, at);
      continue;
    }
    const delivered = await deliverLadder(
      ports,
      policy,
      next,
      { audience: 'tier', tierIndex: index, ref: resolved.ownerRef },
      at,
    );
    next = delivered.state;
    if (delivered.via === null) {
      next = {
        ...next,
        timeline: [
          ...next.timeline,
          {
            audience: 'tier',
            tierIndex: index,
            targetRef: resolved.ownerRef,
            pagedAt: at,
            ackDueAt: null,
            deliveredVia: null,
            outcome: 'undeliverable',
          },
        ],
        visibleWork: [
          ...next.visibleWork,
          work(
            next.incident,
            'page-failure',
            `tier-${index}`,
            `every page transport failed for tier ${tier.label}`,
            'critical',
            at,
            [`slot:${resolved.slotId}`],
            policy.leadershipRefs[0] ?? null,
          ),
        ],
      };
      next = await notifyLeadership(ports, policy, next, at);
      continue;
    }
    return {
      ...next,
      currentTier: index,
      timeline: [
        ...next.timeline,
        {
          audience: 'tier',
          tierIndex: index,
          targetRef: resolved.ownerRef,
          pagedAt: at,
          ackDueAt: addSeconds(at, policy.ackTimeoutMinutes * 60),
          deliveredVia: delivered.via,
          outcome: 'awaiting-ack',
        },
      ],
    };
  }
  return exhaustChain(ports, policy, { ...next, currentTier: null }, at);
}

/** The full unacknowledged timeline as of `at` (REQ-COMM-040 AC2). */
export function unacknowledgedTimeline(
  state: PagingState,
  at: string,
): readonly UnacknowledgedEntry[] {
  const atMs = assertInstant(at, 'at');
  return state.timeline
    .filter((entry) => entry.outcome !== 'acknowledged' && entry.outcome !== 'stopped')
    .map((entry) => ({
      audience: entry.audience,
      tierIndex: entry.tierIndex,
      targetRef: entry.targetRef,
      pagedAt: entry.pagedAt,
      outcome: entry.outcome,
      noAckSeconds: Math.max(0, (atMs - Date.parse(entry.pagedAt)) / 1000),
    }));
}

async function exhaustChain(
  ports: PagingPorts,
  policy: PagingPolicy,
  state: PagingState,
  at: string,
): Promise<PagingState> {
  let next = state;
  for (const ref of [...policy.managerRefs].sort()) {
    const delivered = await deliverLadder(
      ports,
      policy,
      next,
      { audience: 'page-all', tierIndex: null, ref },
      at,
    );
    next = {
      ...delivered.state,
      timeline: [
        ...delivered.state.timeline,
        {
          audience: 'page-all',
          tierIndex: null,
          targetRef: ref,
          pagedAt: at,
          ackDueAt: null,
          deliveredVia: delivered.via,
          outcome: delivered.via === null ? 'undeliverable' : 'awaiting-ack',
        },
      ],
    };
  }
  const handoff = await ports.handoffToAnsweringService({
    idempotencyKey: JSON.stringify([
      next.incident.tenantId,
      next.incident.incidentKey,
      'answering-service',
      policy.answeringServiceRef,
    ]),
    tenantId: next.incident.tenantId,
    incidentKey: next.incident.incidentKey,
    answeringServiceRef: policy.answeringServiceRef,
    memberCallbackRef: next.incident.memberCallbackRef,
    scriptRef: policy.answeringServiceScriptRef,
    handedOffAt: at,
  });
  const incidentTimeline = unacknowledgedTimeline(next, at);
  const evidence = next.attempts.map((attempt) => attempt.idempotencyKey);
  if (handoff === 'unreachable') {
    return {
      ...next,
      status: 'no-human-reached',
      answeringService: 'unreachable',
      memberGuidance: {
        templateRef: NO_HUMAN_REACHED_GUIDANCE.templateRef,
        version: NO_HUMAN_REACHED_GUIDANCE.version,
      },
      incidentTimeline,
      visibleWork: [
        ...next.visibleWork,
        work(
          next.incident,
          'page-chain-exhausted',
          'no-human-reached',
          'no human reached: chain exhausted and answering service unreachable',
          'critical',
          at,
          evidence,
          policy.leadershipRefs[0] ?? null,
        ),
      ],
    };
  }
  return {
    ...next,
    status: 'chain-exhausted',
    answeringService: 'accepted',
    incidentTimeline,
    visibleWork: [
      ...next.visibleWork,
      work(
        next.incident,
        'page-chain-exhausted',
        'chain-exhausted',
        `escalation chain exhausted after ${incidentTimeline.length} unacknowledged entries`,
        'critical',
        at,
        evidence,
        policy.leadershipRefs[0] ?? null,
      ),
    ],
  };
}

/** Page the on-call chain immediately at `at` (the acknowledgement clock starts). */
export async function startPaging(
  ports: PagingPorts,
  policy: PagingPolicy,
  incident: PageIncident,
  at: string,
): Promise<PagingState> {
  assertPagingPolicy(policy);
  assertInstant(at, 'at');
  assertInstant(incident.openedAt, 'incident.openedAt');
  if (incident.incidentKey.trim() === '' || incident.memberCallbackRef.trim() === '') {
    throw new PagingError('incident key and member callback path are required');
  }
  const initial: PagingState = {
    incident,
    status: 'paging',
    currentTier: null,
    attempts: [],
    timeline: [],
    visibleWork: [],
    acknowledgement: null,
    nonClinicalAcks: [],
    primaryPathFailed: false,
    answeringService: 'not-engaged',
    memberGuidance: null,
    incidentTimeline: null,
  };
  return pageFromTier(ports, policy, initial, 0, at);
}

/**
 * Acknowledgement-clock expiry: the unacknowledged page stays in the timeline as
 * `no-ack` (the failed handoff remains visible) and the next tier is paged. A
 * no-op before the due instant or once paging has stopped.
 */
export async function onAckTimeout(
  ports: PagingPorts,
  policy: PagingPolicy,
  state: PagingState,
  now: string,
): Promise<PagingState> {
  const nowMs = assertInstant(now, 'now');
  if (state.status !== 'paging' || state.currentTier === null) return state;
  const index = state.timeline.findIndex(
    (entry) =>
      entry.audience === 'tier' &&
      entry.tierIndex === state.currentTier &&
      entry.outcome === 'awaiting-ack',
  );
  const current = state.timeline[index];
  if (current === undefined || current.ackDueAt === null) return state;
  if (nowMs < Date.parse(current.ackDueAt)) return state;
  const timeline = state.timeline.map((entry, position) =>
    position === index ? { ...entry, outcome: 'no-ack' as const } : entry,
  );
  return pageFromTier(ports, policy, { ...state, timeline }, state.currentTier + 1, now);
}

/**
 * Record an acknowledgement. The first clinical acknowledgement stops paging for
 * everyone else and records the ack time; a non-clinical acknowledgement is kept
 * but does not close the incident (REQ-COMM-040 EX2).
 */
export function acknowledgePage(
  state: PagingState,
  ack: { readonly responderRef: string; readonly at: string; readonly clinical: boolean },
): PagingState {
  const atMs = assertInstant(ack.at, 'ack.at');
  if (ack.responderRef.trim() === '') throw new PagingError('responderRef is required');
  if (atMs < Date.parse(state.incident.openedAt)) {
    throw new PagingError('an acknowledgement cannot predate the incident');
  }
  if (state.status === 'acknowledged') return state;
  if (!ack.clinical) {
    return {
      ...state,
      nonClinicalAcks: [...state.nonClinicalAcks, { responderRef: ack.responderRef, at: ack.at }],
    };
  }
  const own = state.timeline.find(
    (entry) => entry.targetRef === ack.responderRef && entry.outcome === 'awaiting-ack',
  );
  return {
    ...state,
    status: 'acknowledged',
    acknowledgement: {
      responderRef: ack.responderRef,
      at: ack.at,
      tierIndex: own?.tierIndex ?? null,
    },
    timeline: state.timeline.map((entry) => {
      if (entry.outcome !== 'awaiting-ack') return entry;
      return {
        ...entry,
        outcome: entry.targetRef === ack.responderRef ? 'acknowledged' : 'stopped',
      };
    }),
  };
}

const riskRank: Readonly<Record<WorkItemRisk, number>> = {
  critical: 0,
  urgent: 1,
  elevated: 2,
  routine: 3,
};

export interface OvernightThread {
  readonly threadId: string;
  readonly workItemId: string;
  readonly risk: WorkItemRisk;
  /** The thread's real ContextPackage; its timerState carries the inherited clocks. */
  readonly context: ContextPackage;
}

/**
 * Morning-handoff input for overnight threads, built with the WP-023
 * `buildMorningHandoff` artifact. Ordered by urgency (critical first), each entry
 * references the thread's ContextPackage; nothing is resolved or reassigned —
 * every item still requires human disposition.
 */
export function buildOvernightHandoff(input: {
  readonly handoffId: string;
  readonly fromOwnerRef: string | null;
  readonly toOwnerRef: string;
  readonly generatedAt: string;
  readonly threads: readonly OvernightThread[];
}): {
  readonly handoff: CoverageHandoff;
  readonly contexts: ReadonlyMap<string, ContextPackage>;
} {
  const contexts = new Map<string, ContextPackage>();
  const ordered = [...input.threads].sort(
    (left, right) =>
      riskRank[left.risk] - riskRank[right.risk] ||
      (left.workItemId < right.workItemId ? -1 : left.workItemId > right.workItemId ? 1 : 0),
  );
  const overnightItems = ordered.map((thread) => {
    if (!Array.isArray(thread.context.timerState)) {
      throw new PagingError(`overnight thread ${thread.threadId} lacks inherited timer state`);
    }
    const contextPackageRef = `context:thread:${thread.threadId}:${thread.workItemId}`;
    contexts.set(contextPackageRef, thread.context);
    return { workItemId: thread.workItemId, risk: thread.risk, contextPackageRef };
  });
  const handoff = buildMorningHandoff({
    handoffId: input.handoffId,
    fromOwnerRef: input.fromOwnerRef,
    toOwnerRef: input.toOwnerRef,
    overnightItems,
    generatedAt: input.generatedAt,
  });
  return { handoff, contexts };
}
