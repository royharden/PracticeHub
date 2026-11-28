import { skippedFinding } from './skipped-run.js';
import type { DrillDefinition, DrillRun } from './types.js';

export type SkippedRunObservation =
  | { readonly status: 'observed'; readonly run: DrillRun }
  | { readonly status: 'refused'; readonly code: 'invalid-skip' };

const refused = { status: 'refused', code: 'invalid-skip' } as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isBlank(value: string): boolean {
  return value.trim().length === 0;
}

/** Observe the producer skipped-run shape. This does not schedule or release. */
export function observeSkippedRun(
  definition: unknown,
  scheduledAt: unknown,
): SkippedRunObservation {
  if (!isRecord(definition) || typeof scheduledAt !== 'string' || isBlank(scheduledAt))
    return refused;
  const drillId = definition['drillId'];
  if (typeof drillId !== 'string' || isBlank(drillId)) return refused;
  if (definition['contractId'] !== 'drill-registry/v1' || definition['synthetic'] !== true)
    return refused;
  return {
    status: 'observed',
    run: skippedFinding(definition as unknown as DrillDefinition, scheduledAt),
  };
}
