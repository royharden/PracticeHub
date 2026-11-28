import { describe, expect, it, vi } from 'vitest';
import { assessRegisteredDrillWindow as assess } from './assess-registered-window.js';
import { assessScheduledDrillWindow } from './assess-scheduled-window.js';
import { DrillRegistry } from './registry.js';
import type { DrillDefinition, DrillKind, DrillRun } from './types.js';

const kinds: readonly DrillKind[] = ['failover', 'restore', 'kill-switch', 'degraded'];
const window = { anchorMs: 1000, startMs: 1000, endMs: 2000, maxSlots: 8 };
function definitions(): DrillDefinition[] {
  return kinds.map((kind) => ({
    contractId: 'drill-registry/v1',
    drillId: `synthetic-${kind}`,
    kind,
    cadenceMs: 1000,
    synthetic: true,
  }));
}
function registry(rows = definitions()): DrillRegistry {
  const value = new DrillRegistry();
  for (const row of rows) value.register(row);
  return value;
}
function runs(): DrillRun[] {
  return definitions().map(({ drillId }) => ({
    drillId,
    scheduledAt: '1970-01-01T00:00:01.000Z',
    startedAt: '1970-01-01T00:00:01.001Z',
    verdict: 'passed',
    releaseBlocking: false,
    finding: null,
    synthetic: true,
  }));
}

describe('registered drill window using the real registry and downstream producers', () => {
  it('assesses all four registered kinds and preserves the entire actual downstream result', () => {
    const value = registry();
    const result = assess(value, window, runs());
    expect(result).toEqual({
      ...assessScheduledDrillWindow(value.all(), window, runs()),
      definitions: definitions(),
    });
    expect(result.status).toBe('assessed');
    expect(result.blocked).toBe(false);
    expect(result).not.toHaveProperty('accepted');
    expect(result).not.toHaveProperty('releaseAllowed');
  });

  it('takes exactly one actual registry snapshot and does not query kind coverage', () => {
    const value = registry();
    const realAll = value.all.bind(value);
    const all = vi.spyOn(value, 'all').mockImplementation(() => realAll());
    const coverage = vi.spyOn(value, 'kindsCovered');
    expect(assess(value, window, runs()).blocked).toBe(false);
    expect(all).toHaveBeenCalledTimes(1);
    expect(coverage).not.toHaveBeenCalled();
  });

  it('blocks an omitted registered due run instead of permitting a caller-selected subset', () => {
    const result = assess(registry(), window, runs().slice(0, 3));
    expect(result.blocked).toBe(true);
    if (result.status !== 'assessed') throw new Error('expected downstream assessment');
    expect(result.expectedSlots).toHaveLength(4);
    expect(
      result.completeness.findings.find((finding) => finding.slot?.drillId === 'synthetic-degraded')
        ?.reasons,
    ).toContain('MISSING_RUN');
  });

  it('keeps the real missing-kind and empty-registry refusals', () => {
    const partial = assess(registry(definitions().slice(0, 3)), window, runs());
    expect(partial.blocked).toBe(true);
    if (partial.status !== 'assessed') throw new Error('expected downstream assessment');
    expect(partial.completeness.issues).toContainEqual({
      code: 'MISSING_REQUIRED_KIND',
      kind: 'degraded',
    });
    const empty = assess(new DrillRegistry(), window, []);
    expect(empty.blocked).toBe(true);
    if (empty.status !== 'assessed') throw new Error('expected downstream assessment');
    expect(empty.completeness.issues).toContainEqual({ code: 'EMPTY_EXPECTED_WINDOW' });
  });

  it.each([
    ['failed', 'FAILED_RUN'],
    ['skipped', 'SKIPPED_RUN'],
  ] as const)('retains real %s findings even without releaseBlocking', (verdict, code) => {
    const evidence = runs().map((run, i) => (i === 0 ? { ...run, verdict } : run));
    const result = assess(registry(), window, evidence);
    expect(result.blocked).toBe(true);
    if (result.status !== 'assessed') throw new Error('expected downstream assessment');
    expect(result.completeness.findings.some((finding) => finding.reasons.includes(code))).toBe(
      true,
    );
  });

  it('preserves duplicate matching evidence as a blocker', () => {
    const evidence = runs();
    const first = evidence[0];
    if (!first) throw new Error('missing fixture');
    const result = assess(registry(), window, [...evidence, { ...first }]);
    expect(result.blocked).toBe(true);
    if (result.status !== 'assessed') throw new Error('expected downstream assessment');
    expect(
      result.completeness.findings.some((finding) => finding.reasons.includes('DUPLICATE_RUN')),
    ).toBe(true);
  });

  it('pins immutable scalar definitions while later registry registration changes the next assessment', () => {
    const rows = definitions();
    const value = registry(rows);
    const first = assess(value, window, runs());
    if (first.status !== 'assessed') throw new Error('expected downstream assessment');
    expect(first.definitions).toEqual(rows);
    expect(Object.isFrozen(first.definitions)).toBe(true);
    expect(first.definitions.every((row) => Object.isFrozen(row))).toBe(true);
    expect(first.definitions[0]).not.toBe(value.require('synthetic-failover'));
    value.register({
      contractId: 'drill-registry/v1',
      drillId: 'synthetic-extra',
      kind: 'restore',
      cadenceMs: 1000,
      synthetic: true,
    });
    const second = assess(value, window, runs());
    if (second.status !== 'assessed') throw new Error('expected downstream assessment');
    expect(second.definitions).toHaveLength(5);
    expect(second.blocked).toBe(true);
    expect(first.definitions).toHaveLength(4);
    expect(first.blocked).toBe(false);
  });

  it('copies scalar fields without reflecting or exposing arbitrary extra registry properties', () => {
    const value = registry();
    const realAll = value.all.bind(value);
    const extra = { ...definitions()[0], secret: 'synthetic-extra-field' };
    vi.spyOn(value, 'all').mockImplementation(() =>
      realAll().map((row, i) => (i === 0 ? ({ ...row, ...extra } as DrillDefinition) : row)),
    );
    const result = assess(value, window, runs());
    expect(result.blocked).toBe(false);
    expect(JSON.stringify(result)).not.toContain('synthetic-extra-field');
  });

  it.each(['read', 'copy'] as const)(
    'contains registry %s failure without partial results or raw text',
    (phase) => {
      const value = registry();
      const realAll = value.all.bind(value);
      vi.spyOn(value, 'all').mockImplementation(() => {
        if (phase === 'read') throw new Error('synthetic-do-not-leak');
        return realAll().map((row, i) =>
          i === 0
            ? new Proxy(row, {
                get() {
                  throw new Error('synthetic-do-not-leak');
                },
              })
            : row,
        );
      });
      expect(assess(value, window, runs())).toEqual({
        status: 'registry-refused',
        blocked: true,
        reason: 'DRILL_REGISTRY_SNAPSHOT_FAILED',
      });
    },
  );

  it('preserves a generation refusal and captured identities without returning partial slots', () => {
    const result = assess(registry(), { ...window, maxSlots: 3 }, runs());
    expect(result).toEqual({
      status: 'generation-refused',
      blocked: true,
      reason: 'EXPECTED_SLOT_GENERATION_FAILED',
      definitions: definitions(),
    });
    expect(result).not.toHaveProperty('expectedSlots');
    expect(result).not.toHaveProperty('completeness');
  });

  it('does not mutate registry inputs, window or evidence', () => {
    const rows = definitions();
    const evidence = runs();
    const beforeRows = structuredClone(rows);
    const beforeRuns = structuredClone(evidence);
    Object.freeze(rows);
    for (const row of rows) Object.freeze(row);
    Object.freeze(evidence);
    for (const run of evidence) Object.freeze(run);
    const frozenWindow = Object.freeze({ ...window });
    const value = registry(rows);
    expect(assess(value, frozenWindow, evidence).blocked).toBe(false);
    expect(rows).toEqual(beforeRows);
    expect(evidence).toEqual(beforeRuns);
    expect(frozenWindow).toEqual(window);
    expect(value.all()).toEqual(beforeRows);
  });
});
