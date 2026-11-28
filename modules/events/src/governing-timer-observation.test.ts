import { describe, expect, it, vi } from 'vitest';

import { observeGoverningTimer } from './governing-timer-observation.js';
import type { SlaTimer, SlaTimerState, SlaTimerType } from './sla.js';
import * as worklist from './worklist.js';

const now = '2026-01-01T00:10:00.000Z';

function timer(
  timerType: SlaTimerType,
  dueAt: string,
  state: SlaTimerState,
  pausedTotalSeconds = 0,
): SlaTimer {
  return {
    timerType,
    startedAt: '2026-01-01T00:00:00.000Z',
    dueAt,
    pausedTotalSeconds,
    state,
  };
}

describe('governing timer observation', () => {
  it('observes null for an empty list and for only met and paused timers', () => {
    const empty = observeGoverningTimer([], now);
    const idle = observeGoverningTimer(
      [
        timer('first_response', '2026-01-01T00:05:00.000Z', 'met'),
        timer('resolution', '2026-01-01T00:06:00.000Z', 'paused'),
      ],
      now,
    );
    expect(empty).toEqual({ status: 'observed', governing: null });
    expect(idle).toEqual({ status: 'observed', governing: null });
  });

  it('observes the sooner running timer, then the one that wins after a pause', () => {
    const sooner = observeGoverningTimer(
      [
        timer('first_response', '2026-01-01T00:20:00.000Z', 'running'),
        timer('resolution', '2026-01-01T00:30:00.000Z', 'running'),
      ],
      now,
    );
    const pausedOut = observeGoverningTimer(
      [
        timer('first_response', '2026-01-01T00:20:00.000Z', 'running', 120),
        timer('next_response', '2026-01-01T00:21:00.000Z', 'running'),
      ],
      now,
    );
    expect(sooner).toEqual({
      status: 'observed',
      governing: {
        timerType: 'first_response',
        dueAt: '2026-01-01T00:20:00.000Z',
        pausedTotalSeconds: 0,
      },
    });
    expect(pausedOut).toEqual({
      status: 'observed',
      governing: {
        timerType: 'next_response',
        dueAt: '2026-01-01T00:21:00.000Z',
        pausedTotalSeconds: 0,
      },
    });
    if (sooner.status !== 'observed' || sooner.governing === null)
      throw new Error('expected a timer');
    expect(Object.keys(sooner.governing)).toEqual(['timerType', 'dueAt', 'pausedTotalSeconds']);
  });

  it('keeps input order for an equal breach point and skips an earlier paused timer', () => {
    const tied = observeGoverningTimer(
      [
        timer('first_response', '2026-01-01T00:20:00.000Z', 'running'),
        timer('resolution', '2026-01-01T00:20:00.000Z', 'running'),
      ],
      now,
    );
    const paused = [
      timer('first_response', '2026-01-01T00:05:00.000Z', 'paused'),
      timer('resolution', '2026-01-01T00:30:00.000Z', 'running'),
    ];
    const before = structuredClone(paused);
    const selected = observeGoverningTimer(paused, now);
    expect(tied).toEqual({
      status: 'observed',
      governing: {
        timerType: 'first_response',
        dueAt: '2026-01-01T00:20:00.000Z',
        pausedTotalSeconds: 0,
      },
    });
    expect(selected).toEqual({
      status: 'observed',
      governing: {
        timerType: 'resolution',
        dueAt: '2026-01-01T00:30:00.000Z',
        pausedTotalSeconds: 0,
      },
    });
    expect(paused).toEqual(before);
  });

  it.each([
    {
      label: 'unknown state',
      timers: [
        { ...timer('first_response', '2026-01-01T00:20:00.000Z', 'running'), state: 'stopped' },
      ],
      nowIso: now,
    },
    {
      label: 'unknown type',
      timers: [
        { ...timer('first_response', '2026-01-01T00:20:00.000Z', 'running'), timerType: 'ack' },
      ],
      nowIso: now,
    },
    {
      label: 'negative pause',
      timers: [timer('first_response', '2026-01-01T00:20:00.000Z', 'running', -1)],
      nowIso: now,
    },
    {
      label: 'fractional pause',
      timers: [timer('first_response', '2026-01-01T00:20:00.000Z', 'running', 1.5)],
      nowIso: now,
    },
    {
      label: 'bad dueAt',
      timers: [timer('first_response', '2026-01-01 00:20:00Z', 'running')],
      nowIso: now,
    },
    {
      label: 'bad startedAt',
      timers: [
        {
          ...timer('first_response', '2026-01-01T00:20:00.000Z', 'running'),
          startedAt: 'yesterday',
        },
      ],
      nowIso: now,
    },
    {
      label: 'bad now',
      timers: [timer('first_response', '2026-01-01T00:20:00.000Z', 'paused')],
      nowIso: '2026-01-01T00:10:00+00:00',
    },
    {
      label: 'bad now on idle timers',
      timers: [
        timer('first_response', '2026-01-01T00:05:00.000Z', 'met'),
        timer('resolution', '2026-01-01T00:06:00.000Z', 'paused'),
      ],
      nowIso: 'not-an-instant',
    },
  ])('refuses $label before calling the producer', ({ timers, nowIso }) => {
    const spy = vi.spyOn(worklist, 'governingTimer');
    const before = structuredClone(timers);
    const result = observeGoverningTimer(timers, nowIso);
    expect(result).toEqual({ status: 'refused', code: 'invalid-governing' });
    expect(Object.keys(result)).toEqual(['status', 'code']);
    expect(spy).not.toHaveBeenCalled();
    expect(timers).toEqual(before);
    spy.mockRestore();
  });
});
