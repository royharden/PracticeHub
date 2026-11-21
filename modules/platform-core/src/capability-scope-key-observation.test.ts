import { readFileSync } from 'node:fs';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { observeCapabilityScopeKey } from './capability-scope-key-observation.js';
import * as capability from './capability.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('observeCapabilityScopeKey', () => {
  it('calls the real key helper and does not copy its sort or name the other helpers', () => {
    const source = readFileSync(
      new URL('./capability-scope-key-observation.ts', import.meta.url),
      'utf8',
    );
    expect(source).toContain('canonicalScopeKey');
    expect(source).toContain('initialCapabilityDimensions');
    expect(source).not.toContain('.sort');
    expect(source).not.toContain('isLegalCapabilityTransition');
    expect(source).not.toContain('getCapabilityDefinition');
    expect(source).not.toContain('assertScopeForCapability');
  });

  it('observes an empty scope as root and does not mutate it', () => {
    const scope = {};
    expect(capability.canonicalScopeKey(scope)).toBe('(root)');
    const keySpy = vi.spyOn(capability, 'canonicalScopeKey');
    const legalSpy = vi.spyOn(capability, 'isLegalCapabilityTransition');
    const definitionSpy = vi.spyOn(capability, 'getCapabilityDefinition');
    const assertSpy = vi.spyOn(capability, 'assertScopeForCapability');
    const result = observeCapabilityScopeKey(scope);
    expect(result).toEqual({ status: 'observed', key: '(root)' });
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.keys(result)).toEqual(['status', 'key']);
    expect(keySpy).toHaveBeenCalledTimes(1);
    expect(keySpy).toHaveBeenCalledWith(scope);
    expect(legalSpy).not.toHaveBeenCalled();
    expect(definitionSpy).not.toHaveBeenCalled();
    expect(assertSpy).not.toHaveBeenCalled();
    expect(scope).toEqual({});
  });

  it('observes sorted keys for the card scopes and keeps caller key order', () => {
    const located = { location: 'synthetic-location', legal_entity: 'synthetic-entity' };
    const channeled = { payer: 'synthetic-payer', channel: 'portal' };
    const cohort = { cohort: 'synthetic-cohort' };
    const dropped = { location: 'synthetic-location', legal_entity: undefined };
    expect(capability.canonicalScopeKey(located)).toBe(
      'legal_entity=synthetic-entity/location=synthetic-location',
    );
    expect(capability.canonicalScopeKey(channeled)).toBe('channel=portal/payer=synthetic-payer');
    expect(capability.canonicalScopeKey(cohort)).toBe('cohort=synthetic-cohort');
    expect(
      capability.canonicalScopeKey(dropped as unknown as capability.CapabilityScope),
    ).toBe('location=synthetic-location');
    const before = {
      located: Object.keys(located),
      channeled: Object.keys(channeled),
      cohort: Object.keys(cohort),
      dropped: Object.keys(dropped),
    };
    const keySpy = vi.spyOn(capability, 'canonicalScopeKey');
    expect(observeCapabilityScopeKey(located)).toEqual({
      status: 'observed',
      key: 'legal_entity=synthetic-entity/location=synthetic-location',
    });
    expect(observeCapabilityScopeKey(channeled)).toEqual({
      status: 'observed',
      key: 'channel=portal/payer=synthetic-payer',
    });
    expect(observeCapabilityScopeKey(cohort)).toEqual({
      status: 'observed',
      key: 'cohort=synthetic-cohort',
    });
    const droppedResult = observeCapabilityScopeKey(dropped);
    expect(droppedResult).toEqual({ status: 'observed', key: 'location=synthetic-location' });
    expect(JSON.stringify(droppedResult)).not.toContain('legal_entity');
    expect(keySpy).toHaveBeenCalledTimes(4);
    expect(Object.keys(located)).toEqual(before.located);
    expect(Object.keys(channeled)).toEqual(before.channeled);
    expect(Object.keys(cohort)).toEqual(before.cohort);
    expect(Object.keys(dropped)).toEqual(before.dropped);
    expect(located).toEqual({ location: 'synthetic-location', legal_entity: 'synthetic-entity' });
    expect(channeled).toEqual({ payer: 'synthetic-payer', channel: 'portal' });
    expect(cohort).toEqual({ cohort: 'synthetic-cohort' });
  });

  it('refuses an unknown dimension or a bad value before the call', () => {
    const cases: readonly {
      readonly scope: Readonly<Record<string, unknown>>;
      readonly copied: string;
      readonly leak: string;
    }[] = [
      {
        scope: { region: 'synthetic-region' },
        copied: 'region=synthetic-region',
        leak: 'region',
      },
      {
        scope: { location: 'Synthetic' },
        copied: 'location=Synthetic',
        leak: 'Synthetic',
      },
      {
        scope: { channel: '' },
        copied: 'channel=',
        leak: 'channel=',
      },
      {
        scope: { payer: 'synthetic payer' },
        copied: 'payer=synthetic payer',
        leak: 'synthetic payer',
      },
    ];
    for (const entry of cases) {
      expect(
        capability.canonicalScopeKey(entry.scope as capability.CapabilityScope),
      ).toBe(entry.copied);
      const keySpy = vi.spyOn(capability, 'canonicalScopeKey');
      const legalSpy = vi.spyOn(capability, 'isLegalCapabilityTransition');
      const before = JSON.stringify(entry.scope);
      const result = observeCapabilityScopeKey(entry.scope);
      expect(result).toEqual({ status: 'refused', code: 'invalid-scope' });
      expect(Object.isFrozen(result)).toBe(true);
      expect(result).not.toHaveProperty('key');
      expect(JSON.stringify(result)).not.toContain(entry.leak);
      expect(JSON.stringify(entry.scope)).toBe(before);
      expect(keySpy).not.toHaveBeenCalled();
      expect(legalSpy).not.toHaveBeenCalled();
      vi.restoreAllMocks();
    }
  });
});
