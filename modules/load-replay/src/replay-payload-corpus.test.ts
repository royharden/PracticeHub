import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

import { afterAll, describe, expect, it } from 'vitest';

import { VirtualReplayBacklog } from './backlog.js';
import { RecordingReplayEffects } from './doubles.js';
import {
  backlogContracts,
  type BacklogContract,
  type BacklogEffect,
  type BacklogEvent,
} from './types.js';

interface Counts {
  readonly offers: number;
  readonly duplicate_offers: number;
  readonly unique_effects: number;
  readonly missing_identities: number;
  readonly extra_or_duplicate_effects: number;
  readonly pending_unique: number;
}

interface Phase {
  readonly atMs: number;
  readonly available: boolean;
  readonly offer_keys: readonly string[];
  readonly expected_checkpoint: {
    readonly unique_effects: number;
    readonly pending_unique: number;
    readonly duplicate_offers: number;
  };
}

interface OracleCase {
  readonly case_id: string;
  readonly logical_load: {
    readonly baseline_unique_events: number;
    readonly load_multiple: number;
    readonly expected_unique_events: number;
  };
  readonly events: Readonly<Record<string, BacklogEvent>>;
  readonly timeline: readonly Phase[];
  readonly expected_unique_identities: readonly (readonly [BacklogContract, string])[];
  readonly expected_effects_by_contract: Partial<Record<BacklogContract, readonly BacklogEffect[]>>;
  readonly expected_final_counts: Counts;
}

interface Oracle {
  readonly oracle_version: string;
  readonly capability: string;
  readonly virtual_time: { readonly outage_duration_ms: number };
  readonly cases: readonly OracleCase[];
}

// Tracked byte copy of the frozen oracle. The original lives in the private, never tracked
// docs/verification/ folder. The sha256 pinned in the first test proves the copy is exact.
const oracleBytes = readFileSync(
  new URL('../oracle/replay-effect-oracle-v1.json', import.meta.url),
);
const oracleSha256 = createHash('sha256').update(oracleBytes).digest('hex');
const oracle = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(oracleBytes)) as Oracle;

interface PhaseObservation {
  readonly atMs: number;
  readonly available: boolean;
  readonly offers_this_phase: number;
  readonly unique_effects: number;
  readonly pending_unique: number;
  readonly duplicate_offers: number;
}

const observations: Array<{
  readonly case_id: string;
  readonly phases: readonly PhaseObservation[];
  readonly final_counts: Counts;
  readonly actual_effect_log: readonly BacklogEffect[];
}> = [];

function expectedEffects(
  testCase: OracleCase,
  atMs = Number.MAX_SAFE_INTEGER,
): readonly BacklogEffect[] {
  return backlogContracts.flatMap((contract) =>
    (testCase.expected_effects_by_contract[contract] ?? []).filter(
      (effect) => effect.appliedAtMs <= atMs,
    ),
  );
}

function identity(contract: BacklogContract, id: string): string {
  return JSON.stringify([contract, id]);
}

/** Literal oracle fields are the expectation; observed output never supplies it. */
function assertObservedEffects(
  testCase: OracleCase,
  actual: readonly BacklogEffect[],
  atMs = Number.MAX_SAFE_INTEGER,
): void {
  const expected = expectedEffects(testCase, atMs);
  const actualIdentities = actual.map((effect) => identity(effect.contract, effect.id));
  const expectedIdentities = expected.map((effect) => identity(effect.contract, effect.id));
  expect(actual).toHaveLength(expected.length);
  expect(new Set(actualIdentities).size).toBe(actual.length);
  expect([...actualIdentities].sort()).toEqual([...expectedIdentities].sort());
  for (const contract of backlogContracts) {
    expect(actual.filter((effect) => effect.contract === contract)).toEqual(
      expected.filter((effect) => effect.contract === contract),
    );
  }
}

function requireCase(id: string): OracleCase {
  const found = oracle.cases.find((testCase) => testCase.case_id === id);
  if (found === undefined) throw new Error(`missing literal oracle case ${id}`);
  return found;
}

function requireFirst(effects: readonly BacklogEffect[]): BacklogEffect {
  const first = effects[0];
  if (first === undefined) throw new Error('mutation check requires a nonempty literal oracle');
  return first;
}

afterAll(() => {
  // Default discovery keeps observations in memory. An evidence runner opts in with an absolute sink path.
  const sink = process.env.PH_REPLAY_OBSERVATION_SINK;
  if (sink === undefined || sink.trim() === '') return;
  writeFileSync(
    sink,
    `${JSON.stringify(
      {
        oracle_version: oracle.oracle_version,
        oracle_sha256: oracleSha256,
        capability: 'simulated',
        real_contract_bindings: 'FWD',
        expected_cases: oracle.cases.length,
        completed_case_observations: observations.length,
        case_observations_complete: observations.length === oracle.cases.length,
        suite_verdict:
          'See actual Vitest report and exit; this observation file does not declare suite success',
        cases: observations,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
});

describe('PKG-03 current-r2 direct-import frozen-oracle consumer', () => {
  it('loads the exact four-case,13-effect,28-offer simulated corpus', () => {
    expect(oracleSha256).toBe('3af9b8f54abdbaddafea07b571ff07f3a38daee9ccef562ceccf8ae9ca052bd9');
    expect(oracle.oracle_version).toBe('wp122-replay-effect-oracle/v1');
    expect(oracle.capability).toBe('simulated');
    expect(oracle.virtual_time.outage_duration_ms).toBe(72 * 60 * 60 * 1_000);
    expect(oracle.cases.map((testCase) => testCase.case_id)).toEqual([
      'same-contract-id-retry',
      'cross-contract-id-collision-2x',
      'ordered-backlog-2x',
      'empty-backlog',
    ]);
    expect(
      oracle.cases.reduce(
        (count, testCase) => count + testCase.expected_unique_identities.length,
        0,
      ),
    ).toBe(13);
    expect(
      oracle.cases.reduce(
        (count, testCase) =>
          count + testCase.timeline.reduce((offers, phase) => offers + phase.offer_keys.length, 0),
        0,
      ),
    ).toBe(28);
  });

  it.each(oracle.cases)('consumes every literal phase and effect of $case_id', (testCase) => {
    // One shared effect port is essential: per-contract caches would hide ID-only collisions.
    const port = new RecordingReplayEffects();
    const queues = new Map(
      backlogContracts.map(
        (contract) => [contract, new VirtualReplayBacklog(contract, port)] as const,
      ),
    );
    const phases: PhaseObservation[] = [];
    for (const phase of testCase.timeline) {
      for (const queue of queues.values()) {
        queue.advanceTo(phase.atMs);
        queue.setAvailable(phase.available);
      }
      for (const key of phase.offer_keys) {
        const event = testCase.events[key];
        if (event === undefined) throw new Error(`unknown literal offer ${key}`);
        const queue = queues.get(event.contract);
        if (queue === undefined) throw new Error(`undeclared contract ${event.contract}`);
        queue.enqueue([event]);
      }
      for (const queue of queues.values()) queue.flush();
      const snapshots = [...queues.values()].map((queue) => queue.snapshot());
      const checkpoint = {
        unique_effects: port.effects.length,
        pending_unique: snapshots.reduce((count, snapshot) => count + snapshot.pending, 0),
        duplicate_offers: snapshots.reduce(
          (count, snapshot) => count + snapshot.duplicatesDropped,
          0,
        ),
      };
      expect(checkpoint).toEqual(phase.expected_checkpoint);
      assertObservedEffects(testCase, port.effects, phase.atMs);
      phases.push({
        atMs: phase.atMs,
        available: phase.available,
        offers_this_phase: phase.offer_keys.length,
        ...checkpoint,
      });
    }
    const effects = port.effects;
    const snapshots = [...queues.values()].map((queue) => queue.snapshot());
    const actualIdentities = effects.map((effect) => identity(effect.contract, effect.id));
    const actualSet = new Set(actualIdentities);
    const expectedIdentities = testCase.expected_unique_identities.map(([contract, id]) =>
      identity(contract, id),
    );
    const expectedSet = new Set(expectedIdentities);
    const finalCounts: Counts = {
      offers: snapshots.reduce((count, snapshot) => count + snapshot.offered, 0),
      duplicate_offers: snapshots.reduce(
        (count, snapshot) => count + snapshot.duplicatesDropped,
        0,
      ),
      unique_effects: effects.length,
      missing_identities: expectedIdentities.filter((key) => !actualSet.has(key)).length,
      extra_or_duplicate_effects:
        actualIdentities.filter((key) => !expectedSet.has(key)).length +
        actualIdentities.length -
        actualSet.size,
      pending_unique: snapshots.reduce((count, snapshot) => count + snapshot.pending, 0),
    };
    expect([...actualIdentities].sort()).toEqual([...expectedIdentities].sort());
    expect(finalCounts).toEqual(testCase.expected_final_counts);
    expect(effects).toHaveLength(testCase.logical_load.expected_unique_events);
    expect(testCase.logical_load.expected_unique_events).toBe(
      testCase.logical_load.baseline_unique_events * testCase.logical_load.load_multiple,
    );
    assertObservedEffects(testCase, effects);
    observations.push({
      case_id: testCase.case_id,
      phases,
      final_counts: finalCounts,
      actual_effect_log: effects,
    });
  });

  it('permits a different global contract order while preserving each contract order', () => {
    const testCase = requireCase('cross-contract-id-collision-2x');
    const reordered = [...backlogContracts]
      .reverse()
      .flatMap((contract) => testCase.expected_effects_by_contract[contract] ?? []);
    assertObservedEffects(testCase, reordered);
  });

  it('rejects a lost effect', () => {
    const testCase = requireCase('cross-contract-id-collision-2x');
    expect(() => assertObservedEffects(testCase, expectedEffects(testCase).slice(1))).toThrow();
  });

  it('rejects a duplicate substituted for another effect even when the count is unchanged', () => {
    const testCase = requireCase('cross-contract-id-collision-2x');
    const full = expectedEffects(testCase);
    const first = requireFirst(full);
    expect(() =>
      assertObservedEffects(
        testCase,
        full.map((effect, index) => (index === 1 ? first : effect)),
      ),
    ).toThrow();
  });

  it('rejects wrong payloads with unchanged identity and count', () => {
    const testCase = requireCase('cross-contract-id-collision-2x');
    const changed = expectedEffects(testCase).map((effect, index) =>
      index === 0 ? { ...effect, payload: 'synthetic:wrong-payload' } : effect,
    );
    expect(() => assertObservedEffects(testCase, changed)).toThrow();
  });

  it('rejects wrong per-contract ordering', () => {
    const testCase = requireCase('ordered-backlog-2x');
    expect(() =>
      assertObservedEffects(testCase, [...expectedEffects(testCase)].reverse()),
    ).toThrow();
  });

  it('rejects ID-only cross-contract deduplication', () => {
    const testCase = requireCase('cross-contract-id-collision-2x');
    const seenIds = new Set<string>();
    const collapsed = expectedEffects(testCase).filter((effect) => {
      if (seenIds.has(effect.id)) return false;
      seenIds.add(effect.id);
      return true;
    });
    expect(collapsed).toHaveLength(2);
    expect(() => assertObservedEffects(testCase, collapsed)).toThrow();
  });

  it('rejects a retry that rewrites the original effect application time', () => {
    const testCase = requireCase('same-contract-id-retry');
    const changed = expectedEffects(testCase).map((effect) => ({
      ...effect,
      appliedAtMs: effect.appliedAtMs + 1,
    }));
    expect(() => assertObservedEffects(testCase, changed)).toThrow();
  });

  it('rejects a nonsynthetic effect marker', () => {
    const testCase = requireCase('same-contract-id-retry');
    const changed = expectedEffects(testCase).map((effect) => ({
      ...effect,
      synthetic: false,
    })) as unknown as readonly BacklogEffect[];
    expect(() => assertObservedEffects(testCase, changed)).toThrow();
  });

  it('rejects a spurious effect for an empty backlog without treating empty as a stress proof', () => {
    const empty = requireCase('empty-backlog');
    const spurious = expectedEffects(requireCase('same-contract-id-retry'));
    expect(() => assertObservedEffects(empty, spurious)).toThrow();
  });
});
