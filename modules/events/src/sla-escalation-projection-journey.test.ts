/** PKG100: pure synthetic planner -> events -> projection; no executor or delivery. */
import { describe, expect, it } from 'vitest';

import { slaPolicySeeds } from './sla-seed-data.js';
import { activeElapsedMinutes, planEscalation, resolveSlaPolicy, SlaError } from './sla.js';
import { escalationEvents } from './workitem-store.js';
import { foldTimers, foldWorkItem, type WorkItemEvent, type WorkItemOpen } from './workitem.js';

const startedAt = '2026-03-02T08:00:00Z';
const dueAt = '2026-03-02T09:00:00Z';
const owner = 'synthetic-guide:william';
const supervisor = 'synthetic-supervisor:pod-a';
const queue = 'synthetic-escalation-queue:pod-a';

function freshHistory(paused = false) {
  const policy = resolveSlaPolicy(
    slaPolicySeeds.filter((seed) => seed.tenantId === 'northwind-synthetic'),
    'concierge',
    '2026-03-02',
  );
  if (policy === undefined) throw new Error('Required seeded concierge policy missing');
  const open: WorkItemOpen = {
    workItemId: 'synthetic-workitem:pkg100-william',
    origin: 'thread',
    subjectRef: 'synthetic-thread:pkg100',
    purpose: 'synthetic-member-message',
    risk: 'routine',
    serviceTier: 'concierge',
    slaPolicyId: policy.policyId,
    policyVersion: policy.version,
    responseDueAt: dueAt,
    poolId: null,
    openedAt: startedAt,
  };
  const history: WorkItemEvent[] = [
    { workItemId: open.workItemId, eventSeq: 1, eventType: 'opened', occurredAt: startedAt },
    {
      workItemId: open.workItemId,
      eventSeq: 2,
      eventType: 'claimed',
      occurredAt: startedAt,
      actorRef: owner,
      toOwnerRef: owner,
      reason: 'claim',
      contextPackage: { timerState: [] },
    },
    {
      workItemId: open.workItemId,
      eventSeq: 3,
      eventType: 'timer_started',
      occurredAt: startedAt,
      timerType: 'next_response',
      dueAt,
    },
  ];
  if (paused) {
    history.push(
      {
        workItemId: open.workItemId,
        eventSeq: 4,
        eventType: 'timer_paused',
        occurredAt: '2026-03-02T09:00:00Z',
        timerType: 'next_response',
      },
      {
        workItemId: open.workItemId,
        eventSeq: 5,
        eventType: 'timer_resumed',
        occurredAt: '2026-03-02T11:00:00Z',
        timerType: 'next_response',
      },
    );
  }
  const timers = foldTimers(history);
  expect(timers).toEqual([
    {
      timerType: 'next_response',
      startedAt,
      dueAt,
      pausedTotalSeconds: paused ? 7200 : 0,
      state: 'running',
    },
  ]);
  const timer = timers[0];
  if (timer === undefined) throw new Error('Timer history did not produce next_response');
  expect(policy.policyId).toBe('sla-concierge');
  expect(policy.version).toBe(1);
  expect(policy.escalationChain).toEqual([
    { afterMinutes: 60, action: 'notify_owner', target: 'synthetic-role:owner' },
    { afterMinutes: 60, action: 'notify_supervisor', target: supervisor },
    { afterMinutes: 300, action: 'notify_supervisor', target: supervisor },
    { afterMinutes: 300, action: 'mark_priority_high', target: queue },
  ]);
  return { open, history, timer, policy };
}

const softSteps = [
  { stepIndex: 0, action: 'notify_owner', target: 'synthetic-role:owner' },
  { stepIndex: 1, action: 'notify_supervisor', target: supervisor },
];
const hardSteps = [
  ...softSteps,
  { stepIndex: 2, action: 'notify_supervisor', target: supervisor },
  { stepIndex: 3, action: 'mark_priority_high', target: queue },
];

describe('PKG100 seeded SLA escalation projection journey', () => {
  // Each row starts with a fresh history: the planner returns all reached steps,
  // and is not a deduplicated scheduler delivery stream.
  it.each([
    {
      label: 'one second before first threshold',
      now: '2026-03-02T08:59:59Z',
      minutes: 3599 / 60,
      expected: [],
    },
    { label: 'first threshold', now: '2026-03-02T09:00:00Z', minutes: 60, expected: softSteps },
    { label: '299 active minutes', now: '2026-03-02T12:59:00Z', minutes: 299, expected: softSteps },
    { label: '300 active minutes', now: '2026-03-02T13:00:00Z', minutes: 300, expected: hardSteps },
  ])('$label joins actual timer/planner/events/fold', ({ now, minutes, expected }) => {
    const { open, history, timer, policy } = freshHistory();
    const before = structuredClone(history);
    const projectionBefore = foldWorkItem(open, history);
    expect(projectionBefore).toMatchObject({
      ownerRef: owner,
      priority: 'normal',
      escalated: false,
      lastEventSeq: 3,
    });
    expect(activeElapsedMinutes(timer, now)).toBe(minutes);
    const fired = planEscalation(policy, timer, now);
    const steps = fired.map(({ stepIndex, step }) => ({
      stepIndex,
      action: step.action,
      target: step.target,
    }));
    expect(steps).toEqual(expected);
    const events = escalationEvents({
      workItemId: open.workItemId,
      baseSeq: projectionBefore.lastEventSeq,
      occurredAt: now,
      steps,
    });
    expect(events).toEqual(
      expected.map((step, offset) => ({
        workItemId: open.workItemId,
        eventSeq: 4 + offset,
        eventType: 'escalated',
        occurredAt: now,
        escalationStep: step.stepIndex,
        escalationAction: step.action,
        escalationTarget: step.target,
      })),
    );
    const joined = [...history, ...events];
    expect(joined.map((event) => event.eventSeq)).toEqual(
      Array.from({ length: joined.length }, (_, index) => index + 1),
    );
    expect(
      joined.every(
        (event, index) => index === 0 || event.occurredAt >= (joined[index - 1]?.occurredAt ?? ''),
      ),
    ).toBe(true);
    const item = foldWorkItem(open, joined);
    expect(item.workItemId).toBe(open.workItemId);
    expect(item.ownerRef).toBe(owner);
    expect(item.poolId).toBeNull();
    expect(item.watchers).not.toContain(owner);
    expect(item.firstOwnedAt).toBe(startedAt);
    expect(item.lastEventSeq).toBe(3 + expected.length);
    if (expected.length === 0) expect(item).toEqual(projectionBefore);
    else expect(item.escalated).toBe(true);
    if (minutes === 300) {
      expect(item.priority).toBe('high');
      expect(events.at(-1)).toMatchObject({
        escalationStep: 3,
        escalationAction: 'mark_priority_high',
        escalationTarget: queue,
      });
    } else {
      expect(events.some((event) => event.escalationAction === 'mark_priority_high')).toBe(false);
    }
    expect(history).toEqual(before);
  });

  it.each([
    { now: '2026-03-02T13:00:00Z', minutes: 180, expected: softSteps },
    { now: '2026-03-02T15:00:00Z', minutes: 300, expected: hardSteps },
  ])('two paused hours: $now has $minutes active minutes', ({ now, minutes, expected }) => {
    const { open, history, timer, policy } = freshHistory(true);
    const before = structuredClone(history);
    expect(activeElapsedMinutes(timer, now)).toBe(minutes);
    const fired = planEscalation(policy, timer, now);
    const steps = fired.map(({ stepIndex, step }) => ({
      stepIndex,
      action: step.action,
      target: step.target,
    }));
    expect(steps).toEqual(expected);
    const events = escalationEvents({
      workItemId: open.workItemId,
      baseSeq: foldWorkItem(open, history).lastEventSeq,
      occurredAt: now,
      steps,
    });
    expect(events).toEqual(
      expected.map((step, offset) => ({
        workItemId: open.workItemId,
        eventSeq: 6 + offset,
        eventType: 'escalated',
        occurredAt: now,
        escalationStep: step.stepIndex,
        escalationAction: step.action,
        escalationTarget: step.target,
      })),
    );
    const item = foldWorkItem(open, [...history, ...events]);
    expect(item).toMatchObject({
      workItemId: open.workItemId,
      ownerRef: owner,
      poolId: null,
      escalated: true,
      lastEventSeq: 5 + expected.length,
    });
    expect(events.some((event) => event.escalationAction === 'mark_priority_high')).toBe(
      minutes === 300,
    );
    if (minutes === 300) expect(item.priority).toBe('high');
    expect(history).toEqual(before);
  });

  it('refuses a noncontiguous producer event batch without mutating history', () => {
    const { open, history, timer, policy } = freshHistory();
    const before = structuredClone(history);
    const projection = foldWorkItem(open, history);
    const events = escalationEvents({
      workItemId: open.workItemId,
      baseSeq: projection.lastEventSeq + 1, // Deliberate gap: first generated seq is 5, expected 4.
      occurredAt: '2026-03-02T13:00:00Z',
      steps: planEscalation(policy, timer, '2026-03-02T13:00:00Z').map(({ stepIndex, step }) => ({
        stepIndex,
        action: step.action,
        target: step.target,
      })),
    });
    expect(events[0]?.eventSeq).toBe(5);
    expect(() => foldWorkItem(open, [...history, ...events])).toThrow(SlaError);
    expect(() => foldWorkItem(open, [...history, ...events])).toThrow('expected seq 4, got 5');
    expect(history).toEqual(before);
    expect(foldWorkItem(open, history)).toEqual(projection);
  });
});
