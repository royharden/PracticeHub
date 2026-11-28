import type { BacklogEffect, BacklogEvent } from './types.js';

export const drillRegistryDoubleVersion = 'wp120-drill-registry-double/v1' as const;

export interface DrillRegistryDouble {
  readonly interfaceVersion: typeof drillRegistryDoubleVersion;
  record(drillId: string, outcome: 'green' | 'blocked'): void;
}

export const replayEffectPortVersion = 'wp122-synthetic-effect/v1' as const;

/** Implementations must reuse the same effect for a retried contract/id. */
export interface ReplayEffectPort {
  readonly interfaceVersion: typeof replayEffectPortVersion;
  apply(event: BacklogEvent, virtualNowMs: number): BacklogEffect;
}
