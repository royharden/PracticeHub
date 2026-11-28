import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import { observeRotationValidity } from './rotation-validity-observation.js';
import * as oncall from './oncall.js';

function rotation(
  coverageMode: oncall.CoverageMode = 'business',
  memberScopes: readonly string[] = ['synthetic-scope'],
  serviceScopes: readonly string[] = ['synthetic-scope'],
  memberOrder: readonly oncall.OnCallMember[] | null = [
    { memberRef: 'synthetic-member', serviceScopes: memberScopes },
  ],
): oncall.OnCallRotation {
  return {
    rotationId: 'synthetic-rotation',
    version: 1,
    effectiveOn: '2026-01-01',
    locationId: 'synthetic-location',
    coverageMode,
    serviceScopes,
    memberOrder: memberOrder ?? [],
  };
}

describe('observeRotationValidity', () => {
  it('calls the real validator and does not copy its checks or publish', () => {
    const source = readFileSync(
      new URL('./rotation-validity-observation.ts', import.meta.url),
      'utf8',
    );
    expect(source).toContain('assertRotationValid');
    expect(source).not.toContain('resolveEffectiveRotation');
    expect(source).not.toContain('publishOnCallRotationVersion');
    expect(source).not.toContain('resolveOnCall');
    expect(source).not.toContain('detectCoverageGaps');
    expect(source).not.toContain('memberOrder');
    expect(source).not.toContain('serviceScopes');
    expect(source).not.toContain('24x7');
    expect(source).not.toContain('idPattern');
    expect(source).not.toContain('scopePattern');
    expect(source).not.toContain('refPattern');
  });

  it('observes a business rotation, including one whose member lists no scopes', () => {
    const covered = observeRotationValidity(rotation());
    const emptyMemberScopes = observeRotationValidity(rotation('business', []));
    expect(covered).toEqual({ status: 'observed', valid: true });
    expect(emptyMemberScopes).toEqual({ status: 'observed', valid: true });
    expect(Object.isFrozen(covered)).toBe(true);
    expect(Object.keys(covered).sort()).toEqual(['status', 'valid']);
    expect(JSON.stringify(covered)).not.toContain('synthetic-rotation');
    expect(JSON.stringify(covered)).not.toContain('audit');
  });

  it('requires member scope coverage only for continuous cover', () => {
    const covered = rotation('24x7');
    const uncovered = rotation('24x7', []);
    const observed = observeRotationValidity(covered);
    expect(observed).toEqual({ status: 'observed', valid: true });
    let message = '';
    try {
      oncall.assertRotationValid(uncovered);
    } catch (error) {
      expect(error).toBeInstanceOf(oncall.OnCallError);
      message = error instanceof oncall.OnCallError ? error.message : '';
    }
    expect(message).toContain('synthetic-rotation');
    expect(message).toContain('synthetic-scope');
    const assertSpy = vi.spyOn(oncall, 'assertRotationValid');
    const resolveSpy = vi.spyOn(oncall, 'resolveEffectiveRotation');
    const publishSpy = vi.spyOn(oncall, 'publishOnCallRotationVersion');
    try {
      assertSpy.mockClear();
      const result = observeRotationValidity(uncovered);
      expect(result).toEqual({ status: 'refused', code: 'invalid-rotation' });
      expect(Object.keys(result).sort()).toEqual(['code', 'status']);
      expect(assertSpy).toHaveBeenCalledTimes(1);
      const encoded = JSON.stringify(result);
      expect(encoded).not.toContain(message);
      expect(encoded).not.toContain('synthetic-rotation');
      expect(encoded).not.toContain('synthetic-scope');
      expect(resolveSpy).not.toHaveBeenCalled();
      expect(publishSpy).not.toHaveBeenCalled();
    } finally {
      assertSpy.mockRestore();
      resolveSpy.mockRestore();
      publishSpy.mockRestore();
    }
  });

  it('refuses version 0, an empty scope list, or an empty member list without the error text', () => {
    const cases = [
      { ...rotation(), version: 0 },
      rotation('business', ['synthetic-scope'], []),
      rotation('business', ['synthetic-scope'], ['synthetic-scope'], null),
    ];
    const messages = cases.map((input) => {
      let message = '';
      try {
        oncall.assertRotationValid(input);
      } catch (error) {
        expect(error).toBeInstanceOf(oncall.OnCallError);
        message = error instanceof oncall.OnCallError ? error.message : '';
      }
      expect(message.length).toBeGreaterThan(0);
      return message;
    });
    const assertSpy = vi.spyOn(oncall, 'assertRotationValid');
    const resolveSpy = vi.spyOn(oncall, 'resolveEffectiveRotation');
    const publishSpy = vi.spyOn(oncall, 'publishOnCallRotationVersion');
    try {
      cases.forEach((input, index) => {
        assertSpy.mockClear();
        const result = observeRotationValidity(input);
        expect(result).toEqual({ status: 'refused', code: 'invalid-rotation' });
        expect(Object.hasOwn(result, 'valid')).toBe(false);
        expect(assertSpy).toHaveBeenCalledTimes(1);
        const encoded = JSON.stringify(result);
        expect(encoded).not.toContain(messages[index] ?? '');
        expect(encoded).not.toContain('synthetic-rotation');
      });
      expect(resolveSpy).not.toHaveBeenCalled();
      expect(publishSpy).not.toHaveBeenCalled();
    } finally {
      assertSpy.mockRestore();
      resolveSpy.mockRestore();
      publishSpy.mockRestore();
    }
  });

  it('calls the validator once for a valid rotation and does not publish', () => {
    const input = rotation();
    const assertSpy = vi.spyOn(oncall, 'assertRotationValid');
    const resolveSpy = vi.spyOn(oncall, 'resolveEffectiveRotation');
    const publishSpy = vi.spyOn(oncall, 'publishOnCallRotationVersion');
    try {
      const result = observeRotationValidity(input);
      expect(result).toEqual({ status: 'observed', valid: true });
      expect(assertSpy).toHaveBeenCalledTimes(1);
      expect(assertSpy).toHaveBeenCalledWith(input);
      expect(resolveSpy).not.toHaveBeenCalled();
      expect(publishSpy).not.toHaveBeenCalled();
    } finally {
      assertSpy.mockRestore();
      resolveSpy.mockRestore();
      publishSpy.mockRestore();
    }
  });

  it('does not mutate the rotation', () => {
    const members = [{ memberRef: 'synthetic-member', serviceScopes: ['synthetic-scope'] }];
    const input = {
      rotationId: 'synthetic-rotation',
      version: 1,
      effectiveOn: '2026-01-01',
      locationId: 'synthetic-location',
      coverageMode: 'business' as const,
      serviceScopes: ['synthetic-scope'],
      memberOrder: members,
    };
    const before = JSON.stringify(input);
    const result = observeRotationValidity(input);
    input.version = 0;
    expect(result).toEqual({ status: 'observed', valid: true });
    expect(input.memberOrder).toBe(members);
    expect(JSON.parse(before).version).toBe(1);
    expect(JSON.parse(before).memberOrder).toHaveLength(1);
  });
});
