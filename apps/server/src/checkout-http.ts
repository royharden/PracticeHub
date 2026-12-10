import { randomBytes } from 'node:crypto';

import { Rail008PaymentAdapter } from '../../../modules/catalog-cash/src/rail008-payment-adapter.js';
import type { PaymentRailPort } from '../../../modules/payments-ledger/src/payment-rail.js';
import { createTenantTransactionRunner } from '../../../packages/platform/src/tenant-transaction.js';
import { createUlidFactory } from '../../../packages/platform/src/ulid.js';
import { VendorSimEngine } from '../../../sims/vendor-sim-kit/src/engine.js';
import { stripeSim } from '../../../sims/vendor-simulator/src/rails.js';
import { CheckoutError, createCheckoutService, type CheckoutService } from './checkout-service.js';
import type { CheckoutCard } from './checkout-types.js';
import {
  featureError,
  featureJson,
  type FeatureContext,
  type FeatureHandler,
} from './feature-mounts.js';

const statuses: Readonly<Record<CheckoutError['code'], [number, string]>> = {
  'invalid-request': [400, 'Check the checkout details.'],
  'not-found': [404, 'This checkout is unavailable for this session.'],
  refused: [403, 'The operation was refused by the workflow safeguards.'],
  'card-declined': [402, 'The simulated card was declined. No payment was recorded.'],
  'dependency-unavailable': [503, 'The operation could not be confirmed. Refresh before retrying.'],
};

/**
 * The in-process Stripe simulator (RAIL-008) behind the payment port. The declining card arms the
 * simulator's business rejection for exactly its own payment request.
 */
export function createSimulatedCardRail(): (card: CheckoutCard) => PaymentRailPort {
  const engine = new VendorSimEngine({ rails: [stripeSim] });
  const approving = new Rail008PaymentAdapter(engine);
  const declining: PaymentRailPort = {
    createPaymentIntent(input) {
      engine.controller.armScenario({
        railId: 'RAIL-008',
        primitiveId: 'X-12',
        dataPolicy: 'synthetic-only',
      });
      try {
        return approving.createPaymentIntent(input);
      } finally {
        // The adapter dispatches before it returns, so nothing stays armed for another payment.
        engine.controller.disarmAll();
      }
    },
    refund: (input) => approving.refund(input),
    reconcileEffect: (input) => approving.reconcileEffect(input),
  };
  return (card) => (card === 'sim-card-decline' ? declining : approving);
}

/** Who may open checkout: the two staff doors, as on the schedule and the visit. */
export const checkoutRoles: readonly string[] = ['front-desk', 'clinician'];

/** The four checkout routes over a service; the shell has already checked origin, cookie and CSRF. */
export function createCheckoutRoutes(service: CheckoutService): FeatureHandler {
  return async (request, connection) => {
    const session = connection.session;
    // Checkout names patients and takes money, so only staff doors reach it. The refusal is audited.
    if (!checkoutRoles.includes(connection.role)) {
      await service.refuseRole(
        { tenantId: session.tenantId, actorRef: session.personId },
        connection.role,
      );
      return featureError('role-refused', 403, 'Checkout is for front desk and clinical staff.');
    }
    // Staff only, as on the staff API: a member connection never takes or refunds a payment.
    if (session.principal !== 'staff' || session.synthetic !== true) {
      return featureError('refused', 403, statuses.refused[1]);
    }
    const caller = { tenantId: session.tenantId, actorRef: session.personId };
    const route = new URL(request.url).pathname.replace(/^\/api\/checkout\/?/, '');
    try {
      if (request.method === 'GET') {
        if (route === 'price-list') return featureJson(await service.priceList(caller));
        if (route === 'patients') return featureJson(await service.patients(caller));
        if (route.startsWith('visit/')) {
          return featureJson(await service.visit(caller, { visitId: route.slice(6) }));
        }
        return featureError('not-found', 404, 'Route unavailable.');
      }
      let body: unknown;
      try {
        body = JSON.parse(await request.text()) as unknown;
      } catch {
        return featureError('invalid-request', 400, 'Invalid JSON.');
      }
      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        return featureError('invalid-request', 400, 'An object is required.');
      }
      const fields = body as Record<string, unknown>;
      if (route === 'account') {
        return featureJson(
          await service.account(caller, { patientRef: fields['patientRef'] as string }),
        );
      }
      if (route === 'pay') {
        return featureJson(
          await service.pay(caller, {
            requestId: fields['requestId'] as string,
            patientRef: fields['patientRef'] as string,
            offerRefs: fields['offerRefs'] as readonly string[],
            card: fields['card'] as CheckoutCard,
            ...(fields['visitId'] === undefined ? {} : { visitId: fields['visitId'] as string }),
          }),
        );
      }
      if (route === 'refund') {
        return featureJson(
          await service.refund(caller, { checkoutId: fields['checkoutId'] as string }),
        );
      }
      return featureError('not-found', 404, 'Route unavailable.');
    } catch (error) {
      // Anything else is an unconfirmed outcome, which the shell answers with its own 503.
      if (!(error instanceof CheckoutError)) throw error;
      const [status, message] = statuses[error.code];
      return featureError(error.code, status, message);
    }
  };
}

export function createCheckoutHandler(context: FeatureContext): FeatureHandler {
  return createCheckoutRoutes(
    createCheckoutService({
      transaction: createTenantTransactionRunner(context.pool).transaction,
      rail: createSimulatedCardRail(),
      eventId: createUlidFactory({ now: Date.now, randomBytes }),
      now: context.now,
    }),
  );
}
