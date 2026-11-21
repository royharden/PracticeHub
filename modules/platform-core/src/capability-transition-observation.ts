/**
 * Records which capability-state steps the real adjacency helper allows.
 * The result does not change a grant.
 */

import {
  capabilityStates,
  isLegalCapabilityTransition,
  type CapabilityState,
} from './capability.js';

export interface CapabilityTransitionObserved {
  readonly status: 'observed';
  readonly legal: boolean;
}

export interface CapabilityTransitionRefused {
  readonly status: 'refused';
  readonly code: 'invalid-transition';
}

export type CapabilityTransitionObservation =
  | CapabilityTransitionObserved
  | CapabilityTransitionRefused;

function refused(): CapabilityTransitionRefused {
  return Object.freeze({ status: 'refused', code: 'invalid-transition' });
}

function isState(value: unknown): value is CapabilityState {
  return typeof value === 'string' && (capabilityStates as readonly string[]).includes(value);
}

export function observeCapabilityTransition(
  from: CapabilityState,
  to: CapabilityState,
): CapabilityTransitionObservation {
  if (!isState(from) || !isState(to)) return refused();
  return Object.freeze({
    status: 'observed',
    legal: isLegalCapabilityTransition(from, to),
  });
}
