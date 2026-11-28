import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { observeSlaTarget } from './sla-target-observation.js';
import { targetMinutesFor, type SlaPolicy, type SlaTimerType } from './sla.js';

const privateText = 'private-target-error-text';

function policy(overrides: Partial<SlaPolicy> = {}): SlaPolicy {
  return {
    policyId: 'sla-synthetic',
    version: 1,
    effectiveOn: '2026-01-01',
    memberTier: 'synthetic',
    hoursMode: 'after_hours',
    firstResponseTargetMinutes: 15,
    nextResponseTargetMinutes: 30,
    resolutionTargetMinutes: 240,
    escalationChain: [],
    quietHoursExempt: false,
    ...overrides,
  };
}

describe('sla target observation', () => {
  it('calls the real target helper and does not compute a due instant', () => {
    const source = readFileSync(new URL('./sla-target-observation.ts', import.meta.url), 'utf8');
    expect(source).toContain('targetMinutesFor');
    expect(source).not.toContain('dueAtFor');
    expect(source).not.toContain('planEscalation');
    expect(source).not.toContain('switch');
  });

  it('observes 15, 30, and 240 from the real helper', () => {
    const sample = policy();
    const chain = sample.escalationChain;
    const before = JSON.stringify(sample);
    const cases = [
      ['first_response', 15],
      ['next_response', 30],
      ['resolution', 240],
    ] as const;
    for (const [timerType, minutes] of cases) {
      const result = observeSlaTarget(sample, timerType);
      expect(result).toEqual({ status: 'observed', timerType, minutes });
      expect(result).toEqual({
        status: 'observed',
        timerType,
        minutes: targetMinutesFor(sample, timerType),
      });
      expect(Object.isFrozen(result)).toBe(true);
    }
    expect(observeSlaTarget(sample, 'first_response')).toEqual(
      observeSlaTarget(sample, 'first_response'),
    );
    expect(JSON.stringify(sample)).toBe(before);
    expect(sample.escalationChain).toBe(chain);
  });

  it('observes a null resolution target as minutes null', () => {
    const sample = policy({ resolutionTargetMinutes: null });
    const result = observeSlaTarget(sample, 'resolution');
    expect(result).toEqual({ status: 'observed', timerType: 'resolution', minutes: null });
    expect(targetMinutesFor(sample, 'resolution')).toBeNull();
    expect(Object.hasOwn(result, 'dueAt')).toBe(false);
    expect(Object.hasOwn(result, 'code')).toBe(false);
  });

  it('refuses a negative or non-integer field before the real helper reads it again', () => {
    let reads = 0;
    const negative = policy();
    Object.defineProperty(negative, 'firstResponseTargetMinutes', {
      configurable: true,
      get() {
        reads += 1;
        if (reads > 1) throw new Error(privateText);
        return -5;
      },
    });
    const negativeResult = observeSlaTarget(negative, 'first_response');
    expect(negativeResult).toEqual({ status: 'refused', code: 'invalid-target' });
    expect(reads).toBe(1);
    expect(JSON.stringify(negativeResult)).not.toContain(privateText);

    reads = 0;
    const fraction = policy();
    Object.defineProperty(fraction, 'nextResponseTargetMinutes', {
      configurable: true,
      get() {
        reads += 1;
        if (reads > 1) throw new Error(privateText);
        return 15.5;
      },
    });
    expect(observeSlaTarget(fraction, 'next_response')).toEqual({
      status: 'refused',
      code: 'invalid-target',
    });
    expect(reads).toBe(1);
  });

  it('refuses null on the response timers and an unknown timer type without a helper read', () => {
    let reads = 0;
    const sample = policy();
    for (const name of [
      'firstResponseTargetMinutes',
      'nextResponseTargetMinutes',
      'resolutionTargetMinutes',
    ]) {
      const current = sample[name as keyof SlaPolicy];
      Object.defineProperty(sample, name, {
        configurable: true,
        get() {
          reads += 1;
          return current;
        },
      });
    }
    expect(observeSlaTarget(sample, 'page_oncall')).toEqual({
      status: 'refused',
      code: 'invalid-target',
    });
    expect(reads).toBe(0);

    const nullResponse = policy({ firstResponseTargetMinutes: null as unknown as number });
    const nullNext = policy({ nextResponseTargetMinutes: null as unknown as number });
    expect(observeSlaTarget(nullResponse, 'first_response')).toEqual({
      status: 'refused',
      code: 'invalid-target',
    });
    expect(observeSlaTarget(nullNext, 'next_response')).toEqual({
      status: 'refused',
      code: 'invalid-target',
    });
    expect(Object.hasOwn(observeSlaTarget(sample, 'nope'), 'minutes')).toBe(false);
  });

  it.each([null, 4, ''])('refuses timer type %s', (timerType) => {
    expect(observeSlaTarget(policy(), timerType)).toEqual({
      status: 'refused',
      code: 'invalid-target',
    });
  });

  it('observes a zero target the helper returns', () => {
    const sample = policy({ firstResponseTargetMinutes: 0 });
    const timerType: SlaTimerType = 'first_response';
    expect(observeSlaTarget(sample, timerType)).toEqual({
      status: 'observed',
      timerType,
      minutes: targetMinutesFor(sample, timerType),
    });
  });
});
