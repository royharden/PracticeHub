import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import { observeCoveragePlan } from './coverage-plan-observation.js';
import * as coverage from './coverage.js';
import { OnCallError } from './oncall.js';

function window(overrides: Partial<coverage.CoverageWindow> = {}): coverage.CoverageWindow {
  return {
    coverageId: 'synthetic-coverage',
    ownerRef: 'synthetic-departing',
    fromAt: '2026-01-02T00:00:00Z',
    toAt: '2026-01-03T00:00:00Z',
    coverageTargetRef: 'synthetic-owner',
    targetKind: 'owner',
    reason: 'pto',
    status: 'planned',
    ...overrides,
  };
}

function item(
  workItemId = 'synthetic-item',
  contextPackage: coverage.OwnedItemHandoff['contextPackage'] = { timerState: [] },
): coverage.OwnedItemHandoff {
  return { workItemId, contextPackage };
}

describe('observeCoveragePlan', () => {
  it('calls the real planner and does not copy the plan loop or the other planners', () => {
    const source = readFileSync(new URL('./coverage-plan-observation.ts', import.meta.url), 'utf8');
    expect(source).toContain('planCoverageReassignment');
    expect(source).not.toContain('buildMorningHandoff');
    expect(source).not.toContain('planDepartureCoverage');
    expect(source).not.toContain('.map');
    expect(source).not.toContain('timerState');
    expect(source).not.toContain('targetKind');
  });

  it('observes the one-item owner plan and keeps the same empty timer list', () => {
    const timerState: coverage.OwnedItemHandoff['contextPackage']['timerState'] = [];
    const contextPackage = { timerState };
    const owned = item('synthetic-item', contextPackage);
    const input = { window: window(), ownedItems: [owned] };
    const before = structuredClone(input);
    const planSpy = vi.spyOn(coverage, 'planCoverageReassignment');
    const morningSpy = vi.spyOn(coverage, 'buildMorningHandoff');
    const departureSpy = vi.spyOn(coverage, 'planDepartureCoverage');
    try {
      const result = observeCoveragePlan(input);
      expect(result).toEqual({
        status: 'observed',
        plan: [
          {
            workItemId: 'synthetic-item',
            toOwnerRef: 'synthetic-owner',
            reason: 'pto',
            contextPackage,
          },
        ],
      });
      if (result.status !== 'observed') throw new Error('expected an observed plan');
      const entry = result.plan[0];
      expect(entry?.contextPackage.timerState).toBe(timerState);
      expect(result.plan).toHaveLength(1);
      expect(Object.isFrozen(result)).toBe(true);
      expect(Object.keys(result).sort()).toEqual(['plan', 'status']);
      expect(result).not.toHaveProperty('handoffId');
      expect(JSON.stringify(result)).not.toContain('executed');
      expect(input).toEqual(before);
      expect(planSpy).toHaveBeenCalledTimes(1);
      expect(planSpy).toHaveBeenCalledWith(input);
      expect(morningSpy).not.toHaveBeenCalled();
      expect(departureSpy).not.toHaveBeenCalled();
    } finally {
      planSpy.mockRestore();
      morningSpy.mockRestore();
      departureSpy.mockRestore();
    }
  });

  it('refuses the producer failures with no partial plan and no exception text', () => {
    const cases: Array<{
      readonly input: Parameters<typeof observeCoveragePlan>[0];
      readonly sentinel: string;
    }> = [
      {
        input: { window: window({ coverageId: 'do-not-leak' }), ownedItems: [] },
        sentinel: 'do-not-leak',
      },
      {
        input: {
          window: window(),
          ownedItems: [item('do-not-leak'), item('do-not-leak')],
        },
        sentinel: 'do-not-leak',
      },
      {
        input: {
          window: window({ coverageId: 'do-not-leak', targetKind: 'pool' }),
          ownedItems: [item()],
        },
        sentinel: 'do-not-leak',
      },
      {
        input: {
          window: window(),
          ownedItems: [item('do-not-leak', {} as coverage.OwnedItemHandoff['contextPackage'])],
        },
        sentinel: 'do-not-leak',
      },
      {
        input: {
          window: window({ ownerRef: 'synthetic-departing', coverageId: 'do-not-leak' }),
          ownedItems: [item('synthetic-departing')],
        },
        sentinel: 'departing owner',
      },
    ];
    const planSpy = vi.spyOn(coverage, 'planCoverageReassignment');
    const morningSpy = vi.spyOn(coverage, 'buildMorningHandoff');
    const departureSpy = vi.spyOn(coverage, 'planDepartureCoverage');
    try {
      for (const { input, sentinel } of cases) {
        let message = '';
        try {
          coverage.planCoverageReassignment(input);
        } catch (error) {
          expect(error).toBeInstanceOf(OnCallError);
          message = error instanceof OnCallError ? error.message : '';
        }
        expect(message.length).toBeGreaterThan(0);
        expect(message).toContain(sentinel);
        planSpy.mockClear();
        const before = structuredClone(input);
        const result = observeCoveragePlan(input);
        expect(result).toEqual({ status: 'refused', code: 'invalid-coverage' });
        expect(Object.isFrozen(result)).toBe(true);
        expect(Object.keys(result).sort()).toEqual(['code', 'status']);
        expect(result).not.toHaveProperty('plan');
        const encoded = JSON.stringify(result);
        expect(encoded).not.toContain(message);
        expect(encoded).not.toContain('do-not-leak');
        expect(encoded).not.toContain('synthetic-item');
        expect(input).toEqual(before);
        expect(planSpy).toHaveBeenCalledTimes(1);
      }
      expect(morningSpy).not.toHaveBeenCalled();
      expect(departureSpy).not.toHaveBeenCalled();
    } finally {
      planSpy.mockRestore();
      morningSpy.mockRestore();
      departureSpy.mockRestore();
    }
  });
});
