import { describe, expect, it, vi } from 'vitest';
import * as releaseGate from './release-gate.js';
import { skippedFinding } from './skipped-run.js';
import * as skippedRun from './skipped-run.js';
import { observeSkippedRun } from './skipped-run-observation.js';
import type { DrillKind } from './types.js';

const kinds: readonly DrillKind[] = ['failover', 'restore', 'kill-switch', 'degraded'];
const scheduledAt = '2026-01-15T00:00:00.000Z';

function definition(kind: DrillKind) {
  return {
    contractId: 'drill-registry/v1' as const,
    drillId: `synthetic-${kind}`,
    kind,
    cadenceMs: 1000,
    synthetic: true as const,
  };
}

describe('skipped-run observation', () => {
  it('returns the producer run for each registered synthetic kind', () => {
    const predicate = vi.spyOn(releaseGate, 'releaseBlocked');
    for (const kind of kinds) {
      const row = definition(kind);
      const before = structuredClone(row);
      const result = observeSkippedRun(row, scheduledAt);
      expect(result).toEqual({ status: 'observed', run: skippedFinding(row, scheduledAt) });
      if (result.status !== 'observed') throw new Error('expected an observed run');
      expect(result.run).toMatchObject({
        drillId: row.drillId,
        scheduledAt,
        startedAt: null,
        verdict: 'skipped',
        releaseBlocking: true,
        synthetic: true,
        finding: `skipped-run:${row.drillId}:${scheduledAt}`,
      });
      expect(row).toEqual(before);
      row.drillId = 'changed-after-observation';
      expect(result.run.drillId).toBe(before.drillId);
      expect(result).not.toHaveProperty('releaseAllowed');
      expect(result.run).not.toHaveProperty('releaseAllowed');
    }
    expect(predicate).not.toHaveBeenCalled();
    predicate.mockRestore();
  });

  it('refuses an invalid skip before calling the producer', () => {
    const producer = vi.spyOn(skippedRun, 'skippedFinding');
    const cases: readonly unknown[][] = [
      [definition('failover'), ''],
      [definition('failover'), '   '],
      [{ ...definition('failover'), drillId: '' }, scheduledAt],
      [{ ...definition('failover'), drillId: '  ' }, scheduledAt],
      [{ ...definition('failover'), contractId: 'drill-registry/v2' }, scheduledAt],
      [{ ...definition('failover'), synthetic: false }, scheduledAt],
    ];
    for (const [row, when] of cases) {
      expect(observeSkippedRun(row, when)).toEqual({ status: 'refused', code: 'invalid-skip' });
    }
    expect(producer).not.toHaveBeenCalled();
    producer.mockRestore();
  });
});
