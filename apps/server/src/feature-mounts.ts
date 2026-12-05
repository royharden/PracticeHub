import { timingSafeEqual } from 'node:crypto';

import type { AuthSession } from '../../../modules/identity/src/authn.js';
import type { TenantPool } from '../../../packages/platform/src/tenant-transaction.js';

/**
 * The feature-mount list. One entry per v1 feature names its path prefix, its handler and its
 * page entry; the shell (DL2) does the rest. A feature DL fills only its own slot at the bottom
 * of this file and never `http.ts`, `local.ts`, `staff-main.ts`, the web build config or
 * `index.html`.
 *
 * Server side. Every request whose path is the prefix, or under it, goes to the handler. Before
 * the handler runs the shell has already refused: a request not addressed to the assigned
 * loopback origin, a cross-site request, a method other than GET or POST, a caller with no
 * active connection (401), and a POST without the same-origin `origin` header and the
 * `x-ph-csrf` value of that connection (403). The connection's session row is reloaded from
 * `identity.auth_session` on every request. The handler still owns everything about its feature:
 * the capability check, the tenant transaction on `connection.session.tenantId`, the audit of
 * actions and refusals, and reading consent at the moment of the action. The role is who the
 * caller connected as, not a permission.
 *
 * Web side. `page: 'schedule'` puts the page at `/schedule` (and anything under it) inside the
 * shell's header. The shell loads `apps/web/src/schedule/page.tsx` (or `page.ts`), which exports
 * `mount` as typed in `apps/web/src/home/page-contract.ts`. No HTML file and no build-config
 * line is needed. `doors` lists the roles whose home page shows a door to it.
 *
 * Example entry:
 *
 *   {
 *     feature: 'schedule',
 *     label: 'Schedule',
 *     doors: ['front-desk'],
 *     prefix: '/api/schedule',
 *     page: 'schedule',
 *     handler: async (context) => (await import('./schedule-http.js')).createScheduleHandler(context),
 *   },
 */
export type FeatureRole = 'front-desk' | 'clinician' | 'administrator' | 'member';

/**
 * Who is calling: resolved by the shell from its own cookie, never from request fields.
 * `front-desk` and `clinician` say which door the caller chose and are not a permission.
 * `administrator` and `member` are given only to the session the launcher enrolled as this
 * launch's activation administrator or member, checked against the database on every request,
 * so a handler may refuse every other role on that basis.
 */
export interface FeatureConnection {
  readonly role: FeatureRole;
  /** Active synthetic session; `tenantId`, `personId` and `staffAccountId` come from its row. */
  readonly session: AuthSession;
}

/** What a handler is built from. Use `createTenantTransactionRunner(pool)` for every query. */
export interface FeatureContext {
  /** `http://127.0.0.1:<port>` of this launch. */
  readonly origin: string;
  readonly pool: TenantPool;
  /** Whole-second UTC, the format the session and audit code compare in. */
  readonly now: () => string;
}

export type FeatureHandler = (request: Request, connection: FeatureConnection) => Promise<Response>;

export interface FeatureMount {
  readonly feature: string;
  /** Text on the home-page door. */
  readonly label: string;
  readonly doors: readonly FeatureRole[];
  /** `/api/<name>`; the names in `reservedPrefixes` are taken. */
  readonly prefix: string;
  /** Folder under `apps/web/src/` holding `page.tsx`, or null for a feature without a page. */
  readonly page: string | null;
  /** Called once, on the first request, so an unused feature loads no code. */
  readonly handler: (context: FeatureContext) => Promise<FeatureHandler>;
}

/** Routes that existed before the list, plus the shell's own. */
export const reservedPrefixes: readonly string[] = [
  '/api/session',
  '/api/status',
  '/api/queue',
  '/api/audit',
  '/api/intake',
  '/api/document',
  '/api/file',
  '/api/consent',
  '/api/sign',
  '/api/activation-admin',
  '/api/shell',
];
const reservedPages: readonly string[] = ['api', 'assets', 'member', 'home'];

/** Same body and headers as the staff API, so every feature answers alike. */
export function featureJson(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}

export function featureError(code: string, status: number, message: string): Response {
  return featureJson({ error: { code, message } }, status);
}

function under(pathname: string, base: string): boolean {
  return pathname === base || pathname.startsWith(base + '/');
}

export function findFeatureMount(
  mounts: readonly FeatureMount[],
  pathname: string,
): FeatureMount | null {
  return mounts.find((mount) => under(pathname, mount.prefix)) ?? null;
}

/** True when the path is a feature's page, which the shell answers with its own HTML. */
export function isFeaturePage(mounts: readonly FeatureMount[], pathname: string): boolean {
  return mounts.some((mount) => mount.page !== null && under(pathname, '/' + mount.page));
}

/** A wrong entry stops the launch instead of shadowing another feature's routes. */
export function checkFeatureMounts(mounts: readonly FeatureMount[]): void {
  for (const mount of mounts) {
    const others = mounts.filter((other) => other !== mount);
    if (
      !/^\/api\/[a-z][a-z0-9-]*$/.test(mount.prefix) ||
      [...reservedPrefixes, ...others.map((other) => other.prefix)].some(
        (taken) => under(mount.prefix, taken) || under(taken, mount.prefix),
      ) ||
      (mount.page !== null &&
        (!/^[a-z][a-z0-9-]*$/.test(mount.page) ||
          reservedPages.includes(mount.page) ||
          others.some((other) => other.page === mount.page)))
    ) {
      throw new Error(`Feature mount "${mount.feature}" has an invalid or taken prefix or page.`);
    }
  }
}

function equal(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface FeatureRouterOptions {
  readonly mounts: readonly FeatureMount[];
  readonly context: FeatureContext;
  /** The shell's cookie lookup and session reload; null when the caller is not connected. */
  readonly connect: (
    request: Request,
  ) => Promise<{ readonly connection: FeatureConnection; readonly csrf: string } | null>;
}

/** Answers a request under a listed prefix, or returns null so the caller can route it on. */
export function createFeatureRouter(
  options: FeatureRouterOptions,
): (request: Request) => Promise<Response | null> {
  checkFeatureMounts(options.mounts);
  const origin = new URL(options.context.origin);
  const handlers = new Map<FeatureMount, Promise<FeatureHandler>>();
  return async (request) => {
    const url = new URL(request.url);
    const mount = findFeatureMount(options.mounts, url.pathname);
    if (!mount) return null;
    const host = request.headers.get('host');
    if (
      url.origin !== origin.origin ||
      (host !== null && host !== origin.host) ||
      ['cross-site', 'same-site'].includes(request.headers.get('sec-fetch-site') ?? '')
    ) {
      return featureError('origin-refused', 403, 'Open the app from its assigned local address.');
    }
    if (request.method !== 'GET' && request.method !== 'POST') {
      return featureError('method-refused', 405, 'Method unavailable.');
    }
    if (request.method === 'POST' && request.headers.get('origin') !== origin.origin) {
      return featureError('origin-refused', 403, 'A same-origin request is required.');
    }
    try {
      const connected = await options.connect(request);
      if (!connected) return featureError('unauthorized', 401, 'Connect from the home page first.');
      if (
        request.method === 'POST' &&
        !equal(request.headers.get('x-ph-csrf') ?? '', connected.csrf)
      ) {
        return featureError('csrf-refused', 403, 'Reload the page before submitting.');
      }
      let handler = handlers.get(mount);
      if (!handler) {
        handler = mount.handler(options.context);
        handlers.set(mount, handler);
        // A failed load is tried again on the next request instead of being remembered.
        handler.catch(() => handlers.delete(mount));
      }
      return await (
        await handler
      )(request, connected.connection);
    } catch {
      return featureError(
        'dependency-unavailable',
        503,
        'The operation could not be confirmed. Refresh before retrying.',
      );
    }
  };
}

/**
 * One slot per wave-1 feature, in package order. Replace the `null` of your own slot with your
 * entry and touch nothing else here, so two features never change neighbouring lines.
 */
type Slot = FeatureMount | null;

// V1-03 SCHEDULE (DL3). Suggested prefix /api/schedule.
const schedule: Slot = {
  feature: 'schedule',
  label: 'Schedule',
  doors: ['front-desk'],
  prefix: '/api/schedule',
  page: 'schedule',
  handler: async (context) => (await import('./schedule-http.js')).createScheduleHandler(context),
};

// V1-04 VISIT (DL4). Suggested prefix /api/visit.
const visit: Slot = {
  feature: 'visit',
  label: 'Visit notes',
  doors: ['clinician', 'front-desk'],
  prefix: '/api/visit',
  page: 'visit',
  handler: async (context) => (await import('./visit-http.js')).createVisitHandler(context),
};

// V1-05 CHECKOUT (DL5). Suggested prefix /api/checkout.
const checkout: Slot = {
  feature: 'checkout',
  label: 'Checkout',
  doors: ['front-desk'],
  prefix: '/api/checkout',
  page: 'checkout',
  handler: async (context) => (await import('./checkout-http.js')).createCheckoutHandler(context),
};

// V1-06 MESSAGES (DL6). Suggested prefix /api/messages.
const messages: Slot = {
  feature: 'messages',
  label: 'Messages',
  doors: ['front-desk'],
  prefix: '/api/messages',
  page: 'messages',
  handler: async (context) => (await import('./messages-http.js')).createMessagesHandler(context),
};

// V1-08 ADMIN audit page (DL8). /api/audit is taken by the staff journey; use /api/audit-log.
const auditLog: Slot = {
  feature: 'audit-log',
  label: 'Audit',
  doors: ['administrator'],
  prefix: '/api/audit-log',
  page: 'audit',
  handler: async (context) => (await import('./audit-log-http.js')).createAuditLogHandler(context),
};

const slots: readonly Slot[] = [schedule, visit, checkout, messages, auditLog];
export const featureMounts: readonly FeatureMount[] = slots.filter((slot) => slot !== null);
