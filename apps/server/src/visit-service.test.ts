import { describe, expect, it } from 'vitest';

import { canonicalRoleTemplateSeedsV1 } from '../../../modules/identity/src/pdp.js';
import type { Queryable } from '../../../modules/events/src/store.js';
import type { AuthSession } from '../../../modules/identity/src/authn.js';
import { createVisitHttp } from './visit-http.js';
import { createVisitService, visitAccess } from './visit-service.js';

const role = (roleKey: string) =>
  canonicalRoleTemplateSeedsV1.filter((template) => template.roleKey === roleKey);

describe('visitAccess', () => {
  it('lets the physician read, write and sign', () => {
    expect(visitAccess(role('physician-app'))).toEqual({ read: true, write: true, sign: true });
  });
  it('lets a nurse draft but not sign', () => {
    expect(visitAccess(role('ma-nurse'))).toEqual({ read: true, write: true, sign: false });
  });
  it('gives front desk, and a person with no role, nothing', () => {
    const nothing = { read: false, write: false, sign: false };
    expect(visitAccess(role('front-desk'))).toEqual(nothing);
    expect(visitAccess([])).toEqual(nothing);
  });
});

describe('visit door', () => {
  it('refuses a member connection with a 403 and an audit row, before any visit or patient read', async () => {
    const statements: string[] = [];
    const exec: Queryable = {
      query: (sql) => {
        statements.push(sql);
        return Promise.resolve({ rows: [] });
      },
    };
    const handle = createVisitHttp(
      createVisitService({
        transaction: (_tenantId, operation) => operation(exec),
        now: () => '2026-12-05T12:00:00Z',
      }),
    );
    const session = { tenantId: 'northwind-synthetic', personId: 'np-alex-rivera' } as AuthSession;
    const response = await handle(new Request('http://127.0.0.1:20032/api/visit'), {
      role: 'member',
      session,
    });
    expect(response.status).toBe(403);
    expect(statements.some((sql) => sql.includes('audit_event'))).toBe(true);
    expect(statements.some((sql) => sql.includes('identity.'))).toBe(false);
  });
});
