import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { observeEffectiveVersion } from './effective-version-observation.js';
import { selectEffectiveVersion } from './effective-dating.js';
import * as dating from './effective-dating.js';

function row(version: number, effectiveOn: string) {
  return { version, effectiveOn };
}

function ask(versions: readonly { version: number; effectiveOn: string }[], asOf: string) {
  return { versions, asOf };
}

describe('effective-version observation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('calls selectEffectiveVersion and does not copy the filter', () => {
    const source = readFileSync(
      new URL('./effective-version-observation.ts', import.meta.url),
      'utf8',
    );
    expect(source).toContain('selectEffectiveVersion');
    expect(source).toContain('isEffectiveDate');
    expect(source).not.toContain('resolveEffectiveAsOf');
    expect(source).not.toContain('resolveSlaPolicy');
    expect(source).not.toContain('.filter');
    expect(source).not.toContain('<=');
  });

  it('returns the version already effective on the asked date', () => {
    const versions = [row(1, '2026-01-01'), row(2, '2026-06-01')];
    const march = ask(versions, '2026-03-01');
    const june = ask(versions, '2026-06-01');
    const before = structuredClone(versions);
    expect(selectEffectiveVersion(versions, '2026-03-01')?.version).toBe(1);
    expect(selectEffectiveVersion(versions, '2026-06-01')?.version).toBe(2);
    const selector = vi.spyOn(dating, 'selectEffectiveVersion');
    const today = vi.spyOn(dating, 'resolveEffectiveAsOf');

    const early = observeEffectiveVersion(march);
    const boundary = observeEffectiveVersion(june);

    expect(early).toEqual({ status: 'observed', version: 1 });
    expect(boundary).toEqual({ status: 'observed', version: 2 });
    expect(Object.isFrozen(early)).toBe(true);
    expect(early).not.toHaveProperty('policyId');
    expect(early).not.toHaveProperty('effectiveOn');
    expect(versions).toEqual(before);
    const first = versions[0];
    if (first === undefined) throw new Error('missing version row');
    first.version = 9;
    expect(early).toEqual({ status: 'observed', version: 1 });
    expect(selector).toHaveBeenCalledTimes(2);
    expect(today).not.toHaveBeenCalled();
  });

  it('keeps the higher version when its date is earlier', () => {
    const versions = [row(3, '2025-01-01'), row(2, '2026-01-01')];
    const input = ask(versions, '2026-03-01');
    expect(selectEffectiveVersion(versions, '2026-03-01')?.version).toBe(3);
    const result = observeEffectiveVersion(input);
    expect(result).toEqual({ status: 'observed', version: 3 });
    expect(result).not.toHaveProperty('policyId');
  });

  it('returns null when no version is effective', () => {
    const future = [row(2, '2026-06-01')];
    expect(selectEffectiveVersion([], '2026-03-01')).toBeUndefined();
    expect(selectEffectiveVersion(future, '2026-03-01')).toBeUndefined();
    const selector = vi.spyOn(dating, 'selectEffectiveVersion');
    expect(observeEffectiveVersion(ask([], '2026-03-01'))).toEqual({
      status: 'observed',
      version: null,
    });
    expect(observeEffectiveVersion(ask(future, '2026-03-01'))).toEqual({
      status: 'observed',
      version: null,
    });
    expect(selector).toHaveBeenCalledTimes(2);
  });

  it('refuses a bad calendar string before calling the selector', () => {
    const selector = vi.spyOn(dating, 'selectEffectiveVersion');
    const today = vi.spyOn(dating, 'resolveEffectiveAsOf');
    const good = [row(1, '2026-01-01')];
    const cases: readonly unknown[] = [
      null,
      [],
      { versions: good, asOf: '2026-03-01T00:00:00Z' },
      { versions: good, asOf: '2026-02-30' },
      { versions: good, asOf: '03/01/2026' },
      { versions: [row(1, '2026-13-01')], asOf: '2026-03-01' },
      { versions: [row(1, '2026-02-30')], asOf: '2026-03-01' },
      { versions: good },
      { asOf: '2026-03-01' },
    ];
    for (const input of cases) {
      const result = observeEffectiveVersion(input);
      expect(result).toEqual({ status: 'refused', code: 'invalid-version' });
      expect(Object.isFrozen(result)).toBe(true);
      expect(result).not.toHaveProperty('version');
      expect(result).not.toHaveProperty('policyId');
    }
    const refusedInput = ask(good, '2026-02-30');
    const snapshot = structuredClone(refusedInput);
    observeEffectiveVersion(refusedInput);
    expect(refusedInput).toEqual(snapshot);
    expect(selector).not.toHaveBeenCalled();
    expect(today).not.toHaveBeenCalled();
  });
});
