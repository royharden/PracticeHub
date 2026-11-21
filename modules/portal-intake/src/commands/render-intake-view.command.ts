import { defineCommandHandler } from '@practicehub/platform-core';

import { renderAccessibleIntakeView } from '../accessible-intake-view.js';
import type { PortalViewRequestV1 } from '../accessibility-types.js';
import type { TrustedPortalAuthorizationAdapter } from '../proxy-intake-view.js';

export interface RenderIntakeViewCommandInput {
  readonly trustedAuthorization: TrustedPortalAuthorizationAdapter;
  readonly request: PortalViewRequestV1;
}

export const renderIntakeViewCommand = defineCommandHandler({
  capabilityId: 'portal.intake',
  minimumState: 'simulated',
  handle: async (_context, input: RenderIntakeViewCommandInput) => {
    const state = await renderAccessibleIntakeView(input.trustedAuthorization, input.request);
    if (input.request.authorization.actor.kind === 'proxy') {
      return { ...state, fields: state.fields.filter((field) => field.visible) };
    }
    return state;
  },
});
