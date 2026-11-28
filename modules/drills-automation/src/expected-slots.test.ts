import { describe, expect, it, vi } from 'vitest';

import { buildExpectedDrillSlots, type ExpectedDrillSlotWindow } from './expected-slots.js';
import { DrillError, type DrillDefinition, type DrillKind } from './types.js';

function definition(
  drillId = 'drill-A',
  kind: DrillKind = 'failover',
  cadenceMs = 10,
): DrillDefinition {
  return { contractId: 'drill-registry/v1', drillId, kind, cadenceMs, synthetic: true };
}

const baseWindow: ExpectedDrillSlotWindow = { anchorMs: 0, startMs: 0, endMs: 21, maxSlots: 100 };

function expectCode(action: () => unknown, code: string): void {
  let caught: unknown;
  try {
    action();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(DrillError);
  if (!(caught instanceof DrillError)) throw new Error('expected a bounded DrillError');
  expect(caught.code).toBe(code);
}

describe('PKG-06 bounded anchored expected drill slots', () => {
  it('includes start and excludes an exactly due end boundary', () => {
    expect(
      buildExpectedDrillSlots([definition('A', 'restore', 5)], {
        anchorMs: 10,
        startMs: 15,
        endMs: 25,
        maxSlots: 2,
      }),
    ).toEqual([
      { drillId: 'A', kind: 'restore', scheduledAt: '1970-01-01T00:00:00.015Z' },
      { drillId: 'A', kind: 'restore', scheduledAt: '1970-01-01T00:00:00.020Z' },
    ]);
  });

  it('uses a nonzero anchor and skips the partial cadence before start', () => {
    expect(
      buildExpectedDrillSlots([definition('A', 'restore', 1_000)], {
        anchorMs: 500,
        startMs: 600,
        endMs: 2_600,
        maxSlots: 2,
      }),
    ).toEqual([
      { drillId: 'A', kind: 'restore', scheduledAt: '1970-01-01T00:00:01.500Z' },
      { drillId: 'A', kind: 'restore', scheduledAt: '1970-01-01T00:00:02.500Z' },
    ]);
  });

  it('orders all four kinds by timestamp and then exact drill ID, not definition order', () => {
    const definitions = [
      definition('zeta', 'degraded', 10),
      definition('beta', 'restore', 20),
      definition('alpha', 'failover', 10),
      definition('gamma', 'kill-switch', 30),
    ];
    expect(buildExpectedDrillSlots(definitions, baseWindow)).toEqual([
      { drillId: 'alpha', kind: 'failover', scheduledAt: '1970-01-01T00:00:00.000Z' },
      { drillId: 'beta', kind: 'restore', scheduledAt: '1970-01-01T00:00:00.000Z' },
      { drillId: 'gamma', kind: 'kill-switch', scheduledAt: '1970-01-01T00:00:00.000Z' },
      { drillId: 'zeta', kind: 'degraded', scheduledAt: '1970-01-01T00:00:00.000Z' },
      { drillId: 'alpha', kind: 'failover', scheduledAt: '1970-01-01T00:00:00.010Z' },
      { drillId: 'zeta', kind: 'degraded', scheduledAt: '1970-01-01T00:00:00.010Z' },
      { drillId: 'alpha', kind: 'failover', scheduledAt: '1970-01-01T00:00:00.020Z' },
      { drillId: 'beta', kind: 'restore', scheduledAt: '1970-01-01T00:00:00.020Z' },
      { drillId: 'zeta', kind: 'degraded', scheduledAt: '1970-01-01T00:00:00.020Z' },
    ]);
    expect(buildExpectedDrillSlots([...definitions].reverse(), baseWindow)).toEqual(
      buildExpectedDrillSlots(definitions, baseWindow),
    );
  });

  it('has locale-independent ID tie ordering and does not case-fold distinct IDs', () => {
    expect(
      buildExpectedDrillSlots([definition('a'), definition('Z')], {
        ...baseWindow,
        endMs: 1,
      }).map((slot) => slot.drillId),
    ).toEqual(['Z', 'a']);
  });

  it('returns no due slots before anchor, between cadences or for no definitions', () => {
    expect(
      buildExpectedDrillSlots([definition()], {
        ...baseWindow,
        anchorMs: 100,
        startMs: 0,
        endMs: 100,
      }),
    ).toEqual([]);
    expect(
      buildExpectedDrillSlots([definition()], {
        ...baseWindow,
        startMs: 1,
        endMs: 10,
      }),
    ).toEqual([]);
    expect(buildExpectedDrillSlots([], baseWindow)).toEqual([]);
  });

  it('allows a very large valid cadence when the valid window has no due slot', () => {
    expect(
      buildExpectedDrillSlots([definition('A', 'failover', Number.MAX_SAFE_INTEGER)], {
        anchorMs: 0,
        startMs: 1,
        endMs: 10,
        maxSlots: 1,
      }),
    ).toEqual([]);
  });

  it('accepts exactly1000 complete slots and refuses one more instead of truncating', () => {
    const slots = buildExpectedDrillSlots([definition('A', 'failover', 1)], {
      anchorMs: 0,
      startMs: 0,
      endMs: 1_000,
      maxSlots: 1_000,
    });
    expect(slots).toHaveLength(1_000);
    expect(new Set(slots.map((slot) => slot.scheduledAt)).size).toBe(1_000);
    expect(slots[0]?.scheduledAt).toBe('1970-01-01T00:00:00.000Z');
    expect(slots[999]?.scheduledAt).toBe('1970-01-01T00:00:00.999Z');
    expectCode(
      () =>
        buildExpectedDrillSlots([definition('A', 'failover', 1)], {
          anchorMs: 0,
          startMs: 0,
          endMs: 1_001,
          maxSlots: 1_000,
        }),
      'slot-capacity',
    );
  });

  it('enforces the aggregate limit across definitions before formatting any slots', () => {
    const iso = vi.spyOn(Date.prototype, 'toISOString');
    try {
      expectCode(
        () =>
          buildExpectedDrillSlots([definition('A'), definition('B')], {
            ...baseWindow,
            maxSlots: 5,
          }),
        'slot-capacity',
      );
      expect(iso).not.toHaveBeenCalled();
    } finally {
      iso.mockRestore();
    }
  });

  it('refuses a huge otherwise valid window before enumeration or date formatting', () => {
    const iso = vi.spyOn(Date.prototype, 'toISOString');
    try {
      expectCode(
        () =>
          buildExpectedDrillSlots([definition('A', 'failover', 1)], {
            anchorMs: 0,
            startMs: 0,
            endMs: 8_640_000_000_000_000,
            maxSlots: 1_000,
          }),
        'slot-capacity',
      );
      expect(iso).not.toHaveBeenCalled();
    } finally {
      iso.mockRestore();
    }
  });

  it('keeps integer cadence arithmetic exact near the maximum representable UTC date', () => {
    const maxDate = 8_640_000_000_000_000;
    expect(
      buildExpectedDrillSlots([definition('A', 'restore', 3)], {
        anchorMs: maxDate - 10,
        startMs: maxDate - 9,
        endMs: maxDate,
        maxSlots: 3,
      }),
    ).toEqual([
      { drillId: 'A', kind: 'restore', scheduledAt: '+275760-09-12T23:59:59.993Z' },
      { drillId: 'A', kind: 'restore', scheduledAt: '+275760-09-12T23:59:59.996Z' },
      { drillId: 'A', kind: 'restore', scheduledAt: '+275760-09-12T23:59:59.999Z' },
    ]);
  });

  it('refuses invalid runtime option objects and non-array definition collections', () => {
    expectCode(
      () => buildExpectedDrillSlots([], null as unknown as ExpectedDrillSlotWindow),
      'slot-window',
    );
    expectCode(
      () => buildExpectedDrillSlots({} as unknown as readonly DrillDefinition[], baseWindow),
      'slot-definition',
    );
  });

  it('refuses negative, fractional, nonfinite, nonnumeric and unsafe timestamps in every field', () => {
    for (const key of ['anchorMs', 'startMs', 'endMs'] as const) {
      for (const value of [
        -1,
        0.5,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.MAX_SAFE_INTEGER + 1,
        '0',
      ]) {
        expectCode(
          () =>
            buildExpectedDrillSlots([], {
              ...baseWindow,
              [key]: value,
            } as unknown as ExpectedDrillSlotWindow),
          'slot-window',
        );
      }
    }
  });

  it('refuses reversed/empty windows and missing explicit fields', () => {
    for (const window of [
      { ...baseWindow, startMs: 5, endMs: 5 },
      { ...baseWindow, startMs: 6, endMs: 5 },
      { startMs: 0, endMs: 1, maxSlots: 1 },
    ]) {
      expectCode(
        () => buildExpectedDrillSlots([], window as ExpectedDrillSlotWindow),
        'slot-window',
      );
    }
  });

  it('refuses timestamp values beyond the UTC date limit even when they are safe integers', () => {
    for (const key of ['anchorMs', 'startMs', 'endMs'] as const) {
      expectCode(
        () =>
          buildExpectedDrillSlots([], {
            ...baseWindow,
            [key]: 8_640_000_000_000_001,
          }),
        'slot-overflow',
      );
    }
  });

  it('requires an explicit integer maxSlots in1..1000 even for empty definitions', () => {
    for (const maxSlots of [0, -1, 1.5, 1_001, Number.NaN, Number.POSITIVE_INFINITY, undefined]) {
      expectCode(
        () =>
          buildExpectedDrillSlots([], {
            ...baseWindow,
            maxSlots,
          } as unknown as ExpectedDrillSlotWindow),
        'slot-limit',
      );
    }
    expect(buildExpectedDrillSlots([], { ...baseWindow, maxSlots: 1 })).toEqual([]);
  });

  it('validates every definition and sparse entry even when none can be due', () => {
    const malformed: readonly unknown[] = [
      null,
      undefined,
      {},
      { ...definition(), drillId: '' },
      { ...definition(), drillId: '   ' },
      { ...definition(), drillId: 1 },
      { ...definition(), kind: 'unknown' },
      { ...definition(), contractId: 'drill-registry/v2' },
      { ...definition(), synthetic: false },
      ...[0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1].map(
        (cadenceMs) => ({ ...definition(), cadenceMs }),
      ),
    ];
    const beforeAnchor = { ...baseWindow, anchorMs: 100 };
    for (const invalid of malformed) {
      expectCode(
        () =>
          buildExpectedDrillSlots(
            [definition('valid'), invalid] as readonly DrillDefinition[],
            beforeAnchor,
          ),
        'slot-definition',
      );
    }
    expectCode(
      () => buildExpectedDrillSlots(new Array<DrillDefinition>(1), beforeAnchor),
      'slot-definition',
    );
  });

  it('refuses duplicate IDs across different kinds or cadences without implicit replacement', () => {
    expectCode(
      () =>
        buildExpectedDrillSlots(
          [definition('same', 'restore', 5), definition('same', 'degraded', 10)],
          baseWindow,
        ),
      'slot-duplicate-id',
    );
  });

  it('does not mutate frozen definitions/window and returns readonly slot data', () => {
    const definitions = Object.freeze([
      Object.freeze(definition('B')),
      Object.freeze(definition('A', 'restore')),
    ]);
    const window = Object.freeze({ ...baseWindow });
    const before = JSON.stringify({ definitions, window });
    const slots = buildExpectedDrillSlots(definitions, window);
    expect(JSON.stringify({ definitions, window })).toBe(before);
    expect(definitions.map((item) => item.drillId)).toEqual(['B', 'A']);
    expect(Object.isFrozen(slots)).toBe(true);
    expect(slots.every((slot) => Object.isFrozen(slot))).toBe(true);
  });
});
