import { defineCommandHandler } from '@practicehub/platform-core';

import { TELEHEALTH_CAPABILITY_ID, TelehealthError } from '../types.js';
import type { VisitWorkflow } from '../visit-workflow.js';

/**
 * Command-bus entry for an operator-triggered media reconciliation (repair-1
 * Q1 condition 2). It adds NO capability-only behaviour: it calls the
 * identical ungated `VisitWorkflow.reconcileMedia`, which restart recovery
 * uses directly and which can never create or join a session.
 */
export interface ReconcileMediaSessionCommandInput {
  readonly workflow: VisitWorkflow;
  readonly tenantId: string;
  readonly visitId: string;
  readonly actorRef: string;
}

export const reconcileMediaSessionCommand = defineCommandHandler<
  ReconcileMediaSessionCommandInput,
  ReturnType<VisitWorkflow['reconcileMedia']>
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
      : input.workflow.reconcileMedia(input.tenantId, input.visitId, input.actorRef),
});
