import { createHash } from 'node:crypto';

import {
  InMemorySimStateStore,
  railResponseStatuses,
  SimProcessKill,
  VendorSimEngine,
  type RailResponse,
  type RailSim,
} from '@practicehub/vendor-sim-kit';
import { railSimsV1 } from '@practicehub/vendor-simulator';
import { describe, expect, it } from 'vitest';

import { classifyCallback, mediaReceiptProblems, MediaSessionOpener } from './media-continuity.js';
import {
  RAIL006_VIDEO_PORT_V1,
  type MediaCursor,
  type MediaEffectReceipt,
  type MediaEffectRequest,
  type MediaEventPage,
  type VideoMediaPortV1,
} from './ports.js';
import { rail006StatusMap } from './testing/rail006-video-double-v1.js';
import { createTelehealthHarness, NORTHWIND, PATIENT } from './testing/recording-ports.js';
import type { MediaSessionRecord, TelehealthVisit } from './types.js';

/** The EXISTING RAIL-006 declaration, taken from the simulator's one registry (no new rail). */
const videoSim: RailSim = (() => {
  const rail = railSimsV1.find((candidate) => candidate.railId === 'RAIL-006');
  if (rail === undefined) throw new Error('RAIL-006 missing from railSimsV1');
  return rail;
})();

/**
 * Test-local binding of the frozen `rail006-video-port/v1` onto `video-sim`.
 * Heavy acceptance repeats this against the running local simulator.
 */
class Rail006SimBinding implements VideoMediaPortV1 {
  public readonly contractId = RAIL006_VIDEO_PORT_V1;
  public readonly railId = 'RAIL-006' as const;
  public readonly authorityId = 'AUTH-017' as const;
  public readonly adapterMode = 'synthetic' as const;

  public constructor(private readonly engine: VendorSimEngine) {
    if (
      !engine.rails().some((rail) => rail.railId === 'RAIL-006' && rail.authorityId === 'AUTH-017')
    ) {
      throw new Error('RAIL006_AUTH017_BINDING_REQUIRED');
    }
  }

  public createSession(request: MediaEffectRequest): Promise<MediaEffectReceipt> {
    return Promise.resolve(this.dispatch(request));
  }

  public joinSession(request: MediaEffectRequest): Promise<MediaEffectReceipt> {
    return Promise.resolve(this.dispatch(request));
  }

  public fetchSessionEvents(cursor: MediaCursor): Promise<MediaEventPage> {
    return Promise.resolve({
      cursor,
      events: [],
      providerVersion: videoSim.pinnedVendorVersion,
      observedAt: '2026-03-02T15:00:00Z',
    });
  }

  /** Synchronous so a SimProcessKill surfaces exactly where the process died. */
  public dispatch(request: MediaEffectRequest): MediaEffectReceipt {
    const fence = createHash('sha256').update(request.tenantId).digest('hex').slice(0, 16);
    const identity = createHash('sha256')
      .update(
        [
          request.tenantId,
          request.visitId,
          request.generation,
          request.operation,
          request.idempotencyKey,
        ].join('|'),
      )
      .digest('hex');
    const response: RailResponse = this.engine.dispatch({
      railId: 'RAIL-006',
      operation: request.operation,
      idempotencyKey: `${fence}:${identity}`,
      payloadRef: `telehealth/${request.tenantId}/${request.visitId}/g${String(request.generation)}`,
      requestedAt: request.actionAt,
      payload: request,
      synthetic: true,
    });
    const landed = response.effectState === 'landed';
    return {
      tenantId: request.tenantId,
      patientId: request.patientId,
      visitId: request.visitId,
      appointmentId: request.appointmentId,
      mediaSessionId: request.mediaSessionId,
      generation: request.generation,
      operation: request.operation,
      idempotencyKey: request.idempotencyKey,
      inputHash: request.inputHash,
      actionAt: request.actionAt,
      status: rail006StatusMap[response.status],
      ...(landed ? { providerSessionRef: response.duplicateOf ?? response.effectKey } : {}),
      ...(response.receiptRef !== null ? { providerReceiptRef: response.receiptRef } : {}),
      providerVersion: response.vendorVersion,
      observedAt: request.actionAt,
      synthetic: true,
    };
  }
}

const visit: TelehealthVisit = {
  tenantId: NORTHWIND,
  patientId: PATIENT,
  visitId: 'visit-0001',
  appointmentId: 'appt-0001',
  providerId: 'provider-nv-0001',
  providerState: 'NV',
  serviceId: 'svc-telehealth-general',
  prescribingRequested: false,
  appointmentVersion: 1,
  schedulingSourceVersion: 1,
  locationReconfirmationRequired: false,
  state: 'ready',
  modality: 'none',
  mediaGeneration: 0,
  latestDecisionId: null,
  latestDecisionHash: null,
  dispositionRef: null,
  legStartedAt: null,
  legAgreementRef: null,
  legApprovalRef: null,
  legContactRef: null,
  version: 3,
  synthetic: true,
};

function openWith(engine: VendorSimEngine, key = 'key-rail006') {
  const binding = new Rail006SimBinding(engine);
  const opener = new MediaSessionOpener(binding);
  const { session, effect } = opener.intentFor({
    visit,
    generation: 1,
    operation: 'create-session',
    idempotencyKey: key,
    authorityEpoch: 1,
    capabilityVersion: 1,
    actionAt: '2026-03-02T15:00:00Z',
  });
  return { binding, opener, session, effect };
}

describe('RAIL-006 parity against the existing video-sim declaration', () => {
  it('maps every video-sim response status (no status left to chance)', () => {
    expect(Object.keys(rail006StatusMap).sort()).toEqual([...railResponseStatuses].sort());
    expect(videoSim.authorityId).toBe('AUTH-017');
    expect(videoSim.operations).toEqual(expect.arrayContaining(['create-session', 'join-session']));
  });

  it('HAPPY: one clean effect with a receipt; the same key resolves to it (already-applied)', async () => {
    const engine = new VendorSimEngine({ rails: [videoSim] });
    const { opener, session, effect } = openWith(engine);
    const first = await opener.dispatch(session, effect);
    expect(first.status).toBe('active');
    const again = await opener.dispatch(session, effect);
    expect(again.status).toBe('active');
    if (again.status === 'active') expect(again.receipt.status).toBe('already-applied');
    expect(engine.snapshot().effects).toHaveLength(1);
  });

  it('BOUNDARY (X-08): a late, fence-crossing receipt adds no second external effect', async () => {
    const engine = new VendorSimEngine({ rails: [videoSim] });
    engine.controller.armScenario({
      railId: 'RAIL-006',
      primitiveId: 'X-08',
      dataPolicy: 'synthetic-only',
      options: { count: 1 },
    });
    const { opener, session, effect } = openWith(engine, 'key-rail006-x08');
    await opener.dispatch(session, effect);
    const replay = await opener.dispatch(session, effect);
    expect(replay.status).toBe('active');
    expect(engine.snapshot().effects).toHaveLength(1);
    expect(
      engine.snapshot().receipts.some((receipt) => receipt.kind === 'late' && receipt.fenceCrossed),
    ).toBe(true);
  });

  it('FAILURE (X-16): unavailable is a denied transition with no phantom session', async () => {
    const engine = new VendorSimEngine({ rails: [videoSim] });
    engine.controller.armScenario({
      railId: 'RAIL-006',
      primitiveId: 'X-16',
      dataPolicy: 'synthetic-only',
    });
    const { opener, session, effect } = openWith(engine, 'key-rail006-x16');
    const outcome = await opener.dispatch(session, effect);
    expect(outcome.status).toBe('rejected');
    expect(outcome.session.providerSessionRef).toBeNull();
    expect(engine.snapshot().effects.map((record) => record.state)).toEqual(['not-landed']);
  });

  it('RECOVERY (X-02): death after effect survives restart as unknown and is never resent', async () => {
    const store = new InMemorySimStateStore();
    const dying = new VendorSimEngine({ rails: [videoSim], store });
    dying.controller.armScenario({
      railId: 'RAIL-006',
      primitiveId: 'X-02',
      dataPolicy: 'synthetic-only',
      options: { killPoint: 'after-effect-before-receipt' },
    });
    const first = openWith(dying, 'key-rail006-x02');
    const died = await first.opener.dispatch(first.session, first.effect);
    expect(died.status).toBe('reconciliation-required');
    // Restart: a new engine over the same ledger; the armed scenario died with the process.
    const restarted = new VendorSimEngine({ rails: [videoSim], store });
    const again = openWith(restarted, 'key-rail006-x02');
    const replay = await again.opener.dispatch(again.session, again.effect);
    expect(replay.status).toBe('reconciliation-required');
    const effects = restarted.snapshot().effects;
    expect(effects).toHaveLength(1);
    expect(effects[0]?.state).toBe('unknown');
    expect(effects[0]?.receiptRef).toBeNull();
  });

  it('a dead process surfaces as SimProcessKill at the binding; the opener maps it without retrying', async () => {
    const engine = new VendorSimEngine({ rails: [videoSim] });
    engine.controller.armScenario({
      railId: 'RAIL-006',
      primitiveId: 'X-02',
      dataPolicy: 'synthetic-only',
      options: { killPoint: 'after-effect-before-receipt' },
    });
    const { binding, opener, session, effect } = openWith(engine, 'key-rail006-kill');
    expect(() => binding.dispatch(effect)).toThrow(SimProcessKill);
    const outcome = await opener.dispatch(session, effect);
    expect(outcome.status).toBe('reconciliation-required');
    expect(engine.snapshot().effects).toHaveLength(1);
  });
});

describe('receipt and callback validation', () => {
  it('flags every identity field that fails to echo', () => {
    const { effect } = openWith(new VendorSimEngine({ rails: [videoSim] }));
    const good: MediaEffectReceipt = {
      ...effect,
      status: 'accepted',
      providerSessionRef: 'session-ref-1',
      providerReceiptRef: 'receipt-ref-1',
      providerVersion: 'video-api-v1',
      observedAt: effect.actionAt,
    };
    expect(mediaReceiptProblems(effect, good)).toEqual([]);
    expect(mediaReceiptProblems(effect, { ...good, tenantId: 'riverbend-synthetic' })).toContain(
      'receipt-tenantId-mismatch',
    );
    expect(mediaReceiptProblems(effect, { ...good, generation: 2 })).toContain(
      'receipt-generation-mismatch',
    );
    expect(mediaReceiptProblems(effect, { ...good, inputHash: '0'.repeat(64) })).toContain(
      'receipt-inputHash-mismatch',
    );
    const { providerSessionRef: _dropped, ...noSession } = good;
    void _dropped;
    expect(mediaReceiptProblems(effect, noSession)).toContain('receipt-missing-session-ref');
    expect(mediaReceiptProblems(effect, { ...noSession, status: 'rejected' })).toEqual([]);
  });

  it('classifies callbacks: reject foreign envelopes, keep late/obsolete/other-epoch as evidence', () => {
    const session: MediaSessionRecord = {
      tenantId: NORTHWIND,
      visitId: 'visit-0001',
      generation: 1,
      mediaSessionId: 'media-visit-0001-g1',
      operation: 'create-session',
      idempotencyKey: 'key-callbacks',
      inputHash: '0'.repeat(64),
      authorityEpoch: 1,
      capabilityVersion: 1,
      adapterContractId: RAIL006_VIDEO_PORT_V1,
      adapterMode: 'synthetic',
      state: 'active',
      providerSessionRef: 'session-ref-1',
      providerReceiptRef: 'receipt-ref-1',
      requestedAt: '2026-03-02T15:00:00Z',
      synthetic: true,
    };
    const event = {
      tenantId: NORTHWIND,
      visitId: 'visit-0001',
      mediaSessionId: 'media-visit-0001-g1',
      generation: 1,
      providerEventId: 'pev-1',
      providerEventVersion: 1,
      kind: 'dropped' as const,
      occurredAt: '2026-03-02T15:05:00Z',
      recordedAt: '2026-03-02T15:05:00Z',
      receiptRef: 'receipt-ref-1',
      payloadHash: '1'.repeat(64),
      authorityEpoch: 1,
      synthetic: true as const,
    };
    const live = {
      tenantId: NORTHWIND,
      visitId: 'visit-0001',
      mediaGeneration: 1,
      state: 'in-progress-video' as const,
    };
    expect(classifyCallback(event, session, live)).toEqual({ verdict: 'advance' });
    expect(
      classifyCallback({ ...event, tenantId: 'riverbend-synthetic' }, session, live).verdict,
    ).toBe('reject');
    expect(classifyCallback({ ...event, visitId: 'visit-0002' }, session, live).verdict).toBe(
      'reject',
    );
    expect(classifyCallback({ ...event, generation: 2 }, session, live).verdict).toBe('reject');
    expect(classifyCallback({ ...event, authorityEpoch: 0 }, session, live)).toEqual({
      verdict: 'evidence-only',
      reason: 'callback-other-authority-epoch',
    });
    expect(classifyCallback(event, session, { ...live, mediaGeneration: 2 })).toEqual({
      verdict: 'evidence-only',
      reason: 'callback-obsolete-generation',
    });
    expect(classifyCallback(event, session, { ...live, state: 'interrupted' })).toEqual({
      verdict: 'evidence-only',
      reason: 'callback-after-interrupted',
    });
  });
});

describe('protective continuity', () => {
  it('holds only the observation surface even when handed the full adapter', () => {
    const h = createTelehealthHarness();
    const held = (h.workflow.continuity as unknown as { observation: Record<string, unknown> })
      .observation;
    expect(held['createSession']).toBeUndefined();
    expect(held['joinSession']).toBeUndefined();
    expect(typeof held['fetchSessionEvents']).toBe('function');
  });

  it('stores a duplicate provider event once and refuses a changed payload under the same id', async () => {
    const h = createTelehealthHarness();
    const { started } = await h.startPermitted(1);
    const [g1] = await h.store.listMediaSessions(NORTHWIND, started.visitId);
    if (g1 === undefined) throw new Error('no media session recorded');
    const envelope = { ...g1, patientId: PATIENT, appointmentId: started.appointmentId };
    const emitted = h.video.emit(envelope, 'joined', h.clock.now());
    const first = await h.workflow.continuity.collect(started);
    const second = await h.workflow.continuity.collect(started);
    expect(first.stored).toBeGreaterThanOrEqual(1);
    expect(second.stored).toBe(0);
    h.video.emit(envelope, 'joined', h.clock.now(), h.clock.now(), {
      providerEventId: emitted.providerEventId,
      payloadHash: 'f'.repeat(64),
    });
    await expect(h.workflow.continuity.collect(started)).rejects.toMatchObject({
      code: 'RECEIPT_MISMATCH',
    });
  });

  it('the opener refuses any port not bound to RAIL-006 / AUTH-017', () => {
    const h = createTelehealthHarness();
    expect(() => new MediaSessionOpener({ ...h.video, railId: 'RAIL-999' } as never)).toThrow(
      /RAIL-006/,
    );
  });
});
