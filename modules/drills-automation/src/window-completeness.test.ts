import { describe, expect, it } from 'vitest';

import type { DrillKind, DrillRun } from './types.js';
import { assessDrillWindow, type ExpectedDrillSlot } from './window-completeness.js';

const kinds: readonly DrillKind[] = ['failover', 'restore', 'kill-switch', 'degraded'];
const scheduledAt = '2026-10-30T12:00:00.000Z';

function window(): ExpectedDrillSlot[] {
  return kinds.map((kind) => ({ drillId: `drill:${kind}`, kind, scheduledAt }));
}

function passingRuns(expected = window()): DrillRun[] {
  return expected.map((slot) => ({
    drillId: slot.drillId,
    scheduledAt: slot.scheduledAt,
    startedAt: '2026-10-30T12:00:01.000Z',
    verdict: 'passed',
    releaseBlocking: false,
    finding: null,
    synthetic: true,
  }));
}

function runtime(expected: unknown, runs: unknown) {
  return assessDrillWindow(expected as readonly ExpectedDrillSlot[], runs as readonly DrillRun[]);
}

function defined<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('Missing synthetic fixture record');
  return value;
}

describe('explicit drill window evidence', () => {
  it('permits a complete four-kind passing window and retains explicit slot ordering', () => {
    const expected = window().reverse();
    const runs = passingRuns(window());
    const assessment = assessDrillWindow(expected, runs);
    expect(assessment.blocked).toBe(false);
    expect(assessment.issues).toEqual([]);
    expect(assessment.findings.map((finding) => finding.slot)).toEqual(expected);
    expect(assessment.findings.map((finding) => finding.matchingRunIndexes)).toEqual([
      [3],
      [2],
      [1],
      [0],
    ]);
    expect(
      assessment.findings.every((finding) => !finding.blocked && finding.reasons.length === 0),
    ).toBe(true);
  });

  it('blocks absent evidence even when no explicit failed or skipped run was supplied', () => {
    const assessment = assessDrillWindow(window(), passingRuns().slice(1));
    expect(assessment.blocked).toBe(true);
    expect(assessment.findings[0]).toMatchObject({ blocked: true, reasons: ['MISSING_RUN'] });
    expect(assessment.findings.slice(1).every((finding) => !finding.blocked)).toBe(true);
  });

  it.each(['failed', 'skipped'] as const)(
    'blocks %s evidence even with releaseBlocking false',
    (verdict) => {
      const runs = passingRuns();
      runs[0] = { ...defined(runs[0]), verdict, releaseBlocking: false };
      const result = assessDrillWindow(window(), runs);
      expect(result.blocked).toBe(true);
      expect(result.findings[0]?.reasons).toContain(
        verdict === 'failed' ? 'FAILED_RUN' : 'SKIPPED_RUN',
      );
    },
  );

  it('does not infer a failed verdict from the flag on an otherwise passing run', () => {
    const runs = passingRuns().map((run) => ({ ...run, releaseBlocking: true }));
    expect(assessDrillWindow(window(), runs).blocked).toBe(false);
  });

  it.each(['passed', 'failed'] as const)(
    'refuses duplicate matching %s rather than selecting a passing receipt',
    (verdict) => {
      const runs = passingRuns();
      runs.push({ ...defined(runs[0]), verdict });
      const result = assessDrillWindow(window(), runs);
      expect(result.blocked).toBe(true);
      expect(result.findings[0]?.matchingRunIndexes).toEqual([0, 4]);
      expect(result.findings[0]?.reasons).toContain('DUPLICATE_RUN');
    },
  );

  it('ignores a valid unrelated failed historical run without counting it as evidence', () => {
    const runs = passingRuns();
    runs.push({
      ...defined(runs[0]),
      scheduledAt: '2026-10-29T12:00:00.000Z',
      verdict: 'failed',
      releaseBlocking: true,
    });
    const result = assessDrillWindow(window(), runs);
    expect(result.blocked).toBe(false);
    expect(result.findings.flatMap((finding) => finding.matchingRunIndexes)).toEqual([0, 1, 2, 3]);
  });

  it.each(['different-id', 'different-time'])('%s cannot fill a missing slot', (variant) => {
    const runs = passingRuns();
    runs[0] = {
      ...defined(runs[0]),
      ...(variant === 'different-id'
        ? { drillId: 'another-drill' }
        : { scheduledAt: '2026-10-29T12:00:00.000Z' }),
    };
    expect(assessDrillWindow(window(), runs).findings[0]?.reasons).toContain('MISSING_RUN');
  });

  it('requires every expected slot when multiple runs of one kind are scheduled', () => {
    const expected = window();
    expected.push({ drillId: 'second-restore', kind: 'restore', scheduledAt });
    const result = assessDrillWindow(expected, passingRuns());
    expect(result.blocked).toBe(true);
    expect(result.findings[4]?.reasons).toEqual(['MISSING_RUN']);
  });
});

describe('expected window boundaries', () => {
  it('blocks a window missing a required drill kind', () => {
    const expected = window().slice(0, 3);
    const result = assessDrillWindow(expected, passingRuns(expected));
    expect(result.blocked).toBe(true);
    expect(result.issues).toContainEqual({ code: 'MISSING_REQUIRED_KIND', kind: 'degraded' });
  });

  it('blocks an empty expected window instead of accepting vacuous success', () => {
    expect(assessDrillWindow([], []).issues).toContainEqual({ code: 'EMPTY_EXPECTED_WINDOW' });
    expect(assessDrillWindow([], []).blocked).toBe(true);
  });

  it.each([null, undefined, {}, 'window'])(
    'refuses a non-array expected window: %s',
    (expected) => {
      expect(runtime(expected, passingRuns()).issues).toContainEqual({
        code: 'INVALID_EXPECTED_WINDOW',
      });
      expect(runtime(expected, passingRuns()).blocked).toBe(true);
    },
  );

  it.each([
    null,
    undefined,
    [],
    { drillId: '', kind: 'failover', scheduledAt },
    { drillId: ' ', kind: 'failover', scheduledAt },
    { drillId: ' padded ', kind: 'failover', scheduledAt },
    { drillId: 42, kind: 'failover', scheduledAt },
    { drillId: 'drill:failover', kind: 'unknown', scheduledAt },
    { drillId: 'drill:failover', kind: 'failover', scheduledAt: '' },
  ])('refuses invalid expected slot %# without dropping its position', (slot) => {
    const expected: unknown[] = window();
    expected[1] = slot;
    const result = runtime(expected, passingRuns());
    expect(result.blocked).toBe(true);
    expect(result.findings).toHaveLength(4);
    expect(result.findings[1]).toEqual({
      expectedIndex: 1,
      slot: null,
      matchingRunIndexes: [],
      reasons: ['INVALID_EXPECTED_SLOT'],
      blocked: true,
    });
  });

  it('blocks both copies of a duplicate expected slot', () => {
    const expected = window();
    expected.push({ ...defined(expected[0]) });
    const result = assessDrillWindow(expected, passingRuns());
    expect(result.blocked).toBe(true);
    expect(result.findings[0]?.reasons).toContain('DUPLICATE_EXPECTED_SLOT');
    expect(result.findings[4]?.reasons).toContain('DUPLICATE_EXPECTED_SLOT');
  });

  it('refuses assigning the same drill ID to conflicting kinds, even at different times', () => {
    const expected = window();
    expected.push({
      drillId: 'drill:failover',
      kind: 'restore',
      scheduledAt: '2026-10-31T12:00:00.000Z',
    });
    const result = assessDrillWindow(expected, passingRuns(expected));
    expect(result.blocked).toBe(true);
    expect(result.findings[0]?.reasons).toContain('CONFLICTING_DRILL_KIND');
    expect(result.findings[4]?.reasons).toContain('CONFLICTING_DRILL_KIND');
  });
});

describe('canonical timestamp and runtime record refusal', () => {
  it.each([
    '2026-10-30T12:00:00Z',
    '2026-10-30T12:00:00.000+00:00',
    '2026-10-30T12:00:00.000z',
    '2026-10-30 12:00:00.000Z',
    '2026-02-29T12:00:00.000Z',
    '2026-02-30T12:00:00.000Z',
    '2026-10-30T24:00:00.000Z',
    '2026-10-30T12:00:60.000Z',
    'not-a-time',
  ])('refuses invalid or noncanonical expected/run time: %s', (time) => {
    const expected = window().map((slot) => ({ ...slot, scheduledAt: time }));
    const runs = passingRuns().map((run) => ({ ...run, scheduledAt: time }));
    const expectedResult = assessDrillWindow(expected, passingRuns());
    const runResult = assessDrillWindow(window(), runs);
    expect(expectedResult.blocked).toBe(true);
    expect(
      expectedResult.findings.every((finding) => finding.reasons.includes('INVALID_EXPECTED_SLOT')),
    ).toBe(true);
    expect(runResult.blocked).toBe(true);
    expect(runResult.issues).toHaveLength(4);
    expect(runResult.findings.every((finding) => finding.reasons.includes('MISSING_RUN'))).toBe(
      true,
    );
  });

  it('accepts a genuine canonical leap day without inferring a window from wall-clock time', () => {
    const expected = window().map((slot) => ({ ...slot, scheduledAt: '2028-02-29T12:00:00.000Z' }));
    expect(assessDrillWindow(expected, passingRuns(expected)).blocked).toBe(false);
  });

  it.each([null, undefined, {}, 'runs'])('refuses non-array runs: %s', (runs) => {
    const result = runtime(window(), runs);
    expect(result.blocked).toBe(true);
    expect(result.issues).toContainEqual({ code: 'INVALID_RUNS' });
  });

  it.each([
    null,
    undefined,
    [],
    {},
    { ...passingRuns()[0], verdict: 'unknown' },
    { ...passingRuns()[0], startedAt: 'invalid' },
    { ...passingRuns()[0], releaseBlocking: 'false' },
    { ...passingRuns()[0], finding: {} },
    { ...passingRuns()[0], synthetic: false },
  ])(
    'refuses malformed run %# even when complete valid matching evidence also exists',
    (invalid) => {
      const result = runtime(window(), [...passingRuns(), invalid]);
      expect(result.blocked).toBe(true);
      expect(result.issues).toContainEqual({ code: 'INVALID_RUN', runIndex: 4 });
    },
  );

  it('does not silently ignore a malformed unrelated historical record', () => {
    const result = runtime(window(), [
      ...passingRuns(),
      {
        ...passingRuns()[0],
        drillId: 'historical',
        scheduledAt: '2026-10-29T12:00:00.000Z',
        verdict: 'unknown',
      },
    ]);
    expect(result.blocked).toBe(true);
    expect(result.issues).toEqual([{ code: 'INVALID_RUN', runIndex: 4 }]);
  });

  it('identifies malformed matching evidence and duplicate evidence without selecting success', () => {
    const result = runtime(window(), [
      ...passingRuns(),
      { ...passingRuns()[0], verdict: 'unknown' },
    ]);
    expect(result.findings[0]?.reasons).toEqual(['DUPLICATE_RUN', 'INVALID_MATCHING_RUN']);
    expect(result.findings[0]?.blocked).toBe(true);
  });

  it('sanitizes throwing field access rather than exposing exception text', () => {
    const invalid = {
      get drillId(): string {
        throw new Error('synthetic-private-exception-sentinel');
      },
    };
    const result = runtime(window(), [...passingRuns(), invalid]);
    expect(result.blocked).toBe(true);
    expect(JSON.stringify(result)).not.toContain('synthetic-private-exception-sentinel');
    expect(result.issues).toEqual([{ code: 'INVALID_RUN', runIndex: 4 }]);
  });
});

it('never mutates frozen inputs and does not return input slot aliases', () => {
  const expected = Object.freeze(window().map((slot) => Object.freeze(slot)));
  const runs = Object.freeze(passingRuns([...expected]).map((run) => Object.freeze(run)));
  const before = JSON.stringify({ expected, runs });
  const result = assessDrillWindow(expected, runs);
  expect(result.blocked).toBe(false);
  expect(JSON.stringify({ expected, runs })).toBe(before);
  expect(result.findings[0]?.slot).not.toBe(expected[0]);
  expect(assessDrillWindow(expected, runs)).toEqual(result);
});


describe('numeric array inspection regressions', () => {
  it('blocks a failed matching duplicate hidden by caller-owned runs.entries', () => {
    // RV18-PKG04-C1: replacement enumeration must not hide supplied failed evidence.
    const runs = passingRuns();
    runs.push({ ...defined(runs[0]), verdict: 'failed' });
    let entriesCalled = false;
    Object.defineProperty(runs, 'entries', {
      value: () => {
        entriesCalled = true;
        return runs.slice(0, 4).entries();
      },
    });

    const result = assessDrillWindow(window(), runs);
    expect(result.blocked).toBe(true);
    expect(result.issues).toEqual([]);
    expect(result.findings[0]).toMatchObject({
      expectedIndex: 0,
      matchingRunIndexes: [0, 4],
      reasons: ['DUPLICATE_RUN', 'FAILED_RUN'],
      blocked: true,
    });
    expect(entriesCalled).toBe(false);
  });

  it('reports a missing expected slot hidden by caller-owned Symbol.iterator', () => {
    // RV18-PKG04-C1: the fifth supplied slot must receive its own missing-run finding.
    const expected = window();
    const missing = { drillId: 'second-restore', kind: 'restore' as const, scheduledAt };
    expected.push(missing);
    let iteratorCalled = false;
    Object.defineProperty(expected, Symbol.iterator, {
      value: () => {
        iteratorCalled = true;
        return expected.slice(0, 4)[Symbol.iterator]();
      },
    });

    const result = assessDrillWindow(expected, passingRuns());
    expect(result.blocked).toBe(true);
    expect(result.issues).toEqual([]);
    expect(result.findings).toHaveLength(5);
    expect(result.findings[4]).toEqual({
      expectedIndex: 4,
      slot: missing,
      matchingRunIndexes: [],
      reasons: ['MISSING_RUN'],
      blocked: true,
    });
    expect(result.findings.slice(0, 4).every((finding) => !finding.blocked)).toBe(true);
    expect(iteratorCalled).toBe(false);
  });

  it('refuses a sparse expected position and preserves the later supplied index', () => {
    const expected = window();
    const later = { drillId: 'second-restore', kind: 'restore' as const, scheduledAt };
    expected[5] = later;
    const runs = passingRuns();
    runs.push({ ...defined(runs[1]), drillId: later.drillId });

    const result = assessDrillWindow(expected, runs);
    expect(result.blocked).toBe(true);
    expect(result.findings).toHaveLength(6);
    expect(result.findings[4]).toEqual({
      expectedIndex: 4,
      slot: null,
      matchingRunIndexes: [],
      reasons: ['INVALID_EXPECTED_SLOT'],
      blocked: true,
    });
    expect(result.findings[5]).toEqual({
      expectedIndex: 5,
      slot: later,
      matchingRunIndexes: [4],
      reasons: [],
      blocked: false,
    });
  });

  it('refuses a sparse runs position and retains the later failed duplicate index', () => {
    const runs = passingRuns();
    runs[5] = { ...defined(runs[0]), verdict: 'failed' };

    const result = assessDrillWindow(window(), runs);
    expect(result.blocked).toBe(true);
    expect(result.issues).toEqual([{ code: 'INVALID_RUN', runIndex: 4 }]);
    expect(result.findings[0]).toMatchObject({
      matchingRunIndexes: [0, 5],
      reasons: ['DUPLICATE_RUN', 'FAILED_RUN'],
      blocked: true,
    });
  });

  it.each(['expected', 'runs'] as const)(
    'sanitizes a throwing numeric %s position',
    (target) => {
      const expected = window();
      const runs = passingRuns();
      Object.defineProperty(target === 'expected' ? expected : runs, '4', {
        get: () => {
          throw new Error('synthetic-numeric-access-sentinel');
        },
      });

      const result = assessDrillWindow(expected, runs);
      expect(result).toEqual({
        blocked: true,
        issues: [{ code: 'INPUT_INSPECTION_FAILED' }],
        findings: [],
      });
      expect(JSON.stringify(result)).not.toContain('synthetic-numeric-access-sentinel');
    },
  );
});
