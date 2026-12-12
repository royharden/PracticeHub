import { describe, expect, it } from 'vitest';

import { InMemoryPaidServiceAttemptStore } from '../../../modules/catalog-cash/src/attempt-store.js';
import type { CatalogOfferSnapshot } from '../../../modules/catalog-cash/src/catalog.js';
import {
  InMemoryPaidServiceOrderStore,
  type PaidServiceOrderPort,
} from '../../../modules/catalog-cash/src/order-store.js';
import type { LedgerPostInput } from '../../../modules/payments-ledger/src/ledger.js';
import type { PaymentRailPort } from '../../../modules/payments-ledger/src/payment-rail.js';
import { createCheckoutRoutes, createSimulatedCardRail } from './checkout-http.js';
import {
  cartTotal,
  composeCheckoutLoop,
  createCheckoutService,
  receiptFrom,
  serviceName,
  type CheckoutLoopPorts,
  type CheckoutService,
} from './checkout-service.js';
import { minorUnits, paymentJournalFromRows, withinCallerTransaction } from './checkout-store.js';
import { loadPaidVisits, visitCheckoutId } from './checkout-visit.js';

const tenantId = 'northwind-synthetic';
const offer: CatalogOfferSnapshot = {
  tenantId,
  catalogVersionRef: 'price-list-v1',
  offerVersionRef: 'offer-office-visit-v1',
  opaqueProcessorSkuRef: 'sku-opaque-office-visit',
  amountMinor: 12500,
  currency: 'USD',
  expiresAt: '2030-01-01T00:00:00Z',
  componentLines: [
    {
      componentRef: 'component-office-visit',
      quantity: 1,
      ownerRole: 'clinician',
      entitlementKind: 'single-service',
      fulfillmentKind: 'service',
    },
  ],
  cancellationPolicyRef: 'policy-cancel-v1',
  refundPolicyRef: 'policy-refund-v1',
  synthetic: true,
};

const landed = (effectRef: string) =>
  Promise.resolve({
    effectRef,
    outcome: 'landed' as const,
    receiptRef: `${effectRef}-receipt`,
    observedAt: '2026-12-05T10:00:00Z',
  });
const rail: PaymentRailPort = {
  createPaymentIntent: () => landed('effect-pay'),
  refund: () => landed('effect-refund'),
  reconcileEffect: () => landed('effect-pay'),
};

/** PostgreSQL jsonb does not keep key order; neither does this copy. */
function reordered<T>(value: T): T {
  if (Array.isArray(value)) return value.map(reordered) as T;
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([left], [right]) => right.localeCompare(left))
      .map(([key, entry]) => [key, reordered(entry)]),
  ) as T;
}

/** The columns insertJournal writes, read back the way loadPaymentJournal reads them. */
function stored(journal: LedgerPostInput): LedgerPostInput {
  return paymentJournalFromRows(
    {
      tenant_id: journal.tenantId,
      journal_id: journal.journalId,
      correlation_id: journal.correlationId,
      idempotency_key: journal.idempotencyKey,
      processor_effect_ref: journal.processorEffectRef,
      external_receipt_ref: journal.externalReceiptRef,
    },
    journal.lines.map((line) => ({
      account_ref: line.accountRef,
      side: line.side,
      amount_minor: String(line.amountMinor),
      currency: line.currency,
      source_ref: line.sourceRef,
    })),
  );
}

const ids = {
  orderId: 'checkout-a-01',
  paymentJournalId: 'checkout-a-01-payment',
  paymentEventId: 'event-pay',
  refundJournalId: 'checkout-a-01-refund',
  refundEventId: 'event-refund',
  workItemId: 'checkout-a-01-recon',
};

describe('checkout over the paid-service loop', () => {
  it('refunds a payment through a fresh loop, as after a restart', async () => {
    const database = new InMemoryPaidServiceOrderStore();
    const orders: PaidServiceOrderPort = {
      load: async (tenant, key) => reordered(await database.load(tenant, key)),
      save: (record) => database.save(record),
    };
    const journals = new Map<string, LedgerPostInput>();
    const ports: CheckoutLoopPorts = {
      orders,
      attempts: new InMemoryPaidServiceAttemptStore(),
      workItems: { open: (input) => Promise.resolve({ workItemId: input.workItemId }) },
      events: { publish: () => Promise.resolve() },
      loadPaymentJournal: (_tenant, journalId) => Promise.resolve(journals.get(journalId)),
    };

    const before = composeCheckoutLoop([offer], rail, ports);
    const paid = await before.loop.purchase({
      tenantId,
      buyerRef: 'patient-1',
      memberRef: 'patient-1',
      offerRef: offer.offerVersionRef,
      processorAccountRef: 'processor-synthetic',
      capabilityAllowed: true,
      identityEligibility: 'eligible',
      correlationId: 'checkout-a',
      idempotencyKey: ids.orderId,
      occurredAt: '2026-12-05T10:00:00Z',
      responseDueAt: '2026-12-05T11:00:00Z',
      ownerRef: 'staff-1',
      ids,
    });
    expect(paid.state).toBe('reconciled');
    const payment = before.ledger.journal(tenantId, ids.paymentJournalId);
    if (!payment) throw new Error('payment journal missing');
    journals.set(ids.paymentJournalId, stored(payment));

    const after = composeCheckoutLoop([], rail, ports);
    const refunded = await after.loop.refund({
      purchaseKey: ids.orderId,
      tenantId,
      occurredAt: '2026-12-05T10:05:00Z',
      correlationId: 'checkout-a',
      idempotencyKey: 'checkout-a-01-refund',
      processorAccountRef: 'processor-synthetic',
      capabilityAllowed: true,
      responseDueAt: '2026-12-05T11:05:00Z',
      ownerRef: 'staff-1',
      decision: {
        reasonCode: 'front-desk-refund',
        evidenceRef: 'checkout-a',
        approverRef: 'staff-1',
        recipientRef: 'patient-1',
      },
      ids,
    });
    expect(refunded.state).toBe('refunded');
    const cash = after.ledger.accountBalances(tenantId).find((row) => row.accountRef === 'cash');
    expect(cash).toMatchObject({ debitMinor: 12500, creditMinor: 12500 });
  });

  it('refuses a refund when the stored ledger entry no longer matches the payment', async () => {
    const database = new InMemoryPaidServiceOrderStore();
    const journals = new Map<string, LedgerPostInput>();
    const ports: CheckoutLoopPorts = {
      orders: database,
      attempts: new InMemoryPaidServiceAttemptStore(),
      workItems: { open: (input) => Promise.resolve({ workItemId: input.workItemId }) },
      events: { publish: () => Promise.resolve() },
      loadPaymentJournal: (_tenant, journalId) => Promise.resolve(journals.get(journalId)),
    };
    const before = composeCheckoutLoop([offer], rail, ports);
    await before.loop.purchase({
      tenantId,
      buyerRef: 'patient-1',
      memberRef: 'patient-1',
      offerRef: offer.offerVersionRef,
      processorAccountRef: 'processor-synthetic',
      capabilityAllowed: true,
      identityEligibility: 'eligible',
      correlationId: 'checkout-a',
      idempotencyKey: ids.orderId,
      occurredAt: '2026-12-05T10:00:00Z',
      responseDueAt: '2026-12-05T11:00:00Z',
      ownerRef: 'staff-1',
      ids,
    });
    const payment = before.ledger.journal(tenantId, ids.paymentJournalId);
    if (!payment) throw new Error('payment journal missing');
    journals.set(ids.paymentJournalId, {
      ...stored(payment),
      lines: payment.lines.map((line) => ({ ...line, amountMinor: 1 })),
    });
    await expect(
      composeCheckoutLoop([], rail, ports).loop.refund({
        purchaseKey: ids.orderId,
        tenantId,
        occurredAt: '2026-12-05T10:05:00Z',
        correlationId: 'checkout-a',
        idempotencyKey: 'checkout-a-01-refund',
        processorAccountRef: 'processor-synthetic',
        capabilityAllowed: true,
        responseDueAt: '2026-12-05T11:05:00Z',
        ownerRef: 'staff-1',
        decision: {
          reasonCode: 'front-desk-refund',
          evidenceRef: 'checkout-a',
          approverRef: 'staff-1',
          recipientRef: 'patient-1',
        },
        ids,
      }),
    ).rejects.toThrow('REFUND_AUTHORITY_NOT_REHYDRATED');
  });
});

describe('simulated card rail', () => {
  it('declines only the declining card, and leaves the next payment alone', async () => {
    const cards = createSimulatedCardRail();
    const payment = (idempotencyKey: string) => ({
      tenantId,
      processorAccountRef: 'processor-synthetic',
      money: { amountMinor: 12500, currency: 'USD' },
      idempotencyKey,
      synthetic: true,
    });
    const declined = await cards('sim-card-decline').createPaymentIntent(payment('pay-1'));
    expect(declined.outcome).toBe('not_landed');
    expect(declined.receiptRef).toBeUndefined();
    const approved = await cards('sim-card-approve').createPaymentIntent(payment('pay-2'));
    expect(approved.outcome).toBe('landed');
    // The same request, retried with a card that approves, is not held to the earlier decline.
    expect((await cards('sim-card-approve').createPaymentIntent(payment('pay-1'))).outcome).toBe(
      'landed',
    );
  });
});

describe('checkout money and receipts', () => {
  const line = (amountMinor: number, currency = 'USD') => ({
    offerRef: 'offer-a-v1',
    name: 'A',
    amountMinor,
    currency,
  });

  it('totals one currency and refuses a mixed or overflowing cart', () => {
    expect(cartTotal([line(12500), line(4500)])).toBe(17000);
    expect(() => cartTotal([line(100), line(100, 'EUR')])).toThrow('one currency');
    expect(() => cartTotal([line(Number.MAX_SAFE_INTEGER), line(1)])).toThrow('out of range');
    expect(() => cartTotal([])).toThrow('one currency');
  });

  it('reads database amounts exactly or not at all', () => {
    expect(minorUnits('12500')).toBe(12500);
    expect(minorUnits('-4500')).toBe(-4500);
    expect(() => minorUnits('9007199254740993')).toThrow();
    expect(() => minorUnits(12.5)).toThrow();
  });

  it('shows a checkout as paid or refunded only when every line agrees', () => {
    const row = (orderId: string, state: 'reconciled' | 'refunded') => ({
      orderId,
      patientRef: 'patient-1',
      occurredAt: '2026-12-05T10:00:00Z',
      order: {
        tenantId,
        orderId,
        buyerRef: 'patient-1',
        memberRef: 'patient-1',
        offer,
        state,
        entitlementEvents: [],
        fulfillment: [],
      },
    });
    expect(
      receiptFrom('checkout-a', [
        row('checkout-a-01', 'refunded'),
        row('checkout-a-02', 'refunded'),
      ]),
    ).toMatchObject({
      status: 'refunded',
      totalMinor: 25000,
      lines: [{ name: 'Office visit' }, {}],
    });
    expect(() =>
      receiptFrom('checkout-a', [
        row('checkout-a-01', 'reconciled'),
        row('checkout-a-02', 'refunded'),
      ]),
    ).toThrow('reconciliation');
    expect(serviceName('offer-flu-vaccine-v2')).toBe('Flu vaccine');
  });

  it('keeps the module stores inside the caller transaction', async () => {
    const seen: string[] = [];
    const exec = withinCallerTransaction({
      query: (text) => {
        seen.push(text);
        return Promise.resolve({ rows: [] });
      },
    });
    for (const text of ['BEGIN', 'SELECT 1', 'COMMIT', 'ROLLBACK']) await exec.query(text);
    expect(seen).toEqual(['SELECT 1']);
  });
});

describe('checkout routes', () => {
  it('turns away a member or administrator connection with an audited 403, before any read', async () => {
    const refused: string[] = [];
    // Only refuseRole exists: any other call on the service would throw.
    const service = {
      refuseRole: (caller: { actorRef: string }, role: string) => {
        refused.push(`${caller.actorRef}:${role}`);
        return Promise.resolve();
      },
    } as unknown as CheckoutService;
    const routes = createCheckoutRoutes(service);
    for (const role of ['member', 'administrator'] as const) {
      const response = await routes(new Request('http://127.0.0.1:20062/api/checkout/price-list'), {
        role,
        session: { tenantId, personId: 'person-1', principal: 'staff', synthetic: true },
      } as unknown as Parameters<typeof routes>[1]);
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: { code: 'role-refused' } });
    }
    expect(refused).toEqual(['person-1:member', 'person-1:administrator']);
  });
});

describe('checkout for a visit', () => {
  it('gives a visit one checkout id and reads paid from that checkout only', async () => {
    const paidVisit = `visit-${'a'.repeat(24)}`;
    const otherVisit = `visit-${'b'.repeat(24)}`;
    const id = visitCheckoutId(tenantId, paidVisit);
    expect(id).toMatch(/^checkout-[a-f0-9]{24}$/);
    expect(visitCheckoutId(tenantId, paidVisit)).toBe(id);
    expect(visitCheckoutId('riverbend-synthetic', paidVisit)).not.toBe(id);
    const asked: unknown[] = [];
    const paid = await loadPaidVisits(
      {
        query: (_text, params) => {
          asked.push(params?.[1]);
          return Promise.resolve({ rows: [{ checkout_id: id }] });
        },
      },
      tenantId,
      [paidVisit, otherVisit],
    );
    expect(asked).toEqual([[id, visitCheckoutId(tenantId, otherVisit)]]);
    expect([...paid]).toEqual([paidVisit]);
  });

  it('refuses a visit of another patient, and an unsigned visit, with an audit row each', async () => {
    const visitId = `visit-${'c'.repeat(24)}`;
    const statements: string[] = [];
    // The visit is np-alex-rivera's and has no note yet; every other read finds nothing.
    const rows = (sql: string): Array<Record<string, unknown>> => {
      if (sql.includes('capability_grant')) {
        return [
          {
            tenant_id: tenantId,
            capability_id: 'cash.paid-service-loop',
            scope: {},
            state: 'simulated',
            since_event_id: null,
            evidence_refs: [],
            rollback_ref: 'rollback-checkout',
            synthetic: true,
          },
        ];
      }
      if (sql.includes('FROM encounters.visit WHERE')) {
        return [
          {
            tenant_id: tenantId,
            visit_id: visitId,
            person_id: 'np-alex-rivera',
            assigned_clinician_ref: 'np-morgan-lee',
            appointment_id: null,
            opened_at: '2026-12-05T10:00:00Z',
          },
        ];
      }
      if (sql.includes('identity.patient_record')) {
        return [{ person_id: 'np-alex-rivera', given_name: 'Alex', family_name: 'Rivera' }];
      }
      return [];
    };
    const service = createCheckoutService({
      transaction: (_tenant, operation) =>
        operation({
          query: (sql) => {
            statements.push(sql);
            return Promise.resolve({ rows: rows(sql) });
          },
        }),
      rail: () => rail,
      eventId: () => 'event-unused',
      now: () => '2026-12-05T10:00:00Z',
    });
    const pay = (patientRef: string) =>
      service.pay(
        { tenantId, actorRef: 'np-morgan-lee' },
        {
          requestId: 'request-1',
          patientRef,
          offerRefs: [offer.offerVersionRef],
          card: 'sim-card-approve',
          visitId,
        },
      );
    const audited = () =>
      statements.filter((sql) => sql.includes('INSERT INTO audit_evidence.audit_event')).length;

    await expect(pay('np-casey-rivera')).rejects.toMatchObject({ code: 'not-found' });
    expect(audited()).toBe(1);
    await expect(pay('np-alex-rivera')).rejects.toMatchObject({ code: 'refused' });
    expect(audited()).toBe(2);
    // Neither attempt reached the price list or the rail.
    expect(statements.some((sql) => sql.includes('catalog_offer'))).toBe(false);
  });
});
