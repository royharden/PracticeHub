import {
  createTenantTransactionRunner,
  type TenantPool,
} from '../../../packages/platform/src/tenant-transaction.js';
import { createAuthSessionLoader } from '../../../modules/identity/src/auth-session-store.js';
import { capabilityRegistryV1 } from '../../../modules/platform-core/src/capability-definitions.js';
import type { CapabilityGrant } from '../../../modules/platform-core/src/capability.js';
import type {
  ActivationProofCatalogEntryV1,
  ActivationProofRequestV1,
} from '../../../modules/platform-core/src/activation-console-proof-selection.js';
import {
  createSyntheticActivationConsole,
  type SyntheticAdminTransactions,
} from './activation-console-synthetic.js';
import { readAuditTrail } from './audit-trail.js';

/** Trusted enrollment for ONE synthetic pre-overlay Northwind run. Supplied by the
 * owning host, independently of ordinary staff, never accepted as HTTP input. */
export interface SyntheticActivationEnrollment {
  readonly admin: { sessionId: string; personId: string; accountId: string };
  readonly ordinaryStaff: { sessionId: string; personId: string; accountId: string };
  readonly catalog: readonly ActivationProofCatalogEntryV1[];
  readonly suggested: ActivationProofRequestV1;
  readonly rollbackRef: string;
}

const tenantId = 'northwind-synthetic';
const capabilityId = 'documents.intake';

export function createSyntheticActivationHost(
  pool: TenantPool,
  enrollment: SyntheticActivationEnrollment,
  now: () => string = () => new Date().toISOString(),
) {
  const {
    admin,
    ordinaryStaff,
    suggested,
    rollbackRef,
    catalog: initialCatalog,
  } = structuredClone(enrollment);
  for (const key of ['sessionId', 'personId', 'accountId'] as const) {
    if (!admin[key] || !ordinaryStaff[key] || admin[key] === ordinaryStaff[key])
      throw new Error('Separate enrolled activation administrator required.');
  }
  const catalog = [...initialCatalog];
  const runner = createTenantTransactionRunner(pool);
  // This single-host synthetic proof store serializes revocation against the complete
  // database transaction, including COMMIT. No browser method adds or revives proofs.
  let tail = Promise.resolve();
  function serialized<T>(action: () => Promise<T>) {
    const result = tail.then(action);
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
  const transactions: SyntheticAdminTransactions = {
    async run(sessionId, operation) {
      if (sessionId !== admin.sessionId) throw new Error('Dedicated admin session required.');
      return serialized(() =>
        runner.transaction(tenantId, async (tx) => {
          // Pin the active synthetic device/account/session while the session loader
          // verifies identity, assurance and expiry and advances last activity.
          const live = await tx.query(
            `SELECT s.session_id FROM identity.auth_session s
          JOIN identity.auth_device d ON d.tenant_id=s.tenant_id AND d.device_id=s.device_id AND d.person_id=s.person_id
          JOIN identity.staff_account a ON a.tenant_id=s.tenant_id AND a.staff_account_id=s.staff_account_id AND a.person_id=s.person_id
          WHERE s.tenant_id=$1 AND s.session_id=$2 AND s.person_id=$3 AND a.staff_account_id=$4
            AND s.synthetic AND d.synthetic AND a.synthetic
            AND s.status='active' AND d.status='active' AND a.status='active'
          FOR UPDATE OF s FOR SHARE OF d,a`,
            [tenantId, sessionId, admin.personId, admin.accountId],
          );
          if (live.rows.length !== 1) throw new Error('Synthetic administrator unavailable.');
          const load = createAuthSessionLoader({
            tenantForSession: () => tenantId,
            now,
            transaction: (_tenant, read) => read(tx),
          });
          const session = await load(sessionId);
          if (
            !session ||
            !session.synthetic ||
            session.principal !== 'staff' ||
            session.assurance !== 'aal2' ||
            session.personId !== admin.personId ||
            session.staffAccountId !== admin.accountId
          )
            throw new Error('Synthetic administrator unavailable.');
          // Only root grants apply to this fixed root-scope transition. Hold their
          // versions stable through the decision and event/projection writes.
          const result = await tx.query(
            `SELECT tenant_id AS "tenantId", capability_id AS "capabilityId",
          scope, state, since_event_id AS "sinceEventId", evidence_refs AS "evidenceRefs",
          rollback_ref AS "rollbackRef", synthetic FROM platform_core.capability_grant
          WHERE tenant_id=$1 AND scope_key='(root)' AND scope='{}'::jsonb ORDER BY capability_id,scope_key FOR UPDATE`,
            [tenantId],
          );
          const grants = result.rows as unknown as CapabilityGrant[];
          return operation(
            {
              role: 'synthetic-activation-admin',
              registry: capabilityRegistryV1,
              grants,
              context: { tenantId, scope: {} },
              bound: {
                tenantId,
                scope: {},
                capabilityId,
                targetState: 'simulated',
                initiatorRef: session.personId,
              },
              requested: suggested,
              catalog,
              metadata: { rollbackRef },
            },
            tx,
          );
        }),
      );
    },
  };
  const activationConsole = createSyntheticActivationConsole(
    transactions,
    // The audit store takes whole-second UTC instants.
    () => new Date(Math.floor(Date.parse(now()) / 1000) * 1000).toISOString().replace('.000Z', 'Z'),
  );
  return {
    console: activationConsole,
    /** The tenant's audit rows, read only after the same administrator checks as the console. */
    auditTrail(sessionId: string) {
      return transactions.run(sessionId, (_binding, tx) => readAuditTrail(tx, tenantId));
    },
    revokeProof(id: string) {
      return serialized(async () => {
        const entry = catalog.find((entry) => entry.id === id);
        if (!entry) throw new Error('Unknown synthetic proof.');
        catalog[catalog.indexOf(entry)] = { ...entry, validity: 'revoked' };
      });
    },
  };
}
