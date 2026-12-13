import { randomUUID } from 'node:crypto';

import type { AuditEmitInput } from '../../../modules/audit-evidence/src/audit.js';
import { appendAuditRecord } from '../../../modules/events/src/store.js';
import type { AuthSession } from '../../../modules/identity/src/authn.js';
import { createTenantTransactionRunner } from '../../../packages/platform/src/tenant-transaction.js';
import {
  featureError,
  featureJson,
  type FeatureConnection,
  type FeatureContext,
  type FeatureHandler,
} from './feature-mounts.js';
import { createSimulatedSmsRail } from './messages-rail.js';
import {
  createMessagesService,
  MessagesError,
  messageTemplates,
  patientTimeZones,
  type MessageTemplateId,
  type MessagesService,
  type PatientTimeZone,
} from './messages-service.js';

const statuses = { 'invalid-request': 400, 'not-found': 404, refused: 403 } as const;
const texts = {
  'invalid-request': 'Check the submitted fields.',
  'not-found': 'This thread is unavailable for this session.',
  refused: 'The operation was refused by the workflow safeguards.',
} as const;

function fields(value: Record<string, unknown>, names: readonly string[]): boolean {
  return Object.keys(value).sort().join('|') === [...names].sort().join('|');
}

async function body(request: Request): Promise<Record<string, unknown>> {
  const raw = await request.text();
  let value: unknown;
  try {
    value = Buffer.byteLength(raw) > 4096 ? null : (JSON.parse(raw) as unknown);
  } catch {
    value = null;
  }
  if (
    request.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json' ||
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value)
  )
    throw new MessagesError('invalid-request', 'A JSON object is required');
  return value as Record<string, unknown>;
}

async function route(
  service: MessagesService,
  request: Request,
  session: AuthSession,
): Promise<unknown> {
  const { pathname } = new URL(request.url);
  const caller = { tenantId: session.tenantId, actorRef: session.personId };
  if (request.method === 'GET') {
    if (pathname !== '/api/messages/threads')
      throw new MessagesError('not-found', 'Route unavailable');
    return {
      threads: await service.threads(caller),
      templates: messageTemplates,
      timeZones: patientTimeZones,
    };
  }
  const input = await body(request);
  const threadId = input['threadId'];
  if (typeof threadId !== 'string') throw new MessagesError('invalid-request', 'Thread required');
  if (pathname === '/api/messages/thread' && fields(input, ['threadId']))
    return service.thread(caller, threadId);
  if (pathname === '/api/messages/send' && fields(input, ['threadId', 'requestId', 'templateId']))
    return service.send(caller, {
      threadId,
      requestId: input['requestId'] as string,
      templateId: input['templateId'] as MessageTemplateId,
    });
  if (pathname === '/api/messages/consent' && fields(input, ['threadId', 'granted', 'timeZone']))
    return service.consent(caller, {
      threadId,
      granted: input['granted'] as boolean,
      timeZone: input['timeZone'] as PatientTimeZone,
    });
  throw new MessagesError('invalid-request', 'Unknown operation or fields');
}

/** Who may open messages: the front desk only (spec F6). */
export const messagesRoles: readonly string[] = ['front-desk'];

/** The audit row for a connection that is not a staff door, as the schedule writes it. */
export function roleRefusal(
  connection: Pick<FeatureConnection, 'role'> & {
    readonly session: Pick<AuthSession, 'tenantId' | 'personId'>;
  },
  occurredAt: string,
): AuditEmitInput {
  return {
    auditId: `messages-${randomUUID()}`,
    tenantId: connection.session.tenantId,
    stream: 'access',
    action: 'messages-open',
    actorRef: connection.session.personId,
    occurredAt,
    subjectRef: 'messages',
    decision: 'deny',
    reason: 'operations',
    detail: {
      refusal: 'role-refused',
      role: /^[a-z-]{1,32}$/.test(connection.role) ? connection.role : 'unknown',
    },
    synthetic: true,
  };
}

const services = new WeakMap<object, MessagesService>();

/**
 * One messages service per launch, so every sender shares one simulated rail and its receipts.
 * The schedule's reminders (V1-09) go out through this same service.
 */
export function messagesServiceFor(context: Pick<FeatureContext, 'pool' | 'now'>): MessagesService {
  let service = services.get(context.pool);
  if (service === undefined) {
    service = createMessagesService({
      transaction: createTenantTransactionRunner(context.pool).transaction,
      audit: appendAuditRecord,
      rail: createSimulatedSmsRail(),
      now: context.now,
    });
    services.set(context.pool, service);
  }
  return service;
}

/**
 * The `/api/messages` feature handler. The shell has already refused a wrong origin, a caller
 * with no connection and a POST without its CSRF value. Messages are a staff workspace: a
 * member or administrator connection is refused here with an audit row.
 */
export function createMessagesHandler(context: FeatureContext): FeatureHandler {
  const { transaction } = createTenantTransactionRunner(context.pool);
  const service = messagesServiceFor(context);
  return async (request, connection) => {
    try {
      // Threads name patients, so only the front-desk door reaches them. The refusal is audited.
      if (!messagesRoles.includes(connection.role)) {
        await transaction(connection.session.tenantId, (exec) =>
          appendAuditRecord(exec, roleRefusal(connection, context.now())),
        );
        return featureError('role-refused', 403, 'Messages are for the front desk.');
      }
      return featureJson(await route(service, request, connection.session));
    } catch (error) {
      // Anything else is an unconfirmed outcome: the shell answers it as unavailable.
      if (!(error instanceof MessagesError)) throw error;
      return featureError(error.code, statuses[error.code], texts[error.code]);
    }
  };
}
