import { defineCommandHandler } from '@practicehub/platform-core';

import {
  TELEHEALTH_CAPABILITY_ID,
  TelehealthError,
  type EmergencyGuidanceRecord,
  type TelehealthVisit,
} from '../types.js';
import type { VisitWorkflow } from '../visit-workflow.js';

/**
 * Command-bus entry for a clinician invoking the emergency-safety carve-out
 * (repair-1 Q1 condition 2). It adds NO capability-only behaviour: it calls
 * the identical ungated `VisitWorkflow.invokeEmergencyGuidance`, which stays
 * the protective path. A denial of this command under a lowered or absent
 * grant never blocks that ungated method.
 */
export interface InvokeEmergencyGuidanceCommandInput {
  readonly workflow: VisitWorkflow;
  readonly tenantId: string;
  readonly visitId: string;
  readonly guidance: Parameters<VisitWorkflow['invokeEmergencyGuidance']>[2];
}

export const invokeEmergencyGuidanceCommand = defineCommandHandler<
  InvokeEmergencyGuidanceCommandInput,
  Promise<{ visit: TelehealthVisit; guidance: EmergencyGuidanceRecord }>
>({
  capabilityId: TELEHEALTH_CAPABILITY_ID,
  minimumState: 'simulated',
  handle: (context, input) =>
    context.tenantId !== input.tenantId
      ? Promise.reject(
          new TelehealthError(
            'EVIDENCE_REJECTED',
            'capability context tenant does not match the visit tenant',
          ),
        )
      : input.workflow.invokeEmergencyGuidance(input.tenantId, input.visitId, input.guidance),
});
