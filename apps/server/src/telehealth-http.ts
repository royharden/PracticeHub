// Telehealth visit routes for the staff app (TELEHEALTH-SERVE). This file imports no domain
// implementation: the staff HTTP boundary has already authenticated the staff cookie, checked
// CSRF on POST and revalidated the session before it calls these routes. The service behind them
// (telehealth-host.ts) builds the workflow on one tenant transaction per request.

export const telehealthActions = [
  'confirm-location',
  'start',
  'media-failure',
  'rejoin',
  'resume-phone',
  'fail',
] as const;
export type TelehealthAction = (typeof telehealthActions)[number];

export interface TelehealthActionInput {
  readonly expectedVersion: number;
  readonly idempotencyKey: string;
  /** confirm-location only: the patient's reported state (two capital letters). */
  readonly stateCode?: string;
}

/** What a route returns for a visit: at least its id, state and version. */
export interface TelehealthVisitView {
  readonly visitId: string;
  readonly state: string;
  readonly version: number;
  readonly [key: string]: unknown;
}

export interface TelehealthRouteService {
  view(sessionId: string, visitId: string): Promise<TelehealthVisitView>;
  act(
    sessionId: string,
    visitId: string,
    action: TelehealthAction,
    input: TelehealthActionInput,
  ): Promise<TelehealthVisitView>;
}

export interface TelehealthReply {
  readonly status: number;
  readonly body: unknown;
}

export type TelehealthRoutes = (
  sessionId: string,
  method: string,
  pathname: string,
  body: unknown,
) => Promise<TelehealthReply>;

export const telehealthPathPrefix = '/api/telehealth/';

const route =
  /^\/api\/telehealth\/visits\/([a-z0-9][a-z0-9-]{0,63})(?:\/(confirm-location|start|media-failure|rejoin|resume-phone|fail))?$/;
const idempotencyKey = /^[A-Za-z0-9_-]{8,128}$/;

/** Workflow refusals the caller can act on: the visit moved on, or a safeguard refused. */
const conflictCodes = new Set([
  'INVALID_TRANSITION',
  'STALE_VERSION',
  'DECISION_NOT_PERMITTED',
  'DECISION_STALE',
  'RECEIPT_MISMATCH',
  'EVIDENCE_REJECTED',
  'IDEMPOTENCY_CONFLICT',
  'STANDARD_CARE_FORBIDDEN',
  'EMERGENCY_ACTION_FORBIDDEN',
  'OVERRIDE_FORBIDDEN',
  'DISPOSITION_REQUIRED',
  'PROTECTIVE_ROUTE_EFFECT',
  'NOT_SYNTHETIC',
]);

function refusal(error: unknown): TelehealthReply | undefined {
  if (!(error instanceof Error)) return undefined;
  if (error.name === 'CapabilityDeniedError')
    return { status: 403, body: { error: { code: 'capability-denied' } } };
  if (error.name !== 'TelehealthError' || !('code' in error) || typeof error.code !== 'string')
    return undefined;
  if (error.code === 'NOT_FOUND') return { status: 404, body: { error: { code: 'NOT_FOUND' } } };
  if (error.code === 'UNKNOWN_OPERATION')
    return { status: 400, body: { error: { code: 'UNKNOWN_OPERATION' } } };
  if (conflictCodes.has(error.code)) return { status: 409, body: { error: { code: error.code } } };
  return undefined;
}

function actionInput(action: TelehealthAction, body: unknown): TelehealthActionInput | undefined {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined;
  const value = body as Record<string, unknown>;
  const keys = Object.keys(value).sort().join('|');
  const state = value['stateCode'];
  const expected =
    action === 'confirm-location'
      ? 'expectedVersion|idempotencyKey|stateCode'
      : 'expectedVersion|idempotencyKey';
  const version = value['expectedVersion'];
  const key = value['idempotencyKey'];
  if (
    keys !== expected ||
    (action === 'confirm-location' && (typeof state !== 'string' || !/^[A-Z]{2}$/.test(state))) ||
    typeof version !== 'number' ||
    !Number.isSafeInteger(version) ||
    version < 1 ||
    typeof key !== 'string' ||
    !idempotencyKey.test(key)
  )
    return undefined;
  return {
    expectedVersion: version,
    idempotencyKey: key,
    ...(typeof state === 'string' ? { stateCode: state } : {}),
  };
}

/**
 * Parses the route and body, calls the service, and maps workflow refusals to 404/409/403.
 * Anything else is rethrown, and the staff boundary answers it as "could not be confirmed".
 */
export function createTelehealthRoutes(service: TelehealthRouteService): TelehealthRoutes {
  return async (sessionId, method, pathname, body) => {
    const match = route.exec(pathname);
    const visitId = match?.[1];
    const action = match?.[2] as TelehealthAction | undefined;
    if (visitId === undefined) return { status: 404, body: { error: { code: 'not-found' } } };
    if (method !== (action === undefined ? 'GET' : 'POST'))
      return { status: 405, body: { error: { code: 'method-refused' } } };
    let input: TelehealthActionInput | undefined;
    if (action !== undefined) {
      input = actionInput(action, body);
      if (input === undefined) return { status: 400, body: { error: { code: 'invalid-request' } } };
    }
    try {
      const visit =
        action === undefined || input === undefined
          ? await service.view(sessionId, visitId)
          : await service.act(sessionId, visitId, action, input);
      // A refusal that still committed something (queued outreach) is a 409 carrying the visit.
      return { status: visit['refused'] === undefined ? 200 : 409, body: visit };
    } catch (error) {
      const mapped = refusal(error);
      if (mapped === undefined) throw error;
      return mapped;
    }
  };
}
