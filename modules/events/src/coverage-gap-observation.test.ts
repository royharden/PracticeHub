import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { observeCoverageGap } from './coverage-gap-observation.js';
import { detectCoverageGaps, resolveOnCall, type OnCallSlot } from './oncall.js';

const fromIso = '2026-01-01T00:00:00Z';
const toIso = '2026-01-01T02:00:00Z';
const atIso = '2026-01-01T01:00:00Z';
const privateWindow = 'not-a-window-private-text';

function slot(overrides: Partial<OnCallSlot> = {}): OnCallSlot {
  return {
    slotId: 'slot-rotation',
    rotationId: 'rotation-synthetic',
    kind: 'rotation',
    memberRef: 'synthetic-owner',
    serviceScopes: ['paging'],
    windowStart: fromIso,
    windowEnd: toIso,
    status: 'scheduled',
    ...overrides,
  };
}

function query(
  overrides: {
    atIso?: unknown;
    fromIso?: unknown;
    toIso?: unknown;
    requiredServiceScope?: unknown;
  } = {},
) {
  return {
    atIso,
    fromIso,
    toIso,
    requiredServiceScope: 'paging',
    ...overrides,
  };
}

describe('coverage gap observation', () => {
  it('calls the real on-call helpers and does not reimplement their rules', () => {
    const source = readFileSync(new URL('./coverage-gap-observation.ts', import.meta.url), 'utf8');
    expect(source).toContain('resolveOnCall');
    expect(source).toContain('detectCoverageGaps');
    expect(source).not.toContain('.sort(');
    expect(source).not.toContain('publishOnCallRotation');
    expect(source).not.toContain('unfilled-window');
    expect(source).not.toContain('vacated-slot');
  });

  it('observes the scheduled rotation owner and an empty gap list', () => {
    const slots = [slot()];
    const input = query();
    const before = JSON.stringify({ slots, input });
    const result = observeCoverageGap(slots, input);
    expect(result).toEqual({
      status: 'observed',
      resolution: { ownerRef: 'synthetic-owner', slotId: 'slot-rotation', viaOverride: false },
      gaps: [],
    });
    expect(result).toEqual({
      status: 'observed',
      resolution: resolveOnCall(slots, { atIso, requiredServiceScope: 'paging' }),
      gaps: detectCoverageGaps(slots, { fromIso, toIso, requiredServiceScope: 'paging' }),
    });
    expect(Object.isFrozen(result)).toBe(true);
    expect(JSON.stringify({ slots, input })).toBe(before);
  });

  it('observes a scheduled override ahead of the rotation slot', () => {
    const slots = [
      slot(),
      slot({ slotId: 'slot-override', kind: 'override', memberRef: 'synthetic-cover' }),
    ];
    const result = observeCoverageGap(slots, query());
    expect(result).toEqual({
      status: 'observed',
      resolution: { ownerRef: 'synthetic-cover', slotId: 'slot-override', viaOverride: true },
      gaps: [],
    });
  });

  it('observes an unfilled window as a null resolution and one real gap', () => {
    const slots: OnCallSlot[] = [];
    const shortFrom = '2026-01-01T00:00:00Z';
    const shortTo = '2026-01-01T01:00:00Z';
    const result = observeCoverageGap(
      slots,
      query({
        atIso: '2026-01-01T00:30:00Z',
        fromIso: shortFrom,
        toIso: shortTo,
      }),
    );
    expect(result).toEqual({
      status: 'observed',
      resolution: null,
      gaps: [{ gapStart: shortFrom, gapEnd: shortTo, reason: 'unfilled-window' }],
    });
  });

  it('observes a vacated-only window without paging', () => {
    const slots = [slot({ status: 'vacated' })];
    const result = observeCoverageGap(slots, query());
    expect(result).toEqual({
      status: 'observed',
      resolution: null,
      gaps: [{ gapStart: fromIso, gapEnd: toIso, reason: 'vacated-slot' }],
    });
    expect(JSON.stringify(result)).not.toContain('page');
  });

  it('refuses a window that does not move forward and omits the helper text', () => {
    const slots = [slot()];
    const reversed = observeCoverageGap(slots, query({ fromIso: toIso, toIso: fromIso }));
    const equal = observeCoverageGap(slots, query({ toIso: fromIso }));
    const unreadable = observeCoverageGap(slots, query({ toIso: privateWindow }));
    expect(reversed).toEqual({ status: 'refused', code: 'invalid-window' });
    expect(equal).toEqual({ status: 'refused', code: 'invalid-window' });
    expect(unreadable).toEqual({ status: 'refused', code: 'invalid-window' });
    expect(Object.hasOwn(reversed, 'resolution')).toBe(false);
    expect(Object.hasOwn(reversed, 'gaps')).toBe(false);
    const encoded = JSON.stringify({ reversed, equal, unreadable });
    expect(encoded).not.toContain(privateWindow);
    expect(encoded).not.toContain('OnCallError');
    expect(encoded).not.toContain('requires toIso');
  });
});
