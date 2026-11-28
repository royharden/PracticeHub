/**
 * Records the events the real holding-reply helper would append.
 * The result is not an appended log and not an ownership change.
 */

import { holdingReplyEvents } from './workitem.js';
import type { WorkItemEvent } from './workitem.js';

export interface HoldingReplyObserved {
  readonly status: 'observed';
  readonly events: readonly WorkItemEvent[];
}

export interface HoldingReplyRefused {
  readonly status: 'refused';
  readonly code: 'invalid-holding-reply';
}

export type HoldingReplyObservation = HoldingReplyObserved | HoldingReplyRefused;

const isoInstantPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

function refused(): HoldingReplyRefused {
  return Object.freeze({ status: 'refused', code: 'invalid-holding-reply' });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isIsoInstant(value: unknown): value is string {
  return (
    typeof value === 'string' && isoInstantPattern.test(value) && !Number.isNaN(Date.parse(value))
  );
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isPresentString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Refuse before holdingReplyEvents. This does not append events or set an owner. */
export function observeHoldingReply(input: unknown): HoldingReplyObservation {
  if (!isRecord(input)) return refused();
  const workItemId = input['workItemId'];
  const baseSeq = input['baseSeq'];
  const occurredAt = input['occurredAt'];
  const actorRef = input['actorRef'];
  const resolutionDueAt = input['resolutionDueAt'];
  if (!isPresentString(workItemId) || !isPresentString(actorRef)) return refused();
  if (!isNonNegativeInteger(baseSeq)) return refused();
  if (!isIsoInstant(occurredAt) || !isIsoInstant(resolutionDueAt)) return refused();
  return Object.freeze({
    status: 'observed',
    events: holdingReplyEvents({ workItemId, baseSeq, occurredAt, actorRef, resolutionDueAt }),
  });
}
