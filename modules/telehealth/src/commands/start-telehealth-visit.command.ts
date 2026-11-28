import { defineCommandHandler } from '@practicehub/platform-core';

import { TELEHEALTH_CAPABILITY_ID, TelehealthError, type TelehealthVisit } from '../types.js';
import type { GatedMediaInput, GatedTelehealthActions } from '../visit-workflow.js';

/**
 * Gated media entry points (assignment ruling 9 / repair-1 Q1): every path
 * that creates or joins a RAIL-006 session or resumes standard care moves
 * under `telehealth.media-session` at `simulated`. The capability check runs
 * in `defineCommandHandler` BEFORE the handler body; the decision gate
 * (licensure/location/consent/policy) runs again inside the action.
 */
export interface StartTelehealthVisitCommandInput {
  readonly actions: GatedTelehealthActions;
  readonly start: GatedMediaInput & { readonly patientAgreementRef: string };
}

export interface RejoinTelehealthVideoCommandInput {
  readonly actions: GatedTelehealthActions;
  readonly rejoin: GatedMediaInput & {
    readonly patientAgreementRef: string;
    readonly bothPartiesAvailableRef: string;
  };
}

export interface ResumeTelehealthOnPhoneCommandInput {
  readonly actions: GatedTelehealthActions;
  readonly resume: Parameters<GatedTelehealthActions['resumeOnPhone']>[0];
}

const tenantMismatch = (contextTenant: string, inputTenant: string): Promise<never> =>
  Promise.reject(
    new TelehealthError(
      'EVIDENCE_REJECTED',
      `capability context tenant ${contextTenant} does not match command tenant ${inputTenant}`,
    ),
  );

export const startTelehealthVisitCommand = defineCommandHandler<
  StartTelehealthVisitCommandInput,
  Promise<TelehealthVisit>
>({
  capabilityId: TELEHEALTH_CAPABILITY_ID,
  minimumState: 'simulated',
  handle: (context, input) =>
    context.tenantId !== input.start.tenantId
      ? tenantMismatch(context.tenantId, input.start.tenantId)
      : input.actions.startVideo(input.start),
});

export const rejoinTelehealthVideoCommand = defineCommandHandler<
  RejoinTelehealthVideoCommandInput,
  Promise<TelehealthVisit>
>({
  capabilityId: TELEHEALTH_CAPABILITY_ID,
  minimumState: 'simulated',
  handle: (context, input) =>
    context.tenantId !== input.rejoin.tenantId
      ? tenantMismatch(context.tenantId, input.rejoin.tenantId)
      : input.actions.rejoinVideo(input.rejoin),
});

export const resumeTelehealthOnPhoneCommand = defineCommandHandler<
  ResumeTelehealthOnPhoneCommandInput,
  Promise<TelehealthVisit>
>({
  capabilityId: TELEHEALTH_CAPABILITY_ID,
  minimumState: 'simulated',
  handle: (context, input) =>
    context.tenantId !== input.resume.tenantId
      ? tenantMismatch(context.tenantId, input.resume.tenantId)
      : input.actions.resumeOnPhone(input.resume),
});
