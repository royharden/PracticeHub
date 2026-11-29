/**
 * Thread API v2 persistence (WP-044): the immutable send intent, its attempts
 * and receipts. Every write is idempotent under its natural key and refuses a
 * replay whose payload changed. Intent lifecycle moves only along legal
 * transitions under a row lock; landed/cancelled are terminal (also enforced by
 * the 0078 trigger). Schema: modules/comms/migrations/0078-thread-v2.sql.
 */

import { createHash } from 'node:crypto';

import type { Queryable } from '@practicehub/events';

import { reconcileIntent, type AttemptRecord, type IntentView } from './rail-reconciliation.js';
import type {
  IntentState,
  ProviderReceipt,
  ProviderResult,
  RailId,
  SendIntent,
} from './v2-contract.js';

export class SendStoreError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'SendStoreError';
  }
}

const iso = (value: unknown): string =>
  value instanceof Date ? value.toISOString() : String(value);

const same = (left: unknown, right: string | null): boolean =>
  right === null ? left === null : left !== null && Date.parse(iso(left)) === Date.parse(right);

/** SHA-256 over the immutable intent fields in a fixed order. */
export function intentHash(intent: SendIntent): string {
  const canonical = JSON.stringify([
    intent.tenantId,
    intent.idempotencyKey,
    intent.threadId,
    intent.messageId,
    intent.intentSeq,
    intent.personRef,
    intent.endpointRef,
    intent.channel,
    intent.purpose,
    intent.urgency,
    intent.payloadRef,
    intent.templateRef,
    intent.templateVersion,
    intent.owningAddressRef,
    intent.authorityEpoch,
    new Date(intent.requestedAt).toISOString(),
    intent.expiresAt === null ? null : new Date(intent.expiresAt).toISOString(),
  ]);
  return createHash('sha256').update(canonical).digest('hex');
}

export const legalIntentTransitions: Readonly<Record<IntentState, readonly IntentState[]>> = {
  prepared: ['deferred', 'blocked', 'attempting', 'cancelled'],
  deferred: ['deferred', 'attempting', 'blocked', 'cancelled'],
  attempting: ['attempting', 'reconciling', 'landed', 'failed', 'deferred', 'blocked'],
  reconciling: ['reconciling', 'landed', 'failed'],
  failed: ['landed', 'reconciling'],
  blocked: ['cancelled'],
  landed: [],
  cancelled: [],
};

export async function persistIntent(
  exec: Queryable,
  intent: SendIntent,
): Promise<{ readonly created: boolean; readonly state: IntentState }> {
  const hash = intentHash(intent);
  const inserted = await exec.query(
    `INSERT INTO comms.send_intent
       (tenant_id, idempotency_key, thread_id, message_id, intent_seq, person_ref, endpoint_ref,
        channel, purpose, urgency, payload_ref, template_ref, template_version,
        owning_address_ref, authority_epoch, requested_at, expires_at, intent_hash, state,
        synthetic)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,'prepared',true)
     ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
     RETURNING state`,
    [
      intent.tenantId,
      intent.idempotencyKey,
      intent.threadId,
      intent.messageId,
      intent.intentSeq,
      intent.personRef,
      intent.endpointRef,
      intent.channel,
      intent.purpose,
      intent.urgency,
      intent.payloadRef,
      intent.templateRef,
      intent.templateVersion,
      intent.owningAddressRef,
      intent.authorityEpoch,
      intent.requestedAt,
      intent.expiresAt,
      hash,
    ],
  );
  if (inserted.rows[0] !== undefined) return { created: true, state: 'prepared' };
  const existing = await exec.query(
    `SELECT intent_hash, state FROM comms.send_intent
      WHERE tenant_id = $1 AND idempotency_key = $2`,
    [intent.tenantId, intent.idempotencyKey],
  );
  const row = existing.rows[0];
  if (row === undefined) throw new SendStoreError('intent conflict is not visible to this tenant');
  if (row['intent_hash'] !== hash) {
    throw new SendStoreError('idempotency key was replayed with a changed intent');
  }
  return { created: false, state: String(row['state']) as IntentState };
}

export async function setIntentState(
  exec: Queryable,
  input: {
    readonly tenantId: string;
    readonly idempotencyKey: string;
    readonly state: IntentState;
    readonly reason: string;
  },
): Promise<IntentState> {
  const locked = await exec.query(
    `SELECT state FROM comms.send_intent
      WHERE tenant_id = $1 AND idempotency_key = $2 FOR UPDATE`,
    [input.tenantId, input.idempotencyKey],
  );
  const row = locked.rows[0];
  if (row === undefined) throw new SendStoreError('unknown send intent');
  const current = String(row['state']) as IntentState;
  if (current !== input.state && !legalIntentTransitions[current].includes(input.state)) {
    throw new SendStoreError(`illegal intent transition ${current} -> ${input.state}`);
  }
  await exec.query(
    `UPDATE comms.send_intent SET state = $3, state_reason = $4
      WHERE tenant_id = $1 AND idempotency_key = $2`,
    [input.tenantId, input.idempotencyKey, input.state, input.reason],
  );
  return current;
}

/**
 * Claims an intent for exactly one run with a single compare-and-set: only a
 * prepared or deferred intent moves to attempting. A concurrent second claimer
 * re-evaluates after the first commits, finds attempting, and gets false.
 */
export async function claimIntent(
  exec: Queryable,
  input: { readonly tenantId: string; readonly idempotencyKey: string },
): Promise<boolean> {
  const claimed = await exec.query(
    `UPDATE comms.send_intent SET state = 'attempting', state_reason = 'claimed'
      WHERE tenant_id = $1 AND idempotency_key = $2 AND state IN ('prepared', 'deferred')
      RETURNING state`,
    [input.tenantId, input.idempotencyKey],
  );
  return claimed.rows[0] !== undefined;
}

/** Attempts already recorded for this intent on this rail, plus one (the next ordinal). */
export async function nextAttemptOrdinal(
  exec: Queryable,
  input: {
    readonly tenantId: string;
    readonly idempotencyKey: string;
    readonly railId: RailId;
  },
): Promise<number> {
  const counted = await exec.query(
    `SELECT count(*)::int AS n FROM comms.send_attempt
      WHERE tenant_id = $1 AND idempotency_key = $2 AND rail_id = $3`,
    [input.tenantId, input.idempotencyKey, input.railId],
  );
  return Number(counted.rows[0]?.['n'] ?? 0) + 1;
}

export async function recordAttempt(
  exec: Queryable,
  input: {
    readonly intent: SendIntent;
    readonly result: ProviderResult;
    readonly occurredAt: string;
  },
): Promise<{ readonly created: boolean }> {
  const { intent, result } = input;
  if (result.synthetic !== true) throw new SendStoreError('only synthetic attempts are recorded');
  const inserted = await exec.query(
    `INSERT INTO comms.send_attempt
       (tenant_id, idempotency_key, attempt_id, rail_id, provider_contract_version,
        provider_status, effect_key, receipt_ref, effect_state, requires_reconciliation,
        retry_after_seconds, occurred_at, synthetic)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,true)
     ON CONFLICT (tenant_id, attempt_id) DO NOTHING
     RETURNING attempt_id`,
    [
      intent.tenantId,
      intent.idempotencyKey,
      result.attemptId,
      result.railId,
      result.providerContractVersion,
      result.status,
      result.effectKey,
      result.receiptRef,
      result.effectState,
      result.requiresReconciliation,
      result.retryAfterSeconds,
      input.occurredAt,
    ],
  );
  if (inserted.rows[0] !== undefined) return { created: true };
  const existing = await exec.query(
    `SELECT idempotency_key, rail_id, provider_contract_version, provider_status, effect_key,
            receipt_ref, effect_state, requires_reconciliation, retry_after_seconds
       FROM comms.send_attempt WHERE tenant_id = $1 AND attempt_id = $2`,
    [intent.tenantId, result.attemptId],
  );
  const row = existing.rows[0];
  const identical =
    row !== undefined &&
    row['idempotency_key'] === intent.idempotencyKey &&
    row['rail_id'] === result.railId &&
    row['provider_contract_version'] === result.providerContractVersion &&
    row['provider_status'] === result.status &&
    row['effect_key'] === result.effectKey &&
    row['receipt_ref'] === result.receiptRef &&
    row['effect_state'] === result.effectState &&
    row['requires_reconciliation'] === result.requiresReconciliation &&
    (row['retry_after_seconds'] ?? null) === result.retryAfterSeconds;
  if (!identical) throw new SendStoreError('attempt id was replayed with a changed effect');
  return { created: false };
}

export async function recordReceipt(
  exec: Queryable,
  receipt: ProviderReceipt,
): Promise<{ readonly created: boolean }> {
  if (receipt.synthetic !== true) throw new SendStoreError('only synthetic receipts are recorded');
  const attempt = await exec.query(
    `SELECT rail_id, effect_key FROM comms.send_attempt WHERE tenant_id = $1 AND attempt_id = $2`,
    [receipt.tenantId, receipt.attemptId],
  );
  const owner = attempt.rows[0];
  if (
    owner === undefined ||
    owner['rail_id'] !== receipt.railId ||
    owner['effect_key'] !== receipt.effectKey
  ) {
    throw new SendStoreError('receipt does not correlate to a recorded attempt effect');
  }
  const inserted = await exec.query(
    `INSERT INTO comms.provider_receipt
       (tenant_id, rail_id, receipt_event_key, attempt_id, effect_key, outcome, observed_at,
        provider_seq, synthetic)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true)
     ON CONFLICT (tenant_id, rail_id, receipt_event_key) DO NOTHING
     RETURNING receipt_event_key`,
    [
      receipt.tenantId,
      receipt.railId,
      receipt.receiptEventKey,
      receipt.attemptId,
      receipt.effectKey,
      receipt.outcome,
      receipt.observedAt,
      receipt.providerSeq,
    ],
  );
  if (inserted.rows[0] !== undefined) return { created: true };
  const existing = await exec.query(
    `SELECT attempt_id, effect_key, outcome, observed_at, provider_seq
       FROM comms.provider_receipt
      WHERE tenant_id = $1 AND rail_id = $2 AND receipt_event_key = $3`,
    [receipt.tenantId, receipt.railId, receipt.receiptEventKey],
  );
  const row = existing.rows[0];
  const identical =
    row !== undefined &&
    row['attempt_id'] === receipt.attemptId &&
    row['effect_key'] === receipt.effectKey &&
    row['outcome'] === receipt.outcome &&
    same(row['observed_at'], receipt.observedAt) &&
    (row['provider_seq'] === null ? null : Number(row['provider_seq'])) === receipt.providerSeq;
  if (!identical) throw new SendStoreError('receipt key was replayed with a changed payload');
  return { created: false };
}

function rowResult(row: Record<string, unknown>): ProviderResult {
  const railId = String(row['rail_id']) as RailId;
  return {
    providerClass:
      railId === 'RAIL-004' ? 'telnyx-class' : railId === 'RAIL-009' ? 'esp-class' : 'twilio-class',
    providerContractVersion: String(row['provider_contract_version']),
    railId,
    attemptId: String(row['attempt_id']),
    effectKey: String(row['effect_key']),
    receiptRef: row['receipt_ref'] === null ? null : String(row['receipt_ref']),
    status: String(row['provider_status']) as ProviderResult['status'],
    effectState: String(row['effect_state']) as ProviderResult['effectState'],
    requiresReconciliation: row['requires_reconciliation'] === true,
    retryAfterSeconds:
      row['retry_after_seconds'] === null ? null : Number(row['retry_after_seconds']),
    synthetic: true,
  };
}

/** The reconciled view of one intent from its persisted attempts and receipts. */
export async function loadIntentView(
  exec: Queryable,
  input: { readonly intent: SendIntent; readonly plannedUnsentAttemptIds: readonly string[] },
): Promise<IntentView> {
  const { intent } = input;
  const state = await exec.query(
    `SELECT state FROM comms.send_intent WHERE tenant_id = $1 AND idempotency_key = $2`,
    [intent.tenantId, intent.idempotencyKey],
  );
  const stateRow = state.rows[0];
  if (stateRow === undefined) throw new SendStoreError('unknown send intent');
  const attempts = await exec.query(
    `SELECT attempt_id, rail_id, provider_contract_version, provider_status, effect_key,
            receipt_ref, effect_state, requires_reconciliation, retry_after_seconds, occurred_at
       FROM comms.send_attempt WHERE tenant_id = $1 AND idempotency_key = $2
      ORDER BY occurred_at, attempt_id`,
    [intent.tenantId, intent.idempotencyKey],
  );
  const records: AttemptRecord[] = attempts.rows.map((row) => ({
    tenantId: intent.tenantId,
    idempotencyKey: intent.idempotencyKey,
    attemptId: String(row['attempt_id']),
    railId: String(row['rail_id']) as RailId,
    result: rowResult(row),
    occurredAt: iso(row['occurred_at']),
  }));
  const receipts = await exec.query(
    `SELECT r.rail_id, r.receipt_event_key, r.attempt_id, r.effect_key, r.outcome,
            r.observed_at, r.provider_seq
       FROM comms.provider_receipt r
       JOIN comms.send_attempt a ON a.tenant_id = r.tenant_id AND a.attempt_id = r.attempt_id
      WHERE a.tenant_id = $1 AND a.idempotency_key = $2`,
    [intent.tenantId, intent.idempotencyKey],
  );
  return reconcileIntent({
    intent,
    attempts: records,
    receipts: receipts.rows.map((row) => ({
      tenantId: intent.tenantId,
      railId: String(row['rail_id']) as RailId,
      receiptEventKey: String(row['receipt_event_key']),
      attemptId: String(row['attempt_id']),
      effectKey: String(row['effect_key']),
      outcome: String(row['outcome']) as ProviderReceipt['outcome'],
      observedAt: iso(row['observed_at']),
      providerSeq: row['provider_seq'] === null ? null : Number(row['provider_seq']),
      synthetic: true,
    })),
    plannedUnsentAttemptIds: input.plannedUnsentAttemptIds,
    cancelled: stateRow['state'] === 'cancelled',
  });
}

/**
 * Applies a receipt and settles the intent in one unit of work: a late
 * delivered receipt lands the intent, and the returned view names the unsent
 * fallback attempts the caller must cancel in the same transaction.
 */
export async function applyReceiptAndSettle(
  exec: Queryable,
  input: {
    readonly intent: SendIntent;
    readonly receipt: ProviderReceipt;
    readonly plannedUnsentAttemptIds: readonly string[];
  },
): Promise<IntentView> {
  await recordReceipt(exec, input.receipt);
  const view = await loadIntentView(exec, input);
  if (view.state === 'landed' || view.state === 'failed' || view.state === 'reconciling') {
    const current = await exec.query(
      `SELECT state FROM comms.send_intent WHERE tenant_id = $1 AND idempotency_key = $2 FOR UPDATE`,
      [input.intent.tenantId, input.intent.idempotencyKey],
    );
    const state = String(current.rows[0]?.['state']) as IntentState;
    if (state !== view.state && legalIntentTransitions[state].includes(view.state)) {
      await setIntentState(exec, {
        tenantId: input.intent.tenantId,
        idempotencyKey: input.intent.idempotencyKey,
        state: view.state,
        reason: `receipt ${input.receipt.outcome}`,
      });
    }
  }
  return view;
}
