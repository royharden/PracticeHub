import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import { observeSlaPolicyValidity } from './policy-validity-observation.js';
import * as sla from './sla.js';

const SAMPLE_CHAIN: readonly sla.EscalationStep[] = [
  { afterMinutes: 15, action: 'notify_owner', target: 'synthetic-owner' },
  { afterMinutes: 15, action: 'page_oncall', target: 'synthetic-rotation' },
];

function policy(chain: readonly sla.EscalationStep[] = SAMPLE_CHAIN): sla.SlaPolicy {
  return {
    policyId: 'synthetic-policy',
    version: 1,
    effectiveOn: '2026-01-01',
    memberTier: 'synthetic',
    hoursMode: 'after_hours',
    firstResponseTargetMinutes: 15,
    nextResponseTargetMinutes: 30,
    resolutionTargetMinutes: null,
    escalationChain: chain,
    quietHoursExempt: false,
  };
}

describe('observeSlaPolicyValidity', () => {
  it('calls the real validator and does not copy the chain walk or publish', () => {
    const source = readFileSync(
      new URL('./policy-validity-observation.ts', import.meta.url),
      'utf8',
    );
    expect(source).toContain('assertPolicyValid');
    expect(source).not.toContain('resolveSlaPolicy');
    expect(source).not.toContain('targetMinutesFor');
    expect(source).not.toContain('publishSlaPolicyVersion');
    expect(source).not.toContain('afterMinutes');
    expect(source).not.toContain('escalationChain');
    expect(source).not.toContain('.sort');
  });

  it('observes the named policy and an empty chain', () => {
    const named = observeSlaPolicyValidity(policy());
    const empty = observeSlaPolicyValidity(policy([]));
    expect(named).toEqual({ status: 'observed', valid: true });
    expect(empty).toEqual({ status: 'observed', valid: true });
    expect(Object.isFrozen(named)).toBe(true);
    expect(Object.keys(named).sort()).toEqual(['status', 'valid']);
    expect(JSON.stringify(named)).not.toContain('synthetic-policy');
    expect(JSON.stringify(named)).not.toContain('audit');
  });

  it('keeps equal thresholds in caller order', () => {
    const chain = [
      { afterMinutes: 15, action: 'page_oncall' as const, target: 'synthetic-rotation' },
      { afterMinutes: 15, action: 'notify_owner' as const, target: 'synthetic-owner' },
    ];
    const input = policy(chain);
    const result = observeSlaPolicyValidity(input);
    expect(result).toEqual({ status: 'observed', valid: true });
    expect(input.escalationChain).toBe(chain);
    expect(input.escalationChain.map((step) => step.action)).toEqual([
      'page_oncall',
      'notify_owner',
    ]);
  });

  it('refuses the five producer failures without returning exception text', () => {
    const assertSpy = vi.spyOn(sla, 'assertPolicyValid');
    const resolveSpy = vi.spyOn(sla, 'resolveSlaPolicy');
    const targetSpy = vi.spyOn(sla, 'targetMinutesFor');
    const publishSpy = vi.spyOn(sla, 'publishSlaPolicyVersion');
    const cases: sla.SlaPolicy[] = [
      { ...policy(), firstResponseTargetMinutes: 0 },
      { ...policy(), nextResponseTargetMinutes: -1 },
      policy([{ afterMinutes: -1, action: 'notify_owner', target: 'synthetic-owner' }]),
      policy([
        { afterMinutes: 15, action: 'notify_owner', target: 'synthetic-owner' },
        { afterMinutes: 14, action: 'page_oncall', target: 'synthetic-rotation' },
      ]),
      policy([
        {
          afterMinutes: 15,
          action: 'synthetic-unknown-action' as sla.EscalationAction,
          target: 'synthetic-owner',
        },
      ]),
    ];
    try {
      for (const input of cases) {
        let message = '';
        try {
          sla.assertPolicyValid(input);
        } catch (error) {
          expect(error).toBeInstanceOf(sla.SlaError);
          message = error instanceof sla.SlaError ? error.message : '';
        }
        expect(message).toContain('synthetic-policy');
        assertSpy.mockClear();
        const result = observeSlaPolicyValidity(input);
        expect(result).toEqual({ status: 'refused', code: 'invalid-policy' });
        expect(Object.isFrozen(result)).toBe(true);
        expect(Object.keys(result).sort()).toEqual(['code', 'status']);
        expect(assertSpy).toHaveBeenCalledTimes(1);
        const encoded = JSON.stringify(result);
        expect(encoded).not.toContain(message);
        expect(encoded).not.toContain('synthetic-policy');
        expect(encoded).not.toContain('synthetic-unknown-action');
      }
      expect(resolveSpy).not.toHaveBeenCalled();
      expect(targetSpy).not.toHaveBeenCalled();
      expect(publishSpy).not.toHaveBeenCalled();
    } finally {
      assertSpy.mockRestore();
      resolveSpy.mockRestore();
      targetSpy.mockRestore();
      publishSpy.mockRestore();
    }
  });

  it('calls the validator once for a valid policy and does not publish', () => {
    const assertSpy = vi.spyOn(sla, 'assertPolicyValid');
    const publishSpy = vi.spyOn(sla, 'publishSlaPolicyVersion');
    const resolveSpy = vi.spyOn(sla, 'resolveSlaPolicy');
    const targetSpy = vi.spyOn(sla, 'targetMinutesFor');
    try {
      const result = observeSlaPolicyValidity(policy());
      expect(result).toEqual({ status: 'observed', valid: true });
      expect(assertSpy).toHaveBeenCalledTimes(1);
      expect(publishSpy).not.toHaveBeenCalled();
      expect(resolveSpy).not.toHaveBeenCalled();
      expect(targetSpy).not.toHaveBeenCalled();
    } finally {
      assertSpy.mockRestore();
      publishSpy.mockRestore();
      resolveSpy.mockRestore();
      targetSpy.mockRestore();
    }
  });

  it('does not mutate the policy', () => {
    const chain = [
      { afterMinutes: 15, action: 'notify_owner' as const, target: 'synthetic-owner' },
      { afterMinutes: 15, action: 'page_oncall' as const, target: 'synthetic-rotation' },
    ];
    const input = {
      policyId: 'synthetic-policy',
      version: 1,
      effectiveOn: '2026-01-01',
      memberTier: 'synthetic',
      hoursMode: 'after_hours' as const,
      firstResponseTargetMinutes: 15,
      nextResponseTargetMinutes: 30,
      resolutionTargetMinutes: null,
      escalationChain: chain,
      quietHoursExempt: false,
    };
    const before = JSON.stringify(input);
    const result = observeSlaPolicyValidity(input);
    input.firstResponseTargetMinutes = 1;
    expect(result).toEqual({ status: 'observed', valid: true });
    expect(input.escalationChain).toBe(chain);
    expect(JSON.parse(before).firstResponseTargetMinutes).toBe(15);
    expect(JSON.parse(before).resolutionTargetMinutes).toBeNull();
  });
});
