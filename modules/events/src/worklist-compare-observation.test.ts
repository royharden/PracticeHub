import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import { observeWorklistCompare } from './worklist-compare-observation.js';
import type { WorkItem } from './workitem.js';
import * as worklist from './worklist.js';
import type { WorklistEntry, WorklistSlaState } from './worklist.js';

function item(
  workItemId: string,
  hasSla: boolean,
  openedAt: string,
  responseDueAt: string | null,
): WorkItem {
  return {
    workItemId,
    origin: 'admin',
    subjectRef: null,
    purpose: 'synthetic',
    risk: 'routine',
    serviceTier: 'synthetic',
    slaPolicyId: hasSla ? 'synthetic-policy' : null,
    policyVersion: hasSla ? 1 : null,
    hasSla,
    status: 'unmatched',
    priority: 'normal',
    ownerRef: null,
    poolId: 'synthetic-pool',
    watchers: [],
    escalated: false,
    openedAt,
    responseDueAt,
    firstOwnedAt: null,
    lastEventSeq: 0,
  };
}

function entry(
  workItemId: string,
  slaState: WorklistSlaState,
  hasSla: boolean,
  openedAt: string,
  responseDueAt: string | null,
  timeToBreachSeconds: number | null,
): WorklistEntry {
  return {
    item: item(workItemId, hasSla, openedAt, responseDueAt),
    governingTimer: null,
    slaState,
    timeToBreachSeconds,
  };
}

describe('observeWorklistCompare', () => {
  it('calls the real comparison and does not name the other worklist helpers', () => {
    const source = readFileSync(
      new URL('./worklist-compare-observation.ts', import.meta.url),
      'utf8',
    );
    expect(source).toContain('compareWorklistEntries');
    expect(source).not.toContain('prioritizeWorklist');
    expect(source).not.toContain('toWorklistEntry');
    expect(source).not.toContain('.sort');
    expect(source).not.toContain('primaryRank');
    expect(source).not.toContain('localeCompare');
  });

  it('observes a breached entry before an approaching entry, and the swap after it', () => {
    const breached = entry(
      'synthetic-left',
      'breached',
      true,
      '2026-01-01T00:00:00Z',
      null,
      -1,
    );
    const approaching = entry(
      'synthetic-right',
      'approaching',
      true,
      '2026-01-01T00:00:00Z',
      null,
      30,
    );
    const before = structuredClone({ breached, approaching });
    const compareSpy = vi.spyOn(worklist, 'compareWorklistEntries');
    const prioritySpy = vi.spyOn(worklist, 'prioritizeWorklist');
    const entrySpy = vi.spyOn(worklist, 'toWorklistEntry');
    try {
      const earlier = observeWorklistCompare(breached, approaching);
      expect(earlier).toEqual({ status: 'observed', order: compareSpy.mock.results[0]?.value });
      if (earlier.status !== 'observed') throw new Error('expected an observed order');
      expect(earlier.order).toBeLessThan(0);
      expect(Object.isFrozen(earlier)).toBe(true);
      expect(Object.keys(earlier).sort()).toEqual(['order', 'status']);
      expect(earlier).not.toHaveProperty('entries');
      expect(JSON.stringify(earlier)).not.toContain('sorted');
      expect(compareSpy).toHaveBeenCalledTimes(1);
      expect(compareSpy).toHaveBeenCalledWith(breached, approaching);
      const later = observeWorklistCompare(approaching, breached);
      if (later.status !== 'observed') throw new Error('expected an observed order');
      expect(later.order).toBeGreaterThan(0);
      expect(later.order).toBe(compareSpy.mock.results[1]?.value);
      expect(compareSpy).toHaveBeenCalledTimes(2);
      expect(compareSpy).toHaveBeenLastCalledWith(approaching, breached);
      expect(prioritySpy).not.toHaveBeenCalled();
      expect(entrySpy).not.toHaveBeenCalled();
      expect({ breached, approaching }).toEqual(before);
      expect(breached.governingTimer).toBeNull();
      expect(approaching.governingTimer).toBeNull();
      expect(approaching.item.hasSla).toBe(true);
    } finally {
      compareSpy.mockRestore();
      prioritySpy.mockRestore();
      entrySpy.mockRestore();
    }
  });

  it('observes the nearer breach first and the later due instant after', () => {
    const sooner = entry('synthetic-left', 'approaching', true, '2026-01-01T00:00:00Z', null, 10);
    const later = entry('synthetic-right', 'approaching', true, '2026-01-01T00:00:00Z', null, 30);
    const february = entry(
      'synthetic-left',
      'none',
      false,
      '2026-01-01T00:00:00Z',
      '2026-02-01T00:00:00Z',
      null,
    );
    const january = entry(
      'synthetic-right',
      'none',
      false,
      '2026-01-01T00:00:00Z',
      '2026-01-15T00:00:00Z',
      null,
    );
    const before = structuredClone({ sooner, later, february, january });
    const compareSpy = vi.spyOn(worklist, 'compareWorklistEntries');
    try {
      const byTime = observeWorklistCompare(sooner, later);
      if (byTime.status !== 'observed') throw new Error('expected an observed order');
      expect(byTime.order).toBeLessThan(0);
      expect(byTime.order).toBe(compareSpy.mock.results[0]?.value);
      const byDue = observeWorklistCompare(february, january);
      if (byDue.status !== 'observed') throw new Error('expected an observed order');
      expect(byDue.order).toBeGreaterThan(0);
      expect(byDue.order).toBe(compareSpy.mock.results[1]?.value);
      expect(compareSpy).toHaveBeenCalledTimes(2);
      expect({ sooner, later, february, january }).toEqual(before);
    } finally {
      compareSpy.mockRestore();
    }
  });

  it('observes order zero when state, time, due instant, openedAt, and workItemId match', () => {
    const left = entry(
      'synthetic-item',
      'none',
      false,
      '2026-01-01T00:00:00Z',
      '2026-01-15T00:00:00Z',
      null,
    );
    const right = entry(
      'synthetic-item',
      'none',
      false,
      '2026-01-01T00:00:00Z',
      '2026-01-15T00:00:00Z',
      null,
    );
    const before = structuredClone({ left, right });
    const compareSpy = vi.spyOn(worklist, 'compareWorklistEntries');
    try {
      const result = observeWorklistCompare(left, right);
      expect(result).toEqual({ status: 'observed', order: 0 });
      expect(compareSpy).toHaveBeenCalledTimes(1);
      expect(compareSpy).toHaveBeenCalledWith(left, right);
      expect(left).not.toBe(right);
      expect({ left, right }).toEqual(before);
    } finally {
      compareSpy.mockRestore();
    }
  });

  it('refuses an unknown slaState before the comparison and leaves both entries unchanged', () => {
    const valid = entry('synthetic-item', 'none', false, '2026-01-01T00:00:00Z', null, null);
    const cases = [
      {
        left: { ...valid, slaState: 'late' },
        right: valid,
      },
      {
        left: valid,
        right: { ...valid, slaState: 'late' },
      },
    ];
    const compareSpy = vi.spyOn(worklist, 'compareWorklistEntries');
    const prioritySpy = vi.spyOn(worklist, 'prioritizeWorklist');
    const entrySpy = vi.spyOn(worklist, 'toWorklistEntry');
    try {
      for (const request of cases) {
        const before = structuredClone(request);
        compareSpy.mockClear();
        const result = observeWorklistCompare(request.left, request.right);
        expect(result).toEqual({ status: 'refused', code: 'invalid-compare' });
        expect(Object.isFrozen(result)).toBe(true);
        expect(Object.keys(result).sort()).toEqual(['code', 'status']);
        expect(result).not.toHaveProperty('order');
        expect(JSON.stringify(result)).not.toContain('late');
        expect(JSON.stringify(result)).not.toContain('sorted');
        expect(compareSpy).not.toHaveBeenCalled();
        expect(request).toEqual(before);
      }
      expect(prioritySpy).not.toHaveBeenCalled();
      expect(entrySpy).not.toHaveBeenCalled();
    } finally {
      compareSpy.mockRestore();
      prioritySpy.mockRestore();
      entrySpy.mockRestore();
    }
  });
});
