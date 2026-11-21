/**
 * Records the owner and status the real work-item fold produces.
 * The result is not a stored claim.
 */

import {
  foldWorkItem,
  type WorkItem,
  type WorkItemEvent,
  type WorkItemOpen,
} from './workitem.js';

export interface WorkItemFoldObserved {
  readonly status: 'observed';
  readonly item: WorkItem;
}

export interface WorkItemFoldRefused {
  readonly status: 'refused';
  readonly code: 'invalid-work-item';
}

export type WorkItemFoldObservation = WorkItemFoldObserved | WorkItemFoldRefused;

function refused(): WorkItemFoldRefused {
  return Object.freeze({ status: 'refused', code: 'invalid-work-item' });
}

function frozenItem(item: WorkItem): WorkItem {
  return Object.freeze({
    ...item,
    watchers: Object.freeze([...item.watchers]),
  });
}

export function observeWorkItemFold(
  open: WorkItemOpen,
  events: readonly WorkItemEvent[],
): WorkItemFoldObservation {
  try {
    return Object.freeze({ status: 'observed', item: frozenItem(foldWorkItem(open, events)) });
  } catch {
    return refused();
  }
}
