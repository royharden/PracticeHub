/**
 * Records the audit input the real publish helper returns for one SLA policy
 * version. The result is not a stored policy row.
 */

import * as sla from './sla.js';

const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ACTOR = /^[a-z0-9][a-z0-9:._/-]{0,199}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export interface SlaPolicyPublishObservedV1 {
  readonly status: 'observed';
  readonly configRef: string;
  readonly stream: sla.SlaPolicyAuditInput['stream'];
  readonly action: sla.SlaPolicyAuditInput['action'];
  readonly tenantId: string;
  readonly actorRef: string;
  readonly occurredAt: string;
  readonly resolutionTargetMinutes: number | null;
}

export interface SlaPolicyPublishRefusedV1 {
  readonly status: 'refused';
  readonly code: 'invalid-publish';
}

export type SlaPolicyPublishObservationV1 =
  | SlaPolicyPublishObservedV1
  | SlaPolicyPublishRefusedV1;

export interface SlaPolicyPublishRequestV1 {
  readonly tenantId: unknown;
  readonly actorRef: unknown;
  readonly occurredAt: unknown;
  readonly policy: unknown;
}

function refused(): SlaPolicyPublishRefusedV1 {
  return Object.freeze({ status: 'refused', code: 'invalid-publish' });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isHoursMode(value: unknown): value is sla.SlaHoursMode {
  return value === 'business' || value === 'after_hours';
}

function isVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1;
}

export function observeSlaPolicyPublish(
  input: SlaPolicyPublishRequestV1,
): SlaPolicyPublishObservationV1 {
  let tenantId: string;
  let actorRef: string;
  let occurredAt: string;
  let policy: sla.SlaPolicy;
  try {
    const candidate = input.policy;
    if (
      typeof input.tenantId !== 'string' ||
      !ID.test(input.tenantId) ||
      typeof input.actorRef !== 'string' ||
      !ACTOR.test(input.actorRef) ||
      typeof input.occurredAt !== 'string' ||
      !isRecord(candidate) ||
      typeof candidate.policyId !== 'string' ||
      !ID.test(candidate.policyId) ||
      !isVersion(candidate.version) ||
      !isHoursMode(candidate.hoursMode) ||
      typeof candidate.effectiveOn !== 'string' ||
      !DAY.test(candidate.effectiveOn)
    ) {
      return refused();
    }
    tenantId = input.tenantId;
    actorRef = input.actorRef;
    occurredAt = input.occurredAt;
    policy = candidate as unknown as sla.SlaPolicy;
  } catch {
    return refused();
  }
  try {
    const published = sla.publishSlaPolicyVersion({ tenantId, policy, actorRef, occurredAt });
    const audit = published.auditInput;
    return Object.freeze({
      status: 'observed',
      configRef: audit.detail.config_ref,
      stream: audit.stream,
      action: audit.action,
      tenantId: audit.tenantId,
      actorRef: audit.actorRef,
      occurredAt: audit.occurredAt,
      resolutionTargetMinutes: published.policy.resolutionTargetMinutes,
    });
  } catch (error) {
    if (error instanceof sla.SlaError) {
      return refused();
    }
    throw error;
  }
}
