import {
  assessScheduledDrillWindow,
  type ScheduledDrillWindowAssessment,
} from './assess-scheduled-window.js';
import type { ExpectedDrillSlotWindow } from './expected-slots.js';
import type { DrillRegistry } from './registry.js';
import type { DrillDefinition, DrillRun } from './types.js';

export type RegisteredDrillWindowAssessment =
  | (ScheduledDrillWindowAssessment & { readonly definitions: readonly DrillDefinition[] })
  | {
      readonly status: 'registry-refused';
      readonly blocked: true;
      readonly reason: 'DRILL_REGISTRY_SNAPSHOT_FAILED';
    };

/** Pure assessment of one complete registry snapshot; no scheduler or release effect. */
export function assessRegisteredDrillWindow(
  registry: DrillRegistry,
  window: ExpectedDrillSlotWindow,
  runs: readonly DrillRun[],
): RegisteredDrillWindowAssessment {
  let definitions: readonly DrillDefinition[];
  try {
    // Capture once, then retain only copied scalar definition fields. Registry
    // registration and downstream producers own their existing validation policy.
    const snapshot = registry.all();
    definitions = Object.freeze(
      snapshot.map((row) =>
        Object.freeze({
          contractId: row.contractId,
          drillId: row.drillId,
          kind: row.kind,
          cadenceMs: row.cadenceMs,
          synthetic: row.synthetic,
        }),
      ),
    );
  } catch {
    return { status: 'registry-refused', blocked: true, reason: 'DRILL_REGISTRY_SNAPSHOT_FAILED' };
  }
  return { ...assessScheduledDrillWindow(definitions, window, runs), definitions };
}
