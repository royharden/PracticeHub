/**
 * Records when the real tenancy checker accepts a legal entity.
 * The result attaches no location.
 */

import {
  assertLegalEntityWellFormed,
  type LegalEntity,
  type LegalEntityType,
} from './tenancy.js';

const entityTypes: readonly LegalEntityType[] = ['PC', 'PLLC', 'LLC', 'MSO', 'other'];
const refPattern = /^[a-z0-9][a-z0-9:._/-]{0,199}$/;

export interface LegalEntityObserved {
  readonly status: 'observed';
  readonly wellFormed: true;
  readonly cpomDeclared: boolean;
}

export interface LegalEntityRefused {
  readonly status: 'refused';
  readonly code: 'invalid-entity';
}

export type LegalEntityObservation = LegalEntityObserved | LegalEntityRefused;

function refused(): LegalEntityRefused {
  return Object.freeze({ status: 'refused', code: 'invalid-entity' });
}

function isEntityType(value: unknown): value is LegalEntityType {
  return typeof value === 'string' && (entityTypes as readonly string[]).includes(value);
}

export function observeLegalEntity(entity: LegalEntity): LegalEntityObservation {
  try {
    if (entity.synthetic !== true) return refused();
    if (typeof entity.name !== 'string' || entity.name.length === 0) return refused();
    if (!isEntityType(entity.entityType)) return refused();
    const ratificationRef = entity.counselRatificationRef;
    if (ratificationRef !== undefined && !refPattern.test(ratificationRef)) return refused();
    assertLegalEntityWellFormed(entity);
    return Object.freeze({
      status: 'observed',
      wellFormed: true,
      cpomDeclared: entity.cpomState !== undefined,
    });
  } catch {
    return refused();
  }
}
