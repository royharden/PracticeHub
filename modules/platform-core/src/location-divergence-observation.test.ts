import { describe, expect, it, vi } from 'vitest';

import { observeLocationDivergence } from './location-divergence-observation.js';
import * as jurisdiction from './jurisdiction.js';

function fact(
  overrides: {
    readonly tenantId?: unknown;
    readonly captureId?: unknown;
    readonly contextRef?: unknown;
    readonly stage?: unknown;
    readonly stateCode?: unknown;
    readonly capturedAt?: unknown;
    readonly source?: unknown;
    readonly synthetic?: unknown;
  } = {},
) {
  return {
    tenantId: overrides.tenantId ?? 'synthetic-tenant',
    captureId: overrides.captureId ?? 'synthetic-booking',
    contextRef: overrides.contextRef ?? 'synthetic-context',
    stage: overrides.stage ?? 'booking',
    stateCode: 'stateCode' in overrides ? overrides.stateCode : 'MI',
    capturedAt: overrides.capturedAt ?? '2026-01-01T00:00:00Z',
    source: overrides.source ?? 'synthetic',
    synthetic: overrides.synthetic ?? true,
  };
}

function visit(
  overrides: {
    readonly tenantId?: unknown;
    readonly captureId?: unknown;
    readonly contextRef?: unknown;
    readonly stateCode?: unknown;
    readonly capturedAt?: unknown;
    readonly source?: unknown;
    readonly synthetic?: unknown;
  } = {},
) {
  return fact({
    captureId: 'synthetic-visit',
    stage: 'visit-start',
    capturedAt: '2026-01-02T00:00:00Z',
    ...overrides,
  });
}

describe('location divergence observation', () => {
  it('observes an empty list and one booking fact', () => {
    const empty: readonly unknown[] = [];
    const booking = fact({
      captureId: 'synthetic-booking',
      contextRef: 'synthetic-context',
      tenantId: 'synthetic-tenant',
      stage: 'booking',
      stateCode: 'MI',
      capturedAt: '2026-01-01T00:00:00Z',
      source: 'synthetic',
      synthetic: true,
    });
    const one = [booking];
    const beforeEmpty = structuredClone(empty);
    const beforeOne = structuredClone(one);
    const spy = vi.spyOn(jurisdiction, 'locationDivergence');
    const resolve = vi.spyOn(jurisdiction, 'resolveJurisdiction');
    const basis = vi.spyOn(jurisdiction, 'resolutionBasisFromFacts');
    const rulePack = vi.spyOn(jurisdiction, 'assertJurisdictionRulePackWellFormed');
    try {
      const observedEmpty = observeLocationDivergence(empty);
      const observedOne = observeLocationDivergence(one);
      expect(observedEmpty).toEqual({
        status: 'observed',
        diverged: false,
        booking: 'absent',
        visit: 'absent',
        retainedCount: 0,
        retained: empty,
      });
      expect(observedOne).toEqual({
        status: 'observed',
        diverged: false,
        booking: 'MI',
        visit: 'absent',
        retainedCount: 1,
        retained: one,
      });
      if (observedOne.status !== 'observed') throw new Error('expected an observed divergence');
      expect(observedOne.retained).toBe(one);
      expect(Object.keys(observedOne)).toEqual([
        'status',
        'diverged',
        'booking',
        'visit',
        'retainedCount',
        'retained',
      ]);
      expect(spy).toHaveBeenCalledTimes(2);
      expect(resolve).not.toHaveBeenCalled();
      expect(basis).not.toHaveBeenCalled();
      expect(rulePack).not.toHaveBeenCalled();
      expect(empty).toEqual(beforeEmpty);
      expect(one).toEqual(beforeOne);
    } finally {
      spy.mockRestore();
      resolve.mockRestore();
      basis.mockRestore();
      rulePack.mockRestore();
    }
  });

  it('flags a later visit in another state and keeps input order', () => {
    const booking = fact();
    const otherState = [booking, visit({ stateCode: 'OH' })];
    const sameState = [booking, visit({ stateCode: 'MI' })];
    const unknownVisit = [booking, visit({ stateCode: null })];
    const laterBooking = [
      fact({ captureId: 'synthetic-booking', stateCode: 'MI', capturedAt: '2026-01-01T00:00:00Z' }),
      fact({
        captureId: 'synthetic-booking-later',
        stateCode: 'OH',
        capturedAt: '2026-01-02T00:00:00Z',
      }),
    ];
    const before = structuredClone(laterBooking);
    const spy = vi.spyOn(jurisdiction, 'locationDivergence');
    try {
      expect(observeLocationDivergence(otherState)).toEqual({
        status: 'observed',
        diverged: true,
        booking: 'MI',
        visit: 'OH',
        retainedCount: 2,
        retained: otherState,
      });
      expect(observeLocationDivergence(sameState)).toEqual({
        status: 'observed',
        diverged: false,
        booking: 'MI',
        visit: 'MI',
        retainedCount: 2,
        retained: sameState,
      });
      expect(observeLocationDivergence(unknownVisit)).toEqual({
        status: 'observed',
        diverged: true,
        booking: 'MI',
        visit: 'unknown',
        retainedCount: 2,
        retained: unknownVisit,
      });
      const latest = observeLocationDivergence(laterBooking);
      expect(latest).toEqual({
        status: 'observed',
        diverged: false,
        booking: 'OH',
        visit: 'absent',
        retainedCount: 2,
        retained: laterBooking,
      });
      if (latest.status !== 'observed') throw new Error('expected an observed divergence');
      expect(latest.retained).toBe(laterBooking);
      expect(laterBooking.map((row) => row.captureId)).toEqual([
        'synthetic-booking',
        'synthetic-booking-later',
      ]);
      expect(spy).toHaveBeenCalledTimes(4);
      expect(laterBooking).toEqual(before);
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    {
      name: 'two context refs',
      input: () => [fact(), visit({ contextRef: 'other-context' })],
    },
    {
      name: 'two tenants',
      input: () => [fact(), visit({ tenantId: 'other-tenant' })],
    },
    { name: 'captureId Synthetic', input: () => [fact({ captureId: 'Synthetic' })] },
    { name: 'stage intake', input: () => [fact({ stage: 'intake' })] },
    { name: 'stateCode mi', input: () => [fact({ stateCode: 'mi' })] },
    { name: 'synthetic false', input: () => [fact({ synthetic: false })] },
    { name: 'capturedAt not-a-date', input: () => [fact({ capturedAt: 'not-a-date' })] },
  ])('refuses $name from TenancyInvariantError with no exception text', ({ input }) => {
    const value = input();
    const before = structuredClone(value);
    const spy = vi.spyOn(jurisdiction, 'locationDivergence');
    try {
      const result = observeLocationDivergence(value);
      const body = JSON.stringify(result);
      expect(result).toEqual({ status: 'refused', code: 'invalid-divergence' });
      expect(Object.keys(result)).toEqual(['status', 'code']);
      expect(body).not.toContain('TenancyInvariantError');
      expect(body).not.toContain('must match');
      expect(body).not.toContain('unknown capture stage');
      expect(body).not.toContain('two-letter');
      expect(body).not.toContain('parseable');
      expect(body).not.toContain('synthetic watermark');
      expect(body).not.toContain('per context');
      expect(spy).toHaveBeenCalledTimes(1);
      expect(value).toEqual(before);
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    { name: 'tenant Synthetic', input: () => [fact({ tenantId: 'Synthetic' })] },
    { name: 'empty source', input: () => [fact({ source: '' })] },
    {
      name: 'offset timestamp',
      input: () => [fact({ capturedAt: '2026-01-01T00:00:00-04:00' })],
    },
  ])('refuses $name before the helper call', ({ input }) => {
    const value = input();
    const before = structuredClone(value);
    const spy = vi.spyOn(jurisdiction, 'locationDivergence');
    try {
      const result = observeLocationDivergence(value);
      expect(result).toEqual({ status: 'refused', code: 'invalid-divergence' });
      expect(Object.keys(result)).toEqual(['status', 'code']);
      expect(spy).not.toHaveBeenCalled();
      expect(value).toEqual(before);
    } finally {
      spy.mockRestore();
    }
  });
});
