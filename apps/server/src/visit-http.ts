import type { SoapBody } from '../../../modules/encounters/src/clinical-contracts.double.js';
import {
  featureError as denied,
  featureJson as json,
  type FeatureContext,
  type FeatureHandler,
} from './feature-mounts.js';
import {
  VisitError,
  createNativeVisitDependencies,
  createVisitService,
  type VisitService,
} from './visit-service.js';

/** Every visit route lives under this prefix; the feature-mount list names it. */
export const visitPathPrefix = '/api/visit';

/** Who may reach the visit routes; what each may do then comes from their role assignments. */
export const visitRoles: readonly string[] = ['clinician', 'front-desk'];

const statuses: Readonly<Record<VisitError['code'], number>> = {
  unauthorized: 401,
  'invalid-request': 400,
  'not-found': 404,
  refused: 403,
};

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
 * Visit routes. The shell has already checked origin, the connection cookie and the CSRF
 * header, and passes the session row it reloaded; nothing here reads a session from the browser.
 * A member or administrator connection is refused outright; what a staff caller may do comes
 * from their role assignments in the database.
 */
export function createVisitHttp(service: VisitService): FeatureHandler {
  return async (request, connection) => {
    const session = connection.session;
    const path = new URL(request.url).pathname;
    try {
      // Visits name patients, so only the staff doors reach them. The refusal is audited.
      if (!visitRoles.includes(connection.role)) {
        await service.refuseRole(session, connection.role);
        return denied('role-refused', 403, 'Visits are for clinical and front desk staff.');
      }
      if (request.method === 'GET') {
        return path === visitPathPrefix
          ? json(await service.overview(session))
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
          if (typeof fields['appointmentId'] === 'string')
            return json(
              await service.openFromAppointment(session, {
                appointmentId: fields['appointmentId'],
              }),
            );
          return json(
            await service.open(session, {
              personId: typeof fields['personId'] === 'string' ? fields['personId'] : '',
            }),
          );
        case '/view':
          return json(await service.view(session, { visitId }));
        case '/save':
          if (!text) break;
          return json(await service.save(session, { visitId, soap: text }));
        case '/sign':
          return json(await service.sign(session, { visitId }));
        case '/addendum':
          if (!text || typeof fields['reason'] !== 'string') break;
          return json(
            await service.addendum(session, { visitId, reason: fields['reason'], soap: text }),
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

/** The feature-mount entry point. */
export function createVisitHandler(context: FeatureContext): FeatureHandler {
  return createVisitHttp(
    createVisitService(createNativeVisitDependencies({ pool: context.pool, now: context.now })),
  );
}
