/**
 * Records the audit input the real publish helper returns for one on-call
 * rotation. The result is not a stored rotation row.
 */

import * as oncall from './oncall.js';

const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ACTOR = /^[a-z0-9][a-z0-9:._/-]{0,199}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export interface OnCallRotationPublishObservedV1 {
  readonly status: 'observed';
  readonly configRef: string;
  readonly stream: oncall.OnCallRotationAuditInput['stream'];
  readonly action: oncall.OnCallRotationAuditInput['action'];
  readonly tenantId: string;
  readonly actorRef: string;
  readonly occurredAt: string;
}

export interface OnCallRotationPublishRefusedV1 {
  readonly status: 'refused';
  readonly code: 'invalid-publish';
}

export type OnCallRotationPublishObservationV1 =
  | OnCallRotationPublishObservedV1
  | OnCallRotationPublishRefusedV1;

export interface OnCallRotationPublishRequestV1 {
  readonly tenantId: unknown;
  readonly actorRef: unknown;
  readonly occurredAt: unknown;
  readonly rotation: unknown;
}

function refused(): OnCallRotationPublishRefusedV1 {
  return Object.freeze({ status: 'refused', code: 'invalid-publish' });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function observeOnCallRotationPublish(
  input: OnCallRotationPublishRequestV1,
): OnCallRotationPublishObservationV1 {
  let tenantId: string;
  let actorRef: string;
  let occurredAt: string;
  let rotation: oncall.OnCallRotation;
  try {
    const candidate = input.rotation;
    if (
      typeof input.tenantId !== 'string' ||
      !ID.test(input.tenantId) ||
      typeof input.actorRef !== 'string' ||
      !ACTOR.test(input.actorRef) ||
      typeof input.occurredAt !== 'string' ||
      !isRecord(candidate) ||
      typeof candidate.effectiveOn !== 'string' ||
      !DAY.test(candidate.effectiveOn)
    ) {
      return refused();
    }
    tenantId = input.tenantId;
    actorRef = input.actorRef;
    occurredAt = input.occurredAt;
    rotation = candidate as unknown as oncall.OnCallRotation;
  } catch {
    return refused();
  }
  try {
    const published = oncall.publishOnCallRotationVersion({
      tenantId,
      rotation,
      actorRef,
      occurredAt,
    });
    const audit = published.auditInput;
    return Object.freeze({
      status: 'observed',
      configRef: audit.detail.config_ref,
      stream: audit.stream,
      action: audit.action,
      tenantId: audit.tenantId,
      actorRef: audit.actorRef,
      occurredAt: audit.occurredAt,
    });
  } catch (error) {
    if (error instanceof oncall.OnCallError) {
      return refused();
    }
    throw error;
  }
}
