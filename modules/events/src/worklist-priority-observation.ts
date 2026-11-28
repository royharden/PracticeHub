/**
 * Observes the order the real worklist sort returns.
 * An unknown SLA state is refused before that call.
 * This does not build entries from timers.
 * FWD: building those entries from live timers.
 */

import * as worklist from './worklist.js';

const knownSlaStates = ['breached', 'escalated', 'approaching', 'none'] as const;

export type WorklistPriorityObservation =
  | { readonly status: 'observed'; readonly entries: readonly worklist.WorklistEntry[] }
  | { readonly status: 'refused'; readonly code: 'invalid-priority' };

const refused: { readonly status: 'refused'; readonly code: 'invalid-priority' } = Object.freeze({
  status: 'refused',
  code: 'invalid-priority',
});

function isKnownSlaState(value: unknown): value is worklist.WorklistSlaState {
  return typeof value === 'string' && (knownSlaStates as readonly string[]).includes(value);
}

function isEntry(value: unknown): value is worklist.WorklistEntry {
  if (typeof value !== 'object' || value === null) return false;
  return isKnownSlaState((value as { readonly slaState?: unknown }).slaState);
}

export function observeWorklistPriority(entries: unknown): WorklistPriorityObservation {
  if (!Array.isArray(entries) || entries.some((entry) => !isEntry(entry))) {
    return refused;
  }
  return Object.freeze({
    status: 'observed',
    entries: worklist.prioritizeWorklist(entries),
  });
}
