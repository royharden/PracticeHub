import {
  foldTimers,
  resolveOnCall,
  type ContextPackage,
  type OnCallSlot,
} from '@practicehub/events';
import { describe, expect, it } from 'vitest';

import {
  PagingError,
  acknowledgePage,
  buildOvernightHandoff,
  onAckTimeout,
  pageKey,
  startPaging,
  type AnsweringServiceHandoff,
  type PageIncident,
  type PageSend,
  type PageTransportResult,
  type PagingPolicy,
  type PagingPorts,
} from './paging.js';
import { NO_HUMAN_REACHED_GUIDANCE, containsEmergencyLine } from './template-policy.js';

const T0 = '2026-01-16T03:00:00Z';
const W0 = '2026-01-15T23:00:00Z';
const W1 = '2026-01-16T13:00:00Z';
const ONCALL_A = 'clinician:synthetic-oncall-a';
const ONCALL_B = 'clinician:synthetic-oncall-b';

const slot = (slotId: string, memberRef: string, extra: Partial<OnCallSlot> = {}): OnCallSlot => ({
  slotId,
  rotationId: 'rot-synthetic-1',
  kind: 'rotation',
  memberRef,
  serviceScopes: ['clinical'],
  windowStart: W0,
  windowEnd: W1,
  status: 'scheduled',
  ...extra,
});

const policy = (over: Partial<PagingPolicy> = {}): PagingPolicy => ({
  ackTimeoutMinutes: 10,
  primaryTransport: 'push',
  alternateTransports: ['voice'],
  tiers: [
    {
      tierIndex: 0,
      label: 'primary-oncall',
      slots: [slot('slot-t0', ONCALL_A)],
      requiredServiceScope: 'clinical',
    },
    {
      tierIndex: 1,
      label: 'backup-oncall',
      slots: [slot('slot-t1', ONCALL_B)],
      requiredServiceScope: 'clinical',
    },
  ],
  leadershipRefs: ['leader:synthetic-medical-director'],
  managerRefs: ['manager:synthetic-pm-2', 'manager:synthetic-pm-1'],
  answeringServiceRef: 'answering:synthetic-service',
  answeringServiceScriptRef: 'script:synthetic-after-hours-v1',
  ...over,
});

const incident: PageIncident = {
  tenantId: 'northwind-synthetic',
  incidentKey: 'page:thread-intake-synthetic',
  threadId: 'thread-synthetic-001',
  workItemId: 'inbound-synthetic-001',
  subjectRef: null,
  memberCallbackRef: 'endpoint:synthetic-mobile-001',
  contextPackageRef: 'context:thread:thread-synthetic-001:inbound-synthetic-001',
  openedAt: T0,
};

function fakePorts(
  script: {
    readonly page?: (send: PageSend) => PageTransportResult;
    readonly answering?: 'accepted' | 'unreachable';
  } = {},
) {
  const sends: PageSend[] = [];
  const handoffs: AnsweringServiceHandoff[] = [];
  const ports: PagingPorts = {
    sendPage: (send) => {
      sends.push(send);
      return Promise.resolve(script.page?.(send) ?? 'delivered');
    },
    handoffToAnsweringService: (handoff) => {
      handoffs.push(handoff);
      return Promise.resolve(script.answering ?? 'accepted');
    },
  };
  return { ports, sends, handoffs };
}

async function exhausted(answering: 'accepted' | 'unreachable' = 'accepted') {
  const fake = fakePorts({ answering });
  const config = policy();
  let state = await startPaging(fake.ports, config, incident, T0);
  state = await onAckTimeout(fake.ports, config, state, '2026-01-16T03:10:00Z');
  state = await onAckTimeout(fake.ports, config, state, '2026-01-16T03:20:00Z');
  return { ...fake, config, state };
}

describe('on-call page transport', () => {
  it('REQ-COMM-001 AC7 / AC10: urgent inbound pages the resolveOnCall target immediately and starts the ack clock', async () => {
    const override = slot('slot-override', 'clinician:synthetic-override', { kind: 'override' });
    const config = policy({
      tiers: [
        { tierIndex: 0, label: 'primary-oncall', slots: [slot('slot-t0', ONCALL_A), override] },
      ],
    });
    const who = resolveOnCall(config.tiers[0]?.slots ?? [], { atIso: T0 });
    const { ports, sends } = fakePorts();
    const state = await startPaging(ports, config, incident, T0);
    expect(sends[0]).toMatchObject({
      targetRef: who?.ownerRef,
      transport: 'push',
      sentAt: T0,
      contextPackageRef: incident.contextPackageRef,
    });
    expect(who?.ownerRef).toBe('clinician:synthetic-override');
    expect(state).toMatchObject({ status: 'paging', currentTier: 0 });
    expect(state.timeline[0]).toMatchObject({
      outcome: 'awaiting-ack',
      pagedAt: T0,
      ackDueAt: '2026-01-16T03:10:00Z',
      deliveredVia: 'push',
    });
  });

  it('REQ-COMM-001 AC7 / AC12: an unacknowledged page at timer expiry pages the next tier; the failed handoff stays visible', async () => {
    const { ports, sends } = fakePorts();
    const config = policy();
    const paged = await startPaging(ports, config, incident, T0);
    expect(await onAckTimeout(ports, config, paged, '2026-01-16T03:09:59Z')).toBe(paged);
    const next = await onAckTimeout(ports, config, paged, '2026-01-16T03:10:00Z');
    expect(next.timeline[0]).toMatchObject({
      tierIndex: 0,
      targetRef: ONCALL_A,
      outcome: 'no-ack',
    });
    expect(next.timeline[1]).toMatchObject({
      tierIndex: 1,
      targetRef: ONCALL_B,
      outcome: 'awaiting-ack',
      ackDueAt: '2026-01-16T03:20:00Z',
    });
    expect(next.currentTier).toBe(1);
    expect(sends.at(-1)).toMatchObject({ targetRef: ONCALL_B, tierIndex: 1 });
  });

  it('REQ-COMM-001 EX5: a failed primary page falls back to voice automatically', async () => {
    const { ports } = fakePorts({
      page: (send) => (send.transport === 'push' ? 'failed' : 'delivered'),
    });
    const state = await startPaging(ports, policy(), incident, T0);
    expect(state.attempts.map((a) => [a.transport, a.result])).toEqual([
      ['push', 'failed'],
      ['voice', 'delivered'],
    ]);
    expect(state.timeline[0]).toMatchObject({ deliveredVia: 'voice', outcome: 'awaiting-ack' });
    expect(state.primaryPathFailed).toBe(true);
    expect(state.visibleWork).toEqual([]);
  });

  it('REQ-COMM-040 EX3: when the paging vendor is down the alternate channel is used and the primary path is flagged', async () => {
    const { ports } = fakePorts({
      page: (send) => (send.transport === 'push' ? 'vendor-down' : 'delivered'),
    });
    const state = await startPaging(
      ports,
      policy({ alternateTransports: ['voice', 'email'] }),
      incident,
      T0,
    );
    expect(state.attempts[0]).toMatchObject({ transport: 'push', result: 'vendor-down' });
    expect(state.timeline[0]?.deliveredVia).toBe('voice');
    expect(state.primaryPathFailed).toBe(true);
  });

  it('REQ-COMM-001 EX5 / EX7: total notification failure escalates to leadership and opens page-failure work', async () => {
    const { ports, sends } = fakePorts({
      page: (send) => (send.audience === 'tier' ? 'failed' : 'delivered'),
    });
    const config = policy({ tiers: policy().tiers.slice(0, 1) });
    const state = await startPaging(ports, config, incident, T0);
    const failure = state.visibleWork.find((w) => w.kind === 'page-failure');
    expect(failure).toMatchObject({
      risk: 'critical',
      ownerHint: 'leader:synthetic-medical-director',
    });
    expect(state.timeline[0]).toMatchObject({ outcome: 'undeliverable', targetRef: ONCALL_A });
    expect(
      sends.some(
        (s) => s.audience === 'leadership' && s.targetRef === 'leader:synthetic-medical-director',
      ),
    ).toBe(true);
    // The only tier failed, so the chain exhausts rather than stopping silently.
    expect(state.status).toBe('chain-exhausted');
  });

  it('FWD-ONCALL-044-PAGE / REQ-ADM-015: no qualified on-call is a critical coverage gap that escalates to the next tier', async () => {
    const { ports, sends } = fakePorts();
    const config = policy({
      tiers: [
        {
          tierIndex: 0,
          label: 'primary-oncall',
          slots: [slot('slot-coach', 'coach:synthetic-1', { serviceScopes: ['coaching'] })],
          requiredServiceScope: 'clinical',
        },
        ...policy().tiers.slice(1),
      ],
    });
    const state = await startPaging(ports, config, incident, T0);
    expect(state.visibleWork[0]).toMatchObject({ kind: 'coverage-gap', risk: 'critical' });
    expect(state.timeline[0]).toMatchObject({
      tierIndex: 0,
      targetRef: null,
      outcome: 'coverage-gap',
    });
    expect(sends.some((s) => s.audience === 'leadership')).toBe(true);
    expect(state.currentTier).toBe(1);
    expect(state.timeline.at(-1)).toMatchObject({ targetRef: ONCALL_B, outcome: 'awaiting-ack' });
  });

  it('REQ-COMM-040 AC1 / AC2 / AC3: an exhausted chain pages all managers, hands off to the answering service and opens an incident with the full unacknowledged timeline', async () => {
    const { state, sends, handoffs } = await exhausted();
    expect(state.status).toBe('chain-exhausted');
    const pageAll = sends.filter((s) => s.audience === 'page-all');
    expect(pageAll.map((s) => s.targetRef)).toEqual([
      'manager:synthetic-pm-1',
      'manager:synthetic-pm-2',
    ]);
    expect(pageAll.every((s) => s.sentAt === '2026-01-16T03:20:00Z')).toBe(true);
    expect(handoffs).toEqual([
      expect.objectContaining({
        answeringServiceRef: 'answering:synthetic-service',
        memberCallbackRef: incident.memberCallbackRef,
        scriptRef: 'script:synthetic-after-hours-v1',
        handedOffAt: '2026-01-16T03:20:00Z',
      }),
    ]);
    expect(state.answeringService).toBe('accepted');
    expect(state.incidentTimeline).toEqual([
      expect.objectContaining({
        tierIndex: 0,
        targetRef: ONCALL_A,
        outcome: 'no-ack',
        noAckSeconds: 1200,
      }),
      expect.objectContaining({
        tierIndex: 1,
        targetRef: ONCALL_B,
        outcome: 'no-ack',
        noAckSeconds: 600,
      }),
      expect.objectContaining({ audience: 'page-all', targetRef: 'manager:synthetic-pm-1' }),
      expect.objectContaining({ audience: 'page-all', targetRef: 'manager:synthetic-pm-2' }),
    ]);
    const incidentWork = state.visibleWork.filter((w) => w.kind === 'page-chain-exhausted');
    expect(incidentWork).toHaveLength(1);
    expect(incidentWork[0]?.risk).toBe('critical');
    expect(incidentWork[0]?.evidenceRefs).toEqual(
      expect.arrayContaining(state.attempts.map((a) => a.idempotencyKey)),
    );
  });

  it('REQ-COMM-040 AC4: the first clinical acknowledgement stops paging for all others and records the ack time', async () => {
    const { state, sends, ports, config } = await exhausted();
    const acked = acknowledgePage(state, {
      responderRef: 'manager:synthetic-pm-1',
      at: '2026-01-16T03:25:00Z',
      clinical: true,
    });
    expect(acked.status).toBe('acknowledged');
    expect(acked.acknowledgement).toEqual({
      responderRef: 'manager:synthetic-pm-1',
      at: '2026-01-16T03:25:00Z',
      tierIndex: null,
    });
    const managers = acked.timeline.filter((e) => e.audience === 'page-all');
    expect(managers.map((e) => e.outcome)).toEqual(['acknowledged', 'stopped']);
    const sentBefore = sends.length;
    expect(await onAckTimeout(ports, config, acked, '2026-01-16T04:00:00Z')).toBe(acked);
    expect(sends).toHaveLength(sentBefore);
    const later = acknowledgePage(acked, {
      responderRef: 'manager:synthetic-pm-2',
      at: '2026-01-16T03:26:00Z',
      clinical: true,
    });
    expect(later).toBe(acked);
  });

  it('REQ-COMM-001 AC10 / REQ-COMM-040 AC4: a tier clinical ack stops the chain before the next tier is paged', async () => {
    const { ports, sends } = fakePorts();
    const config = policy();
    const paged = await startPaging(ports, config, incident, T0);
    const acked = acknowledgePage(paged, {
      responderRef: ONCALL_A,
      at: '2026-01-16T03:04:00Z',
      clinical: true,
    });
    expect(acked.acknowledgement).toMatchObject({ responderRef: ONCALL_A, tierIndex: 0 });
    expect(await onAckTimeout(ports, config, acked, '2026-01-16T03:10:00Z')).toBe(acked);
    expect(sends.some((s) => s.targetRef === ONCALL_B)).toBe(false);
  });

  it('REQ-COMM-040 EX2: a non-clinical acknowledgement does not close the incident; escalation continues', async () => {
    const { state } = await exhausted();
    const nonClinical = acknowledgePage(state, {
      responderRef: 'manager:synthetic-pm-2',
      at: '2026-01-16T03:22:00Z',
      clinical: false,
    });
    expect(nonClinical.status).toBe('chain-exhausted');
    expect(nonClinical.acknowledgement).toBeNull();
    expect(nonClinical.nonClinicalAcks).toEqual([
      { responderRef: 'manager:synthetic-pm-2', at: '2026-01-16T03:22:00Z' },
    ]);
    expect(nonClinical.timeline.filter((e) => e.outcome === 'awaiting-ack')).toHaveLength(2);

    const fake = fakePorts();
    const config = policy();
    const paged = await startPaging(fake.ports, config, incident, T0);
    const stillPaging = acknowledgePage(paged, {
      responderRef: 'staff:synthetic-front-desk',
      at: '2026-01-16T03:05:00Z',
      clinical: false,
    });
    const escalated = await onAckTimeout(fake.ports, config, stillPaging, '2026-01-16T03:10:00Z');
    expect(escalated.currentTier).toBe(1);
  });

  it('REQ-COMM-040 EX1: an unreachable answering service surfaces 911 guidance and a highest-severity no-human-reached incident', async () => {
    const { state } = await exhausted('unreachable');
    expect(state.status).toBe('no-human-reached');
    expect(state.answeringService).toBe('unreachable');
    expect(state.memberGuidance).toEqual({
      templateRef: NO_HUMAN_REACHED_GUIDANCE.templateRef,
      version: NO_HUMAN_REACHED_GUIDANCE.version,
    });
    expect(containsEmergencyLine(NO_HUMAN_REACHED_GUIDANCE.content)).toBe(true);
    expect(state.visibleWork.filter((w) => w.kind === 'page-chain-exhausted')).toEqual([
      expect.objectContaining({
        risk: 'critical',
        reason: expect.stringContaining('no human reached'),
      }),
    ]);
  });

  it('FWD-ONCALL-044-PAGE: page effect keys are deterministic, so a replay re-issues identical keys', async () => {
    const first = await exhausted();
    const second = await exhausted();
    expect(second.sends.map((s) => s.idempotencyKey)).toEqual(
      first.sends.map((s) => s.idempotencyKey),
    );
    expect(first.sends[0]?.idempotencyKey).toBe(pageKey(incident, 'tier', 0, ONCALL_A, 'push'));
    expect(new Set(first.sends.map((s) => s.idempotencyKey)).size).toBe(first.sends.length);
  });

  it('REQ-COMM-001 EX5: a paging policy without voice fallback or leadership/manager/answering-service provisioning is refused', async () => {
    const { ports } = fakePorts();
    for (const bad of [
      policy({ alternateTransports: ['email'] }),
      policy({ alternateTransports: ['push', 'voice'] }),
      policy({ managerRefs: [] }),
      policy({ leadershipRefs: [] }),
      policy({ answeringServiceRef: ' ' }),
      policy({ tiers: [] }),
      policy({
        tiers: policy()
          .tiers.slice(0, 1)
          .map((tier) => ({ ...tier, tierIndex: 1 })),
      }),
      policy({ ackTimeoutMinutes: 0 }),
    ]) {
      await expect(startPaging(ports, bad, incident, T0)).rejects.toThrow(PagingError);
    }
  });

  it('REQ-COMM-001 AC9 / FWD-ONCALL-030-THREAD: morning handoff references the real thread ContextPackage and inherited clocks, ordered by urgency', () => {
    const timerState = foldTimers([
      {
        workItemId: 'inbound-synthetic-001',
        eventSeq: 3,
        eventType: 'timer_started',
        occurredAt: T0,
        timerType: 'first_response',
        dueAt: '2026-01-16T03:30:00Z',
      },
    ]);
    const urgentContext: ContextPackage = { transcriptRef: 'transcript:synthetic-1', timerState };
    const routineContext: ContextPackage = { timerState: [] };
    const criticalContext: ContextPackage = { timerState };
    const { handoff, contexts } = buildOvernightHandoff({
      handoffId: 'handoff-synthetic-1',
      fromOwnerRef: ONCALL_A,
      toOwnerRef: 'guide:synthetic-day-1',
      generatedAt: '2026-01-16T13:00:00Z',
      threads: [
        { threadId: 'thread-r', workItemId: 'wi-r', risk: 'routine', context: routineContext },
        { threadId: 'thread-u', workItemId: 'wi-u', risk: 'urgent', context: urgentContext },
        { threadId: 'thread-c', workItemId: 'wi-c', risk: 'critical', context: criticalContext },
      ],
    });
    expect(handoff).toMatchObject({ kind: 'morning-handoff', itemCount: 3 });
    expect(handoff.manifest.map((m) => m.workItemId)).toEqual(['wi-c', 'wi-u', 'wi-r']);
    const urgentRef = handoff.manifest[1]?.contextPackageRef ?? '';
    expect(contexts.get(urgentRef)).toBe(urgentContext);
    expect(contexts.get(urgentRef)?.timerState[0]).toMatchObject({
      timerType: 'first_response',
      state: 'running',
    });
    expect(() =>
      buildOvernightHandoff({
        handoffId: 'handoff-synthetic-2',
        fromOwnerRef: null,
        toOwnerRef: 'guide:synthetic-day-1',
        generatedAt: '2026-01-16T13:00:00Z',
        threads: [
          {
            threadId: 'thread-x',
            workItemId: 'wi-x',
            risk: 'urgent',
            context: {} as ContextPackage,
          },
        ],
      }),
    ).toThrow(PagingError);
  });
});
