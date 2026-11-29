/**
 * WP-044 row items as composed flows (unit level, no database): unmatched-queue timers,
 * a wrong-person report, and a recycled number. Each flow runs the real inbound router,
 * endpoint-safety functions, preflight, quiet-hours and suppression evaluators and the
 * send orchestrator, so a directive or an epoch change made by one step is what blocks
 * the next. Rails are counting doubles; ports are in memory.
 */
import type { ConsentStateRow } from '@practicehub/consent';
import {
  computeTimerState,
  foldTimers,
  foldWorkItem,
  type SlaPolicy,
  type WorkItemEventType,
} from '@practicehub/events';
import { describe, expect, it } from 'vitest';

import {
  bindRecycledEndpoint,
  handleNewOwnershipSignal,
  reportWrongPerson,
  type WrongPersonReport,
} from './endpoint-safety.js';
import { routeInboundV2, type InboundRoutingInput } from './inbound-routing.js';
import { evaluateSendWindow } from './quiet-hours.js';
import { sendWithFailover, type SendPorts, type SendRail } from './send-orchestrator.js';
import { evaluateSuppression } from './suppression.js';
import { SAFE_AFTER_HOURS_TEMPLATES, sha256Hex } from './template-policy.js';
import type { ThreadV2 } from './thread-v2.js';
import {
  railContracts,
  type ApprovedTemplate,
  type IntentState,
  type ProviderResult,
  type RailEligibility,
  type RailId,
  type SendIntent,
  type SuppressionDirective,
  type VisibleWorkRequest,
} from './v2-contract.js';

const tenantId = 'northwind-synthetic';
const PATIENT = 'person:synthetic-patient-001';
const NEW_HOLDER = 'person:synthetic-holder-002';
const PHONE = 'synthetic-phone:flows-001';
const ADDRESS = 'synthetic-number:northwind-main';
const MORNING = '2026-09-12T14:00:00Z'; // 10:00 America/New_York

// ---------------------------------------------------------------------------
// Send side
// ---------------------------------------------------------------------------

function threadAt(epoch: number, personRef = PATIENT): ThreadV2 {
  return {
    tenantId,
    threadId: `thread-flows-${personRef === PATIENT ? 'patient' : 'holder'}`,
    personRef,
    workItemId: 'work-flows-1',
    channel: 'sms',
    purpose: 'treatment',
    ownerRef: 'guide-1',
    escalated: false,
    status: 'open',
    messages: [],
    resolutionDisposition: null,
    resolutionEvidenceRef: null,
    endpointRef: PHONE,
    identityPosture: 'matched',
    subjectRef: personRef,
    actorRef: personRef,
    proxyAuthorityRef: null,
    owningAddressRef: ADDRESS,
    authorityEpoch: epoch,
    historyCompleteness: 'complete',
    historyEvidenceRef: null,
  };
}

const content = 'Your care team has an update. Sign in to the portal to read it.';
const template: ApprovedTemplate = {
  templateRef: 'template:lab-ready',
  version: 'v1',
  state: 'approved',
  channels: ['sms'],
  purposes: ['treatment'],
  content,
  contentSha256: sha256Hex(content),
  mergeFields: [],
  approvedBy: ['compliance-privacy-officer', 'practice-manager'],
  approvedAt: '2026-09-01T00:00:00Z',
  synthetic: true,
};

function intentOn(thread: ThreadV2, name: string): SendIntent {
  return {
    tenantId,
    threadId: thread.threadId,
    messageId: `message-${name}`,
    intentSeq: 1,
    idempotencyKey: `intent-${name}`,
    personRef: thread.personRef,
    endpointRef: PHONE,
    channel: 'sms',
    purpose: 'treatment',
    urgency: 'routine',
    payloadRef: `payload:${name}`,
    templateRef: template.templateRef,
    templateVersion: template.version,
    owningAddressRef: ADDRESS,
    authorityEpoch: thread.authorityEpoch,
    requestedAt: MORNING,
    expiresAt: null,
  };
}

const consentFor = (personRef: string): ConsentStateRow => ({
  tenantId,
  personRef,
  scopeKey: 'communication|channel=sms|purpose=treatment',
  scopeType: 'communication',
  channel: 'sms',
  purpose: 'treatment',
  currentState: 'opted_in',
  effectiveAt: '2026-09-01T00:00:00Z',
  lastEventId: `consent-${personRef}`,
  quietHoursTz: 'America/New_York',
  jurisdiction: 'virtual',
  synthetic: true,
});

function eligible(railId: RailId): RailEligibility {
  return {
    railId,
    baaCovered: true,
    campaign: {
      state: 'registered',
      registryVersion: 'synthetic-10dlc-registry-v1',
      campaignRef: 'campaign:care-updates',
      purposes: ['treatment'],
    },
    sendAuthoritativeAddressRefs: [ADDRESS],
    health: 'healthy',
    upstreamRef: railId === 'RAIL-003' ? 'upstream:a' : 'upstream:b',
  };
}

/** One send through the real orchestrator, with the directives in force at the attempt. */
async function send(
  thread: ThreadV2,
  intent: SendIntent,
  directives: readonly SuppressionDirective[],
) {
  const railCalls: RailId[] = [];
  const work: VisibleWorkRequest[] = [];
  const states: IntentState[] = [];
  const rail = (railId: RailId): SendRail => ({
    send: (request) => {
      railCalls.push(railId);
      const result: ProviderResult = {
        providerClass: railContracts[railId].providerClass,
        providerContractVersion: railContracts[railId].contractVersion,
        railId,
        attemptId: request.attemptId,
        effectKey: `effect:${request.attemptId}`,
        receiptRef: null,
        status: 'accepted',
        effectState: 'landed',
        requiresReconciliation: false,
        retryAfterSeconds: null,
        synthetic: true,
      };
      return Promise.resolve(result);
    },
  });
  const ports: SendPorts = {
    persistIntent: () => Promise.resolve({ created: true, state: 'prepared' }),
    claimIntent: () => Promise.resolve(true),
    nextAttemptOrdinal: () => Promise.resolve(1),
    loadFacts: () =>
      Promise.resolve({
        consentState: intent.personRef === null ? null : consentFor(intent.personRef),
        carrierStopSet: false,
        directives,
        rails: [eligible('RAIL-003'), eligible('RAIL-004')],
        template,
        quietHoursOverride: null,
      }),
    appendConsentAudit: () => Promise.resolve(),
    recordDecision: () => Promise.resolve(),
    recordAttempt: () => Promise.resolve(),
    setIntentState: ({ state }) => {
      states.push(state);
      return Promise.resolve();
    },
    queueReconciliation: () => Promise.resolve(),
    openVisibleWork: (request) => {
      work.push(request);
      return Promise.resolve();
    },
    now: () => MORNING,
  };
  const out = await sendWithFailover({
    deps: { evaluateSendWindow, evaluateSuppression },
    ports,
    thread,
    intent,
    actorRef: 'guide-1',
    primary: { railId: 'RAIL-003', rail: rail('RAIL-003') },
    secondary: { railId: 'RAIL-004', rail: rail('RAIL-004') },
  });
  return { out, railCalls, work, states };
}

// ---------------------------------------------------------------------------
// Inbound side
// ---------------------------------------------------------------------------

const INBOUND_AT = '2026-01-16T03:00:00Z'; // after hours
const intakePolicy: SlaPolicy = {
  policyId: 'sla-synthetic-unmatched-intake',
  version: 1,
  effectiveOn: '2026-01-01',
  memberTier: 'unmatched-intake',
  hoursMode: 'after_hours',
  firstResponseTargetMinutes: 30,
  nextResponseTargetMinutes: 60,
  resolutionTargetMinutes: null,
  escalationChain: [],
  quietHoursExempt: false,
};

const inbound = (over: Partial<InboundRoutingInput> = {}): InboundRoutingInput => ({
  tenantId,
  source: 'RAIL-003',
  providerEventKey: 'evt-flows-001',
  receivingAddressRef: ADDRESS,
  endpointRef: PHONE,
  channel: 'sms',
  receivedAt: INBOUND_AT,
  contentRef: 'content:flows-inbound-001',
  authorityEpoch: 1,
  personMatches: [],
  endpointOwnership: null,
  proxy: null,
  messageScope: 'general',
  urgency: { level: 'routine', rulesetVersion: 'urgency-ruleset-synthetic-v1', source: 'keyword' },
  afterHours: true,
  stopActive: false,
  intake: {
    poolId: 'pool:synthetic-front-desk',
    serviceTier: 'unmatched-intake',
    policy: intakePolicy,
  },
  templates: SAFE_AFTER_HOURS_TEMPLATES,
  priorDeliveries: [],
  ...over,
});

const plusSeconds = (iso: string, seconds: number): string =>
  new Date(Date.parse(iso) + seconds * 1000).toISOString().replace('.000Z', 'Z');

const clockSatisfying: readonly WorkItemEventType[] = [
  'reply_sent',
  'timer_met',
  'timer_paused',
  'holding_reply',
  'resolved',
];

/** The quarantine work item and its timer, folded from the router's own events. */
function queueOf(decision: ReturnType<typeof routeInboundV2>) {
  const open = decision.workItemOpen;
  if (open === null) throw new Error('expected a quarantine work item');
  const item = foldWorkItem(open, decision.timerEvents);
  const [timer] = foldTimers(decision.timerEvents);
  if (timer === undefined) throw new Error('expected a first-response timer');
  return { open, item, timer };
}

describe('WP-044 unmatched-queue timers', () => {
  it('an unmatched inbound opens an unowned pooled item whose first-response timer breaches exactly at 30 minutes', () => {
    const decision = routeInboundV2(inbound());
    expect(decision).toMatchObject({
      identityPosture: 'unmatched',
      quarantineReason: 'no-person-match',
      attachToSubjectRef: null,
    });
    const { open, item, timer } = queueOf(decision);
    expect(open).toMatchObject({
      poolId: 'pool:synthetic-front-desk',
      purpose: 'unmatched-intake',
    });
    expect(item).toMatchObject({ ownerRef: null, hasSla: true });
    const due = plusSeconds(INBOUND_AT, 30 * 60);
    expect(open.responseDueAt).toBe(due);
    expect(timer).toMatchObject({ timerType: 'first_response', dueAt: due, state: 'running' });
    expect(computeTimerState(timer, plusSeconds(due, -1))).toBe('running');
    expect(computeTimerState(timer, due)).toBe('breached');
    expect(decision.visibleWork.map((entry) => [entry.kind, entry.ownerHint])).toEqual([
      ['unmatched-intake', 'pool:synthetic-front-desk'],
    ]);
  });

  it('the auto-acknowledgement is planned but stops no clock', () => {
    const decision = routeInboundV2(inbound());
    expect(decision.autoAck).toMatchObject({ countsAsHumanResponse: false });
    expect(
      decision.timerEvents.filter((event) => clockSatisfying.includes(event.eventType)),
    ).toEqual([]);
  });

  it('with STOP in force the inbound is still queued and timed, and no acknowledgement is planned', () => {
    const decision = routeInboundV2(inbound({ stopActive: true }));
    expect(decision.autoAck).toBeNull();
    expect(decision.autoAckSkipped).toBe('stop-active');
    expect(queueOf(decision).timer.state).toBe('running');
  });

  it('a duplicate provider delivery opens no second item, timer or acknowledgement', () => {
    const first = routeInboundV2(inbound());
    const again = routeInboundV2(
      inbound({
        priorDeliveries: [
          { correlationKey: first.correlationKey, contentRef: 'content:flows-inbound-001' },
        ],
      }),
    );
    expect(again.duplicate).toBe(true);
    expect(again.correlationKey).toBe(first.correlationKey);
    expect(again.workItemOpen).toBeNull();
    expect(again.timerEvents).toEqual([]);
    expect(again.autoAck).toBeNull();
  });
});

describe('WP-044 wrong-person flow', () => {
  const report: WrongPersonReport = {
    tenantId,
    directiveId: 'freeze-flows-1',
    endpointRef: PHONE,
    personRef: PATIENT,
    threadId: 'thread-flows-patient',
    reportedBy: 'person:synthetic-recipient',
    reportSource: 'recipient',
    reportedAt: '2026-09-12T13:00:00Z',
    evidence: {
      carrierEvidenceRefs: ['carrier:flows-dlr-1'],
      sentContentRefs: ['content:flows-sent-1'],
      receiptRefs: ['receipt:flows-1'],
      accessLinkRefs: [],
      recipientResponseRefs: ['inbound:flows-reply-1'],
      windowStart: '2026-09-12T12:00:00Z',
      windowEnd: '2026-09-12T13:00:00Z',
    },
  };

  it('a report freezes the endpoint: the next send to the patient makes no provider call', async () => {
    const containment = reportWrongPerson(report, []);
    const thread = threadAt(1);
    const before = await send(thread, intentOn(thread, 'before-report'), []);
    expect(before.out.outcome).toBe('primary');

    const after = await send(thread, intentOn(thread, 'after-report'), [containment.directive]);
    expect(after.out).toMatchObject({ outcome: 'blocked', denial: 'suppressed' });
    expect(after.railCalls).toEqual([]);
    expect(after.states).toEqual(['blocked']);
  });

  it('the freeze holds for anyone else on that endpoint too, and never fails over to another rail', async () => {
    const containment = reportWrongPerson(report, []);
    const holder = threadAt(1, NEW_HOLDER);
    const out = await send(holder, intentOn(holder, 'holder'), [containment.directive]);
    expect(out.out).toMatchObject({ outcome: 'blocked', denial: 'suppressed' });
    expect(out.railCalls).toEqual([]);
  });

  it('the report becomes privacy work for compliance and a structural breach intake, never a determination', () => {
    const containment = reportWrongPerson(report, []);
    expect(containment.privacyEvaluation).toMatchObject({
      kind: 'privacy-evaluation',
      risk: 'critical',
      ownerHint: 'compliance-privacy-officer',
    });
    expect(containment.breachIntake).toMatchObject({ adjudicated: false, forwardOwner: 'WP-098' });
    expect(containment.inboundQuarantine).toMatchObject({
      disposition: 'quarantine-as-unmatched',
      attachToPriorThread: false,
    });
  });

  it('a reply from the disputed endpoint is quarantined and timed, not attached to the patient', () => {
    const decision = routeInboundV2(
      inbound({
        personMatches: [PATIENT],
        endpointOwnership: { personRef: PATIENT, status: 'disputed', verifiedAtEpoch: 1 },
      }),
    );
    expect(decision.attachToSubjectRef).toBeNull();
    expect(decision.quarantineReason).toBe('endpoint-disputed');
    expect(queueOf(decision).timer.state).toBe('running');
  });
});

describe('WP-044 recycled-number flow', () => {
  const signal = {
    tenantId,
    directiveId: 'recycled-flows-1',
    endpointRef: PHONE,
    priorPersonRef: PATIENT,
    signal: 'carrier-reassignment-notice' as const,
    evidenceRef: 'carrier:flows-reassignment-1',
    observedAt: '2026-09-12T13:00:00Z',
    priorThreadIds: ['thread-flows-patient'],
    authorityEpoch: 1,
  };

  it('a reassignment notice moves the epoch on: a message queued before it is blocked as stale authority', async () => {
    const containment = handleNewOwnershipSignal(signal);
    expect(containment.severance).toMatchObject({
      nextAuthorityEpoch: 2,
      continuitySevered: true,
      priorHistoryExposedToNewHolder: false,
    });
    const queuedBefore = intentOn(threadAt(1), 'queued-before');
    const out = await send(threadAt(containment.severance.nextAuthorityEpoch), queuedBefore, [
      containment.directive,
    ]);
    expect(out.out).toMatchObject({ outcome: 'blocked', denial: 'thread-authority-mismatch' });
    expect(out.railCalls).toEqual([]);
    expect(out.work.map((entry) => entry.kind)).toEqual(['identity-reverification']);
  });

  it('at the new epoch the recycled-endpoint directive still blocks patient-specific sends to old and new holder', async () => {
    const containment = handleNewOwnershipSignal(signal);
    for (const personRef of [PATIENT, NEW_HOLDER]) {
      const thread = threadAt(2, personRef);
      const out = await send(thread, intentOn(thread, `epoch2-${personRef}`), [
        containment.directive,
      ]);
      expect(out.out, personRef).toMatchObject({ outcome: 'blocked', denial: 'suppressed' });
      expect(out.railCalls, personRef).toEqual([]);
    }
  });

  it('a reply, a STOP or a staff shortcut never rebinds the number; only verification after the notice plus new consent does', () => {
    const base = {
      tenantId,
      endpointRef: PHONE,
      candidatePersonRef: NEW_HOLDER,
      evidenceRef: 'idproof:flows-1',
      verifiedAt: '2026-09-12T13:30:00Z',
      newConsentRef: 'consent:flows-holder-1',
      directives: [handleNewOwnershipSignal(signal).directive],
    };
    const refusal = (
      over: Partial<typeof base> & { path: Parameters<typeof bindRecycledEndpoint>[0]['path'] },
    ) => bindRecycledEndpoint({ ...base, ...over });
    expect(refusal({ path: 'inbound-reply' })).toEqual({
      outcome: 'refused',
      reason: 'reply-does-not-prove-identity',
    });
    expect(refusal({ path: 'stop-reply' })).toMatchObject({
      reason: 'reply-does-not-prove-identity',
    });
    for (const path of [
      'staff-tag',
      'list-import',
      'number-reassignment',
      'channel-switch',
    ] as const) {
      expect(refusal({ path }), path).toMatchObject({ reason: 'staff-override-not-permitted' });
    }
    expect(
      refusal({ path: 'independent-verification', verifiedAt: '2026-09-12T12:59:00Z' }),
    ).toMatchObject({ reason: 'verification-precedes-signal' });
    expect(
      refusal({ path: 'independent-verification', newConsentRef: null as unknown as string }),
    ).toMatchObject({
      reason: 'new-consent-required',
    });
    expect(refusal({ path: 'independent-verification' })).toMatchObject({
      outcome: 'bound',
      personRef: NEW_HOLDER,
      resolvesDirectiveIds: ['recycled-flows-1'],
      priorHistoryExposed: false,
    });
  });

  it('after a proper rebinding, the new holder can be sent to; the prior holder still cannot reach the number', async () => {
    const containment = handleNewOwnershipSignal(signal);
    const binding = bindRecycledEndpoint({
      tenantId,
      endpointRef: PHONE,
      candidatePersonRef: NEW_HOLDER,
      path: 'independent-verification',
      evidenceRef: 'idproof:flows-1',
      verifiedAt: '2026-09-12T13:30:00Z',
      newConsentRef: 'consent:flows-holder-1',
      directives: [containment.directive],
    });
    if (binding.outcome !== 'bound') throw new Error('fixture: binding expected');
    const remaining = [containment.directive].filter(
      (directive) => !binding.resolvesDirectiveIds.includes(directive.directiveId),
    );
    const holder = threadAt(2, NEW_HOLDER);
    const sent = await send(holder, intentOn(holder, 'holder-bound'), remaining);
    expect(sent.out.outcome).toBe('primary');
    expect(sent.railCalls).toEqual(['RAIL-003']);
    // The prior holder's thread lost its authority at the notice: its old-epoch message stays blocked.
    const stale = await send(threadAt(2), intentOn(threadAt(1), 'prior-stale'), remaining);
    expect(stale.out).toMatchObject({ outcome: 'blocked', denial: 'thread-authority-mismatch' });
    expect(stale.railCalls).toEqual([]);
  });

  it('an inbound from the number at the new epoch, still bound to the prior holder, is quarantined, not attached', () => {
    const decision = routeInboundV2(
      inbound({
        authorityEpoch: 2,
        personMatches: [PATIENT],
        endpointOwnership: { personRef: PATIENT, status: 'verified', verifiedAtEpoch: 1 },
      }),
    );
    expect(decision.attachToSubjectRef).toBeNull();
    expect(decision.quarantineReason).toBe('endpoint-epoch-stale');
    expect(queueOf(decision).timer.state).toBe('running');
  });
});
