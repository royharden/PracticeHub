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

describe('opening a visit from an appointment', () => {
  it('answers a second concurrent opener with the first visit instead of a failed insert', async () => {
    const firstVisit = {
      tenant_id: 'northwind-synthetic',
      visit_id: 'visit-00000000000000000000000a',
      person_id: 'np-alex-rivera',
      assigned_clinician_ref: 'np-other-clinician',
      appointment_id: 'appt-000000000000000000000001',
      opened_at: '2026-12-05T12:00:00Z',
    };
    let visitReads = 0;
    const statements: string[] = [];
    const exec: Queryable = {
      query: (sql) => {
        statements.push(sql);
        if (sql.includes('identity.role_assignment'))
          return Promise.resolve({
            rows: role('physician-app').map((template) => ({
              role_key: template.roleKey,
              permits: template.permits,
            })),
          });
        // The other opener commits between this caller's first read and its insert.
        if (sql.includes('FROM encounters.visit WHERE'))
          return Promise.resolve({ rows: visitReads++ === 0 ? [] : [firstVisit] });
        if (sql.includes('FROM sched.appointment'))
          return Promise.resolve({ rows: [{ patient_id: 'np-alex-rivera' }] });
        if (sql.includes('INSERT INTO encounters.visit '))
          return Promise.resolve({ rows: [], rowCount: 0 });
        return Promise.resolve({ rows: [] });
      },
    };
    const service = createVisitService({
      transaction: (_tenantId, operation) => operation(exec),
      now: () => '2026-12-05T12:00:00Z',
    });
    const session = {
      tenantId: 'northwind-synthetic',
      personId: 'np-morgan-lee',
      principal: 'staff',
      status: 'active',
      staffAccountId: 'staff-account-1',
      synthetic: true,
    } as AuthSession;
    const view = await service.openFromAppointment(session, {
      appointmentId: 'appt-000000000000000000000001',
    });
    expect(view.visitId).toBe('visit-00000000000000000000000a');
    expect(view.assignedClinicianRef).toBe('np-other-clinician');
    expect(statements.find((sql) => sql.includes('INSERT INTO encounters.visit '))).toContain(
      'ON CONFLICT (tenant_id, appointment_id) WHERE appointment_id IS NOT NULL DO NOTHING',
    );
    // Only the opener whose insert landed records that it opened the visit.
    expect(statements.some((sql) => sql.includes('audit_event'))).toBe(false);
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
