import type { DrillDefinition, DrillKind } from './types.js';
import { DrillError } from './types.js';

const KINDS: readonly DrillKind[] = ['failover', 'restore', 'kill-switch', 'degraded'];

export class DrillRegistry {
  private readonly rows = new Map<string, DrillDefinition>();

  public register(definition: DrillDefinition): void {
    if (definition === null || typeof definition !== 'object' || Array.isArray(definition)) {
      throw new DrillError('definition must be an object', 'definition');
    }
    let snapshot: DrillDefinition;
    try {
      snapshot = { ...definition };
    } catch {
      throw new DrillError('definition could not be copied', 'definition');
    }
    if (snapshot.contractId !== 'drill-registry/v1') {
      throw new DrillError('unsupported drill contract', 'contract');
    }
    if (
      typeof snapshot.drillId !== 'string' ||
      snapshot.drillId.length === 0 ||
      snapshot.drillId.trim() !== snapshot.drillId
    ) {
      throw new DrillError('invalid drill id', 'drill-id');
    }
    if (!KINDS.includes(snapshot.kind)) {
      throw new DrillError('unknown drill kind', 'unknown-kind');
    }
    if (!Number.isSafeInteger(snapshot.cadenceMs) || snapshot.cadenceMs <= 0) {
      throw new DrillError('cadence must be a positive safe integer', 'cadence');
    }
    if (snapshot.synthetic !== true) {
      throw new DrillError('drills must be synthetic', 'synthetic');
    }
    this.rows.set(snapshot.drillId, Object.freeze(snapshot));
  }

  public require(drillId: string): DrillDefinition {
    const found = this.rows.get(drillId);
    if (found === undefined) {
      throw new DrillError('unknown drill', 'unknown-drill');
    }
    return found;
  }

  public all(): readonly DrillDefinition[] {
    return [...this.rows.values()];
  }

  public kindsCovered(): readonly DrillKind[] {
    return KINDS.filter((kind) => [...this.rows.values()].some((row) => row.kind === kind));
  }
}
