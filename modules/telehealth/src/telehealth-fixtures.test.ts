/**
 * Four-class fixture runner for REQ-TELE-001..013. Every case executes through
 * createTelehealthHarness over real VisitWorkflow + GatedTelehealthActions.
 * Unknown ops fail at load (review-009); the dispatcher throws on default.
 */
import { fileURLToPath } from 'node:url';

import {
  capabilityRegistryV1,
  CapabilityDeniedError,
  type CapabilityGrant,
  type CapabilityState,
} from '@practicehub/platform-core';
import { loadRequirementFixturePack, requiredFixtureClasses } from '@practicehub/testkit';
import { describe, expect, it } from 'vitest';

import { invokeEmergencyGuidanceCommand } from './commands/invoke-emergency-guidance.command.js';
import { reconcileMediaSessionCommand } from './commands/reconcile-media-session.command.js';
import { startTelehealthVisitCommand } from './commands/start-telehealth-visit.command.js';
import {
  createTelehealthHarness,
  CURRENT_FORMS,
  NORTHWIND,
  PATIENT,
  type TelehealthHarness,
} from './testing/recording-ports.js';
import { TELEHEALTH_CAPABILITY_ID, type StandardCareDecision, type VisitState } from './types.js';

const fixturesDirectory = fileURLToPath(new URL('../fixtures', import.meta.url));
const actor = 'clinician-0001';

const acceptedOps = [
  'plan-booking',
  'plan-no-booking',
  'check-in',
  'confirm-start',
  'start-video',
  'start-video-denied',
  'home-proxy-block',
  'movement-pause',
  'corroboration-conflict',
  'no-confirmation-block',
  'emergency-ungated',
  'gated-emergency-denied',
  'gated-reconcile-denied',
  'fallback-phone',
  'rejoin-video',
  'require-disposition',
  'close-interrupted',
  'record-failed',
  'evidence-correction-only',
  'consent-mismatch-block',
  'license-mismatch-block',
  'phone-without-location',
] as const;

type FixtureOp = (typeof acceptedOps)[number];

interface FixtureCase {
  readonly name: string;
  readonly op: FixtureOp;
  readonly visitNumber?: number;
  readonly bookingState?: string | null;
  readonly startState?: string | null;
  readonly startSource?: string;
  readonly moveState?: string | null;
  readonly identityRef?: string;
  readonly denyReason?: 'held' | 'stale' | 'capability-lowered' | 'unavailable';
  readonly capabilityState?: 'simulated' | 'scaffolded' | 'disabled' | null;
  readonly resume?: boolean;
  readonly route?: boolean;
  readonly applyCorrection?: boolean;
  readonly recover?: boolean;
  readonly checkIn?: boolean;
  readonly replay?: boolean;
  readonly via?: 'emergency' | 'movement';
  readonly mediaEvent?: 'dropped' | 'failed' | 'ended';
  readonly complete?: boolean;
  readonly fail?: boolean;
  readonly expectVisitState?: VisitState;
  readonly expectOutcome?: StandardCareDecision;
  readonly expectError?: string;
  readonly expectMediaEffects?: number;
  readonly expectMediaGeneration?: number;
  readonly expectReconfirmationRequired?: boolean;
  readonly expectAppointmentStatus?: string;
  readonly expectWorkItemType?: string;
  readonly expectReasons?: readonly string[];
  readonly expectInterruption?: boolean;
}

interface TelehealthFixture {
  readonly synthetic: true;
  readonly requirementId: string;
  readonly class: string;
  readonly cases: readonly FixtureCase[];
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

const capabilityContext = { tenantId: NORTHWIND, scope: { location: 'loc-nv-virtual' } };

const inferentialSources = [
  'home-address',
  'billing-address',
  'phone-number',
  'ip-address',
] as const;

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

function ilConsent(h: TelehealthHarness): void {
  h.consent.set(PATIENT, 'IL', {
    status: 'accepted',
    formVersion: CURRENT_FORMS['IL'] ?? 'il-tele-v1',
    capturedAt: '2026-02-01T00:00:00Z',
    channel: 'e-signature',
    actorRef: PATIENT,
    sourceVersion: 1,
    validThrough: '2027-01-01T00:00:00Z',
    observedAt: '2026-03-01T00:00:00Z',
  });
}

async function planCase(
  h: TelehealthHarness,
  fixtureCase: FixtureCase,
  booking: string | null | undefined,
): Promise<{ visitId: string }> {
  const visitNumber = fixtureCase.visitNumber ?? 1;
  const planned = await h.plan(visitNumber, booking === undefined ? 'NV' : booking);
  if (fixtureCase.checkIn === true) {
    await h.workflow.checkIn(NORTHWIND, planned.visit.visitId, 'identity-verification-0001', actor);
  }
  return { visitId: planned.visit.visitId };
}

async function confirmAt(
  h: TelehealthHarness,
  visitId: string,
  state: string | null,
  source = 'patient-attestation',
): Promise<{ visitState: VisitState; outcome: StandardCareDecision; reasons: readonly string[] }> {
  h.clock.advance(60_000);
  const confirmed = await h.workflow.confirmVisitStartLocation(
    NORTHWIND,
    visitId,
    h.fact(state, source),
    PATIENT,
  );
  return {
    visitState: confirmed.visit.state,
    outcome: confirmed.decision.outcome,
    reasons: confirmed.decision.reasons,
  };
}

function appointmentStatus(h: TelehealthHarness, visitId: string): string | undefined {
  const appointmentId = visitId.replace('visit-', 'appt-');
  return h.scheduling.snapshot().find((row) => row.appointmentId === appointmentId)?.status;
}

function assertOptional(
  h: TelehealthHarness,
  fixtureCase: FixtureCase,
  visitId: string | null,
): void {
  if (fixtureCase.expectMediaEffects !== undefined) {
    expect(h.video.effectCalls).toHaveLength(fixtureCase.expectMediaEffects);
  }
  if (fixtureCase.expectWorkItemType !== undefined) {
    expect(h.workItems.ofType(fixtureCase.expectWorkItemType as never).length).toBeGreaterThan(0);
  }
  if (fixtureCase.expectAppointmentStatus !== undefined && visitId !== null) {
    expect(appointmentStatus(h, visitId)).toBe(fixtureCase.expectAppointmentStatus);
  }
}

async function emitAndSync(
  h: TelehealthHarness,
  visitId: string,
  kind: 'dropped' | 'failed' | 'ended',
): Promise<void> {
  const sessions = await h.store.listMediaSessions(NORTHWIND, visitId);
  const session = sessions[0];
  if (session === undefined) throw new Error('fixture expected a media session');
  h.clock.advance(300_000);
  h.video.emit(
    { ...session, patientId: PATIENT, appointmentId: visitId.replace('visit-', 'appt-') },
    kind,
    h.clock.now(),
  );
  await h.workflow.syncMedia(NORTHWIND, visitId, actor);
}

async function runFixtureCase(fixtureCase: FixtureCase): Promise<void> {
  const h = createTelehealthHarness({ visits: 12 });
  const visitNumber = fixtureCase.visitNumber ?? 1;
  const startState = fixtureCase.startState === undefined ? 'NV' : fixtureCase.startState;
  const bookingState = fixtureCase.bookingState === undefined ? 'NV' : fixtureCase.bookingState;

  switch (fixtureCase.op) {
    case 'plan-booking': {
      const { visit, decision } = await h.plan(visitNumber, bookingState);
      expect(visit.state).toBe(fixtureCase.expectVisitState ?? 'planned');
      expect(decision?.trigger).toBe('booking');
      await expect(h.gated.startVideo(gatedInput(h, visit.visitId))).rejects.toMatchObject({
        code: fixtureCase.expectError ?? 'INVALID_TRANSITION',
      });
      expect(h.video.effectCalls).toHaveLength(fixtureCase.expectMediaEffects ?? 0);
      expect(appointmentStatus(h, visit.visitId)).toBe(
        fixtureCase.expectAppointmentStatus ?? 'booked',
      );
      break;
    }
    case 'plan-no-booking': {
      const { visit, decision } = await h.plan(visitNumber, null);
      expect(visit.state).toBe('planned');
      expect(visit.locationReconfirmationRequired).toBe(
        fixtureCase.expectReconfirmationRequired ?? true,
      );
      expect(decision).toBeNull();
      await expect(h.gated.startVideo(gatedInput(h, visit.visitId))).rejects.toMatchObject({
        code: 'INVALID_TRANSITION',
      });
      expect(h.video.effectCalls).toHaveLength(0);
      expect(appointmentStatus(h, visit.visitId)).toBe('booked');
      break;
    }
    case 'check-in': {
      const { visit } = await h.plan(visitNumber, bookingState);
      const identity = fixtureCase.identityRef ?? 'identity-verification-0001';
      if (fixtureCase.expectError !== undefined) {
        await expect(
          h.workflow.checkIn(NORTHWIND, visit.visitId, identity, actor),
        ).rejects.toMatchObject({
          code: fixtureCase.expectError,
        });
        expect((await h.workflow.load(NORTHWIND, visit.visitId)).state).toBe('planned');
        break;
      }
      const next = await h.workflow.checkIn(NORTHWIND, visit.visitId, identity, actor);
      expect(next.state).toBe(fixtureCase.expectVisitState ?? 'waiting-room');
      break;
    }
    case 'confirm-start': {
      const { visitId } = await planCase(h, fixtureCase, bookingState);
      const confirmed = await confirmAt(
        h,
        visitId,
        startState,
        fixtureCase.startSource ?? 'patient-attestation',
      );
      expect(confirmed.visitState).toBe(
        fixtureCase.expectVisitState ??
          (confirmed.outcome === 'permitted' ? 'ready' : confirmed.visitState),
      );
      if (fixtureCase.expectOutcome !== undefined)
        expect(confirmed.outcome).toBe(fixtureCase.expectOutcome);
      if (fixtureCase.expectReasons !== undefined) {
        expect(confirmed.reasons).toEqual(expect.arrayContaining([...fixtureCase.expectReasons]));
      }
      if (confirmed.outcome === 'permitted') {
        expect(confirmed.visitState).toBe('ready');
      }
      assertOptional(h, fixtureCase, visitId);
      break;
    }
    case 'start-video': {
      const { visitId } = await planCase(h, fixtureCase, bookingState);
      await confirmAt(h, visitId, startState);
      h.clock.advance(60_000);
      const input = gatedInput(h, visitId, 'key-fx-start');
      const started = await h.gated.startVideo(input);
      expect(started.state).toBe(fixtureCase.expectVisitState ?? 'in-progress-video');
      expect(started.mediaGeneration).toBe(fixtureCase.expectMediaGeneration ?? 1);
      if (fixtureCase.replay === true) {
        const replayed = await h.gated.startVideo(input);
        expect(replayed.version).toBe(started.version);
        await expect(h.gated.startVideo({ ...input, authorityEpoch: 2 })).rejects.toMatchObject({
          code: 'IDEMPOTENCY_CONFLICT',
        });
      }
      expect(h.video.effectCalls).toHaveLength(fixtureCase.expectMediaEffects ?? 1);
      break;
    }
    case 'start-video-denied': {
      const reason = fixtureCase.denyReason ?? 'held';
      const { visitId } = await planCase(h, fixtureCase, bookingState);
      if (reason === 'held') {
        const confirmed = await confirmAt(h, visitId, startState);
        expect(confirmed.visitState).toBe(fixtureCase.expectVisitState ?? 'held-licensure');
        if (fixtureCase.expectOutcome !== undefined)
          expect(confirmed.outcome).toBe(fixtureCase.expectOutcome);
        await expect(h.gated.startVideo(gatedInput(h, visitId))).rejects.toMatchObject({
          code: fixtureCase.expectError ?? 'INVALID_TRANSITION',
        });
      } else if (reason === 'stale') {
        await confirmAt(h, visitId, 'NV');
        h.clock.advance(30_000);
        await h.location.appendLocationFact({
          tenantId: NORTHWIND,
          captureId: h.ids.next('cap'),
          contextRef: visitId,
          stage: 'visit-start',
          stateCode: 'IL',
          capturedAt: h.clock.now(),
          source: 'patient-attestation',
          synthetic: true,
        });
        await expect(h.gated.startVideo(gatedInput(h, visitId))).rejects.toMatchObject({
          code: fixtureCase.expectError ?? 'DECISION_STALE',
        });
      } else if (reason === 'unavailable') {
        await confirmAt(h, visitId, 'NV');
        h.video.arm('unavailable');
        await expect(h.gated.startVideo(gatedInput(h, visitId))).rejects.toMatchObject({
          code: fixtureCase.expectError ?? 'DECISION_NOT_PERMITTED',
        });
        expect((await h.workflow.load(NORTHWIND, visitId)).state).toBe('ready');
      } else {
        await confirmAt(h, visitId, 'NV');
        const lowered = grants(
          fixtureCase.capabilityState === undefined ? 'scaffolded' : fixtureCase.capabilityState,
        );
        expect(() =>
          startTelehealthVisitCommand.invoke(capabilityRegistryV1, lowered, capabilityContext, {
            actions: h.gated,
            start: gatedInput(h, visitId),
          }),
        ).toThrow(CapabilityDeniedError);
        expect((await h.workflow.load(NORTHWIND, visitId)).state).toBe('ready');
      }
      expect(h.video.landedEffects()).toBe(0);
      if (reason !== 'unavailable') {
        expect(h.video.effectCalls).toHaveLength(0);
      }
      break;
    }
    case 'home-proxy-block': {
      const sources =
        fixtureCase.startSource !== undefined ? [fixtureCase.startSource] : [...inferentialSources];
      for (const [index, source] of sources.entries()) {
        const planned = await h.plan(index + 1, 'NV');
        const confirmed = await confirmAt(h, planned.visit.visitId, 'NV', source);
        expect(confirmed.outcome).toBe(fixtureCase.expectOutcome ?? 'blocked-location-unknown');
        expect(confirmed.visitState).toBe('held-location');
        await expect(
          h.gated.startVideo(gatedInput(h, planned.visit.visitId)),
        ).rejects.toMatchObject({
          code: 'INVALID_TRANSITION',
        });
      }
      expect(h.video.effectCalls).toHaveLength(0);
      break;
    }
    case 'movement-pause': {
      const { started } = await h.startPermitted(visitNumber, 'NV');
      h.clock.advance(600_000);
      const moved = await h.workflow.reportLocationChange(
        NORTHWIND,
        started.visitId,
        h.fact(fixtureCase.moveState ?? 'IL'),
        actor,
      );
      expect(moved.visit.state).toBe('paused-location-change');
      if (fixtureCase.expectOutcome !== undefined)
        expect(moved.decision.outcome).toBe(fixtureCase.expectOutcome);
      if (fixtureCase.expectInterruption === true) {
        const transitions = await h.store.listTransitions(NORTHWIND, started.visitId);
        expect(
          transitions.find((row) => row.cause === 'reported-location-change')?.evidenceRefs[0],
        ).toMatch(/^interrupted-at:/);
      }
      if (fixtureCase.resume === true) {
        const resumed = await h.gated.resumeAfterLocationChange({
          ...gatedInput(h, started.visitId),
          clinicianContinuationRef: 'continuation-0001',
        });
        expect(resumed.state).toBe(fixtureCase.expectVisitState ?? 'in-progress-video');
        expect(h.video.effectCalls).toHaveLength(fixtureCase.expectMediaEffects ?? 1);
        break;
      }
      if (fixtureCase.expectError !== undefined) {
        await expect(
          h.gated.resumeAfterLocationChange({
            ...gatedInput(h, started.visitId),
            clinicianContinuationRef: 'continuation-0001',
          }),
        ).rejects.toMatchObject({ code: fixtureCase.expectError });
      }
      expect((await h.workflow.load(NORTHWIND, started.visitId)).state).toBe(
        fixtureCase.expectVisitState ?? 'paused-location-change',
      );
      expect(h.video.effectCalls).toHaveLength(fixtureCase.expectMediaEffects ?? 1);
      break;
    }
    case 'corroboration-conflict': {
      const { visit } = await h.plan(visitNumber, bookingState);
      const at = h.clock.now();
      await h.location.appendLocationFact({
        tenantId: NORTHWIND,
        captureId: h.ids.next('cap'),
        contextRef: visit.visitId,
        stage: 'visit-start',
        stateCode: 'NV',
        capturedAt: at,
        source: 'patient-attestation',
        synthetic: true,
      });
      const confirmed = await h.workflow.confirmVisitStartLocation(
        NORTHWIND,
        visit.visitId,
        h.fact('FL', 'verbal-confirmation', at),
        PATIENT,
      );
      expect(confirmed.decision.outcome).toBe(
        fixtureCase.expectOutcome ?? 'blocked-location-conflict',
      );
      expect(confirmed.decision.reasons).toEqual(
        expect.arrayContaining([
          ...(fixtureCase.expectReasons ?? ['equal-time-location-conflict']),
        ]),
      );
      expect(confirmed.visit.state).toBe('held-location');
      await expect(h.gated.startVideo(gatedInput(h, visit.visitId))).rejects.toMatchObject({
        code: 'INVALID_TRANSITION',
      });
      expect(h.video.effectCalls).toHaveLength(0);
      break;
    }
    case 'no-confirmation-block': {
      const { visit } = await h.plan(visitNumber, bookingState);
      await expect(h.gated.startVideo(gatedInput(h, visit.visitId))).rejects.toMatchObject({
        code: fixtureCase.expectError ?? 'INVALID_TRANSITION',
      });
      expect(visit.state).toBe('planned');
      expect(h.video.effectCalls).toHaveLength(0);
      expect(appointmentStatus(h, visit.visitId)).toBe('booked');
      break;
    }
    case 'emergency-ungated': {
      const { visitId } = await planCase(h, fixtureCase, bookingState);
      await confirmAt(h, visitId, startState === 'NV' ? 'IL' : startState);
      const invoked = await h.workflow.invokeEmergencyGuidance(NORTHWIND, visitId, {
        reasonCategory: 'patient-reported-emergency',
        reasonEvidenceRef: 'evidence-emergency-0001',
        actions: ['give-immediate-safety-guidance', 'direct-911'],
        actorRef: actor,
      });
      expect(invoked.visit.state).toBe(fixtureCase.expectVisitState ?? 'emergency-only');
      expect(h.workItems.ofType('safety-follow-up')).toHaveLength(1);
      expect(h.video.effectCalls).toHaveLength(0);
      break;
    }
    case 'gated-emergency-denied': {
      const { visitId } = await planCase(h, fixtureCase, bookingState);
      await confirmAt(h, visitId, 'IL');
      const lowered = grants(
        fixtureCase.capabilityState === undefined ? 'scaffolded' : fixtureCase.capabilityState,
      );
      const guidance = {
        reasonCategory: 'patient-reported-emergency' as const,
        reasonEvidenceRef: 'evidence-emergency-0001',
        actions: ['direct-911' as const],
        actorRef: actor,
      };
      expect(() =>
        invokeEmergencyGuidanceCommand.invoke(capabilityRegistryV1, lowered, capabilityContext, {
          workflow: h.workflow,
          tenantId: NORTHWIND,
          visitId,
          guidance,
        }),
      ).toThrow(CapabilityDeniedError);
      const invoked = await h.workflow.invokeEmergencyGuidance(NORTHWIND, visitId, guidance);
      expect(invoked.visit.state).toBe('emergency-only');
      expect(h.video.effectCalls).toHaveLength(0);
      break;
    }
    case 'gated-reconcile-denied': {
      const { visitId } = await planCase(h, fixtureCase, bookingState);
      await confirmAt(h, visitId, 'IL');
      const lowered = grants(
        fixtureCase.capabilityState === undefined ? 'disabled' : fixtureCase.capabilityState,
      );
      expect(() =>
        reconcileMediaSessionCommand.invoke(capabilityRegistryV1, lowered, capabilityContext, {
          workflow: h.workflow,
          tenantId: NORTHWIND,
          visitId,
          actorRef: actor,
        }),
      ).toThrow(CapabilityDeniedError);
      expect(await h.workflow.reconcileMedia(NORTHWIND, visitId, actor)).toEqual([]);
      expect(h.video.effectCalls).toHaveLength(0);
      break;
    }
    case 'fallback-phone': {
      const { started } = await h.startPermitted(visitNumber, 'NV');
      await emitAndSync(h, started.visitId, 'dropped');
      const offer = await h.workflow.offerFallback(NORTHWIND, started.visitId);
      if (offer.kind !== 'phone') throw new Error('fixture expected a verified phone fallback');
      const phone = await h.gated.resumeOnPhone({
        tenantId: NORTHWIND,
        visitId: started.visitId,
        actorRef: actor,
        patientAgreementRef: 'agreement-phone-0001',
        clinicianApprovalRef: 'approval-phone-0001',
        contactRef: offer.contactRef,
      });
      expect(phone.state).toBe(fixtureCase.expectVisitState ?? 'in-progress-phone');
      expect(phone.visitId).toBe(started.visitId);
      break;
    }
    case 'rejoin-video': {
      const { started } = await h.startPermitted(visitNumber, 'NV');
      await emitAndSync(h, started.visitId, 'dropped');
      const offer = await h.workflow.offerFallback(NORTHWIND, started.visitId);
      if (offer.kind !== 'phone') throw new Error('fixture expected a verified phone fallback');
      await h.gated.resumeOnPhone({
        tenantId: NORTHWIND,
        visitId: started.visitId,
        actorRef: actor,
        patientAgreementRef: 'agreement-phone-0001',
        clinicianApprovalRef: 'approval-phone-0001',
        contactRef: offer.contactRef,
      });
      h.clock.advance(300_000);
      const rejoined = await h.gated.rejoinVideo({
        ...gatedInput(h, started.visitId),
        bothPartiesAvailableRef: 'both-available-0001',
      });
      expect(rejoined.state).toBe(fixtureCase.expectVisitState ?? 'in-progress-video');
      expect(rejoined.mediaGeneration).toBe(fixtureCase.expectMediaGeneration ?? 2);
      expect(rejoined.visitId).toBe(started.visitId);
      break;
    }
    case 'require-disposition': {
      const { started } = await h.startPermitted(visitNumber, 'NV');
      await emitAndSync(h, started.visitId, fixtureCase.mediaEvent ?? 'ended');
      if (fixtureCase.expectError !== undefined) {
        await expect(
          h.workflow.recordCompletion(NORTHWIND, started.visitId, 1, actor),
        ).rejects.toMatchObject({
          code: fixtureCase.expectError,
        });
        expect((await h.workflow.load(NORTHWIND, started.visitId)).state).not.toBe('completed');
      }
      if (fixtureCase.complete === true || fixtureCase.fail === true) {
        await h.workflow.requireDisposition(
          NORTHWIND,
          started.visitId,
          'reason-care-delivered',
          actor,
        );
      }
      if (fixtureCase.complete === true) {
        const completed = await h.workflow.recordCompletion(NORTHWIND, started.visitId, 1, actor);
        expect(completed.state).toBe('completed');
      } else if (fixtureCase.fail === true) {
        const failed = await h.workflow.recordFailed(NORTHWIND, started.visitId, {
          expectedEncounterVersion: 1,
          reasonRef: 'reason-unreachable',
          actorRef: actor,
        });
        expect(failed.state).toBe('failed');
      } else if (fixtureCase.expectError === undefined) {
        const pending = await h.workflow.requireDisposition(
          NORTHWIND,
          started.visitId,
          'reason-care-delivered',
          actor,
        );
        expect(pending.state).toBe(fixtureCase.expectVisitState ?? 'disposition-required');
      }
      break;
    }
    case 'close-interrupted': {
      const via = fixtureCase.via ?? 'emergency';
      let visitId: string;
      if (via === 'movement') {
        const { started } = await h.startPermitted(visitNumber, 'NV');
        visitId = started.visitId;
        h.clock.advance(600_000);
        await h.workflow.reportLocationChange(NORTHWIND, visitId, h.fact('IL'), actor);
      } else {
        const planned = await planCase(h, fixtureCase, bookingState);
        visitId = planned.visitId;
        await confirmAt(h, visitId, 'IL');
        await h.workflow.invokeEmergencyGuidance(NORTHWIND, visitId, {
          reasonCategory: 'patient-reported-emergency',
          reasonEvidenceRef: 'evidence-emergency-0001',
          actions: ['direct-911'],
          actorRef: actor,
        });
      }
      await h.workflow.recordHandoff(NORTHWIND, visitId, {
        expectedEncounterVersion: 1,
        safetyDispositionRef: 'safety-disposition-0001',
        actorRef: actor,
      });
      const closed = await h.workflow.closeInterrupted(NORTHWIND, visitId, {
        handoffAcceptanceRef: 'handoff-accepted-0001',
        expectedEncounterVersion: 2,
        actorRef: actor,
      });
      expect(closed.state).toBe(fixtureCase.expectVisitState ?? 'interrupted');
      await expect(h.workflow.recordCompletion(NORTHWIND, visitId, 3, actor)).rejects.toMatchObject(
        {
          code: 'DISPOSITION_REQUIRED',
        },
      );
      break;
    }
    case 'record-failed': {
      const { started } = await h.startPermitted(visitNumber, 'NV');
      await emitAndSync(h, started.visitId, 'failed');
      await h.workflow.requireDisposition(NORTHWIND, started.visitId, 'reason-unreachable', actor);
      const failed = await h.workflow.recordFailed(NORTHWIND, started.visitId, {
        expectedEncounterVersion: 1,
        reasonRef: 'reason-unreachable',
        actorRef: actor,
      });
      expect(failed.state).toBe(fixtureCase.expectVisitState ?? 'failed');
      expect(appointmentStatus(h, started.visitId)).toBe('failed-no-show-equivalent');
      break;
    }
    case 'evidence-correction-only': {
      const { visitId } = await planCase(h, fixtureCase, bookingState);
      await confirmAt(h, visitId, 'IL');
      await expect(
        h.workflow.attemptOverride(
          NORTHWIND,
          visitId,
          {
            kind: 'deem-licensed',
            approverRef: 'manager-0001',
            approverRole: 'manager',
            reasonRef: 'reason-urgent',
          },
          actor,
        ),
      ).rejects.toMatchObject({ code: 'OVERRIDE_FORBIDDEN' });
      expect(h.workItems.ofType('override-compliance-review').length).toBeGreaterThan(0);
      expect((await h.workflow.load(NORTHWIND, visitId)).state).toBe('held-licensure');
      if (fixtureCase.applyCorrection !== true) {
        expect(h.video.effectCalls).toHaveLength(0);
        break;
      }
      ilConsent(h);
      const queryHash = h.licensure.calls.at(-1)?.queryHash ?? '';
      const corrected = await h.workflow.applyEvidenceCorrection(
        NORTHWIND,
        visitId,
        {
          overrideId: 'override-0001',
          kind: 'evidence-correction',
          approverRef: 'compliance-0001',
          approverRole: 'compliance',
          reasonRef: 'reason-roster-omitted-il-license',
          correctedLicensure: {
            tenantId: NORTHWIND,
            providerId: 'provider-nv-0001',
            jurisdiction: 'IL',
            credentialKind: 'license',
            status: 'active',
            effectiveAt: '2026-01-01T00:00:00Z',
            expiresAt: '2027-01-01T00:00:00Z',
            serviceIds: ['svc-telehealth-general'],
            prescribingAllowed: true,
            sourceVersion: 7,
            evidenceRef: 'license-provider-nv-0001-il-board',
            receiptRef: 'board-receipt-0001',
            observedAt: '2026-03-02T09:00:00Z',
            validThrough: '2027-01-01T00:00:00Z',
            queryHash,
            synthetic: true,
          },
        },
        actor,
      );
      expect(corrected.decision.outcome).toBe(fixtureCase.expectOutcome ?? 'permitted');
      expect(corrected.visit.state).toBe(fixtureCase.expectVisitState ?? 'ready');
      break;
    }
    case 'consent-mismatch-block': {
      const { visitId } = await planCase(h, fixtureCase, bookingState);
      h.consent.set(PATIENT, 'NV', {
        status: 'refused',
        formVersion: CURRENT_FORMS['NV'] ?? 'nv-tele-v2',
        capturedAt: '2026-02-01T00:00:00Z',
        channel: 'e-signature',
        actorRef: PATIENT,
        sourceVersion: 4,
        validThrough: '2027-01-01T00:00:00Z',
        observedAt: '2026-03-01T00:00:00Z',
      });
      const blocked = await confirmAt(h, visitId, 'NV');
      expect(blocked.outcome).toBe('blocked-consent');
      expect(blocked.visitState).toBe('held-consent');
      await expect(h.gated.startVideo(gatedInput(h, visitId))).rejects.toMatchObject({
        code: 'INVALID_TRANSITION',
      });
      expect(h.video.effectCalls).toHaveLength(0);
      if (fixtureCase.recover === true) {
        h.consent.set(PATIENT, 'NV', {
          status: 'accepted',
          formVersion: CURRENT_FORMS['NV'] ?? 'nv-tele-v2',
          capturedAt: '2026-02-01T00:00:00Z',
          channel: 'e-signature',
          actorRef: PATIENT,
          sourceVersion: 5,
          validThrough: '2027-01-01T00:00:00Z',
          observedAt: '2026-03-01T00:00:00Z',
        });
        const recovered = await confirmAt(h, visitId, 'NV');
        expect(recovered.outcome).toBe('permitted');
        expect(recovered.visitState).toBe('ready');
      }
      break;
    }
    case 'license-mismatch-block': {
      const { visitId } = await planCase(h, fixtureCase, bookingState);
      const confirmed = await confirmAt(h, visitId, startState === 'NV' ? 'IL' : startState);
      expect(confirmed.outcome).toBe(fixtureCase.expectOutcome ?? 'blocked-license-missing');
      expect(confirmed.visitState).toBe('held-licensure');
      await expect(h.gated.startVideo(gatedInput(h, visitId))).rejects.toMatchObject({
        code: 'INVALID_TRANSITION',
      });
      expect(h.video.effectCalls).toHaveLength(0);
      if (fixtureCase.route === true) {
        const routed = await h.workflow.routeBlockedVisit(NORTHWIND, visitId, actor);
        expect(routed.visit.state).toBe(fixtureCase.expectVisitState ?? 'blocked');
        expect(routed.alternatives.map((row) => row.slotId)).toEqual([
          'slot-il-telehealth-0001',
          'slot-in-person-0001',
        ]);
        expect(appointmentStatus(h, visitId)).toBe(fixtureCase.expectAppointmentStatus ?? 'booked');
      }
      break;
    }
    case 'phone-without-location': {
      const { visitId } = await planCase(h, fixtureCase, bookingState);
      const confirmed = await confirmAt(h, visitId, null);
      expect(confirmed.outcome).toBe('blocked-location-unknown');
      expect(confirmed.visitState).toBe('held-location');
      await expect(h.gated.startVideo(gatedInput(h, visitId))).rejects.toMatchObject({
        code: 'INVALID_TRANSITION',
      });
      await expect(
        h.gated.resumeOnPhone({
          tenantId: NORTHWIND,
          visitId,
          actorRef: actor,
          patientAgreementRef: 'agreement-phone-0001',
          clinicianApprovalRef: 'approval-phone-0001',
          contactRef: 'contact-patient-0001-verified',
        }),
      ).rejects.toMatchObject({ code: 'INVALID_TRANSITION' });
      const contact = await h.contact.getPhoneFallback({
        tenantId: NORTHWIND,
        patientId: PATIENT,
        visitId,
        appointmentId: visitId.replace('visit-', 'appt-'),
        actionAt: h.clock.now(),
        queryHash: 'a'.repeat(64),
      });
      expect(contact.status).toBe('verified');
      expect(h.video.effectCalls).toHaveLength(0);
      expect((await h.workflow.load(NORTHWIND, visitId)).state).toBe('held-location');
      break;
    }
    default: {
      throw new Error(
        `unrecognized fixture op ${JSON.stringify((fixtureCase as { op: string }).op)} — ` +
          'the dispatcher refuses unknown cases (review-009)',
      );
    }
  }
}

const ownedRequirements = [
  'REQ-TELE-001',
  'REQ-TELE-002',
  'REQ-TELE-003',
  'REQ-TELE-004',
  'REQ-TELE-005',
  'REQ-TELE-006',
  'REQ-TELE-007',
  'REQ-TELE-008',
  'REQ-TELE-009',
  'REQ-TELE-010',
  'REQ-TELE-011',
  'REQ-TELE-012',
  'REQ-TELE-013',
] as const;

for (const requirementId of ownedRequirements) {
  describe(`${requirementId} fixture pack (4-class floor)`, () => {
    const pack = loadRequirementFixturePack(fixturesDirectory, requirementId);

    it('carries all four fixture classes with the synthetic watermark', () => {
      expect(Object.keys(pack.fixtures).sort()).toEqual([...requiredFixtureClasses].sort());
    });

    it('every case declares a recognized op (load-time validation, review-009)', () => {
      for (const fixtureClass of requiredFixtureClasses) {
        const fixture = pack.fixtures[fixtureClass] as TelehealthFixture;
        expect(fixture.synthetic).toBe(true);
        expect(fixture.requirementId).toBe(requirementId);
        expect(fixture.class).toBe(fixtureClass);
        expect(fixture.cases.length).toBeGreaterThan(0);
        for (const fixtureCase of fixture.cases) {
          expect(
            (acceptedOps as readonly string[]).includes(fixtureCase.op),
            `${fixtureClass}: unknown op ${JSON.stringify(fixtureCase.op)}`,
          ).toBe(true);
        }
      }
    });

    for (const fixtureClass of requiredFixtureClasses) {
      describe(fixtureClass, () => {
        const fixture = pack.fixtures[fixtureClass] as TelehealthFixture;
        for (const fixtureCase of fixture.cases) {
          it(fixtureCase.name, async () => runFixtureCase(fixtureCase));
        }
      });
    }
  });
}
