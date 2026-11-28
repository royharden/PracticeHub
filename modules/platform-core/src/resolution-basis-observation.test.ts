import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import {
  observeResolutionBasis,
  type ResolutionBasisRequestV1,
} from './resolution-basis-observation.js';
import * as jurisdiction from './jurisdiction.js';
import * as tenancy from './tenancy.js';

const WHEN = '2026-01-01T00:00:00Z';
const NEXT = '2026-01-02T00:00:00Z';
const LEAK = 'synthetic-basis-leak';

function fact(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenantId: 'synthetic-tenant',
    captureId: 'synthetic-booking',
    contextRef: 'synthetic-context',
    stage: 'booking',
    stateCode: 'MI',
    capturedAt: WHEN,
    source: 'synthetic',
    synthetic: true,
    ...overrides,
  };
}

function request(
  providerState: unknown = 'MI',
  facts: unknown = [],
): ResolutionBasisRequestV1 {
  return { providerState, facts };
}

function asFacts(value: unknown): readonly jurisdiction.LocationFact[] {
  return value as readonly jurisdiction.LocationFact[];
}

describe('observeResolutionBasis', () => {
  it('calls the real basis helper and does not copy its governing choice', () => {
    const source = readFileSync(
      new URL('./resolution-basis-observation.ts', import.meta.url),
      'utf8',
    );
    expect(source).toContain('resolutionBasisFromFacts');
    expect(source).not.toContain('locationDivergence');
    expect(source).not.toContain('resolveJurisdiction');
    expect(source).not.toContain('assertLocationFactWellFormed');
    expect(source).not.toContain('visit-start');
    expect(source).not.toContain('booking');
    expect(source).not.toContain('Date.parse');
    expect(source).not.toContain('new Date');
    expect(source).not.toContain('.sort');
  });

  it('observes an empty fact list', () => {
    const named = observeResolutionBasis(request('MI', []));
    const unknown = observeResolutionBasis(request(null, []));
    const directNamed = jurisdiction.resolutionBasisFromFacts('MI', []);
    const directUnknown = jurisdiction.resolutionBasisFromFacts(null, []);
    expect(named).toEqual({
      status: 'observed',
      providerState: 'MI',
      patientState: null,
    });
    expect(named).toEqual({
      status: 'observed',
      providerState: directNamed.providerState,
      patientState: directNamed.patientState,
    });
    expect(unknown).toEqual({
      status: 'observed',
      providerState: null,
      patientState: null,
    });
    expect(unknown).toEqual({
      status: 'observed',
      providerState: directUnknown.providerState,
      patientState: directUnknown.patientState,
    });
    expect(Object.isFrozen(named)).toBe(true);
    if (named.status === 'observed') {
      expect(Object.keys(named).sort()).toEqual(['patientState', 'providerState', 'status']);
    }
  });

  it('lets visit-start govern, including an unknown visit state', () => {
    const booking = fact();
    const bookingOnly = observeResolutionBasis(request('MI', [booking]));
    const visit = fact({
      captureId: 'synthetic-visit',
      stage: 'visit-start',
      stateCode: 'OH',
      capturedAt: NEXT,
    });
    const both = [fact(), visit];
    const governed = observeResolutionBasis(request('MI', both));
    const unknownVisit = fact({
      captureId: 'synthetic-visit',
      stage: 'visit-start',
      stateCode: null,
      capturedAt: NEXT,
    });
    const retainedBooking = fact();
    const retained = [retainedBooking, unknownVisit];
    const input = request('MI', retained);
    const before = JSON.stringify(input);
    const unknownState = observeResolutionBasis(input);
    const direct = jurisdiction.resolutionBasisFromFacts('MI', asFacts(both));
    expect(bookingOnly).toEqual({
      status: 'observed',
      providerState: 'MI',
      patientState: 'MI',
    });
    expect(governed).toEqual({
      status: 'observed',
      providerState: 'MI',
      patientState: 'OH',
    });
    expect(governed).toEqual({
      status: 'observed',
      providerState: direct.providerState,
      patientState: direct.patientState,
    });
    expect(unknownState).toEqual({
      status: 'observed',
      providerState: 'MI',
      patientState: null,
    });
    expect(JSON.stringify(input)).toBe(before);
    expect(retained[0]).toBe(retainedBooking);
    expect(retainedBooking.stateCode).toBe('MI');
    expect(retained).toHaveLength(2);
  });

  it('refuses the producer failures without exception text', () => {
    const cases = [
      request('MI', [
        fact(),
        fact({
          captureId: 'synthetic-visit',
          contextRef: 'synthetic-other',
          stage: 'visit-start',
          capturedAt: NEXT,
        }),
      ]),
      request('MI', [fact({ captureId: 'Synthetic' })]),
    ];
    const messages = cases.map((input) => {
      let message = '';
      try {
        jurisdiction.resolutionBasisFromFacts('MI', asFacts(input.facts));
      } catch (error) {
        expect(error).toBeInstanceOf(tenancy.TenancyInvariantError);
        message = error instanceof tenancy.TenancyInvariantError ? error.message : '';
      }
      expect(message.length).toBeGreaterThan(0);
      return message;
    });
    const basisSpy = vi.spyOn(jurisdiction, 'resolutionBasisFromFacts');
    const resolveSpy = vi.spyOn(jurisdiction, 'resolveJurisdiction');
    try {
      cases.forEach((input, index) => {
        basisSpy.mockClear();
        const result = observeResolutionBasis(input);
        expect(result).toEqual({ status: 'refused', code: 'invalid-basis' });
        expect(Object.hasOwn(result, 'patientState')).toBe(false);
        expect(Object.keys(result).sort()).toEqual(['code', 'status']);
        expect(basisSpy).toHaveBeenCalledTimes(1);
        const encoded = JSON.stringify(result);
        expect(encoded).not.toContain(messages[index] ?? '');
        expect(encoded).not.toContain('synthetic-booking');
        expect(encoded).not.toContain('Synthetic');
      });
      expect(resolveSpy).not.toHaveBeenCalled();
    } finally {
      basisSpy.mockRestore();
      resolveSpy.mockRestore();
    }
  });

  it('refuses a bad provider state, empty source, or non-instant timestamp before the call', () => {
    const basisSpy = vi.spyOn(jurisdiction, 'resolutionBasisFromFacts');
    const divergenceSpy = vi.spyOn(jurisdiction, 'locationDivergence');
    const cases = [
      request('mi', []),
      request('M', []),
      request('', []),
      request('MI', [fact({ source: '' })]),
      request('MI', [fact({ capturedAt: '2026-01-01' })]),
      request('MI', [fact({ capturedAt: '2026-01-01T00:00:00' })]),
    ];
    try {
      for (const input of cases) {
        basisSpy.mockClear();
        divergenceSpy.mockClear();
        const result = observeResolutionBasis(input);
        expect(result).toEqual({ status: 'refused', code: 'invalid-basis' });
        expect(basisSpy).not.toHaveBeenCalled();
        expect(divergenceSpy).not.toHaveBeenCalled();
        expect(JSON.stringify(result)).not.toContain('synthetic-booking');
      }
    } finally {
      basisSpy.mockRestore();
      divergenceSpy.mockRestore();
    }
  });

  it('calls the basis helper once and does not resolve or inspect facts itself', () => {
    const facts = [fact()];
    const basisSpy = vi.spyOn(jurisdiction, 'resolutionBasisFromFacts');
    const divergenceSpy = vi.spyOn(jurisdiction, 'locationDivergence');
    const resolveSpy = vi.spyOn(jurisdiction, 'resolveJurisdiction');
    const assertSpy = vi.spyOn(jurisdiction, 'assertLocationFactWellFormed');
    try {
      const result = observeResolutionBasis(request('MI', facts));
      expect(result).toEqual({
        status: 'observed',
        providerState: 'MI',
        patientState: 'MI',
      });
      expect(basisSpy).toHaveBeenCalledTimes(1);
      expect(basisSpy.mock.results[0]?.value).toEqual({
        providerState: 'MI',
        patientState: 'MI',
      });
      expect(divergenceSpy).not.toHaveBeenCalled();
      expect(resolveSpy).not.toHaveBeenCalled();
      expect(assertSpy).not.toHaveBeenCalled();
    } finally {
      basisSpy.mockRestore();
      divergenceSpy.mockRestore();
      resolveSpy.mockRestore();
      assertSpy.mockRestore();
    }
  });

  it('does not mutate the request', () => {
    const booking = fact();
    const input = request('MI', [booking]);
    const before = JSON.stringify(input);
    const result = observeResolutionBasis(input);
    booking.stateCode = 'OH';
    expect(result).toEqual({
      status: 'observed',
      providerState: 'MI',
      patientState: 'MI',
    });
    expect(JSON.parse(before).facts[0].stateCode).toBe('MI');
    expect(input.facts).toEqual([booking]);
  });

  it('refuses when a read throws and does not call the helper or copy the error', () => {
    const basisSpy = vi.spyOn(jurisdiction, 'resolutionBasisFromFacts');
    const input = new Proxy(request(), {
      get() {
        throw new Error(LEAK);
      },
    });
    try {
      const result = observeResolutionBasis(input);
      expect(result).toEqual({ status: 'refused', code: 'invalid-basis' });
      expect(basisSpy).not.toHaveBeenCalled();
      expect(JSON.stringify(result)).not.toContain(LEAK);
    } finally {
      basisSpy.mockRestore();
    }
  });
});
