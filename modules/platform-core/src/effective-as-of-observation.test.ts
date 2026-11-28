import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveEffectiveAsOf } from './effective-dating.js';
import * as dating from './effective-dating.js';
import { observeEffectiveAsOf } from './effective-as-of-observation.js';

describe('effective as-of observation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('calls resolveEffectiveAsOf for a supplied calendar date', () => {
    const source = readFileSync(
      new URL('./effective-as-of-observation.ts', import.meta.url),
      'utf8',
    );
    expect(source).toContain('resolveEffectiveAsOf');
    expect(source).not.toContain('isEffectiveDate');
    expect(source).not.toContain('selectEffectiveVersion');
    expect(source).not.toContain('toISOString');
    expect(source).not.toContain('new Date');
    expect(source).not.toContain('Date.parse');

    const input = { asOf: '2026-03-01' };
    const before = structuredClone(input);
    const marchExpected = resolveEffectiveAsOf(input.asOf);
    const leapExpected = resolveEffectiveAsOf('2024-02-29');
    const epochExpected = resolveEffectiveAsOf('1970-01-01');
    const producer = vi.spyOn(dating, 'resolveEffectiveAsOf');
    const selector = vi.spyOn(dating, 'selectEffectiveVersion');

    const march = observeEffectiveAsOf(input);
    const leap = observeEffectiveAsOf({ asOf: '2024-02-29' });
    const epoch = observeEffectiveAsOf({ asOf: '1970-01-01' });

    expect(marchExpected).toBe('2026-03-01');
    expect(leapExpected).toBe('2024-02-29');
    expect(epochExpected).toBe('1970-01-01');
    expect(march).toEqual({ status: 'observed', asOf: '2026-03-01' });
    expect(leap).toEqual({ status: 'observed', asOf: '2024-02-29' });
    expect(epoch).toEqual({ status: 'observed', asOf: '1970-01-01' });
    if (march.status !== 'observed') throw new Error('expected observed asOf');
    expect(Object.isFrozen(march)).toBe(true);
    expect(march).not.toHaveProperty('version');
    expect(march).not.toHaveProperty('effectiveOn');
    expect(input).toEqual(before);
    input.asOf = '1999-01-01';
    expect(march.asOf).toBe('2026-03-01');
    expect(producer).toHaveBeenCalledTimes(3);
    expect(selector).not.toHaveBeenCalled();
  });

  it('refuses a bad calendar string from the helper and returns no exception text', () => {
    const producer = vi.spyOn(dating, 'resolveEffectiveAsOf');
    for (const asOf of ['2026-02-29', '2026-02-30']) {
      const input = { asOf };
      const before = structuredClone(input);
      const result = observeEffectiveAsOf(input);
      expect(result).toEqual({ status: 'refused', code: 'invalid-as-of' });
      expect(result).not.toHaveProperty('message');
      expect(result).not.toHaveProperty('asOf');
      expect(result).not.toHaveProperty('version');
      expect(Object.isFrozen(result)).toBe(true);
      expect(input).toEqual(before);
    }
    expect(producer).toHaveBeenCalledTimes(2);
  });

  it('refuses a missing asOf before the helper', () => {
    const producer = vi.spyOn(dating, 'resolveEffectiveAsOf');
    const selector = vi.spyOn(dating, 'selectEffectiveVersion');
    const cases: unknown[] = [{}, { asOf: undefined }, null, undefined, []];
    for (const input of cases) {
      const before = typeof input === 'object' && input !== null ? structuredClone(input) : input;
      const result = observeEffectiveAsOf(input);
      expect(result).toEqual({ status: 'refused', code: 'invalid-as-of' });
      expect(result).not.toHaveProperty('asOf');
      expect(Object.isFrozen(result)).toBe(true);
      expect(input).toEqual(before);
    }
    expect(producer).not.toHaveBeenCalled();
    expect(selector).not.toHaveBeenCalled();
  });
});
