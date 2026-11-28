import { describe, expect, it, vi } from 'vitest';
import { DrillRegistry } from './registry.js';
import * as releaseGate from './release-gate.js';
import { observeRegisteredWindowRelease as observe } from './registered-window-release-observation.js';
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

describe('registered window release observation', () => {
  it('observes an unblocked four-kind window without a release permission', () => {
    const evidence = runs();
    const result = observe(registry(), window, evidence);
    expect(result.label).toBe('observed');
    if (result.label === 'registry-refused') throw new Error('expected a reported assessment');
    expect(result.assessment).toMatchObject({ status: 'assessed', blocked: false });
    expect(result.releaseBlocked).toBe(false);
    expect(result.releaseBlocked).toBe(releaseGate.releaseBlocked(evidence));
    expect(result).not.toHaveProperty('releaseAllowed');
  });

  it('reports the real predicate when one run is release-blocking and not passed', () => {
    const evidence = runs().map((run, index) =>
      index === 0
        ? {
            ...run,
            verdict: 'failed' as const,
            releaseBlocking: true,
            finding: 'failed:synthetic-failover',
          }
        : run,
    );
    const result = observe(registry(), window, evidence);
    if (result.label === 'registry-refused') throw new Error('expected a reported assessment');
    expect(result.label).toBe('observed');
    expect(result.releaseBlocked).toBe(true);
    expect(result.releaseBlocked).toBe(releaseGate.releaseBlocked(evidence));
    expect(result).not.toHaveProperty('releaseAllowed');
  });

  it('keeps a blocked assessment and a nonblocking run set as disagreement', () => {
    const evidence = runs().slice(0, 3);
    const result = observe(registry(), window, evidence);
    if (result.label === 'registry-refused') throw new Error('expected a reported assessment');
    expect(result.label).toBe('disagreement');
    expect(result.assessment).toMatchObject({ status: 'assessed', blocked: true });
    expect(result.releaseBlocked).toBe(false);
    expect(result.releaseBlocked).toBe(releaseGate.releaseBlocked(evidence));
    expect(result).not.toHaveProperty('releaseAllowed');
  });

  it('does not call the predicate when the registry snapshot is refused', () => {
    const value = registry();
    const predicate = vi.spyOn(releaseGate, 'releaseBlocked');
    vi.spyOn(value, 'all').mockImplementation(() => {
      throw new Error('synthetic-do-not-leak');
    });
    const result = observe(value, window, runs());
    expect(result).toEqual({
      label: 'registry-refused',
      assessment: {
        status: 'registry-refused',
        blocked: true,
        reason: 'DRILL_REGISTRY_SNAPSHOT_FAILED',
      },
    });
    expect(predicate).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain('synthetic-do-not-leak');
    expect(result).not.toHaveProperty('releaseAllowed');
    expect(result).not.toHaveProperty('releaseBlocked');
    predicate.mockRestore();
  });

  it('keeps a generation refusal blocked and still reports the supplied runs', () => {
    const evidence = runs();
    const result = observe(registry(), { ...window, maxSlots: 3 }, evidence);
    if (result.label === 'registry-refused') throw new Error('expected a reported assessment');
    expect(result.assessment).toEqual({
      status: 'generation-refused',
      blocked: true,
      reason: 'EXPECTED_SLOT_GENERATION_FAILED',
      definitions: definitions(),
    });
    expect(result.releaseBlocked).toBe(false);
    expect(result.releaseBlocked).toBe(releaseGate.releaseBlocked(evidence));
    expect(result.label).toBe('disagreement');
    expect(result).not.toHaveProperty('releaseAllowed');
  });

  it('does not let a later registry mutation change the earlier observation', () => {
    const value = registry();
    const first = observe(value, window, runs());
    value.register({
      contractId: 'drill-registry/v1',
      drillId: 'synthetic-extra',
      kind: 'restore',
      cadenceMs: 1000,
      synthetic: true,
    });
    const second = observe(value, window, runs());
    if (first.label === 'registry-refused' || second.label === 'registry-refused') {
      throw new Error('expected reported assessments');
    }
    if (first.assessment.status !== 'assessed' || second.assessment.status !== 'assessed') {
      throw new Error('expected assessed windows');
    }
    expect(first.assessment.definitions).toHaveLength(4);
    expect(first.assessment.blocked).toBe(false);
    expect(second.assessment.definitions).toHaveLength(5);
    expect(first.assessment.definitions).toHaveLength(4);
  });

  it('does not mutate the window or the supplied runs', () => {
    const evidence = runs();
    const beforeRuns = structuredClone(evidence);
    const frozenWindow = Object.freeze({ ...window });
    Object.freeze(evidence);
    for (const run of evidence) Object.freeze(run);
    const result = observe(registry(), frozenWindow, evidence);
    if (result.label === 'registry-refused') throw new Error('expected a reported assessment');
    expect(result.assessment.blocked).toBe(false);
    expect(evidence).toEqual(beforeRuns);
    expect(frozenWindow).toEqual(window);
  });
});
