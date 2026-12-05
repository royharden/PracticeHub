import { randomBytes, timingSafeEqual } from 'node:crypto';

import type { StaffIntakeRequest, StaffJourneyService } from './staff-journey.js';
import { telehealthPathPrefix, type TelehealthRoutes } from './telehealth-http.js';

export interface StaffHttpOptions {
  readonly origin: string;
  /** Server-selected synthetic scenario session, never accepted from the browser. */
  readonly sessionId: string;
  readonly service: StaffJourneyService;
  readonly asset: (pathname: string) => Promise<Response>;
  /** Optional telehealth routes; they run only after the staff cookie, CSRF and session checks. */
  readonly telehealth?: TelehealthRoutes;
}

const messages: Readonly<Record<string, [number, string]>> = {
  unauthorized: [401, 'The staff session is unavailable.'],
  'invalid-request': [400, 'Check the submitted fields.'],
  'not-found': [404, 'This record is unavailable for this session.'],
  refused: [403, 'The operation was refused by the workflow safeguards.'],
  'dependency-unavailable': [503, 'A required workflow dependency is unavailable.'],
};

function json(value: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...headers,
    },
  });
}

function equal(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function errorCode(error: unknown): string {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : '';
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fields(value: Record<string, unknown>, names: readonly string[]): boolean {
  return Object.keys(value).sort().join('|') === [...names].sort().join('|');
}

function text(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max;
}

function urgency(value: unknown): value is StaffIntakeRequest['urgency'] {
  return typeof value === 'string' && (value === 'routine' || value === 'emergency');
}

/** Injectable HTTP boundary. Construction imports no domain implementation and opens no socket. */
export function createStaffHttp(
  options: StaffHttpOptions,
): (request: Request) => Promise<Response> {
  const origin = new URL(options.origin);
  if (
    origin.protocol !== 'http:' ||
    origin.hostname !== '127.0.0.1' ||
    origin.origin !== options.origin ||
    !text(options.sessionId, 200)
  ) {
    throw new Error('An explicit loopback origin and server session are required.');
  }
  const cookie = randomBytes(32).toString('hex');
  const csrf = randomBytes(32).toString('hex');

  return async (request) => {
    const url = new URL(request.url);
    const denied = (code: string, status: number, message: string) =>
      json({ error: { code, message } }, status);
    if (
      url.origin !== origin.origin ||
      url.search !== '' ||
      (request.headers.get('host') !== null && request.headers.get('host') !== origin.host) ||
      ['cross-site', 'same-site'].includes(request.headers.get('sec-fetch-site') ?? '')
    ) {
      return denied('origin-refused', 403, 'Open the app from its assigned local address.');
    }
    if (!url.pathname.startsWith('/api/')) {
      if (request.method !== 'GET') return denied('method-refused', 405, 'Method unavailable.');
      return options.asset(url.pathname);
    }
    const telehealth = url.pathname.startsWith(telehealthPathPrefix);
    // Without an enrollment the namespace does not exist, before any credential is looked at.
    if (telehealth && !options.telehealth) return denied('not-found', 404, 'Route unavailable.');
    if (request.method === 'POST' && request.headers.get('origin') !== origin.origin) {
      return denied('origin-refused', 403, 'A same-origin request is required.');
    }
    // The browser gets an opaque cookie, not the selected scenario session identifier.
    if (url.pathname === '/api/session' && request.method === 'POST') {
      if ((await request.text()) !== '')
        return denied('invalid-request', 400, 'Session selection is server controlled.');
      try {
        const status = await options.service.status(options.sessionId);
        return json({ status, csrf }, 200, {
          'set-cookie': `ph_staff=${cookie}; HttpOnly; SameSite=Strict; Path=/api`,
        });
      } catch {
        return denied('unauthorized', 401, 'The staff session is unavailable.');
      }
    }
    const cookies = (request.headers.get('cookie') ?? '').split(';').map((value) => value.trim());
    if (
      cookies.filter((value) => value.startsWith('ph_staff=')).length !== 1 ||
      !cookies.some((value) => equal(value, `ph_staff=${cookie}`))
    ) {
      return denied('unauthorized', 401, 'The staff session is unavailable.');
    }
    if (request.method === 'POST' && !equal(request.headers.get('x-staff-csrf') ?? '', csrf)) {
      return denied('csrf-refused', 403, 'Refresh the staff session before submitting.');
    }
    try {
      // Revalidate session/tenant/identity before every read or write, including readbacks.
      try {
        await options.service.status(options.sessionId);
      } catch (error) {
        // The refused code means the operation was tried. This one never was, so it must not
        // retire a pending intake whose earlier write is still unknown.
        if (errorCode(error) === 'refused') {
          return denied('session-refused', 403, 'The staff session was refused.');
        }
        throw error;
      }
      if (telehealth && options.telehealth && request.method === 'GET') {
        const reply = await options.telehealth(options.sessionId, 'GET', url.pathname, undefined);
        return json(reply.body, reply.status);
      }
      if (request.method === 'GET') {
        if (url.pathname === '/api/status')
          return json(await options.service.status(options.sessionId));
        if (url.pathname === '/api/queue')
          return json(await options.service.queue(options.sessionId));
        if (url.pathname === '/api/audit')
          return json(await options.service.audit(options.sessionId));
        return denied('not-found', 404, 'Route unavailable.');
      }
      if (request.method !== 'POST') return denied('method-refused', 405, 'Method unavailable.');
      if (request.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json') {
        return denied('invalid-request', 415, 'JSON is required.');
      }
      const raw = await request.text();
      if (Buffer.byteLength(raw) > 65_536) return denied('too-large', 413, 'Request is too large.');
      let body: unknown;
      try {
        body = JSON.parse(raw) as unknown;
      } catch {
        return denied('invalid-request', 400, 'Invalid JSON.');
      }
      if (!record(body)) return denied('invalid-request', 400, 'An object is required.');
      if (telehealth && options.telehealth) {
        const reply = await options.telehealth(options.sessionId, 'POST', url.pathname, body);
        return json(reply.body, reply.status);
      }
      if (url.pathname === '/api/intake') {
        if (
          !fields(body, [
            'requestId',
            'collectionConsent',
            'contactEmail',
            'urgency',
            'documentText',
          ]) ||
          !text(body['requestId'], 100) ||
          typeof body['collectionConsent'] !== 'boolean' ||
          !text(body['contactEmail'], 254) ||
          !text(body['documentText'], 20_000) ||
          !urgency(body['urgency'])
        ) {
          return denied('invalid-request', 400, 'Invalid intake fields.');
        }
        return json(
          await options.service.submit(options.sessionId, {
            requestId: body['requestId'],
            collectionConsent: body['collectionConsent'],
            contactEmail: body['contactEmail'],
            documentText: body['documentText'],
            urgency: body['urgency'],
          }),
        );
      }
      const names =
        url.pathname === '/api/sign'
          ? ['documentId', 'expectedVersion']
          : url.pathname === '/api/consent'
            ? ['documentId', 'granted']
            : ['documentId'];
      if (!fields(body, names) || !text(body['documentId'], 200)) {
        return denied('invalid-request', 400, 'Invalid document fields.');
      }
      const documentId = body['documentId'];
      if (url.pathname === '/api/document')
        return json(await options.service.document(options.sessionId, { documentId }));
      if (url.pathname === '/api/file')
        return json(await options.service.file(options.sessionId, { documentId }));
      if (url.pathname === '/api/consent' && typeof body['granted'] === 'boolean') {
        return json(
          await options.service.consent(options.sessionId, {
            documentId,
            granted: body['granted'],
          }),
        );
      }
      if (
        url.pathname === '/api/sign' &&
        typeof body['expectedVersion'] === 'number' &&
        Number.isSafeInteger(body['expectedVersion']) &&
        body['expectedVersion'] > 0
      ) {
        return json(
          await options.service.sign(options.sessionId, {
            documentId,
            expectedVersion: body['expectedVersion'],
          }),
        );
      }
      return denied('invalid-request', 400, 'Unknown operation or invalid fields.');
    } catch (error) {
      const code = errorCode(error);
      const [status, message] = messages[code] ?? [
        503,
        'The operation could not be confirmed. Refresh before retrying.',
      ];
      return denied(messages[code] ? code : 'dependency-unavailable', status, message);
    }
  };
}
