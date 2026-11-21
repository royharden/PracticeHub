/**
 * Records the ordered parameter list the real outbox helper builds.
 * The result does not insert a row.
 */
import type { EventEnvelope, PhiClass } from '@practicehub/contracts';

import { outboxInsertParams } from './spine.js';

const classifications: readonly PhiClass[] = [
  'none',
  'demographic',
  'PHI',
  'PHI-restricted',
  'secret',
];
const isoInstantPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;

export interface OutboxInsertParamsObserved {
  readonly status: 'observed';
  readonly values: readonly unknown[];
}

export interface OutboxInsertParamsRefused {
  readonly status: 'refused';
  readonly code: 'invalid-outbox';
}

export type OutboxInsertParamsObservation =
  | OutboxInsertParamsObserved
  | OutboxInsertParamsRefused;

function refused(): OutboxInsertParamsRefused {
  return Object.freeze({ status: 'refused', code: 'invalid-outbox' });
}

function isClassification(value: unknown): value is PhiClass {
  return typeof value === 'string' && (classifications as readonly string[]).includes(value);
}

function isInstant(value: unknown): boolean {
  return typeof value === 'string' && isoInstantPattern.test(value);
}

function isNonEmpty(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0;
}

export function observeOutboxInsertParams<TPayload>(
  envelope: EventEnvelope<TPayload>,
): OutboxInsertParamsObservation {
  try {
    if (envelope.synthetic !== true) return refused();
    if (!isClassification(envelope.dataClassification)) return refused();
    if (!isInstant(envelope.occurredAt)) return refused();
    if (!isInstant(envelope.recordedAt)) return refused();
    if (envelope.effectiveAt !== undefined && !isInstant(envelope.effectiveAt)) {
      return refused();
    }
    const version = envelope.aggregate.version;
    if (typeof version !== 'number' || version < 1) return refused();
    if (!isNonEmpty(envelope.eventId)) return refused();
    if (!isNonEmpty(envelope.type)) return refused();
    if (!isNonEmpty(envelope.source.module)) return refused();
    if (!isNonEmpty(envelope.idempotencyKey)) return refused();
    if (!isNonEmpty(envelope.tenantId)) return refused();
    return Object.freeze({
      status: 'observed',
      values: Object.freeze(outboxInsertParams(envelope)),
    });
  } catch {
    return refused();
  }
}
