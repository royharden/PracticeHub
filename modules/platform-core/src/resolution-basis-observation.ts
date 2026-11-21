/**
 * Records the patient state the real helper selects for one jurisdiction
 * basis. The result is not a resolved rule pack.
 */

import * as jurisdiction from './jurisdiction.js';
import { TenancyInvariantError } from './tenancy.js';

const STATE = /^[A-Z]{2}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export interface ResolutionBasisObservedV1 {
  readonly status: 'observed';
  readonly providerState: string | null;
  readonly patientState: string | null;
}

export interface ResolutionBasisRefusedV1 {
  readonly status: 'refused';
  readonly code: 'invalid-basis';
}

export type ResolutionBasisObservationV1 =
  | ResolutionBasisObservedV1
  | ResolutionBasisRefusedV1;

export interface ResolutionBasisRequestV1 {
  readonly providerState: unknown;
  readonly facts: unknown;
}

function refused(): ResolutionBasisRefusedV1 {
  return Object.freeze({ status: 'refused', code: 'invalid-basis' });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isProviderState(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && STATE.test(value));
}

function factsPassLocalGate(value: unknown): value is readonly Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    return false;
  }
  return value.every((fact) => {
    if (!isRecord(fact)) {
      return false;
    }
    return (
      typeof fact.source === 'string' &&
      fact.source.length > 0 &&
      typeof fact.capturedAt === 'string' &&
      INSTANT.test(fact.capturedAt)
    );
  });
}

export function observeResolutionBasis(
  input: ResolutionBasisRequestV1,
): ResolutionBasisObservationV1 {
  let providerState: string | null;
  let facts: readonly jurisdiction.LocationFact[];
  try {
    if (!isProviderState(input.providerState) || !factsPassLocalGate(input.facts)) {
      return refused();
    }
    providerState = input.providerState;
    facts = input.facts as unknown as readonly jurisdiction.LocationFact[];
  } catch {
    return refused();
  }
  try {
    const basis = jurisdiction.resolutionBasisFromFacts(providerState, facts);
    return Object.freeze({
      status: 'observed',
      providerState: basis.providerState,
      patientState: basis.patientState,
    });
  } catch (error) {
    if (error instanceof TenancyInvariantError) {
      return refused();
    }
    throw error;
  }
}
