import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { observeLocationWellFormed } from './location-well-formed-observation.js';
import {
  assertLocationWellFormed,
  TenancyInvariantError,
  type Location,
} from './tenancy.js';

function location(overrides: Partial<Location> = {}): Location {
  return {
    locationId: 'synthetic-location',
    tenantId: 'synthetic-tenant',
    legalEntityId: 'synthetic-entity',
    name: 'Synthetic Location',
    stateCode: 'MI',
    kind: 'physical',
    synthetic: true,
    ...overrides,
  } as Location;
}

function countedTenant(
  sample: Location,
): { readonly location: Location; readonly reads: () => number } {
  let reads = 0;
  const value: Record<string, unknown> = { ...sample };
  const tenantId = sample.tenantId;
  Object.defineProperty(value, 'tenantId', {
    enumerable: true,
    configurable: true,
    get() {
      reads += 1;
      return tenantId;
    },
  });
  return { location: value as unknown as Location, reads: () => reads };
}

describe('location well-formed observation', () => {
  it('calls the real shape check and does not copy its patterns', () => {
    const source = readFileSync(
      new URL('./location-well-formed-observation.ts', import.meta.url),
      'utf8',
    );
    expect(source).toContain('assertLocationWellFormed');
    expect(source).not.toContain('assertLegalEntityWellFormed');
    expect(source).not.toContain('assertLocationBelongsTo');
    expect(source).not.toContain('assertTenancyId');
    expect(source).not.toContain('[A-Z]{2}');
    expect(source).not.toContain('[a-z0-9-]{0,63}');
  });

  it('observes a physical location and a virtual location', () => {
    const rows = [
      location(),
      location({ kind: 'virtual', stateCode: 'OH' }),
      location({ kind: 'virtual', stateCode: 'OH', name: 'Other Synthetic Name' }),
    ];
    for (const row of rows) {
      const before = JSON.stringify(row);
      expect(() => assertLocationWellFormed(row)).not.toThrow();
      const result = observeLocationWellFormed(row);
      expect(result).toEqual({ status: 'observed', wellFormed: true });
      expect(Object.isFrozen(result)).toBe(true);
      expect(Object.hasOwn(result, 'locationId')).toBe(false);
      expect(JSON.stringify(row)).toBe(before);
    }
  });

  it('refuses producer failures after one tenant read and omits the error text', () => {
    const samples = [
      location({ tenantId: 'Synthetic' as Location['tenantId'] }),
      location({ legalEntityId: '' as Location['legalEntityId'] }),
      location({ locationId: 'synthetic_location' as Location['locationId'] }),
      location({ stateCode: 'mi' }),
      location({ stateCode: 'M' }),
      location({ stateCode: 'Michigan' }),
    ];
    const results = samples.map((sample) => {
      expect(() => assertLocationWellFormed(sample)).toThrow(TenancyInvariantError);
      const before = JSON.stringify(sample);
      const counted = countedTenant(sample);
      const result = observeLocationWellFormed(counted.location);
      expect(counted.reads()).toBe(1);
      expect(JSON.stringify(sample)).toBe(before);
      return result;
    });
    for (const result of results) {
      expect(result).toEqual({ status: 'refused', code: 'invalid-location' });
      expect(Object.hasOwn(result, 'wellFormed')).toBe(false);
    }
    const encoded = JSON.stringify(results);
    expect(encoded).not.toContain('must match');
    expect(encoded).not.toContain('two-letter');
    expect(encoded).not.toContain('Synthetic');
    expect(encoded).not.toContain('Michigan');
  });

  it('refuses closed local cases before the checker reads the tenant id', () => {
    const samples = [
      location({ kind: 'mailing' as Location['kind'] }),
      location({ synthetic: false }),
      location({ name: '' }),
    ];
    for (const sample of samples) {
      expect(() => assertLocationWellFormed(sample)).not.toThrow();
      const before = JSON.stringify(sample);
      const counted = countedTenant(sample);
      const result = observeLocationWellFormed(counted.location);
      expect(result).toEqual({ status: 'refused', code: 'invalid-location' });
      expect(counted.reads()).toBe(0);
      expect(JSON.stringify(sample)).toBe(before);
    }
  });
});
