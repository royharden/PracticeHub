import { describe, expect, it } from 'vitest';
import {
  assessScheduledDrillWindow,
  type ScheduledDrillWindowAssessment,
} from './assess-scheduled-window.js';
import type { ExpectedDrillSlotWindow } from './expected-slots.js';
import type { DrillDefinition, DrillRun } from './types.js';

const definitions: readonly DrillDefinition[] = [
  {
    contractId: 'drill-registry/v1',
    drillId: 'a-failover',
    kind: 'failover',
    cadenceMs: 1000,
    synthetic: true,
  },
  {
    contractId: 'drill-registry/v1',
    drillId: 'b-restore',
    kind: 'restore',
    cadenceMs: 1000,
    synthetic: true,
  },
  {
    contractId: 'drill-registry/v1',
    drillId: 'c-kill',
    kind: 'kill-switch',
    cadenceMs: 1000,
    synthetic: true,
  },
  {
    contractId: 'drill-registry/v1',
    drillId: 'd-degraded',
    kind: 'degraded',
    cadenceMs: 1000,
    synthetic: true,
  },
];
const window: ExpectedDrillSlotWindow = { anchorMs: 1000, startMs: 1000, endMs: 2000, maxSlots: 4 };
// Hand-derived at anchor=1000: exactly one slot per definition, excluding end=2000.
const expected = [
  { drillId: 'a-failover', kind: 'failover', scheduledAt: '1970-01-01T00:00:01.000Z' },
  { drillId: 'b-restore', kind: 'restore', scheduledAt: '1970-01-01T00:00:01.000Z' },
  { drillId: 'c-kill', kind: 'kill-switch', scheduledAt: '1970-01-01T00:00:01.000Z' },
  { drillId: 'd-degraded', kind: 'degraded', scheduledAt: '1970-01-01T00:00:01.000Z' },
] as const;
function passingRuns(): DrillRun[] {
  return expected.map((slot) => ({
    drillId: slot.drillId,
    scheduledAt: slot.scheduledAt,
    startedAt: '1970-01-01T00:00:01.001Z',
    verdict: 'passed',
    releaseBlocking: false,
    finding: null,
    synthetic: true,
  }));
}
function assessed(result: ScheduledDrillWindowAssessment) {
  expect(result.status).toBe('assessed');
  if (result.status !== 'assessed') throw new Error('Expected synthetic window assessment');
  return result;
}
function generationRefused(defs: readonly DrillDefinition[], w: ExpectedDrillSlotWindow): void {
  const result = assessScheduledDrillWindow(defs, w, passingRuns());
  expect(result).toEqual({
    status: 'generation-refused',
    blocked: true,
    reason: 'EXPECTED_SLOT_GENERATION_FAILED',
  });
  expect(Object.keys(result)).toEqual(['status', 'blocked', 'reason']); // No partial expectedSlots/completeness.
}

describe('real generated-slot and completeness composition', () => {
  it('permits the hand-derived complete four-kind window using real producers', () => {
    const result = assessed(
      assessScheduledDrillWindow([...definitions].reverse(), window, passingRuns()),
    );
    expect(result.expectedSlots).toEqual(expected);
    expect(result.blocked).toBe(false);
    expect(result.completeness).toEqual({
      blocked: false,
      issues: [],
      findings: expected.map((slot, i) => ({
        expectedIndex: i,
        slot,
        matchingRunIndexes: [i],
        reasons: [],
        blocked: false,
      })),
    });
  });

  it('blocks the exact missing current slot despite a well-formed older passing run', () => {
    const runs = passingRuns().filter((run) => run.drillId !== 'b-restore');
    const old = {
      ...passingRuns()[1],
      drillId: 'b-restore',
      scheduledAt: '1970-01-01T00:00:00.000Z',
      startedAt: null,
      verdict: 'passed',
      releaseBlocking: false,
      finding: null,
      synthetic: true,
    } as const;
    const result = assessed(assessScheduledDrillWindow(definitions, window, [...runs, old]));
    expect(result.blocked).toBe(true);
    expect(result.completeness.issues).toEqual([]);
    expect(result.completeness.findings[1]).toEqual({
      expectedIndex: 1,
      slot: expected[1],
      matchingRunIndexes: [],
      reasons: ['MISSING_RUN'],
      blocked: true,
    });
    expect(result.completeness.findings.filter((finding) => finding.blocked)).toHaveLength(1);
  });

  it.each([
    ['failed', 'FAILED_RUN'],
    ['skipped', 'SKIPPED_RUN'],
  ] as const)(
    'preserves %s verdict refusal even without a releaseBlocking flag',
    (verdict, reason) => {
      const runs = passingRuns().map((run, i) => (i === 2 ? { ...run, verdict } : run));
      const result = assessed(assessScheduledDrillWindow(definitions, window, runs));
      expect(result.blocked).toBe(true);
      expect(result.completeness.findings[2]).toEqual({
        expectedIndex: 2,
        slot: expected[2],
        matchingRunIndexes: [2],
        reasons: [reason],
        blocked: true,
      });
    },
  );

  it('preserves duplicate plus failed run findings rather than selecting a passing duplicate', () => {
    const runs = passingRuns();
    const duplicate: DrillRun = {
      drillId: 'a-failover',
      scheduledAt: expected[0].scheduledAt,
      startedAt: null,
      verdict: 'failed',
      releaseBlocking: false,
      finding: 'synthetic failure',
      synthetic: true,
    };
    const result = assessed(assessScheduledDrillWindow(definitions, window, [...runs, duplicate]));
    expect(result.blocked).toBe(true);
    expect(result.completeness.findings[0]).toEqual({
      expectedIndex: 0,
      slot: expected[0],
      matchingRunIndexes: [0, 4],
      reasons: ['DUPLICATE_RUN', 'FAILED_RUN'],
      blocked: true,
    });
  });

  it('retains empty-window and every missing-kind issue instead of treating no generated slots as success', () => {
    const result = assessed(
      assessScheduledDrillWindow(definitions, { ...window, anchorMs: 2000 }, passingRuns()),
    );
    expect(result.expectedSlots).toEqual([]);
    expect(result.blocked).toBe(true);
    expect(result.completeness).toEqual({
      blocked: true,
      findings: [],
      issues: [
        { code: 'EMPTY_EXPECTED_WINDOW' },
        { code: 'MISSING_REQUIRED_KIND', kind: 'failover' },
        { code: 'MISSING_REQUIRED_KIND', kind: 'restore' },
        { code: 'MISSING_REQUIRED_KIND', kind: 'kill-switch' },
        { code: 'MISSING_REQUIRED_KIND', kind: 'degraded' },
      ],
    });
  });

  it('does not let an unrelated run manufacture a missing definition kind', () => {
    const result = assessed(
      assessScheduledDrillWindow(definitions.slice(0, 3), window, passingRuns()),
    );
    expect(result.expectedSlots).toEqual(expected.slice(0, 3));
    expect(result.blocked).toBe(true);
    expect(result.completeness.issues).toEqual([
      { code: 'MISSING_REQUIRED_KIND', kind: 'degraded' },
    ]);
    expect(result.completeness.findings.every((finding) => !finding.blocked)).toBe(true);
  });

  it('excludes the exclusive end boundary without letting its runs satisfy the window', () => {
    const endRuns = passingRuns().map((run) => ({
      ...run,
      scheduledAt: '1970-01-01T00:00:02.000Z',
    }));
    const result = assessed(
      assessScheduledDrillWindow(definitions, window, [...passingRuns(), ...endRuns]),
    );
    expect(result.expectedSlots).toEqual(expected);
    expect(result.expectedSlots).toHaveLength(4);
    expect(result.blocked).toBe(false);
    const onlyEnd = assessed(assessScheduledDrillWindow(definitions, window, endRuns));
    expect(onlyEnd.blocked).toBe(true);
    expect(
      onlyEnd.completeness.findings.every((finding) => finding.reasons.includes('MISSING_RUN')),
    ).toBe(true);
  });

  it.each([0, -1, 0.5, Number.NaN])(
    'contains invalid cadence %s without partial assessment',
    (cadenceMs) => {
      generationRefused(
        definitions.map((d, i) => (i === 3 ? { ...d, cadenceMs } : d)),
        window,
      );
    },
  );

  it.each([
    { startMs: 2000 },
    { endMs: 500 },
    { anchorMs: -1 },
    { startMs: Number.NaN },
    { maxSlots: 0 },
    { maxSlots: 1001 },
    { endMs: 8_640_000_000_000_001 },
  ])('contains invalid window %j without partial assessment', (invalid) => {
    generationRefused(definitions, { ...window, ...invalid });
  });

  it('refuses total maxSlots overflow after otherwise valid earlier definitions', () => {
    generationRefused(definitions, { ...window, maxSlots: 3 });
  });

  it('contains an unknown generation error without leaking raw exception text or reading run evidence', () => {
    const unsafe = new Proxy(definitions, {
      get: () => {
        throw new Error('synthetic-private-detail');
      },
    });
    let runReads = 0;
    const unsafeRuns = new Proxy(passingRuns(), {
      get: () => {
        runReads += 1;
        throw new Error('must not assess partial generation');
      },
    });
    expect(assessScheduledDrillWindow(unsafe, window, unsafeRuns)).toEqual({
      status: 'generation-refused',
      blocked: true,
      reason: 'EXPECTED_SLOT_GENERATION_FAILED',
    });
    expect(runReads).toBe(0);
  });

  it('retains run-inspection issues rather than reclassifying them as generation failures', () => {
    const runs = new Proxy(passingRuns(), {
      get: () => {
        throw new Error('synthetic-private-detail');
      },
    });
    const result = assessed(assessScheduledDrillWindow(definitions, window, runs));
    expect(result.expectedSlots).toEqual(expected);
    expect(result.completeness).toEqual({
      blocked: true,
      issues: [{ code: 'INPUT_INSPECTION_FAILED' }],
      findings: [],
    });
    expect(result.blocked).toBe(true);
  });

  it('leaves frozen definitions/window/runs unchanged', () => {
    const defs = Object.freeze(definitions.map((d) => Object.freeze({ ...d })));
    const w = Object.freeze({ ...window });
    const runs = Object.freeze(passingRuns().map((run) => Object.freeze(run)));
    const before = JSON.stringify({ defs, w, runs });
    const result = assessed(assessScheduledDrillWindow(defs, w, runs));
    expect(result.blocked).toBe(false);
    expect(JSON.stringify({ defs, w, runs })).toBe(before);
    expect(Object.isFrozen(result.expectedSlots)).toBe(true);
  });
});
