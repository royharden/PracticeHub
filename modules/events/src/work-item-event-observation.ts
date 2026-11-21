/**
 * Records the projection the real one-event helper returns.
 * The result is not a whole log.
 */

import { SlaError } from './sla.js';
import * as workitem from './workitem.js';

export interface WorkItemEventObservedV1 {
  readonly status: 'observed';
  readonly item: workitem.WorkItem;
}

export interface WorkItemEventRefusedV1 {
  readonly status: 'refused';
  readonly code: 'invalid-event';
}

export type WorkItemEventObservationV1 = WorkItemEventObservedV1 | WorkItemEventRefusedV1;

function refused(): WorkItemEventRefusedV1 {
  return Object.freeze({ status: 'refused', code: 'invalid-event' });
}

export function observeWorkItemEvent(
  item: workitem.WorkItem,
  event: workitem.WorkItemEvent,
): WorkItemEventObservationV1 {
  try {
    const next = workitem.applyWorkItemEvent(item, event);
    return Object.freeze({ status: 'observed', item: next });
  } catch (error) {
    if (error instanceof SlaError) {
      return refused();
    }
    throw error;
  }
}
