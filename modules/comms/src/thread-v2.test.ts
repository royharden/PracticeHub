import { describe, expect, it } from 'vitest';

import {
  assertPatientSpecificSendable,
  severRecycledEndpoint,
  type ThreadV2,
} from './thread-v2.js';

const thread = (): ThreadV2 => ({
  tenantId: 'northwind-synthetic',
  threadId: 'thread-1',
  personRef: 'person-1',
  workItemId: 'work-1',
  channel: 'sms',
  purpose: 'treatment',
  ownerRef: null,
  escalated: false,
  status: 'open',
  messages: [],
  resolutionDisposition: null,
  resolutionEvidenceRef: null,
  endpointRef: 'phone:1',
  identityPosture: 'matched',
  subjectRef: 'person-1',
  actorRef: 'person-1',
  proxyAuthorityRef: null,
  owningAddressRef: 'number:1',
  authorityEpoch: 1,
  historyCompleteness: 'complete',
  historyEvidenceRef: null,
});

describe('thread API v2 projection', () => {
  it('REQ-COMM-013 AC3 / REQ-COMM-037 EX2: severs recycled-number continuity and requires reverification', () => {
    const severed = severRecycledEndpoint(thread(), 'evidence:carrier-reassignment');
    expect(severed).toMatchObject({
      personRef: null,
      subjectRef: null,
      identityPosture: 'reverification-required',
      authorityEpoch: 2,
    });
    expect(() => assertPatientSpecificSendable(severed)).toThrow(/verified endpoint/);
    expect(() => severRecycledEndpoint(thread(), ' ')).toThrow(/evidenceRef/);
  });

  it('labels incomplete imported history with evidence before a patient-specific send', () => {
    expect(() =>
      assertPatientSpecificSendable({ ...thread(), historyCompleteness: 'partial' }),
    ).toThrow(/history/);
    expect(() =>
      assertPatientSpecificSendable({
        ...thread(),
        historyCompleteness: 'partial',
        historyEvidenceRef: 'import:gap-1',
      }),
    ).not.toThrow();
  });
});
