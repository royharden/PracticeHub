import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isEffectiveDate } from './effective-dating.js';
import * as dating from './effective-dating.js';
import { observeEffectiveDate } from './effective-date-observation.js';

const validDates = ['2026-01-01', '2024-02-29'] as const;
const invalidDates = ['2026-02-29', '2026-02-30', '2026-01-1', ''] as const;

describe('effective date observation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('calls isEffectiveDate and does not select a version', () => {
    const source = readFileSync(
      new URL('./effective-date-observation.ts', import.meta.url),
      'utf8',
    );
    expect(source).toContain('isEffectiveDate');
    expect(source).not.toContain('resolveEffectiveAsOf');
    expect(source).not.toContain('selectEffectiveVersion');
    expect(source).not.toContain('toISOString');
    expect(source).not.toContain('Date.parse');
    expect(source).not.toContain('T00:00:00Z');
    expect(source).not.toContain('.slice');
    expect(source).not.toContain('isoDatePattern');
  });

  it('records real calendar dates as valid', () => {
    const before = [...validDates];
    const expected = validDates.map((value) => isEffectiveDate(value));
    const producer = vi.spyOn(dating, 'isEffectiveDate');
    const asOf = vi.spyOn(dating, 'resolveEffectiveAsOf');
    const selector = vi.spyOn(dating, 'selectEffectiveVersion');

    const results = validDates.map((value) => observeEffectiveDate(value));

    expect(expected).toEqual([true, true]);
    expect(results).toEqual([
      { status: 'observed', valid: true },
      { status: 'observed', valid: true },
    ]);
    for (const result of results) {
      expect(Object.isFrozen(result)).toBe(true);
      expect(result).not.toHaveProperty('version');
      expect(result).not.toHaveProperty('asOf');
      expect(result).not.toHaveProperty('effectiveOn');
    }
    expect(validDates).toEqual(before);
    expect(producer).toHaveBeenCalledTimes(2);
    expect(asOf).not.toHaveBeenCalled();
    expect(selector).not.toHaveBeenCalled();
  });

  it('records a bad calendar string as observed false and does not throw', () => {
    const before = [...invalidDates];
    for (const value of invalidDates) {
      expect(() => observeEffectiveDate(value)).not.toThrow();
    }
    const expected = invalidDates.map((value) => isEffectiveDate(value));
    const producer = vi.spyOn(dating, 'isEffectiveDate');
    const asOf = vi.spyOn(dating, 'resolveEffectiveAsOf');

    const results = invalidDates.map((value) => observeEffectiveDate(value));

    expect(expected).toEqual([false, false, false, false]);
    expect(results).toEqual(invalidDates.map(() => ({ status: 'observed', valid: false })));
    for (const result of results) {
      expect(result.status).toBe('observed');
      expect(result).not.toHaveProperty('code');
      expect(result).not.toHaveProperty('version');
    }
    expect(invalidDates).toEqual(before);
    expect(producer).toHaveBeenCalledTimes(4);
    expect(asOf).not.toHaveBeenCalled();
  });
});
