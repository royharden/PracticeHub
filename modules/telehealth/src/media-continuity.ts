/**
 * Media-session continuity (prep sections 4.5, 5.2, 7): one visit survives
 * video drop, phone fallback and rejoin; every media effect is a durable
 * intent BEFORE the rail call; unknown outcomes are reconciled by effect
 * identity, never blindly resent; late, duplicate, old-generation or
 * old-epoch callbacks are evidence only and can never advance, revive or
 * complete a visit.
 *
 * The split is structural (assignment repair-1, Q1 condition 1):
 * - `MediaContinuity` is PROTECTIVE. It holds only a `MediaObservationPort`
 *   (see `observationOnly`) and so cannot create or join a session.
 * - `MediaSessionOpener` is GATED. It alone holds a `MediaSessionEffectPort`,
 *   and only the capability-checked command handlers ever construct it.
 */
import {
  observationOnly,
  type MediaCallbackEvent,
  type MediaCursor,
  type MediaEffectReceipt,
  type MediaEffectRequest,
  type MediaObservationPort,
  type MediaSessionEffectPort,
  type TelehealthStore,
} from './ports.js';
import {
  canonicalHash,
  TelehealthError,
  type MediaEventRecord,
  type MediaSessionRecord,
  type ReconciliationRecord,
  type TelehealthVisit,
} from './types.js';

// --- Receipt and callback validation ---------------------------------------------

/** Every identity field and the input hash must echo exactly (prep 4.5). */
export function mediaReceiptProblems(
  request: MediaEffectRequest,
  receipt: MediaEffectReceipt,
): readonly string[] {
  const problems: string[] = [];
  const fields = [
    'tenantId',
    'patientId',
    'visitId',
    'appointmentId',
    'mediaSessionId',
    'generation',
    'operation',
    'idempotencyKey',
    'inputHash',
    'actionAt',
  ] as const;
  for (const field of fields) {
    if (receipt[field] !== request[field]) problems.push(`receipt-${field}-mismatch`);
  }
  if (receipt.synthetic !== true) problems.push('receipt-not-synthetic');
  if (
    (receipt.status === 'accepted' || receipt.status === 'already-applied') &&
    !receipt.providerSessionRef
  ) {
    problems.push('receipt-missing-session-ref');
  }
  return problems;
}

export type CallbackClassification =
  | { readonly verdict: 'advance' }
  | { readonly verdict: 'evidence-only'; readonly reason: string }
  | { readonly verdict: 'reject'; readonly reason: string };

/**
 * Callback envelope policy: a wrong tenant/visit/session is rejected (it can
 * not even be stored under this tenant); a valid envelope that is late, for an
 * obsolete generation, from another authority epoch, or arriving after the
 * visit left live care is retained as non-advancing evidence.
 */
export function classifyCallback(
  event: MediaCallbackEvent,
  session: MediaSessionRecord,
  visit: Pick<TelehealthVisit, 'tenantId' | 'visitId' | 'mediaGeneration' | 'state'>,
): CallbackClassification {
  if (event.synthetic !== true) return { verdict: 'reject', reason: 'callback-not-synthetic' };
  if (event.tenantId !== visit.tenantId)
    return { verdict: 'reject', reason: 'callback-wrong-tenant' };
  if (event.visitId !== visit.visitId) return { verdict: 'reject', reason: 'callback-wrong-visit' };
  if (event.mediaSessionId !== session.mediaSessionId || event.generation !== session.generation) {
    return { verdict: 'reject', reason: 'callback-wrong-session' };
  }
  if (event.authorityEpoch !== session.authorityEpoch) {
    return { verdict: 'evidence-only', reason: 'callback-other-authority-epoch' };
  }
  if (session.generation !== visit.mediaGeneration) {
    return { verdict: 'evidence-only', reason: 'callback-obsolete-generation' };
  }
  const live = visit.state === 'in-progress-video' || visit.state === 'paused-media-failure';
  if (!live) return { verdict: 'evidence-only', reason: `callback-after-${visit.state}` };
  return { verdict: 'advance' };
}

const cursorFor = (visit: TelehealthVisit, session: MediaSessionRecord): MediaCursor => ({
  tenantId: visit.tenantId,
  patientId: visit.patientId,
  visitId: visit.visitId,
  appointmentId: visit.appointmentId,
  mediaSessionId: session.mediaSessionId,
  generation: session.generation,
  authorityEpoch: session.authorityEpoch,
});

export interface MediaSignals {
  /** The CURRENT generation reported a drop/failure while care was live. */
  readonly currentDropped: boolean;
  readonly currentEnded: boolean;
  readonly stored: number;
  readonly evidenceOnly: readonly string[];
  readonly rejected: readonly string[];
}

// --- Protective side ---------------------------------------------------------------

/** Protective media evidence + reconciliation. Cannot create or join a session. */
export class MediaContinuity {
  private readonly observation: MediaObservationPort;

  public constructor(
    private readonly store: TelehealthStore,
    observation: MediaObservationPort,
  ) {
    // Even if handed the full adapter, keep only the observation surface.
    this.observation = observationOnly(observation);
  }

  /** Collect provider events for every generation; store evidence; report signals. */
  public async collect(visit: TelehealthVisit): Promise<MediaSignals> {
    const sessions = await this.store.listMediaSessions(visit.tenantId, visit.visitId);
    let currentDropped = false;
    let currentEnded = false;
    let stored = 0;
    const evidenceOnly: string[] = [];
    const rejected: string[] = [];
    for (const session of sessions) {
      if (session.state === 'intent-recorded' || session.state === 'rejected') continue;
      const page = await this.observation.fetchSessionEvents(cursorFor(visit, session));
      for (const event of page.events) {
        const classification = classifyCallback(event, session, visit);
        if (classification.verdict === 'reject') {
          rejected.push(`${event.providerEventId}:${classification.reason}`);
          continue;
        }
        const advancing = classification.verdict === 'advance';
        const record: MediaEventRecord = {
          tenantId: visit.tenantId,
          providerEventId: event.providerEventId,
          visitId: visit.visitId,
          generation: event.generation,
          mediaSessionId: event.mediaSessionId,
          kind: event.kind,
          providerEventVersion: event.providerEventVersion,
          occurredAt: event.occurredAt,
          recordedAt: event.recordedAt,
          receiptRef: event.receiptRef,
          payloadHash: event.payloadHash,
          late: !advancing,
          advanced:
            advancing &&
            (event.kind === 'dropped' || event.kind === 'failed' || event.kind === 'ended'),
          synthetic: true,
        };
        const outcome = await this.store.appendMediaEvidence(record);
        if (outcome === 'inserted') stored += 1;
        if (!advancing) {
          evidenceOnly.push(`${event.providerEventId}:${classification.reason}`);
        } else if (
          outcome === 'inserted' &&
          (event.kind === 'dropped' || event.kind === 'failed')
        ) {
          currentDropped = true;
        } else if (outcome === 'inserted' && event.kind === 'ended') {
          currentEnded = true;
        }
      }
    }
    return { currentDropped, currentEnded, stored, evidenceOnly, rejected };
  }

  /**
   * Unknown-outcome reconciliation (prep 7 step 7, RAIL-006 X-02): decide
   * whether an intent-recorded or reconciliation-required generation landed by
   * reading the provider's session events for that exact effect identity. It
   * never calls create/join — it cannot.
   */
  public async reconcile(
    visit: TelehealthVisit,
    session: MediaSessionRecord,
  ): Promise<'landed' | 'not-landed-yet'> {
    const page = await this.observation.fetchSessionEvents(cursorFor(visit, session));
    const landed = page.events.some(
      (event) =>
        event.tenantId === visit.tenantId &&
        event.visitId === visit.visitId &&
        event.mediaSessionId === session.mediaSessionId &&
        event.generation === session.generation &&
        (event.kind === 'created' || event.kind === 'joined'),
    );
    return landed ? 'landed' : 'not-landed-yet';
  }
}

export const effectIdentity = (
  session: Pick<
    MediaSessionRecord,
    'tenantId' | 'visitId' | 'generation' | 'operation' | 'idempotencyKey'
  >,
): string =>
  [
    session.tenantId,
    session.visitId,
    session.generation,
    session.operation,
    session.idempotencyKey,
  ].join('|');

// --- Gated side ---------------------------------------------------------------------

export interface MediaOpenRequest {
  readonly visit: TelehealthVisit;
  readonly generation: number;
  readonly operation: 'create-session' | 'join-session';
  readonly idempotencyKey: string;
  readonly authorityEpoch: number;
  readonly capabilityVersion: number;
  readonly actionAt: string;
}

export type MediaOpenOutcome =
  | {
      readonly status: 'active';
      readonly session: MediaSessionRecord;
      readonly receipt: MediaEffectReceipt;
    }
  | { readonly status: 'rejected'; readonly session: MediaSessionRecord }
  | {
      readonly status: 'reconciliation-required';
      readonly session: MediaSessionRecord;
      readonly reason: string;
    };

/**
 * The only holder of the media effect port. `recordIntent` commits the durable
 * intent inside the caller's visit mutation; `dispatch` then calls the rail
 * after that commit and maps the receipt. A thrown/timeout/mismatched receipt
 * is `reconciliation-required` with no resend.
 */
export class MediaSessionOpener {
  public constructor(private readonly effects: MediaSessionEffectPort) {
    if (effects.railId !== 'RAIL-006' || effects.authorityId !== 'AUTH-017') {
      throw new TelehealthError('RECEIPT_MISMATCH', 'media effects must bind RAIL-006 / AUTH-017');
    }
  }

  public intentFor(request: MediaOpenRequest): {
    session: MediaSessionRecord;
    effect: MediaEffectRequest;
  } {
    const { visit } = request;
    const mediaSessionId = `media-${visit.visitId}-g${request.generation}`;
    const effect: Omit<MediaEffectRequest, 'inputHash'> = {
      tenantId: visit.tenantId,
      patientId: visit.patientId,
      visitId: visit.visitId,
      appointmentId: visit.appointmentId,
      mediaSessionId,
      generation: request.generation,
      operation: request.operation,
      idempotencyKey: request.idempotencyKey,
      actionAt: request.actionAt,
      authorityEpoch: request.authorityEpoch,
      capabilityVersion: request.capabilityVersion,
      synthetic: true,
    };
    const inputHash = canonicalHash(effect);
    return {
      effect: { ...effect, inputHash },
      session: {
        tenantId: visit.tenantId,
        visitId: visit.visitId,
        generation: request.generation,
        mediaSessionId,
        operation: request.operation,
        idempotencyKey: request.idempotencyKey,
        inputHash,
        authorityEpoch: request.authorityEpoch,
        capabilityVersion: request.capabilityVersion,
        adapterContractId: this.effects.contractId,
        adapterMode: this.effects.adapterMode,
        state: 'intent-recorded',
        providerSessionRef: null,
        providerReceiptRef: null,
        requestedAt: request.actionAt,
        synthetic: true,
      },
    };
  }

  /** Rail call AFTER the intent committed. Never retried here. */
  public async dispatch(
    session: MediaSessionRecord,
    effect: MediaEffectRequest,
  ): Promise<MediaOpenOutcome> {
    let receipt: MediaEffectReceipt;
    try {
      receipt =
        effect.operation === 'create-session'
          ? await this.effects.createSession(effect)
          : await this.effects.joinSession(effect);
    } catch (error) {
      return {
        status: 'reconciliation-required',
        session: { ...session, state: 'reconciliation-required' },
        reason: `rail-no-receipt:${(error as Error).message}`,
      };
    }
    const problems = mediaReceiptProblems(effect, receipt);
    if (problems.length > 0) {
      return {
        status: 'reconciliation-required',
        session: { ...session, state: 'reconciliation-required' },
        reason: problems.join(','),
      };
    }
    if (receipt.status === 'unknown') {
      return {
        status: 'reconciliation-required',
        session: { ...session, state: 'reconciliation-required' },
        reason: 'rail-outcome-unknown',
      };
    }
    if (receipt.status === 'rejected') {
      return { status: 'rejected', session: { ...session, state: 'rejected' } };
    }
    return {
      status: 'active',
      receipt,
      session: {
        ...session,
        state: 'active',
        providerSessionRef: receipt.providerSessionRef ?? null,
        providerReceiptRef: receipt.providerReceiptRef ?? null,
      },
    };
  }
}

export function reconciliationFor(
  session: MediaSessionRecord,
  state: ReconciliationRecord['state'],
  attempts: number,
  receiptRef: string | null,
): ReconciliationRecord {
  return {
    tenantId: session.tenantId,
    visitId: session.visitId,
    effectIdentity: effectIdentity(session),
    kind: 'media-unknown-outcome',
    state,
    attempts,
    receiptRef,
    synthetic: true,
  };
}
