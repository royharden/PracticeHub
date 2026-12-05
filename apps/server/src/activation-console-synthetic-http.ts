import { timingSafeEqual } from 'node:crypto';
import type { ActivationConsoleTransitionRequestV1 } from '../../../modules/platform-core/src/activation-console-read-model.js';
import { activationProofSelectionLimitsV1 } from '../../../modules/platform-core/src/activation-console-proof-selection.js';
import type { createSyntheticActivationHost } from './activation-console-synthetic-host.js';
import type { AuditTrailEntry } from './audit-trail.js';

export const adminSnapshotPath = '/api/activation-admin/snapshot';
export const adminTransitionPath = '/api/activation-admin/transition';
/** The administrator's matrix page. Same cookie as the two data paths; it carries the CSRF value. */
export const adminConsolePath = '/api/activation-admin/console';
/** The administrator's audit page: the same built page, which shows the trail at this address. */
export const adminAuditPath = '/api/activation-admin/audit';
/** The audit rows behind that page. */
export const adminAuditTrailPath = '/api/activation-admin/audit-trail';
/** Every address in the administrator namespace. The listener refuses any other. */
export const adminPaths: readonly string[] = [
  adminSnapshotPath,
  adminTransitionPath,
  adminConsolePath,
  adminAuditPath,
  adminAuditTrailPath,
];
/** Placeholder in the built page that the handler replaces with the CSRF value. */
export const adminCsrfPlaceholder = '<meta name="ph-activation-admin-csrf" content="" />';

interface AdminHttpOptions {
  readonly origin: string;
  readonly sessionId: string;
  /** Independent 32-byte hex values provisioned by trusted admin enrollment. */
  readonly adminCookie: string;
  readonly adminCsrf: string;
  readonly port: ReturnType<typeof createSyntheticActivationHost>['console'];
  /** Built matrix page (HTML text), or null when it is not built. Absent: the page path is 404. */
  readonly consolePage?: () => Promise<string | null>;
  /** Audit rows for the administrator session. Absent: both audit paths are 404. */
  readonly auditTrail?: (sessionId: string) => Promise<readonly AuditTrailEntry[]>;
}

function json(status: number, value: unknown) {
  return Response.json(value, {
    status,
    headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
  });
}

function matches(value: string, expected: string) {
  return /^[0-9a-f]{64}$/.test(value) && timingSafeEqual(Buffer.from(value), Buffer.from(expected));
}

async function readDto(request: Request): Promise<ActivationConsoleTransitionRequestV1 | null> {
  const limit = 32768;
  if (!request.body || Number(request.headers.get('content-length')) > limit) return null;
  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > limit) {
        await reader.cancel();
        return null;
      }
      parts.push(part.value);
    }
    const body: unknown = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)),
    );
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
    const obj = body as Record<string, unknown>;
    const keys = ['tenantId', 'moduleId', 'targetState', 'approvalIds', 'evidenceIds'];
    const ids = (v: unknown): v is string[] =>
      Array.isArray(v) &&
      v.length <= activationProofSelectionLimitsV1.selectedPerList &&
      v.every((id) => typeof id === 'string' && id.trim().length > 0);
    if (
      Object.keys(obj).length !== keys.length ||
      !keys.every((k) => Object.hasOwn(obj, k)) ||
      obj.tenantId !== 'northwind-synthetic' ||
      obj.moduleId !== 'documents.intake' ||
      // `simulated` switches the capability on, `scaffolded` switches it off again.
      (obj.targetState !== 'simulated' && obj.targetState !== 'scaffolded') ||
      !ids(obj.approvalIds) ||
      !ids(obj.evidenceIds)
    )
      return null;
    return {
      tenantId: obj.tenantId,
      moduleId: obj.moduleId,
      targetState: obj.targetState,
      approvalIds: obj.approvalIds,
      evidenceIds: obj.evidenceIds,
    };
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

/** No public session/bootstrap endpoint. The caller already authenticated and
 * provisioned this isolated admin browser; never pass ordinary staff credentials. */
export function createSyntheticActivationHttp({
  origin,
  sessionId,
  adminCookie,
  adminCsrf,
  port,
  consolePage,
  auditTrail,
}: AdminHttpOptions) {
  const local = new URL(origin);
  if (
    local.origin !== origin ||
    local.protocol !== 'http:' ||
    local.hostname !== '127.0.0.1' ||
    !/^[a-z0-9][a-z0-9-]{0,63}$/.test(sessionId) ||
    ![adminCookie, adminCsrf].every((v) => /^[0-9a-f]{64}$/.test(v)) ||
    new Set([sessionId, adminCookie, adminCsrf]).size !== 3
  )
    throw new Error('Invalid dedicated admin binding.');
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const claimedOrigin = request.headers.get('origin');
    const host = request.headers.get('host');
    const site = request.headers.get('sec-fetch-site');
    if (
      url.origin !== origin ||
      (host !== null && host !== local.host) ||
      (claimedOrigin !== null && claimedOrigin !== origin) ||
      (site !== null && site !== 'same-origin' && site !== 'none')
    )
      return json(403, { error: 'origin-refused' });
    const transition = url.pathname === adminTransitionPath;
    const trail = auditTrail !== undefined && url.pathname === adminAuditTrailPath;
    const page =
      consolePage !== undefined &&
      (url.pathname === adminConsolePath ||
        (auditTrail !== undefined && url.pathname === adminAuditPath));
    if (
      (!transition && !page && !trail && url.pathname !== adminSnapshotPath) ||
      request.url !== origin + url.pathname
    )
      return json(404, { error: 'unknown-route' });
    if (request.method !== (transition ? 'POST' : 'GET'))
      return json(405, { error: 'method-refused' });
    if (transition && claimedOrigin !== origin) return json(403, { error: 'origin-refused' });
    const prefix = 'ph_activation_admin=';
    const cookies = (request.headers.get('cookie') ?? '')
      .split(';')
      .map((c) => c.trim())
      .filter((c) => c.startsWith(prefix));
    if (cookies.length !== 1 || !matches(cookies[0]?.slice(prefix.length) ?? '', adminCookie))
      return json(401, { error: 'admin-session-required' });
    if (page) {
      // Only the enrolled administrator's browser gets this far, so the page may carry the CSRF
      // value. Scripts load from this origin only; nothing may frame or cache it. Inline styles are
      // allowed because the console view renders its own <style> element; inline script is not.
      const html = await consolePage().catch(() => null);
      if (html === null || html.split(adminCsrfPlaceholder).length !== 2)
        return json(503, { error: 'console-page-unavailable' });
      return new Response(
        html.replace(
          adminCsrfPlaceholder,
          '<meta name="ph-activation-admin-csrf" content="' + adminCsrf + '" />',
        ),
        {
          status: 200,
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
            'referrer-policy': 'no-referrer',
            'content-security-policy':
              "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
          },
        },
      );
    }
    if (transition) {
      if (!matches(request.headers.get('x-activation-admin-csrf') ?? '', adminCsrf))
        return json(403, { error: 'csrf-refused' });
      if (
        request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !==
        'application/json'
      )
        return json(415, { error: 'json-required' });
      const dto = await readDto(request);
      if (!dto) return json(400, { error: 'invalid-request' });
      try {
        const result = await port.requestTransition(sessionId, dto);
        return json(result.status === 'refused' ? 403 : 200, result);
      } catch {
        return json(503, { error: 'transition-unconfirmed' });
      }
    }
    if (trail) {
      try {
        return json(200, { entries: await auditTrail(sessionId) });
      } catch {
        return json(503, { error: 'audit-unavailable' });
      }
    }
    try {
      return json(200, await port.loadSnapshot(sessionId, 'northwind-synthetic'));
    } catch {
      return json(503, { error: 'snapshot-unavailable' });
    }
  };
}
