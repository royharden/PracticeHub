import { createHash } from 'node:crypto';

/**
 * Telnyx-class secondary CPaaS versioned double (RAIL-004, WP-044).
 *
 * `docs/contracts/vendor-sim-scenario-api.md` (FROZEN) §7 lists only
 * RAIL-002/003/008/009/022 as delivered by WP-027; RAIL-004 does not appear in
 * `sims/vendor-simulator/src/rails.ts` and is not registered against the live
 * simulator. This client is therefore a VERSIONED DOUBLE against the same
 * envelope grammar the registered rails already use (frozen §2/§4/§6 shapes),
 * not a binding to a live rail declaration. `CPAAS_B_VENDOR_PINNED_VERSION`
 * below is this package's own placeholder pin; when root registers RAIL-004 in
 * `rails.ts`, its `pinnedVendorVersion` must equal this constant (or this
 * client's version-drift check fires on every clean send) — see the open
 * issues in this package's delivery receipt.
 *
 * The result this client returns is structurally identical to the frozen
 * `modules/comms/src/v2-contract.ts` `ProviderResult` (this package carries no
 * dependency on `@practicehub/comms`, so the shape is mirrored, not imported —
 * the same "structural mirror, no runtime edge" device the RAIL-003
 * `TwilioSimClient` documents for itself). Unlike that client, this one keeps
 * `status` (the full closed `ProviderStatus` vocabulary) on the result instead
 * of collapsing it into a three-value `deliveryState` — see the note on
 * `adapters/cpaas-twilio/src/sim-client.ts` at the bottom of this file.
 */

/** Mirrors v2-contract `providerStatuses`. */
export const cpaasBProviderStatuses = [
  'accepted',
  'deduplicated',
  'throttled',
  'rejected',
  'uncertain',
  'unauthorized',
  'conflict',
  'unavailable',
  'malformed',
] as const;
export type CpaasBProviderStatus = (typeof cpaasBProviderStatuses)[number];

/** Mirrors v2-contract `effectStates`. */
export const cpaasBEffectStates = ['unknown', 'partial', 'landed', 'not-landed'] as const;
export type CpaasBEffectState = (typeof cpaasBEffectStates)[number];

/** Mirrors v2-contract `receiptOutcomes`. */
export const cpaasBReceiptOutcomes = [
  'delivered',
  'failed',
  'undeliverable',
  'bounced',
  'complained',
  'stop',
] as const;
export type CpaasBReceiptOutcome = (typeof cpaasBReceiptOutcomes)[number];

export const CPAAS_B_CONTRACT_VERSION = 'telnyx-class-sim-contract-v1';
/**
 * The vendor-side pinned version this client expects back on the transport
 * envelope (drift detection). No live rail declares this yet (RAIL-004 is
 * unregistered — see the file header), so this is presently the same string
 * as the module contract version above; it is named separately because the
 * two are NOT guaranteed to stay equal once root registers a real
 * `pinnedVendorVersion` for RAIL-004 in `rails.ts` (RAIL-009 already shows the
 * two diverging: `esp-api-v1` vendor pin vs `esp-sim-contract-v1` module
 * contract — see `adapters/esp/src/sim-client.ts`).
 */
const CPAAS_B_VENDOR_PINNED_VERSION = CPAAS_B_CONTRACT_VERSION;

export class CpaasBSimError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'CpaasBSimError';
  }
}

export interface HttpTransport {
  post(path: string, body: Readonly<Record<string, unknown>>): Promise<unknown>;
  get(path: string): Promise<unknown>;
}

export interface CpaasBRequest {
  readonly tenantId: string;
  readonly threadId: string;
  readonly messageId: string;
  readonly attemptId: string;
  readonly payloadRef: string;
  readonly owningAddressRef: string;
  readonly authorityEpoch: number;
  readonly requestedAt: string;
}

/** Structurally mirrors v2-contract `ProviderResult`; no runtime edge. */
export interface CpaasBResult {
  readonly providerClass: 'telnyx-class';
  readonly providerContractVersion: typeof CPAAS_B_CONTRACT_VERSION;
  readonly railId: 'RAIL-004';
  readonly attemptId: string;
  readonly effectKey: string;
  readonly receiptRef: string | null;
  readonly status: CpaasBProviderStatus;
  readonly effectState: CpaasBEffectState;
  readonly requiresReconciliation: boolean;
  readonly retryAfterSeconds: number | null;
  readonly synthetic: true;
}

/** Structurally mirrors v2-contract `ProviderReceipt`; no runtime edge. */
export interface CpaasBReceipt {
  readonly tenantId: string;
  readonly railId: 'RAIL-004';
  readonly receiptEventKey: string;
  readonly attemptId: string;
  readonly effectKey: string;
  readonly outcome: CpaasBReceiptOutcome;
  readonly observedAt: string;
  readonly providerSeq: number | null;
  readonly synthetic: true;
}

function object(value: unknown, message: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new CpaasBSimError(message);
  }
  return value as Record<string, unknown>;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function requireCpaasBRequest(request: CpaasBRequest): void {
  const stringFields = [
    'tenantId',
    'threadId',
    'messageId',
    'attemptId',
    'payloadRef',
    'owningAddressRef',
    'requestedAt',
  ] as const;
  for (const field of stringFields) {
    if (!nonEmptyString(request[field])) {
      throw new CpaasBSimError(`cpaas-b request is missing or misshapen field ${field}`);
    }
  }
  if (!Number.isInteger(request.authorityEpoch) || request.authorityEpoch < 0) {
    throw new CpaasBSimError('cpaas-b request authorityEpoch must be a non-negative integer');
  }
}

/** `coherent()` mirrors the RAIL-003 `TwilioSimClient` rule exactly. */
function coherent(status: CpaasBProviderStatus, state: CpaasBEffectState): boolean {
  if (status === 'accepted') return state === 'landed' || state === 'partial';
  if (status === 'deduplicated') return state === 'landed';
  if (status === 'uncertain') return state === 'unknown' || state === 'partial';
  return state === 'not-landed';
}

function cpaasBIdempotencyKey(tenantId: string, messageId: string, attemptId: string): string {
  return `cpaas-b-${createHash('sha256')
    .update(JSON.stringify([tenantId, messageId, attemptId]))
    .digest('hex')}`;
}

interface Correlation {
  readonly tenantId: string;
  readonly attemptId: string;
}

export class CpaasBSimClient {
  private readonly correlations = new Map<string, Correlation>();

  public constructor(private readonly transport: HttpTransport) {}

  public async send(request: CpaasBRequest): Promise<CpaasBResult> {
    requireCpaasBRequest(request);
    const idempotencyKey = cpaasBIdempotencyKey(
      request.tenantId,
      request.messageId,
      request.attemptId,
    );
    const raw = await this.transport.post('/rails/RAIL-004/send-message', {
      idempotencyKey,
      payloadRef: request.payloadRef,
      requestedAt: request.requestedAt,
      payload: {
        threadRef: JSON.stringify([request.tenantId, request.threadId]),
        owningAddressRef: request.owningAddressRef,
        authorityEpoch: request.authorityEpoch,
      },
      synthetic: true,
    });

    const envelope = object(raw, 'cpaas-b returned a malformed envelope');
    if (envelope['synthetic'] !== true) {
      throw new CpaasBSimError('cpaas-b envelope is not marked synthetic');
    }
    const response = object(envelope['response'], 'cpaas-b returned a malformed response');
    if (response['synthetic'] !== true) {
      throw new CpaasBSimError('cpaas-b response is not marked synthetic');
    }
    if (response['railId'] !== 'RAIL-004') {
      throw new CpaasBSimError('cpaas-b response railId does not belong to this rail');
    }
    if (response['operation'] !== 'send-message') {
      throw new CpaasBSimError('cpaas-b response operation does not match the request');
    }
    if (response['idempotencyKey'] !== idempotencyKey) {
      throw new CpaasBSimError(
        'cpaas-b response idempotency-key does not correlate to this tenant/message/attempt',
      );
    }
    if (response['vendorVersion'] !== CPAAS_B_VENDOR_PINNED_VERSION) {
      throw new CpaasBSimError('cpaas-b response vendor version drifted from the pinned contract');
    }
    const status = response['status'];
    if (!cpaasBProviderStatuses.includes(status as CpaasBProviderStatus)) {
      throw new CpaasBSimError('cpaas-b response status is not in the closed vocabulary');
    }
    const effectState = response['effectState'];
    if (!cpaasBEffectStates.includes(effectState as CpaasBEffectState)) {
      throw new CpaasBSimError('cpaas-b response effectState is not in the closed vocabulary');
    }
    if (!coherent(status as CpaasBProviderStatus, effectState as CpaasBEffectState)) {
      throw new CpaasBSimError('cpaas-b response status and effectState are incoherent');
    }
    if (!nonEmptyString(response['effectKey'])) {
      throw new CpaasBSimError('cpaas-b response is missing effectKey');
    }
    if (response['receiptRef'] !== null && typeof response['receiptRef'] !== 'string') {
      throw new CpaasBSimError('cpaas-b response receiptRef has the wrong type');
    }
    const requiresReconciliation = response['requiresReconciliation'];
    if (typeof requiresReconciliation !== 'boolean') {
      throw new CpaasBSimError('cpaas-b response requiresReconciliation has the wrong type');
    }
    if (
      (effectState === 'unknown' || effectState === 'partial') &&
      requiresReconciliation !== true
    ) {
      throw new CpaasBSimError(
        'cpaas-b response requiresReconciliation must be true for an unknown or partial effect',
      );
    }
    const retryAfterSeconds = response['retryAfterSeconds'];
    if (retryAfterSeconds !== null && typeof retryAfterSeconds !== 'number') {
      throw new CpaasBSimError('cpaas-b response retryAfterSeconds has the wrong type');
    }

    this.correlations.set(idempotencyKey, {
      tenantId: request.tenantId,
      attemptId: request.attemptId,
    });

    return {
      providerClass: 'telnyx-class',
      providerContractVersion: CPAAS_B_CONTRACT_VERSION,
      railId: 'RAIL-004',
      attemptId: request.attemptId,
      effectKey: response['effectKey'] as string,
      receiptRef: response['receiptRef'] as string | null,
      status: status as CpaasBProviderStatus,
      effectState: effectState as CpaasBEffectState,
      requiresReconciliation,
      retryAfterSeconds: retryAfterSeconds as number | null,
      synthetic: true,
    };
  }

  /**
   * Parses the simulator receipts envelope into `ProviderReceipt`-shaped
   * records. Duplicates and out-of-order receipts are returned as separate
   * array entries in delivery order — this client never folds them, the app
   * does (`docs/contracts/vendor-sim-scenario-api.md` §2 "one external effect
   * per idempotency key" is a ledger property, not a receipt-stream property).
   *
   * The frozen `SimReceipt` shape (`sims/vendor-sim-kit/src/store.ts`) carries
   * no `tenantId` or `attemptId` — the ledger is intentionally PHI-free and
   * request-shape-free. This client recovers both from an in-memory
   * correlation cache keyed by idempotency key and populated by `send()`. That
   * cache does not survive a process restart; cross-restart receipt
   * correlation is root's `rail-reconciliation` module's job against its own
   * persisted attempt records, not this adapter's (see this package's open
   * issues).
   */
  public async drainReceipts(): Promise<readonly CpaasBReceipt[]> {
    const raw = await this.transport.get('/receipts/RAIL-004');
    const envelope = object(raw, 'cpaas-b returned a malformed receipts envelope');
    if (envelope['synthetic'] !== true) {
      throw new CpaasBSimError('cpaas-b receipts envelope is not marked synthetic');
    }
    const list = envelope['receipts'];
    if (!Array.isArray(list)) {
      throw new CpaasBSimError('cpaas-b receipts envelope did not carry a receipts array');
    }
    return list.map((item) => this.parseReceipt(item));
  }

  private parseReceipt(value: unknown): CpaasBReceipt {
    const raw = object(value, 'cpaas-b returned a malformed receipt');
    if (raw['synthetic'] !== true) {
      throw new CpaasBSimError('cpaas-b receipt is not marked synthetic');
    }
    if (raw['railId'] !== 'RAIL-004') {
      throw new CpaasBSimError('cpaas-b receipt railId does not belong to this rail');
    }
    const outcome = raw['outcome'];
    if (!cpaasBReceiptOutcomes.includes(outcome as CpaasBReceiptOutcome)) {
      throw new CpaasBSimError('cpaas-b receipt outcome is not in the closed vocabulary');
    }
    if (!nonEmptyString(raw['effectKey'])) {
      throw new CpaasBSimError('cpaas-b receipt is missing effectKey');
    }
    if (!nonEmptyString(raw['receiptRef'])) {
      throw new CpaasBSimError('cpaas-b receipt is missing receiptRef');
    }
    if (!nonEmptyString(raw['idempotencyKey'])) {
      throw new CpaasBSimError('cpaas-b receipt is missing idempotencyKey');
    }
    if (!nonEmptyString(raw['emittedAt'])) {
      throw new CpaasBSimError('cpaas-b receipt is missing emittedAt');
    }
    const effectKey = raw['effectKey'] as string;
    const receiptRef = raw['receiptRef'] as string;
    const idempotencyKey = raw['idempotencyKey'] as string;
    const emittedAt = raw['emittedAt'] as string;
    const sequence = raw['providerSeq'] ?? raw['sequence'] ?? null;
    if (sequence !== null && typeof sequence !== 'number') {
      throw new CpaasBSimError('cpaas-b receipt sequence has the wrong type');
    }
    const correlation = this.correlations.get(idempotencyKey);
    if (correlation === undefined) {
      throw new CpaasBSimError('cpaas-b receipt correlates to no attempt this client has sent');
    }
    return {
      tenantId: correlation.tenantId,
      railId: 'RAIL-004',
      receiptEventKey: receiptRef,
      attemptId: correlation.attemptId,
      effectKey,
      outcome: outcome as CpaasBReceiptOutcome,
      observedAt: emittedAt,
      providerSeq: sequence as number | null,
      synthetic: true,
    };
  }
}

/**
 * Parity note (task item 6): the RAIL-003 reference client
 * (`adapters/cpaas-twilio/src/sim-client.ts`, not edited by this package) maps
 * its simulator response into `MessageSendResult`, which carries `status` and
 * a derived three-value `deliveryState` but DROPS `effectState` entirely —
 * `ProviderResult.effectState` has no field to land in on that client today.
 * For root to run `modules/comms/fixtures/cpaas-parity-corpus.v1.json`
 * (this package's corpus) against RAIL-003, `TwilioSimClient.sendMessage` must
 * add an `effectState` field to `MessageSendResult` (the value is already
 * computed internally as `response.effectState` before being collapsed into
 * `deliveryState` — see `parseResponse`/`deliveryState` in that file) and
 * `drainReceipts()` must be built out to return `ProviderReceipt`-shaped
 * records instead of `Promise<unknown>`, using the same correlation strategy
 * documented above.
 */
