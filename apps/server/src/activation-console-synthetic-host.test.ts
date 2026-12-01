import { expect, it } from 'vitest';
import type { TenantPoolClient } from '../../../packages/platform/src/tenant-transaction.js';
import {
  createSyntheticActivationHost,
  type SyntheticActivationEnrollment,
} from './activation-console-synthetic-host.js';
import {
  adminTransitionPath,
  createSyntheticActivationHttp,
} from './activation-console-synthetic-http.js';

const tenantId = 'northwind-synthetic';
const at = '2026-11-20T10:00:00.000Z';
const target = {
  tenantId,
  capabilityId: 'documents.intake',
  targetState: 'simulated',
  scope: {},
} as const;
const dto = {
  tenantId,
  moduleId: target.capabilityId,
  targetState: target.targetState,
  approvalIds: ['approval'],
  evidenceIds: ['receipt'],
};
const enrollment: SyntheticActivationEnrollment = {
  admin: { sessionId: 'admin-session', accountId: 'admin-account', personId: 'synthetic-admin' },
  ordinaryStaff: {
    sessionId: 'staff-session',
    accountId: 'staff-account',
    personId: 'synthetic-staff',
  },
  catalog: [
    {
      ...target,
      id: 'approval',
      validity: 'valid',
      payload: {
        kind: 'approval',
        approval: { role: 'architecture', approverRef: 'synthetic-reviewer' },
      },
    },
    {
      ...target,
      id: 'receipt',
      validity: 'valid',
      payload: { kind: 'evidence', evidenceRef: 'synthetic:receipt' },
    },
  ],
  suggested: { approvalIds: ['approval'], evidenceIds: ['receipt'] },
  rollbackRef: 'synthetic:rollback',
};

// Script only the driver responses. The production role guard, session loader,
// proof resolver, command, writer and snapshot builder all run in this suite.
function fixture() {
  const calls: string[] = [];
  // Audit inserts of the open transaction; only a COMMIT keeps them.
  const audits: unknown[][] = [];
  let committedAudits = 0;
  const faults = { privileged: false, revoked: false, uncertain: false };
  let grantState = 'scaffolded',
    nextState = grantState;
  let discarded = false;
  const client: TenantPoolClient = {
    release(error) {
      discarded = !!error;
    },
    async query(sql, params = []) {
      calls.push(sql);
      if (sql === 'BEGIN') audits.length = committedAudits;
      if (sql === 'COMMIT' && !faults.uncertain) committedAudits = audits.length;
      if (sql === 'BEGIN') {
        nextState = grantState;
        return { rows: [] };
      }
      if (sql === 'COMMIT') {
        if (faults.uncertain) throw new Error('lost commit reply');
        grantState = nextState;
        return { rows: [] };
      }
      if (sql === 'ROLLBACK' || sql.startsWith('SET LOCAL')) return { rows: [] };
      if (sql.includes('pg_catalog.pg_roles'))
        return {
          rows: [
            {
              current_role: 'practicehub_app',
              login_role: 'practicehub_app',
              current_super: faults.privileged,
              login_super: false,
              current_bypass: false,
              login_bypass: false,
              current_create_role: false,
              login_create_role: false,
              current_create_db: false,
              login_create_db: false,
              current_replication: false,
              login_replication: false,
              row_security: 'on',
            },
          ],
        };
      if (sql.includes('FOR UPDATE OF s')) {
        expect(params).toEqual([tenantId, 'admin-session', 'synthetic-admin', 'admin-account']);
        return { rows: [{ session_id: 'admin-session' }] };
      }
      if (sql.includes('device_status'))
        return {
          rows: [
            {
              tenant_id: tenantId,
              session_id: 'admin-session',
              person_id: 'synthetic-admin',
              principal: 'staff',
              staff_account_id: 'admin-account',
              device_id: 'admin-device',
              assurance: 'aal2',
              status: faults.revoked ? 'revoked' : 'active',
              created_at: at,
              last_activity_at: at,
              step_up_at: null,
              synthetic: true,
              device_status: 'active',
              device_person_id: 'synthetic-admin',
              staff_status: 'active',
              staff_person_id: 'synthetic-admin',
            },
          ],
        };
      if (sql.includes('UPDATE identity.auth_session')) return { rows: [], rowCount: 1 };
      if (sql.includes('FROM platform_core.capability_grant'))
        return {
          rows: [
            ['documents.intake', grantState],
            ['platform.capability-registry', 'simulated'],
          ].map(([capabilityId, state]) => ({
            tenantId,
            capabilityId,
            state,
            scope: {},
            sinceEventId:
              capabilityId === 'documents.intake'
                ? 'synthetic-cap-evt-0019'
                : 'synthetic-cap-evt-0002',
            rollbackRef: 'rollback',
            evidenceRefs: [],
            synthetic: true,
          })),
        };
      if (sql.includes('INSERT INTO platform_core.capability_event'))
        return { rows: [], rowCount: 1 };
      if (sql.includes('FROM audit_evidence.audit_event')) return { rows: [] };
      if (sql.includes('INSERT INTO audit_evidence.audit_event')) {
        audits.push([...params]);
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('UPDATE platform_core.capability_grant')) {
        nextState = String(params[0]);
        return { rows: [], rowCount: 1 };
      }
      throw new Error('Unexpected SQL operation');
    },
  };
  const pool = { connect: async () => client };
  return {
    host: createSyntheticActivationHost(pool, enrollment, () => at),
    calls,
    audits,
    committedAuditCount: () => committedAudits,
    faults,
    discarded: () => discarded,
    pool,
  };
}
it('composes the dedicated active admin with the restricted transaction and refreshes its grant', async () => {
  const { host, calls, audits } = fixture();
  expect(await host.console.requestTransition('admin-session', dto)).toMatchObject({
    status: 'accepted',
  });
  expect(calls.at(-1)).toBe('COMMIT');
  // what_bug_this_catches: a committed transition with no audit row, or one stamped with a
  // millisecond instant the audit store refuses.
  expect(audits).toHaveLength(1);
  expect(audits[0]?.slice(2, 6)).toEqual([
    'capability-transition',
    'capability-transition-recorded',
    'synthetic-admin',
    '2026-11-20T10:00:00Z',
  ]);
  expect(audits[0]?.[1]).toBe('capability-transition-' + String(audits[0]?.[10]));
  const matrix = await host.console.loadSnapshot('admin-session', tenantId);
  expect(matrix.modules.find((m) => m.moduleId === target.capabilityId)?.currentState).toBe(
    'simulated',
  );
  expect(calls.filter((q) => q === 'BEGIN')).toHaveLength(2);
});
it('audits a repeated transition and rejects a wrong CSRF value before any SQL', async () => {
  const { host, calls, audits, committedAuditCount } = fixture();
  const origin = 'http://127.0.0.1:20999';
  const adminCookie = 'a'.repeat(64);
  const adminCsrf = 'b'.repeat(64);
  const handle = createSyntheticActivationHttp({
    origin,
    sessionId: enrollment.admin.sessionId,
    adminCookie,
    adminCsrf,
    port: host.console,
  });
  const post = (csrf = adminCsrf) =>
    handle(
      new Request(origin + adminTransitionPath, {
        method: 'POST',
        headers: {
          origin,
          cookie: 'ph_activation_admin=' + adminCookie,
          'content-type': 'application/json',
          'x-activation-admin-csrf': csrf,
        },
        body: JSON.stringify(dto),
      }),
    );

  const accepted = await post();
  expect(accepted.status).toBe(200);
  expect(await accepted.json()).toEqual({ status: 'accepted', reasons: [] });
  expect(committedAuditCount()).toBe(1);
  const firstAudit = structuredClone(audits[0]);
  const beforeRetry = calls.length;

  const repeat = await post();
  expect(repeat.status).toBe(403);
  expect(await repeat.json()).toEqual({ status: 'refused', reasons: ['illegal-transition'] });
  const retrySql = calls.slice(beforeRetry);
  const auditInsert = 'INSERT INTO audit_evidence.audit_event';
  expect(
    retrySql.filter((q) => q === 'BEGIN' || q === 'COMMIT' || q.includes(auditInsert)),
  ).toEqual(['BEGIN', expect.stringContaining(auditInsert), 'COMMIT']);
  expect(retrySql.at(-1)).toBe('COMMIT');
  expect(retrySql).not.toContain('ROLLBACK');
  expect(retrySql).not.toContainEqual(
    expect.stringContaining('INSERT INTO platform_core.capability_event'),
  );
  expect(retrySql).not.toContainEqual(
    expect.stringContaining('UPDATE platform_core.capability_grant'),
  );
  expect(committedAuditCount()).toBe(2);
  expect(audits).toHaveLength(2);
  expect(audits[0]).toEqual(firstAudit);
  const denial = audits[1];
  expect(denial?.slice(0, 5)).toEqual([
    tenantId,
    expect.stringMatching(/^activation-refused-[0-9a-f-]{36}$/),
    'authority-decision',
    'capability-transition-refused',
    'synthetic-admin',
  ]);
  expect(denial?.[7]).toBe('deny');
  expect(JSON.parse(String(denial?.[19]))).toEqual({
    capability_id: 'documents.intake',
    grant_state: 'simulated',
    checkpoint: 'activation-console-transition',
    to_state: 'simulated',
    refusal_codes: 'illegal-transition',
  });

  const beforeCsrf = calls.length;
  const csrfRejected = await post('c'.repeat(64));
  expect(csrfRejected.status).toBe(403);
  expect(await csrfRejected.json()).toEqual({ error: 'csrf-refused' });
  expect(calls).toHaveLength(beforeCsrf);
  expect(audits).toHaveLength(2);
  expect(committedAuditCount()).toBe(2);
});
it('rejects shared enrollment, ordinary staff, inactive admins and privileged DB roles', async () => {
  const { host, calls, faults, pool } = fixture();
  expect(() =>
    createSyntheticActivationHost(pool, { ...enrollment, ordinaryStaff: enrollment.admin }),
  ).toThrow('Separate');
  await expect(host.console.requestTransition('staff-session', dto)).rejects.toThrow('Dedicated');
  expect(calls).toHaveLength(0);
  faults.revoked = true;
  await expect(host.console.requestTransition('admin-session', dto)).rejects.toThrow('unavailable');
  faults.privileged = true;
  await expect(host.console.loadSnapshot('admin-session', tenantId)).rejects.toThrow('restricted');
  expect(calls.some((q) => q.includes('INSERT INTO'))).toBe(false);
});
it('rechecks the host-owned proof catalog after the browser preview', async () => {
  const { host, calls, audits } = fixture();
  await host.console.loadSnapshot('admin-session', tenantId);
  await host.revokeProof('approval');
  expect(await host.console.requestTransition('admin-session', dto)).toEqual({
    status: 'refused',
    reasons: ['revoked-proof'],
  });
  expect(calls.some((q) => q.includes('INSERT INTO platform_core'))).toBe(false);
  // The refusal itself is committed as one deny row that names the code, not the proofs.
  expect(calls.at(-1)).toBe('COMMIT');
  expect(audits).toHaveLength(1);
  expect(audits[0]?.slice(2, 5)).toEqual([
    'authority-decision',
    'capability-transition-refused',
    'synthetic-admin',
  ]);
  expect(audits[0]?.[7]).toBe('deny');
  expect(JSON.parse(String(audits[0]?.[19]))).toEqual({
    capability_id: 'documents.intake',
    grant_state: 'scaffolded',
    checkpoint: 'activation-console-transition',
    to_state: 'simulated',
    refusal_codes: 'revoked-proof',
  });
});
it('propagates an uncertain commit and discards the connection', async () => {
  const { host, faults, discarded } = fixture();
  faults.uncertain = true;
  await expect(host.console.requestTransition('admin-session', dto)).rejects.toThrow(
    'lost commit reply',
  );
  expect(discarded()).toBe(true);
});
