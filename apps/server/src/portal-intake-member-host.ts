import { createHash, timingSafeEqual } from 'node:crypto';

import {
  createTenantTransactionRunner,
  type TenantPool,
} from '../../../packages/platform/src/tenant-transaction.js';
import { isMemberEnrollment, type MemberEnrollment } from './portal-intake-member-enrollment.js';
import { createMemberPortalHttp } from './portal-intake-member-portal.js';
import {
  loadRootGrants,
  loadSyntheticPresentation,
} from './portal-intake-synthetic-presentation.js';

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/**
 * The member handler over the real pool. The cookie only selects the enrolled session; whether
 * that session is active, a portal session and synthetic is decided from its database row inside
 * the tenant transaction, as are the intake, the consent, the proxy authority and the audit.
 * A member's new intake goes to the work queue of the person behind `frontDeskSessionId` (the
 * front desk's staff session); without one, sending an intake answers 503 and saves nothing.
 */
export function createMemberIntakeHandler(options: {
  readonly origin: string;
  readonly tenantId: string;
  readonly member: MemberEnrollment;
  readonly pool: TenantPool;
  readonly now: () => string;
  readonly frontDeskSessionId?: string;
}): (request: Request) => Promise<Response> {
  if (!isMemberEnrollment(options.member)) throw new Error('Invalid member enrollment.');
  const runner = createTenantTransactionRunner(options.pool);
  const expected = digest(options.member.binding);
  return createMemberPortalHttp({
    origin: options.origin,
    now: options.now,
    authenticateMember: async (cookie) =>
      timingSafeEqual(digest(cookie), expected)
        ? { tenantId: options.tenantId, sessionId: options.member.sessionId }
        : null,
    transaction: (tenantId, operation) => runner.transaction(tenantId, operation),
    loadPresentation: (exec, submission) =>
      loadSyntheticPresentation(exec, submission, options.member.patientState),
    enrolledCookie: () => options.member.binding,
    loadGrants: loadRootGrants,
    frontDeskOwner: async (exec, tenantId) => {
      if (!options.frontDeskSessionId) return null;
      const { rows } = await exec.query(
        `SELECT person_id FROM identity.auth_session
          WHERE tenant_id=$1 AND session_id=$2 AND principal='staff' AND synthetic=true`,
        [tenantId, options.frontDeskSessionId],
      );
      return typeof rows[0]?.['person_id'] === 'string' ? rows[0]['person_id'] : null;
    },
  });
}
