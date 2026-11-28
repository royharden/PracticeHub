/**
 * Records the work-item events for one escalation firing.
 * An unknown action or a bad id is refused before that call.
 * The result is not a written row.
 */

import { escalationActions } from './sla.js';
import type { WorkItemEvent } from './workitem.js';
import * as store from './workitem-store.js';

const workItemIdPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const targetPattern = /^[a-z0-9][a-z0-9:._/-]{0,199}$/;
const isoUtcInstant = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export interface EscalationStepInput {
  readonly stepIndex: number;
  readonly action: string;
  readonly target: string;
}

export interface EscalationEventsInput {
  readonly workItemId: string;
  readonly baseSeq: number;
  readonly occurredAt: string;
  readonly steps: readonly EscalationStepInput[];
}

export interface EscalationEventsObservedV1 {
  readonly status: 'observed';
  readonly events: readonly WorkItemEvent[];
}

export interface EscalationEventsRefusedV1 {
  readonly status: 'refused';
  readonly code: 'invalid-escalation';
}

export type EscalationEventsObservationV1 =
  | EscalationEventsObservedV1
  | EscalationEventsRefusedV1;

function refused(): EscalationEventsRefusedV1 {
  return Object.freeze({ status: 'refused', code: 'invalid-escalation' });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isIsoUtc(value: unknown): value is string {
  if (typeof value !== 'string' || !isoUtcInstant.test(value)) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  // Date.parse normalizes nonexistent dates, so validate the calendar fields first.
  return daysInMonth !== undefined && day >= 1 && day <= daysInMonth &&
    !Number.isNaN(Date.parse(value));
}

function isWorkItemId(value: unknown): value is string {
  return typeof value === 'string' && workItemIdPattern.test(value);
}

function isTarget(value: unknown): value is string {
  return typeof value === 'string' && targetPattern.test(value);
}

function isKnownAction(value: unknown): value is string {
  return typeof value === 'string' && (escalationActions as readonly string[]).includes(value);
}

function stepsAreKnown(steps: readonly unknown[]): boolean {
  if (!Array.isArray(steps)) return false;
  for (let index = 0; index < steps.length; index += 1) {
    if (!Object.hasOwn(steps, index)) return false;
    const step = steps[index];
    if (!isRecord(step)) return false;
    if (!Object.hasOwn(step, 'stepIndex') || !isNonNegativeInteger(step['stepIndex'])) return false;
    if (!Object.hasOwn(step, 'action') || !isKnownAction(step['action'])) return false;
    if (!Object.hasOwn(step, 'target') || !isTarget(step['target'])) return false;
  }
  return true;
}

export function observeEscalationEvents(
  input: EscalationEventsInput,
): EscalationEventsObservationV1 {
  if (!isRecord(input)) return refused();
  if (
    !Object.hasOwn(input, 'workItemId') ||
    !Object.hasOwn(input, 'baseSeq') ||
    !Object.hasOwn(input, 'occurredAt') ||
    !Object.hasOwn(input, 'steps')
  ) {
    return refused();
  }
  if (!isWorkItemId(input.workItemId) || !isNonNegativeInteger(input.baseSeq)) return refused();
  if (!isIsoUtc(input.occurredAt) || !stepsAreKnown(input.steps)) return refused();
  return Object.freeze({
    status: 'observed',
    events: store.escalationEvents(
      input as Parameters<typeof store.escalationEvents>[0],
    ),
  });
}
