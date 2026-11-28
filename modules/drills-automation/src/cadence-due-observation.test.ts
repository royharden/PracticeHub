import { afterEach, describe, expect, it, vi } from 'vitest';
import { observeCadenceDue } from './cadence-due-observation.js';
import { DrillRegistry } from './registry.js';
import { DrillScheduler } from './scheduler.js';
import * as schedulerModule from './scheduler.js';
import type { DrillDefinition, DrillKind } from './types.js';
import { Wp028RailDouble } from './wp028-rail-double.js';
import { Wp033InjectDouble } from './wp033-inject-double.js';
import * as injectModule from './wp033-inject-double.js';

const kinds: readonly DrillKind[] = ['failover', 'restore', 'kill-switch', 'degraded'];

function definition(kind: DrillKind, drillId = `synthetic-${kind}`) {
  return {
    contractId: 'drill-registry/v1' as const,
    drillId,
    kind,
    cadenceMs: 1000,
    synthetic: true as const,
  };
}

function producerDue(
  definitions: readonly DrillDefinition[],
  nowMs: number,
  lastInstants: ReadonlyMap<string, number>,
): readonly string[] {
  const registry = new DrillRegistry();
  for (const row of definitions) registry.register(row);
  const scheduler = new DrillScheduler(registry, new Wp028RailDouble(), new Wp033InjectDouble());
  return scheduler.due(nowMs, lastInstants);
}

describe('cadence due observation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns registered ids from DrillScheduler.due when no last instant is stored', () => {
    const definitions = kinds.map((kind) => definition(kind));
    const before = structuredClone(definitions);
    const dueIds = [
      'synthetic-failover',
      'synthetic-restore',
      'synthetic-kill-switch',
      'synthetic-degraded',
    ];
    expect(producerDue(definitions, 1000, new Map())).toEqual(dueIds);
    const OriginalScheduler = schedulerModule.DrillScheduler;
    const OriginalInject = injectModule.Wp033InjectDouble;
    const createdSchedulers: DrillScheduler[] = [];
    const createdInjects: Wp033InjectDouble[] = [];
    const due = vi.spyOn(DrillScheduler.prototype, 'due');
    const skip = vi.spyOn(DrillScheduler.prototype, 'skip');
    const run = vi.spyOn(DrillScheduler.prototype, 'run');
    const railObserve = vi.spyOn(Wp028RailDouble.prototype, 'observe');
    const inject = vi.spyOn(Wp033InjectDouble.prototype, 'inject');
    const schedulers = vi
      .spyOn(schedulerModule, 'DrillScheduler')
      .mockImplementation(function (registry, rails, injects) {
        const created = new OriginalScheduler(registry, rails, injects);
        createdSchedulers.push(created);
        return created;
      });
    const injectDoubles = vi
      .spyOn(injectModule, 'Wp033InjectDouble')
      .mockImplementation(function () {
        const created = new OriginalInject();
        createdInjects.push(created);
        return created;
      });

    const result = observeCadenceDue({ definitions, nowMs: 1000 });

    expect(result).toEqual({ status: 'observed', dueIds });
    expect(result).not.toHaveProperty('releaseAllowed');
    expect(result).not.toHaveProperty('run');
    expect(definitions).toEqual(before);
    expect(due).toHaveBeenCalledTimes(1);
    expect(skip).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(railObserve).not.toHaveBeenCalled();
    expect(inject).not.toHaveBeenCalled();
    expect(schedulers).toHaveBeenCalledTimes(1);
    expect(injectDoubles).toHaveBeenCalledTimes(1);
    const scheduler = createdSchedulers[0];
    if (scheduler === undefined) throw new Error('scheduler was not constructed');
    expect(scheduler.runs).toEqual([]);
    const injectDouble = createdInjects[0];
    if (injectDouble === undefined) throw new Error('inject double was not constructed');
    expect(injectDouble.applied).toEqual([]);
    const zero = observeCadenceDue({ definitions, nowMs: 0 });
    expect(zero).toEqual({ status: 'observed', dueIds: [] });
  });

  it('keeps the producer boundary for equal, newer, future, and unknown last instants', () => {
    const nowMs = 5000;
    const cadenceMs = 1000;
    const definitions = [
      { ...definition('failover', 'due-equal'), cadenceMs },
      { ...definition('restore', 'not-due-newer'), cadenceMs },
      { ...definition('kill-switch', 'not-due-future'), cadenceMs },
      { ...definition('degraded', 'due-missing-last'), cadenceMs },
    ];
    const lastInstants = {
      'due-equal': nowMs - cadenceMs,
      'not-due-newer': nowMs - cadenceMs + 1,
      'not-due-future': nowMs + cadenceMs,
      'unknown-id': 0,
    };
    const beforeDefinitions = structuredClone(definitions);
    const beforeLast = structuredClone(lastInstants);
    const expected = producerDue(definitions, nowMs, new Map(Object.entries(lastInstants)));

    const result = observeCadenceDue({ definitions, nowMs, lastInstants });

    expect(expected).toEqual(['due-equal', 'due-missing-last']);
    expect(result).toEqual({ status: 'observed', dueIds: expected });
    expect(result).not.toHaveProperty('releaseAllowed');
    expect(definitions).toEqual(beforeDefinitions);
    expect(lastInstants).toEqual(beforeLast);
    if (result.status !== 'observed') throw new Error('expected observed due ids');
    const recorded = definitions[0];
    if (recorded === undefined) throw new Error('missing recorded drill');
    lastInstants['due-equal'] = 0;
    recorded.drillId = 'changed-after';
    expect(result.dueIds).toEqual(['due-equal', 'due-missing-last']);
  });

  it('refuses an invalid due request before constructing a scheduler', () => {
    const schedulers = vi.spyOn(schedulerModule, 'DrillScheduler');
    const base = {
      definitions: [definition('failover')],
      nowMs: 1000,
      lastInstants: { 'synthetic-failover': 0 },
    };
    const cases: readonly unknown[] = [
      null,
      [],
      { definitions: [definition('failover')] },
      { ...base, nowMs: -1 },
      { ...base, nowMs: 0.5 },
      { ...base, nowMs: Number.NaN },
      { ...base, definitions: [{ ...definition('failover'), drillId: '' }] },
      { ...base, definitions: [{ ...definition('failover'), drillId: '   ' }] },
      { ...base, definitions: [{ ...definition('failover'), drillId: ' padded' }] },
      { ...base, definitions: [{ ...definition('failover'), cadenceMs: 0 }] },
      { ...base, definitions: [{ ...definition('failover'), cadenceMs: -1 }] },
      { ...base, definitions: [{ ...definition('failover'), cadenceMs: 1.5 }] },
      { ...base, definitions: [{ ...definition('failover'), cadenceMs: Number.NaN }] },
      { ...base, lastInstants: { 'synthetic-failover': -1 } },
      { ...base, lastInstants: { 'unknown-id': 0.5 } },
      { ...base, lastInstants: new Map([['synthetic-failover', -1]]) },
      { ...base, lastInstants: [] },
      { ...base, definitions: [{ ...definition('failover'), contractId: 'drill-registry/v2' }] },
      { ...base, definitions: [{ ...definition('failover'), synthetic: false }] },
      { ...base, definitions: [{ ...definition('failover'), kind: 'other' }] },
      {
        ...base,
        definitions: [
          definition('failover'),
          { ...definition('restore'), drillId: 'synthetic-failover' },
        ],
      },
    ];
    for (const input of cases) {
      const result = observeCadenceDue(input);
      expect(result).toEqual({ status: 'refused', code: 'invalid-due' });
      expect(result).not.toHaveProperty('dueIds');
      expect(result).not.toHaveProperty('releaseAllowed');
    }
    const refusedInput = { ...base, definitions: [definition('failover')], nowMs: -1 };
    const snapshot = structuredClone(refusedInput);
    observeCadenceDue(refusedInput);
    expect(refusedInput).toEqual(snapshot);
    expect(schedulers).not.toHaveBeenCalled();
  });
});
