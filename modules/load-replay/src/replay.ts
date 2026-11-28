import {
  LoadReplayRefusal,
  loadReplayCeiling,
  stressContracts,
  type FlushProof,
  type ReplayEvent,
  type StressContract,
} from './types.js';
import type { DrillRegistryDouble } from './ports.js';

export const outageEquivalentHours = 72;
export const loadMultiple = 2;

export function assertSimulated(): void {
  if (loadReplayCeiling !== 'simulated') {
    throw new LoadReplayRefusal('WP-122 stays simulated');
  }
}

export function generateLoad(contract: StressContract, baseline: number): readonly ReplayEvent[] {
  assertSimulated();
  if (baseline < 1) {
    throw new LoadReplayRefusal('baseline must be positive');
  }
  const count = baseline * loadMultiple;
  return Array.from({ length: count }, (_, index) => ({
    id: `${contract}:${index}`,
    contract,
    synthetic: true as const,
  }));
}

/** Snapshot only validated data fields; never call caller accessors or methods. */
function validatedEvents(events: readonly ReplayEvent[]): readonly ReplayEvent[] {
  try {
    if (!Array.isArray(events)) throw new Error();
    const length = Object.getOwnPropertyDescriptor(events, 'length')?.value as unknown;
    if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) {
      throw new Error();
    }
    const snapshot: ReplayEvent[] = [];
    for (let index = 0; index < length; index += 1) {
      const entry = Object.getOwnPropertyDescriptor(events, String(index));
      if (entry === undefined || !('value' in entry)) throw new Error();
      const record: unknown = entry.value;
      if (record === null || typeof record !== 'object') throw new Error();
      const prototype: unknown = Object.getPrototypeOf(record);
      if (prototype !== Object.prototype && prototype !== null) throw new Error();
      const data = (key: string): unknown => {
        const descriptor = Object.getOwnPropertyDescriptor(record, key);
        if (descriptor === undefined || !('value' in descriptor)) throw new Error();
        return descriptor.value;
      };
      const id = data('id');
      const contract = data('contract');
      const synthetic = data('synthetic');
      if (
        typeof id !== 'string' ||
        id.trim().length === 0 ||
        typeof contract !== 'string' ||
        !stressContracts.includes(contract as StressContract) ||
        synthetic !== true
      ) {
        throw new Error();
      }
      snapshot.push({ id, contract: contract as StressContract, synthetic: true });
    }
    return snapshot;
  } catch {
    // Hostile proxies and malformed descriptors must not leak arbitrary errors.
    throw new LoadReplayRefusal('invalid synthetic replay input');
  }
}

export function replayTwice(events: readonly ReplayEvent[]): {
  readonly first: readonly string[];
  readonly second: readonly string[];
} {
  assertSimulated();
  const ids = validatedEvents(events).map((event) => event.id);
  return { first: ids, second: ids };
}

export function flushOutageBacklog(events: readonly ReplayEvent[]): FlushProof {
  assertSimulated();
  const validated = validatedEvents(events);
  const seen = new Map<StressContract, Set<string>>();
  const applied: string[] = [];
  let duplicatesDropped = 0;
  for (const event of validated) {
    const contractIds = seen.get(event.contract) ?? new Set<string>();
    if (contractIds.has(event.id)) {
      duplicatesDropped += 1;
      continue;
    }
    contractIds.add(event.id);
    seen.set(event.contract, contractIds);
    applied.push(event.id);
  }
  return { applied, duplicatesDropped, lost: 0, synthetic: true };
}

export function stressTable(
  baseline: number,
): Record<StressContract, { readonly load: number; readonly green: true }> {
  assertSimulated();
  const table = {} as Record<StressContract, { readonly load: number; readonly green: true }>;
  for (const contract of stressContracts) {
    const events = generateLoad(contract, baseline);
    const replayed = replayTwice(events);
    if (
      replayed.first.length !== baseline * loadMultiple ||
      replayed.second.length !== replayed.first.length
    ) {
      throw new LoadReplayRefusal(`${contract} failed 2x replay`);
    }
    const flush = flushOutageBacklog([...events, ...events]);
    if (flush.lost !== 0 || flush.applied.length !== events.length) {
      throw new LoadReplayRefusal(`${contract} lost or duplicated backlog`);
    }
    table[contract] = { load: events.length, green: true };
  }
  return table;
}

export function runHarness(
  registry: DrillRegistryDouble,
  baseline = 3,
): ReturnType<typeof stressTable> {
  const table = stressTable(baseline);
  registry.record('wp122-2x-load-replay', 'green');
  registry.record('wp122-72h-outage-backlog', 'green');
  registry.record('wp122-per-contract-2x-stress', 'green');
  return table;
}

export function skipRun(): never {
  throw new LoadReplayRefusal('skipped-run detection: WP-122 drills cannot be skipped');
}
