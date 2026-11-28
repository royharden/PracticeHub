import { createHash, timingSafeEqual } from 'node:crypto';

import {
  createTenantTransactionRunner,
  type TenantPool,
} from '../../../packages/platform/src/tenant-transaction.js';
import { isMemberEnrollment, type MemberEnrollment } from './portal-intake-member-enrollment.js';
import { createSyntheticPortalIntakeHttp } from './portal-intake-synthetic-http.js';
import { loadSyntheticPresentation } from './portal-intake-synthetic-presentation.js';

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/**
 * The member handler over the real pool. The cookie only selects the enrolled session; whether
 * that session is active, a portal session and synthetic is decided from its database row inside
 * the tenant transaction, as are the intake, the consent, the proxy authority and the audit.
 */
export function createMemberIntakeHandler(options: {
  readonly origin: string;
  readonly tenantId: string;
  readonly member: MemberEnrollment;
  readonly pool: TenantPool;
  readonly now: () => string;
}): (request: Request) => Promise<Response> {
  if (!isMemberEnrollment(options.member)) throw new Error('Invalid member enrollment.');
  const runner = createTenantTransactionRunner(options.pool);
  const expected = digest(options.member.binding);
  return createSyntheticPortalIntakeHttp({
    origin: options.origin,
    now: options.now,
    authenticateMember: async (cookie) =>
      timingSafeEqual(digest(cookie), expected)
        ? { tenantId: options.tenantId, sessionId: options.member.sessionId }
        : null,
    transaction: (tenantId, operation) => runner.transaction(tenantId, operation),
    loadPresentation: (exec, submission) =>
      loadSyntheticPresentation(exec, submission, options.member.patientState),
  });
}
