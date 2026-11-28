import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { observeSlaAddSeconds } from './sla-add-seconds-observation.js';
import { addSeconds } from './sla.js';
import * as sla from './sla.js';

const origin = '2026-01-01T00:00:00Z';

function shift(instant: string, seconds: number) {
  return { instant, seconds };
}

describe('sla add-seconds observation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('calls addSeconds and does not copy the rounding', () => {
    const source = readFileSync(
      new URL('./sla-add-seconds-observation.ts', import.meta.url),
      'utf8',
    );
    expect(source).toContain('addSeconds');
    expect(source).not.toContain('Math.round');
    expect(source).not.toContain('dueAtFor');
    expect(source).not.toContain('targetMinutesFor');
    expect(source).not.toContain('computeTimerState');
    expect(source).not.toContain('activeElapsedMinutes');
    expect(source).not.toContain('planEscalation');
  });

  it('records a whole-second shift and a zero shift', () => {
    const plusNinety = shift(origin, 90);
    const plusZero = shift(origin, 0);
    const before = structuredClone(plusNinety);
    expect(addSeconds(origin, 90)).toBe('2026-01-01T00:01:30Z');
    expect(addSeconds(origin, 0)).toBe(origin);
    const producer = vi.spyOn(sla, 'addSeconds');
    const due = vi.spyOn(sla, 'dueAtFor');
    const target = vi.spyOn(sla, 'targetMinutesFor');
    const state = vi.spyOn(sla, 'computeTimerState');
    const elapsed = vi.spyOn(sla, 'activeElapsedMinutes');
    const plan = vi.spyOn(sla, 'planEscalation');

    const moved = observeSlaAddSeconds(plusNinety);
    const same = observeSlaAddSeconds(plusZero);

    expect(moved).toEqual({ status: 'observed', instant: '2026-01-01T00:01:30Z' });
    expect(same).toEqual({ status: 'observed', instant: origin });
    expect(Object.isFrozen(moved)).toBe(true);
    expect(moved).not.toHaveProperty('timerType');
    expect(moved).not.toHaveProperty('state');
    expect(moved).not.toHaveProperty('dueAt');
    expect(plusNinety).toEqual(before);
    plusNinety.seconds = 0;
    expect(moved).toEqual({ status: 'observed', instant: '2026-01-01T00:01:30Z' });
    expect(producer).toHaveBeenCalledTimes(2);
    expect(due).not.toHaveBeenCalled();
    expect(target).not.toHaveBeenCalled();
    expect(state).not.toHaveBeenCalled();
    expect(elapsed).not.toHaveBeenCalled();
    expect(plan).not.toHaveBeenCalled();
  });

  it('records rounded and backward shifts from the producer', () => {
    const cases = [
      { input: shift(origin, 1.5), instant: '2026-01-01T00:00:02Z' },
      { input: shift(origin, 1.4), instant: '2026-01-01T00:00:01Z' },
      { input: shift('2026-01-01T00:01:00Z', -30), instant: '2026-01-01T00:00:30Z' },
      { input: shift('2026-01-01T00:00:00.400Z', 0), instant: '2026-01-01T00:00:00Z' },
    ];
    for (const sample of cases) {
      expect(addSeconds(sample.input.instant, sample.input.seconds)).toBe(sample.instant);
      const result = observeSlaAddSeconds(sample.input);
      expect(result).toEqual({ status: 'observed', instant: sample.instant });
      expect(result).not.toHaveProperty('state');
    }
  });

  it('refuses an invalid instant before calling addSeconds', () => {
    const producer = vi.spyOn(sla, 'addSeconds');
    const cases: readonly unknown[] = [
      null,
      [],
      { instant: '2026-01-01T00:00:00', seconds: 90 },
      { instant: '2026-01-01 00:00:00Z', seconds: 0 },
      { instant: origin, seconds: Number.NaN },
      { instant: origin, seconds: Number.POSITIVE_INFINITY },
      { instant: origin, seconds: '90' },
      { seconds: 90 },
    ];
    for (const input of cases) {
      const result = observeSlaAddSeconds(input);
      expect(result).toEqual({ status: 'refused', code: 'invalid-instant' });
      expect(Object.isFrozen(result)).toBe(true);
      expect(result).not.toHaveProperty('instant');
      expect(result).not.toHaveProperty('state');
    }
    const refusedInput = shift(origin, Number.NaN);
    const snapshot = structuredClone(refusedInput);
    observeSlaAddSeconds(refusedInput);
    expect(refusedInput).toEqual(snapshot);
    expect(producer).not.toHaveBeenCalled();
  });
});
