import {
  createTenantTransactionRunner,
  type TenantPool,
} from '../../../packages/platform/src/tenant-transaction.js';
import { messagesServiceFor } from './messages-http.js';
import { createMessageNotifier } from './schedule-notifier.js';
import {
  createScheduleService,
  ScheduleRequestError,
  type ScheduleActor,
  type ScheduleOutcome,
  type ScheduleService,
} from './schedule-service.js';

/** Path prefix this feature answers for. The host mounts it behind its own session checks. */
export const schedulePrefix = '/api/schedule';

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}

const denied = (code: string, status: number, message: string) =>
  json({ error: { code, message } }, status);

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fields(value: Record<string, unknown>, names: readonly string[]): boolean {
  return Object.keys(value).sort().join('|') === [...names].sort().join('|');
}

/** A refusal is a 409 with its reason, so the page can show it; nothing was changed. */
function answer(outcome: ScheduleOutcome): Response {
  return outcome.outcome === 'refused' ? denied(outcome.code, 409, outcome.message) : json(outcome);
}

/**
 * Schedule routes. The host has already checked origin, cookie and CSRF and resolved the staff
 * session into `actor`; nothing here trusts a tenant or person named by the browser.
 */
/** Who may open the schedule: the front desk works it, the clinician reads the day (V1-10). */
export const scheduleRoles: readonly string[] = ['front-desk', 'clinician'];

export function createScheduleHttp(
  service: ScheduleService,
): (request: Request, actor: ScheduleActor, role: string) => Promise<Response> {
  return async (request, actor, role) => {
    const path = new URL(request.url).pathname;
    if (!path.startsWith(schedulePrefix + '/'))
      return denied('not-found', 404, 'Route unavailable.');
    const route = path.slice(schedulePrefix.length + 1).split('/');
    try {
      // The schedule names patients, so only staff doors reach it. The refusal is audited.
      if (!scheduleRoles.includes(role)) {
        await service.refuseRole(actor, role);
        return denied('role-refused', 403, 'The schedule is for front desk and clinical staff.');
      }
      if (request.method === 'GET') {
        if (route.length === 1 && route[0] === 'options') return json(await service.options(actor));
        if (route.length === 3 && route[0] === 'day')
          return json(await service.day(actor, route[1] ?? '', route[2] ?? ''));
        return denied('not-found', 404, 'Route unavailable.');
      }
      if (request.method !== 'POST') return denied('method-refused', 405, 'Method unavailable.');
      if (request.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json')
        return denied('invalid-request', 415, 'JSON is required.');
      let body: unknown;
      try {
        body = JSON.parse(await request.text()) as unknown;
      } catch {
        return denied('invalid-request', 400, 'Invalid JSON.');
      }
      if (!record(body) || route.length !== 1)
        return denied('invalid-request', 400, 'An object is required.');
      const text = (name: string) => (typeof body[name] === 'string' ? body[name] : '');
      const version = typeof body['expectedVersion'] === 'number' ? body['expectedVersion'] : 0;
      if (
        route[0] === 'book' &&
        fields(body, ['requestId', 'providerId', 'patientId', 'date', 'time'])
      )
        return answer(
          await service.book(actor, {
            requestId: text('requestId'),
            providerId: text('providerId'),
            patientId: text('patientId'),
            date: text('date'),
            time: text('time'),
          }),
        );
      if (route[0] === 'move' && fields(body, ['appointmentId', 'expectedVersion', 'date', 'time']))
        return answer(
          await service.move(actor, {
            appointmentId: text('appointmentId'),
            expectedVersion: version,
            date: text('date'),
            time: text('time'),
          }),
        );
      if (route[0] === 'cancel' && fields(body, ['appointmentId', 'expectedVersion']))
        return answer(
          await service.cancel(actor, {
            appointmentId: text('appointmentId'),
            expectedVersion: version,
          }),
        );
      return denied('invalid-request', 400, 'Unknown operation or invalid fields.');
    } catch (error) {
      if (error instanceof ScheduleRequestError)
        return denied('invalid-request', 400, 'Check the submitted fields.');
      return denied(
        'dependency-unavailable',
        503,
        'The operation could not be confirmed. Refresh before retrying.',
      );
    }
  };
}

/**
 * The feature-mount entry point (`apps/server/src/feature-mounts.ts`). The shell has resolved the
 * connection from its own cookie; the tenant and the actor come from that session row only.
 */
export function createScheduleHandler(context: {
  readonly pool: TenantPool;
  readonly now: () => string;
}): (
  request: Request,
  connection: {
    readonly role: string;
    readonly session: { readonly tenantId: string; readonly personId: string };
  },
) => Promise<Response> {
  const { transaction } = createTenantTransactionRunner(context.pool);
  const handle = createScheduleHttp(
    createScheduleService({
      transaction,
      // The capability registry has no scheduling entry yet, so nothing can switch it off.
      capability: { evaluate: () => Promise.resolve({ allowed: true }) },
      now: context.now,
      // Booking and cancelling tell the patient through the messages feature's own send.
      notifier: createMessageNotifier({ transaction, messages: messagesServiceFor(context) }),
    }),
  );
  return (request, connection) =>
    handle(
      request,
      { tenantId: connection.session.tenantId, actorRef: connection.session.personId },
      connection.role,
    );
}
