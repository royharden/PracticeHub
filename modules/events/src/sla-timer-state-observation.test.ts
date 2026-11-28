import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { observeSlaTimerState } from './sla-timer-state-observation.js';
import { computeTimerState } from './sla.js';
import * as sla from './sla.js';
import type { SlaTimerState } from './sla.js';

const dueAt = '2026-01-01T00:15:00.000Z';
const startedAt = '2026-01-01T00:00:00.000Z';

function timer(state: SlaTimerState, pausedTotalSeconds = 0, due = dueAt) {
  return {
    timerType: 'first_response' as const,
    startedAt,
    dueAt: due,
    pausedTotalSeconds,
    state,
  };
}

describe('sla timer-state observation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('calls computeTimerState and does not copy the breach comparison', () => {
    const source = readFileSync(
      new URL('./sla-timer-state-observation.ts', import.meta.url),
      'utf8',
    );
    expect(source).toContain('computeTimerState');
    expect(source).not.toContain('dueAtFor');
    expect(source).not.toContain('planEscalation');
    expect(source).not.toContain('targetMinutesFor');
    expect(source).not.toContain('activeElapsedMinutes');
    expect(source).not.toContain('breachPoint');
    expect(source).not.toContain('* 1000');
  });

  it('keeps met and paused when now is past dueAt', () => {
    const now = '2026-01-01T00:16:00.000Z';
    const met = timer('met');
    const paused = timer('paused');
    const metBefore = structuredClone(met);
    const pausedBefore = structuredClone(paused);
    const metState = computeTimerState(met, now);
    const pausedState = computeTimerState(paused, now);
    const producer = vi.spyOn(sla, 'computeTimerState');
    const due = vi.spyOn(sla, 'dueAtFor');
    const plan = vi.spyOn(sla, 'planEscalation');
    const target = vi.spyOn(sla, 'targetMinutesFor');
    const elapsed = vi.spyOn(sla, 'activeElapsedMinutes');

    const metResult = observeSlaTimerState(met, now);
    const pausedResult = observeSlaTimerState(paused, now);

    expect(metState).toBe('met');
    expect(pausedState).toBe('paused');
    expect(metResult).toEqual({ status: 'observed', state: 'met' });
    expect(pausedResult).toEqual({ status: 'observed', state: 'paused' });
    expect(Object.isFrozen(metResult)).toBe(true);
    expect(metResult).not.toHaveProperty('dueAt');
    expect(metResult).not.toHaveProperty('escalation');
    expect(pausedResult).not.toHaveProperty('dueAt');
    expect(met).toEqual(metBefore);
    expect(paused).toEqual(pausedBefore);
    met.state = 'running';
    expect(metResult).toEqual({ status: 'observed', state: 'met' });
    expect(producer).toHaveBeenCalledTimes(2);
    expect(due).not.toHaveBeenCalled();
    expect(plan).not.toHaveBeenCalled();
    expect(target).not.toHaveBeenCalled();
    expect(elapsed).not.toHaveBeenCalled();
  });

  it('reports the producer running and breached boundary, including a one-minute pause', () => {
    const running = timer('running', 0);
    const pausedMinute = timer('running', 60);
    const before = structuredClone(pausedMinute);
    const cases = [
      { row: running, now: '2026-01-01T00:14:59.999Z', state: 'running' },
      { row: running, now: '2026-01-01T00:15:00.000Z', state: 'breached' },
      { row: pausedMinute, now: '2026-01-01T00:15:59.999Z', state: 'running' },
      { row: pausedMinute, now: '2026-01-01T00:16:00.000Z', state: 'breached' },
    ] as const;
    for (const sample of cases) {
      expect(computeTimerState(sample.row, sample.now)).toBe(sample.state);
      const result = observeSlaTimerState(sample.row, sample.now);
      expect(result).toEqual({ status: 'observed', state: sample.state });
      expect(result).not.toHaveProperty('dueAt');
      expect(result).not.toHaveProperty('escalation');
    }
    expect(pausedMinute).toEqual(before);
  });

  it('recomputes a stored breached state from the producer', () => {
    const stored = timer('breached', 0);
    const later = '2026-01-01T00:16:00.000Z';
    const earlier = '2026-01-01T00:14:00.000Z';
    expect(computeTimerState(stored, later)).toBe('breached');
    expect(computeTimerState(stored, earlier)).toBe('running');
    expect(observeSlaTimerState(stored, later)).toEqual({ status: 'observed', state: 'breached' });
    expect(observeSlaTimerState(stored, earlier)).toEqual({ status: 'observed', state: 'running' });
    expect(stored.state).toBe('breached');
  });

  it('refuses an invalid timer before calling computeTimerState', () => {
    const producer = vi.spyOn(sla, 'computeTimerState');
    const validNow = '2026-01-01T00:16:00.000Z';
    const cases: readonly unknown[][] = [
      [{ ...timer('met'), state: 'closed' }, validNow],
      [{ ...timer('running'), timerType: 'urgent' }, validNow],
      [{ ...timer('running'), pausedTotalSeconds: -1 }, validNow],
      [{ ...timer('running'), pausedTotalSeconds: 1.5 }, validNow],
      [{ ...timer('running'), pausedTotalSeconds: Number.NaN }, validNow],
      [{ ...timer('met'), dueAt: '2026-01-01T00:15:00.000' }, validNow],
      [{ ...timer('paused'), dueAt: 'yesterday' }, validNow],
      [timer('running'), '2026-01-01T00:16:00.000+00:00'],
      [timer('paused'), 'not-an-instant'],
      [{ ...timer('running'), startedAt: 'soon' }, validNow],
      [null, validNow],
      [[timer('running')], validNow],
    ];
    for (const [row, now] of cases) {
      const result = observeSlaTimerState(row, now);
      expect(result).toEqual({ status: 'refused', code: 'invalid-state' });
      expect(Object.isFrozen(result)).toBe(true);
      expect(result).not.toHaveProperty('dueAt');
      expect(result).not.toHaveProperty('state');
      expect(result).not.toHaveProperty('escalation');
    }
    const refusedInput = timer('running');
    const snapshot = structuredClone(refusedInput);
    observeSlaTimerState(refusedInput, 'soon');
    expect(refusedInput).toEqual(snapshot);
    expect(producer).not.toHaveBeenCalled();
  });
});
