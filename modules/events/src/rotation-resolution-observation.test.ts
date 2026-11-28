import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import {
  observeRotationResolution,
  type RotationResolutionRequestV1,
} from './rotation-resolution-observation.js';
import * as oncall from './oncall.js';

const LEAK = 'synthetic-rotation-leak';

function rotation(
  locationId: string,
  version: number,
  effectiveOn: string,
  memberOrder: readonly oncall.OnCallMember[] = [
    { memberRef: 'synthetic-member', serviceScopes: ['synthetic-scope'] },
  ],
): oncall.OnCallRotation {
  return {
    rotationId: 'synthetic-rotation',
    version,
    effectiveOn,
    locationId,
    coverageMode: 'business',
    serviceScopes: ['synthetic-scope'],
    memberOrder,
  };
}

function catalog(): oncall.OnCallRotation[] {
  return [
    rotation('synthetic-location', 1, '2026-01-01'),
    rotation('synthetic-location', 2, '2026-06-01'),
    rotation('other-location', 9, '2026-01-01'),
  ];
}

function request(
  rotations: readonly oncall.OnCallRotation[],
  locationId: unknown,
  asOf?: unknown,
): RotationResolutionRequestV1 {
  return asOf === undefined ? { rotations, locationId } : { rotations, locationId, asOf };
}

describe('observeRotationResolution', () => {
  it('calls the real resolver and does not copy the version pick or publish', () => {
    const source = readFileSync(
      new URL('./rotation-resolution-observation.ts', import.meta.url),
      'utf8',
    );
    expect(source).toContain('resolveEffectiveRotation');
    expect(source).not.toContain('resolveOnCall');
    expect(source).not.toContain('detectCoverageGaps');
    expect(source).not.toContain('publishOnCallRotationVersion');
    expect(source).not.toContain('selectEffectiveVersion');
    expect(source).not.toContain('resolveEffectiveAsOf');
    expect(source).not.toContain('assertRotationValid');
    expect(source).not.toContain('memberOrder');
    expect(source).not.toContain('effectiveOn');
    expect(source).not.toContain('.sort');
    expect(source).not.toContain('24x7');
    expect(source).not.toContain('new Date');
    expect(source).not.toContain('Date.now');
  });

  it('observes the effective version for the location and date', () => {
    const rotations = catalog();
    const march = observeRotationResolution(request(rotations, 'synthetic-location', '2026-03-01'));
    const june = observeRotationResolution(request(rotations, 'synthetic-location', '2026-06-01'));
    const other = observeRotationResolution(request(rotations, 'other-location', '2026-03-01'));
    expect(march).toEqual({ status: 'observed', rotation: rotations[0] });
    expect(june).toEqual({ status: 'observed', rotation: rotations[1] });
    expect(other).toEqual({ status: 'observed', rotation: rotations[2] });
    if (march.status === 'observed' && march.rotation !== null) {
      expect(march.rotation.version).toBe(1);
      expect(march.rotation).not.toBe(rotations[1]);
    }
    if (june.status === 'observed' && june.rotation !== null) {
      expect(june.rotation.version).toBe(2);
    }
    if (other.status === 'observed' && other.rotation !== null) {
      expect(other.rotation.version).toBe(9);
    }
    expect(Object.isFrozen(march)).toBe(true);
    expect(Object.keys(march).sort()).toEqual(['rotation', 'status']);
    expect(JSON.stringify(march)).not.toContain('audit');
  });

  it('observes null when no rotation is effective', () => {
    const rotations = catalog();
    const before = observeRotationResolution(
      request(rotations, 'synthetic-location', '2025-12-31'),
    );
    const absent = observeRotationResolution(request(rotations, 'absent', '2026-03-01'));
    expect(
      oncall.resolveEffectiveRotation(rotations, 'synthetic-location', '2025-12-31'),
    ).toBeUndefined();
    expect(oncall.resolveEffectiveRotation(rotations, 'absent', '2026-03-01')).toBeUndefined();
    expect(before).toEqual({ status: 'observed', rotation: null });
    expect(absent).toEqual({ status: 'observed', rotation: null });
    expect(Object.keys(before).sort()).toEqual(['rotation', 'status']);
  });

  it('refuses an empty selected member list without returning the error text', () => {
    const rotations = [
      rotation('synthetic-location', 1, '2026-01-01', []),
      rotation('synthetic-location', 2, '2026-06-01'),
      rotation('other-location', 9, '2026-01-01'),
    ];
    let message = '';
    try {
      oncall.resolveEffectiveRotation(rotations, 'synthetic-location', '2026-03-01');
    } catch (error) {
      expect(error).toBeInstanceOf(oncall.OnCallError);
      message = error instanceof oncall.OnCallError ? error.message : '';
    }
    expect(message).toContain('synthetic-rotation');
    const resolveSpy = vi.spyOn(oncall, 'resolveEffectiveRotation');
    const onCallSpy = vi.spyOn(oncall, 'resolveOnCall');
    const gapSpy = vi.spyOn(oncall, 'detectCoverageGaps');
    const publishSpy = vi.spyOn(oncall, 'publishOnCallRotationVersion');
    try {
      resolveSpy.mockClear();
      const result = observeRotationResolution(
        request(rotations, 'synthetic-location', '2026-03-01'),
      );
      expect(result).toEqual({ status: 'refused', code: 'invalid-rotation' });
      expect(Object.keys(result).sort()).toEqual(['code', 'status']);
      expect(resolveSpy).toHaveBeenCalledTimes(1);
      const encoded = JSON.stringify(result);
      expect(encoded).not.toContain(message);
      expect(encoded).not.toContain('synthetic-rotation');
      const later = observeRotationResolution(
        request(rotations, 'synthetic-location', '2026-06-01'),
      );
      expect(later).toEqual({ status: 'observed', rotation: rotations[1] });
      expect(onCallSpy).not.toHaveBeenCalled();
      expect(gapSpy).not.toHaveBeenCalled();
      expect(publishSpy).not.toHaveBeenCalled();
    } finally {
      resolveSpy.mockRestore();
      onCallSpy.mockRestore();
      gapSpy.mockRestore();
      publishSpy.mockRestore();
    }
  });

  it('refuses a missing or non-calendar date without calling the resolver', () => {
    const rotations = catalog();
    const resolveSpy = vi.spyOn(oncall, 'resolveEffectiveRotation');
    const cases: RotationResolutionRequestV1[] = [
      request(rotations, 'synthetic-location'),
      request(rotations, 'synthetic-location', null),
      request(rotations, 'synthetic-location', '2026-03-01T00:00:00Z'),
      request(rotations, 'synthetic-location', '2026-3-01'),
      request(rotations, 'synthetic-location', '20260301'),
      request(rotations, 'synthetic-location', ''),
    ];
    try {
      for (const input of cases) {
        resolveSpy.mockClear();
        const result = observeRotationResolution(input);
        expect(result).toEqual({ status: 'refused', code: 'invalid-rotation' });
        expect(resolveSpy).not.toHaveBeenCalled();
        expect(JSON.stringify(result)).not.toContain(LEAK);
      }
    } finally {
      resolveSpy.mockRestore();
    }
  });

  it('returns the resolver object once and does not publish', () => {
    const rotations = catalog();
    const resolveSpy = vi.spyOn(oncall, 'resolveEffectiveRotation');
    const publishSpy = vi.spyOn(oncall, 'publishOnCallRotationVersion');
    const onCallSpy = vi.spyOn(oncall, 'resolveOnCall');
    const gapSpy = vi.spyOn(oncall, 'detectCoverageGaps');
    try {
      const result = observeRotationResolution(
        request(rotations, 'synthetic-location', '2026-03-01'),
      );
      expect(resolveSpy).toHaveBeenCalledTimes(1);
      expect(publishSpy).not.toHaveBeenCalled();
      expect(onCallSpy).not.toHaveBeenCalled();
      expect(gapSpy).not.toHaveBeenCalled();
      if (result.status === 'observed') {
        expect(result.rotation).toBe(resolveSpy.mock.results[0]?.value);
      }
    } finally {
      resolveSpy.mockRestore();
      publishSpy.mockRestore();
      onCallSpy.mockRestore();
      gapSpy.mockRestore();
    }
  });

  it('does not mutate the request', () => {
    const rotations = catalog();
    const input = {
      rotations,
      locationId: 'synthetic-location',
      asOf: '2026-03-01',
    };
    const before = JSON.stringify(input);
    const result = observeRotationResolution(input);
    input.asOf = '2026-06-01';
    input.rotations.push(rotation('synthetic-location', 3, '2026-07-01'));
    expect(result).toEqual({ status: 'observed', rotation: rotations[0] });
    expect(input.rotations).toBe(rotations);
    expect(JSON.parse(before).asOf).toBe('2026-03-01');
    expect(JSON.parse(before).rotations).toHaveLength(3);
  });

  it('refuses when a read throws and does not call the resolver or copy the error', () => {
    const resolveSpy = vi.spyOn(oncall, 'resolveEffectiveRotation');
    const input = new Proxy(request(catalog(), 'synthetic-location', '2026-03-01'), {
      get() {
        throw new Error(LEAK);
      },
    });
    try {
      const result = observeRotationResolution(input);
      expect(result).toEqual({ status: 'refused', code: 'invalid-rotation' });
      expect(resolveSpy).not.toHaveBeenCalled();
      expect(JSON.stringify(result)).not.toContain(LEAK);
    } finally {
      resolveSpy.mockRestore();
    }
  });
});
