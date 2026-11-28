import { readFileSync } from 'node:fs';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { observeEscalationEvents } from './escalation-events-observation.js';
import * as sla from './sla.js';
import * as store from './workitem-store.js';
import * as workitem from './workitem.js';

const instant = '2026-01-01T00:00:00Z';

afterEach(() => {
  vi.restoreAllMocks();
});

function step(stepIndex: number, action: string, target: string) {
  return { stepIndex, action, target };
}

describe('observeEscalationEvents', () => {
  it('calls the real helper and does not copy sequence arithmetic or name the other helpers', () => {
    const source = readFileSync(
      new URL('./escalation-events-observation.ts', import.meta.url),
      'utf8',
    );
    expect(source).toContain('escalationEvents');
    expect(source).toContain('escalationActions');
    expect(source).not.toContain('planEscalation');
    expect(source).not.toContain('applyWorkItemEvent');
    expect(source).not.toContain('foldWorkItem');
    expect(source).not.toContain('appendEvents');
    expect(source).not.toContain('Queryable');
    expect(source).not.toContain('baseSeq +');
    expect(source).not.toContain('+ offset');
    expect(source).not.toContain('eventSeq');
  });

  it('observes one notify_owner firing and does not write a row', () => {
    const input = {
      workItemId: 'synthetic-item',
      baseSeq: 0,
      occurredAt: instant,
      steps: [{ stepIndex: 1, action: 'notify_owner' as const, target: 'synthetic-owner' }],
    };
    const expected = [
      {
        workItemId: 'synthetic-item',
        eventSeq: 1,
        eventType: 'escalated',
        occurredAt: instant,
        escalationStep: 1,
        escalationAction: 'notify_owner',
        escalationTarget: 'synthetic-owner',
      },
    ];
    expect(store.escalationEvents(input)).toEqual(expected);
    const eventsSpy = vi.spyOn(store, 'escalationEvents');
    const planSpy = vi.spyOn(sla, 'planEscalation');
    const applySpy = vi.spyOn(workitem, 'applyWorkItemEvent');
    const foldSpy = vi.spyOn(workitem, 'foldWorkItem');
    const before = JSON.stringify(input);
    const result = observeEscalationEvents(input);
    expect(result).toEqual({ status: 'observed', events: expected });
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.keys(result)).toEqual(['status', 'events']);
    expect(eventsSpy).toHaveBeenCalledTimes(1);
    expect(eventsSpy).toHaveBeenCalledWith(input);
    expect(result.status === 'observed' && result.events).toBe(eventsSpy.mock.results[0]?.value);
    expect(planSpy).not.toHaveBeenCalled();
    expect(applySpy).not.toHaveBeenCalled();
    expect(foldSpy).not.toHaveBeenCalled();
    expect(JSON.stringify(input)).toBe(before);
  });

  it('keeps step order, copies step index, and observes an empty step list', () => {
    const steps = [
      { stepIndex: 2, action: 'notify_supervisor' as const, target: 'synthetic-supervisor' },
      { stepIndex: 0, action: 'page_oncall' as const, target: 'synthetic-oncall' },
    ];
    const input = {
      workItemId: 'synthetic-item',
      baseSeq: 4,
      occurredAt: instant,
      steps,
    };
    const expected = [
      {
        workItemId: 'synthetic-item',
        eventSeq: 5,
        eventType: 'escalated',
        occurredAt: instant,
        escalationStep: 2,
        escalationAction: 'notify_supervisor',
        escalationTarget: 'synthetic-supervisor',
      },
      {
        workItemId: 'synthetic-item',
        eventSeq: 6,
        eventType: 'escalated',
        occurredAt: instant,
        escalationStep: 0,
        escalationAction: 'page_oncall',
        escalationTarget: 'synthetic-oncall',
      },
    ];
    const empty = {
      workItemId: 'synthetic-item',
      baseSeq: 4,
      occurredAt: instant,
      steps: [],
    };
    expect(store.escalationEvents(input)).toEqual(expected);
    expect(store.escalationEvents(empty)).toEqual([]);
    const order = steps.map((entry) => entry.stepIndex);
    const eventsSpy = vi.spyOn(store, 'escalationEvents');
    expect(observeEscalationEvents(input)).toEqual({ status: 'observed', events: expected });
    expect(observeEscalationEvents(empty)).toEqual({ status: 'observed', events: [] });
    expect(eventsSpy).toHaveBeenCalledTimes(2);
    expect(steps.map((entry) => entry.stepIndex)).toEqual(order);
    expect(input.steps[0]).toBe(steps[0]);
    expect(input.steps[1]).toBe(steps[1]);
  });

  it.each([
    '2026-02-29T00:00:00Z',
    '2026-02-30T12:00:00Z',
    '2024-02-30T00:00:00Z',
    '1900-02-29T00:00:00Z',
    '2100-02-29T00:00:00Z',
    '2026-04-31T00:00:00Z',
    '2026-06-31T00:00:00Z',
    '2026-09-31T00:00:00Z',
    '2026-11-31T00:00:00Z',
  ])('refuses impossible calendar date %s before the real helper', (occurredAt) => {
    const eventsSpy = vi.spyOn(store, 'escalationEvents');
    const result = observeEscalationEvents({
      workItemId: 'synthetic-item',
      baseSeq: 0,
      occurredAt,
      steps: [step(1, 'notify_owner', 'synthetic-owner')],
    });
    expect(eventsSpy).not.toHaveBeenCalled();
    expect(result).toEqual({ status: 'refused', code: 'invalid-escalation' });
    expect(Object.isFrozen(result)).toBe(true);
  });

  it.each([
    '0000-02-29T00:00:00Z',
    '2000-02-29T00:00:00Z',
    '2024-02-29T00:00:00Z',
    '2026-02-28T23:59:59Z',
    '2026-04-30T00:00:00Z',
    '2026-01-31T00:00:00Z',
    '0099-12-31T00:00:00Z',
    '2024-02-29T12:34:56.1Z',
    '2024-02-29T12:34:56.12Z',
    '2024-02-29T12:34:56.123Z',
  ])('preserves valid calendar instant %s through the real helper', (occurredAt) => {
    const input = {
      workItemId: 'synthetic-item',
      baseSeq: 0,
      occurredAt,
      steps: [step(1, 'notify_owner', 'synthetic-owner')],
    };
    const eventsSpy = vi.spyOn(store, 'escalationEvents');
    expect(observeEscalationEvents(input)).toEqual({
      status: 'observed',
      events: [
        {
          workItemId: 'synthetic-item',
          eventSeq: 1,
          eventType: 'escalated',
          occurredAt,
          escalationStep: 1,
          escalationAction: 'notify_owner',
          escalationTarget: 'synthetic-owner',
        },
      ],
    });
    expect(eventsSpy).toHaveBeenCalledTimes(1);
    expect(eventsSpy).toHaveBeenCalledWith(input);
  });

  it('refuses a bad action, id, instant, sequence, or target before the call', () => {
    const validStep = step(1, 'notify_owner', 'synthetic-owner');
    const cases: readonly {
      readonly input: {
        readonly workItemId: string;
        readonly baseSeq: number;
        readonly occurredAt: string;
        readonly steps: readonly ReturnType<typeof step>[];
      };
      readonly copied: readonly Record<string, unknown>[];
      readonly leak: string;
    }[] = [
      {
        input: {
          workItemId: 'synthetic-item',
          baseSeq: 0,
          occurredAt: instant,
          steps: [step(1, 'email_owner', 'synthetic-owner')],
        },
        copied: [
          {
            workItemId: 'synthetic-item',
            eventSeq: 1,
            eventType: 'escalated',
            occurredAt: instant,
            escalationStep: 1,
            escalationAction: 'email_owner',
            escalationTarget: 'synthetic-owner',
          },
        ],
        leak: 'email_owner',
      },
      {
        input: { workItemId: '', baseSeq: 0, occurredAt: instant, steps: [validStep] },
        copied: [
          {
            workItemId: '',
            eventSeq: 1,
            eventType: 'escalated',
            occurredAt: instant,
            escalationStep: 1,
            escalationAction: 'notify_owner',
            escalationTarget: 'synthetic-owner',
          },
        ],
        leak: '"workItemId":""',
      },
      {
        input: {
          workItemId: 'Synthetic-item',
          baseSeq: 0,
          occurredAt: instant,
          steps: [validStep],
        },
        copied: [
          {
            workItemId: 'Synthetic-item',
            eventSeq: 1,
            eventType: 'escalated',
            occurredAt: instant,
            escalationStep: 1,
            escalationAction: 'notify_owner',
            escalationTarget: 'synthetic-owner',
          },
        ],
        leak: 'Synthetic-item',
      },
      {
        input: {
          workItemId: 'synthetic-item',
          baseSeq: 0,
          occurredAt: '2026-01-01T00:00:00',
          steps: [validStep],
        },
        copied: [
          {
            workItemId: 'synthetic-item',
            eventSeq: 1,
            eventType: 'escalated',
            occurredAt: '2026-01-01T00:00:00',
            escalationStep: 1,
            escalationAction: 'notify_owner',
            escalationTarget: 'synthetic-owner',
          },
        ],
        leak: '2026-01-01T00:00:00"',
      },
      {
        input: {
          workItemId: 'synthetic-item',
          baseSeq: -1,
          occurredAt: instant,
          steps: [validStep],
        },
        copied: [
          {
            workItemId: 'synthetic-item',
            eventSeq: 0,
            eventType: 'escalated',
            occurredAt: instant,
            escalationStep: 1,
            escalationAction: 'notify_owner',
            escalationTarget: 'synthetic-owner',
          },
        ],
        leak: '"eventSeq":0',
      },
      {
        input: {
          workItemId: 'synthetic-item',
          baseSeq: 1.5,
          occurredAt: instant,
          steps: [validStep],
        },
        copied: [
          {
            workItemId: 'synthetic-item',
            eventSeq: 2.5,
            eventType: 'escalated',
            occurredAt: instant,
            escalationStep: 1,
            escalationAction: 'notify_owner',
            escalationTarget: 'synthetic-owner',
          },
        ],
        leak: '2.5',
      },
      {
        input: {
          workItemId: 'synthetic-item',
          baseSeq: 0,
          occurredAt: instant,
          steps: [step(-1, 'notify_owner', 'synthetic-owner')],
        },
        copied: [
          {
            workItemId: 'synthetic-item',
            eventSeq: 1,
            eventType: 'escalated',
            occurredAt: instant,
            escalationStep: -1,
            escalationAction: 'notify_owner',
            escalationTarget: 'synthetic-owner',
          },
        ],
        leak: '"escalationStep":-1',
      },
      {
        input: {
          workItemId: 'synthetic-item',
          baseSeq: 0,
          occurredAt: instant,
          steps: [step(1.5, 'reassign_pool', 'synthetic-pool')],
        },
        copied: [
          {
            workItemId: 'synthetic-item',
            eventSeq: 1,
            eventType: 'escalated',
            occurredAt: instant,
            escalationStep: 1.5,
            escalationAction: 'reassign_pool',
            escalationTarget: 'synthetic-pool',
          },
        ],
        leak: '1.5',
      },
      {
        input: {
          workItemId: 'synthetic-item',
          baseSeq: 0,
          occurredAt: instant,
          steps: [step(0, 'mark_priority_high', 'synthetic owner')],
        },
        copied: [
          {
            workItemId: 'synthetic-item',
            eventSeq: 1,
            eventType: 'escalated',
            occurredAt: instant,
            escalationStep: 0,
            escalationAction: 'mark_priority_high',
            escalationTarget: 'synthetic owner',
          },
        ],
        leak: 'synthetic owner',
      },
      {
        input: { workItemId: '', baseSeq: 0, occurredAt: instant, steps: [] },
        copied: [],
        leak: '"events"',
      },
    ];
    for (const entry of cases) {
      expect(
        store.escalationEvents(entry.input as Parameters<typeof store.escalationEvents>[0]),
      ).toEqual(entry.copied);
      const eventsSpy = vi.spyOn(store, 'escalationEvents');
      const planSpy = vi.spyOn(sla, 'planEscalation');
      const before = JSON.stringify(entry.input);
      const result = observeEscalationEvents(entry.input);
      expect(result).toEqual({ status: 'refused', code: 'invalid-escalation' });
      expect(Object.isFrozen(result)).toBe(true);
      expect(result).not.toHaveProperty('events');
      expect(JSON.stringify(result)).not.toContain(entry.leak);
      expect(JSON.stringify(entry.input)).toBe(before);
      expect(eventsSpy).not.toHaveBeenCalled();
      expect(planSpy).not.toHaveBeenCalled();
      vi.restoreAllMocks();
    }
  });
});
