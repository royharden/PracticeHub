import {
  assessRegisteredDrillWindow,
  type RegisteredDrillWindowAssessment,
} from './assess-registered-window.js';
import type { ExpectedDrillSlotWindow } from './expected-slots.js';
import { releaseBlocked } from './release-gate.js';
import type { DrillRegistry } from './registry.js';
import type { DrillRun } from './types.js';

type ReportedAssessment = Exclude<
  RegisteredDrillWindowAssessment,
  { readonly status: 'registry-refused' }
>;

export type RegisteredWindowReleaseObservation =
  | {
      readonly label: 'registry-refused';
      readonly assessment: Extract<
        RegisteredDrillWindowAssessment,
        { readonly status: 'registry-refused' }
      >;
    }
  | {
      readonly label: 'observed' | 'disagreement';
      readonly assessment: ReportedAssessment;
      readonly releaseBlocked: boolean;
    };

/**
 * Report one registered-window assessment and the supplied-run predicate.
 * The two facts stay side by side. This does not permit a release.
 */
export function observeRegisteredWindowRelease(
  registry: DrillRegistry,
  window: ExpectedDrillSlotWindow,
  runs: readonly DrillRun[],
): RegisteredWindowReleaseObservation {
  const assessment = assessRegisteredDrillWindow(registry, window, runs);
  if (assessment.status === 'registry-refused') {
    return { label: 'registry-refused', assessment };
  }
  const runsBlockRelease = releaseBlocked(runs);
  const label = assessment.blocked && !runsBlockRelease ? 'disagreement' : 'observed';
  return { label, assessment, releaseBlocked: runsBlockRelease };
}
