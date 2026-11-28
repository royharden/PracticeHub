import type { ConsentStateRow } from '@practicehub/consent';
import { describe, expect, it } from 'vitest';

import { preflightAttempt, type PreflightDeps, type PreflightInput } from './preflight.js';
import { AFTER_HOURS_ROUTINE_ACK, sha256Hex } from './template-policy.js';
import type { ThreadV2 } from './thread-v2.js';
import type {
  ApprovedTemplate,
  PreflightFacts,
  RailEligibility,
  SendIntent,
  SendWindowDecision,
  SuppressionDecision,
} from './v2-contract.js';

const tenantId = 'northwind-synthetic';
const openWindow: SendWindowDecision = {
  state: 'open',
  localHour: 10,
  localMinute: 0,
  nextOpenAt: null,
  policyVersion: 'quiet-hours-v1:[08:00,21:00)',
};
const clear: SuppressionDecision = { suppressed: false, directiveIds: [], kinds: [] };

function deps(
  window: SendWindowDecision = openWindow,
  suppression: SuppressionDecision = clear,
): PreflightDeps & { readonly windowCalls: string[] } {
  const windowCalls: string[] = [];
  return {
    windowCalls,
    evaluateSendWindow: (input) => {
      windowCalls.push(input.timeZone);
      return window;
    },
    evaluateSuppression: () => suppression,
  };
}

const thread: ThreadV2 = {
  tenantId,
  threadId: 'thread-william-001',
  personRef: 'person-william-001',
  workItemId: 'work-william-001',
  channel: 'sms',
  purpose: 'treatment',
  ownerRef: 'guide-1',
  escalated: false,
  status: 'open',
  messages: [],
  resolutionDisposition: null,
  resolutionEvidenceRef: null,
  endpointRef: 'synthetic-phone:william',
  identityPosture: 'matched',
  subjectRef: 'person-william-001',
  actorRef: 'person-william-001',
  proxyAuthorityRef: null,
  owningAddressRef: 'synthetic-number:northwind-main',
  authorityEpoch: 1,
  historyCompleteness: 'complete',
  historyEvidenceRef: null,
};

const intent: SendIntent = {
  tenantId,
  threadId: thread.threadId,
  messageId: 'message-1',
  intentSeq: 1,
  idempotencyKey: 'intent-1',
  personRef: 'person-william-001',
  endpointRef: 'synthetic-phone:william',
  channel: 'sms',
  purpose: 'treatment',
  urgency: 'routine',
  payloadRef: 'payload:1',
  templateRef: 'template:lab-ready',
  templateVersion: 'v1',
  owningAddressRef: 'synthetic-number:northwind-main',
  authorityEpoch: 1,
  requestedAt: '2026-09-12T14:00:00Z',
  expiresAt: null,
};

const withContent = (base: ApprovedTemplate, content: string): ApprovedTemplate => ({
  ...base,
  content,
  contentSha256: sha256Hex(content),
});

const labReadyContent =
  'Hi {{firstName}}, your care team has an update. Sign in to the portal to read it.';
const template: ApprovedTemplate = {
  templateRef: 'template:lab-ready',
  version: 'v1',
  state: 'approved',
  channels: ['sms'],
  purposes: ['treatment'],
  content: labReadyContent,
  contentSha256: sha256Hex(labReadyContent),
  mergeFields: [{ name: 'firstName', class: 'identifying' }],
  approvedBy: ['compliance-privacy-officer', 'practice-manager'],
  approvedAt: '2026-09-01T00:00:00Z',
  synthetic: true,
};

const consentState: ConsentStateRow = {
  tenantId,
  personRef: 'person-william-001',
  scopeKey: 'communication|channel=sms|purpose=treatment',
  scopeType: 'communication',
  channel: 'sms',
  purpose: 'treatment',
  currentState: 'opted_in',
  effectiveAt: '2026-09-01T00:00:00Z',
  lastEventId: 'consent-1',
  quietHoursTz: 'America/New_York',
  jurisdiction: 'virtual',
  synthetic: true,
};

function rail(overrides: Partial<RailEligibility> = {}): RailEligibility {
  return {
    railId: 'RAIL-003',
    baaCovered: true,
    campaign: {
      state: 'registered',
      registryVersion: 'synthetic-10dlc-registry-v1',
      campaignRef: 'campaign:care-updates',
      purposes: ['treatment', 'operations'],
    },
    sendAuthoritativeAddressRefs: ['synthetic-number:northwind-main'],
    health: 'healthy',
    upstreamRef: 'upstream:a',
    ...overrides,
  };
}

function facts(overrides: Partial<PreflightFacts> = {}): PreflightFacts {
  return {
    consentState,
    carrierStopSet: false,
    directives: [],
    rails: [rail()],
    template,
    quietHoursOverride: null,
    ...overrides,
  };
}

function input(overrides: Partial<PreflightInput> = {}): PreflightInput {
  return {
    intent,
    thread,
    railId: 'RAIL-003',
    facts: facts(),
    attemptAt: '2026-09-12T14:00:00Z',
    actorRef: 'guide-1',
    autoAckReply: null,
    ...overrides,
  };
}

describe('attempt-time preflight', () => {
  it('allows only after every gate passes and carries the consent audit', () => {
    const decision = preflightAttempt(deps(), input());
    expect(decision).toMatchObject({ allow: true, denial: null });
    expect(decision.consent?.auditInput).toMatchObject({ decision: 'allow', synthetic: true });
  });

  it('evaluates the window in the recipient zone from the consent state (quiet-hours source)', () => {
    const d = deps();
    preflightAttempt(d, input());
    expect(d.windowCalls).toEqual(['America/New_York']);
  });

  it('REQ-COMM-014 AC1: a deferred window defers the attempt and keeps the next open instant', () => {
    const deferred: SendWindowDecision = {
      ...openWindow,
      state: 'deferred',
      localHour: 21,
      nextOpenAt: '2026-09-13T12:00:00.000Z',
    };
    const decision = preflightAttempt(deps(deferred), input());
    expect(decision).toMatchObject({ allow: false, denial: 'quiet-hours-deferred' });
    expect(decision.window?.nextOpenAt).toBe('2026-09-13T12:00:00.000Z');
  });

  it('REQ-COMM-014 AC2: content that would expire before the window reopens is refused', () => {
    const decision = preflightAttempt(
      deps({ ...openWindow, state: 'expired-before-open', localHour: 22 }),
      input(),
    );
    expect(decision.denial).toBe('expired-before-open');
  });

  it('fails closed on an unknown recipient timezone', () => {
    expect(
      preflightAttempt(deps({ ...openWindow, state: 'invalid-timezone', localHour: null }), input())
        .denial,
    ).toBe('invalid-timezone');
  });

  it('REQ-COMM-014 EX1: expired content is never sent as if still valid', () => {
    expect(
      preflightAttempt(deps(), input({ intent: { ...intent, expiresAt: '2026-09-12T14:00:00Z' } }))
        .denial,
    ).toBe('intent-expired');
  });

  it('REQ-COMM-044 EX1: refuses a missing, superseded, altered-version or out-of-scope template', () => {
    for (const candidate of [
      null,
      { ...template, state: 'superseded' as const },
      { ...template, version: 'v2' },
      { ...template, channels: ['secure_portal' as const] },
      { ...template, purposes: ['operations' as const] },
    ]) {
      expect(
        preflightAttempt(deps(), input({ facts: facts({ template: candidate }) })).denial,
      ).toBe('template-unapproved');
    }
  });

  it('REQ-COMM-022 AC1 / REQ-COMM-024 AC1: a suppression directive blocks at attempt time', () => {
    const decision = preflightAttempt(
      deps(openWindow, { suppressed: true, directiveIds: ['stop-1'], kinds: ['stop'] }),
      input(),
    );
    expect(decision).toMatchObject({ allow: false, denial: 'suppressed' });
    expect(decision.suppression?.directiveIds).toEqual(['stop-1']);
  });

  it('REQ-COMM-013 AC1 / REQ-COMM-037 EX2: patient-specific content needs a verified endpoint match', () => {
    for (const changed of [
      { identityPosture: 'reverification-required' as const },
      { identityPosture: 'disputed' as const },
      { personRef: 'person-other' },
      { endpointRef: 'synthetic-phone:other' },
    ]) {
      expect(preflightAttempt(deps(), input({ thread: { ...thread, ...changed } })).denial).toBe(
        'endpoint-not-verified',
      );
    }
  });

  it('refuses a stale thread authority epoch, address or channel', () => {
    for (const changed of [
      { authorityEpoch: 2 },
      { owningAddressRef: 'synthetic-number:other' },
      { channel: 'secure_portal' as const },
    ]) {
      expect(preflightAttempt(deps(), input({ thread: { ...thread, ...changed } })).denial).toBe(
        'thread-authority-mismatch',
      );
    }
  });

  it('REQ-COMM-015 EX1 / REQ-COMM-038 EX2: an unregistered or rejected campaign purpose blocks', () => {
    const registered = {
      state: 'registered' as const,
      registryVersion: 'synthetic-10dlc-registry-v1',
      campaignRef: 'campaign:care-updates',
      purposes: ['treatment' as const, 'operations' as const],
    };
    for (const campaign of [
      null,
      { ...registered, state: 'rejected' as const },
      { ...registered, state: 'pending' as const },
      { ...registered, purposes: ['operations' as const] },
    ]) {
      expect(
        preflightAttempt(deps(), input({ facts: facts({ rails: [rail({ campaign })] }) })).denial,
      ).toBe('campaign-unregistered');
    }
  });

  it('blocks a rail that is down, not BAA-covered, or not send-authoritative for the address', () => {
    expect(
      preflightAttempt(deps(), input({ facts: facts({ rails: [rail({ health: 'down' })] }) }))
        .denial,
    ).toBe('rail-down');
    expect(preflightAttempt(deps(), input({ facts: facts({ rails: [] }) })).denial).toBe(
      'rail-down',
    );
    expect(
      preflightAttempt(deps(), input({ facts: facts({ rails: [rail({ baaCovered: false })] }) }))
        .denial,
    ).toBe('baa-ineligible');
    expect(
      preflightAttempt(
        deps(),
        input({ facts: facts({ rails: [rail({ sendAuthoritativeAddressRefs: ['x'] })] }) }),
      ).denial,
    ).toBe('address-not-authoritative');
  });

  it('REQ-COMM-005 AC1 / REQ-COMM-030 EX1: consent absent, opted out or carrier STOP fails closed', () => {
    expect(preflightAttempt(deps(), input({ facts: facts({ consentState: null }) })).denial).toBe(
      'consent-denied',
    );
    expect(
      preflightAttempt(
        deps(),
        input({ facts: facts({ consentState: { ...consentState, currentState: 'opted_out' } }) }),
      ).denial,
    ).toBe('consent-denied');
    expect(preflightAttempt(deps(), input({ facts: facts({ carrierStopSet: true }) })).denial).toBe(
      'consent-denied',
    );
  });

  it('REQ-COMM-001 AC3/AC4: a PHI-free auto-ack answers a fresh inbound outside the window', () => {
    const ack: ApprovedTemplate = AFTER_HOURS_ROUTINE_ACK;
    const ackIntent: SendIntent = {
      ...intent,
      purpose: ack.purposes.includes('treatment') ? 'treatment' : 'operations',
      templateRef: ack.templateRef,
      templateVersion: ack.version,
    };
    const closed: SendWindowDecision = { ...openWindow, state: 'deferred', localHour: 23 };
    const within = preflightAttempt(
      deps(closed),
      input({
        intent: ackIntent,
        facts: facts({ template: ack }),
        attemptAt: '2026-09-13T03:05:00Z',
        autoAckReply: { inboundReceivedAt: '2026-09-13T03:00:00Z' },
      }),
    );
    expect(within.allow).toBe(true);
    const stale = preflightAttempt(
      deps(closed),
      input({
        intent: ackIntent,
        facts: facts({ template: ack }),
        attemptAt: '2026-09-13T03:30:00Z',
        autoAckReply: { inboundReceivedAt: '2026-09-13T03:00:00Z' },
      }),
    );
    expect(stale.denial).toBe('quiet-hours-deferred');
    const personalised = preflightAttempt(
      deps(closed),
      input({
        attemptAt: '2026-09-13T03:05:00Z',
        autoAckReply: { inboundReceivedAt: '2026-09-13T03:00:00Z' },
      }),
    );
    expect(personalised.denial).toBe('quiet-hours-deferred');
  });

  it('REQ-COMM-038 AC4 / REQ-COMM-043 AC2: the reply bypass never opens marketing or an unsafe ack', () => {
    const closed: SendWindowDecision = { ...openWindow, state: 'deferred', localHour: 23 };
    const reply = {
      attemptAt: '2026-09-13T03:05:00Z',
      autoAckReply: { inboundReceivedAt: '2026-09-13T03:00:00Z' },
    };
    const marketingAck = { ...AFTER_HOURS_ROUTINE_ACK, purposes: ['marketing' as const] };
    const marketingConsent = {
      ...consentState,
      purpose: 'marketing' as const,
      scopeKey: 'communication|channel=sms|purpose=marketing',
    };
    const marketing = preflightAttempt(
      deps(closed),
      input({
        ...reply,
        intent: {
          ...intent,
          purpose: 'marketing',
          templateRef: marketingAck.templateRef,
          templateVersion: marketingAck.version,
        },
        // A registered marketing campaign, so only the send window can refuse it.
        facts: facts({
          template: marketingAck,
          consentState: marketingConsent,
          rails: [
            rail({
              campaign: {
                state: 'registered',
                registryVersion: 'synthetic-10dlc-registry-v1',
                campaignRef: 'campaign:synthetic-promotions',
                purposes: ['marketing'],
              },
            }),
          ],
        }),
      }),
    );
    expect(marketing.denial).toBe('quiet-hours-deferred');
    // Zero merge fields but no 911/emergency line: not the safe acknowledgement.
    const plainAck = withContent(
      { ...template, templateRef: 'template:plain-ack', mergeFields: [] },
      'Thanks, we got your message.',
    );
    const plain = preflightAttempt(
      deps(closed),
      input({
        ...reply,
        intent: { ...intent, templateRef: plainAck.templateRef },
        facts: facts({ template: plainAck }),
      }),
    );
    expect(plain.denial).toBe('quiet-hours-deferred');
  });

  it('REQ-COMM-044 EX1: content altered after approval is refused at the send gate', () => {
    const altered = { ...template, content: `${template.content} Reply YES to confirm.` };
    expect(preflightAttempt(deps(), input({ facts: facts({ template: altered }) })).denial).toBe(
      'template-unapproved',
    );
  });

  it('REQ-COMM-018 EX1: an unmatched intake may receive only a PHI-free acknowledgement', () => {
    const unmatched: ThreadV2 = {
      ...thread,
      personRef: null,
      subjectRef: null,
      actorRef: null,
      identityPosture: 'unmatched',
    };
    const ack: ApprovedTemplate = withContent(
      { ...template, templateRef: 'template:ack', mergeFields: [], purposes: ['operations'] },
      'We received your message. For emergencies call 911 or go to the nearest emergency room.',
    );
    const ackIntent: SendIntent = {
      ...intent,
      personRef: null,
      purpose: 'operations',
      templateRef: 'template:ack',
    };
    expect(
      preflightAttempt(
        deps(),
        input({ thread: unmatched, intent: ackIntent, facts: facts({ template: ack }) }),
      ),
    ).toMatchObject({ allow: true, consent: null });
    expect(
      preflightAttempt(
        deps(),
        input({
          thread: unmatched,
          intent: ackIntent,
          facts: facts({ template: { ...ack, mergeFields: template.mergeFields } }),
        }),
      ).denial,
    ).toBe('endpoint-not-verified');
  });

  it('REQ-COMM-043 EX1: a window opened by an approved override is not re-gated by the consent hour', () => {
    const overrideOpened: SendWindowDecision = { ...openWindow, localHour: 21, localMinute: 0 };
    expect(preflightAttempt(deps(overrideOpened), input())).toMatchObject({
      allow: true,
      denial: null,
    });
  });

  it('treats a consent row for another scope, person or tenant as absent and fails closed', () => {
    for (const offered of [
      { ...consentState, purpose: 'marketing' as const },
      { ...consentState, personRef: 'person-other' },
      { ...consentState, tenantId: 'riverbend-synthetic' },
      { ...consentState, channel: 'email' as const },
      { ...consentState, scopeKey: 'communication|channel=sms|purpose=marketing' },
    ]) {
      const decision = preflightAttempt(deps(), input({ facts: facts({ consentState: offered }) }));
      expect(decision.denial).toBe('consent-denied');
      expect(decision.consent?.reason).toBe('no-consent-on-record');
    }
  });
});
