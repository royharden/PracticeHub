import { createHash, randomUUID } from 'node:crypto';

import { auditInputForAuthorityDecision } from '../../../modules/audit-evidence/src/audit.js';
import {
  PgPaidServiceAttemptStore,
  type PaidServiceAttemptPort,
} from '../../../modules/catalog-cash/src/attempt-store.js';
import {
  Catalog,
  CatalogError,
  type CatalogOfferSnapshot,
} from '../../../modules/catalog-cash/src/catalog.js';
import { createPaidServiceOrderCommand } from '../../../modules/catalog-cash/src/commands/create-paid-service-order.command.js';
import { refundPaidServiceOrderCommand } from '../../../modules/catalog-cash/src/commands/refund-paid-service-order.command.js';
import {
  EventSpinePaidServicePort,
  type PaidServiceEventPort,
} from '../../../modules/catalog-cash/src/event-port.js';
import { FulfillmentStore } from '../../../modules/catalog-cash/src/fulfillment.js';
import {
  PgPaidServiceOrderStore,
  type PaidServiceOrderPort,
} from '../../../modules/catalog-cash/src/order-store.js';
import {
  PaidServiceLoop,
  type LoopIds,
  type PaidServiceOrder,
} from '../../../modules/catalog-cash/src/paid-service-loop.js';
import {
  EventsWorkItemPort,
  type PaidServiceWorkItemPort,
} from '../../../modules/catalog-cash/src/workitem-port.js';
import { appendAuditRecord, type Queryable } from '../../../modules/events/src/store.js';
import { EntitlementJournal } from '../../../modules/membership-entitlements/src/entitlement.js';
import {
  BalancedLedger,
  type LedgerPostInput,
} from '../../../modules/payments-ledger/src/ledger.js';
import { safeAdd } from '../../../modules/payments-ledger/src/money.js';
import type { PaymentRailPort } from '../../../modules/payments-ledger/src/payment-rail.js';
import {
  CapabilityDeniedError,
  requireCapability,
  type AuthorityDecision,
  type CapabilityGrant,
} from '../../../modules/platform-core/src/capability.js';
import { capabilityRegistryV1 } from '../../../modules/platform-core/src/capability-definitions.js';
import {
  checkoutCapability,
  insertJournal,
  loadBalanceMinor,
  loadCheckoutGrants,
  loadCheckoutOrders,
  loadOffers,
  loadPatientOrders,
  loadPatients,
  loadPaymentJournal,
  withinCallerTransaction,
  type CheckoutOrderRow,
} from './checkout-store.js';
import { loadVisitForCheckout, validVisitRef, visitCheckoutId } from './checkout-visit.js';
import {
  checkoutCards,
  checkoutCurrency,
  type CheckoutAccount,
  type CheckoutCard,
  type CheckoutPatient,
  type CheckoutPayRequest,
  type CheckoutReceipt,
  type CheckoutRefundRequest,
  type CheckoutResult,
  type CheckoutVisit,
  type PriceListItem,
} from './checkout-types.js';

export interface CheckoutDependencies {
  /** Restricted app role, SET LOCAL tenant, one real transaction, rollback on throw. */
  transaction<T>(tenantId: string, operation: (exec: Queryable) => Promise<T>): Promise<T>;
  /** The simulated card rail for the chosen synthetic card. */
  rail(card: CheckoutCard): PaymentRailPort;
  /** A fresh event-spine id (ULID) for each published payment or refund event. */
  eventId(): string;
  /** Server clock as a whole-second UTC instant. */
  now(): string;
}

/** The connected staff member, taken by the host from the session row, never from the request. */
export interface CheckoutCaller {
  readonly tenantId: string;
  readonly actorRef: string;
}

export interface CheckoutService {
  priceList(caller: CheckoutCaller): Promise<readonly PriceListItem[]>;
  patients(caller: CheckoutCaller): Promise<readonly CheckoutPatient[]>;
  /** The patient of a visit and whether it can be paid for; the page never trusts its address. */
  visit(caller: CheckoutCaller, request: { readonly visitId: string }): Promise<CheckoutVisit>;
  account(
    caller: CheckoutCaller,
    request: { readonly patientRef: string },
  ): Promise<CheckoutAccount>;
  pay(caller: CheckoutCaller, request: CheckoutPayRequest): Promise<CheckoutResult>;
  refund(caller: CheckoutCaller, request: CheckoutRefundRequest): Promise<CheckoutResult>;
  /** Records that a connection outside the staff doors was turned away, before any read. */
  refuseRole(caller: CheckoutCaller, role: string): Promise<void>;
}

export class CheckoutError extends Error {
  public constructor(
    public readonly code:
      'invalid-request' | 'not-found' | 'refused' | 'card-declined' | 'dependency-unavailable',
    message: string,
  ) {
    super(message);
    this.name = 'CheckoutError';
  }
}

const processorAccountRef = 'processor-synthetic';
const maxLines = 20;
const refPattern = /^[a-z0-9][a-z0-9:._-]{0,79}$/;

/** `offer-office-visit-v1` reads `Office visit` on the price list and the receipt. */
export function serviceName(offerRef: string): string {
  const words = offerRef
    .replace(/^offer-/, '')
    .replace(/-v\d+$/, '')
    .replaceAll('-', ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function priceListItem(offer: CatalogOfferSnapshot): PriceListItem {
  return {
    offerRef: offer.offerVersionRef,
    name: serviceName(offer.offerVersionRef),
    amountMinor: offer.amountMinor,
    currency: offer.currency,
  };
}

/** One total in one currency, or a refusal: amounts are never mixed, rounded or overflowed. */
export function cartTotal(lines: readonly PriceListItem[]): number {
  if (lines.length === 0 || lines.some((line) => line.currency !== lines[0]?.currency)) {
    throw new CheckoutError('invalid-request', 'A payment needs services in one currency');
  }
  try {
    return lines.reduce((total, line) => safeAdd(total, line.amountMinor, 'checkout total'), 0);
  } catch {
    throw new CheckoutError('invalid-request', 'The checkout total is out of range');
  }
}

/** A checkout is paid or refunded as a whole; any other mix of order states is not shown as either. */
export function receiptFrom(
  checkoutId: string,
  rows: readonly CheckoutOrderRow[],
): CheckoutReceipt {
  const first = rows[0];
  const states = new Set(rows.map((row) => row.order.state));
  const state = rows[0]?.order.state;
  if (
    first === undefined ||
    states.size !== 1 ||
    (state !== 'reconciled' && state !== 'refunded') ||
    rows.some((row) => row.patientRef !== first.patientRef)
  ) {
    throw new CheckoutError('refused', 'This checkout needs reconciliation before it can be shown');
  }
  const lines = rows.map((row) => priceListItem(row.order.offer));
  return {
    checkoutId,
    patientRef: first.patientRef,
    status: state === 'refunded' ? 'refunded' : 'paid',
    paidAt: first.occurredAt,
    lines,
    totalMinor: cartTotal(lines),
    currency: lines[0]?.currency ?? checkoutCurrency,
  };
}

export interface CheckoutLoopPorts {
  readonly orders: PaidServiceOrderPort;
  readonly attempts: PaidServiceAttemptPort;
  readonly workItems: PaidServiceWorkItemPort;
  readonly events: PaidServiceEventPort;
  loadPaymentJournal(tenantId: string, journalId: string): Promise<LedgerPostInput | undefined>;
}

/**
 * One paid-service loop per request. The loop keeps its ledger, entitlements and fulfillment in
 * memory, so a paid order read back from PostgreSQL is first put back into them: the payment
 * journal from its ledger rows, the grants and obligations from the order itself. Without that the
 * loop refuses every refund made after a restart.
 */
export function composeCheckoutLoop(
  offers: readonly CatalogOfferSnapshot[],
  rail: PaymentRailPort,
  ports: CheckoutLoopPorts,
): { readonly loop: PaidServiceLoop; readonly ledger: BalancedLedger } {
  const catalog = new Catalog();
  for (const offer of offers) catalog.add(offer);
  const ledger = new BalancedLedger();
  const entitlements = new EntitlementJournal(ledger);
  const fulfillment = new FulfillmentStore();

  async function restore(order: PaidServiceOrder): Promise<PaidServiceOrder> {
    const receipt = order.ledgerReceipt;
    if (order.state !== 'reconciled' || receipt === undefined) return order;
    if (ledger.journal(order.tenantId, receipt.journalId) === undefined) {
      const journal = await ports.loadPaymentJournal(order.tenantId, receipt.journalId);
      if (journal === undefined) {
        throw new CheckoutError('refused', 'The payment has no ledger entry to refund against');
      }
      ledger.postBalancedSet(journal);
    }
    return {
      ...order,
      entitlementEvents: order.entitlementEvents.map((event) =>
        entitlements.grant({
          tenantId: event.tenantId,
          eventId: event.eventId,
          memberRef: event.memberRef,
          componentRef: event.componentRef,
          entitlementKind: event.entitlementKind,
          authorityJournalId: event.authorityJournalId,
          idempotencyKey: event.idempotencyKey,
        }),
      ),
      fulfillment: order.fulfillment.map((obligation) => fulfillment.createPaid(obligation)),
    };
  }

  const orders: PaidServiceOrderPort = {
    async load(tenantId, purchaseKey) {
      const persisted = await ports.orders.load(tenantId, purchaseKey);
      return persisted === undefined
        ? undefined
        : { ...persisted, order: await restore(persisted.order) };
    },
    save: (record) => ports.orders.save(record),
  };
  const loop = new PaidServiceLoop(
    catalog,
    rail,
    ledger,
    entitlements,
    fulfillment,
    ports.workItems,
    ports.events,
    ports.attempts,
    orders,
  );
  return { loop, ledger };
}

/** Raised inside the transaction so a declined card rolls back everything the attempt wrote. */
class CardDeclined extends Error {
  public constructor(
    public readonly checkoutId: string,
    public readonly patientRef: string,
    public readonly decision: AuthorityDecision,
  ) {
    super('CARD_DECLINED');
  }
}

/** Raised inside the transaction; the refusal is audited once the attempt has rolled back. */
class VisitRefused extends Error {
  public constructor(
    public readonly code: 'not-found' | 'refused',
    message: string,
    public readonly visitId: string,
    public readonly decision: AuthorityDecision,
  ) {
    super(message);
  }
}

interface Scope {
  readonly tenantId: string;
  readonly actorRef: string;
  readonly exec: Queryable;
  readonly at: string;
  readonly grants: readonly CapabilityGrant[];
}

function ref(value: unknown): value is string {
  return typeof value === 'string' && refPattern.test(value);
}

function later(at: string, seconds: number): string {
  return new Date(Date.parse(at) + seconds * 1000).toISOString().replace('.000Z', 'Z');
}

function loopIds(orderId: string, eventId: () => string): LoopIds {
  return {
    orderId,
    paymentJournalId: `${orderId}-payment`,
    paymentEventId: eventId(),
    refundJournalId: `${orderId}-refund`,
    refundEventId: eventId(),
    workItemId: `${orderId}-recon`,
  };
}

export function createCheckoutService(deps: CheckoutDependencies): CheckoutService {
  async function run<T>(who: CheckoutCaller, operation: (scope: Scope) => Promise<T>): Promise<T> {
    const at = deps.now();
    const refusal = (decision: AuthorityDecision, action: string, subjectRef?: string) =>
      deps.transaction(who.tenantId, (exec) =>
        appendAuditRecord(exec, {
          ...auditInputForAuthorityDecision(decision, {
            auditId: `deny-${randomUUID()}`,
            actorRef: who.actorRef,
            occurredAt: at,
          }),
          action,
          decision: 'deny',
          ...(subjectRef === undefined ? {} : { subjectRef }),
        }),
      );
    try {
      return await deps.transaction(who.tenantId, async (exec) =>
        operation({ ...who, exec, at, grants: await loadCheckoutGrants(exec, who.tenantId) }),
      );
    } catch (error) {
      // Every refusal is audited only after the attempt's own transaction has rolled back.
      if (error instanceof CapabilityDeniedError) {
        await refusal(error.decision, 'capability-check');
        throw new CheckoutError('refused', 'Capability denied');
      }
      if (error instanceof CardDeclined) {
        await refusal(error.decision, 'checkout-card-declined', error.patientRef);
        throw new CheckoutError('card-declined', 'The simulated card was declined');
      }
      if (error instanceof VisitRefused) {
        await refusal(error.decision, 'checkout-visit-refused', error.visitId);
        throw new CheckoutError(error.code, error.message);
      }
      if (error instanceof CatalogError) {
        throw new CheckoutError('refused', 'The price list entry cannot be sold');
      }
      throw error;
    }
  }

  function allowed(scope: Scope): AuthorityDecision {
    return requireCapability(
      capabilityRegistryV1,
      scope.grants,
      { tenantId: scope.tenantId, scope: {} },
      checkoutCapability,
      { minimumState: 'simulated' },
    );
  }

  function loopFor(scope: Scope, offers: readonly CatalogOfferSnapshot[], card: CheckoutCard) {
    const stores = withinCallerTransaction(scope.exec);
    return composeCheckoutLoop(offers, deps.rail(card), {
      orders: new PgPaidServiceOrderStore(stores),
      attempts: new PgPaidServiceAttemptStore(stores),
      workItems: new EventsWorkItemPort(scope.exec),
      events: new EventSpinePaidServicePort(scope.exec),
      loadPaymentJournal: (tenantId, journalId) =>
        loadPaymentJournal(scope.exec, tenantId, journalId),
    });
  }

  async function result(scope: Scope, checkoutId: string): Promise<CheckoutResult> {
    const receipt = receiptFrom(
      checkoutId,
      await loadCheckoutOrders(scope.exec, scope.tenantId, checkoutId),
    );
    return {
      receipt,
      balance: {
        amountMinor: await loadBalanceMinor(
          scope.exec,
          scope.tenantId,
          receipt.patientRef,
          checkoutCurrency,
        ),
        currency: checkoutCurrency,
      },
    };
  }

  async function record(
    scope: Scope,
    decision: AuthorityDecision,
    action: 'checkout-payment' | 'checkout-refund',
    checkoutId: string,
    patientRef: string,
  ) {
    await appendAuditRecord(scope.exec, {
      ...auditInputForAuthorityDecision(decision, {
        auditId: `${checkoutId}-${action === 'checkout-refund' ? 'refunded' : 'paid'}`,
        actorRef: scope.actorRef,
        occurredAt: scope.at,
        correlationRef: checkoutId,
      }),
      action,
      subjectRef: patientRef,
    });
  }

  return {
    async refuseRole(caller, role) {
      const at = deps.now();
      await deps.transaction(caller.tenantId, (exec) =>
        appendAuditRecord(exec, {
          auditId: `checkout-${randomUUID()}`,
          tenantId: caller.tenantId,
          stream: 'access',
          action: 'checkout-open',
          actorRef: caller.actorRef,
          occurredAt: at,
          subjectRef: 'checkout',
          decision: 'deny',
          reason: 'operations',
          detail: { refusal: 'role-refused', role: /^[a-z-]{1,32}$/.test(role) ? role : 'unknown' },
          synthetic: true,
        }),
      );
    },

    async priceList(caller) {
      return run(caller, async (scope) => {
        allowed(scope);
        const offers = await loadOffers(scope.exec, scope.tenantId, checkoutCurrency, scope.at);
        return offers.map(priceListItem);
      });
    },

    async patients(caller) {
      return run(caller, async (scope) => {
        allowed(scope);
        return loadPatients(scope.exec, scope.tenantId, null);
      });
    },

    async visit(caller, request) {
      if (!validVisitRef(request.visitId)) {
        throw new CheckoutError('invalid-request', 'Invalid visit reference');
      }
      return run(caller, async (scope) => {
        allowed(scope);
        const found = await loadVisitForCheckout(
          scope.exec,
          scope.tenantId,
          request.visitId,
          false,
        );
        if (found === undefined) {
          throw new CheckoutError('not-found', 'Visit unavailable in this staff scope');
        }
        return { visitId: request.visitId, patientRef: found.patientRef, signed: found.signed };
      });
    },

    async account(caller, request) {
      if (!ref(request.patientRef)) {
        throw new CheckoutError('invalid-request', 'Invalid patient reference');
      }
      return run(caller, async (scope) => {
        allowed(scope);
        const rows = await loadPatientOrders(scope.exec, scope.tenantId, request.patientRef);
        const byCheckout = new Map<string, CheckoutOrderRow[]>();
        for (const row of rows) {
          const checkoutId = row.orderId.slice(0, row.orderId.lastIndexOf('-'));
          byCheckout.set(checkoutId, [...(byCheckout.get(checkoutId) ?? []), row]);
        }
        return {
          patientRef: request.patientRef,
          receipts: [...byCheckout].map(([checkoutId, group]) => receiptFrom(checkoutId, group)),
          balance: {
            amountMinor: await loadBalanceMinor(
              scope.exec,
              scope.tenantId,
              request.patientRef,
              checkoutCurrency,
            ),
            currency: checkoutCurrency,
          },
        };
      });
    },

    async pay(caller, request) {
      if (
        typeof request.requestId !== 'string' ||
        !/^[a-z0-9-]{1,48}$/.test(request.requestId) ||
        !ref(request.patientRef) ||
        !Array.isArray(request.offerRefs) ||
        request.offerRefs.length === 0 ||
        request.offerRefs.length > maxLines ||
        !request.offerRefs.every(ref) ||
        new Set(request.offerRefs).size !== request.offerRefs.length ||
        !checkoutCards.includes(request.card) ||
        (request.visitId !== undefined && !validVisitRef(request.visitId))
      ) {
        throw new CheckoutError('invalid-request', 'Invalid payment request');
      }
      const offerRefs = [...request.offerRefs].sort();
      return run(caller, async (scope) => {
        // A visit has one checkout, whoever takes the payment and however often it is asked for.
        const checkoutId =
          request.visitId === undefined
            ? `checkout-${createHash('sha256')
                .update(`${scope.tenantId}|${scope.actorRef}|${request.requestId}`)
                .digest('hex')
                .slice(0, 24)}`
            : visitCheckoutId(scope.tenantId, request.visitId);
        // The visit row is locked first, so a second payment for it waits and then repeats.
        const visit =
          request.visitId === undefined
            ? undefined
            : await loadVisitForCheckout(scope.exec, scope.tenantId, request.visitId, true);
        if (
          request.visitId !== undefined &&
          (visit === undefined || visit.patientRef !== request.patientRef)
        ) {
          throw new VisitRefused(
            'not-found',
            'Visit unavailable in this staff scope',
            request.visitId,
            allowed(scope),
          );
        }
        const prior = await loadCheckoutOrders(scope.exec, scope.tenantId, checkoutId);
        if (prior.length > 0) {
          // A repeat of a payment that committed: answer from the records, charge nothing.
          allowed(scope);
          if (
            prior.some((row) => row.patientRef !== request.patientRef) ||
            prior.map((row) => row.order.offer.offerVersionRef).join('|') !== offerRefs.join('|')
          ) {
            throw new CheckoutError('refused', 'A repeated payment must not change its details');
          }
          return result(scope, checkoutId);
        }
        // Money is taken only for an active patient of this practice, never for a typed reference.
        if ((await loadPatients(scope.exec, scope.tenantId, request.patientRef)).length === 0) {
          allowed(scope);
          throw new CheckoutError('not-found', 'Patient unavailable in this staff scope');
        }
        if (request.visitId !== undefined && visit?.signed !== true) {
          throw new VisitRefused(
            'refused',
            'A visit is paid for after its note is signed',
            request.visitId,
            allowed(scope),
          );
        }
        const priceList = await loadOffers(scope.exec, scope.tenantId, checkoutCurrency, scope.at);
        const offers = offerRefs.map((offerRef) => {
          const offer = priceList.find((entry) => entry.offerVersionRef === offerRef);
          if (!offer)
            throw new CheckoutError('invalid-request', 'Service is not on the price list');
          return offer;
        });
        cartTotal(offers.map(priceListItem));
        const { loop, ledger } = loopFor(scope, offers, request.card);
        let decision: AuthorityDecision | undefined;
        for (const [index, offer] of offers.entries()) {
          const orderId = `${checkoutId}-${String(index + 1).padStart(2, '0')}`;
          const invocation = createPaidServiceOrderCommand.invoke(
            capabilityRegistryV1,
            scope.grants,
            { tenantId: scope.tenantId, scope: {} },
            {
              loop,
              purchase: {
                tenantId: scope.tenantId,
                buyerRef: request.patientRef,
                memberRef: request.patientRef,
                offerRef: offer.offerVersionRef,
                processorAccountRef,
                identityEligibility: 'eligible',
                correlationId: checkoutId,
                idempotencyKey: orderId,
                occurredAt: scope.at,
                responseDueAt: later(scope.at, 3600),
                ownerRef: scope.actorRef,
                ids: loopIds(orderId, deps.eventId),
              },
            },
          );
          decision ??= invocation.decision;
          const order = await invocation.result;
          if (order.state === 'failed_not_landed') {
            throw new CardDeclined(checkoutId, request.patientRef, invocation.decision);
          }
          const journal =
            order.state === 'reconciled' && order.ledgerReceipt
              ? ledger.journal(scope.tenantId, order.ledgerReceipt.journalId)
              : undefined;
          if (!journal || !order.ledgerReceipt) {
            // Not paid and not declined. Roll back; the rail answers the same way on a retry.
            throw new CheckoutError('dependency-unavailable', 'Payment outcome unconfirmed');
          }
          await insertJournal(scope.exec, journal, order.ledgerReceipt, scope.at);
        }
        if (decision) {
          await record(scope, decision, 'checkout-payment', checkoutId, request.patientRef);
        }
        return result(scope, checkoutId);
      });
    },

    async refund(caller, request) {
      if (
        typeof request.checkoutId !== 'string' ||
        !/^checkout-[a-f0-9]{24}$/.test(request.checkoutId)
      ) {
        throw new CheckoutError('invalid-request', 'Invalid checkout reference');
      }
      const checkoutId = request.checkoutId;
      return run(caller, async (scope) => {
        const rows = await loadCheckoutOrders(scope.exec, scope.tenantId, checkoutId);
        if (rows.length === 0) {
          allowed(scope);
          throw new CheckoutError('not-found', 'Checkout unavailable in this staff scope');
        }
        if (receiptFrom(checkoutId, rows).status === 'refunded') {
          allowed(scope);
          return result(scope, checkoutId);
        }
        const { loop, ledger } = loopFor(scope, [], 'sim-card-approve');
        let decision: AuthorityDecision | undefined;
        for (const row of rows) {
          const invocation = refundPaidServiceOrderCommand.invoke(
            capabilityRegistryV1,
            scope.grants,
            { tenantId: scope.tenantId, scope: {} },
            {
              loop,
              refund: {
                purchaseKey: row.orderId,
                tenantId: scope.tenantId,
                occurredAt: scope.at,
                correlationId: checkoutId,
                idempotencyKey: `${row.orderId}-refund`,
                processorAccountRef,
                responseDueAt: later(scope.at, 3600),
                ownerRef: scope.actorRef,
                decision: {
                  reasonCode: 'front-desk-refund',
                  evidenceRef: checkoutId,
                  approverRef: scope.actorRef,
                  recipientRef: row.patientRef,
                },
                ids: loopIds(row.orderId, deps.eventId),
              },
            },
          );
          decision ??= invocation.decision;
          const order = await invocation.result;
          const reversal =
            order.state === 'refunded' && order.ledgerReceipt
              ? ledger.journal(scope.tenantId, order.ledgerReceipt.journalId)
              : undefined;
          if (!reversal || !order.ledgerReceipt) {
            throw new CheckoutError('dependency-unavailable', 'Refund outcome unconfirmed');
          }
          await insertJournal(scope.exec, reversal, order.ledgerReceipt, scope.at);
        }
        const patientRef = rows[0]?.patientRef;
        if (decision && patientRef !== undefined) {
          await record(scope, decision, 'checkout-refund', checkoutId, patientRef);
        }
        return result(scope, checkoutId);
      });
    },
  };
}
