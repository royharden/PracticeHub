/**
 * `rail006-video-port/v1` synthetic double (assignment ruling 6). Its status
 * vocabulary maps exactly onto the frozen RAIL-006 `video-sim` responses
 * (`rail006StatusMap`), but it cannot satisfy the real-provider gate: heavy
 * acceptance binds the identical contract to the existing local video-sim and
 * a real adapter waits for EW-008. No media infrastructure, no network.
 *
 * Effect identity = tenant + visit + generation + operation + idempotency key.
 * Exact replay returns the original refs; a changed input under the same key
 * is rejected; an armed X-02 death persists an unknown effect that a restart
 * must reconcile rather than resend.
 */
import {
  RAIL006_VIDEO_PORT_V1,
  type MediaCallbackEvent,
  type MediaCursor,
  type MediaEffectReceipt,
  type MediaEffectRequest,
  type MediaEventPage,
  type VideoMediaPortV1,
} from '../ports.js';
import { canonicalHash } from '../types.js';

export const RAIL006_VIDEO_DOUBLE_V1 = 'rail006-video-double/v1' as const;
export const RAIL006_PROVIDER_VERSION = 'video-api-v1' as const;

/**
 * RAIL-006 video-sim response status -> MediaEffectReceipt status. `uncertain`
 * (X-02 / X-05 class) is `unknown`: reconciliation-required, never resent;
 * `unavailable` (X-16) is `rejected` with no phantom session.
 */
export const rail006StatusMap = {
  accepted: 'accepted',
  deduplicated: 'already-applied',
  uncertain: 'unknown',
  unavailable: 'rejected',
  rejected: 'rejected',
  conflict: 'rejected',
  throttled: 'rejected',
  unauthorized: 'rejected',
  malformed: 'rejected',
} as const;

export type Rail006Fault = 'none' | 'unavailable' | 'die-after-effect' | 'late-event';

interface StoredEffect {
  readonly request: MediaEffectRequest;
  readonly receipt: MediaEffectReceipt;
  readonly landed: boolean;
}

export class Rail006VideoDoubleV1 implements VideoMediaPortV1 {
  public readonly contractId = RAIL006_VIDEO_PORT_V1;
  public readonly railId = 'RAIL-006' as const;
  public readonly authorityId = 'AUTH-017' as const;
  public readonly adapterMode = 'synthetic' as const;
  public readonly doubleId = RAIL006_VIDEO_DOUBLE_V1;
  public readonly network = 'none' as const;
  public readonly effectCalls: MediaEffectRequest[] = [];
  private readonly effects = new Map<string, StoredEffect>();
  private readonly events = new Map<string, MediaCallbackEvent[]>();
  private fault: Rail006Fault = 'none';
  private eventSequence = 0;
  private sessionSequence = 0;

  /** Arm one fault for the next effect request only (sim `arm` with count 1). */
  public arm(fault: Rail006Fault): void {
    this.fault = fault;
  }

  /** Count of external effects that actually landed — the no-resend proof. */
  public landedEffects(): number {
    return [...this.effects.values()].filter((effect) => effect.landed).length;
  }

  public createSession(request: MediaEffectRequest): Promise<MediaEffectReceipt> {
    return this.effect(request, 'create-session');
  }

  public joinSession(request: MediaEffectRequest): Promise<MediaEffectReceipt> {
    return this.effect(request, 'join-session');
  }

  /**
   * Reconcile an unknown outcome by effect identity: returns what the provider
   * recorded, never issuing a second external effect.
   */
  public lookupEffect(request: MediaEffectRequest): MediaEffectReceipt | null {
    return this.effects.get(effectKey(request))?.receipt ?? null;
  }

  public fetchSessionEvents(cursor: MediaCursor): Promise<MediaEventPage> {
    const all = this.events.get(sessionKey(cursor)) ?? [];
    const startIndex =
      cursor.afterProviderEventId === undefined
        ? 0
        : all.findIndex((event) => event.providerEventId === cursor.afterProviderEventId) + 1;
    const events = all.slice(Math.max(0, startIndex));
    const last = events[events.length - 1];
    return Promise.resolve({
      cursor,
      events,
      ...(last !== undefined
        ? { nextCursor: { ...cursor, afterProviderEventId: last.providerEventId } }
        : {}),
      providerVersion: RAIL006_PROVIDER_VERSION,
      observedAt: last?.recordedAt ?? '2026-01-01T00:00:00Z',
    });
  }

  /** Provider-side event injection for tests (drop, rejoin, late delivery). */
  public emit(
    session: Pick<MediaCallbackEvent, 'tenantId' | 'visitId' | 'mediaSessionId' | 'generation'> & {
      readonly appointmentId: string;
      readonly patientId: string;
      readonly authorityEpoch: number;
    },
    kind: MediaCallbackEvent['kind'],
    occurredAt: string,
    recordedAt = occurredAt,
    overrides: Partial<MediaCallbackEvent> = {},
  ): MediaCallbackEvent {
    this.eventSequence += 1;
    const event: MediaCallbackEvent = {
      tenantId: session.tenantId,
      visitId: session.visitId,
      mediaSessionId: session.mediaSessionId,
      generation: session.generation,
      providerEventId: `pev-${this.eventSequence}`,
      providerEventVersion: 1,
      kind,
      occurredAt,
      recordedAt,
      receiptRef: `rail006-evt-receipt-${this.eventSequence}`,
      payloadHash: canonicalHash({ kind, occurredAt, session: session.mediaSessionId }),
      authorityEpoch: session.authorityEpoch,
      synthetic: true,
      ...overrides,
    };
    const key = sessionKey({
      tenantId: session.tenantId,
      patientId: session.patientId,
      visitId: session.visitId,
      appointmentId: session.appointmentId,
      mediaSessionId: session.mediaSessionId,
      generation: session.generation,
      authorityEpoch: session.authorityEpoch,
    });
    this.events.set(key, [...(this.events.get(key) ?? []), event]);
    return event;
  }

  private effect(
    request: MediaEffectRequest,
    operation: MediaEffectRequest['operation'],
  ): Promise<MediaEffectReceipt> {
    if (request.synthetic !== true) return Promise.reject(new Error('RAIL006_SYNTHETIC_ONLY'));
    if (request.operation !== operation)
      return Promise.reject(new Error('RAIL006_OPERATION_MISMATCH'));
    this.effectCalls.push(request);
    const key = effectKey(request);
    const prior = this.effects.get(key);
    const fault = this.fault;
    this.fault = 'none';
    if (prior !== undefined) {
      if (prior.request.inputHash !== request.inputHash) {
        return Promise.resolve({ ...this.echo(request), status: 'rejected' });
      }
      // Re-delivery of a known key: the ledger's recorded state, no new effect.
      return Promise.resolve(
        prior.receipt.status === 'unknown'
          ? prior.receipt
          : { ...prior.receipt, status: 'already-applied' },
      );
    }
    if (fault === 'unavailable') {
      const receipt: MediaEffectReceipt = { ...this.echo(request), status: 'rejected' };
      this.effects.set(key, { request, receipt, landed: false });
      return Promise.resolve(receipt);
    }
    this.sessionSequence += 1;
    const landedReceipt: MediaEffectReceipt = {
      ...this.echo(request),
      status: 'accepted',
      providerSessionRef: `rail006-session-${this.sessionSequence}`,
      providerReceiptRef: `rail006-receipt-${this.sessionSequence}`,
    };
    const landedKind = operation === 'create-session' ? 'created' : 'joined';
    if (fault === 'die-after-effect') {
      // X-02: the effect landed at the provider (its session event exists) and
      // the process died before the receipt; the ledger holds `unknown` until
      // reconciliation by effect identity — never a resend.
      const unknown: MediaEffectReceipt = { ...this.echo(request), status: 'unknown' };
      this.effects.set(key, { request, receipt: unknown, landed: true });
      this.effects.set(`${key}#landed`, { request, receipt: landedReceipt, landed: false });
      this.emit(request, landedKind, request.actionAt, request.actionAt, {
        receiptRef: landedReceipt.providerReceiptRef ?? 'rail006-receipt-unknown',
      });
      return Promise.reject(new Error('RAIL006_PROCESS_KILLED_AFTER_EFFECT'));
    }
    this.effects.set(key, { request, receipt: landedReceipt, landed: true });
    // X-08 late delivery: the provider event lands hours after the effect.
    const recordedAt =
      fault === 'late-event'
        ? new Date(Date.parse(request.actionAt) + 6 * 3_600_000).toISOString()
        : request.actionAt;
    this.emit(request, landedKind, request.actionAt, recordedAt, {
      receiptRef: landedReceipt.providerReceiptRef ?? 'rail006-receipt',
    });
    return Promise.resolve(landedReceipt);
  }

  /** Recovery view: the landed receipt behind an unknown (X-02) effect. */
  public resolveUnknown(request: MediaEffectRequest): MediaEffectReceipt | null {
    const key = effectKey(request);
    const landed = this.effects.get(`${key}#landed`);
    if (landed === undefined) return this.effects.get(key)?.receipt ?? null;
    this.effects.set(key, { request, receipt: landed.receipt, landed: true });
    this.effects.delete(`${key}#landed`);
    return landed.receipt;
  }

  private echo(request: MediaEffectRequest): Omit<MediaEffectReceipt, 'status'> {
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
      providerVersion: RAIL006_PROVIDER_VERSION,
      observedAt: request.actionAt,
      synthetic: true,
    };
  }
}

const effectKey = (request: MediaEffectRequest): string =>
  [
    request.tenantId,
    request.visitId,
    request.generation,
    request.operation,
    request.idempotencyKey,
  ].join('|');

const sessionKey = (cursor: Omit<MediaCursor, 'afterProviderEventId'>): string =>
  [cursor.tenantId, cursor.visitId, cursor.mediaSessionId, cursor.generation].join('|');
