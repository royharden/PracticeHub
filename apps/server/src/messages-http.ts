import { appendAuditRecord } from '../../../modules/events/src/store.js';
import type { AuthSession } from '../../../modules/identity/src/authn.js';
import {
  createTenantTransactionRunner,
  type TenantPool,
} from '../../../packages/platform/src/tenant-transaction.js';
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

/** The parts of the shell's `FeatureContext` and `FeatureConnection` this feature uses. */
export interface MessagesContext {
  readonly pool: TenantPool;
  readonly now: () => string;
}
export interface MessagesConnection {
  readonly session: AuthSession;
}

const statuses = { 'invalid-request': 400, 'not-found': 404, refused: 403 } as const;
const texts = {
  'invalid-request': 'Check the submitted fields.',
  'not-found': 'This thread is unavailable for this session.',
  refused: 'The operation was refused by the workflow safeguards.',
} as const;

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

/**
 * The `/api/messages` feature handler. The shell has already refused a wrong origin, a caller
 * with no connection and a POST without its CSRF value. Messages are a staff workspace: a
 * member connection is refused here, as the staff journey refuses a non-staff session.
 */
export function createMessagesHandler(context: MessagesContext) {
  const service = createMessagesService({
    transaction: createTenantTransactionRunner(context.pool).transaction,
    audit: appendAuditRecord,
    rail: createSimulatedSmsRail(),
    now: context.now,
  });
  return async (request: Request, connection: MessagesConnection): Promise<Response> => {
    try {
      if (connection.session.principal !== 'staff')
        throw new MessagesError('refused', 'Staff connection required');
      return json(await route(service, request, connection.session));
    } catch (error) {
      // Anything else is an unconfirmed outcome: the shell answers it as unavailable.
      if (!(error instanceof MessagesError)) throw error;
      return json(
        { error: { code: error.code, message: texts[error.code] } },
        statuses[error.code],
      );
    }
  };
}
