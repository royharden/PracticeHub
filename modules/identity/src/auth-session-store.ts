/** WP-014: reload server sessions through an already tenant-bound transaction. */
import type { PersonId, TenantId } from '@practicehub/contracts';

import {
  evaluateIdle,
  strictestSessionPolicy,
  type AuthSession,
  type SessionPolicy,
} from './authn.js';

/** Structural SQL port, compatible with the existing module Queryable convention. */
export interface SessionSqlExecutor {
  query(
    text: string,
    params?: readonly unknown[],
  ): Promise<{ rows: Array<Record<string, unknown>>; rowCount?: number | null }>;
}

export interface AuthSessionLoaderOptions {
  transaction<T>(tenantId: string, operation: (exec: SessionSqlExecutor) => Promise<T>): Promise<T>;
  /** Trusted host configuration only; never accept a tenant from the browser. */
  tenantForSession(sessionId: string): string | null | Promise<string | null>;
  now(): string;
  /** Re-resolved on every lookup; an absent policy uses the existing strictest floor. */
  policy?(session: AuthSession): SessionPolicy | Promise<SessionPolicy>;
}

const idPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
function validId(value: unknown): value is string {
  return typeof value === 'string' && idPattern.test(value);
}

function timestamp(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  }
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value)
  ) {
    return null;
  }
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return null;
  const canonical = new Date(time).toISOString();
  // Reject normalized impossible calendar days, while allowing PG millisecond Dates.
  return canonical.slice(0, 19) === value.slice(0, 19) ? canonical : null;
}

const loadSql = `SELECT s.tenant_id, s.session_id, s.person_id, s.principal,
  s.staff_account_id, s.device_id, s.assurance, s.status, s.created_at,
  s.last_activity_at, s.step_up_at, s.synthetic,
  d.status AS device_status, d.person_id AS device_person_id,
  a.status AS staff_status, a.person_id AS staff_person_id
FROM identity.auth_session s
JOIN identity.auth_device d ON d.tenant_id = s.tenant_id AND d.device_id = s.device_id
LEFT JOIN identity.staff_account a ON a.tenant_id = s.tenant_id
  AND a.staff_account_id = s.staff_account_id
WHERE s.tenant_id = $1 AND s.session_id = $2`;

/** Never moves activity backward, and a concurrent revocation matches no row. */
const touchSql = `UPDATE identity.auth_session
SET last_activity_at = GREATEST(last_activity_at, $3::timestamptz)
WHERE tenant_id = $1 AND session_id = $2 AND status = 'active'`;

/** No cache, issuance, tenant discovery or app-layer context construction. */
export function createAuthSessionLoader(options: AuthSessionLoaderOptions) {
  return async (sessionId: string): Promise<AuthSession | null> => {
    if (!validId(sessionId)) return null;
    const tenantId = await options.tenantForSession(sessionId);
    if (!validId(tenantId)) return null;
    return options.transaction(tenantId, async (exec) => {
      const result = await exec.query(loadSql, [tenantId, sessionId]);
      if (result.rows.length !== 1) return null;
      const row = result.rows[0];
      if (
        row === undefined ||
        row.tenant_id !== tenantId ||
        row.session_id !== sessionId ||
        !validId(row.person_id) ||
        !validId(row.device_id) ||
        row.status !== 'active' ||
        row.device_status !== 'active' ||
        row.device_person_id !== row.person_id ||
        typeof row.synthetic !== 'boolean' ||
        (row.principal !== 'staff' && row.principal !== 'portal') ||
        (row.assurance !== 'aal1' && row.assurance !== 'aal2')
      )
        return null;
      if (
        row.principal === 'staff' &&
        (row.assurance !== 'aal2' ||
          !validId(row.staff_account_id) ||
          row.staff_status !== 'active' ||
          row.staff_person_id !== row.person_id)
      )
        return null;
      if (row.principal === 'portal' && row.staff_account_id != null) return null;
      const createdAt = timestamp(row.created_at);
      const lastActivityAt = timestamp(row.last_activity_at);
      const now = timestamp(options.now());
      const stepUpAt = row.step_up_at == null ? undefined : timestamp(row.step_up_at);
      if (
        createdAt === null ||
        lastActivityAt === null ||
        now === null ||
        stepUpAt === null ||
        Date.parse(createdAt) > Date.parse(lastActivityAt) ||
        Date.parse(lastActivityAt) > Date.parse(now) ||
        (stepUpAt !== undefined &&
          (Date.parse(stepUpAt) < Date.parse(createdAt) || Date.parse(stepUpAt) > Date.parse(now)))
      )
        return null;
      const session: AuthSession = {
        sessionId,
        tenantId: tenantId as TenantId,
        personId: row.person_id as PersonId,
        principal: row.principal,
        deviceId: row.device_id,
        assurance: row.assurance,
        status: 'active',
        createdAt,
        lastActivityAt,
        synthetic: row.synthetic,
        ...(row.principal === 'staff' ? { staffAccountId: String(row.staff_account_id) } : {}),
        ...(stepUpAt === undefined ? {} : { stepUpAt }),
      };
      const policy =
        options.policy === undefined
          ? { role: 'session-loader', ...strictestSessionPolicy }
          : await options.policy(session);
      // Malformed policy never grants an unlimited session.
      const effectivePolicy =
        Number.isSafeInteger(policy.idleTimeoutSeconds) && policy.idleTimeoutSeconds > 0
          ? policy
          : { role: 'session-loader', ...strictestSessionPolicy };
      if (evaluateIdle(session, effectivePolicy, now).state === 'locked') return null;
      // Only a live, unexpired session records activity. The returned value stays
      // the pre-request reading, so a caller's own idle floor sees the real gap.
      const touched = await exec.query(touchSql, [tenantId, sessionId, now]);
      return touched.rowCount === 1 ? session : null;
    });
  };
}
