import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { observeLegalEntity } from './legal-entity-observation.js';
import {
  assertLegalEntityWellFormed,
  TenancyInvariantError,
  type LegalEntity,
} from './tenancy.js';

const ratificationRef = 'counsel:synthetic';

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

function countedId(
  sample: LegalEntity,
): { readonly entity: LegalEntity; readonly reads: () => number } {
  let reads = 0;
  const value: Record<string, unknown> = { ...sample };
  const legalEntityId = sample.legalEntityId;
  Object.defineProperty(value, 'legalEntityId', {
    enumerable: true,
    configurable: true,
    get() {
      reads += 1;
      return legalEntityId;
    },
  });
  return { entity: value as unknown as LegalEntity, reads: () => reads };
}

describe('legal entity observation', () => {
  it('calls the real checker and does not copy id or state patterns', () => {
    const source = readFileSync(new URL('./legal-entity-observation.ts', import.meta.url), 'utf8');
    expect(source).toContain('assertLegalEntityWellFormed');
    expect(source).not.toContain('assertTenancyId');
    expect(source).not.toContain('assertLocationWellFormed');
    expect(source).not.toContain('assertLocationBelongsTo');
    expect(source).not.toContain('[A-Z]{2}');
    expect(source).not.toContain('[a-z0-9-]{0,63}');
  });

  it('observes an entity with no declared state', () => {
    const row = entity();
    const before = JSON.stringify(row);
    expect(() => assertLegalEntityWellFormed(row)).not.toThrow();
    const result = observeLegalEntity(row);
    expect(result).toEqual({ status: 'observed', wellFormed: true, cpomDeclared: false });
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.hasOwn(result, 'locationId')).toBe(false);
    expect(JSON.stringify(row)).toBe(before);
  });

  it('observes a declared state for PLLC and MSO', () => {
    const pllc = entity({
      entityType: 'PLLC',
      cpomState: 'MI',
      counselRatificationRef: ratificationRef,
    });
    const mso = entity({
      entityType: 'MSO',
      cpomState: 'OH',
      counselRatificationRef: ratificationRef,
    });
    for (const row of [pllc, mso]) {
      const before = JSON.stringify(row);
      expect(() => assertLegalEntityWellFormed(row)).not.toThrow();
      const result = observeLegalEntity(row);
      expect(result).toEqual({ status: 'observed', wellFormed: true, cpomDeclared: true });
      expect(JSON.stringify(row)).toBe(before);
    }
  });

  it('refuses producer failures after one id read and omits the error text', () => {
    const samples: ReadonlyArray<readonly [LegalEntity, number]> = [
      [entity({ cpomState: 'MI' }), 2],
      [entity({ cpomState: 'mi', counselRatificationRef: ratificationRef }), 1],
      [entity({ cpomState: 'M', counselRatificationRef: ratificationRef }), 1],
      [entity({ legalEntityId: 'Synthetic' as LegalEntity['legalEntityId'] }), 1],
    ];
    const results = samples.map(([sample, reads]) => {
      expect(() => assertLegalEntityWellFormed(sample)).toThrow(TenancyInvariantError);
      const counted = countedId(sample);
      const result = observeLegalEntity(counted.entity);
      expect(counted.reads()).toBe(reads);
      return result;
    });
    for (const result of results) {
      expect(result).toEqual({ status: 'refused', code: 'invalid-entity' });
      expect(Object.hasOwn(result, 'wellFormed')).toBe(false);
    }
    const encoded = JSON.stringify(results);
    expect(encoded).not.toContain('two-letter');
    expect(encoded).not.toContain('counsel ratification');
    expect(encoded).not.toContain('must match');
    expect(encoded).not.toContain('R6-SR-110');
    expect(encoded).not.toContain('Synthetic');
  });

  it('refuses closed local cases before the checker reads the id', () => {
    const samples = [
      entity({ synthetic: false }),
      entity({ name: '' }),
      entity({ entityType: 'PA' as LegalEntity['entityType'] }),
      entity({ cpomState: 'MI', counselRatificationRef: ' ' }),
      entity({ cpomState: 'MI', counselRatificationRef: 'Not-A-Ref' }),
    ];
    for (const sample of samples) {
      expect(() => assertLegalEntityWellFormed(sample)).not.toThrow();
      const before = JSON.stringify(sample);
      const counted = countedId(sample);
      const result = observeLegalEntity(counted.entity);
      expect(result).toEqual({ status: 'refused', code: 'invalid-entity' });
      expect(counted.reads()).toBe(0);
      expect(JSON.stringify(sample)).toBe(before);
    }
  });
});
