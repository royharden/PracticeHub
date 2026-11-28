import { describe, expect, it } from 'vitest';

import { createMemberIntakeHandler } from './portal-intake-member-host.js';
import { harness } from './portal-intake-synthetic-http.fixture.js';
import { parseStaffMainConfig } from './staff-main.js';

const restricted = {
  current_role: 'practicehub_app',
  login_role: 'practicehub_app',
  row_security: 'on',
  current_super: false,
  current_bypass: false,
  current_create_role: false,
  current_create_db: false,
  current_replication: false,
  login_super: false,
  login_bypass: false,
  login_create_role: false,
  login_create_db: false,
  login_replication: false,
};

const binding = 'member-binding-0123456789abcdef0123456789';

/** A pool over the fixture's modeled database, recording the statements each request sends. */
function setup(grantState = 'simulated') {
  const modeled = harness('en');
  const statements: string[] = [];
  const pool = {
    async connect() {
      return {
        release() {},
        async query(text: string, params?: readonly unknown[]) {
          statements.push(text);
          if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(text) || text.startsWith('SET LOCAL'))
            return { rows: [] };
          if (text.includes('session_user')) return { rows: [restricted] };
          if (text.includes('platform_core.capability_grant')) {
            expect(params).toEqual(['northwind-synthetic']);
            return {
              rows: modeled.seededGrants.map((grant) => ({
                tenant_id: grant.tenantId,
                capability_id: grant.capabilityId,
                scope: grant.scope,
                state: grant.capabilityId === 'portal.intake' ? grantState : grant.state,
                since_event_id: grant.sinceEventId,
                evidence_refs: grant.evidenceRefs,
                rollback_ref: grant.rollbackRef,
                synthetic: grant.synthetic,
              })),
            };
          }
          return modeled.query(text, params);
        },
      };
    },
  };
  const handle = createMemberIntakeHandler({
    origin: modeled.origin,
    tenantId: 'northwind-synthetic',
    member: { sessionId: 'session-member', binding, patientState: 'NV' },
    pool,
    now: () => '2026-09-12T10:00:00Z',
  });
  const get = (cookie = 'ph_member=' + binding) =>
    handle(
      new Request(
        modeled.origin + '/member/intake?intake=intake-command-001&patient=' + modeled.patient,
        { headers: { cookie } },
      ),
    );
  return { modeled, statements, get };
}

describe('member intake over the tenant pool', () => {
  it('serves the proxy page from database rows inside one tenant transaction', async () => {
    const { modeled, statements, get } = setup();
    const response = await get();
    expect(response.status).toBe(200);
    const html = await response.text();
    // The default presentation is the source language, left to right.
    expect(html).toContain('lang="en" dir="ltr"');
    expect(html).toContain('<li>location</li><li>service interest</li>');
    expect(html).not.toContain('<li>health goal</li>');
    const bound = statements.findIndex((text) => text.startsWith('SET LOCAL'));
    const session = statements.findIndex((text) => text.includes('FROM identity.auth_session'));
    const grants = statements.findIndex((text) => text.includes('capability_grant'));
    expect(statements[0]).toBe('BEGIN');
    expect(bound).toBeGreaterThan(0);
    expect(session).toBeGreaterThan(bound);
    expect(grants).toBeGreaterThan(session);
    expect(statements.at(-1)).toBe('COMMIT');
    expect(modeled.audits.length).toBeGreaterThan(0);
  });

  // what_bug_this_catches: a wrong or staff cookie reaching the database as the member session.
  it('refuses any other cookie before a connection is taken', async () => {
    const { statements, get } = setup();
    for (const cookie of [
      'ph_member=' + binding.slice(0, -1) + 'x',
      'ph_member=synthetic-member-binding',
      'ph_staff=' + binding,
    ]) {
      expect((await get(cookie)).status).toBe(401);
    }
    expect(statements).toEqual([]);
  });

  // what_bug_this_catches: a valid cookie outliving its database session row.
  it('refuses a valid cookie whose session row is no longer an active portal session', async () => {
    for (const change of [{ status: 'revoked' }, { principal: 'staff' }, { synthetic: false }]) {
      const { modeled, get } = setup();
      Object.assign(modeled.row, change);
      expect((await get()).status).toBe(401);
    }
  });

  // what_bug_this_catches: the page rendering from a constant grant instead of the stored one.
  it('refuses the page when the stored portal.intake grant is still scaffolded', async () => {
    const { get } = setup('scaffolded');
    expect((await get()).status).toBe(403);
  });
});

describe('member enrollment in the staff configuration', () => {
  const base = {
    port: 20189,
    sessionId: 'nsn-staff-journey-abc',
    tenantId: 'northwind-synthetic',
    subjectPersonId: 'np-alex-rivera',
    subjectEndpointId: 'nce-alex-portal-email',
    webRoot: 'dist',
    database: {
      host: '127.0.0.1',
      port: 20180,
      database: 'practicehub',
      user: 'practicehub_app',
      password: 'synthetic',
    },
    objectStore: { synthetic: true },
  };
  const member = { sessionId: 'nsn-member-journey-abc', binding, patientState: 'NV' };

  it('is optional and accepted when well formed', () => {
    expect(parseStaffMainConfig(JSON.stringify(base)).member).toBeUndefined();
    expect(parseStaffMainConfig(JSON.stringify({ ...base, member })).member).toEqual(member);
  });

  it('refuses a malformed enrollment or one that reuses the staff session', () => {
    for (const bad of [
      { ...member, binding: 'short' },
      { ...member, binding: binding + '.' },
      { ...member, patientState: 'Nevada' },
      { ...member, sessionId: base.sessionId },
      { sessionId: member.sessionId, binding },
      'member',
      null,
    ]) {
      expect(() => parseStaffMainConfig(JSON.stringify({ ...base, member: bad }))).toThrow(
        'Invalid member enrollment',
      );
    }
  });
});
