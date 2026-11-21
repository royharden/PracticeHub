/**
 * Records the config key the real helper returns for one payer and provider
 * pair. The result is not a booking decision.
 */

import * as config from './config-registry.js';
import { TenancyInvariantError } from './tenancy.js';

export interface AcceptancePolicyKeyObservedV1 {
  readonly status: 'observed';
  readonly key: string;
}

export interface AcceptancePolicyKeyRefusedV1 {
  readonly status: 'refused';
  readonly code: 'invalid-policy-key';
}

export type AcceptancePolicyKeyObservationV1 =
  | AcceptancePolicyKeyObservedV1
  | AcceptancePolicyKeyRefusedV1;

export interface AcceptancePolicyKeyRequestV1 {
  readonly payerId: unknown;
  readonly providerId: unknown;
}

function refused(): AcceptancePolicyKeyRefusedV1 {
  return Object.freeze({ status: 'refused', code: 'invalid-policy-key' });
}

export function observeAcceptancePolicyKey(
  input: AcceptancePolicyKeyRequestV1,
): AcceptancePolicyKeyObservationV1 {
  let payerId: string;
  let providerId: string;
  try {
    if (typeof input.payerId !== 'string' || typeof input.providerId !== 'string') {
      return refused();
    }
    payerId = input.payerId;
    providerId = input.providerId;
  } catch {
    return refused();
  }
  try {
    return Object.freeze({
      status: 'observed',
      key: config.acceptancePolicyKey(payerId, providerId),
    });
  } catch (error) {
    if (error instanceof TenancyInvariantError) {
      return refused();
    }
    throw error;
  }
}
