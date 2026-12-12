import type { CatalogOfferSnapshot } from '../../../modules/catalog-cash/src/catalog.js';
import type { PaidServiceOrder } from '../../../modules/catalog-cash/src/paid-service-loop.js';
import type { Queryable } from '../../../modules/events/src/store.js';
import type {
  LedgerPostInput,
  LedgerReceipt,
} from '../../../modules/payments-ledger/src/ledger.js';
import type { CapabilityGrant } from '../../../modules/platform-core/src/capability.js';

/**
 * PostgreSQL reads and writes the checkout needs beyond the catalog-cash stores: the price list,
 * the ledger journal rows (the paid-service loop keeps its ledger in memory) and the balance.
 * Every statement runs on the caller's tenant transaction, so row-level security scopes it.
 */

export const checkoutCapability = 'cash.paid-service-loop';

const instant = (column: string): string =>
  `to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"')`;

/** bigint columns arrive as text; anything that is not a safe integer is refused, not rounded. */
export function minorUnits(value: unknown): number {
  const parsed = typeof value === 'string' && /^-?\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(parsed)) throw new Error('CHECKOUT_AMOUNT_UNREADABLE');
  return parsed;
}

export async function loadCheckoutGrants(
  exec: Queryable,
  tenantId: string,
): Promise<readonly CapabilityGrant[]> {
  const result = await exec.query(
    `SELECT tenant_id, capability_id, scope, state, since_event_id, evidence_refs,
            rollback_ref, synthetic
       FROM platform_core.capability_grant
      WHERE tenant_id = $1 AND scope_key = '(root)' AND capability_id = $2`,
    [tenantId, checkoutCapability],
  );
  return result.rows.map((row) => ({
    capabilityId: row['capability_id'] as CapabilityGrant['capabilityId'],
    tenantId: row['tenant_id'] as string,
    scope: row['scope'] as CapabilityGrant['scope'],
    state: row['state'] as CapabilityGrant['state'],
    sinceEventId: row['since_event_id'] as string | null,
    evidenceRefs: row['evidence_refs'] as readonly string[],
    rollbackRef: row['rollback_ref'] as string,
    synthetic: row['synthetic'] as true,
  }));
}

/** The price list: every unexpired offer of this tenant in the checkout currency. */
export async function loadOffers(
  exec: Queryable,
  tenantId: string,
  currency: string,
  asOf: string,
): Promise<readonly CatalogOfferSnapshot[]> {
  const result = await exec.query(
    `SELECT tenant_id, catalog_version_ref, offer_version_ref, opaque_processor_sku_ref,
            amount_minor::text AS amount_minor, currency, ${instant('expires_at')} AS expires_at,
            component_lines, cancellation_policy_ref, refund_policy_ref
       FROM catalog_cash.catalog_offer
      WHERE tenant_id = $1 AND currency = $2 AND expires_at > $3::timestamptz
      ORDER BY offer_version_ref`,
    [tenantId, currency, asOf],
  );
  return result.rows.map((row) => ({
    tenantId: String(row['tenant_id']),
    catalogVersionRef: String(row['catalog_version_ref']),
    offerVersionRef: String(row['offer_version_ref']),
    opaqueProcessorSkuRef: String(row['opaque_processor_sku_ref']),
    amountMinor: minorUnits(row['amount_minor']),
    currency: String(row['currency']),
    expiresAt: String(row['expires_at']),
    componentLines: row['component_lines'] as CatalogOfferSnapshot['componentLines'],
    cancellationPolicyRef: String(row['cancellation_policy_ref']),
    refundPolicyRef: String(row['refund_policy_ref']),
    synthetic: true,
  }));
}

/** Active patients of the tenant, or the one named; the same read the visit page lists from. */
export async function loadPatients(
  exec: Queryable,
  tenantId: string,
  patientRef: string | null,
): Promise<readonly { readonly patientRef: string; readonly name: string }[]> {
  const result = await exec.query(
    `SELECT DISTINCT ON (r.person_id) r.person_id, n.given_name, n.family_name
       FROM identity.patient_record r
       LEFT JOIN identity.person_name n ON n.tenant_id = r.tenant_id
        AND n.person_id = r.person_id AND n.name_kind = 'legal'
      WHERE r.tenant_id = $1 AND r.status = 'active' AND ($2::text IS NULL OR r.person_id = $2)
      ORDER BY r.person_id, n.revision DESC
      LIMIT 200`,
    [tenantId, patientRef],
  );
  return result.rows.map((row) => ({
    patientRef: String(row['person_id']),
    name:
      row['family_name'] == null
        ? String(row['person_id'])
        : `${String(row['given_name'])} ${String(row['family_name'])}`,
  }));
}

export interface CheckoutOrderRow {
  readonly orderId: string;
  readonly patientRef: string;
  readonly occurredAt: string;
  readonly order: PaidServiceOrder;
}

function orderRows(rows: readonly Record<string, unknown>[]): readonly CheckoutOrderRow[] {
  return rows.map((row) => ({
    orderId: String(row['order_id']),
    patientRef: String(row['member_ref']),
    occurredAt: String(row['occurred_at']),
    order: row['order_snapshot'] as PaidServiceOrder,
  }));
}

const orderColumns = `order_id, member_ref, ${instant('occurred_at')} AS occurred_at, order_snapshot`;

/** One checkout's orders, in line order. Order ids are `<checkoutId>-<two-digit line>`. */
export async function loadCheckoutOrders(
  exec: Queryable,
  tenantId: string,
  checkoutId: string,
): Promise<readonly CheckoutOrderRow[]> {
  const result = await exec.query(
    `SELECT ${orderColumns} FROM catalog_cash.paid_service_order
      WHERE tenant_id = $1 AND order_id LIKE $2 ORDER BY order_id`,
    [tenantId, `${checkoutId}-%`],
  );
  return orderRows(result.rows);
}

/** Every checkout order of one patient, newest checkout first. */
export async function loadPatientOrders(
  exec: Queryable,
  tenantId: string,
  patientRef: string,
): Promise<readonly CheckoutOrderRow[]> {
  const result = await exec.query(
    `SELECT ${orderColumns} FROM catalog_cash.paid_service_order
      WHERE tenant_id = $1 AND member_ref = $2 AND order_id LIKE 'checkout-%'
      ORDER BY occurred_at DESC, order_id`,
    [tenantId, patientRef],
  );
  return orderRows(result.rows);
}

/**
 * Net cash for one patient, summed from the ledger lines of that patient's checkout journals:
 * a payment debits cash, its refund credits it back.
 */
export async function loadBalanceMinor(
  exec: Queryable,
  tenantId: string,
  patientRef: string,
  currency: string,
): Promise<number> {
  const result = await exec.query(
    `SELECT COALESCE(SUM(CASE WHEN l.side = 'debit' THEN l.amount_minor ELSE -l.amount_minor END), 0)::text
              AS balance
       FROM catalog_cash.paid_service_order o
       JOIN payments_ledger.journal_line l
         ON l.tenant_id = o.tenant_id
        AND l.journal_id IN (o.order_id || '-payment', o.order_id || '-refund')
      WHERE o.tenant_id = $1 AND o.member_ref = $2 AND o.order_id LIKE 'checkout-%'
        AND l.account_ref = 'cash' AND l.currency = $3`,
    [tenantId, patientRef, currency],
  );
  return minorUnits(result.rows[0]?.['balance']);
}

/** Writes one posted journal and its lines; the database checks balance and reversal at commit. */
export async function insertJournal(
  exec: Queryable,
  journal: LedgerPostInput,
  receipt: LedgerReceipt,
  occurredAt: string,
): Promise<void> {
  await exec.query(
    `INSERT INTO payments_ledger.journal
       (tenant_id, journal_id, correlation_id, idempotency_key, canonical_payload_hash,
        processor_effect_ref, external_receipt_ref, reversal_of_journal_id, occurred_at, synthetic)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,true)`,
    [
      journal.tenantId,
      journal.journalId,
      journal.correlationId,
      journal.idempotencyKey,
      receipt.canonicalPayloadHash,
      journal.processorEffectRef ?? null,
      journal.externalReceiptRef ?? null,
      journal.reversalOfJournalId ?? null,
      occurredAt,
    ],
  );
  for (const [index, line] of journal.lines.entries()) {
    await exec.query(
      `INSERT INTO payments_ledger.journal_line
         (tenant_id, journal_id, line_no, account_ref, side, amount_minor, currency, source_ref, synthetic)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true)`,
      [
        journal.tenantId,
        journal.journalId,
        index + 1,
        line.accountRef,
        line.side,
        line.amountMinor,
        line.currency,
        line.sourceRef,
      ],
    );
  }
}

/**
 * Rebuilds a payment journal in the exact shape the paid-service loop posted it, so the in-memory
 * ledger gives it the same receipt hash again. The loop refuses a refund when that hash differs
 * from the one stored on the order.
 */
export function paymentJournalFromRows(
  header: Record<string, unknown>,
  lines: readonly Record<string, unknown>[],
): LedgerPostInput {
  return {
    tenantId: String(header['tenant_id']),
    journalId: String(header['journal_id']),
    correlationId: String(header['correlation_id']),
    idempotencyKey: String(header['idempotency_key']),
    // NULL reads back as an omitted key, as it was posted; "null" would change the receipt hash.
    ...(header['processor_effect_ref'] == null
      ? {}
      : { processorEffectRef: String(header['processor_effect_ref']) }),
    ...(header['external_receipt_ref'] == null
      ? {}
      : { externalReceiptRef: String(header['external_receipt_ref']) }),
    lines: lines.map((line) => ({
      accountRef: String(line['account_ref']),
      side: line['side'] === 'debit' ? ('debit' as const) : ('credit' as const),
      amountMinor: minorUnits(line['amount_minor']),
      currency: String(line['currency']),
      sourceRef: String(line['source_ref']),
    })),
  };
}

export async function loadPaymentJournal(
  exec: Queryable,
  tenantId: string,
  journalId: string,
): Promise<LedgerPostInput | undefined> {
  const header = await exec.query(
    `SELECT tenant_id, journal_id, correlation_id, idempotency_key, processor_effect_ref,
            external_receipt_ref
       FROM payments_ledger.journal
      WHERE tenant_id = $1 AND journal_id = $2 AND reversal_of_journal_id IS NULL`,
    [tenantId, journalId],
  );
  const row = header.rows[0];
  if (row === undefined) return undefined;
  const lines = await exec.query(
    `SELECT account_ref, side, amount_minor::text AS amount_minor, currency, source_ref
       FROM payments_ledger.journal_line
      WHERE tenant_id = $1 AND journal_id = $2 ORDER BY line_no`,
    [tenantId, journalId],
  );
  return paymentJournalFromRows(row, lines.rows);
}

/**
 * The catalog-cash PostgreSQL stores open and commit their own transaction on a dedicated client.
 * Inside a tenant transaction those three statements are dropped, so the stores' writes commit or
 * roll back with everything else the checkout did.
 */
export function withinCallerTransaction(exec: Queryable): Queryable {
  return {
    query: (text, params) =>
      text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK'
        ? Promise.resolve({ rows: [], rowCount: 0 })
        : exec.query(text, params),
  };
}
