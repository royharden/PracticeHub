import {
  computeTimerState,
  foldTimers,
  foldWorkItem,
  type SlaPolicy,
  type WorkItemEventType,
} from '@practicehub/events';
import { describe, expect, it } from 'vitest';

import {
  InboundRoutingError,
  inboundCorrelationKey,
  linkCertifiedMatch,
  routeInboundV2,
  type InboundRoutingDecision,
  type InboundRoutingInput,
  type ProxyClaim,
} from './inbound-routing.js';
import {
  AFTER_HOURS_ESCALATING_ACK,
  AFTER_HOURS_ROUTINE_ACK,
  AFTER_HOURS_UNMATCHED_ACK,
  BUSINESS_HOURS_ROUTINE_ACK,
  BUSINESS_HOURS_UNMATCHED_ACK,
  DISCLOSED_BUSINESS_HOURS_SLA_TEXT,
  EMERGENCY_REDIRECT_ACK,
  SAFE_AFTER_HOURS_TEMPLATES,
  containsEmergencyLine,
} from './template-policy.js';

const PATIENT = 'person:synthetic-patient-001';
const CAREGIVER = 'person:synthetic-caregiver-001';
const RECEIVED = '2026-01-16T03:00:00Z';

const intakePolicy: SlaPolicy = {
  policyId: 'sla-synthetic-unmatched-intake',
  version: 1,
  effectiveOn: '2026-01-01',
  memberTier: 'unmatched-intake',
  hoursMode: 'after_hours',
  firstResponseTargetMinutes: 30,
  nextResponseTargetMinutes: 60,
  resolutionTargetMinutes: null,
  escalationChain: [],
  quietHoursExempt: false,
};

const input = (over: Partial<InboundRoutingInput> = {}): InboundRoutingInput => ({
  tenantId: 'northwind-synthetic',
  source: 'RAIL-003',
  providerEventKey: 'evt-synthetic-001',
  receivingAddressRef: 'address:synthetic-practice-line-1',
  endpointRef: 'endpoint:synthetic-mobile-001',
  channel: 'sms',
  receivedAt: RECEIVED,
  contentRef: 'content:synthetic-inbound-001',
  authorityEpoch: 2,
  personMatches: [PATIENT],
  endpointOwnership: { personRef: PATIENT, status: 'verified', verifiedAtEpoch: 2 },
  proxy: null,
  messageScope: 'general',
  urgency: {
    level: 'routine',
    rulesetVersion: 'urgency-ruleset-synthetic-v1',
    source: 'keyword-screen',
  },
  afterHours: true,
  stopActive: false,
  intake: {
    poolId: 'pool:synthetic-front-desk',
    serviceTier: 'unmatched-intake',
    policy: intakePolicy,
  },
  templates: SAFE_AFTER_HOURS_TEMPLATES,
  priorDeliveries: [],
  ...over,
});

const unmatched = (over: Partial<InboundRoutingInput> = {}) =>
  input({ personMatches: [], endpointOwnership: null, ...over });

const caregiverEndpoint = {
  personMatches: [CAREGIVER],
  endpointOwnership: { personRef: CAREGIVER, status: 'verified' as const, verifiedAtEpoch: 2 },
};
const proxy = (over: Partial<ProxyClaim> = {}): ProxyClaim => ({
  actorRef: CAREGIVER,
  subjectRef: PATIENT,
  relationship: 'caregiver',
  authorityRef: 'proxy-authority:synthetic-1',
  status: 'active',
  scopes: ['scheduling'],
  ...over,
});

const clockSatisfyingEvents: readonly WorkItemEventType[] = [
  'reply_sent',
  'timer_met',
  'timer_paused',
  'holding_reply',
  'resolved',
];

describe('v2 inbound routing', () => {
  it('thread-api-v2 §1 / REQ-COMM-018 AC6: matched only with exactly one person and ownership verified at the current epoch', () => {
    const decision = routeInboundV2(input());
    expect(decision).toMatchObject({
      identityPosture: 'matched',
      quarantineReason: null,
      senderRef: PATIENT,
      subjectRef: PATIENT,
      actorRef: PATIENT,
      attachToSubjectRef: PATIENT,
      attribution: 'self',
      workItemOpen: null,
      quarantineThreadId: null,
    });
    expect(decision.timerEvents).toEqual([]);
    expect(decision.visibleWork).toEqual([]);
    expect(decision.correlationKey).toBe(
      JSON.stringify([
        'northwind-synthetic',
        'RAIL-003',
        'evt-synthetic-001',
        'address:synthetic-practice-line-1',
        2,
      ]),
    );
    expect(inboundCorrelationKey({ ...input(), authorityEpoch: 3 })).not.toBe(
      decision.correlationKey,
    );
    expect(inboundCorrelationKey({ ...input(), receivingAddressRef: 'address:other' })).not.toBe(
      decision.correlationKey,
    );
  });

  it('REQ-COMM-018 EX1 / AC9: no match quarantines to an unowned pooled WorkItem with a running first_response timer', () => {
    const decision = routeInboundV2(unmatched());
    expect(decision).toMatchObject({
      identityPosture: 'unmatched',
      quarantineReason: 'no-person-match',
      attachToSubjectRef: null,
      subjectRef: null,
    });
    const open = decision.workItemOpen;
    if (open === null) throw new Error('expected an intake WorkItem');
    expect(open).toMatchObject({
      origin: 'thread',
      poolId: 'pool:synthetic-front-desk',
      slaPolicyId: 'sla-synthetic-unmatched-intake',
      responseDueAt: '2026-01-16T03:30:00Z',
      openedAt: RECEIVED,
    });
    const item = foldWorkItem(open, decision.timerEvents);
    expect(item).toMatchObject({ ownerRef: null, status: 'unmatched', hasSla: true });
    const [timer] = foldTimers(decision.timerEvents);
    if (timer === undefined) throw new Error('expected a timer');
    expect(timer).toMatchObject({ timerType: 'first_response', state: 'running' });
    expect(computeTimerState(timer, '2026-01-16T03:29:59Z')).toBe('running');
    expect(computeTimerState(timer, '2026-01-16T03:30:00Z')).toBe('breached');
    expect(decision.visibleWork).toEqual([
      expect.objectContaining({
        kind: 'unmatched-intake',
        ownerHint: 'pool:synthetic-front-desk',
        subjectRef: null,
        threadId: decision.quarantineThreadId,
      }),
    ]);
  });

  it('REQ-COMM-018 EX1: an ambiguous multi-person match never attaches by best guess', () => {
    const decision = routeInboundV2(
      input({ personMatches: [PATIENT, 'person:synthetic-patient-002'] }),
    );
    expect(decision).toMatchObject({
      identityPosture: 'unmatched',
      quarantineReason: 'multiple-person-matches',
      attachToSubjectRef: null,
      senderRef: null,
    });
    expect(decision.workItemOpen).not.toBeNull();
  });

  it('REQ-COMM-018 EX3: a new or unverified number is flagged for manual identity match before assignment', () => {
    const decision = routeInboundV2(
      input({
        endpointOwnership: { personRef: PATIENT, status: 'unverified', verifiedAtEpoch: null },
      }),
    );
    expect(decision).toMatchObject({
      identityPosture: 'unmatched',
      quarantineReason: 'endpoint-unverified',
      attachToSubjectRef: null,
    });
  });

  it('REQ-COMM-013 AC3 / REQ-COMM-037 EX2: ownership verified at a stale authority epoch requires reverification', () => {
    const decision = routeInboundV2(
      input({ endpointOwnership: { personRef: PATIENT, status: 'verified', verifiedAtEpoch: 1 } }),
    );
    expect(decision).toMatchObject({
      identityPosture: 'reverification-required',
      quarantineReason: 'endpoint-epoch-stale',
      attachToSubjectRef: null,
    });
    expect(decision.visibleWork[0]).toMatchObject({
      kind: 'identity-reverification',
      risk: 'elevated',
    });
  });

  it('REQ-COMM-013 AC1 / REQ-COMM-037 EX2: a disputed or owner-mismatched endpoint is quarantined as disputed', () => {
    expect(
      routeInboundV2(
        input({
          endpointOwnership: { personRef: PATIENT, status: 'disputed', verifiedAtEpoch: 2 },
        }),
      ),
    ).toMatchObject({ identityPosture: 'disputed', quarantineReason: 'endpoint-disputed' });
    expect(
      routeInboundV2(
        input({
          endpointOwnership: {
            personRef: 'person:synthetic-prior-holder',
            status: 'verified',
            verifiedAtEpoch: 2,
          },
        }),
      ),
    ).toMatchObject({
      identityPosture: 'disputed',
      quarantineReason: 'endpoint-owner-mismatch',
      attachToSubjectRef: null,
    });
  });

  it('REQ-COMM-018 EX1 / REQ-COMM-001 EX2 / AC10: content urgency still applies to unmatched; uncertain or absent urgency fails safe to urgent', () => {
    const uncertain = routeInboundV2(
      unmatched({
        urgency: {
          level: 'uncertain',
          rulesetVersion: 'urgency-ruleset-synthetic-v1',
          source: 'keyword-screen',
        },
      }),
    );
    expect(uncertain.urgency).toMatchObject({
      effective: 'urgent',
      failSafe: true,
      inputLevel: 'uncertain',
    });
    expect(uncertain).toMatchObject({ escalation: 'page-oncall', clinicalEscalation: true });
    expect(uncertain.workItemOpen?.risk).toBe('urgent');
    const absent = routeInboundV2(unmatched({ urgency: null }));
    expect(absent.urgency).toEqual({
      effective: 'urgent',
      inputLevel: null,
      failSafe: true,
      rulesetVersion: null,
      source: null,
    });
    const routine = routeInboundV2(unmatched());
    expect(routine.urgency).toMatchObject({ effective: 'routine', failSafe: false });
    expect(routine.escalation).toBe('none');
    expect(routine.workItemOpen?.risk).toBe('routine');
  });

  it('REQ-COMM-001 AC2: an urgent inbound during business hours jumps the queue rather than paging', () => {
    const urgent = {
      level: 'urgent' as const,
      rulesetVersion: 'urgency-ruleset-synthetic-v1',
      source: 'keyword-screen',
    };
    expect(routeInboundV2(input({ urgency: urgent, afterHours: false })).escalation).toBe(
      'urgent-queue',
    );
    expect(routeInboundV2(input({ urgency: urgent, afterHours: true })).escalation).toBe(
      'page-oncall',
    );
  });

  it('REQ-COMM-001 AC6: the urgency screen records its ruleset version and source', () => {
    expect(routeInboundV2(input()).urgency).toMatchObject({
      rulesetVersion: 'urgency-ruleset-synthetic-v1',
      source: 'keyword-screen',
    });
    expect(() =>
      routeInboundV2(
        input({ urgency: { level: 'routine', rulesetVersion: '', source: 'keyword-screen' } }),
      ),
    ).toThrow(InboundRoutingError);
  });

  it('thread-api-v2 §1: duplicate provider delivery is idempotent — same keys, no new work, page, or ack', () => {
    const first = routeInboundV2(unmatched());
    expect(routeInboundV2(unmatched())).toEqual(first);
    const replay = routeInboundV2(
      unmatched({
        priorDeliveries: [
          { correlationKey: first.correlationKey, contentRef: 'content:synthetic-inbound-001' },
        ],
      }),
    );
    expect(replay).toMatchObject({
      duplicate: true,
      correlationKey: first.correlationKey,
      quarantineThreadId: first.quarantineThreadId,
      workItemOpen: null,
      autoAck: null,
      autoAckSkipped: 'duplicate',
      escalation: 'none',
    });
    expect(replay.timerEvents).toEqual([]);
    expect(replay.visibleWork).toEqual([]);
    expect(() =>
      routeInboundV2(
        unmatched({
          priorDeliveries: [
            { correlationKey: first.correlationKey, contentRef: 'content:changed' },
          ],
        }),
      ),
    ).toThrow(/changed its content/);
  });

  it('thread-api-v2 §1: a later certified match links prospectively with evidence and never rewrites the original inbound', () => {
    const original = routeInboundV2(unmatched());
    const snapshot = structuredClone(original);
    const match = {
      personRef: PATIENT,
      certifiedBy: 'staff:synthetic-registrar-1',
      certifiedAt: '2026-01-16T14:00:00Z',
      evidenceRef: 'evidence:synthetic-identity-check-1',
      authorityEpoch: 2,
    };
    const link = linkCertifiedMatch(original, match, 2);
    expect(link).toEqual({
      inboundCorrelationKey: original.correlationKey,
      personRef: PATIENT,
      certifiedBy: 'staff:synthetic-registrar-1',
      evidenceRef: 'evidence:synthetic-identity-check-1',
      effectiveFrom: '2026-01-16T14:00:00Z',
      originalPosture: 'unmatched',
      rewritesOriginal: false,
    });
    expect(original).toEqual(snapshot);
    expect(Object.isFrozen(original)).toBe(true);
    expect(original.attachToSubjectRef).toBeNull();
    expect(() => linkCertifiedMatch(original, { ...match, evidenceRef: ' ' }, 2)).toThrow(
      InboundRoutingError,
    );
    expect(() =>
      linkCertifiedMatch(original, { ...match, certifiedAt: '2026-01-16T02:59:00Z' }, 2),
    ).toThrow(/predate/);
    expect(() => linkCertifiedMatch(original, match, 3)).toThrow(/epoch/);
    expect(() => linkCertifiedMatch(routeInboundV2(input()), match, 2)).toThrow(
      InboundRoutingError,
    );
  });

  it('REQ-COMM-010 AC1 / AC4 / AC6: proxy subject and actor stay distinct and the message is visibly proxy-attributed', () => {
    const decision = routeInboundV2(
      input({ ...caregiverEndpoint, proxy: proxy(), messageScope: 'scheduling' }),
    );
    expect(decision).toMatchObject({
      identityPosture: 'matched',
      attribution: 'proxy',
      senderRef: CAREGIVER,
      actorRef: CAREGIVER,
      subjectRef: PATIENT,
      attachToSubjectRef: PATIENT,
      detailBlocked: false,
      proxyRelationship: 'caregiver',
      proxyAuthorityRef: 'proxy-authority:synthetic-1',
    });
    expect(decision.proxyFlags).toEqual(['proxy-authored']);
    expect(() => routeInboundV2(input({ proxy: proxy({ actorRef: PATIENT }) }))).toThrow(
      /distinct/,
    );
  });

  it('REQ-COMM-010 AC1: the proxy relationship is recorded on every proxy disposition and required', () => {
    for (const status of ['active', 'revoked'] as const) {
      const decision = routeInboundV2(
        input({ ...caregiverEndpoint, proxy: proxy({ status, relationship: 'parent' }) }),
      );
      expect(decision).toMatchObject({
        proxyRelationship: 'parent',
        proxyAuthorityRef: 'proxy-authority:synthetic-1',
      });
    }
    expect(routeInboundV2(input())).toMatchObject({
      proxyRelationship: null,
      proxyAuthorityRef: null,
    });
    expect(() =>
      routeInboundV2(input({ ...caregiverEndpoint, proxy: proxy({ relationship: ' ' }) })),
    ).toThrow(InboundRoutingError);
  });

  it('REQ-COMM-010 AC5: a proxy message outside the authorized scope carries a scope flag', () => {
    for (const messageScope of ['clinical', null] as const) {
      const decision = routeInboundV2(
        input({ ...caregiverEndpoint, proxy: proxy(), messageScope }),
      );
      expect(decision.proxyFlags).toEqual(['proxy-authored', 'out-of-proxy-scope']);
      expect(decision.detailBlocked).toBe(false);
      expect(decision.attachToSubjectRef).toBe(PATIENT);
    }
  });

  it('REQ-COMM-010 EX1 / EX3: revoked, expired, or insufficient proxy authority blocks detail and routes re-verification', () => {
    for (const status of ['revoked', 'expired', 'insufficient'] as const) {
      const decision = routeInboundV2(input({ ...caregiverEndpoint, proxy: proxy({ status }) }));
      expect(decision).toMatchObject({
        identityPosture: 'reverification-required',
        quarantineReason: 'proxy-authority-invalid',
        detailBlocked: true,
        attachToSubjectRef: null,
        actorRef: CAREGIVER,
        subjectRef: PATIENT,
      });
      expect(decision.proxyFlags).toEqual([`proxy-authority-${status}`]);
      expect(decision.visibleWork[0]).toMatchObject({ kind: 'identity-reverification' });
    }
  });

  it('REQ-COMM-010 EX4: a caregiver texting from an unverified number is held for verification', () => {
    const decision = routeInboundV2(
      input({ personMatches: [], endpointOwnership: null, proxy: proxy() }),
    );
    expect(decision).toMatchObject({
      identityPosture: 'unmatched',
      quarantineReason: 'proxy-sender-unverified',
      detailBlocked: true,
      attachToSubjectRef: null,
    });
    expect(decision.proxyFlags).toEqual(['proxy-sender-unverified']);
    expect(decision.visibleWork[0]).toMatchObject({ kind: 'identity-reverification' });
  });

  it('REQ-COMM-010 EX2: urgent content outside proxy scope escalates clinically without widening access', () => {
    const decision = routeInboundV2(
      input({
        ...caregiverEndpoint,
        proxy: proxy(),
        messageScope: 'clinical',
        urgency: {
          level: 'urgent',
          rulesetVersion: 'urgency-ruleset-synthetic-v1',
          source: 'keyword-screen',
        },
      }),
    );
    expect(decision).toMatchObject({
      clinicalEscalation: true,
      escalation: 'page-oncall',
      accessWidened: false,
    });
    expect(decision.proxyFlags).toContain('out-of-proxy-scope');
  });

  it('REQ-COMM-023 EX2: an inbound after STOP stays readable for triage and no SMS auto-ack is planned', () => {
    const decision = routeInboundV2(unmatched({ stopActive: true }));
    expect(decision).toMatchObject({
      readableForTriage: true,
      outboundSuppressed: true,
      autoAck: null,
      autoAckSkipped: 'stop-active',
    });
    expect(decision.visibleWork[0]).toMatchObject({ kind: 'unmatched-intake' });
  });

  it('REQ-COMM-001 AC3 / AC4 / AC8 / AC11 / EX1: every after-hours inbound gets the correct safe auto-ack carrying the 911 line', () => {
    const urgent = {
      level: 'urgent' as const,
      rulesetVersion: 'urgency-ruleset-synthetic-v1',
      source: 'keyword-screen',
    };
    const uncertain = { ...urgent, level: 'uncertain' as const };
    const cases: readonly [InboundRoutingDecision, string][] = [
      [routeInboundV2(input()), AFTER_HOURS_ROUTINE_ACK.templateRef],
      [routeInboundV2(input({ urgency: urgent })), AFTER_HOURS_ESCALATING_ACK.templateRef],
      [routeInboundV2(input({ urgency: uncertain })), AFTER_HOURS_ESCALATING_ACK.templateRef],
      [routeInboundV2(unmatched()), AFTER_HOURS_UNMATCHED_ACK.templateRef],
      [routeInboundV2(unmatched({ urgency: urgent })), AFTER_HOURS_ESCALATING_ACK.templateRef],
    ];
    for (const [decision, templateRef] of cases) {
      const ack = decision.autoAck;
      if (ack === null) throw new Error('expected an auto-ack');
      expect(ack).toMatchObject({ templateRef, version: 'v1', countsAsHumanResponse: false });
      const template = SAFE_AFTER_HOURS_TEMPLATES.find((t) => t.templateRef === ack.templateRef);
      expect(containsEmergencyLine(template?.content ?? '')).toBe(true);
    }
    for (const [decision] of cases) expect(decision.autoAck?.occasion).toBe('after-hours');
  });

  it('REQ-COMM-033 EX1: urgent content gets an immediate emergency-redirect ack at any hour, including business hours', () => {
    const urgent = {
      level: 'urgent' as const,
      rulesetVersion: 'urgency-ruleset-synthetic-v1',
      source: 'keyword-screen',
    };
    const businessHours = [
      routeInboundV2(input({ urgency: urgent, afterHours: false })),
      routeInboundV2(input({ urgency: { ...urgent, level: 'uncertain' }, afterHours: false })),
      routeInboundV2(input({ urgency: null, afterHours: false })),
      routeInboundV2(unmatched({ urgency: urgent, afterHours: false })),
    ];
    for (const decision of businessHours) {
      expect(decision.autoAck).toMatchObject({
        templateRef: EMERGENCY_REDIRECT_ACK.templateRef,
        version: 'v1',
        occasion: 'business-hours',
        emergencyRedirect: true,
        countsAsHumanResponse: false,
      });
      expect(decision.escalation).toBe('urgent-queue');
      expect(
        decision.timerEvents.filter((e) => clockSatisfyingEvents.includes(e.eventType)),
      ).toEqual([]);
    }
    expect(containsEmergencyLine(EMERGENCY_REDIRECT_ACK.content)).toBe(true);
    const afterHours = routeInboundV2(input({ urgency: urgent }));
    expect(afterHours.autoAck).toMatchObject({
      templateRef: AFTER_HOURS_ESCALATING_ACK.templateRef,
      occasion: 'after-hours',
      emergencyRedirect: true,
    });
    expect(afterHours.escalation).toBe('page-oncall');
  });

  it('REQ-COMM-033 AC1: a routine business-hours inbound gets an ack stating the disclosed response SLA', () => {
    const matched = routeInboundV2(input({ afterHours: false }));
    expect(matched.autoAck).toMatchObject({
      templateRef: BUSINESS_HOURS_ROUTINE_ACK.templateRef,
      occasion: 'business-hours',
      emergencyRedirect: false,
      countsAsHumanResponse: false,
    });
    expect(BUSINESS_HOURS_ROUTINE_ACK.content).toContain(DISCLOSED_BUSINESS_HOURS_SLA_TEXT);
    const quarantined = routeInboundV2(unmatched({ afterHours: false }));
    expect(quarantined.autoAck?.templateRef).toBe(BUSINESS_HOURS_UNMATCHED_ACK.templateRef);
    expect(BUSINESS_HOURS_UNMATCHED_ACK.content).toContain(DISCLOSED_BUSINESS_HOURS_SLA_TEXT);
    const [timer] = foldTimers(quarantined.timerEvents);
    expect(timer?.state).toBe('running');
    expect(routeInboundV2(unmatched({ afterHours: false, stopActive: true }))).toMatchObject({
      autoAck: null,
      autoAckSkipped: 'stop-active',
    });
  });

  it('REQ-COMM-018 EX2 / REQ-COMM-004 EX1: the auto-ack never emits an event that satisfies, pauses, or resolves a clock', () => {
    const urgent = {
      level: 'urgent' as const,
      rulesetVersion: 'urgency-ruleset-synthetic-v1',
      source: 'keyword-screen',
    };
    for (const decision of [
      routeInboundV2(input()),
      routeInboundV2(unmatched()),
      routeInboundV2(unmatched({ urgency: urgent })),
    ]) {
      expect(decision.autoAck).not.toBeNull();
      expect(
        decision.timerEvents.filter((e) => clockSatisfyingEvents.includes(e.eventType)),
      ).toEqual([]);
      for (const timer of foldTimers(decision.timerEvents)) expect(timer.state).toBe('running');
    }
  });

  it('thread-api-v2 §5 / REQ-COMM-044 EX1: a missing or altered auto-ack template blocks the ack and opens template-blocked work', () => {
    const missing = routeInboundV2(input({ templates: [] }));
    expect(missing).toMatchObject({ autoAck: null, autoAckSkipped: 'template-blocked' });
    expect(missing.visibleWork).toEqual([
      expect.objectContaining({ kind: 'template-blocked', reason: 'template-missing' }),
    ]);
    const altered = SAFE_AFTER_HOURS_TEMPLATES.map((t) =>
      t === AFTER_HOURS_UNMATCHED_ACK ? { ...t, content: `${t.content} Extra.` } : t,
    );
    const blocked = routeInboundV2(unmatched({ templates: altered }));
    expect(blocked.visibleWork.map((w) => [w.kind, w.reason])).toEqual([
      ['unmatched-intake', 'no-person-match'],
      ['template-blocked', 'template-content-altered'],
    ]);
  });

  it('thread-api-v2 §1: malformed inbound envelopes are refused', () => {
    expect(() => routeInboundV2(input({ receivedAt: '2026-01-16T03:00:00' }))).toThrow(
      InboundRoutingError,
    );
    expect(() => routeInboundV2(input({ authorityEpoch: 0 }))).toThrow(InboundRoutingError);
    expect(() => routeInboundV2(input({ providerEventKey: ' ' }))).toThrow(InboundRoutingError);
  });
});
