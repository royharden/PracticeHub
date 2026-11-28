/**
 * Records the worklist entry the real builder returns for one synthetic item.
 * The result is not a sorted worklist.
 */

import { slaTimerStates, slaTimerTypes } from './sla.js';
import type { SlaTimer } from './sla.js';
import {
  workItemOrigins,
  workItemPriorities,
  workItemRisks,
  workItemStatuses,
} from './workitem.js';
import type { WorkItem } from './workitem.js';
import { toWorklistEntry } from './worklist.js';
import type { WorklistEntry } from './worklist.js';

export interface WorklistEntryObserved {
  readonly status: 'observed';
  readonly entry: WorklistEntry;
}

export interface WorklistEntryRefused {
  readonly status: 'refused';
  readonly code: 'invalid-entry';
}

export type WorklistEntryObservation = WorklistEntryObserved | WorklistEntryRefused;

const isoInstantPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

function refused(): WorklistEntryRefused {
  return Object.freeze({ status: 'refused', code: 'invalid-entry' });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isListed<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value);
}

function isIsoInstant(value: unknown): value is string {
  return (
    typeof value === 'string' && isoInstantPattern.test(value) && !Number.isNaN(Date.parse(value))
  );
}

function isSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function parseNullableString(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value === 'string') return value;
  return undefined;
}

function parseNullableInstant(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (isIsoInstant(value)) return value;
  return undefined;
}

function parseWatchers(value: unknown): readonly string[] | null {
  if (!Array.isArray(value)) return null;
  const watchers: string[] = [];
  for (const watcher of value) {
    if (typeof watcher !== 'string') return null;
    watchers.push(watcher);
  }
  return watchers;
}

function parseItem(value: unknown): WorkItem | null {
  if (!isRecord(value)) return null;
  const workItemId = value['workItemId'];
  const origin = value['origin'];
  const subjectRef = parseNullableString(value['subjectRef']);
  const purpose = value['purpose'];
  const risk = value['risk'];
  const serviceTier = value['serviceTier'];
  const slaPolicyId = parseNullableString(value['slaPolicyId']);
  const policyVersion = value['policyVersion'];
  const hasSla = value['hasSla'];
  const status = value['status'];
  const priority = value['priority'];
  const ownerRef = parseNullableString(value['ownerRef']);
  const poolId = parseNullableString(value['poolId']);
  const watchers = parseWatchers(value['watchers']);
  const escalated = value['escalated'];
  const openedAt = value['openedAt'];
  const responseDueAt = parseNullableInstant(value['responseDueAt']);
  const firstOwnedAt = parseNullableInstant(value['firstOwnedAt']);
  const lastEventSeq = value['lastEventSeq'];
  if (typeof workItemId !== 'string') return null;
  if (!isListed(origin, workItemOrigins)) return null;
  if (subjectRef === undefined || typeof purpose !== 'string' || !isListed(risk, workItemRisks))
    return null;
  if (typeof serviceTier !== 'string' || slaPolicyId === undefined) return null;
  if (!(policyVersion === null || isSafeInteger(policyVersion))) return null;
  if (typeof hasSla !== 'boolean' || !isListed(status, workItemStatuses)) return null;
  if (!isListed(priority, workItemPriorities) || ownerRef === undefined || poolId === undefined)
    return null;
  if (watchers === null || typeof escalated !== 'boolean' || !isIsoInstant(openedAt)) return null;
  if (responseDueAt === undefined || firstOwnedAt === undefined || !isSafeInteger(lastEventSeq))
    return null;
  const item: WorkItem = {
    workItemId,
    origin,
    subjectRef,
    purpose,
    risk,
    serviceTier,
    slaPolicyId,
    policyVersion,
    hasSla,
    status,
    priority,
    ownerRef,
    poolId,
    watchers,
    escalated,
    openedAt,
    responseDueAt,
    firstOwnedAt,
    lastEventSeq,
  };
  return item;
}

function parseTimer(value: unknown): SlaTimer | null {
  if (!isRecord(value)) return null;
  const timerType = value['timerType'];
  const state = value['state'];
  const startedAt = value['startedAt'];
  const dueAt = value['dueAt'];
  const pausedTotalSeconds = value['pausedTotalSeconds'];
  if (!isListed(timerType, slaTimerTypes) || !isListed(state, slaTimerStates)) return null;
  if (!isIsoInstant(startedAt) || !isIsoInstant(dueAt)) return null;
  if (!isSafeInteger(pausedTotalSeconds) || pausedTotalSeconds < 0) return null;
  const timer: SlaTimer = { timerType, startedAt, dueAt, pausedTotalSeconds, state };
  return timer;
}

function parseTimers(value: unknown): readonly SlaTimer[] | null {
  if (!Array.isArray(value)) return null;
  const timers: SlaTimer[] = [];
  for (const item of value) {
    const timer = parseTimer(item);
    if (timer === null) return null;
    timers.push(timer);
  }
  return timers;
}

/** Refuse a bad timer or instant before toWorklistEntry. The caller supplies now. */
export function observeWorklistEntry(input: unknown): WorklistEntryObservation {
  if (!isRecord(input)) return refused();
  const now = input['now'];
  if (!isIsoInstant(now)) return refused();
  const item = parseItem(input['item']);
  if (item === null) return refused();
  const timers = parseTimers(input['timers']);
  if (timers === null) return refused();
  const entry = toWorklistEntry(item, timers, now);
  return Object.freeze({ status: 'observed', entry: Object.freeze(entry) });
}
