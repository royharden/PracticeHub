import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import { observeSlaElapsed, type SlaElapsedRequestV1 } from './sla-elapsed-observation.js';
import * as sla from './sla.js';

const START = '2026-01-01T00:00:00.000Z';
const ONE_MINUTE = '2026-01-01T00:01:00.000Z';
const NINETY_SECONDS = '2026-01-01T00:01:30.000Z';
const TEN_MINUTES = '2026-01-01T00:10:00.000Z';
const LEAK = 'not-an-instant-synthetic-leak';

function request(
  now: string,
  pausedTotalSeconds: number,
  state: unknown = 'running',
  timerType: unknown = 'first_response',
): SlaElapsedRequestV1 {
  return { timerType, state, startedAt: START, now, pausedTotalSeconds };
}

describe('observeSlaElapsed', () => {
  it('calls the real clock and does not copy its subtraction or plan an escalation', () => {
    const source = readFileSync(new URL('./sla-elapsed-observation.ts', import.meta.url), 'utf8');
    expect(source).toContain('activeElapsedMinutes');
    expect(source).not.toContain('computeTimerState');
    expect(source).not.toContain('dueAtFor');
    expect(source).not.toContain('planEscalation');
    expect(source).not.toContain('targetMinutesFor');
    expect(source).not.toContain('Math.max');
    expect(source).not.toContain('/ 60000');
    expect(source).not.toContain('* 1000');
  });

  it('observes whole and fractional minutes with no pause', () => {
    expect(observeSlaElapsed(request(TEN_MINUTES, 0))).toEqual({ status: 'observed', minutes: 10 });
    expect(observeSlaElapsed(request(NINETY_SECONDS, 0))).toEqual({
      status: 'observed',
      minutes: 1.5,
    });
    expect(observeSlaElapsed(request(START, 0))).toEqual({ status: 'observed', minutes: 0 });
  });

  it('subtracts accrued pause through the real clock and clamps at zero', () => {
    expect(observeSlaElapsed(request(TEN_MINUTES, 120))).toEqual({
      status: 'observed',
      minutes: 8,
    });
    expect(observeSlaElapsed(request(TEN_MINUTES, 90))).toEqual({
      status: 'observed',
      minutes: 8.5,
    });
    expect(observeSlaElapsed(request(ONE_MINUTE, 120))).toEqual({ status: 'observed', minutes: 0 });
  });

  it('reports elapsed minutes for met and paused timers', () => {
    for (const state of ['running', 'paused', 'breached', 'met']) {
      expect(observeSlaElapsed(request(TEN_MINUTES, 0, state))).toEqual({
        status: 'observed',
        minutes: 10,
      });
    }
  });

  it('matches the real clock and does not keep timer state or an escalation', () => {
    const input = request(TEN_MINUTES, 120, 'met', 'resolution');
    const result = observeSlaElapsed(input);
    expect(result).toEqual({
      status: 'observed',
      minutes: sla.activeElapsedMinutes(
        {
          timerType: 'resolution',
          state: 'met',
          startedAt: START,
          dueAt: START,
          pausedTotalSeconds: 120,
        },
        TEN_MINUTES,
      ),
    });
    expect(result).toEqual({ status: 'observed', minutes: 8 });
    expect(Object.keys(result).sort()).toEqual(['minutes', 'status']);
    expect(JSON.stringify(result)).not.toContain('met');
    expect(JSON.stringify(result)).not.toContain('resolution');
    expect(JSON.stringify(result)).not.toContain('escalat');
  });

  it('refuses an unknown state or timer type, a bad pause, or a non-instant without calling the clock', () => {
    const elapsed = vi.spyOn(sla, 'activeElapsedMinutes');
    const stateSpy = vi.spyOn(sla, 'computeTimerState');
    const dueSpy = vi.spyOn(sla, 'dueAtFor');
    const planSpy = vi.spyOn(sla, 'planEscalation');
    const targetSpy = vi.spyOn(sla, 'targetMinutesFor');
    const cases: SlaElapsedRequestV1[] = [
      request(TEN_MINUTES, 0, 'stopped'),
      request(TEN_MINUTES, 0, 'MET'),
      request(TEN_MINUTES, 0, null),
      request(TEN_MINUTES, 0, 'running', 'holding'),
      request(TEN_MINUTES, 0, 'running', 'First_response'),
      request(TEN_MINUTES, -1),
      request(TEN_MINUTES, 1.5),
      request(TEN_MINUTES, Number.NaN),
      { ...request(TEN_MINUTES, 0), pausedTotalSeconds: '120' },
      { ...request(TEN_MINUTES, 0), startedAt: LEAK },
      { ...request(TEN_MINUTES, 0), now: '2026-01-01T00:10:00.000+00:00' },
      { ...request(TEN_MINUTES, 0), now: '2026-01-01T00:10:00' },
    ];
    try {
      for (const input of cases) {
        elapsed.mockClear();
        const result = observeSlaElapsed(input);
        expect(result).toEqual({ status: 'refused', code: 'invalid-elapsed' });
        expect(Object.keys(result).sort()).toEqual(['code', 'status']);
        expect(elapsed).not.toHaveBeenCalled();
        expect(JSON.stringify(result)).not.toContain(LEAK);
        expect(JSON.stringify(result)).not.toContain('minutes');
      }
      expect(stateSpy).not.toHaveBeenCalled();
      expect(dueSpy).not.toHaveBeenCalled();
      expect(planSpy).not.toHaveBeenCalled();
      expect(targetSpy).not.toHaveBeenCalled();
    } finally {
      elapsed.mockRestore();
      stateSpy.mockRestore();
      dueSpy.mockRestore();
      planSpy.mockRestore();
      targetSpy.mockRestore();
    }
  });

  it('calls the real clock once for a valid timer and still does not plan an escalation', () => {
    const elapsed = vi.spyOn(sla, 'activeElapsedMinutes');
    const planSpy = vi.spyOn(sla, 'planEscalation');
    try {
      const result = observeSlaElapsed(request(TEN_MINUTES, 0));
      expect(result).toEqual({ status: 'observed', minutes: 10 });
      expect(elapsed).toHaveBeenCalledTimes(1);
      expect(planSpy).not.toHaveBeenCalled();
    } finally {
      elapsed.mockRestore();
      planSpy.mockRestore();
    }
  });

  it('does not mutate the request', () => {
    const input = {
      timerType: 'first_response',
      state: 'running',
      startedAt: START,
      now: TEN_MINUTES,
      pausedTotalSeconds: 0,
    };
    const before = JSON.stringify(input);
    const result = observeSlaElapsed(input);
    input.pausedTotalSeconds = 999;
    expect(result).toEqual({ status: 'observed', minutes: 10 });
    expect(input.pausedTotalSeconds).toBe(999);
    expect(JSON.parse(before).pausedTotalSeconds).toBe(0);
  });

  it('refuses when a read throws and does not call the clock or copy the error', () => {
    const elapsed = vi.spyOn(sla, 'activeElapsedMinutes');
    const input = new Proxy(request(TEN_MINUTES, 0), {
      get() {
        throw new Error(LEAK);
      },
    });
    try {
      const result = observeSlaElapsed(input);
      expect(result).toEqual({ status: 'refused', code: 'invalid-elapsed' });
      expect(elapsed).not.toHaveBeenCalled();
      expect(JSON.stringify(result)).not.toContain(LEAK);
    } finally {
      elapsed.mockRestore();
    }
  });
});
