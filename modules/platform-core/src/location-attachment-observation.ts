/**
 * Records when a location belongs to a legal entity.
 * The result does not store a location.
 */
import {
  assertLocationBelongsTo,
  type LegalEntity,
  type LegalEntityType,
  type Location,
  type LocationKind,
} from './tenancy.js';

const entityTypes: readonly LegalEntityType[] = ['PC', 'PLLC', 'LLC', 'MSO', 'other'];
const locationKinds: readonly LocationKind[] = ['physical', 'virtual'];
const idPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const statePattern = /^[A-Z]{2}$/;

export interface LocationAttachmentObserved {
  readonly status: 'observed';
  readonly attached: true;
}

export interface LocationAttachmentRefused {
  readonly status: 'refused';
  readonly code: 'invalid-attachment';
}

export type LocationAttachmentObservation =
  | LocationAttachmentObserved
  | LocationAttachmentRefused;

function refused(): LocationAttachmentRefused {
  return Object.freeze({ status: 'refused', code: 'invalid-attachment' });
}

function isName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isEntityType(value: unknown): value is LegalEntityType {
  return typeof value === 'string' && (entityTypes as readonly string[]).includes(value);
}

function isKind(value: unknown): value is LocationKind {
  return typeof value === 'string' && (locationKinds as readonly string[]).includes(value);
}

function isStateCode(value: unknown): boolean {
  return typeof value === 'string' && statePattern.test(value);
}

function isId(value: unknown): boolean {
  return typeof value === 'string' && idPattern.test(value);
}

export function observeLocationAttachment(
  location: Location,
  entity: LegalEntity,
): LocationAttachmentObservation {
  try {
    if (location.synthetic !== true || entity.synthetic !== true) return refused();
    if (!isName(location.name) || !isName(entity.name)) return refused();
    if (!isEntityType(entity.entityType)) return refused();
    if (!isKind(location.kind)) return refused();
    if (!isStateCode(location.stateCode)) return refused();
    if (!isId(location.locationId)) return refused();
    if (!isId(location.legalEntityId) || !isId(entity.legalEntityId)) return refused();
    if (!isId(location.tenantId) || !isId(entity.tenantId)) return refused();
    assertLocationBelongsTo(location, entity);
    return Object.freeze({ status: 'observed', attached: true });
  } catch {
    return refused();
  }
}
