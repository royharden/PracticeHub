import type { Thread } from './thread.js';
import type { HistoryCompleteness, IdentityPosture, ThreadChannel } from './v2-contract.js';

export type { HistoryCompleteness, IdentityPosture, ThreadChannel } from './v2-contract.js';

/**
 * Thread API v2 projection (WP-044). Additive over v1: a v1 row loads with its
 * meaning unchanged. Inbound routing lives in inbound-routing.ts and the safe
 * after-hours templates in template-policy.ts.
 */
export interface ThreadV2 extends Omit<Thread, 'channel'> {
  readonly channel: ThreadChannel;
  readonly endpointRef: string;
  readonly identityPosture: IdentityPosture;
  readonly subjectRef: string | null;
  readonly actorRef: string | null;
  readonly proxyAuthorityRef: string | null;
  readonly owningAddressRef: string;
  readonly authorityEpoch: number;
  readonly historyCompleteness: HistoryCompleteness;
  readonly historyEvidenceRef: string | null;
}

/**
 * A recycled-number signal severs continuity: identity is cleared, the
 * authority epoch advances, and the thread needs independent reverification
 * before any patient-specific send (REQ-COMM-013 AC3, REQ-COMM-037 EX2).
 */
export function severRecycledEndpoint(thread: ThreadV2, evidenceRef: string): ThreadV2 {
  if (evidenceRef.trim() === '') throw new Error('evidenceRef is required');
  return {
    ...thread,
    personRef: null,
    subjectRef: null,
    actorRef: null,
    proxyAuthorityRef: null,
    identityPosture: 'reverification-required',
    authorityEpoch: thread.authorityEpoch + 1,
  };
}

export function assertPatientSpecificSendable(thread: ThreadV2): void {
  if (thread.personRef === null || thread.identityPosture !== 'matched') {
    throw new Error('patient-specific send requires a currently verified endpoint match');
  }
  if (thread.historyCompleteness !== 'complete' && thread.historyEvidenceRef === null) {
    throw new Error('partial history must carry evidence');
  }
}
