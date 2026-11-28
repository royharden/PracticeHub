import {
  buildExpectedDrillSlots,
  type ExpectedDrillSlot,
  type ExpectedDrillSlotWindow,
} from './expected-slots.js';
import { assessDrillWindow, type DrillWindowAssessment } from './window-completeness.js';
import type { DrillDefinition, DrillRun } from './types.js';

export type ScheduledDrillWindowAssessment =
  | {
      readonly status: 'assessed';
      readonly blocked: boolean;
      readonly expectedSlots: readonly ExpectedDrillSlot[];
      readonly completeness: DrillWindowAssessment;
    }
  | {
      readonly status: 'generation-refused';
      readonly blocked: true;
      readonly reason: 'EXPECTED_SLOT_GENERATION_FAILED';
    }
  | {
      readonly status: 'assessment-refused';
      readonly blocked: true;
      readonly reason: 'WINDOW_ASSESSMENT_FAILED';
    };

/**
 * Compose the existing provisional anchored [start,end) slot policy and actual
 * run completeness assessment. No clock, scheduler adoption or release effect.
 * Producer approval remains separate. A producer repair requires rebinding the
 * exact source tuple and reconciling these composition cases before integration.
 */
export function assessScheduledDrillWindow(
  definitions: readonly DrillDefinition[],
  window: ExpectedDrillSlotWindow,
  runs: readonly DrillRun[],
): ScheduledDrillWindowAssessment {
  let expectedSlots: readonly ExpectedDrillSlot[];
  try {
    expectedSlots = buildExpectedDrillSlots(definitions, window);
  } catch {
    // Known validation and unexpected errors both refuse without partial slots
    // or unbounded exception text. Do not continue to a permitting assessment.
    return {
      status: 'generation-refused',
      blocked: true,
      reason: 'EXPECTED_SLOT_GENERATION_FAILED',
    };
  }
  try {
    const completeness = assessDrillWindow(expectedSlots, runs);
    return { status: 'assessed', blocked: completeness.blocked, expectedSlots, completeness };
  } catch {
    // Defensive containment if a future producer version throws unexpectedly.
    return { status: 'assessment-refused', blocked: true, reason: 'WINDOW_ASSESSMENT_FAILED' };
  }
}
