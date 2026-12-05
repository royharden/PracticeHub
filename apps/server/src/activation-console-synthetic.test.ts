import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, expect, it } from 'vitest';
import { capabilityRegistryV1 } from '../../../modules/platform-core/src/capability-definitions.js';
import type { CapabilityGrant } from '../../../modules/platform-core/src/capability.js';
import {
  createSyntheticActivationConsole,
  type SyntheticAdminBinding,
  type SyntheticAdminTransactions,
} from './activation-console-synthetic.js';

const tenantId = 'northwind-synthetic';
const moduleId = 'documents.intake';
const targetState = 'simulated';
const dto = {
  tenantId,
  moduleId,
  targetState,
  approvalIds: ['approval'],
  evidenceIds: ['receipt'],
};
let db: DatabaseSync;
// Audit rows as the store's INSERT parameters. Rows of an open transaction are dropped on rollback.
let audits: unknown[][];
afterEach(() => db.close());

// Exercise the writer and rollback with a disposable SQLite transaction. PostgreSQL
// jsonb casts are the only SQL adaptation; the live role/RLS is a separate check.
function fixture() {
  db = new DatabaseSync(':memory:');
  audits = [];
  db.exec(`ATTACH ':memory:' AS platform_core;
    CREATE TABLE platform_core.capability_event(event_id TEXT PRIMARY KEY, tenant_id, capability_id, scope, scope_key,
      from_state,to_state,initiator_ref,approvals,evidence_refs,rollback_ref,review_ref,target_capability_id,reason,synthetic);
    CREATE TABLE platform_core.capability_grant(tenant_id, capability_id, scope, scope_key, state,
      since_event_id TEXT REFERENCES capability_event(event_id), evidence_refs, rollback_ref, synthetic,
      PRIMARY KEY(tenant_id, capability_id, scope_key), CHECK(since_event_id IS NOT NULL OR state='disabled'));
    -- Selected seed 005 rows before the staff-only activation overlay.
    INSERT INTO platform_core.capability_event VALUES
      ('synthetic-cap-evt-0001', 'northwind-synthetic', 'platform.capability-registry', '{}', '(root)', 'disabled', 'scaffolded', 'synthetic-platform-bootstrap', '[{"approverRef":"synthetic-architecture-owner","role":"architecture"}]', '["synthetic-gate:wp-012-registry-scaffold"]', 'registry-event-replay', NULL, NULL, 'synthetic bootstrap chain', true),
      ('synthetic-cap-evt-0002', 'northwind-synthetic', 'platform.capability-registry', '{}', '(root)', 'scaffolded', 'simulated', 'synthetic-platform-bootstrap', '[{"approverRef":"synthetic-architecture-owner","role":"architecture"}]', '["synthetic-gate:wp-012-registry-simulated"]', 'registry-event-replay', NULL, NULL, 'synthetic bootstrap chain', true),
      ('synthetic-cap-evt-0019', 'northwind-synthetic', 'documents.intake', '{}', '(root)', 'disabled', 'scaffolded', 'synthetic-platform-bootstrap', '[{"approverRef":"synthetic-architecture-owner","role":"architecture"}]', '["synthetic-gate:wp-024-documents-scaffold"]', 'registry-event-replay', NULL, NULL, 'synthetic bootstrap chain', true);
    INSERT INTO platform_core.capability_grant VALUES
      ('northwind-synthetic', 'documents.intake', '{}', '(root)', 'scaffolded', 'synthetic-cap-evt-0019', '["synthetic-gate:wp-024-documents-scaffold"]', 'registry-event-replay', true),
      ('northwind-synthetic', 'platform.capability-registry', '{}', '(root)', 'simulated', 'synthetic-cap-evt-0002', '["synthetic-gate:wp-012-registry-simulated"]', 'registry-event-replay', true),
      ('other-synthetic','documents.intake','{}','(root)','disabled',NULL,'[]','rollback',true);`);
  const target = { tenantId, capabilityId: moduleId, targetState, scope: {} } as const;
  const proof = {
    ...target,
    id: 'approval',
    validity: 'valid' as 'valid' | 'revoked',
    payload: {
      kind: 'approval' as const,
      approval: { approverRef: 'synthetic-reviewer', role: 'architecture' },
    },
  };
  const transactions: SyntheticAdminTransactions = {
    async run(session, operation) {
      if (session !== 'admin') throw new Error('Separate admin session required.');
      db.exec('BEGIN');
      const auditsBefore = audits.length;
      try {
        const grants = db
          .prepare('SELECT * FROM platform_core.capability_grant WHERE tenant_id=?')
          .all(tenantId)
          .map(
            (row) =>
              ({
                tenantId,
                capabilityId: row.capability_id,
                state: row.state,
                scope: JSON.parse(String(row.scope)),
                sinceEventId: row.since_event_id,
                evidenceRefs: JSON.parse(String(row.evidence_refs)),
                rollbackRef: row.rollback_ref,
                synthetic: true,
              }) as CapabilityGrant,
          );
        const binding: SyntheticAdminBinding = {
          role: 'synthetic-activation-admin',
          registry: capabilityRegistryV1,
          grants,
          context: { tenantId, scope: {} },
          bound: { ...target, initiatorRef: 'synthetic-admin' },
          requested: { approvalIds: ['approval'], evidenceIds: ['receipt'] },
          catalog: [
            proof,
            {
              ...target,
              id: 'receipt',
              validity: 'valid',
              payload: { kind: 'evidence', evidenceRef: 'synthetic:receipt' },
            },
          ],
          metadata: { rollbackRef: 'synthetic:rollback' },
        };
        const result = await operation(binding, {
          async query(sql, values = []) {
            // The audit store's two statements are answered here; its table is PostgreSQL-only.
            if (sql.includes('FROM audit_evidence.audit_event')) {
              const last = audits.at(-1);
              return { rows: last ? [{ chain_seq: last[22], entry_hash: last[24] }] : [] };
            }
            if (sql.includes('INSERT INTO audit_evidence.audit_event')) {
              audits.push([...values]);
              return { rows: [], rowCount: 1 };
            }
            const params = Object.fromEntries(values.map((v, i) => [`$${i + 1}`, v])) as Record<
              string,
              SQLInputValue
            >;
            const { changes } = db.prepare(sql.replaceAll('::jsonb', '')).run(params);
            return { rows: [], rowCount: Number(changes) };
          },
        });
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        audits.length = auditsBefore;
        throw error;
      }
    },
  };
  return {
    service: createSyntheticActivationConsole(transactions, () => '2026-11-20T10:00:00Z'),
    proof,
  };
}

it('records the selected proofs and refreshes the same scoped grant after commit', async () => {
  const { service } = fixture();
  const read = async () =>
    (await service.loadSnapshot('admin', tenantId)).modules.find((m) => m.moduleId === moduleId);
  expect(await read()).toMatchObject({
    currentState: 'scaffolded',
    allowedTransitions: [{ targetState, permitted: true }],
  });
  expect(await service.requestTransition('admin', dto)).toMatchObject({ status: 'accepted' });
  const event = db
    .prepare("SELECT * FROM platform_core.capability_event WHERE initiator_ref='synthetic-admin'")
    .get();
  expect(event).toMatchObject({
    tenant_id: tenantId,
    capability_id: moduleId,
    scope: '{}',
    from_state: 'scaffolded',
    to_state: 'simulated',
    initiator_ref: 'synthetic-admin',
    approvals: JSON.stringify([{ approverRef: 'synthetic-reviewer', role: 'architecture' }]),
    evidence_refs: '["synthetic:receipt"]',
  });
  expect(
    db
      .prepare(
        'SELECT since_event_id FROM platform_core.capability_grant WHERE tenant_id=? AND capability_id=?',
      )
      .get(tenantId, moduleId)?.since_event_id,
  ).toBe(event?.event_id);
  // what_bug_this_catches: a committed transition that the audit log does not know about.
  expect(audits).toHaveLength(1);
  expect(audits[0]?.slice(0, 6)).toEqual([
    tenantId,
    'capability-transition-' + String(event?.event_id),
    'capability-transition',
    'capability-transition-recorded',
    'synthetic-admin',
    '2026-11-20T10:00:00Z',
  ]);
  expect(audits[0]?.[10]).toBe(event?.event_id);
  expect(JSON.parse(String(audits[0]?.[19]))).toEqual({
    capability_id: moduleId,
    from_state: 'scaffolded',
    to_state: 'simulated',
  });
  expect(await read()).toMatchObject({ currentState: 'simulated' });
  expect(await service.requestTransition('admin', dto)).toMatchObject({ status: 'refused' });
  // The second, stale attempt is refused and adds one deny row chained after the first row.
  expect(audits).toHaveLength(2);
  expect(audits[1]?.slice(2, 4)).toEqual(['authority-decision', 'capability-transition-refused']);
  expect(audits[1]?.[22]).toBe(2);
  expect(audits[1]?.[23]).toBe(audits[0]?.[24]);
  expect(
    db
      .prepare("SELECT * FROM platform_core.capability_event WHERE initiator_ref='synthetic-admin'")
      .all(),
  ).toHaveLength(1);
  expect(
    db
      .prepare("SELECT state FROM platform_core.capability_grant WHERE tenant_id='other-synthetic'")
      .get()?.state,
  ).toBe('disabled');
});

it('refuses a selected approval revoked after preview and leaves the grant unchanged', async () => {
  const { service, proof } = fixture();
  await service.loadSnapshot('admin', tenantId);
  proof.validity = 'revoked';
  expect(await service.requestTransition('admin', dto)).toEqual({
    status: 'refused',
    reasons: ['revoked-proof'],
  });
  // what_bug_this_catches: a refused activation attempt that leaves no trace.
  expect(audits).toHaveLength(1);
  expect(audits[0]?.[2]).toBe('authority-decision');
  expect(audits[0]?.[7]).toBe('deny');
  expect(JSON.parse(String(audits[0]?.[19]))).toMatchObject({
    capability_id: moduleId,
    grant_state: 'scaffolded',
    refusal_codes: 'revoked-proof',
  });
  expect(JSON.stringify(audits[0])).not.toContain('synthetic-reviewer');
  expect(
    (await service.loadSnapshot('admin', tenantId)).modules.find((m) => m.moduleId === moduleId)
      ?.currentState,
  ).toBe('scaffolded');
  expect(
    db
      .prepare("SELECT * FROM platform_core.capability_event WHERE initiator_ref='synthetic-admin'")
      .all(),
  ).toHaveLength(0);
});

it('requires a separately authenticated administrator and the bound tenant and target', async () => {
  const { service } = fixture();
  await expect(service.requestTransition('staff', dto)).rejects.toThrow('admin');
  await expect(service.loadSnapshot('admin', 'other-synthetic')).rejects.toThrow('binding');
  expect(await service.requestTransition('admin', { ...dto, targetState: 'pilot' })).toMatchObject({
    status: 'refused',
  });
  expect(
    db
      .prepare("SELECT * FROM platform_core.capability_event WHERE initiator_ref='synthetic-admin'")
      .all(),
  ).toHaveLength(0);
});

it('rolls back the inserted event if the scoped projection cannot advance', async () => {
  const { service } = fixture();
  db.exec(
    'CREATE TRIGGER platform_core.block_update BEFORE UPDATE ON capability_grant BEGIN SELECT RAISE(IGNORE); END;',
  );
  await expect(service.requestTransition('admin', dto)).rejects.toThrow('roll back');
  expect(audits).toHaveLength(0);
  expect(
    db
      .prepare("SELECT * FROM platform_core.capability_event WHERE initiator_ref='synthetic-admin'")
      .all(),
  ).toHaveLength(0);
  expect(
    (await service.loadSnapshot('admin', tenantId)).modules.find((m) => m.moduleId === moduleId)
      ?.currentState,
  ).toBe('scaffolded');
});

it('switches the capability off without proofs, refuses a second off, and switches on again', async () => {
  const { service } = fixture();
  const off = { ...dto, targetState: 'scaffolded', approvalIds: [], evidenceIds: [] };
  const read = async () =>
    (await service.loadSnapshot('admin', tenantId)).modules.find((m) => m.moduleId === moduleId);
  const grant = () =>
    db
      .prepare(
        'SELECT state, evidence_refs FROM platform_core.capability_grant WHERE tenant_id=? AND capability_id=?',
      )
      .get(tenantId, moduleId);
  // Off is not offered, and is refused, while the capability is already off.
  expect((await read())?.allowedTransitions.map((t) => t.targetState)).toEqual([targetState]);
  expect(await service.requestTransition('admin', off)).toEqual({
    status: 'refused',
    reasons: ['stale-from-state'],
  });
  expect(await service.requestTransition('admin', dto)).toMatchObject({ status: 'accepted' });
  expect(await read()).toMatchObject({
    currentState: 'simulated',
    allowedTransitions: [
      { targetState: 'scaffolded', permitted: true },
      { targetState, permitted: false },
    ],
  });
  expect(await service.requestTransition('admin', off)).toEqual({
    status: 'accepted',
    reasons: [],
  });
  // The grant keeps the evidence it was switched on with: staff sessions refuse an empty list.
  expect(grant()).toMatchObject({ state: 'scaffolded', evidence_refs: '["synthetic:receipt"]' });
  expect(JSON.parse(String(audits.at(-1)?.[19]))).toEqual({
    capability_id: moduleId,
    from_state: 'simulated',
    to_state: 'scaffolded',
  });
  expect(await service.requestTransition('admin', dto)).toMatchObject({ status: 'accepted' });
  expect(grant()).toMatchObject({ state: 'simulated' });
});
