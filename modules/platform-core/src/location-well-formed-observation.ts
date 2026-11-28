/**
 * Records when the real location shape check accepts a location.
 * The result does not store a location.
 */
import {
  assertLocationWellFormed,
  type Location,
  type LocationKind,
} from './tenancy.js';

const locationKinds: readonly LocationKind[] = ['physical', 'virtual'];

export interface LocationWellFormedObserved {
  readonly status: 'observed';
  readonly wellFormed: true;
}

export interface LocationWellFormedRefused {
  readonly status: 'refused';
  readonly code: 'invalid-location';
}

export type LocationWellFormedObservation =
  | LocationWellFormedObserved
  | LocationWellFormedRefused;

function refused(): LocationWellFormedRefused {
  return Object.freeze({ status: 'refused', code: 'invalid-location' });
}

function isName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isKind(value: unknown): value is LocationKind {
  return typeof value === 'string' && (locationKinds as readonly string[]).includes(value);
}

export function observeLocationWellFormed(location: Location): LocationWellFormedObservation {
  try {
    if (location.synthetic !== true) return refused();
    if (!isName(location.name)) return refused();
    if (!isKind(location.kind)) return refused();
    assertLocationWellFormed(location);
    return Object.freeze({ status: 'observed', wellFormed: true });
  } catch {
    return refused();
  }
}
