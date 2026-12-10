import { expect, it } from 'vitest';

import { auditLogEntriesPath, createAuditLogHandler } from './audit-log-http.js';
import type { FeatureConnection, FeatureContext } from './feature-mounts.js';

const origin = 'http://127.0.0.1:20031';
const context = { origin, now: () => '2026-12-05T10:00:00Z' } as FeatureContext;
const who = (role: FeatureConnection['role'], personId: string) =>
  ({ role, session: { tenantId: 'northwind-synthetic', personId } }) as FeatureConnection;

function fixture() {
  const inserted: unknown[][] = [];
  const tenants: string[] = [];
  const handler = createAuditLogHandler(context, async (tenantId, operation) => {
    tenants.push(tenantId);
    return operation({
      async query(sql, values = []) {
        if (sql.includes('INSERT INTO audit_evidence.audit_event')) inserted.push([...values]);
        if (sql.includes('LIMIT 500'))
          return {
            rows: [
              {
                audit_id: 'deny-1',
                actor_ref: 'np-morgan-lee',
                action: 'capability-check',
                decision: 'deny',
                subject_ref: null,
                detail: { capability_id: 'documents.intake' },
                occurred_at_iso: '2026-12-05T09:59:00Z',
              },
            ],
          };
        return { rows: [], rowCount: 1 };
      },
    });
  });
  const get = (connection: FeatureConnection) =>
    handler(new Request(origin + auditLogEntriesPath), connection);
  return { get, inserted, tenants };
}

it('gives the administrator the tenant audit rows as who, what, when and outcome', async () => {
  const { get, inserted, tenants } = fixture();
  const answer = await get(who('administrator', 'np-riley-chen'));
  expect(answer.status).toBe(200);
  expect(await answer.json()).toEqual({
    entries: [
      {
        auditId: 'deny-1',
        when: '2026-12-05T09:59:00Z',
        who: 'np-morgan-lee',
        what: 'capability-check',
        about: 'documents.intake',
        patient: null,
        outcome: 'deny',
      },
    ],
  });
  expect(tenants).toEqual(['northwind-synthetic']);
  expect(inserted).toEqual([]);
});

it('refuses ordinary staff, returns no rows and records the refusal', async () => {
  const { get, inserted } = fixture();
  const answer = await get(who('front-desk', 'np-morgan-lee'));
  expect(answer.status).toBe(403);
  expect(JSON.stringify(await answer.json())).not.toContain('deny-1');
  expect(inserted).toHaveLength(1);
  expect(inserted[0]?.slice(2, 5)).toEqual([
    'authority-decision',
    'audit-log-refused',
    'np-morgan-lee',
  ]);
  expect(inserted[0]?.[7]).toBe('deny');
});
