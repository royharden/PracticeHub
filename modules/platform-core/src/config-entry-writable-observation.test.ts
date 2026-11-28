import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import {
  observeConfigEntryWritable,
  type ConfigEntryWritableRequestV1,
} from './config-entry-writable-observation.js';
import * as config from './config-registry.js';
import * as tenancy from './tenancy.js';

const LEAK = 'synthetic-config-entry-leak';
const WHEN = '2026-01-01T00:00:00Z';

function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenantId: 'synthetic-tenant',
    namespace: 'policy',
    key: 'accepting-new-patients',
    value: { kind: 'synthetic' },
    phiClass: 'none',
    counselOwned: false,
    revision: 1,
    changedBy: 'synthetic-actor',
    ...overrides,
  };
}

function request(candidate: unknown = entry()): ConfigEntryWritableRequestV1 {
  return { entry: candidate };
}

describe('observeConfigEntryWritable', () => {
  it('calls the real write check and does not copy its checks', () => {
    const source = readFileSync(
      new URL('./config-entry-writable-observation.ts', import.meta.url),
      'utf8',
    );
    expect(source).toContain('assertConfigEntryWritable');
    expect(source).not.toContain('lookupAcceptingNewPatients');
    expect(source).not.toContain('resolveConfig');
    expect(source).not.toContain('acceptancePolicyKey');
    expect(source).not.toContain('assertTenancyId');
    expect(source).not.toContain('accepting-new-patients');
    expect(source).not.toContain('Date.parse');
    expect(source).not.toContain('new Date');
    expect(source).not.toContain('.sort');
  });

  it('observes the named policy entry as writable', () => {
    const candidate = entry();
    const input = request(candidate);
    config.assertConfigEntryWritable(candidate as unknown as config.ConfigEntry);
    const result = observeConfigEntryWritable(input);
    expect(result).toEqual({ status: 'observed', writable: true });
    expect(Object.isFrozen(result)).toBe(true);
    if (result.status === 'observed') {
      expect(Object.keys(result).sort()).toEqual(['status', 'writable']);
    }
  });

  it('observes a counsel-owned location entry and does not mutate it', () => {
    const candidate = entry({
      namespace: 'branding',
      key: 'section/item',
      phiClass: 'demographic',
      revision: 2,
      counselOwned: true,
      changeControlRef: 'synthetic-change',
      locationId: 'synthetic-location',
      legalEntityId: 'synthetic-entity',
      changedAt: WHEN,
    });
    const input = request(candidate);
    const before = JSON.stringify(input);
    const result = observeConfigEntryWritable(input);
    expect(result).toEqual({ status: 'observed', writable: true });
    expect(JSON.stringify(input)).toBe(before);
    expect(candidate.locationId).toBe('synthetic-location');
    expect(candidate.legalEntityId).toBe('synthetic-entity');
    expect(candidate.changeControlRef).toBe('synthetic-change');
  });

  it('refuses the producer failures without exception text', () => {
    const cases: Array<{
      readonly candidate: Record<string, unknown>;
      readonly errorName: 'ConfigRegistryError' | 'TenancyInvariantError';
    }> = [
      { candidate: entry({ namespace: 'brand' }), errorName: 'ConfigRegistryError' },
      { candidate: entry({ phiClass: 'PHI' }), errorName: 'ConfigRegistryError' },
      { candidate: entry({ key: 'Bad Key' }), errorName: 'ConfigRegistryError' },
      {
        candidate: entry({ locationId: 'synthetic-location' }),
        errorName: 'ConfigRegistryError',
      },
      { candidate: entry({ counselOwned: true }), errorName: 'ConfigRegistryError' },
      { candidate: entry({ revision: 0 }), errorName: 'ConfigRegistryError' },
      { candidate: entry({ revision: 1.5 }), errorName: 'ConfigRegistryError' },
      { candidate: entry({ changedBy: 'Synthetic Actor' }), errorName: 'ConfigRegistryError' },
      { candidate: entry({ tenantId: 'Synthetic' }), errorName: 'TenancyInvariantError' },
    ];
    const messages = cases.map(({ candidate, errorName }) => {
      let message = '';
      try {
        config.assertConfigEntryWritable(candidate as unknown as config.ConfigEntry);
      } catch (error) {
        const matches =
          errorName === 'ConfigRegistryError'
            ? error instanceof config.ConfigRegistryError
            : error instanceof tenancy.TenancyInvariantError;
        expect(matches).toBe(true);
        message = error instanceof Error ? error.message : '';
      }
      expect(message.length).toBeGreaterThan(0);
      return message;
    });
    const writeSpy = vi.spyOn(config, 'assertConfigEntryWritable');
    const lookupSpy = vi.spyOn(config, 'lookupAcceptingNewPatients');
    const resolveSpy = vi.spyOn(config, 'resolveConfig');
    const keySpy = vi.spyOn(config, 'acceptancePolicyKey');
    try {
      cases.forEach(({ candidate }, index) => {
        writeSpy.mockClear();
        const result = observeConfigEntryWritable(request(candidate));
        expect(result).toEqual({ status: 'refused', code: 'invalid-config-entry' });
        expect(Object.hasOwn(result, 'writable')).toBe(false);
        expect(Object.keys(result).sort()).toEqual(['code', 'status']);
        expect(writeSpy).toHaveBeenCalledTimes(1);
        const encoded = JSON.stringify(result);
        expect(encoded).not.toContain(messages[index] ?? '');
        expect(encoded).not.toContain('accepting-new-patients');
        expect(encoded).not.toContain('synthetic-tenant');
      });
      expect(lookupSpy).not.toHaveBeenCalled();
      expect(resolveSpy).not.toHaveBeenCalled();
      expect(keySpy).not.toHaveBeenCalled();
    } finally {
      writeSpy.mockRestore();
      lookupSpy.mockRestore();
      resolveSpy.mockRestore();
      keySpy.mockRestore();
    }
  });

  it('refuses a non-object value or a non-instant changedAt before the call', () => {
    const writeSpy = vi.spyOn(config, 'assertConfigEntryWritable');
    const assertSpy = vi.spyOn(tenancy, 'assertTenancyId');
    const cases = [
      request(entry({ value: 'synthetic' })),
      request(entry({ value: null })),
      request(entry({ value: ['synthetic'] })),
      request(entry({ changedAt: '2026-01-01' })),
      request(entry({ changedAt: '2026-01-01T00:00:00' })),
      request(entry({ changedAt: null })),
    ];
    try {
      for (const input of cases) {
        writeSpy.mockClear();
        assertSpy.mockClear();
        const result = observeConfigEntryWritable(input);
        expect(result).toEqual({ status: 'refused', code: 'invalid-config-entry' });
        expect(writeSpy).not.toHaveBeenCalled();
        expect(assertSpy).not.toHaveBeenCalled();
        expect(JSON.stringify(result)).not.toContain('synthetic-tenant');
      }
    } finally {
      writeSpy.mockRestore();
      assertSpy.mockRestore();
    }
  });

  it.each([
    ['Date', new Date(0)],
    ['Map', new Map([['kind', 'synthetic']])],
    ['Set', new Set(['synthetic'])],
    ['RegExp', /synthetic/],
    [
      'class instance',
      new (class SyntheticValue {
        kind = 'synthetic';
      })(),
    ],
  ])('refuses a non-plain %s value before the real helper', (_label, value) => {
    // Regression: r1 admitted every non-array object and reported these writable.
    const writeSpy = vi.spyOn(config, 'assertConfigEntryWritable');
    const assertSpy = vi.spyOn(tenancy, 'assertTenancyId');
    try {
      const result = observeConfigEntryWritable(request(entry({ value })));
      expect(result).toEqual({ status: 'refused', code: 'invalid-config-entry' });
      expect(Object.isFrozen(result)).toBe(true);
      expect(writeSpy).not.toHaveBeenCalled();
      expect(assertSpy).not.toHaveBeenCalled();
    } finally {
      writeSpy.mockRestore();
      assertSpy.mockRestore();
    }
  });

  it.each([
    ['ordinary', { kind: 'synthetic' }],
    ['frozen ordinary', Object.freeze({ kind: 'synthetic' })],
    [
      'null prototype',
      Object.assign(Object.create(null) as Record<string, unknown>, { kind: 'synthetic' }),
    ],
  ])('keeps the %s plain-object value writable', (_label, value) => {
    const candidate = Object.freeze(entry({ value }));
    const writeSpy = vi.spyOn(config, 'assertConfigEntryWritable');
    try {
      expect(observeConfigEntryWritable(request(candidate))).toEqual({
        status: 'observed',
        writable: true,
      });
      expect(writeSpy).toHaveBeenCalledExactlyOnceWith(candidate);
      expect(candidate.value).toBe(value);
    } finally {
      writeSpy.mockRestore();
    }
  });

  it.each([
    '2026-13-01T00:00:00Z',
    '2026-00-01T00:00:00Z',
    '2026-01-00T00:00:00Z',
    '2026-01-32T00:00:00Z',
    '2026-04-31T00:00:00Z',
    '2026-02-30T00:00:00Z',
    '2025-02-29T00:00:00Z',
    '1900-02-29T00:00:00Z',
    '2100-02-29T00:00:00Z',
    '2026-01-01T24:00:00Z',
    '2026-01-01T25:00:00Z',
    '2026-01-01T00:60:00Z',
    '2026-01-01T00:00:60Z',
    '2026-01-01T00:00:99Z',
  ])('refuses the impossible UTC instant %s before the real helper', (changedAt) => {
    // Regression: r1 checked digit shape only, including normalized overflow.
    const writeSpy = vi.spyOn(config, 'assertConfigEntryWritable');
    const assertSpy = vi.spyOn(tenancy, 'assertTenancyId');
    try {
      const result = observeConfigEntryWritable(request(entry({ changedAt })));
      expect(result).toEqual({ status: 'refused', code: 'invalid-config-entry' });
      expect(writeSpy).not.toHaveBeenCalled();
      expect(assertSpy).not.toHaveBeenCalled();
    } finally {
      writeSpy.mockRestore();
      assertSpy.mockRestore();
    }
  });

  it.each([
    '0000-02-29T00:00:00Z',
    '0099-01-01T00:00:00Z',
    '1900-02-28T23:59:59Z',
    '2000-02-29T23:59:59Z',
    '2024-02-29T23:59:59Z',
    '2026-01-01T00:00:00.1Z',
    '2026-01-01T00:00:00.12Z',
    '2026-01-01T00:00:00.123Z',
    '2026-12-31T23:59:59.000Z',
  ])('keeps the valid UTC instant %s writable without mutation', (changedAt) => {
    const candidate = Object.freeze(
      entry({ value: Object.freeze({ kind: 'synthetic' }), changedAt }),
    );
    const writeSpy = vi.spyOn(config, 'assertConfigEntryWritable');
    try {
      expect(observeConfigEntryWritable(request(candidate))).toEqual({
        status: 'observed',
        writable: true,
      });
      expect(writeSpy).toHaveBeenCalledExactlyOnceWith(candidate);
      expect(candidate.changedAt).toBe(changedAt);
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('calls the write check once and lets the producer assert the tenant', () => {
    const writeSpy = vi.spyOn(config, 'assertConfigEntryWritable');
    const assertSpy = vi.spyOn(tenancy, 'assertTenancyId');
    const lookupSpy = vi.spyOn(config, 'lookupAcceptingNewPatients');
    const resolveSpy = vi.spyOn(config, 'resolveConfig');
    const keySpy = vi.spyOn(config, 'acceptancePolicyKey');
    try {
      const result = observeConfigEntryWritable(request());
      expect(result).toEqual({ status: 'observed', writable: true });
      expect(writeSpy).toHaveBeenCalledTimes(1);
      expect(assertSpy).toHaveBeenCalledTimes(1);
      expect(assertSpy).toHaveBeenCalledWith('synthetic-tenant', 'tenantId');
      expect(lookupSpy).not.toHaveBeenCalled();
      expect(resolveSpy).not.toHaveBeenCalled();
      expect(keySpy).not.toHaveBeenCalled();
    } finally {
      writeSpy.mockRestore();
      assertSpy.mockRestore();
      lookupSpy.mockRestore();
      resolveSpy.mockRestore();
      keySpy.mockRestore();
    }
  });

  it('does not mutate the request', () => {
    const value = { kind: 'synthetic' };
    const candidate = entry({ value });
    const input = request(candidate);
    const before = JSON.stringify(input);
    const result = observeConfigEntryWritable(input);
    value.kind = 'changed';
    expect(result).toEqual({ status: 'observed', writable: true });
    expect(JSON.parse(before).entry.value.kind).toBe('synthetic');
    expect(candidate.value).toBe(value);
  });

  it('refuses when a read throws and does not call the helper or copy the error', () => {
    const writeSpy = vi.spyOn(config, 'assertConfigEntryWritable');
    const input = new Proxy(request(), {
      get() {
        throw new Error(LEAK);
      },
    });
    try {
      const result = observeConfigEntryWritable(input);
      expect(result).toEqual({ status: 'refused', code: 'invalid-config-entry' });
      expect(writeSpy).not.toHaveBeenCalled();
      expect(JSON.stringify(result)).not.toContain(LEAK);
    } finally {
      writeSpy.mockRestore();
    }
  });
});
