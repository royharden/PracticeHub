import { DrillRegistry } from './registry.js';
import { DrillScheduler } from './scheduler.js';
import type { DrillDefinition, DrillKind } from './types.js';
import { Wp028RailDouble } from './wp028-rail-double.js';
import { Wp033InjectDouble } from './wp033-inject-double.js';

export type CadenceDueObservation =
  | { readonly status: 'observed'; readonly dueIds: readonly string[] }
  | { readonly status: 'refused'; readonly code: 'invalid-due' };

const refused = { status: 'refused', code: 'invalid-due' } as const;

interface ParsedDue {
  readonly definitions: readonly DrillDefinition[];
  readonly nowMs: number;
  readonly lastInstants: ReadonlyMap<string, number>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isKind(value: unknown): value is DrillKind {
  return (
    value === 'failover' || value === 'restore' || value === 'kill-switch' || value === 'degraded'
  );
}

function isDrillId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

function parseDefinitions(value: unknown): readonly DrillDefinition[] | null {
  if (!Array.isArray(value)) return null;
  const seen = new Set<string>();
  const definitions: DrillDefinition[] = [];
  for (const item of value) {
    if (!isRecord(item)) return null;
    const drillId = item['drillId'];
    const kind = item['kind'];
    const cadenceMs = item['cadenceMs'];
    if (!isDrillId(drillId) || seen.has(drillId)) return null;
    if (!isKind(kind) || !isPositiveSafeInteger(cadenceMs)) return null;
    if (item['contractId'] !== 'drill-registry/v1' || item['synthetic'] !== true) return null;
    seen.add(drillId);
    definitions.push({
      contractId: 'drill-registry/v1',
      drillId,
      kind,
      cadenceMs,
      synthetic: true,
    });
  }
  return definitions;
}

function parseLastInstants(value: unknown): ReadonlyMap<string, number> | null {
  if (value === undefined || value === null) return new Map();
  const pairs: (readonly [unknown, unknown])[] = [];
  if (value instanceof Map) {
    for (const entry of value.entries()) {
      pairs.push([entry[0], entry[1]]);
    }
  } else if (isRecord(value)) {
    for (const [key, instant] of Object.entries(value)) {
      pairs.push([key, instant]);
    }
  } else {
    return null;
  }
  const last = new Map<string, number>();
  for (const [key, instant] of pairs) {
    if (typeof key !== 'string' || !isNonNegativeSafeInteger(instant)) return null;
    last.set(key, instant);
  }
  return last;
}

function parseDue(input: unknown): ParsedDue | null {
  if (!isRecord(input)) return null;
  const nowMs = input['nowMs'];
  if (!isNonNegativeSafeInteger(nowMs)) return null;
  const definitions = parseDefinitions(input['definitions']);
  const lastInstants = parseLastInstants(input['lastInstants']);
  if (definitions === null || lastInstants === null) return null;
  return { definitions, nowMs, lastInstants };
}

/** Report due drill ids from DrillScheduler.due. This does not skip, run, or release. */
export function observeCadenceDue(input: unknown): CadenceDueObservation {
  const parsed = parseDue(input);
  if (parsed === null) return refused;
  const registry = new DrillRegistry();
  for (const definition of parsed.definitions) {
    registry.register(definition);
  }
  const scheduler = new DrillScheduler(registry, new Wp028RailDouble(), new Wp033InjectDouble());
  return { status: 'observed', dueIds: [...scheduler.due(parsed.nowMs, parsed.lastInstants)] };
}
