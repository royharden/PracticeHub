import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import { observeSlaPolicyResolution } from './sla-policy-resolution-observation.js';
import * as sla from './sla.js';

function policy(overrides: Partial<sla.SlaPolicy> = {}): sla.SlaPolicy {
  return {
    policyId: 'synthetic-sla',
    version: 1,
    effectiveOn: '2026-01-01',
    memberTier: 'synthetic',
    hoursMode: 'after_hours',
    firstResponseTargetMinutes: 15,
    nextResponseTargetMinutes: 30,
    resolutionTargetMinutes: null,
    escalationChain: [],
    quietHoursExempt: false,
    ...overrides,
  };
}

function freeze(value: unknown): void {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return;
  for (const child of Object.values(value)) freeze(child);
  Object.freeze(value);
}

function catalog(): sla.SlaPolicy[] {
  return [
    policy({ version: 2, effectiveOn: '2026-06-01' }),
    policy({
      policyId: 'synthetic-other',
      version: 9,
      effectiveOn: '2026-01-01',
      memberTier: 'other',
    }),
    policy(),
  ];
}

describe('observeSlaPolicyResolution', () => {
  it('calls the real resolver and does not copy version selection or publish', () => {
    const source = readFileSync(
      new URL('./sla-policy-resolution-observation.ts', import.meta.url),
      'utf8',
    );
    expect(source).toContain('resolveSlaPolicy');
    expect(source).not.toContain('publishSlaPolicyVersion');
    expect(source).not.toContain('targetMinutesFor');
    expect(source).not.toContain('dueAtFor');
    expect(source).not.toContain('selectEffectiveVersion');
    expect(source).not.toContain('.sort');
  });

  it('observes the inclusive effective version for the tier and date', () => {
    const policies = catalog();
    const version1 = policies[2];
    const version2 = policies[0];
    const version9 = policies[1];
    if (version1 === undefined || version2 === undefined || version9 === undefined) {
      throw new Error('catalog missing');
    }
    const before = structuredClone(policies);
    const resolveSpy = vi.spyOn(sla, 'resolveSlaPolicy');
    const publishSpy = vi.spyOn(sla, 'publishSlaPolicyVersion');
    const targetSpy = vi.spyOn(sla, 'targetMinutesFor');
    const dueSpy = vi.spyOn(sla, 'dueAtFor');
    try {
      const march = observeSlaPolicyResolution(policies, 'synthetic', '2026-03-01');
      const june = observeSlaPolicyResolution(policies, 'synthetic', '2026-06-01');
      const other = observeSlaPolicyResolution(policies, 'other', '2026-03-01');
      const beforeStart = observeSlaPolicyResolution(policies, 'synthetic', '2025-12-31');
      const absent = observeSlaPolicyResolution(policies, 'absent', '2026-03-01');
      const dayBefore = observeSlaPolicyResolution(policies, 'synthetic', '2026-05-31');
      expect(march).toEqual({ status: 'observed', policy: version1 });
      expect(march).toMatchObject({
        policy: {
          version: 1,
          effectiveOn: '2026-01-01',
          memberTier: 'synthetic',
          hoursMode: 'after_hours',
          firstResponseTargetMinutes: 15,
          nextResponseTargetMinutes: 30,
          resolutionTargetMinutes: null,
          quietHoursExempt: false,
          escalationChain: [],
        },
      });
      expect(june).toEqual({ status: 'observed', policy: version2 });
      expect(other).toEqual({ status: 'observed', policy: version9 });
      expect(dayBefore).toEqual({ status: 'observed', policy: version1 });
      expect(beforeStart).toEqual({ status: 'observed', policy: null });
      expect(absent).toEqual({ status: 'observed', policy: null });
      expect(Object.isFrozen(march)).toBe(true);
      expect(Object.keys(march).sort()).toEqual(['policy', 'status']);
      expect(march).not.toHaveProperty('auditInput');
      expect(JSON.stringify(march)).not.toContain('publish-sla-policy');
      expect(policies).toEqual(before);
      expect(resolveSpy).toHaveBeenCalledTimes(6);
      expect(publishSpy).not.toHaveBeenCalled();
      expect(targetSpy).not.toHaveBeenCalled();
      expect(dueSpy).not.toHaveBeenCalled();
    } finally {
      resolveSpy.mockRestore();
      publishSpy.mockRestore();
      targetSpy.mockRestore();
      dueSpy.mockRestore();
    }
  });

  it('refuses a selected policy with a zero response target and does not return its text or a future version', () => {
    const broken = policy({ firstResponseTargetMinutes: 0, policyId: 'do-not-leak' });
    const future = policy({ version: 2, effectiveOn: '2026-06-01' });
    const policies = [future, broken];
    let message = '';
    try {
      sla.resolveSlaPolicy(policies, 'synthetic', '2026-03-01');
    } catch (error) {
      expect(error).toBeInstanceOf(sla.SlaError);
      message = error instanceof sla.SlaError ? error.message : '';
    }
    expect(message).toContain('do-not-leak');
    const resolveSpy = vi.spyOn(sla, 'resolveSlaPolicy');
    const publishSpy = vi.spyOn(sla, 'publishSlaPolicyVersion');
    const targetSpy = vi.spyOn(sla, 'targetMinutesFor');
    const dueSpy = vi.spyOn(sla, 'dueAtFor');
    try {
      const result = observeSlaPolicyResolution(policies, 'synthetic', '2026-03-01');
      expect(result).toEqual({ status: 'refused', code: 'invalid-resolution' });
      expect(Object.isFrozen(result)).toBe(true);
      expect(Object.keys(result).sort()).toEqual(['code', 'status']);
      expect(result).not.toHaveProperty('policy');
      const encoded = JSON.stringify(result);
      expect(encoded).not.toContain(message);
      expect(encoded).not.toContain('do-not-leak');
      expect(encoded).not.toContain('2026-06-01');
      expect(resolveSpy).toHaveBeenCalledTimes(1);
      expect(publishSpy).not.toHaveBeenCalled();
      expect(targetSpy).not.toHaveBeenCalled();
      expect(dueSpy).not.toHaveBeenCalled();
    } finally {
      resolveSpy.mockRestore();
      publishSpy.mockRestore();
      targetSpy.mockRestore();
      dueSpy.mockRestore();
    }
  });

  it('refuses a missing or non-calendar asOf without calling the resolver, and does not mutate inputs', () => {
    const policies = catalog();
    freeze(policies);
    const before = structuredClone(policies);
    const resolveSpy = vi.spyOn(sla, 'resolveSlaPolicy');
    const publishSpy = vi.spyOn(sla, 'publishSlaPolicyVersion');
    const targetSpy = vi.spyOn(sla, 'targetMinutesFor');
    const dueSpy = vi.spyOn(sla, 'dueAtFor');
    try {
      const refused = { status: 'refused', code: 'invalid-resolution' };
      expect(observeSlaPolicyResolution(policies, 'synthetic', undefined as unknown as string)).toEqual(
        refused,
      );
      expect(observeSlaPolicyResolution(policies, 'synthetic', '03-01-2026')).toEqual(refused);
      expect(observeSlaPolicyResolution(policies, 'synthetic', '2026-3-01')).toEqual(refused);
      expect(observeSlaPolicyResolution(policies, 'synthetic', '2026-03-01T00:00:00Z')).toEqual(
        refused,
      );
      expect(resolveSpy).not.toHaveBeenCalled();
      expect(publishSpy).not.toHaveBeenCalled();
      expect(targetSpy).not.toHaveBeenCalled();
      expect(dueSpy).not.toHaveBeenCalled();
      const observed = observeSlaPolicyResolution(policies, 'synthetic', '2026-03-01');
      expect(observed).toEqual({ status: 'observed', policy: policies[2] });
      expect(policies).toEqual(before);
      expect(resolveSpy).toHaveBeenCalledTimes(1);
    } finally {
      resolveSpy.mockRestore();
      publishSpy.mockRestore();
      targetSpy.mockRestore();
      dueSpy.mockRestore();
    }
  });
});
