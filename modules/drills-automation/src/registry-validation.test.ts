import { describe, expect, it } from 'vitest';

import { DrillRegistry } from './registry.js';
import type { DrillDefinition, DrillKind } from './types.js';
import { DrillError } from './types.js';

function definition(overrides: Partial<DrillDefinition> = {}): DrillDefinition {
  return {
    contractId: 'drill-registry/v1',
    drillId: 'drill:base',
    kind: 'failover',
    cadenceMs: 1,
    synthetic: true,
    ...overrides,
  };
}

function refusal(registry: DrillRegistry, value: unknown): DrillError {
  try {
    registry.register(value as DrillDefinition);
  } catch (error) {
    expect(error).toBeInstanceOf(DrillError);
    return error as DrillError;
  }
  throw new Error('Malformed drill definition was accepted');
}

describe('DrillRegistry definition boundary', () => {
  it.each([1, Number.MAX_SAFE_INTEGER])('accepts safe cadence boundary %s', (cadenceMs) => {
    const registry = new DrillRegistry();
    registry.register(definition({ cadenceMs }));
    expect(registry.require('drill:base').cadenceMs).toBe(cadenceMs);
  });

  it('accepts all four kinds while preserving canonical coverage order and frozen copies', () => {
    const registry = new DrillRegistry();
    const kinds: DrillKind[] = ['degraded', 'kill-switch', 'restore', 'failover'];
    for (const kind of kinds) {
      const original = definition({ kind, drillId: `drill:${kind}` });
      registry.register(original);
      const stored = registry.require(original.drillId);
      expect(stored).toEqual(original);
      expect(stored).not.toBe(original);
      expect(Object.isFrozen(stored)).toBe(true);
    }
    expect(registry.kindsCovered()).toEqual(['failover', 'restore', 'kill-switch', 'degraded']);
    expect(registry.all().map((row) => row.kind)).toEqual(kinds);
  });

  it('keeps a frozen snapshot when the caller later changes its input', () => {
    const original = { ...definition() };
    const registry = new DrillRegistry();
    registry.register(original);
    original.cadenceMs = 2;
    expect(registry.require(original.drillId).cadenceMs).toBe(1);
  });

  it.each([
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    0,
    -1,
    0.5,
    Number.MAX_SAFE_INTEGER + 1,
    '1',
    true,
    null,
    undefined,
  ])('refuses invalid cadence %p without storing a row', (cadenceMs) => {
    const registry = new DrillRegistry();
    expect(refusal(registry, { ...definition(), cadenceMs }).code).toBe('cadence');
    expect(registry.all()).toEqual([]);
  });

  it.each(['', ' ', '\t', ' padded', 'padded ', 'padded\n', 123, null, undefined])(
    'refuses invalid ID %p without storing a row',
    (drillId) => {
      const registry = new DrillRegistry();
      expect(refusal(registry, { ...definition(), drillId }).code).toBe('drill-id');
      expect(registry.all()).toEqual([]);
    },
  );

  it.each(['drill-registry/v2', null, undefined])('refuses wrong contract %p', (contractId) => {
    const registry = new DrillRegistry();
    expect(refusal(registry, { ...definition(), contractId }).code).toBe('contract');
    expect(registry.all()).toEqual([]);
  });

  it.each(['other', null, undefined])('refuses unknown kind %p', (kind) => {
    const registry = new DrillRegistry();
    expect(refusal(registry, { ...definition(), kind }).code).toBe('unknown-kind');
    expect(registry.all()).toEqual([]);
  });

  it.each([false, 'true', 1, null, undefined])(
    'requires literal synthetic true, not %p',
    (synthetic) => {
      const registry = new DrillRegistry();
      expect(refusal(registry, { ...definition(), synthetic }).code).toBe('synthetic');
      expect(registry.all()).toEqual([]);
    },
  );

  it.each([null, undefined, [], 'drill', 1, true, () => undefined])(
    'refuses non-definition input %p with a bounded domain error',
    (input) => {
      const registry = new DrillRegistry();
      expect(refusal(registry, input).code).toBe('definition');
      expect(registry.all()).toEqual([]);
    },
  );

  it.each([
    ['cadenceMs', Number.NaN],
    ['cadenceMs', Number.POSITIVE_INFINITY],
    ['contractId', 'wrong'],
    ['kind', 'other'],
    ['synthetic', false],
  ] as const)('invalid replacement %s=%p leaves the prior row intact', (field, value) => {
    const registry = new DrillRegistry();
    registry.register(definition());
    const prior = registry.require('drill:base');
    refusal(registry, { ...definition(), [field]: value });
    expect(registry.require('drill:base')).toBe(prior);
    expect(registry.all()).toEqual([prior]);
  });

  it('preserves valid same-ID replacement and insertion order', () => {
    const registry = new DrillRegistry();
    registry.register(definition());
    registry.register(definition({ drillId: 'drill:second', kind: 'degraded' }));
    const replacement = definition({ kind: 'restore', cadenceMs: 2 });
    registry.register(replacement);
    expect(registry.require('drill:base')).toEqual(replacement);
    expect(registry.require('drill:base')).not.toBe(replacement);
    expect(Object.isFrozen(registry.require('drill:base'))).toBe(true);
    expect(registry.all().map((row) => row.drillId)).toEqual(['drill:base', 'drill:second']);
    expect(registry.kindsCovered()).toEqual(['restore', 'degraded']);
  });

  it('does not echo malformed values in domain error messages', () => {
    const secretMarker = 'fixture-value-never-echoed';
    const registry = new DrillRegistry();
    const error = refusal(registry, { ...definition(), drillId: ` ${secretMarker}` });
    expect(error.message).not.toContain(secretMarker);
  });

  const fields = [
    ['contractId', 'contract', 'drill-registry/v2'],
    ['drillId', 'drill-id', ' invalid'],
    ['kind', 'unknown-kind', 'other'],
    ['cadenceMs', 'cadence', 0],
    ['synthetic', 'synthetic', false],
  ] as const;

  describe.each(['inherited', 'nonenumerable'] as const)('%s required fields', (placement) => {
    it('refuses a definition with every required field omitted from its own enumerable snapshot', () => {
      const registry = new DrillRegistry();
      registry.register(definition({ kind: 'restore' }));
      registry.register(definition({ drillId: 'drill:second', kind: 'degraded' }));
      const before = registry.all();
      const input: object =
        placement === 'inherited' ? (Object.create(definition()) as object) : {};
      if (placement === 'nonenumerable') {
        for (const [field, value] of Object.entries(definition())) {
          Object.defineProperty(input, field, { value, enumerable: false });
        }
      }
      expect(refusal(registry, input).code).toBe('contract');
      expect(registry.all()).toEqual(before);
      expect(registry.require('drill:base')).toBe(before[0]);
      expect(registry.kindsCovered()).toEqual(['restore', 'degraded']);
    });

    it.each(fields)('refuses omitted %s before insertion or replacement', (field, code) => {
      // Regression: guards must inspect the same own enumerable fields that storage retains.
      for (const existing of [false, true]) {
        const registry = new DrillRegistry();
        if (existing) registry.register(definition());
        const before = registry.all();
        const valid = definition();
        const input = Object.fromEntries(Object.entries(valid).filter(([key]) => key !== field));
        if (placement === 'inherited') {
          Object.setPrototypeOf(input, { [field]: valid[field] });
        } else {
          Object.defineProperty(input, field, { value: valid[field], enumerable: false });
        }
        expect(refusal(registry, input).code).toBe(code);
        expect(registry.all()).toEqual(before);
        if (existing) expect(registry.require('drill:base')).toBe(before[0]);
      }
    });
  });

  it.each(fields)('stores the once-read valid %s getter snapshot', (field, _code, invalid) => {
    // Regression: repeated reads allowed a validated getter value to change during storage.
    const registry = new DrillRegistry();
    registry.register(definition());
    const valid = definition({ kind: 'restore', cadenceMs: 2 });
    const input = { ...valid };
    let reads = 0;
    Object.defineProperty(input, field, {
      enumerable: true,
      get: () => (++reads === 1 ? valid[field] : invalid),
    });
    registry.register(input);
    const stored = registry.require('drill:base');
    expect(reads).toBe(1);
    expect(stored).toEqual(valid);
    expect(Object.isFrozen(stored)).toBe(true);
    expect(registry.all()).toEqual([stored]);
    expect(registry.kindsCovered()).toEqual(['restore']);
  });

  it.each(fields)(
    'refuses an initially invalid %s getter without replacement',
    (field, code, invalid) => {
      const registry = new DrillRegistry();
      registry.register(definition());
      const prior = registry.require('drill:base');
      const input = definition();
      let reads = 0;
      Object.defineProperty(input, field, {
        enumerable: true,
        get: () => (++reads === 1 ? invalid : prior[field]),
      });
      expect(refusal(registry, input).code).toBe(code);
      expect(reads).toBe(1);
      expect(registry.require('drill:base')).toBe(prior);
      expect(registry.all()).toEqual([prior]);
    },
  );

  it.each(['required', 'extra'])(
    'bounds a throwing %s getter without changing prior state',
    (location) => {
      const registry = new DrillRegistry();
      registry.register(definition());
      const prior = registry.require('drill:base');
      const marker = 'getter-input-and-error-never-echoed';
      const input = definition();
      Object.defineProperty(input, location === 'required' ? 'synthetic' : 'extra', {
        enumerable: true,
        get: () => {
          throw new Error(marker);
        },
      });
      const error = refusal(registry, input);
      expect(error.code).toBe('definition');
      expect(error.message).toBe('definition could not be copied');
      expect(error.message).not.toContain(marker);
      expect(registry.require('drill:base')).toBe(prior);
      expect(registry.all()).toEqual([prior]);
    },
  );

  it('accepts own enumerable data on a null-prototype object', () => {
    const input = Object.assign(Object.create(null) as DrillDefinition, definition());
    const registry = new DrillRegistry();
    registry.register(input);
    expect(registry.require('drill:base')).toEqual(definition());
    expect(registry.require('drill:base')).not.toBe(input);
    expect(Object.isFrozen(registry.require('drill:base'))).toBe(true);
  });

  it('keeps freezing shallow for extra nested data', () => {
    const metadata = { value: 1 };
    const registry = new DrillRegistry();
    registry.register({ ...definition(), ...{ metadata } });
    expect(registry.require('drill:base')).toMatchObject({ metadata });
    expect(Object.isFrozen(metadata)).toBe(false);
    metadata.value = 2;
    expect(registry.require('drill:base')).toMatchObject({ metadata: { value: 2 } });
  });
});
