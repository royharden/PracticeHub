import { describe, expect, it } from 'vitest';

import {
  EndpointSafetyError,
  bindRecycledEndpoint,
  checkProxyReplyScope,
  evaluateFallbackContact,
  handleNewOwnershipSignal,
  lowConfidenceSignals,
  preflightRecipient,
  recordNearMiss,
  reevaluatePendingOnNewEndpoint,
  reportWrongPerson,
  stopFromEndpointReply,
  type EndpointBindingRequest,
  type FallbackCandidate,
  type FallbackEvaluationInput,
  type ProxyAuthority,
  type ProxyReplyScopeInput,
  type RecipientConfirmation,
  type RecipientPreflightInput,
  type WrongPersonReport,
} from './endpoint-safety.js';
import { evaluateSuppression, type PendingSend } from './suppression.js';
import type { SuppressionCheckInput, SuppressionDirective } from './v2-contract.js';

const TENANT = 'northwind-synthetic';
const PERSON = 'person:syn-0001';
const OTHER = 'person:syn-0002';
const PROXY = 'person:syn-proxy-0003';
const PHONE = 'endpoint:syn-phone-0001';
const PHONE_2 = 'endpoint:syn-phone-0002';
const MAIL = 'endpoint:syn-mail-0001';
const T0 = '2026-03-02T15:00:00.000Z';
const T1 = '2026-03-02T15:05:00.000Z';
const T2 = '2026-03-02T15:10:00.000Z';
const LATER = '2026-03-09T15:00:00.000Z';
const PREVIEW = 'Synthetic follow-up: your sample result is ready in the portal.';

function send(overrides: Partial<SuppressionCheckInput> = {}): SuppressionCheckInput {
  return {
    tenantId: TENANT,
    personRef: PERSON,
    endpointRef: PHONE,
    channel: 'sms',
    purpose: 'treatment',
    urgency: 'urgent',
    attemptAt: T2,
    ...overrides,
  };
}

describe('preflightRecipient', () => {
  function input(overrides: Partial<RecipientPreflightInput> = {}): RecipientPreflightInput {
    return {
      tenantId: TENANT,
      threadId: 'thread-syn-001',
      actorRef: 'staff:syn-guide-01',
      attemptedAt: T2,
      intended: { personRef: PERSON, displayName: 'Avery Synthetic', endpointRef: PHONE },
      bound: {
        personRef: PERSON,
        displayName: 'Avery Synthetic',
        endpointRef: PHONE,
        boundSince: T0,
      },
      lowConfidence: [],
      content: { contentRef: 'content:syn-001', renderedPreview: PREVIEW, containsPhi: true },
      confirmation: null,
      ...overrides,
    };
  }
  const confirmation: RecipientConfirmation = {
    mode: 'explicit',
    actorRef: 'staff:syn-guide-01',
    confirmedAt: T1,
    personRef: PERSON,
    endpointRef: PHONE,
    contentRef: 'content:syn-001',
    surfacedPreview: PREVIEW,
  };

  it('REQ-COMM-011 AC1: a destination mismatch blocks before any provider call and logs the near-miss', () => {
    const decision = preflightRecipient(
      input({
        bound: {
          personRef: OTHER,
          displayName: 'Avery Synthetic',
          endpointRef: PHONE,
          boundSince: T0,
        },
      }),
    );
    expect(decision).toMatchObject({
      decision: 'blocked',
      reason: 'destination-mismatch',
      providerCallPermitted: false,
      nearMiss: { caught: 'destination-mismatch', action: 'blocked-by-preflight' },
    });
    expect(
      preflightRecipient(
        input({
          intended: { personRef: PERSON, displayName: 'Avery Synthetic', endpointRef: PHONE_2 },
        }),
      ).decision,
    ).toBe('blocked');
  });

  it('REQ-COMM-011 AC1: a name mismatch blocks; case and spacing differences do not', () => {
    expect(
      preflightRecipient(
        input({
          bound: {
            personRef: PERSON,
            displayName: 'Blake Synthetic',
            endpointRef: PHONE,
            boundSince: T0,
          },
        }),
      ),
    ).toMatchObject({ decision: 'blocked', reason: 'name-mismatch' });
    expect(
      preflightRecipient(
        input({
          bound: {
            personRef: PERSON,
            displayName: '  avery   SYNTHETIC ',
            endpointRef: PHONE,
            boundSince: T0,
          },
        }),
      ).decision,
    ).toBe('allow');
  });

  it('REQ-COMM-037 AC1/AC2: every low-confidence signal requires an explicit confirm-recipient step naming the believed owner', () => {
    for (const signal of lowConfidenceSignals) {
      const decision = preflightRecipient(input({ lowConfidence: [signal] }));
      expect(decision).toMatchObject({
        decision: 'confirm-recipient-required',
        providerCallPermitted: false,
        signals: [signal],
        confirmationRejected: 'none-supplied',
        prompt: { believedOwnerPersonRef: PERSON, believedOwnerSince: T0 },
      });
    }
  });

  it('REQ-COMM-037 AC3: the confirm step surfaces the actual content; a confirmation of other content does not count', () => {
    const decision = preflightRecipient(input({ lowConfidence: ['shared-number'] }));
    expect(decision).toMatchObject({
      prompt: { contentRef: 'content:syn-001', contentPreview: PREVIEW, containsPhi: true },
    });
    expect(
      preflightRecipient(
        input({
          lowConfidence: ['shared-number'],
          confirmation: { ...confirmation, surfacedPreview: 'Please confirm the recipient.' },
        }),
      ),
    ).toMatchObject({
      decision: 'confirm-recipient-required',
      confirmationRejected: 'content-not-surfaced',
    });
    expect(
      preflightRecipient(
        input({
          lowConfidence: ['shared-number'],
          confirmation: { ...confirmation, contentRef: 'content:syn-other' },
        }),
      ),
    ).toMatchObject({ confirmationRejected: 'content-mismatch' });
  });

  it('REQ-COMM-037 EX1: no auto-dismiss, timeout default or post-hoc confirmation ever allows a low-confidence PHI send', () => {
    for (const mode of ['auto-dismissed', 'timeout-default']) {
      const decision = preflightRecipient(
        input({
          lowConfidence: ['recent-reassignment'],
          confirmation: { ...confirmation, mode } as unknown as RecipientConfirmation,
        }),
      );
      expect(decision).toMatchObject({
        providerCallPermitted: false,
        confirmationRejected: 'not-explicit',
      });
    }
    expect(
      preflightRecipient(
        input({
          lowConfidence: ['recent-reassignment'],
          confirmation: { ...confirmation, confirmedAt: LATER },
        }),
      ),
    ).toMatchObject({ providerCallPermitted: false, confirmationRejected: 'after-attempt' });
    expect(
      preflightRecipient(input({ lowConfidence: ['recent-reassignment'], confirmation })),
    ).toEqual({
      decision: 'allow',
      providerCallPermitted: true,
      confirmedBy: 'staff:syn-guide-01',
    });
  });

  it('REQ-COMM-037 AC4: a caught near-miss is logged idempotently with thread, actor and what was caught', () => {
    const entry = {
      tenantId: TENANT,
      threadId: 'thread-syn-001',
      actorRef: 'staff:syn-guide-01',
      caught: 'low-identity-confidence' as const,
      action: 'cancelled' as const,
      contentRef: 'content:syn-001',
      at: T2,
    };
    const first = recordNearMiss(entry);
    expect(first).toMatchObject(entry);
    expect(recordNearMiss(entry).idempotencyKey).toBe(first.idempotencyKey);
    expect(() => recordNearMiss({ ...entry, actorRef: '' })).toThrow(EndpointSafetyError);
  });
});

describe('reportWrongPerson', () => {
  const report: WrongPersonReport = {
    tenantId: TENANT,
    directiveId: 'freeze-001',
    endpointRef: PHONE,
    personRef: PERSON,
    threadId: 'thread-syn-001',
    reportedBy: 'person:syn-recipient',
    reportSource: 'recipient',
    reportedAt: T1,
    evidence: {
      carrierEvidenceRefs: ['carrier:syn-dlr-001'],
      sentContentRefs: ['content:syn-001'],
      receiptRefs: ['receipt:syn-001'],
      accessLinkRefs: ['link:syn-001'],
      recipientResponseRefs: ['inbound:syn-reply-001'],
      windowStart: T0,
      windowEnd: T1,
    },
  };
  function queued(overrides: Partial<PendingSend>): PendingSend {
    return {
      tenantId: TENANT,
      intentKey: 'intent',
      rail: 'RAIL-003',
      personRef: PERSON,
      endpointRef: PHONE,
      channel: 'sms',
      purpose: 'treatment',
      urgency: 'routine',
      scheduledAt: T2,
      state: 'queued',
      sentAt: null,
      origin: 'direct',
      ...overrides,
    };
  }
  const pending = [
    queued({ intentKey: 'retry', origin: 'vendor-retry', rail: 'RAIL-004' }),
    queued({ intentKey: 'campaign', purpose: 'marketing', origin: 'list-import' }),
    queued({ intentKey: 'safe-ack', personRef: null, rail: 'local-queue' }),
    queued({ intentKey: 'already-sent', state: 'sent', sentAt: T0 }),
    queued({ intentKey: 'other-endpoint', endpointRef: PHONE_2 }),
  ];

  it('REQ-COMM-013 AC1: outbound to the disputed link stops immediately and pending retries/campaigns are cancelled', () => {
    const containment = reportWrongPerson(report, pending);
    expect(containment.directive).toMatchObject({ kind: 'wrong-person-freeze', effectiveAt: T1 });
    expect(evaluateSuppression(send({ attemptAt: T1 }), [containment.directive]).suppressed).toBe(
      true,
    );
    expect(containment.siblingHold.cancelled.map((c) => c.intentKey)).toEqual([
      'retry',
      'campaign',
    ]);
    expect(containment.siblingHold.vendorCancellationRequests.map((r) => r.railId)).toEqual([
      'RAIL-004',
      'RAIL-003',
    ]);
    expect(containment.heldUnmatchedIntentKeys).toEqual(['safe-ack']);
    expect(containment.siblingHold.untouched).toContain('other-endpoint');
  });

  it('REQ-COMM-011 AC2: already-sent content to the endpoint is identified for incident assessment', () => {
    expect(reportWrongPerson(report, pending).siblingHold.incidentAssessment).toEqual([
      { intentKey: 'already-sent', rail: 'RAIL-003', sentAt: T0, sentAtOrAfterEffective: false },
    ]);
  });

  it('REQ-COMM-013 AC2: content, receipts, links, responses and the time window are preserved for privacy review', () => {
    const containment = reportWrongPerson(report, []);
    expect(containment.preservedEvidence).toMatchObject({ ...report.evidence, preserved: true });
    expect(Object.isFrozen(containment.preservedEvidence)).toBe(true);
    expect(containment.privacyEvaluation).toMatchObject({
      kind: 'privacy-evaluation',
      risk: 'critical',
      subjectRef: PERSON,
      ownerHint: 'compliance-privacy-officer',
    });
    expect(containment.privacyEvaluation.evidenceRefs).toEqual([
      'carrier:syn-dlr-001',
      'content:syn-001',
      'receipt:syn-001',
      'link:syn-001',
      'inbound:syn-reply-001',
    ]);
  });

  it('REQ-COMM-026 EX4: a recipient report yields only the structural WP-098 intake, never a determination', () => {
    expect(reportWrongPerson(report, []).breachIntake).toMatchObject({
      intakeKind: 'wrong-disclosure',
      intakeVersion: 'v1',
      discoveredAt: T1,
      reportSource: 'recipient',
      adjudicated: false,
      forwardOwner: 'WP-098',
    });
  });

  it('REQ-COMM-013 AC1: future inbound on the endpoint is quarantined, never attached to the prior thread', () => {
    expect(reportWrongPerson(report, []).inboundQuarantine).toEqual({
      tenantId: TENANT,
      endpointRef: PHONE,
      from: T1,
      disposition: 'quarantine-as-unmatched',
      attachToPriorThread: false,
    });
  });

  it('REQ-COMM-013 AC2: a report must identify sent content and an ordered window ending at the report', () => {
    expect(() =>
      reportWrongPerson({ ...report, evidence: { ...report.evidence, sentContentRefs: [] } }, []),
    ).toThrow(EndpointSafetyError);
    expect(() =>
      reportWrongPerson({ ...report, evidence: { ...report.evidence, windowEnd: T2 } }, []),
    ).toThrow(EndpointSafetyError);
  });
});

describe('recycled number', () => {
  const signal = {
    tenantId: TENANT,
    directiveId: 'recycled-001',
    endpointRef: PHONE,
    priorPersonRef: PERSON,
    signal: 'carrier-reassignment-notice' as const,
    evidenceRef: 'evidence:syn-carrier-notice-001',
    observedAt: T1,
    priorThreadIds: ['thread-syn-001', 'thread-syn-002'],
    authorityEpoch: 3,
  };

  it('REQ-COMM-037 EX2: a new-ownership signal severs continuity and preserves the old history unexposed', () => {
    const containment = handleNewOwnershipSignal(signal);
    expect(containment.severance).toEqual({
      endpointRef: PHONE,
      priorPersonRef: PERSON,
      priorThreadIds: ['thread-syn-001', 'thread-syn-002'],
      continuitySevered: true,
      priorHistoryPreserved: true,
      priorHistoryExposedToNewHolder: false,
      nextAuthorityEpoch: 4,
      newBindingRequires: 'independent-reverification',
    });
    expect(containment.reverification.kind).toBe('identity-reverification');
  });

  it('REQ-COMM-013 AC1: the recycled endpoint suppresses patient-specific sends to prior and new holders', () => {
    const { directive } = handleNewOwnershipSignal(signal);
    expect(evaluateSuppression(send(), [directive]).kinds).toEqual(['recycled-endpoint']);
    expect(evaluateSuppression(send({ personRef: OTHER }), [directive]).suppressed).toBe(true);
  });

  function bind(overrides: Partial<EndpointBindingRequest> = {}): EndpointBindingRequest {
    return {
      tenantId: TENANT,
      endpointRef: PHONE,
      candidatePersonRef: OTHER,
      path: 'independent-verification',
      evidenceRef: 'evidence:syn-id-check-001',
      verifiedAt: T2,
      newConsentRef: 'consent:syn-new-holder-001',
      directives: [handleNewOwnershipSignal(signal).directive],
      ...overrides,
    };
  }

  it('REQ-COMM-013 EX1: a STOP reply alone does not prove who replied', () => {
    expect(bindRecycledEndpoint(bind({ path: 'stop-reply' }))).toEqual({
      outcome: 'refused',
      reason: 'reply-does-not-prove-identity',
    });
    const reply = stopFromEndpointReply({
      tenantId: TENANT,
      directiveId: 'stop-reply-001',
      endpointRef: PHONE,
      channel: 'sms',
      purpose: 'all',
      receivedAt: T1,
      evidenceRef: 'inbound:syn-stop-001',
      policyVersion: 'stop-policy-v1',
      candidatePersonRefs: [OTHER, PERSON],
    });
    expect(reply.directive.personRef).toBeNull();
    expect(reply.provesIdentity).toBe(false);
    for (const personRef of [PERSON, OTHER]) {
      expect(evaluateSuppression(send({ personRef }), [reply.directive]).suppressed).toBe(true);
    }
  });

  it('REQ-COMM-005 EX1: staff tag, list import, number reassignment or channel switch cannot override', () => {
    for (const path of [
      'staff-tag',
      'list-import',
      'number-reassignment',
      'channel-switch',
    ] as const) {
      expect(bindRecycledEndpoint(bind({ path }))).toEqual({
        outcome: 'refused',
        reason: 'staff-override-not-permitted',
      });
    }
  });

  it('REQ-COMM-013 AC3: only independent verification plus new consent binds, without exposing old threads', () => {
    expect(bindRecycledEndpoint(bind({ evidenceRef: null }))).toMatchObject({
      reason: 'independent-evidence-required',
    });
    expect(bindRecycledEndpoint(bind({ verifiedAt: T0 }))).toMatchObject({
      reason: 'verification-precedes-signal',
    });
    expect(bindRecycledEndpoint(bind({ newConsentRef: null }))).toMatchObject({
      reason: 'new-consent-required',
    });
    expect(bindRecycledEndpoint(bind())).toEqual({
      outcome: 'bound',
      endpointRef: PHONE,
      personRef: OTHER,
      consentRef: 'consent:syn-new-holder-001',
      resolvesDirectiveIds: ['recycled-001'],
      priorHistoryExposed: false,
    });
  });
});

const authority: ProxyAuthority = {
  proxyAuthorityRef: 'proxy-grant:syn-001',
  actorRef: PROXY,
  subjectPersonRef: PERSON,
  purposes: ['treatment', 'operations'],
  contentClasses: ['scheduling', 'clinical'],
  validFrom: T0,
  expiresAt: LATER,
  revokedAt: null,
};

describe('evaluateFallbackContact', () => {
  function candidate(overrides: Partial<FallbackCandidate> = {}): FallbackCandidate {
    return {
      candidateRef: PROXY,
      endpointRef: 'endpoint:syn-household-mail',
      channel: 'email_notification',
      relationship: 'household',
      claimedBasis: [],
      endpointVerifiedAt: T0,
      consented: true,
      guarantorScope: null,
      proxyAuthority: null,
      ...overrides,
    };
  }
  function input(overrides: Partial<FallbackEvaluationInput> = {}): FallbackEvaluationInput {
    return {
      tenantId: TENANT,
      personRef: PERSON,
      threadId: 'thread-syn-001',
      trigger: 'email-bounce',
      failedEndpointRef: MAIL,
      contentClass: 'clinical',
      purpose: 'treatment',
      urgency: 'routine',
      evaluatedAt: T2,
      candidates: [],
      directives: [],
      ...overrides,
    };
  }

  it('REQ-COMM-017 EX1: household relationship, shared address, prior payment or guarantor status never authorize clinical email', () => {
    const decision = evaluateFallbackContact(
      input({
        candidates: [
          candidate({
            candidateRef: 'person:syn-household',
            claimedBasis: [
              'household-relationship',
              'shared-address',
              'prior-payment',
              'guarantor-status',
            ],
          }),
          candidate({
            candidateRef: 'person:syn-guarantor',
            relationship: 'guarantor',
            guarantorScope: 'financial-and-scheduling',
          }),
        ],
      }),
    );
    expect(decision).toMatchObject({
      outcome: 'contact-recovery',
      rejected: [
        { candidateRef: 'person:syn-household', reason: 'relationship-not-authority' },
        { candidateRef: 'person:syn-guarantor', reason: 'relationship-not-authority' },
      ],
      work: { kind: 'contact-recovery', subjectRef: PERSON, ownerHint: 'authorized-staff' },
    });
  });

  it('REQ-COMM-017 AC2: a financial-only guarantor is unavailable for clinical or scheduling content', () => {
    const guarantor = candidate({ relationship: 'guarantor', guarantorScope: 'financial-only' });
    for (const contentClass of ['clinical', 'scheduling'] as const) {
      expect(
        evaluateFallbackContact(input({ contentClass, candidates: [guarantor] })),
      ).toMatchObject({
        outcome: 'contact-recovery',
        rejected: [{ reason: 'guarantor-financial-only' }],
      });
    }
    expect(
      evaluateFallbackContact(
        input({ contentClass: 'financial', purpose: 'payment', candidates: [guarantor] }),
      ),
    ).toMatchObject({ outcome: 'fallback-permitted', authority: 'financial-guarantor' });
  });

  it('REQ-COMM-017 AC1: a proxy is usable only with current authority and matching scope', () => {
    const proxy = candidate({ relationship: 'proxy', proxyAuthority: authority });
    expect(evaluateFallbackContact(input({ candidates: [proxy] }))).toMatchObject({
      outcome: 'fallback-permitted',
      authority: 'current-proxy-authority',
    });
    const cases: readonly [ProxyAuthority | null, string][] = [
      [{ ...authority, revokedAt: T1 }, 'proxy-revoked'],
      [{ ...authority, expiresAt: T1 }, 'proxy-expired'],
      [{ ...authority, contentClasses: ['scheduling'] }, 'proxy-scope-insufficient'],
      [{ ...authority, subjectPersonRef: OTHER }, 'proxy-subject-mismatch'],
      [null, 'proxy-authority-missing'],
    ];
    for (const [proxyAuthority, reason] of cases) {
      expect(
        evaluateFallbackContact(
          input({ candidates: [candidate({ relationship: 'proxy', proxyAuthority })] }),
        ),
      ).toMatchObject({ outcome: 'contact-recovery', rejected: [{ reason }] });
    }
  });

  it('REQ-COMM-017 AC1: the failed destination, an unverified endpoint or a suppressed endpoint is never the fallback', () => {
    const self = candidate({
      candidateRef: PERSON,
      relationship: 'self',
      endpointRef: PHONE,
      channel: 'sms',
    });
    expect(evaluateFallbackContact(input({ candidates: [self] }))).toMatchObject({
      outcome: 'fallback-permitted',
      authority: 'verified-self-endpoint',
      endpointRef: PHONE,
    });
    expect(
      evaluateFallbackContact(input({ candidates: [{ ...self, endpointRef: MAIL }] })),
    ).toMatchObject({ rejected: [{ reason: 'failed-destination' }] });
    expect(
      evaluateFallbackContact(input({ candidates: [{ ...self, endpointVerifiedAt: null }] })),
    ).toMatchObject({ rejected: [{ reason: 'endpoint-not-verified' }] });
    expect(
      evaluateFallbackContact(input({ candidates: [{ ...self, consented: false }] })),
    ).toMatchObject({ rejected: [{ reason: 'no-consent' }] });
    const smsStop: SuppressionDirective = {
      kind: 'stop',
      directiveId: 'stop-sms',
      tenantId: TENANT,
      personRef: PERSON,
      endpointRef: null,
      channel: 'sms',
      purpose: 'all',
      effectiveAt: T0,
      evidenceRef: 'inbound:syn-stop',
      policyVersion: 'stop-policy-v1',
    };
    expect(
      evaluateFallbackContact(input({ candidates: [self], directives: [smsStop] })),
    ).toMatchObject({ rejected: [{ reason: 'suppressed' }] });
  });

  it("REQ-COMM-011 EX1: household, guarantor, employer or prior proxy cannot override a patient's safe-contact restriction", () => {
    const restriction: SuppressionDirective = {
      kind: 'unsafe-contact',
      directiveId: 'unsafe-001',
      tenantId: TENANT,
      personRef: PERSON,
      endpointRef: MAIL,
      channel: 'email_notification',
      purpose: 'all',
      effectiveAt: T0,
      evidenceRef: 'evidence:syn-safety-report',
    };
    const decision = evaluateFallbackContact(
      input({
        trigger: 'unsafe-destination',
        directives: [restriction],
        candidates: [
          candidate({ candidateRef: 'c-proxy', relationship: 'proxy', proxyAuthority: authority }),
          candidate({
            candidateRef: 'c-guarantor',
            relationship: 'guarantor',
            guarantorScope: 'financial-and-scheduling',
          }),
          candidate({ candidateRef: 'c-employer', relationship: 'employer' }),
          candidate({
            candidateRef: 'c-household',
            relationship: 'household',
            claimedBasis: ['prior-proxy'],
          }),
        ],
      }),
    );
    expect(decision.outcome).toBe('contact-recovery');
    expect(decision.rejected.map((r) => r.reason)).toEqual([
      'safe-contact-restriction',
      'safe-contact-restriction',
      'safe-contact-restriction',
      'safe-contact-restriction',
    ]);
  });

  it('REQ-COMM-011 EX2: an urgent result with no safe digital channel escalates to clinician-led contact planning', () => {
    const decision = evaluateFallbackContact(
      input({ urgency: 'urgent', trigger: 'unsafe-destination' }),
    );
    expect(decision).toMatchObject({
      outcome: 'contact-recovery',
      work: { risk: 'urgent', ownerHint: 'clinician-led-contact-planning' },
    });
    expect(decision.outcome === 'contact-recovery' && decision.work.reason).toContain(
      'never routine voicemail',
    );
  });

  it('REQ-COMM-017 AC3: a newly verified endpoint re-evaluates old pending notifications and never forwards stale PHI', () => {
    const dispositions = reevaluatePendingOnNewEndpoint({
      newEndpointRef: 'endpoint:syn-mail-0002',
      verifiedAt: T2,
      pending: [
        {
          notificationRef: 'n-phi',
          payloadRef: 'p1',
          contentClass: 'clinical',
          containsPhi: true,
          createdAt: T0,
          relevantUntil: null,
        },
        {
          notificationRef: 'n-stale',
          payloadRef: 'p2',
          contentClass: 'scheduling',
          containsPhi: false,
          createdAt: T0,
          relevantUntil: T1,
        },
        {
          notificationRef: 'n-neutral',
          payloadRef: 'p3',
          contentClass: 'neutral-notification',
          containsPhi: false,
          createdAt: T0,
          relevantUntil: LATER,
        },
        {
          notificationRef: 'n-stale-phi',
          payloadRef: 'p4',
          contentClass: 'clinical',
          containsPhi: true,
          createdAt: T0,
          relevantUntil: T2,
        },
      ],
    });
    expect(dispositions).toEqual([
      {
        notificationRef: 'n-phi',
        action: 'reissue-as-neutral-notification',
        forwardsOriginalPayload: false,
      },
      { notificationRef: 'n-stale', action: 'retire-stale', forwardsOriginalPayload: false },
      {
        notificationRef: 'n-neutral',
        action: 'deliver-to-new-endpoint',
        forwardsOriginalPayload: true,
      },
      { notificationRef: 'n-stale-phi', action: 'retire-stale', forwardsOriginalPayload: false },
    ]);
  });
});

describe('checkProxyReplyScope', () => {
  function input(overrides: Partial<ProxyReplyScopeInput> = {}): ProxyReplyScopeInput {
    return {
      tenantId: TENANT,
      threadId: 'thread-syn-001',
      subjectPersonRef: PERSON,
      audience: { kind: 'proxy', actorRef: PROXY },
      proxyAuthority: authority,
      replyPurpose: 'treatment',
      contentClass: 'scheduling',
      evaluatedAt: T2,
      ...overrides,
    };
  }

  it('REQ-COMM-010 AC3: reply audience and content are checked against proxy scope before sending', () => {
    expect(checkProxyReplyScope(input())).toEqual({ outcome: 'allow' });
    expect(checkProxyReplyScope(input({ contentClass: 'financial' }))).toMatchObject({
      outcome: 'blocked-detail',
      reason: 'proxy-scope-insufficient',
    });
    expect(checkProxyReplyScope(input({ replyPurpose: 'marketing' }))).toMatchObject({
      reason: 'proxy-scope-insufficient',
    });
    expect(
      checkProxyReplyScope(
        input({ audience: { kind: 'patient', actorRef: PERSON }, proxyAuthority: null }),
      ),
    ).toEqual({ outcome: 'allow' });
  });

  it('REQ-COMM-010 EX1: revoked, expired or missing authority blocks detail and routes re-verification', () => {
    const cases: readonly [ProxyAuthority | null, string][] = [
      [{ ...authority, revokedAt: T1 }, 'proxy-revoked'],
      [{ ...authority, expiresAt: T2 }, 'proxy-expired'],
      [{ ...authority, validFrom: LATER }, 'proxy-not-yet-valid'],
      [null, 'proxy-authority-missing'],
    ];
    for (const [proxyAuthority, reason] of cases) {
      expect(checkProxyReplyScope(input({ proxyAuthority }))).toMatchObject({
        outcome: 'blocked-detail',
        reason,
        reverification: { kind: 'identity-reverification', subjectRef: PERSON },
      });
    }
  });

  it('REQ-COMM-010 EX3: proxy access revoked mid-conversation alerts the care team', () => {
    expect(
      checkProxyReplyScope(input({ proxyAuthority: { ...authority, revokedAt: T1 } })),
    ).toMatchObject({
      careTeamAlert: true,
    });
    expect(
      checkProxyReplyScope(input({ proxyAuthority: { ...authority, expiresAt: T2 } })),
    ).toMatchObject({
      careTeamAlert: false,
    });
  });
});
