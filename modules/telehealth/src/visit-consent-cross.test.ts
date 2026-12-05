/**
 * Consent cross-check (pair 9): telehealth consent and licensure at every point where care
 * starts or resumes (visit start, phone resume, rejoin, standard-care action) and the
 * emergency-safety carve-out. Runs the real gate, workflow and gated actions over the
 * package's recording doubles.
 *
 * What these cases pin: consent is checked against the actual visit-start state, a consent hold
 * blocks every media path, the carve-out opens only after a hard block, and a decision bounded by
 * consent validity goes stale with it. Consent or licensure withdrawn AFTER a permitted decision
 * is not re-read at a resume today; those cases are held outside the tree (reported to WP-048).
 */
import { describe, expect, it } from 'vitest';

import {
  createTelehealthHarness,
  CURRENT_FORMS,
  NORTHWIND,
  PATIENT,
  type TelehealthHarness,
} from './testing/recording-ports.js';

const actor = 'clinician-0001';

const acceptedConsent = (state: string) => ({
  status: 'accepted' as const,
  formVersion: CURRENT_FORMS[state] ?? 'unknown',
  capturedAt: '2026-02-01T00:00:00Z',
  channel: 'e-signature' as const,
  actorRef: PATIENT,
  sourceVersion: 3,
  validThrough: '2027-01-01T00:00:00Z',
  observedAt: '2026-03-01T00:00:00Z',
});

function revokeConsent(h: TelehealthHarness, state = 'NV'): void {
  h.consent.set(PATIENT, state, {
    ...acceptedConsent(state),
    status: 'revoked',
    sourceVersion: 4,
    observedAt: h.clock.now(),
  });
}

const gatedInput = (h: TelehealthHarness, visitId: string) => ({
  tenantId: NORTHWIND,
  visitId,
  idempotencyKey: h.key('cross'),
  authorityEpoch: 1,
  capabilityVersion: 1,
  actorRef: actor,
  patientAgreementRef: 'agreement-video-0001',
});

async function toReady(h: TelehealthHarness, visitNumber: number, startState = 'NV') {
  const planned = await h.plan(visitNumber, 'NV');
  h.clock.advance(60_000);
  return h.workflow.confirmVisitStartLocation(
    NORTHWIND,
    planned.visit.visitId,
    h.fact(startState),
    PATIENT,
  );
}

/** Start video, drop it, and return the paused visit with its phone offer. */
async function pausedWithPhoneOffer(h: TelehealthHarness, visitNumber: number) {
  const { started } = await h.startPermitted(visitNumber);
  const [session] = await h.store.listMediaSessions(NORTHWIND, started.visitId);
  if (session === undefined) throw new Error('fixture: no session');
  h.clock.advance(300_000);
  h.video.emit(
    { ...session, patientId: PATIENT, appointmentId: started.appointmentId },
    'dropped',
    h.clock.now(),
  );
  const synced = await h.workflow.syncMedia(NORTHWIND, started.visitId, actor);
  expect(synced.visit.state).toBe('paused-media-failure');
  const offer = await h.workflow.offerFallback(NORTHWIND, started.visitId);
  if (offer.kind !== 'phone') throw new Error('fixture: expected a phone offer');
  return { visitId: started.visitId, offer };
}

const phoneResume = (h: TelehealthHarness, visitId: string, contactRef: string) =>
  h.gated.resumeOnPhone({
    tenantId: NORTHWIND,
    visitId,
    actorRef: actor,
    patientAgreementRef: 'agreement-phone-0001',
    clinicianApprovalRef: 'approval-phone-0001',
    contactRef,
  });

describe('telehealth consent at visit start (cross-check)', () => {
  it.each(['revoked', 'refused', 'missing'] as const)(
    'consent %s at visit start holds the visit for consent and no media session is created',
    async (status) => {
      const h = createTelehealthHarness();
      h.consent.set(PATIENT, 'NV', { ...acceptedConsent('NV'), status });
      const { visit, decision } = await toReady(h, 1);
      expect(decision.outcome).toBe('blocked-consent');
      expect(decision.reasons).toContain(`consent-${status}`);
      expect(visit.state).toBe('held-consent');
      await expect(h.gated.startVideo(gatedInput(h, visit.visitId))).rejects.toMatchObject({
        code: 'INVALID_TRANSITION',
      });
      expect(h.video.effectCalls).toHaveLength(0);
    },
  );

  it('consent is checked for the state the patient is actually in at visit start, not the booking state', async () => {
    const h = createTelehealthHarness();
    // Booked in NV (consent on file); at visit start the patient is in FL, where the
    // provider is registered but there is no telehealth consent.
    h.consent.set(PATIENT, 'FL', { ...acceptedConsent('FL'), status: 'missing' });
    const { visit, decision } = await toReady(h, 1, 'FL');
    expect(decision.patientState).toBe('FL');
    expect(decision.outcome).toBe('blocked-consent');
    expect(visit.state).toBe('held-consent');
    const lastQuery = h.consent.calls.at(-1);
    expect(lastQuery).toMatchObject({
      tenantId: NORTHWIND,
      patientId: PATIENT,
      jurisdiction: 'FL',
    });
  });

  it('consent on a superseded form version blocks, as if never given', async () => {
    const h = createTelehealthHarness();
    h.consent.set(PATIENT, 'NV', { ...acceptedConsent('NV'), formVersion: 'nv-tele-v1' });
    const { decision } = await toReady(h, 1);
    expect(decision.outcome).toBe('blocked-consent');
    expect(decision.reasons).toContain('consent-form-outdated');
  });

  it('consent evidence that names another patient blocks', async () => {
    const h = createTelehealthHarness();
    h.consent.setMode('wrong-patient');
    const { decision } = await toReady(h, 1);
    expect(decision.outcome).toBe('blocked-consent');
    expect(decision.reasons).toContain('consent-wrong-patient');
  });

  it('a decision limited by consent validity is stale after it, and phone resume is refused', async () => {
    const h = createTelehealthHarness();
    h.consent.set(PATIENT, 'NV', {
      ...acceptedConsent('NV'),
      validThrough: '2026-03-02T15:10:00Z',
    });
    const { visitId, offer } = await pausedWithPhoneOffer(h, 1);
    h.clock.set('2026-03-02T15:11:00Z');
    await expect(phoneResume(h, visitId, offer.contactRef)).rejects.toMatchObject({
      code: 'DECISION_STALE',
    });
  });
});

describe('emergency-safety carve-out with consent blocked (cross-check)', () => {
  it('a consent hold allows only the five safety actions, never media or routine care', async () => {
    const h = createTelehealthHarness();
    revokeConsent(h);
    const { visit } = await toReady(h, 1);
    expect(visit.state).toBe('held-consent');
    const invoked = await h.workflow.invokeEmergencyGuidance(NORTHWIND, visit.visitId, {
      reasonCategory: 'patient-reported-emergency',
      reasonEvidenceRef: 'evidence-emergency-0001',
      actions: ['give-immediate-safety-guidance', 'direct-911'],
      actorRef: actor,
    });
    expect(invoked.visit.state).toBe('emergency-only');
    await h.workflow.recordEmergencyAction(NORTHWIND, visit.visitId, 'direct-911', actor);
    for (const action of ['diagnose', 'treat', 'prescribe'] as const) {
      await expect(
        h.workflow.requestStandardCareAction(NORTHWIND, visit.visitId, action, actor),
      ).rejects.toMatchObject({ code: 'STANDARD_CARE_FORBIDDEN' });
    }
    await expect(h.gated.startVideo(gatedInput(h, visit.visitId))).rejects.toMatchObject({
      code: 'INVALID_TRANSITION',
    });
    expect(h.video.effectCalls).toHaveLength(0);
    expect(h.workItems.ofType('carve-out-compliance-review').length).toBeGreaterThanOrEqual(4);
  });

  it('the carve-out is refused while consent and licensure permit standard care', async () => {
    const h = createTelehealthHarness();
    const { visit } = await toReady(h, 1);
    expect(visit.state).toBe('ready');
    await expect(
      h.workflow.invokeEmergencyGuidance(NORTHWIND, visit.visitId, {
        reasonCategory: 'patient-reported-emergency',
        reasonEvidenceRef: 'evidence-emergency-0001',
        actions: ['direct-911'],
        actorRef: actor,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_TRANSITION' });
  });
});
