/**
 * Records the canonical key for a capability scope.
 * An unknown dimension or a bad value is refused before that call.
 * The result is not a changed grant.
 */

import * as capability from './capability.js';

const scopeValuePattern = /^[a-z0-9][a-z0-9-]{0,63}$/;

export interface CapabilityScopeKeyObservedV1 {
  readonly status: 'observed';
  readonly key: string;
}

export interface CapabilityScopeKeyRefusedV1 {
  readonly status: 'refused';
  readonly code: 'invalid-scope';
}

export type CapabilityScopeKeyObservationV1 =
  | CapabilityScopeKeyObservedV1
  | CapabilityScopeKeyRefusedV1;

function refused(): CapabilityScopeKeyRefusedV1 {
  return Object.freeze({ status: 'refused', code: 'invalid-scope' });
}

function scopeIsKnown(scope: Readonly<Record<string, unknown>>): boolean {
  if (typeof scope !== 'object' || scope === null || Array.isArray(scope)) return false;
  const allowed = capability.initialCapabilityDimensions as readonly string[];
  const keys = Object.keys(scope);
  for (let index = 0; index < keys.length; index += 1) {
    if (!Object.hasOwn(keys, index)) return false;
    const key = keys[index];
    if (key === undefined || !Object.hasOwn(scope, key) || !allowed.includes(key)) return false;
    const value = scope[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !scopeValuePattern.test(value)) return false;
  }
  return true;
}

export function observeCapabilityScopeKey(
  scope: Readonly<Record<string, unknown>>,
): CapabilityScopeKeyObservationV1 {
  if (!scopeIsKnown(scope)) return refused();
  const key = capability.canonicalScopeKey(scope as capability.CapabilityScope);
  return Object.freeze({ status: 'observed', key });
}
