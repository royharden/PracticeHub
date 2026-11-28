import { consentPurposes } from '@practicehub/consent';
import { describe, expect, it } from 'vitest';

import {
  SuppressionInvariantError,
  applyReenableSignal,
  evaluateSuppression,
  nonReenablingSignals,
  pendingOrigins,
  planStopChannelSwitch,
  planSuppressionPropagation,
  sweepPostSuppression,
  type PendingSend,
  type SentRecord,
  type StopChannelSwitchInput,
  type StopDirective,
} from './suppression.js';
import {
  threadChannels,
  type SuppressionCheckInput,
  type SuppressionDirective,
} from './v2-contract.js';

const TENANT = 'northwind-synthetic';
const PERSON = 'person:syn-0001';
const OTHER = 'person:syn-0002';
const PHONE = 'endpoint:syn-phone-0001';
const PHONE_2 = 'endpoint:syn-phone-0002';
const PORTAL = 'endpoint:syn-portal-0001';
const EFFECTIVE = '2026-03-02T15:00:00.000Z';
const JUST_BEFORE = '2026-03-02T14:59:59.999Z';
const EARLIER = '2026-03-02T09:00:00.000Z';
const AFTER = '2026-03-02T15:30:00.000Z';
const SWEPT = '2026-03-03T06:00:00.000Z';

function check(overrides: Partial<SuppressionCheckInput> = {}): SuppressionCheckInput {
  return {
    tenantId: TENANT,
    personRef: PERSON,
    endpointRef: PHONE,
    channel: 'sms',
    purpose: 'treatment',
    urgency: 'routine',
    attemptAt: AFTER,
    ...overrides,
  };
}

function stop(overrides: Partial<StopDirective> = {}): StopDirective {
  return {
    kind: 'stop',
    directiveId: 'stop-001',
    tenantId: TENANT,
    personRef: PERSON,
    endpointRef: null,
    channel: 'sms',
    purpose: 'marketing',
    effectiveAt: EFFECTIVE,
    evidenceRef: 'evidence:syn-inbound-stop-001',
    policyVersion: 'stop-policy-v1',
    ...overrides,
  };
}

const deceased: SuppressionDirective = {
  kind: 'deceased-suppression',
  directiveId: 'deceased-001',
  tenantId: TENANT,
  personRef: PERSON,
  effectiveAt: EFFECTIVE,
  evidenceRef: 'evidence:syn-death-confirmation-001',
  vendorSidePropagationRequired: true,
  gracePeriodSends: 0,
};

function suppressed(
  input: SuppressionCheckInput,
  directives: readonly SuppressionDirective[],
): boolean {
  return evaluateSuppression(input, directives).suppressed;
}

function pendingItem(overrides: Partial<PendingSend> = {}): PendingSend {
  return {
    tenantId: TENANT,
    intentKey: 'intent-001',
    rail: 'RAIL-003',
    personRef: PERSON,
    endpointRef: PHONE,
    channel: 'sms',
    purpose: 'marketing',
    urgency: 'routine',
    scheduledAt: AFTER,
    state: 'queued',
    sentAt: null,
    origin: 'direct',
    ...overrides,
  };
}

function sentRecord(overrides: Partial<SentRecord> = {}): SentRecord {
  return {
    tenantId: TENANT,
    intentKey: 'intent-sent-001',
    threadId: 'thread-syn-001',
    rail: 'local-queue',
    personRef: PERSON,
    endpointRef: PHONE,
    channel: 'sms',
    purpose: 'marketing',
    urgency: 'routine',
    sentAt: AFTER,
    receiptRef: 'receipt:syn-001',
    ...overrides,
  };
}

describe('evaluateSuppression: STOP scope', () => {
  it('REQ-COMM-005 AC3: a marketing STOP never blocks treatment', () => {
    const directives = [stop({ purpose: 'marketing' })];
    expect(suppressed(check({ purpose: 'marketing' }), directives)).toBe(true);
    expect(suppressed(check({ purpose: 'treatment' }), directives)).toBe(false);
    expect(suppressed(check({ purpose: 'treatment', urgency: 'urgent' }), directives)).toBe(false);
  });

  it('REQ-COMM-030 AC3: a STOP to a win-back text suppresses only marketing; transactional continues', () => {
    const directives = [stop({ purpose: 'marketing' })];
    expect(suppressed(check({ purpose: 'payment' }), directives)).toBe(false);
    expect(suppressed(check({ purpose: 'operations' }), directives)).toBe(false);
  });

  it('REQ-COMM-005 AC1: eligibility changes exactly at the effective time (zero grace)', () => {
    const directives = [stop({ purpose: 'marketing' })];
    expect(suppressed(check({ purpose: 'marketing', attemptAt: JUST_BEFORE }), directives)).toBe(
      false,
    );
    expect(suppressed(check({ purpose: 'marketing', attemptAt: EFFECTIVE }), directives)).toBe(
      true,
    );
  });

  it('REQ-COMM-022 EX1: an ambiguous STOP blocks every purpose except urgent treatment, never narrowly', () => {
    const directives = [stop({ purpose: 'all-non-essential' })];
    for (const purpose of consentPurposes) {
      expect(suppressed(check({ purpose, urgency: 'routine' }), directives)).toBe(true);
    }
    for (const purpose of ['marketing', 'payment', 'operations'] as const) {
      expect(suppressed(check({ purpose, urgency: 'urgent' }), directives)).toBe(true);
    }
    expect(suppressed(check({ purpose: 'treatment', urgency: 'urgent' }), directives)).toBe(false);
  });

  it('REQ-COMM-022 AC4: STOP scope is channel-precise; `all` blocks every channel', () => {
    expect(
      suppressed(check({ purpose: 'marketing', channel: 'email_notification' }), [stop()]),
    ).toBe(false);
    const all = [stop({ channel: 'all', purpose: 'all' })];
    for (const channel of threadChannels) {
      expect(suppressed(check({ channel, urgency: 'urgent' }), all)).toBe(true);
    }
  });

  it('REQ-COMM-013 EX1: an endpoint-scoped STOP blocks every person on that endpoint', () => {
    const directives = [stop({ personRef: null, endpointRef: PHONE, purpose: 'all' })];
    expect(suppressed(check({ personRef: OTHER }), directives)).toBe(true);
    expect(suppressed(check({ personRef: null }), directives)).toBe(true);
    expect(suppressed(check({ endpointRef: PHONE_2 }), directives)).toBe(false);
  });

  it('REQ-COMM-005 AC1: a person-scoped STOP follows the person to every endpoint on its channel', () => {
    const directives = [stop({ purpose: 'all' })];
    expect(suppressed(check({ endpointRef: PHONE_2 }), directives)).toBe(true);
    expect(suppressed(check({ personRef: OTHER }), directives)).toBe(false);
  });

  it('REQ-COMM-022 AC1: a directive of another tenant never applies', () => {
    const directives = [stop({ tenantId: 'southwind-synthetic', purpose: 'all' })];
    expect(suppressed(check(), directives)).toBe(false);
  });

  it('REQ-COMM-005 AC1: a STOP must scope a person and/or endpoint and record its policy version', () => {
    expect(() =>
      evaluateSuppression(check(), [stop({ personRef: null, endpointRef: null })]),
    ).toThrow(SuppressionInvariantError);
    expect(() => evaluateSuppression(check(), [stop({ policyVersion: '' })])).toThrow(
      SuppressionInvariantError,
    );
  });
});

describe('evaluateSuppression: containment directives', () => {
  it('REQ-COMM-042 EX2: deceased suppression blocks every channel, purpose and urgency with zero grace', () => {
    for (const channel of threadChannels) {
      for (const purpose of consentPurposes) {
        for (const urgency of ['routine', 'urgent'] as const) {
          expect(
            suppressed(check({ channel, purpose, urgency, attemptAt: EFFECTIVE }), [deceased]),
          ).toBe(true);
        }
      }
    }
    expect(suppressed(check({ attemptAt: JUST_BEFORE }), [deceased])).toBe(false);
    expect(suppressed(check({ personRef: OTHER }), [deceased])).toBe(false);
  });

  it('REQ-COMM-042 EX2: a deceased directive with a grace period is refused as malformed', () => {
    const graced = { ...deceased, gracePeriodSends: 1 } as unknown as SuppressionDirective;
    expect(() => evaluateSuppression(check(), [graced])).toThrow(SuppressionInvariantError);
  });

  it('REQ-COMM-013 AC1: an endpoint dispute blocks the listed persons on that endpoint only', () => {
    const dispute: SuppressionDirective = {
      kind: 'endpoint-dispute',
      directiveId: 'dispute-001',
      tenantId: TENANT,
      endpointRef: PHONE,
      suppressPersonRefs: [PERSON],
      effectiveAt: EFFECTIVE,
      evidenceRef: 'evidence:syn-dispute-001',
      resumeRequires: 'human-endpoint-ownership-resolution',
    };
    expect(evaluateSuppression(check({ urgency: 'urgent' }), [dispute]).kinds).toEqual([
      'endpoint-dispute',
    ]);
    expect(suppressed(check({ endpointRef: PHONE_2 }), [dispute])).toBe(false);
    expect(suppressed(check({ personRef: OTHER }), [dispute])).toBe(false);
  });

  it('REQ-COMM-013 AC1 / REQ-COMM-037 EX2: wrong-person freeze and recycled endpoint block patient-specific sends on that endpoint', () => {
    const freeze: SuppressionDirective = {
      kind: 'wrong-person-freeze',
      directiveId: 'freeze-001',
      tenantId: TENANT,
      endpointRef: PHONE,
      personRef: PERSON,
      effectiveAt: EFFECTIVE,
      evidenceRef: 'evidence:syn-freeze-001',
    };
    const recycled: SuppressionDirective = {
      kind: 'recycled-endpoint',
      directiveId: 'recycled-001',
      tenantId: TENANT,
      endpointRef: PHONE,
      priorPersonRef: PERSON,
      effectiveAt: EFFECTIVE,
      evidenceRef: 'evidence:syn-recycle-001',
    };
    for (const directive of [freeze, recycled]) {
      expect(suppressed(check({ urgency: 'urgent' }), [directive])).toBe(true);
      expect(suppressed(check({ personRef: OTHER }), [directive])).toBe(true);
      expect(suppressed(check({ personRef: null }), [directive])).toBe(false);
      expect(suppressed(check({ endpointRef: PHONE_2 }), [directive])).toBe(false);
    }
  });

  it('REQ-COMM-011 AC1: an unsafe-contact report suppresses its name-channel-purpose immediately, urgency included', () => {
    const unsafe: SuppressionDirective = {
      kind: 'unsafe-contact',
      directiveId: 'unsafe-001',
      tenantId: TENANT,
      personRef: PERSON,
      endpointRef: null,
      channel: 'email_notification',
      purpose: 'treatment',
      effectiveAt: EFFECTIVE,
      evidenceRef: 'evidence:syn-safety-report-001',
    };
    expect(suppressed(check({ channel: 'email_notification', urgency: 'urgent' }), [unsafe])).toBe(
      true,
    );
    expect(suppressed(check({ channel: 'sms' }), [unsafe])).toBe(false);
    expect(suppressed(check({ channel: 'email_notification', purpose: 'payment' }), [unsafe])).toBe(
      false,
    );
  });

  it('REQ-COMM-005 AC2: every matching directive id and kind is reported; the more restrictive wins', () => {
    const decision = evaluateSuppression(check({ purpose: 'marketing' }), [
      stop({ directiveId: 'stop-b' }),
      deceased,
      stop({ directiveId: 'stop-a', purpose: 'treatment' }),
    ]);
    expect(decision).toEqual({
      suppressed: true,
      directiveIds: ['deceased-001', 'stop-b'],
      kinds: ['deceased-suppression', 'stop'],
    });
  });
});

describe('re-opt-in', () => {
  it('REQ-COMM-024 EX2: an inbound message (or any other non-deliberate signal) after STOP never re-enables sending', () => {
    const directives = [stop({ purpose: 'all' })];
    for (const kind of nonReenablingSignals) {
      const outcome = applyReenableSignal(directives, {
        kind,
        tenantId: TENANT,
        evidenceRef: `evidence:syn-${kind}`,
        occurredAt: AFTER,
      });
      expect(outcome.outcome).toBe('refused');
      expect(suppressed(check(), outcome.directives)).toBe(true);
    }
  });

  it('REQ-COMM-024 EX2: only an explicit, logged re-enable lifts the STOP', () => {
    const directives = [stop({ purpose: 'all' }), deceased];
    const explicit = {
      kind: 'explicit-reenable' as const,
      tenantId: TENANT,
      stopDirectiveId: 'stop-001',
      actorRef: 'staff:syn-guide-01',
      evidenceRef: 'evidence:syn-verbal-reoptin-001',
      auditRef: 'audit:syn-consent-grant-001',
      occurredAt: AFTER,
    };
    const lifted = applyReenableSignal([stop({ purpose: 'all' })], explicit);
    expect(lifted.outcome).toBe('reenabled');
    expect(suppressed(check(), lifted.directives)).toBe(false);
    expect(() => applyReenableSignal(directives, { ...explicit, auditRef: '' })).toThrow(
      SuppressionInvariantError,
    );
    expect(applyReenableSignal(directives, { ...explicit, occurredAt: JUST_BEFORE }).outcome).toBe(
      'refused',
    );
    const deceasedLift = applyReenableSignal(directives, {
      ...explicit,
      stopDirectiveId: 'deceased-001',
    });
    expect(deceasedLift).toMatchObject({ outcome: 'refused', reason: 'not-a-stop-directive' });
  });
});

describe('planSuppressionPropagation', () => {
  it('REQ-COMM-022 AC3: cancels unsent matching work on RAIL-003, RAIL-004, RAIL-009 and local queues with vendor-side requests', () => {
    const pending = (['RAIL-003', 'RAIL-004', 'RAIL-009', 'local-queue'] as const).map((rail, i) =>
      pendingItem({
        intentKey: `intent-${rail}`,
        rail,
        channel: rail === 'RAIL-009' ? 'email_notification' : 'sms',
        purpose: consentPurposes[i % consentPurposes.length] ?? 'treatment',
      }),
    );
    const plan = planSuppressionPropagation(deceased, pending);
    expect(plan.cancelled.map((c) => c.intentKey)).toEqual([
      'intent-RAIL-003',
      'intent-RAIL-004',
      'intent-RAIL-009',
      'intent-local-queue',
    ]);
    expect(plan.vendorCancellationRequests.map((r) => [r.railId, r.request])).toEqual([
      ['RAIL-003', 'cancel-unsent'],
      ['RAIL-004', 'cancel-unsent'],
      ['RAIL-009', 'cancel-unsent'],
    ]);
    expect(plan.vendorSidePropagationRequired).toBe(true);
    expect(plan.untouched).toEqual([]);
  });

  it('REQ-COMM-005 EX1/EX2: no origin or scheduled timestamp supersedes a newer revocation', () => {
    const pending = pendingOrigins.flatMap((origin) =>
      [EARLIER, EFFECTIVE, AFTER].map((scheduledAt) =>
        pendingItem({ intentKey: `${origin}@${scheduledAt}`, origin, scheduledAt }),
      ),
    );
    const plan = planSuppressionPropagation(stop(), pending);
    expect(plan.cancelled).toHaveLength(pending.length);
    expect(plan.untouched).toEqual([]);
  });

  it('REQ-COMM-005 AC4: independently requested treatment and operations work stays untouched', () => {
    const plan = planSuppressionPropagation(stop({ purpose: 'marketing' }), [
      pendingItem({ intentKey: 'mk', purpose: 'marketing' }),
      pendingItem({ intentKey: 'tx', purpose: 'treatment' }),
      pendingItem({ intentKey: 'op', purpose: 'operations', rail: 'RAIL-004' }),
      pendingItem({ intentKey: 'other-tenant', tenantId: 'southwind-synthetic' }),
    ]);
    expect(plan.cancelled.map((c) => c.intentKey)).toEqual(['mk']);
    expect(plan.untouched).toEqual(['tx', 'op', 'other-tenant']);
  });

  it('REQ-COMM-043 EX3: a STOP mid-broadcast suppresses every not-yet-sent message to that recipient', () => {
    const plan = planSuppressionPropagation(stop({ purpose: 'marketing' }), [
      pendingItem({ intentKey: 'wave-1', state: 'sent', sentAt: JUST_BEFORE }),
      pendingItem({ intentKey: 'wave-2', origin: 'list-import' }),
      pendingItem({ intentKey: 'wave-3', origin: 'scheduled-send', rail: 'RAIL-004' }),
    ]);
    expect(plan.cancelled.map((c) => c.intentKey)).toEqual(['wave-2', 'wave-3']);
  });

  it('REQ-COMM-011 AC2: sent items are listed for incident assessment, never cancelled or deleted', () => {
    const plan = planSuppressionPropagation(deceased, [
      pendingItem({ intentKey: 'sent-before', state: 'sent', sentAt: EARLIER }),
      pendingItem({ intentKey: 'sent-after', state: 'sent', sentAt: EFFECTIVE, rail: 'RAIL-009' }),
    ]);
    expect(plan.cancelled).toEqual([]);
    expect(plan.incidentAssessment).toEqual([
      {
        intentKey: 'sent-before',
        rail: 'RAIL-003',
        sentAt: EARLIER,
        sentAtOrAfterEffective: false,
      },
      {
        intentKey: 'sent-after',
        rail: 'RAIL-009',
        sentAt: EFFECTIVE,
        sentAtOrAfterEffective: true,
      },
    ]);
  });

  it('REQ-COMM-005 AC2: in-flight conflicting state enters reconciliation with a vendor-side cancel', () => {
    const plan = planSuppressionPropagation(stop(), [
      pendingItem({ intentKey: 'in-flight', state: 'attempting', rail: 'RAIL-004' }),
    ]);
    expect(plan.reconciliation).toEqual([
      { intentKey: 'in-flight', rail: 'RAIL-004', reason: 'in-flight-during-suppression' },
    ]);
    expect(plan.vendorCancellationRequests).toMatchObject([
      { railId: 'RAIL-004', request: 'cancel-in-flight', directiveId: 'stop-001' },
    ]);
    expect(plan.cancelled).toEqual([]);
  });

  it('REQ-COMM-022 AC2: vendor-side propagation is flagged only when a vendor queue holds work (deceased always)', () => {
    const local = [pendingItem({ rail: 'local-queue' })];
    expect(planSuppressionPropagation(stop(), local).vendorSidePropagationRequired).toBe(false);
    expect(planSuppressionPropagation(deceased, []).vendorSidePropagationRequired).toBe(true);
    expect(() =>
      planSuppressionPropagation(stop(), [pendingItem(), pendingItem({ purpose: 'treatment' })]),
    ).toThrow(SuppressionInvariantError);
  });
});

describe('sweepPostSuppression', () => {
  it('REQ-COMM-005 AC5: a send after revocation is preserved and opens a scoped incident', () => {
    const sweep = sweepPostSuppression(
      [
        sentRecord({ intentKey: 'leaked' }),
        sentRecord({ intentKey: 'before', sentAt: JUST_BEFORE }),
        sentRecord({ intentKey: 'treatment', purpose: 'treatment' }),
      ],
      [stop()],
      SWEPT,
    );
    expect(sweep.leaks).toEqual([
      {
        intentKey: 'leaked',
        directiveId: 'stop-001',
        kind: 'stop',
        rail: 'local-queue',
        sentAt: AFTER,
        effectiveAt: EFFECTIVE,
        vendorSide: false,
        preserved: true,
      },
    ]);
    expect(sweep.incidents).toHaveLength(1);
    expect(sweep.incidents[0]).toMatchObject({
      kind: 'suppression-leak-incident',
      subjectRef: PERSON,
      ownerHint: 'compliance-privacy-officer',
      evidenceRefs: ['evidence:syn-inbound-stop-001', 'receipt:syn-001'],
      openedAt: SWEPT,
    });
  });

  it('REQ-COMM-024 AC2/EX1: the sweep detects a vendor-side leak and routes it to IT/security', () => {
    const sweep = sweepPostSuppression(
      [sentRecord({ intentKey: 'vendor-retry', rail: 'RAIL-003', purpose: 'treatment' })],
      [deceased],
      SWEPT,
    );
    expect(sweep.leaks[0]?.vendorSide).toBe(true);
    expect(sweep.incidents[0]).toMatchObject({
      ownerHint: 'it-security-vendor-remediation',
      risk: 'critical',
    });
    expect(sweep.incidents[0]?.reason).toContain('vendor');
    const again = sweepPostSuppression(
      [sentRecord({ intentKey: 'vendor-retry', rail: 'RAIL-003', purpose: 'treatment' })],
      [deceased],
      SWEPT,
    );
    expect(again.incidents[0]?.idempotencyKey).toBe(sweep.incidents[0]?.idempotencyKey);
  });
});

describe('planStopChannelSwitch', () => {
  function switchInput(overrides: Partial<StopChannelSwitchInput> = {}): StopChannelSwitchInput {
    return {
      tenantId: TENANT,
      threadId: 'thread-syn-001',
      personRef: PERSON,
      matterRef: 'matter:syn-lab-followup-001',
      stop: stop({ purpose: 'all-non-essential' }),
      urgency: 'routine',
      stopConfirmationsSent: 0,
      confirmationPermitted: true,
      candidates: [
        { channel: 'sms', endpointRef: PHONE, consented: true, available: true },
        { channel: 'voice', endpointRef: PHONE, consented: false, available: true },
        { channel: 'secure_portal', endpointRef: PORTAL, consented: true, available: true },
      ],
      directives: [],
      detectedAt: EFFECTIVE,
      continueWithinMinutes: 60,
      ownerHint: 'role:nurse',
      ...overrides,
    };
  }

  it('REQ-COMM-023 AC1: texting halts and the open matter continues via an allowed channel within a bound', () => {
    const plan = planStopChannelSwitch(switchInput());
    expect(plan.textingHalted).toBe(true);
    expect(plan.continuation).toEqual({
      channel: 'secure_portal',
      endpointRef: PORTAL,
      matterRef: 'matter:syn-lab-followup-001',
      dueAt: '2026-03-02T16:00:00.000Z',
      ownerHint: 'role:nurse',
    });
    expect(plan.escalation).toBeNull();
  });

  it('REQ-COMM-023 AC1: a continuation channel blocked by another directive is skipped', () => {
    const unsafePortal: SuppressionDirective = {
      kind: 'unsafe-contact',
      directiveId: 'unsafe-portal',
      tenantId: TENANT,
      personRef: PERSON,
      endpointRef: PORTAL,
      channel: 'secure_portal',
      purpose: 'all',
      effectiveAt: EARLIER,
      evidenceRef: 'evidence:syn-unsafe-portal',
    };
    const plan = planStopChannelSwitch(switchInput({ directives: [unsafePortal] }));
    expect(plan.continuation).toBeNull();
    expect(plan.escalation?.kind).toBe('no-reachable-channel');
  });

  it('REQ-COMM-023 AC2: at most one STOP confirmation is sent', () => {
    expect(planStopChannelSwitch(switchInput()).stopConfirmation).toBe('send-single-confirmation');
    expect(planStopChannelSwitch(switchInput({ stopConfirmationsSent: 1 })).stopConfirmation).toBe(
      'already-confirmed',
    );
    expect(
      planStopChannelSwitch(switchInput({ confirmationPermitted: false })).stopConfirmation,
    ).toBe('not-permitted');
  });

  it('REQ-COMM-023 AC3: the channel switch is logged against the original clinical matter', () => {
    expect(planStopChannelSwitch(switchInput()).matterLog).toEqual({
      matterRef: 'matter:syn-lab-followup-001',
      event: 'continued-via-allowed-channel',
      stopDirectiveId: 'stop-001',
      at: EFFECTIVE,
    });
  });

  it('REQ-COMM-023 EX1: no consented channel opens a no-reachable-channel escalation, never a drop', () => {
    const plan = planStopChannelSwitch(
      switchInput({
        candidates: [
          { channel: 'sms', endpointRef: PHONE, consented: true, available: true },
          {
            channel: 'email_notification',
            endpointRef: 'endpoint:syn-mail',
            consented: false,
            available: true,
          },
          { channel: 'secure_portal', endpointRef: PORTAL, consented: true, available: false },
        ],
      }),
    );
    expect(plan.continuation).toBeNull();
    expect(plan.escalation).toMatchObject({
      kind: 'no-reachable-channel',
      subjectRef: PERSON,
      ownerHint: 'practice-manager-physician-review',
      risk: 'urgent',
    });
    expect(plan.matterLog?.event).toBe('no-reachable-channel');
  });

  it('REQ-COMM-023 EX2: inbound after STOP remains readable for safety triage', () => {
    expect(planStopChannelSwitch(switchInput()).inboundRemainsReadable).toBe(true);
    const noMatter = planStopChannelSwitch(switchInput({ matterRef: null }));
    expect(noMatter).toMatchObject({ textingHalted: true, continuation: null, escalation: null });
  });
});
