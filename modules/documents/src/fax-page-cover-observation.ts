/**
 * Records when proposed fax groups cover every received page exactly once.
 * An unknown attribute name is refused before that call.
 * The result is not a confirmed route.
 */

import { DocumentError, observableAttributeNames } from './document.js';
import * as fax from './fax-routing.js';

export interface FaxPageCoverObservedV1 {
  readonly status: 'observed';
  readonly covered: true;
}

export interface FaxPageCoverRefusedV1 {
  readonly status: 'refused';
  readonly code: 'invalid-page-cover';
}

export type FaxPageCoverObservationV1 = FaxPageCoverObservedV1 | FaxPageCoverRefusedV1;

interface FaxPageGroupInput {
  readonly groupId: string;
  readonly pages: readonly number[];
  readonly documentType: string;
  readonly confidence: number;
  readonly identityEvidence: {
    readonly facts: Readonly<Record<string, string>>;
    readonly observedAttributeNames: readonly unknown[];
    readonly evidenceRef: string;
  };
}

function refused(): FaxPageCoverRefusedV1 {
  return Object.freeze({ status: 'refused', code: 'invalid-page-cover' });
}

function everyKnown(values: readonly unknown[], allowed: readonly string[]): boolean {
  if (!Array.isArray(values)) return false;
  for (let index = 0; index < values.length; index += 1) {
    if (!Object.hasOwn(values, index)) return false;
    const value = values[index];
    if (typeof value !== 'string' || !allowed.includes(value)) return false;
  }
  return true;
}

function namesAreKnown(groups: readonly FaxPageGroupInput[]): boolean {
  if (!Array.isArray(groups)) return false;
  const allowed = observableAttributeNames as readonly string[];
  for (let index = 0; index < groups.length; index += 1) {
    if (!Object.hasOwn(groups, index)) return false;
    const group = groups[index];
    if (group === undefined) return false;
    if (!everyKnown(group.identityEvidence.observedAttributeNames, allowed)) return false;
  }
  return true;
}

export function observeFaxPageCover(
  groups: readonly FaxPageGroupInput[],
  pageCount: number,
): FaxPageCoverObservationV1 {
  if (!namesAreKnown(groups)) return refused();
  try {
    fax.assertExactPageCover(groups as readonly fax.ProposedFaxPageGroup[], pageCount);
    return Object.freeze({ status: 'observed', covered: true });
  } catch (error) {
    if (error instanceof DocumentError) return refused();
    throw error;
  }
}
