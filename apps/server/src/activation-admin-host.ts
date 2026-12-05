import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import type { TenantPool } from '../../../packages/platform/src/tenant-transaction.js';
import {
  isActivationAdminEnrollment,
  type ActivationAdminEnrollment,
} from './activation-admin-enrollment.js';
import { createSyntheticActivationHost } from './activation-console-synthetic-host.js';
import { createSyntheticActivationHttp } from './activation-console-synthetic-http.js';

/**
 * The activation administrator's handler over the real pool. The cookie and CSRF value only admit
 * the request; whether the administrator's session, device and account are active is read from
 * the database inside the tenant transaction on every call, as are the grants and the writes.
 */
export function createActivationAdminHandler(options: {
  readonly origin: string;
  readonly staffSessionId: string;
  readonly enrollment: ActivationAdminEnrollment;
  readonly pool: TenantPool;
  /** Folder of the built web app; the matrix page is `activation-admin.html` in it. */
  readonly webRoot: string;
}): (request: Request) => Promise<Response> {
  const { enrollment } = options;
  if (!isActivationAdminEnrollment(enrollment, options.staffSessionId))
    throw new Error('Invalid activation administrator enrollment.');
  const host = createSyntheticActivationHost(options.pool, {
    admin: enrollment.admin,
    ordinaryStaff: { sessionId: options.staffSessionId, ...enrollment.ordinaryStaff },
    catalog: enrollment.catalog,
    suggested: enrollment.suggested,
    rollbackRef: enrollment.rollbackRef,
  });
  return createSyntheticActivationHttp({
    origin: options.origin,
    sessionId: enrollment.admin.sessionId,
    adminCookie: enrollment.cookie,
    adminCsrf: enrollment.csrf,
    port: host.console,
    auditTrail: (sessionId) => host.auditTrail(sessionId),
    consolePage: () =>
      readFile(resolve(options.webRoot, 'activation-admin.html'), 'utf8').catch(() => null),
  });
}
