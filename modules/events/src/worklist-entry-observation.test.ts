import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SlaTimer } from './sla.js';
import { initialWorkItem } from './workitem.js';
import type { WorkItem } from './workitem.js';
import { toWorklistEntry } from './worklist.js';
import * as worklist from './worklist.js';
import { observeWorklistEntry } from './worklist-entry-observation.js';

function pkg54Item(overrides: Partial<WorkItem> = {}): WorkItem {
  return {
    ...initialWorkItem({
      workItemId: 'synthetic-item',
      origin: 'admin',
      purpose: 'synthetic',
      risk: 'routine',
      serviceTier: 'synthetic',
      slaPolicyId: 'synthetic-policy',
      policyVersion: 1,
      responseDueAt: null,
      poolId: 'synthetic-pool',
      openedAt: '2026-01-01T00:00:00Z',
    }),
    ...overrides,
  };
}

function liveTimer(pausedTotalSeconds: number, state: SlaTimer['state']): SlaTimer {
  return {
    timerType: 'first_response',
    startedAt: '2026-01-01T00:00:00.000Z',
    dueAt: '2026-01-01T00:15:00.000Z',
    pausedTotalSeconds,
    state,
  };
}

function entryInput(
  now: string,
  item: WorkItem = pkg54Item(),
  timers: readonly SlaTimer[] = [liveTimer(0, 'running')],
) {
  return { item, timers, now };
}

describe('worklist entry observation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('calls toWorklistEntry and records the approaching entry', () => {
    const source = readFileSync(
      new URL('./worklist-entry-observation.ts', import.meta.url),
      'utf8',
    );
    expect(source).toContain('toWorklistEntry');
    expect(source).not.toContain('prioritizeWorklist');
    expect(source).not.toContain('governingTimer');
    expect(source).not.toContain('compareWorklistEntries');
    expect(source).not.toContain('approaching');
    expect(source).not.toContain('breached');
    expect(source).not.toContain('slaState');
    expect(source).not.toContain('timeToBreachSeconds');
    expect(source).not.toContain('breachPoint');
    expect(source).not.toContain('* 1000');
    expect(source).not.toContain('initialWorkItem');

    const input = entryInput('2026-01-01T00:10:00.000Z');
    const before = structuredClone(input);
    const expected = toWorklistEntry(input.item, input.timers, input.now);
    const producer = vi.spyOn(worklist, 'toWorklistEntry');
    const sort = vi.spyOn(worklist, 'prioritizeWorklist');
    const result = observeWorklistEntry(input);

    expect(result).toEqual({ status: 'observed', entry: expected });
    if (result.status !== 'observed') throw new Error('expected observed entry');
    expect(result.entry.slaState).toBe('approaching');
    expect(result.entry.timeToBreachSeconds).toBe(300);
    expect(result.entry.governingTimer).toEqual(liveTimer(0, 'running'));
    expect(result.entry.item.hasSla).toBe(true);
    expect(result.entry.item.escalated).toBe(false);
    expect(result).not.toHaveProperty('entries');
    expect(Object.isFrozen(result)).toBe(true);
    expect(input).toEqual(before);
    Object.assign(input.item, { escalated: true });
    const first = input.timers[0];
    if (first === undefined) throw new Error('missing timer');
    Object.assign(first, { pausedTotalSeconds: 99 });
    expect(result.entry.slaState).toBe('approaching');
    expect(result.entry.timeToBreachSeconds).toBe(300);
    expect(result.entry.governingTimer?.pausedTotalSeconds).toBe(0);
    expect(producer).toHaveBeenCalledTimes(1);
    expect(sort).not.toHaveBeenCalled();
  });

  it('records breach, a paused clock, and an escalated label from the builder', () => {
    const breached = entryInput('2026-01-01T00:16:00.000Z');
    const paused = entryInput('2026-01-01T00:15:00.000Z', pkg54Item(), [liveTimer(60, 'running')]);
    const escalated = entryInput('2026-01-01T00:16:00.000Z', pkg54Item({ escalated: true }));
    const breachedExpected = toWorklistEntry(breached.item, breached.timers, breached.now);
    const pausedExpected = toWorklistEntry(paused.item, paused.timers, paused.now);
    const escalatedExpected = toWorklistEntry(escalated.item, escalated.timers, escalated.now);
    const producer = vi.spyOn(worklist, 'toWorklistEntry');

    const breachedResult = observeWorklistEntry(breached);
    const pausedResult = observeWorklistEntry(paused);
    const escalatedResult = observeWorklistEntry(escalated);

    expect(breachedResult).toEqual({ status: 'observed', entry: breachedExpected });
    expect(pausedResult).toEqual({ status: 'observed', entry: pausedExpected });
    expect(escalatedResult).toEqual({ status: 'observed', entry: escalatedExpected });
    if (
      breachedResult.status !== 'observed' ||
      pausedResult.status !== 'observed' ||
      escalatedResult.status !== 'observed'
    ) {
      throw new Error('expected observed entries');
    }
    expect(breachedResult.entry.slaState).toBe('breached');
    expect(breachedResult.entry.timeToBreachSeconds).toBe(-60);
    expect(pausedResult.entry.slaState).toBe('approaching');
    expect(pausedResult.entry.timeToBreachSeconds).toBe(60);
    expect(escalatedResult.entry.slaState).toBe('escalated');
    expect(escalatedResult.entry.timeToBreachSeconds).toBe(-60);
    expect(producer).toHaveBeenCalledTimes(3);
  });

  it('records a met timer and a live timer when the item has no SLA', () => {
    const met = entryInput('2026-01-01T00:10:00.000Z', pkg54Item(), [liveTimer(0, 'met')]);
    const noSla = entryInput('2026-01-01T00:10:00.000Z', pkg54Item({ hasSla: false }));
    const metExpected = toWorklistEntry(met.item, met.timers, met.now);
    const noSlaExpected = toWorklistEntry(noSla.item, noSla.timers, noSla.now);
    const producer = vi.spyOn(worklist, 'toWorklistEntry');

    const metResult = observeWorklistEntry(met);
    const noSlaResult = observeWorklistEntry(noSla);

    expect(metResult).toEqual({ status: 'observed', entry: metExpected });
    expect(noSlaResult).toEqual({ status: 'observed', entry: noSlaExpected });
    if (metResult.status !== 'observed' || noSlaResult.status !== 'observed') {
      throw new Error('expected observed entries');
    }
    expect(metResult.entry.governingTimer).toBeNull();
    expect(metResult.entry.slaState).toBe('none');
    expect(metResult.entry.timeToBreachSeconds).toBeNull();
    expect(noSlaResult.entry.governingTimer).toEqual(liveTimer(0, 'running'));
    expect(noSlaResult.entry.slaState).toBe('none');
    expect(noSlaResult.entry.timeToBreachSeconds).toBeNull();
    expect(producer).toHaveBeenCalledTimes(2);
  });

  it('refuses a bad timer or instant before the builder', () => {
    const producer = vi.spyOn(worklist, 'toWorklistEntry');
    const sort = vi.spyOn(worklist, 'prioritizeWorklist');
    const cases: unknown[] = [
      {
        item: pkg54Item(),
        timers: [{ ...liveTimer(0, 'running'), state: 'closed' }],
        now: '2026-01-01T00:10:00.000Z',
      },
      entryInput('2026-01-01T00:10:00.000Z', pkg54Item(), [liveTimer(-1, 'running')]),
      entryInput('2026-01-01T00:10:00.000Z', pkg54Item(), [liveTimer(1.5, 'running')]),
      entryInput('2026-01-01T00:10:00+00:00'),
      entryInput('2026-01-01T00:10:00'),
      { item: pkg54Item(), timers: [liveTimer(0, 'running')] },
      null,
      [],
    ];
    for (const input of cases) {
      const before = typeof input === 'object' && input !== null ? structuredClone(input) : input;
      const result = observeWorklistEntry(input);
      expect(result).toEqual({ status: 'refused', code: 'invalid-entry' });
      expect(result).not.toHaveProperty('entry');
      expect(result).not.toHaveProperty('entries');
      expect(Object.isFrozen(result)).toBe(true);
      expect(input).toEqual(before);
    }
    expect(producer).not.toHaveBeenCalled();
    expect(sort).not.toHaveBeenCalled();
  });
});
