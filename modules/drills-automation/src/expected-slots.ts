import { DrillError, type DrillDefinition, type DrillKind } from './types.js';

export interface ExpectedDrillSlot {
  readonly drillId: string;
  readonly kind: DrillKind;
  readonly scheduledAt: string;
}

export interface ExpectedDrillSlotWindow {
  readonly anchorMs: number;
  readonly startMs: number;
  readonly endMs: number;
  readonly maxSlots: number;
}

const kinds: readonly DrillKind[] = ['failover', 'restore', 'kill-switch', 'degraded'];
const maxDateMs = 8_640_000_000_000_000;

function assertEpoch(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new DrillError('slot timestamps must be nonnegative safe integers', 'slot-window');
  }
  if (value > maxDateMs) {
    throw new DrillError('slot timestamp exceeds the UTC date range', 'slot-overflow');
  }
}

/**
 * Provisional anchored schedule: anchor + n*cadence, n >= 0, in [start,end).
 * This does not change DrillScheduler's last-observed policy or admit a release.
 */
export function buildExpectedDrillSlots(
  definitions: readonly DrillDefinition[],
  window: ExpectedDrillSlotWindow,
): readonly ExpectedDrillSlot[] {
  if (window === null || typeof window !== 'object') {
    throw new DrillError('an explicit slot window is required', 'slot-window');
  }
  const { anchorMs, startMs, endMs, maxSlots } = window;
  assertEpoch(anchorMs);
  assertEpoch(startMs);
  assertEpoch(endMs);
  if (startMs >= endMs) {
    throw new DrillError('slot window must be nonempty and increasing', 'slot-window');
  }
  if (!Number.isSafeInteger(maxSlots) || maxSlots < 1 || maxSlots > 1_000) {
    throw new DrillError('maxSlots must be an integer from 1 through 1000', 'slot-limit');
  }
  if (!Array.isArray(definitions)) {
    throw new DrillError('drill definitions must be an array', 'slot-definition');
  }

  const seenIds = new Set<string>();
  const validated: Array<{
    readonly drillId: string;
    readonly kind: DrillKind;
    readonly cadence: bigint;
  }> = [];
  // Validate every definition even when this window has no due slots.
  for (const definition of definitions) {
    if (definition === null || typeof definition !== 'object') {
      throw new DrillError('invalid drill definition', 'slot-definition');
    }
    const { contractId, drillId, kind, cadenceMs, synthetic } = definition;
    if (
      contractId !== 'drill-registry/v1' ||
      typeof drillId !== 'string' ||
      drillId.trim().length === 0 ||
      !kinds.includes(kind) ||
      !Number.isSafeInteger(cadenceMs) ||
      cadenceMs <= 0 ||
      synthetic !== true
    ) {
      throw new DrillError('invalid drill definition', 'slot-definition');
    }
    if (seenIds.has(drillId)) {
      throw new DrillError('duplicate drill identity', 'slot-duplicate-id');
    }
    seenIds.add(drillId);
    validated.push({ drillId, kind, cadence: BigInt(cadenceMs) });
  }

  const anchor = BigInt(anchorMs);
  const start = BigInt(startMs);
  const end = BigInt(endMs);
  const plans: Array<{
    readonly drillId: string;
    readonly kind: DrillKind;
    readonly cadence: bigint;
    readonly first: bigint;
    readonly count: number;
  }> = [];
  let total = 0n;
  for (const definition of validated) {
    if (end - 1n < anchor) continue;
    const firstIndex =
      start <= anchor ? 0n : (start - anchor + definition.cadence - 1n) / definition.cadence;
    const lastIndex = (end - 1n - anchor) / definition.cadence;
    if (lastIndex < firstIndex) continue;
    const count = lastIndex - firstIndex + 1n;
    const first = anchor + firstIndex * definition.cadence;
    const last = anchor + lastIndex * definition.cadence;
    if (first < start || last >= end || last > BigInt(maxDateMs)) {
      throw new DrillError(
        'slot arithmetic exceeds the declared date/window bounds',
        'slot-overflow',
      );
    }
    total += count;
    if (total > BigInt(maxSlots)) {
      throw new DrillError('complete slot window exceeds maxSlots', 'slot-capacity');
    }
    plans.push({ ...definition, first, count: Number(count) });
  }

  // No enumeration or date formatting occurs until all bounds/counts pass.
  const ordered: Array<{ readonly at: bigint; readonly slot: ExpectedDrillSlot }> = [];
  for (const plan of plans) {
    for (let index = 0; index < plan.count; index += 1) {
      const at = plan.first + BigInt(index) * plan.cadence;
      ordered.push({
        at,
        slot: Object.freeze({
          drillId: plan.drillId,
          kind: plan.kind,
          scheduledAt: new Date(Number(at)).toISOString(),
        }),
      });
    }
  }
  ordered.sort((left, right) => {
    if (left.at < right.at) return -1;
    if (left.at > right.at) return 1;
    if (left.slot.drillId < right.slot.drillId) return -1;
    if (left.slot.drillId > right.slot.drillId) return 1;
    return 0;
  });
  return Object.freeze(ordered.map(({ slot }) => slot));
}
