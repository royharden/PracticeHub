import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import { observeDepartureCoverage } from './departure-coverage-observation.js';
import * as coverage from './coverage.js';
import { OnCallError } from './oncall.js';

function departure(overrides: Partial<Parameters<typeof observeDepartureCoverage>[0]> = {}) {
  const timerState: coverage.OwnedItemHandoff['contextPackage']['timerState'] = [];
  const contextPackage = { timerState };
  const slot = {
    slotId: 'synthetic-slot',
    windowStart: '2026-01-02T00:00:00Z',
    windowEnd: '2026-01-02T08:00:00Z',
  };
  return {
    handoffId: 'synthetic-handoff',
    departingOwnerRef: 'synthetic-departing',
    coveringOwnerRef: 'synthetic-owner',
    generatedAt: '2026-01-02T12:00:00Z',
    vacatedSlots: [slot],
    ownedItems: [{ workItemId: 'synthetic-item', contextPackage }],
    contextPackage,
    timerState,
    slot,
    ...overrides,
  };
}

describe('observeDepartureCoverage', () => {
  it('calls the real departure helper and does not name the other planners', () => {
    const source = readFileSync(
      new URL('./departure-coverage-observation.ts', import.meta.url),
      'utf8',
    );
    expect(source).toContain('planDepartureCoverage');
    expect(source).not.toContain('planCoverageReassignment');
    expect(source).not.toContain('buildMorningHandoff');
    expect(source).not.toContain('oncall-store');
    expect(source).not.toContain('.map');
    expect(source).not.toContain('priorOwnerNotesRef');
  });

  it('observes the vacated slot, the coverage reassignment, and the departure manifest', () => {
    const input = departure();
    const { contextPackage, timerState, slot, ...request } = input;
    const before = structuredClone(request);
    const departureSpy = vi.spyOn(coverage, 'planDepartureCoverage');
    const morningSpy = vi.spyOn(coverage, 'buildMorningHandoff');
    try {
      const result = observeDepartureCoverage(request);
      expect(result).toEqual({
        status: 'observed',
        plan: {
          vacatedSlots: [slot],
          reassignments: [
            {
              workItemId: 'synthetic-item',
              toOwnerRef: 'synthetic-owner',
              reason: 'coverage',
              contextPackage,
            },
          ],
          handoff: {
            handoffId: 'synthetic-handoff',
            kind: 'departure',
            fromOwnerRef: 'synthetic-departing',
            toOwnerRef: 'synthetic-owner',
            generatedAt: '2026-01-02T12:00:00Z',
            itemCount: 1,
            manifest: [
              {
                workItemId: 'synthetic-item',
                risk: 'elevated',
                contextPackageRef: 'context:synthetic-item',
              },
            ],
          },
        },
      });
      if (result.status !== 'observed') throw new Error('expected an observed plan');
      expect(result.plan.vacatedSlots).toBe(request.vacatedSlots);
      expect(result.plan.reassignments[0]?.contextPackage).toBe(contextPackage);
      expect(result.plan.reassignments[0]?.contextPackage.timerState).toBe(timerState);
      expect(Object.isFrozen(result)).toBe(true);
      expect(Object.keys(result).sort()).toEqual(['plan', 'status']);
      expect(JSON.stringify(result)).not.toContain('executed');
      expect(request).toEqual(before);
      expect(departureSpy).toHaveBeenCalledTimes(1);
      expect(departureSpy).toHaveBeenCalledWith(request);
      expect(morningSpy).not.toHaveBeenCalled();
    } finally {
      departureSpy.mockRestore();
      morningSpy.mockRestore();
    }
  });

  it('uses prior notes as the manifest ref and allows an empty slot list', () => {
    const timerState: coverage.OwnedItemHandoff['contextPackage']['timerState'] = [];
    const contextPackage = { timerState, priorOwnerNotesRef: 'synthetic-notes' };
    const slots: coverage.DepartureVacate[] = [];
    const request = {
      handoffId: 'synthetic-handoff',
      departingOwnerRef: 'synthetic-departing',
      coveringOwnerRef: 'synthetic-owner',
      generatedAt: '2026-01-02T12:00:00Z',
      vacatedSlots: slots,
      ownedItems: [{ workItemId: 'synthetic-item', contextPackage }],
    };
    const result = observeDepartureCoverage(request);
    expect(result.status).toBe('observed');
    if (result.status !== 'observed') throw new Error('expected an observed plan');
    expect(result.plan.vacatedSlots).toBe(slots);
    expect(result.plan.vacatedSlots).toEqual([]);
    expect(result.plan.reassignments).toHaveLength(1);
    expect(result.plan.reassignments[0]?.toOwnerRef).toBe('synthetic-owner');
    expect(result.plan.reassignments[0]?.reason).toBe('coverage');
    expect(result.plan.handoff.kind).toBe('departure');
    expect(result.plan.handoff.itemCount).toBe(1);
    expect(result.plan.handoff.manifest[0]?.risk).toBe('elevated');
    expect(result.plan.handoff.manifest[0]?.contextPackageRef).toBe('synthetic-notes');
  });

  it('refuses producer failures with no partial plan and no exception text', () => {
    const contextPackage = {
      timerState: [] as coverage.OwnedItemHandoff['contextPackage']['timerState'],
    };
    const cases: ReadonlyArray<{
      readonly request: Parameters<typeof observeDepartureCoverage>[0];
      readonly sentinel: string;
    }> = [
      {
        request: {
          handoffId: 'do-not-leak',
          departingOwnerRef: 'synthetic-departing',
          coveringOwnerRef: 'synthetic-owner',
          generatedAt: '2026-01-02T12:00:00Z',
          vacatedSlots: [],
          ownedItems: [],
        },
        sentinel: 'do-not-leak',
      },
      {
        request: {
          handoffId: 'synthetic-handoff',
          departingOwnerRef: 'synthetic-departing',
          coveringOwnerRef: 'synthetic-owner',
          generatedAt: '2026-01-02T12:00:00Z',
          vacatedSlots: [],
          ownedItems: [
            { workItemId: 'do-not-leak', contextPackage },
            { workItemId: 'do-not-leak', contextPackage },
          ],
        },
        sentinel: 'do-not-leak',
      },
      {
        request: {
          handoffId: 'do-not-leak',
          departingOwnerRef: 'synthetic-departing',
          coveringOwnerRef: 'synthetic-owner',
          generatedAt: '2026-01-02T12:00:00Z',
          vacatedSlots: [],
          ownedItems: [{ workItemId: 'synthetic-departing', contextPackage }],
        },
        sentinel: 'departing owner',
      },
      {
        request: {
          handoffId: 'do-not-leak',
          departingOwnerRef: 'Not Clean',
          coveringOwnerRef: 'synthetic-owner',
          generatedAt: '2026-01-02T12:00:00Z',
          vacatedSlots: [],
          ownedItems: [{ workItemId: 'synthetic-item', contextPackage }],
        },
        sentinel: 'grammar-clean',
      },
    ];
    const departureSpy = vi.spyOn(coverage, 'planDepartureCoverage');
    const morningSpy = vi.spyOn(coverage, 'buildMorningHandoff');
    try {
      for (const { request, sentinel } of cases) {
        let message = '';
        try {
          coverage.planDepartureCoverage(request);
        } catch (error) {
          expect(error).toBeInstanceOf(OnCallError);
          message = error instanceof OnCallError ? error.message : '';
        }
        expect(message).toContain(sentinel);
        departureSpy.mockClear();
        const before = structuredClone(request);
        const result = observeDepartureCoverage(request);
        expect(result).toEqual({ status: 'refused', code: 'invalid-departure' });
        expect(Object.isFrozen(result)).toBe(true);
        expect(Object.keys(result).sort()).toEqual(['code', 'status']);
        expect(result).not.toHaveProperty('plan');
        const encoded = JSON.stringify(result);
        expect(encoded).not.toContain(message);
        expect(encoded).not.toContain('do-not-leak');
        expect(request).toEqual(before);
        expect(departureSpy).toHaveBeenCalledTimes(1);
      }
      expect(morningSpy).not.toHaveBeenCalled();
    } finally {
      departureSpy.mockRestore();
      morningSpy.mockRestore();
    }
  });
});
