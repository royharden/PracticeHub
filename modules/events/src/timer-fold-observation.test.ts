import { describe, expect, it } from 'vitest';

import type { SlaTimerType } from './sla.js';
import { observeTimerFold } from './timer-fold-observation.js';
import type { WorkItemEvent, WorkItemEventType } from './workitem.js';

function event(
  eventSeq: number,
  eventType: WorkItemEventType,
  occurredAt: string,
  timerType?: SlaTimerType,
  dueAt?: string,
): WorkItemEvent {
  return {
    workItemId: 'synthetic-item',
    eventSeq,
    eventType,
    occurredAt,
    ...(timerType === undefined ? {} : { timerType }),
    ...(dueAt === undefined ? {} : { dueAt }),
  };
}

const syntheticLog: readonly WorkItemEvent[] = [
  event(1, 'timer_started', '2026-01-01T00:00:00Z', 'first_response', '2026-01-01T00:15:00Z'),
  event(2, 'timer_paused', '2026-01-01T00:05:00Z', 'first_response'),
  event(3, 'timer_resumed', '2026-01-01T00:07:00Z', 'first_response'),
  event(4, 'timer_met', '2026-01-01T00:08:00Z', 'first_response'),
  event(5, 'timer_started', '2026-01-01T00:08:00Z', 'resolution', '2026-01-01T04:00:00Z'),
  event(6, 'opened', '2026-01-01T00:09:00Z'),
];

describe('timer fold observation', () => {
  it('observes the folded rows, including a 120 second pause kept by timer_met', () => {
    const before = structuredClone(syntheticLog);
    const result = observeTimerFold(syntheticLog);
    expect(result).toEqual({
      status: 'observed',
      timers: [
        {
          timerType: 'first_response',
          startedAt: '2026-01-01T00:00:00Z',
          dueAt: '2026-01-01T00:15:00Z',
          pausedTotalSeconds: 120,
          state: 'met',
        },
        {
          timerType: 'resolution',
          startedAt: '2026-01-01T00:08:00Z',
          dueAt: '2026-01-01T04:00:00Z',
          pausedTotalSeconds: 0,
          state: 'running',
        },
      ],
    });
    if (result.status !== 'observed') throw new Error('expected observed timers');
    expect(result.timers.map((timer) => timer.timerType)).toEqual(['first_response', 'resolution']);
    expect(Object.keys(result.timers[0] ?? {})).toEqual([
      'timerType',
      'startedAt',
      'dueAt',
      'pausedTotalSeconds',
      'state',
    ]);
    expect(syntheticLog).toEqual(before);
  });

  it('replaces a timer type when a second timer_started arrives', () => {
    const events = [
      ...syntheticLog,
      event(7, 'timer_started', '2026-01-01T00:10:00Z', 'first_response', '2026-01-01T00:25:00Z'),
    ];
    const before = structuredClone(events);
    const result = observeTimerFold(events);
    expect(result).toEqual({
      status: 'observed',
      timers: [
        {
          timerType: 'first_response',
          startedAt: '2026-01-01T00:10:00Z',
          dueAt: '2026-01-01T00:25:00Z',
          pausedTotalSeconds: 0,
          state: 'running',
        },
        {
          timerType: 'resolution',
          startedAt: '2026-01-01T00:08:00Z',
          dueAt: '2026-01-01T04:00:00Z',
          pausedTotalSeconds: 0,
          state: 'running',
        },
      ],
    });
    expect(events).toEqual(before);
  });

  it.each([
    {
      name: 'pause before start',
      events: [event(1, 'timer_paused', '2026-01-01T00:05:00Z', 'next_response')],
    },
    {
      name: 'start without dueAt',
      events: [event(1, 'timer_started', '2026-01-01T00:00:00Z', 'first_response')],
    },
    {
      name: 'resume while not paused',
      events: [
        event(1, 'timer_started', '2026-01-01T00:00:00Z', 'first_response', '2026-01-01T00:15:00Z'),
        event(2, 'timer_resumed', '2026-01-01T00:02:00Z', 'first_response'),
      ],
    },
  ])('refuses $name from SlaError with no timers and no exception text', ({ events }) => {
    const before = structuredClone(events);
    const result = observeTimerFold(events);
    const body = JSON.stringify(result);
    expect(result).toEqual({ status: 'refused', code: 'invalid-fold' });
    expect(Object.keys(result)).toEqual(['status', 'code']);
    expect(body).not.toContain('before it started');
    expect(body).not.toContain('must carry dueAt');
    expect(body).not.toContain('while not paused');
    expect(body).not.toContain('SlaError');
    expect(events).toEqual(before);
  });

  it('keeps a started timer running when dueAt is earlier than another instant', () => {
    const events = [
      event(1, 'timer_started', '2026-01-01T00:00:00Z', 'resolution', '2026-01-01T00:01:00Z'),
      event(2, 'opened', '2026-01-01T03:00:00Z'),
    ];
    const before = structuredClone(events);
    expect(observeTimerFold.length).toBe(1);
    const result = observeTimerFold(events);
    expect(result).toEqual({
      status: 'observed',
      timers: [
        {
          timerType: 'resolution',
          startedAt: '2026-01-01T00:00:00Z',
          dueAt: '2026-01-01T00:01:00Z',
          pausedTotalSeconds: 0,
          state: 'running',
        },
      ],
    });
    expect(events).toEqual(before);
  });
});
