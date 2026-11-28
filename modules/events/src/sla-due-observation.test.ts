import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { observeSlaDue } from './sla-due-observation.js';
import { dueAtFor, targetMinutesFor, type SlaPolicy } from './sla.js';

const privatePolicy = 'policy-private-undefined-target-text';
const privateInstant = 'not-an-instant-private-text';

function policy(overrides: Partial<SlaPolicy> = {}): SlaPolicy {
  return {
    policyId: 'sla-synthetic',
    version: 1,
    effectiveOn: '2026-01-01',
    memberTier: 'synthetic',
    hoursMode: 'after_hours',
    firstResponseTargetMinutes: 60,
    nextResponseTargetMinutes: 15,
    resolutionTargetMinutes: 240,
    escalationChain: [],
    quietHoursExempt: false,
    ...overrides,
  };
}

describe('sla due observation', () => {
  it('calls the real due helper and does not plan an escalation', () => {
    const source = readFileSync(new URL('./sla-due-observation.ts', import.meta.url), 'utf8');
    expect(source).toContain('dueAtFor');
    expect(source).toContain('targetMinutesFor');
    expect(source).not.toContain('planEscalation');
    expect(source).not.toContain('publishSlaPolicy');
    expect(source).not.toContain('* 60');
  });

  it('copies the real due instant for positive response targets', () => {
    const sample = policy();
    const startedAt = '2026-03-02T08:00:00Z';
    const chain = sample.escalationChain;
    const before = JSON.stringify(sample);
    const first = observeSlaDue(sample, 'first_response', startedAt);
    const firstAgain = observeSlaDue(sample, 'first_response', startedAt);
    const next = observeSlaDue(sample, 'next_response', startedAt);
    expect(first).toEqual({
      status: 'observed',
      timerType: 'first_response',
      dueAt: dueAtFor(sample, 'first_response', startedAt),
    });
    expect(firstAgain).toEqual(first);
    expect(next).toEqual({
      status: 'observed',
      timerType: 'next_response',
      dueAt: dueAtFor(sample, 'next_response', startedAt),
    });
    expect(Object.isFrozen(first)).toBe(true);
    expect(JSON.stringify(sample)).toBe(before);
    expect(sample.escalationChain).toBe(chain);
  });

  it('refuses a null resolution target without the policy text or a due instant', () => {
    const sample = policy({
      policyId: privatePolicy,
      resolutionTargetMinutes: null,
    });
    expect(targetMinutesFor(sample, 'resolution')).toBeNull();
    const result = observeSlaDue(sample, 'resolution', '2026-03-02T08:00:00Z');
    expect(result).toEqual({ status: 'refused', code: 'target-undefined' });
    expect(Object.hasOwn(result, 'dueAt')).toBe(false);
    expect(JSON.stringify(result)).not.toContain(privatePolicy);
    expect(JSON.stringify(result)).not.toContain('defines no');
  });

  it('observes a resolution target the policy does define', () => {
    const sample = policy();
    const startedAt = '2026-03-02T08:00:00Z';
    expect(observeSlaDue(sample, 'resolution', startedAt)).toEqual({
      status: 'observed',
      timerType: 'resolution',
      dueAt: dueAtFor(sample, 'resolution', startedAt),
    });
  });

  it('refuses an instant the real helper rejects and omits the exception text', () => {
    const result = observeSlaDue(policy(), 'first_response', privateInstant);
    expect(result).toEqual({ status: 'refused', code: 'invalid-instant' });
    expect(JSON.stringify(result)).not.toContain(privateInstant);
    expect(Object.hasOwn(result, 'dueAt')).toBe(false);
  });

  it.each(['page_oncall', '', null, 4])('refuses unknown timer type %s', (timerType) => {
    const result = observeSlaDue(policy(), timerType, '2026-03-02T08:00:00Z');
    expect(result).toEqual({ status: 'refused', code: 'invalid-timer' });
    expect(Object.hasOwn(result, 'dueAt')).toBe(false);
  });
});
