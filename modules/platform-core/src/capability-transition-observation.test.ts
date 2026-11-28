import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { observeCapabilityTransition } from './capability-transition-observation.js';
import { isLegalCapabilityTransition, type CapabilityState } from './capability.js';

const forward: ReadonlyArray<readonly [CapabilityState, CapabilityState]> = [
  ['disabled', 'scaffolded'],
  ['scaffolded', 'simulated'],
  ['simulated', 'shadow'],
  ['shadow', 'pilot'],
  ['pilot', 'active'],
  ['active', 'read-only'],
  ['read-only', 'retiring'],
  ['retiring', 'disabled'],
];

const back: ReadonlyArray<readonly [CapabilityState, CapabilityState]> = [
  ['scaffolded', 'disabled'],
  ['simulated', 'scaffolded'],
  ['shadow', 'simulated'],
  ['pilot', 'shadow'],
  ['active', 'pilot'],
  ['read-only', 'active'],
  ['retiring', 'read-only'],
];

const illegal: ReadonlyArray<readonly [CapabilityState, CapabilityState]> = [
  ['disabled', 'disabled'],
  ['disabled', 'simulated'],
  ['active', 'retiring'],
  ['active', 'disabled'],
  ['pilot', 'read-only'],
  ['retiring', 'active'],
];

function countingFrom(label: string): {
  readonly from: CapabilityState;
  readonly reads: () => number;
} {
  let reads = 0;
  const from = {
    toString() {
      reads += 1;
      return label;
    },
  };
  return { from: from as unknown as CapabilityState, reads: () => reads };
}

describe('capability transition observation', () => {
  it('calls the real adjacency helper and does not copy the map', () => {
    const source = readFileSync(
      new URL('./capability-transition-observation.ts', import.meta.url),
      'utf8',
    );
    expect(source).toContain('isLegalCapabilityTransition');
    expect(source).toContain('capabilityStates');
    expect(source).not.toContain('evaluateCapabilityTransition');
    expect(source).not.toContain('applyCapabilityTransition');
    expect(source).not.toContain('foldCapabilityEvents');
    expect(source).not.toContain('requireCapability');
    expect(source).not.toContain("['scaffolded']");
  });

  it('observes each adjacent step as legal', () => {
    for (const [from, to] of [...forward, ...back]) {
      const result = observeCapabilityTransition(from, to);
      expect(result).toEqual({
        status: 'observed',
        legal: isLegalCapabilityTransition(from, to),
      });
      expect(result).toEqual({ status: 'observed', legal: true });
      expect(Object.isFrozen(result)).toBe(true);
      expect(Object.hasOwn(result, 'grant')).toBe(false);
    }
  });

  it('observes a skip or a same-state pair as not legal and does not throw', () => {
    for (const [from, to] of illegal) {
      const result = observeCapabilityTransition(from, to);
      expect(result).toEqual({
        status: 'observed',
        legal: isLegalCapabilityTransition(from, to),
      });
      expect(result).toEqual({ status: 'observed', legal: false });
    }
  });

  it('refuses an unknown state before the helper indexes it', () => {
    const counted = countingFrom('not-a-state');
    expect(observeCapabilityTransition(counted.from, 'disabled')).toEqual({
      status: 'refused',
      code: 'invalid-transition',
    });
    expect(counted.reads()).toBe(0);
    const probe = countingFrom('not-a-state');
    expect(() => isLegalCapabilityTransition(probe.from, 'disabled')).toThrow();
    expect(probe.reads()).toBeGreaterThan(0);

    expect(isLegalCapabilityTransition('disabled', 'nope' as CapabilityState)).toBe(false);
    expect(observeCapabilityTransition('disabled', 'nope' as CapabilityState)).toEqual({
      status: 'refused',
      code: 'invalid-transition',
    });
    expect(() =>
      isLegalCapabilityTransition('Disabled' as CapabilityState, 'scaffolded'),
    ).toThrow();
    expect(observeCapabilityTransition('Disabled' as CapabilityState, 'scaffolded')).toEqual({
      status: 'refused',
      code: 'invalid-transition',
    });
    expect(
      observeCapabilityTransition('nope' as CapabilityState, 'also' as CapabilityState),
    ).toEqual({
      status: 'refused',
      code: 'invalid-transition',
    });
  });
});
