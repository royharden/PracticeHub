import { randomUUID } from 'node:crypto';

import { appendAuditRecord } from '../../../modules/events/src/store.js';
import {
  createTenantTransactionRunner,
  type TenantTransactionRunner,
} from '../../../packages/platform/src/tenant-transaction.js';
import { readAuditTrail } from './audit-trail.js';
import {
  featureError,
  featureJson,
  type FeatureContext,
  type FeatureHandler,
} from './feature-mounts.js';

/** The one address of the audit page's data. The page itself is the shell's `/audit`. */
export const auditLogEntriesPath = '/api/audit-log/entries';

/**
 * The administrator's audit page data. The shell has already refused a caller with no active
 * connection. Here only a caller connected as the administrator reads the tenant's audit rows;
 * anyone else is refused, and the refusal is itself recorded. Rows are read on the caller's own
 * tenant transaction, so row-level security keeps a second practice's rows out.
 */
export function createAuditLogHandler(
  context: FeatureContext,
  transaction: TenantTransactionRunner['transaction'] = createTenantTransactionRunner(context.pool)
    .transaction,
): FeatureHandler {
  return async (request, connection) => {
    const url = new URL(request.url);
    if (url.pathname !== auditLogEntriesPath || url.search !== '')
      return featureError('not-found', 404, 'Route unavailable.');
    if (request.method !== 'GET') return featureError('method-refused', 405, 'Method unavailable.');
    const { tenantId, personId } = connection.session;
    if (connection.role !== 'administrator') {
      await transaction(tenantId, async (exec) => {
        const grant = await exec.query(
          `SELECT state FROM platform_core.capability_grant
            WHERE tenant_id = $1 AND capability_id = 'platform.audit-store' AND scope_key = '(root)'`,
          [tenantId],
        );
        const state = grant.rows[0]?.['state'];
        await appendAuditRecord(exec, {
          auditId: 'audit-log-refused-' + randomUUID(),
          tenantId,
          stream: 'authority-decision',
          action: 'audit-log-refused',
          actorRef: personId,
          decision: 'deny',
          detail: {
            capability_id: 'platform.audit-store',
            grant_state: typeof state === 'string' ? state : 'disabled',
            checkpoint: 'audit-log-read',
            role: connection.role,
          },
          occurredAt: context.now(),
          synthetic: true,
        });
      });
      return featureError('refused', 403, 'The audit page is for the administrator.');
    }
    return featureJson({
      entries: await transaction(tenantId, (exec) => readAuditTrail(exec, tenantId)),
    });
  };
}
