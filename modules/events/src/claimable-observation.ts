/**
 * Records whether one work item may be claimed.
 * The result is the real precondition only. It is not a claim.
 */

import {
  isClaimable,
  workItemStatuses,
  type WorkItem,
  type WorkItemStatus,
} from './workitem.js';

export interface ClaimableObserved {
  readonly status: 'observed';
  readonly claimable: boolean;
}

export interface ClaimableRefused {
  readonly status: 'refused';
  readonly code: 'invalid-claimable';
}

export type ClaimableObservation = ClaimableObserved | ClaimableRefused;

function refused(): ClaimableRefused {
  return Object.freeze({ status: 'refused', code: 'invalid-claimable' });
}

function isStatus(value: unknown): value is WorkItemStatus {
  return typeof value === 'string' && (workItemStatuses as readonly string[]).includes(value);
}

export function observeClaimable(item: WorkItem): ClaimableObservation {
  let status: unknown;
  let ownerRef: unknown;
  try {
    status = item.status;
    ownerRef = item.ownerRef;
  } catch {
    return refused();
  }
  if (!isStatus(status) || (ownerRef !== null && typeof ownerRef !== 'string')) return refused();
  try {
    return Object.freeze({ status: 'observed', claimable: isClaimable(item) });
  } catch {
    return refused();
  }
}
