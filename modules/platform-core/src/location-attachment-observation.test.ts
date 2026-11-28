import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { observeLocationAttachment } from './location-attachment-observation.js';
import {
  assertLocationBelongsTo,
  TenancyInvariantError,
  type LegalEntity,
  type Location,
} from './tenancy.js';

function entity(overrides: Partial<LegalEntity> = {}): LegalEntity {
  return {
    legalEntityId: 'synthetic-entity',
    tenantId: 'synthetic-tenant',
    name: 'Synthetic Entity',
    entityType: 'PC',
    synthetic: true,
    ...overrides,
  } as LegalEntity;
}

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

describe('location attachment observation', () => {
  it('calls the real attachment checker and does not copy its comparison', () => {
    const source = readFileSync(
      new URL('./location-attachment-observation.ts', import.meta.url),
      'utf8',
    );
    expect(source).toContain('assertLocationBelongsTo');
    expect(source).not.toContain('assertLegalEntityWellFormed');
    expect(source).not.toContain('assertLocationWellFormed');
    expect(source).not.toContain('assertTenancyId');
    expect(source).not.toContain('location.tenantId !==');
    expect(source).not.toContain('entity.tenantId !==');
    expect(source).not.toContain('location.legalEntityId !==');
    expect(source).not.toContain('entity.legalEntityId !==');
  });

  it('observes a physical location and a virtual location', () => {
    for (const kind of ['physical', 'virtual'] as const) {
      const place = location({ kind });
      const row = entity();
      const beforePlace = JSON.stringify(place);
      const beforeRow = JSON.stringify(row);
      expect(() => assertLocationBelongsTo(place, row)).not.toThrow();
      const result = observeLocationAttachment(place, row);
      expect(result).toEqual({ status: 'observed', attached: true });
      expect(Object.isFrozen(result)).toBe(true);
      expect(Object.hasOwn(result, 'locationId')).toBe(false);
      expect(JSON.stringify(place)).toBe(beforePlace);
      expect(JSON.stringify(row)).toBe(beforeRow);
    }
  });

  it('refuses a cross-tenant pair and a cross-entity pair without the error text', () => {
    const samples: ReadonlyArray<readonly [Location, LegalEntity, number]> = [
      [location({ tenantId: 'other-tenant' as Location['tenantId'] }), entity(), 3],
      [
        location({ legalEntityId: 'other-entity' as Location['legalEntityId'] }),
        entity(),
        2,
      ],
    ];
    const results = samples.map(([place, row, reads]) => {
      expect(() => assertLocationBelongsTo(place, row)).toThrow(TenancyInvariantError);
      const beforePlace = JSON.stringify(place);
      const beforeRow = JSON.stringify(row);
      const counted = countedTenant(place);
      const result = observeLocationAttachment(counted.location, row);
      expect(counted.reads()).toBe(reads);
      expect(JSON.stringify(place)).toBe(beforePlace);
      expect(JSON.stringify(row)).toBe(beforeRow);
      return result;
    });
    for (const result of results) {
      expect(result).toEqual({ status: 'refused', code: 'invalid-attachment' });
      expect(Object.hasOwn(result, 'attached')).toBe(false);
    }
    const encoded = JSON.stringify(results);
    expect(encoded).not.toContain('cannot attach');
    expect(encoded).not.toContain('references legal entity');
  });

  it('refuses closed local cases before the checker reads the tenant id', () => {
    const matchingInvalidId = 'Synthetic' as LegalEntity['legalEntityId'];
    const samples: ReadonlyArray<readonly [Location, LegalEntity]> = [
      [location({ synthetic: false }), entity()],
      [location(), entity({ synthetic: false })],
      [location({ name: '' }), entity()],
      [location(), entity({ name: '' })],
      [location(), entity({ entityType: 'PA' as LegalEntity['entityType'] })],
      [location({ kind: 'mailing' as Location['kind'] }), entity()],
      [location({ stateCode: 'mi' }), entity()],
      [location({ stateCode: 'M' }), entity()],
      [location({ locationId: 'Synthetic' as Location['locationId'] }), entity()],
      [
        location({ legalEntityId: matchingInvalidId }),
        entity({ legalEntityId: matchingInvalidId }),
      ],
    ];
    for (const [place, row] of samples) {
      expect(() => assertLocationBelongsTo(place, row)).not.toThrow();
      const beforePlace = JSON.stringify(place);
      const beforeRow = JSON.stringify(row);
      const counted = countedTenant(place);
      const result = observeLocationAttachment(counted.location, row);
      expect(result).toEqual({ status: 'refused', code: 'invalid-attachment' });
      expect(counted.reads()).toBe(0);
      expect(JSON.stringify(place)).toBe(beforePlace);
      expect(JSON.stringify(row)).toBe(beforeRow);
    }
    const badTenant = 'Synthetic' as Location['tenantId'];
    const place = location({ tenantId: badTenant });
    const row = entity({ tenantId: badTenant });
    expect(() => assertLocationBelongsTo(place, row)).not.toThrow();
    const counted = countedTenant(place);
    const result = observeLocationAttachment(counted.location, row);
    expect(result).toEqual({ status: 'refused', code: 'invalid-attachment' });
    expect(counted.reads()).toBe(1);
  });
});
