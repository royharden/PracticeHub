import {
  capabilityRegistryV1,
  CapabilityDeniedError,
  type CapabilityGrant,
  type CapabilityState,
} from '@practicehub/platform-core';
import { describe, expect, it } from 'vitest';

import { invokeEmergencyGuidanceCommand } from './commands/invoke-emergency-guidance.command.js';
import { reconcileMediaSessionCommand } from './commands/reconcile-media-session.command.js';
import { startTelehealthVisitCommand } from './commands/start-telehealth-visit.command.js';
import { observationOnly } from './ports.js';
import {
  createTelehealthHarness,
  CURRENT_FORMS,
  NORTHWIND,
  PATIENT,
  PROVIDER_IL,
  type TelehealthHarness,
} from './testing/recording-ports.js';
import { TELEHEALTH_CAPABILITY_ID } from './types.js';
import { assertEventPayloadSafe } from './visit-workflow.js';

const actor = 'clinician-0001';

async function blockedAt(h: TelehealthHarness, visitNumber: number, startState: string) {
  const planned = await h.plan(visitNumber, 'NV');
  h.clock.advance(60_000);
  const confirmed = await h.workflow.confirmVisitStartLocation(
    NORTHWIND,
    planned.visit.visitId,
    h.fact(startState),
    PATIENT,
  );
  return confirmed;
}

function gatedInput(h: TelehealthHarness, visitId: string, key = h.key('start')) {
  return {
    tenantId: NORTHWIND,
    visitId,
    idempotencyKey: key,
    authorityEpoch: 1,
    capabilityVersion: 1,
    actorRef: actor,
    patientAgreementRef: 'agreement-video-0001',
  };
}

const grants = (state: CapabilityState | null): CapabilityGrant[] =>
  state === null
    ? []
    : [
        {
          capabilityId: TELEHEALTH_CAPABILITY_ID,
          tenantId: NORTHWIND,
          scope: {},
          state,
          sinceEventId: null,
          evidenceRefs: ['synthetic-test'],
          rollbackRef: 'synthetic-test',
          synthetic: true,
        },
      ];

const context = { tenantId: NORTHWIND, scope: { location: 'loc-nv-virtual' } };

describe('planning and pre-start (REQ-TELE-001 AC1/AC2, REQ-TELE-013 AC1)', () => {
  it('plans with a booking fact, records a booking decision that can never start care', async () => {
    const h = createTelehealthHarness();
    const { visit, decision } = await h.plan(1, 'NV');
    expect(visit.state).toBe('planned');
    expect(decision?.trigger).toBe('booking');
    expect(h.events.types()).toContain('telehealth.visit-planned.v1');
    await expect(h.gated.startVideo(gatedInput(h, visit.visitId))).rejects.toMatchObject({
      code: 'INVALID_TRANSITION',
    });
    expect(h.video.effectCalls).toHaveLength(0);
  });

  it('plans without a booking fact and marks mandatory reconfirmation (TELE-004 EX1 seam)', async () => {
    const h = createTelehealthHarness();
    const { visit, decision } = await h.workflow.planVisit({
      tenantId: NORTHWIND,
      patientId: PATIENT,
      visitId: 'visit-0002',
      appointmentId: 'appt-0002',
      providerId: 'provider-nv-0001',
      providerState: 'NV',
      serviceId: 'svc-telehealth-general',
      prescribingRequested: false,
      bookingFact: null,
      actorRef: 'scheduler-0001',
    });
    expect(visit.state).toBe('planned');
    expect(visit.locationReconfirmationRequired).toBe(true);
    expect(decision).toBeNull();
  });

  it('refuses an appointment snapshot that does not echo the visit', async () => {
    const h = createTelehealthHarness();
    await expect(
      h.workflow.planVisit({
        tenantId: NORTHWIND,
        patientId: PATIENT,
        visitId: 'visit-0003',
        appointmentId: 'appt-0003',
        providerId: PROVIDER_IL,
        providerState: 'IL',
        serviceId: 'svc-telehealth-general',
        prescribingRequested: false,
        bookingFact: null,
        actorRef: 'scheduler-0001',
      }),
    ).rejects.toMatchObject({ code: 'RECEIPT_MISMATCH' });
  });

  it('checks in to the waiting room only with a verified identity ref', async () => {
    const h = createTelehealthHarness();
    const { visit } = await h.plan(1);
    await expect(
      h.workflow.checkIn(NORTHWIND, visit.visitId, 'Verified By Staff', actor),
    ).rejects.toMatchObject({ code: 'EVIDENCE_REJECTED' });
    const next = await h.workflow.checkIn(
      NORTHWIND,
      visit.visitId,
      'identity-verification-0001',
      actor,
    );
    expect(next.state).toBe('waiting-room');
  });
});

describe('standard-care start (gated)', () => {
  it('starts video generation 1 on a permitted decision with a durable intent first', async () => {
    const h = createTelehealthHarness();
    const { started } = await h.startPermitted(1);
    expect(started.state).toBe('in-progress-video');
    expect(started.mediaGeneration).toBe(1);
    const sessions = await h.store.listMediaSessions(NORTHWIND, started.visitId);
    expect(sessions.map((s) => s.state)).toEqual(['active']);
    expect(h.video.effectCalls).toHaveLength(1);
    expect(h.events.types()).toEqual(
      expect.arrayContaining([
        'telehealth.media-session-requested.v1',
        'telehealth.media-session-state-changed.v1',
      ]),
    );
  });

  it('never starts when the decision is a hold (no media effect)', async () => {
    const h = createTelehealthHarness();
    const confirmed = await blockedAt(h, 1, 'IL');
    expect(confirmed.visit.state).toBe('held-licensure');
    await expect(h.gated.startVideo(gatedInput(h, confirmed.visit.visitId))).rejects.toMatchObject({
      code: 'INVALID_TRANSITION',
    });
    expect(h.video.effectCalls).toHaveLength(0);
  });

  it('a newer location fact between decision and start supersedes it (start-vs-movement race)', async () => {
    const h = createTelehealthHarness();
    const { visit } = await h.plan(1);
    await h.workflow.confirmVisitStartLocation(NORTHWIND, visit.visitId, h.fact('NV'), PATIENT);
    h.clock.advance(30_000);
    await h.location.appendLocationFact({
      tenantId: NORTHWIND,
      captureId: 'cap-moved',
      contextRef: visit.visitId,
      stage: 'visit-start',
      stateCode: 'IL',
      capturedAt: h.clock.now(),
      source: 'patient-attestation',
      synthetic: true,
    });
    h.clock.advance(30_000);
    await expect(h.gated.startVideo(gatedInput(h, visit.visitId))).rejects.toMatchObject({
      code: 'DECISION_STALE',
    });
    expect(h.video.effectCalls).toHaveLength(0);
  });

  it('an exact same-key replay adds no second effect; a changed input under the key is refused', async () => {
    const h = createTelehealthHarness();
    const { visit } = await h.plan(1);
    await h.workflow.confirmVisitStartLocation(NORTHWIND, visit.visitId, h.fact('NV'), PATIENT);
    const input = gatedInput(h, visit.visitId, 'key-same-start');
    const started = await h.gated.startVideo(input);
    const replayed = await h.gated.startVideo(input);
    expect(replayed.version).toBe(started.version);
    expect(h.video.effectCalls).toHaveLength(1);
    await expect(h.gated.startVideo({ ...input, authorityEpoch: 2 })).rejects.toMatchObject({
      code: 'IDEMPOTENCY_CONFLICT',
    });
    expect(h.video.effectCalls).toHaveLength(1);
  });

  it('X-16 rail unavailable: denied, no phantom session, visit stays ready', async () => {
    const h = createTelehealthHarness();
    const { visit } = await h.plan(1);
    await h.workflow.confirmVisitStartLocation(NORTHWIND, visit.visitId, h.fact('NV'), PATIENT);
    h.video.arm('unavailable');
    await expect(h.gated.startVideo(gatedInput(h, visit.visitId))).rejects.toMatchObject({
      code: 'DECISION_NOT_PERMITTED',
    });
    const after = await h.workflow.load(NORTHWIND, visit.visitId);
    expect(after.state).toBe('ready');
    expect((await h.store.listMediaSessions(NORTHWIND, visit.visitId)).map((s) => s.state)).toEqual(
      ['rejected'],
    );
    expect(h.video.landedEffects()).toBe(0);
    expect(h.audit.records.some((r) => r.decision === 'deny')).toBe(true);
  });

  it('X-02 death after effect: unknown is reconciled by identity, then the replay enters care with ONE effect', async () => {
    const h = createTelehealthHarness();
    const { visit } = await h.plan(1);
    await h.workflow.confirmVisitStartLocation(NORTHWIND, visit.visitId, h.fact('NV'), PATIENT);
    const input = gatedInput(h, visit.visitId, 'key-recovery-start');
    h.video.arm('die-after-effect');
    await expect(h.gated.startVideo(input)).rejects.toMatchObject({ code: 'RECEIPT_MISMATCH' });
    expect((await h.workflow.load(NORTHWIND, visit.visitId)).state).toBe('ready');
    expect(h.workItems.ofType('media-reconciliation')).toHaveLength(1);
    expect(await h.store.listPendingMediaReconciliation(NORTHWIND)).toEqual([visit.visitId]);
    const reconciled = await h.workflow.reconcileMedia(NORTHWIND, visit.visitId, 'operator-0001');
    expect(reconciled).toEqual([{ generation: 1, result: 'landed' }]);
    expect((await h.workflow.load(NORTHWIND, visit.visitId)).state).toBe('ready');
    const started = await h.gated.startVideo(input);
    expect(started.state).toBe('in-progress-video');
    expect(h.video.effectCalls).toHaveLength(1);
    expect(h.video.landedEffects()).toBe(1);
  });
});

describe('media failure, fallback and continuity (REQ-TELE-002, REQ-TELE-013)', () => {
  it('drop -> verified phone -> rejoin keeps ONE visit with immutable legs and a new generation', async () => {
    const h = createTelehealthHarness();
    const { started } = await h.startPermitted(1);
    const session = (await h.store.listMediaSessions(NORTHWIND, started.visitId))[0];
    if (session === undefined) throw new Error('no session');
    h.clock.advance(300_000);
    h.video.emit(
      { ...session, patientId: PATIENT, appointmentId: started.appointmentId },
      'dropped',
      h.clock.now(),
    );
    const synced = await h.workflow.syncMedia(NORTHWIND, started.visitId, actor);
    expect(synced.visit.state).toBe('paused-media-failure');
    const offer = await h.workflow.offerFallback(NORTHWIND, started.visitId);
    if (offer.kind !== 'phone') throw new Error('expected a phone fallback');
    const phone = await h.gated.resumeOnPhone({
      tenantId: NORTHWIND,
      visitId: started.visitId,
      actorRef: actor,
      patientAgreementRef: 'agreement-phone-0001',
      clinicianApprovalRef: 'approval-phone-0001',
      contactRef: offer.contactRef,
    });
    expect(phone.state).toBe('in-progress-phone');
    h.clock.advance(300_000);
    const rejoined = await h.gated.rejoinVideo({
      ...gatedInput(h, started.visitId),
      bothPartiesAvailableRef: 'both-available-0001',
    });
    expect(rejoined.state).toBe('in-progress-video');
    expect(rejoined.mediaGeneration).toBe(2);
    expect(rejoined.visitId).toBe(started.visitId);
    const legs = await h.store.listModalityLegs(NORTHWIND, started.visitId);
    expect(legs.map((l) => [l.modality, l.mediaGeneration])).toEqual([
      ['video', 1],
      ['phone', null],
    ]);
    expect(legs[1]?.verifiedContactRef).toBe(offer.contactRef);
  });

  it('a late event for the obsolete generation is evidence only', async () => {
    const h = createTelehealthHarness();
    const { started } = await h.startPermitted(1);
    const [g1] = await h.store.listMediaSessions(NORTHWIND, started.visitId);
    if (g1 === undefined) throw new Error('no session');
    h.video.emit(
      { ...g1, patientId: PATIENT, appointmentId: started.appointmentId },
      'dropped',
      h.clock.now(),
    );
    await h.workflow.syncMedia(NORTHWIND, started.visitId, actor);
    await h.gated.rejoinVideo({
      ...gatedInput(h, started.visitId),
      bothPartiesAvailableRef: 'both-available-0001',
    });
    h.video.emit(
      { ...g1, patientId: PATIENT, appointmentId: started.appointmentId },
      'dropped',
      h.clock.advance(60_000),
    );
    const synced = await h.workflow.syncMedia(NORTHWIND, started.visitId, actor);
    expect(synced.visit.state).toBe('in-progress-video');
    expect(
      synced.signals.evidenceOnly.some((e) => e.endsWith('callback-obsolete-generation')),
    ).toBe(true);
  });

  it('a callback for another tenant is rejected and never stored', async () => {
    const h = createTelehealthHarness();
    const { started } = await h.startPermitted(1);
    const [g1] = await h.store.listMediaSessions(NORTHWIND, started.visitId);
    if (g1 === undefined) throw new Error('no session');
    h.video.emit(
      { ...g1, patientId: PATIENT, appointmentId: started.appointmentId },
      'dropped',
      h.clock.now(),
      h.clock.now(),
      { tenantId: 'riverbend-synthetic' },
    );
    const synced = await h.workflow.syncMedia(NORTHWIND, started.visitId, actor);
    expect(synced.visit.state).toBe('in-progress-video');
    expect(synced.signals.rejected.some((r) => r.endsWith('callback-wrong-tenant'))).toBe(true);
  });

  it('no verified phone opens manual outreach (TELE-013 EX1)', async () => {
    const h = createTelehealthHarness();
    h.contact.set(PATIENT, 'invalid');
    const { started } = await h.startPermitted(1);
    const [g1] = await h.store.listMediaSessions(NORTHWIND, started.visitId);
    if (g1 === undefined) throw new Error('no session');
    h.video.emit(
      { ...g1, patientId: PATIENT, appointmentId: started.appointmentId },
      'dropped',
      h.clock.now(),
    );
    await h.workflow.syncMedia(NORTHWIND, started.visitId, actor);
    const offer = await h.workflow.offerFallback(NORTHWIND, started.visitId);
    expect(offer.kind).toBe('manual-outreach');
    expect(h.workItems.ofType('manual-outreach')).toHaveLength(1);
  });

  it('both paths failing ends `failed` only with clinician AND WP-040 receipts (TELE-013 EX2)', async () => {
    const h = createTelehealthHarness();
    const { started } = await h.startPermitted(1);
    const [g1] = await h.store.listMediaSessions(NORTHWIND, started.visitId);
    if (g1 === undefined) throw new Error('no session');
    h.video.emit(
      { ...g1, patientId: PATIENT, appointmentId: started.appointmentId },
      'failed',
      h.clock.now(),
    );
    await h.workflow.syncMedia(NORTHWIND, started.visitId, actor);
    const pending = await h.workflow.requireDisposition(
      NORTHWIND,
      started.visitId,
      'reason-unreachable',
      actor,
    );
    expect(pending.state).toBe('disposition-required');
    expect(h.workItems.ofType('continuity-handoff')).toHaveLength(1);
    h.clinical.mode = 'reject';
    await expect(
      h.workflow.recordFailed(NORTHWIND, started.visitId, {
        expectedEncounterVersion: 1,
        reasonRef: 'reason-unreachable',
        actorRef: actor,
      }),
    ).rejects.toMatchObject({ code: 'DISPOSITION_REQUIRED' });
    h.clinical.mode = 'normal';
    const failed = await h.workflow.recordFailed(NORTHWIND, started.visitId, {
      expectedEncounterVersion: 1,
      reasonRef: 'reason-unreachable',
      actorRef: actor,
    });
    expect(failed.state).toBe('failed');
    expect(
      h.scheduling.snapshot().find((a) => a.appointmentId === started.appointmentId)?.status,
    ).toBe('failed-no-show-equivalent');
  });

  it('completion needs a clinician disposition receipt; media ending never completes (TELE-002 EX2)', async () => {
    const h = createTelehealthHarness();
    const { started } = await h.startPermitted(1);
    const [g1] = await h.store.listMediaSessions(NORTHWIND, started.visitId);
    if (g1 === undefined) throw new Error('no session');
    h.video.emit(
      { ...g1, patientId: PATIENT, appointmentId: started.appointmentId },
      'ended',
      h.clock.now(),
    );
    const synced = await h.workflow.syncMedia(NORTHWIND, started.visitId, actor);
    expect(synced.visit.state).toBe('in-progress-video');
    await expect(
      h.workflow.recordCompletion(NORTHWIND, started.visitId, 1, actor),
    ).rejects.toMatchObject({ code: 'DISPOSITION_REQUIRED' });
    await h.workflow.requireDisposition(NORTHWIND, started.visitId, 'reason-care-delivered', actor);
    const completed = await h.workflow.recordCompletion(NORTHWIND, started.visitId, 1, actor);
    expect(completed.state).toBe('completed');
    expect(completed.dispositionRef).toMatch(/^disposition-completed-/);
  });
});

describe('mid-visit location change (REQ-TELE-003, REQ-TELE-007 EX2)', () => {
  it('a move to an unlicensed state pauses first, blocks, hands off and closes interrupted — never completed', async () => {
    const h = createTelehealthHarness();
    const { started } = await h.startPermitted(1);
    h.clock.advance(600_000);
    const moved = await h.workflow.reportLocationChange(
      NORTHWIND,
      started.visitId,
      h.fact('IL'),
      actor,
    );
    expect(moved.visit.state).toBe('paused-location-change');
    expect(moved.decision.outcome).toBe('blocked-license-missing');
    const transitions = await h.store.listTransitions(NORTHWIND, started.visitId);
    expect(
      transitions.find((t) => t.cause === 'reported-location-change')?.evidenceRefs[0],
    ).toMatch(/^interrupted-at:/);
    await expect(
      h.gated.resumeAfterLocationChange({
        ...gatedInput(h, started.visitId),
        clinicianContinuationRef: 'continuation-0001',
      }),
    ).rejects.toMatchObject({ code: 'DECISION_NOT_PERMITTED' });
    const handoff = await h.workflow.recordHandoff(NORTHWIND, started.visitId, {
      expectedEncounterVersion: 1,
      safetyDispositionRef: 'safety-disposition-0001',
      actorRef: actor,
    });
    expect(handoff.visit.state).toBe('handoff-pending');
    const closed = await h.workflow.closeInterrupted(NORTHWIND, started.visitId, {
      handoffAcceptanceRef: 'handoff-accepted-0001',
      expectedEncounterVersion: 2,
      actorRef: actor,
    });
    expect(closed.state).toBe('interrupted');
    await expect(
      h.workflow.recordCompletion(NORTHWIND, started.visitId, 3, actor),
    ).rejects.toMatchObject({ code: 'DISPOSITION_REQUIRED' });
  });

  it('a move to a still-permitted state resumes on the clinician continuation receipt, with no new session', async () => {
    const h = createTelehealthHarness();
    const { started } = await h.startPermitted(1);
    h.clock.advance(600_000);
    const moved = await h.workflow.reportLocationChange(
      NORTHWIND,
      started.visitId,
      h.fact('FL'),
      actor,
    );
    expect(moved.decision.outcome).toBe('permitted');
    expect(moved.visit.state).toBe('paused-location-change');
    const resumed = await h.gated.resumeAfterLocationChange({
      ...gatedInput(h, started.visitId),
      clinicianContinuationRef: 'continuation-0001',
    });
    expect(resumed.state).toBe('in-progress-video');
    expect(h.video.effectCalls).toHaveLength(1);
  });
});

describe('emergency-safety carve-out (REQ-TELE-012, prep 6.3)', () => {
  const guidance = {
    reasonCategory: 'patient-reported-emergency' as const,
    reasonEvidenceRef: 'evidence-emergency-0001',
    actions: ['give-immediate-safety-guidance', 'direct-911'] as const,
    actorRef: actor,
  };

  it('after a hard block allows only safety actions, opens safety + compliance work, ends interrupted', async () => {
    const h = createTelehealthHarness();
    const held = await blockedAt(h, 1, 'IL');
    const invoked = await h.workflow.invokeEmergencyGuidance(NORTHWIND, held.visit.visitId, {
      ...guidance,
      actions: [...guidance.actions],
    });
    expect(invoked.visit.state).toBe('emergency-only');
    expect(h.workItems.ofType('safety-follow-up')).toHaveLength(1);
    expect(h.workItems.ofType('carve-out-compliance-review')).toHaveLength(1);
    await h.workflow.recordEmergencyAction(
      NORTHWIND,
      held.visit.visitId,
      'direct-local-emergency-department',
      actor,
    );
    await expect(
      h.workflow.recordEmergencyAction(NORTHWIND, held.visit.visitId, 'prescribe', actor),
    ).rejects.toMatchObject({ code: 'EMERGENCY_ACTION_FORBIDDEN' });
    await expect(
      h.workflow.requestStandardCareAction(NORTHWIND, held.visit.visitId, 'diagnose', actor),
    ).rejects.toMatchObject({ code: 'STANDARD_CARE_FORBIDDEN' });
    expect(h.workItems.ofType('carve-out-compliance-review').length).toBeGreaterThanOrEqual(3);
    expect(h.video.effectCalls).toHaveLength(0);
    const handoff = await h.workflow.recordHandoff(NORTHWIND, held.visit.visitId, {
      expectedEncounterVersion: 1,
      safetyDispositionRef: 'safety-disposition-0001',
      actorRef: actor,
    });
    expect(handoff.visit.state).toBe('handoff-pending');
    const closed = await h.workflow.closeInterrupted(NORTHWIND, held.visit.visitId, {
      handoffAcceptanceRef: 'ed-accepted-0001',
      expectedEncounterVersion: 2,
      actorRef: actor,
    });
    expect(closed.state).toBe('interrupted');
  });

  it('audits the carve-out: invocation, each allowed action, each refusal, with no media effect', async () => {
    const h = createTelehealthHarness();
    const held = await blockedAt(h, 1, 'IL');
    const visitId = held.visit.visitId;
    const before = h.audit.records.length;
    const invoked = await h.workflow.invokeEmergencyGuidance(NORTHWIND, visitId, {
      ...guidance,
      actions: [...guidance.actions],
    });
    await h.workflow.recordEmergencyAction(NORTHWIND, visitId, 'direct-911', actor);
    await expect(
      h.workflow.recordEmergencyAction(NORTHWIND, visitId, 'prescribe', actor),
    ).rejects.toMatchObject({ code: 'EMERGENCY_ACTION_FORBIDDEN' });
    await expect(
      h.workflow.requestStandardCareAction(NORTHWIND, visitId, 'diagnose', actor),
    ).rejects.toMatchObject({ code: 'STANDARD_CARE_FORBIDDEN' });

    const trail = h.audit.records.slice(before);
    expect(trail.map((r) => [r.action, r.decision])).toEqual([
      ['visit-emergency-guidance-invoked', 'allow'],
      ['emergency-action-direct-911', 'allow'],
      ['emergency-action-refused-prescribe', 'deny'],
      ['standard-care-refused-diagnose', 'deny'],
    ]);
    for (const record of trail) {
      expect(record.tenantId).toBe(NORTHWIND);
      expect(record.visitId).toBe(visitId);
      expect(record.patientId).toBe(PATIENT);
      expect(record.synthetic).toBe(true);
      expect(record.payloadHash).toMatch(/^[0-9a-f]{64}$/);
      // Every carve-out record names the person who acted, never the module.
      expect(record.actorRef).toBe(actor);
    }
    // The invocation record ties the carve-out to the hard block and its stated reason.
    expect(trail[0]?.evidenceRefs).toEqual(
      expect.arrayContaining([
        invoked.guidance.blockedDecisionId,
        guidance.reasonEvidenceRef,
        invoked.guidance.safetyWorkItemRef,
        invoked.guidance.complianceWorkItemRef,
      ]),
    );
    expect(trail[1]?.evidenceRefs).toEqual([actor]);
    expect(trail[2]?.evidenceRefs).toEqual([actor]);
    expect(trail[3]?.evidenceRefs).toEqual([actor, 'reason:state-emergency-only']);
    expect(new Set(h.audit.records.map((r) => r.auditId)).size).toBe(h.audit.records.length);
    expect(h.video.effectCalls).toHaveLength(0);
  });
  it('is not a bypass: refused while standard care is permitted', async () => {
    const h = createTelehealthHarness();
    const { visit } = await h.plan(1);
    await h.workflow.confirmVisitStartLocation(NORTHWIND, visit.visitId, h.fact('NV'), PATIENT);
    await expect(
      h.workflow.invokeEmergencyGuidance(NORTHWIND, visit.visitId, {
        ...guidance,
        actions: [...guidance.actions],
      }),
    ).rejects.toMatchObject({ code: 'INVALID_TRANSITION' });
  });

  it('refuses any action outside the five safety actions at invocation', async () => {
    const h = createTelehealthHarness();
    const held = await blockedAt(h, 1, 'IL');
    await expect(
      h.workflow.invokeEmergencyGuidance(NORTHWIND, held.visit.visitId, {
        ...guidance,
        actions: ['diagnose'] as never,
      }),
    ).rejects.toMatchObject({ code: 'EMERGENCY_ACTION_FORBIDDEN' });
  });

  it('flags repeated carve-out use for compliance review without suppressing records (EX2)', async () => {
    const h = createTelehealthHarness();
    const first = await blockedAt(h, 1, 'IL');
    await h.workflow.invokeEmergencyGuidance(NORTHWIND, first.visit.visitId, {
      ...guidance,
      actions: [...guidance.actions],
    });
    const second = await blockedAt(h, 2, 'IL');
    const again = await h.workflow.invokeEmergencyGuidance(NORTHWIND, second.visit.visitId, {
      ...guidance,
      actions: [...guidance.actions],
    });
    expect(again.guidance.repeatedUseFlagged).toBe(true);
    expect(h.workItems.ofType('repeated-carve-out-review')).toHaveLength(1);
    expect(await h.store.listEmergencyGuidance(NORTHWIND)).toHaveLength(2);
  });
});

describe('blocked routing and licensed reroute (REQ-TELE-001 AC3, REQ-TELE-012 AC2)', () => {
  it('routes to licensed alternatives and reroutes to the IL clinician, who must be re-evaluated', async () => {
    const h = createTelehealthHarness();
    const held = await blockedAt(h, 1, 'IL');
    const routed = await h.workflow.routeBlockedVisit(NORTHWIND, held.visit.visitId, actor);
    expect(routed.visit.state).toBe('blocked');
    expect(routed.alternatives.map((a) => a.slotId)).toEqual([
      'slot-il-telehealth-0001',
      'slot-in-person-0001',
    ]);
    expect(h.workItems.ofType('licensed-provider-routing')).toHaveLength(1);
    const il = routed.alternatives[0];
    if (il === undefined) throw new Error('no alternative');
    const rerouted = await h.workflow.rerouteToAlternative(
      NORTHWIND,
      held.visit.visitId,
      il,
      'IL',
      'key-reroute-0001',
      actor,
    );
    expect(rerouted.state).toBe('planned');
    expect(rerouted.providerId).toBe(PROVIDER_IL);
    expect(rerouted.latestDecisionId).toBeNull();
    expect(h.scheduling.snapshot().find((a) => a.appointmentId === 'appt-0001')?.status).toBe(
      'cancelled',
    );
    h.consent.set(PATIENT, 'IL', {
      status: 'accepted',
      formVersion: CURRENT_FORMS['IL'] ?? 'il',
      capturedAt: '2026-02-01T00:00:00Z',
      channel: 'e-signature',
      actorRef: PATIENT,
      sourceVersion: 1,
      validThrough: '2027-01-01T00:00:00Z',
      observedAt: '2026-03-01T00:00:00Z',
    });
    h.clock.advance(60_000);
    const confirmed = await h.workflow.confirmVisitStartLocation(
      NORTHWIND,
      rerouted.visitId,
      h.fact('IL'),
      PATIENT,
    );
    expect(confirmed.decision.outcome).toBe('permitted');
    expect(confirmed.visit.state).toBe('ready');
  });

  it('a wrong-tenant replacement receipt is refused; a timeout opens reconciliation, not a retry', async () => {
    const h = createTelehealthHarness();
    const held = await blockedAt(h, 1, 'IL');
    const routed = await h.workflow.routeBlockedVisit(NORTHWIND, held.visit.visitId, actor);
    const il = routed.alternatives[0];
    if (il === undefined) throw new Error('no alternative');
    h.scheduling.setMode('wrong-tenant-receipt');
    await expect(
      h.workflow.rerouteToAlternative(
        NORTHWIND,
        held.visit.visitId,
        il,
        'IL',
        'key-reroute-0002',
        actor,
      ),
    ).rejects.toMatchObject({ code: 'RECEIPT_MISMATCH' });
    h.scheduling.setMode('timeout');
    const unknown = await h.workflow.rerouteToAlternative(
      NORTHWIND,
      held.visit.visitId,
      il,
      'IL',
      'key-reroute-0003',
      actor,
    );
    expect(unknown.state).toBe('blocked');
    expect(
      (await h.store.listReconciliations(NORTHWIND, held.visit.visitId)).map((r) => r.kind),
    ).toEqual(['scheduling-replacement-unknown']);
  });
});

describe('override boundary, revalidation and policy review (REQ-TELE-001 AC12, REQ-TELE-010 AC3/EX3)', () => {
  it('a non-evidence override never authorizes care; unapproved bypass is audited and reviewed', async () => {
    const h = createTelehealthHarness();
    const held = await blockedAt(h, 1, 'IL');
    await expect(
      h.workflow.attemptOverride(
        NORTHWIND,
        held.visit.visitId,
        {
          kind: 'deem-licensed',
          approverRef: 'manager-0001',
          approverRole: 'manager',
          reasonRef: 'reason-urgent',
        },
        actor,
      ),
    ).rejects.toMatchObject({ code: 'OVERRIDE_FORBIDDEN' });
    await expect(
      h.workflow.attemptOverride(
        NORTHWIND,
        held.visit.visitId,
        { kind: 'routing', approverRef: null, approverRole: null, reasonRef: null },
        actor,
      ),
    ).rejects.toMatchObject({ code: 'OVERRIDE_FORBIDDEN' });
    expect(h.workItems.ofType('override-compliance-review')).toHaveLength(2);
    expect(
      h.audit.records.filter(
        (r) => r.decision === 'deny' && r.action.startsWith('override-refused'),
      ),
    ).toHaveLength(2);
    expect(
      await h.workflow.attemptOverride(
        NORTHWIND,
        held.visit.visitId,
        {
          kind: 'routing',
          approverRef: 'manager-0001',
          approverRole: 'manager',
          reasonRef: 'reason-route',
        },
        actor,
      ),
    ).toBe('approved-nonclinical');
    expect((await h.workflow.load(NORTHWIND, held.visit.visitId)).state).toBe('held-licensure');
  });

  it('a material rule change re-evaluates every affected pre-start visit and opens owned revalidation work', async () => {
    const h = createTelehealthHarness();
    await h.plan(1);
    await h.plan(2);
    const results = await h.workflow.revalidateAffected(
      NORTHWIND,
      ['visit-0001', 'visit-0002'],
      'rule-change',
      'rule-change-nv-v2',
      actor,
    );
    expect(results).toHaveLength(2);
    expect(h.workItems.ofType('revalidation')).toHaveLength(2);
    expect(
      h.events.types().filter((t) => t === 'telehealth.revalidation-required.v1'),
    ).toHaveLength(2);
  });

  it('an unresolved policy decision opens policy manual review (repair-2 condition 4)', async () => {
    const h = createTelehealthHarness({ policyBound: false });
    const { visit } = await h.plan(1);
    const confirmed = await h.workflow.confirmVisitStartLocation(
      NORTHWIND,
      visit.visitId,
      h.fact('NV'),
      PATIENT,
    );
    expect(confirmed.decision.outcome).toBe('blocked-policy-unresolved');
    expect(h.workItems.ofType('policy-manual-review').length).toBeGreaterThanOrEqual(1);
  });
});

describe('structural protective/gated split (repair-1 Q1 conditions 1-2)', () => {
  it('the protective observation surface has no way to create or join a session', () => {
    const h = createTelehealthHarness();
    const obs = observationOnly(h.video);
    // @ts-expect-error the protective side is structurally unable to create a session
    expect(obs.createSession).toBeUndefined();
    expect((obs as unknown as Record<string, unknown>)['joinSession']).toBeUndefined();
  });

  it('every protective method runs with no grant at all and creates no effect', async () => {
    const h = createTelehealthHarness();
    const { started } = await h.startPermitted(1);
    const effects = h.video.effectCalls.length;
    await h.workflow.reportLocationChange(NORTHWIND, started.visitId, h.fact('IL'), actor);
    await h.workflow.reconcileMedia(NORTHWIND, started.visitId, actor);
    await h.workflow.recordHandoff(NORTHWIND, started.visitId, {
      expectedEncounterVersion: 1,
      safetyDispositionRef: 'safety-0001',
      actorRef: actor,
    });
    await h.workflow.closeInterrupted(NORTHWIND, started.visitId, {
      handoffAcceptanceRef: 'accepted-0001',
      expectedEncounterVersion: 2,
      actorRef: actor,
    });
    expect(h.video.effectCalls.length).toBe(effects);
  });

  it.each([['scaffolded'], ['disabled'], [null]] as const)(
    'with the grant at %s the gated commands deny while ungated equivalents still run',
    async (state) => {
      const h = createTelehealthHarness();
      const held = await blockedAt(h, 1, 'IL');
      const lowered = grants(state);
      const input = {
        workflow: h.workflow,
        tenantId: NORTHWIND,
        visitId: held.visit.visitId,
        guidance: {
          reasonCategory: 'patient-reported-emergency' as const,
          reasonEvidenceRef: 'evidence-emergency-0001',
          actions: ['direct-911' as const],
          actorRef: actor,
        },
      };
      expect(() =>
        invokeEmergencyGuidanceCommand.invoke(capabilityRegistryV1, lowered, context, input),
      ).toThrow(CapabilityDeniedError);
      expect(() =>
        reconcileMediaSessionCommand.invoke(capabilityRegistryV1, lowered, context, {
          workflow: h.workflow,
          tenantId: NORTHWIND,
          visitId: held.visit.visitId,
          actorRef: actor,
        }),
      ).toThrow(CapabilityDeniedError);
      const invoked = await h.workflow.invokeEmergencyGuidance(
        NORTHWIND,
        held.visit.visitId,
        input.guidance,
      );
      expect(invoked.visit.state).toBe('emergency-only');
      expect(await h.workflow.reconcileMedia(NORTHWIND, held.visit.visitId, actor)).toEqual([]);
      expect(h.video.effectCalls).toHaveLength(0);
    },
  );

  it('the gated start is allowed at simulated and denied when lowered', async () => {
    const h = createTelehealthHarness();
    const { visit } = await h.plan(1);
    await h.workflow.confirmVisitStartLocation(NORTHWIND, visit.visitId, h.fact('NV'), PATIENT);
    const start = { actions: h.gated, start: gatedInput(h, visit.visitId) };
    expect(() =>
      startTelehealthVisitCommand.invoke(
        capabilityRegistryV1,
        grants('scaffolded'),
        context,
        start,
      ),
    ).toThrow(CapabilityDeniedError);
    expect(h.video.effectCalls).toHaveLength(0);
    const invocation = startTelehealthVisitCommand.invoke(
      capabilityRegistryV1,
      grants('simulated'),
      context,
      start,
    );
    expect(invocation.decision.allowed).toBe(true);
    expect((await invocation.result).state).toBe('in-progress-video');
  });

  it('a command refuses a context tenant that differs from the visit tenant', async () => {
    const h = createTelehealthHarness();
    const { visit } = await h.plan(1);
    const riverbendGrants = [
      { ...grants('simulated')[0], tenantId: 'riverbend-synthetic' } as CapabilityGrant,
    ];
    const invocation = startTelehealthVisitCommand.invoke(
      capabilityRegistryV1,
      riverbendGrants,
      { tenantId: 'riverbend-synthetic', scope: {} },
      { actions: h.gated, start: gatedInput(h, visit.visitId) },
    );
    await expect(invocation.result).rejects.toMatchObject({ code: 'EVIDENCE_REJECTED' });
  });
});

describe('event payloads carry refs only (prep 5.1)', () => {
  it('refuses a raw phone number or narrative', () => {
    expect(() => assertEventPayloadSafe({ contact: '7025551234' })).toThrow(/opaque ref/);
    expect(() => assertEventPayloadSafe({ note: 'patient reports chest pain' })).toThrow(
      /opaque ref/,
    );
    expect(() =>
      assertEventPayloadSafe({ contactRef: 'endpoint-patient-0001-phone' }),
    ).not.toThrow();
  });
});
