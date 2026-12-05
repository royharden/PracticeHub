import type { SoapBody } from '../../../modules/encounters/src/clinical-contracts.double.js';
import { VisitError, type VisitService } from './visit-service.js';

/** Every visit route lives under this prefix; the feature-mount list names it. */
export const visitPathPrefix = '/api/visit';

const statuses: Readonly<Record<VisitError['code'], number>> = {
  unauthorized: 401,
  'invalid-request': 400,
  'not-found': 404,
  refused: 403,
};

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

function denied(code: string, status: number, message: string): Response {
  return json({ error: { code, message } }, status);
}

function soap(body: Record<string, unknown>): SoapBody | null {
  const { subjective, objective, assessment, plan } = body;
  return typeof subjective === 'string' &&
    typeof objective === 'string' &&
    typeof assessment === 'string' &&
    typeof plan === 'string'
    ? { subjective, objective, assessment, plan }
    : null;
}

/**
 * Visit routes. The host has already checked origin, the session cookie and the CSRF header,
 * and passes the server-selected session; nothing here reads a session from the browser.
 */
export function createVisitHttp(
  service: VisitService,
): (request: Request, sessionId: string) => Promise<Response> {
  return async (request, sessionId) => {
    const path = new URL(request.url).pathname;
    try {
      if (request.method === 'GET') {
        return path === visitPathPrefix
          ? json(await service.overview(sessionId))
          : denied('not-found', 404, 'Route unavailable.');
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
      if (typeof body !== 'object' || body === null || Array.isArray(body))
        return denied('invalid-request', 400, 'An object is required.');
      const fields = body as Record<string, unknown>;
      const visitId = typeof fields['visitId'] === 'string' ? fields['visitId'] : '';
      const text = soap(fields);
      switch (path.slice(visitPathPrefix.length)) {
        case '/open':
          return json(
            await service.open(sessionId, {
              personId: typeof fields['personId'] === 'string' ? fields['personId'] : '',
            }),
          );
        case '/view':
          return json(await service.view(sessionId, { visitId }));
        case '/save':
          if (!text) break;
          return json(await service.save(sessionId, { visitId, soap: text }));
        case '/sign':
          return json(await service.sign(sessionId, { visitId }));
        case '/addendum':
          if (!text || typeof fields['reason'] !== 'string') break;
          return json(
            await service.addendum(sessionId, { visitId, reason: fields['reason'], soap: text }),
          );
        default:
          return denied('not-found', 404, 'Route unavailable.');
      }
      return denied('invalid-request', 400, 'Check the submitted fields.');
    } catch (error) {
      // A visit refusal carries its own plain reason (role, signed note); it holds no patient data.
      if (error instanceof VisitError)
        return denied(error.code, statuses[error.code], error.message);
      return denied(
        'dependency-unavailable',
        503,
        'The operation could not be confirmed. Refresh before retrying.',
      );
    }
  };
}
