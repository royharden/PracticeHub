import { defineCommandHandler } from '@practicehub/platform-core';

import { TELEHEALTH_CAPABILITY_ID, TelehealthError, type TelehealthVisit } from '../types.js';
import type { GatedMediaInput, GatedTelehealthActions } from '../visit-workflow.js';

/**
 * Gated tail of a mid-visit location reconfirmation (repair-1 Q1): resuming
 * standard care on a fresh permitted decision plus the clinician's
 * continuation receipt. The protective half — pausing restricted activity,
 * appending the WP-011 fact and re-running the decision — is the ungated
 * `VisitWorkflow.reportLocationChange`, reachable with no grant at all.
 */
export interface ReconfirmLocationCommandInput {
  readonly actions: GatedTelehealthActions;
  readonly resume: GatedMediaInput & {
    readonly clinicianContinuationRef: string;
    readonly patientAgreementRef: string;
  };
}

export const resumeAfterLocationReconfirmationCommand = defineCommandHandler<
  ReconfirmLocationCommandInput,
  Promise<TelehealthVisit>
>({
  capabilityId: TELEHEALTH_CAPABILITY_ID,
  minimumState: 'simulated',
  handle: (context, input) =>
    context.tenantId !== input.resume.tenantId
      ? Promise.reject(
          new TelehealthError(
            'EVIDENCE_REJECTED',
            'capability context tenant does not match the visit tenant',
          ),
        )
      : input.actions.resumeAfterLocationChange(input.resume),
});
