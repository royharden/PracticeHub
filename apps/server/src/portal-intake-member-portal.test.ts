import {
  capabilityRegistryV1,
  foldCapabilityEvents,
  syntheticCapabilitySeedV1,
  type CapabilityGrant,
} from '@practicehub/platform-core';
import { expect, it } from 'vitest';

import { createMemberPortalHttp, parseMemberIntakeForm } from './portal-intake-member-portal.js';

const origin = 'http://127.0.0.1:20400';
const tenant = 'northwind-synthetic';
const at = '2026-12-05T10:00:00Z';
const binding = 'synthetic-member-binding';
const grants: readonly CapabilityGrant[] = [
  ...syntheticCapabilitySeedV1.initialGrants,
  ...foldCapabilityEvents(capabilityRegistryV1, [], syntheticCapabilitySeedV1.events),
];
const sessionRow = {
  tenant_id: tenant,
  session_id: 'session-member',
  person_id: 'np-alex-rivera',
  principal: 'portal',
  staff_account_id: null,
  device_id: 'device-member',
  assurance: 'aal1',
  status: 'active',
  created_at: '2026-12-05T09:00:00Z',
  last_activity_at: at,
  step_up_at: null,
  synthetic: true,
  device_status: 'active',
  device_person_id: 'np-alex-rivera',
};

/** The portal over a modeled database that holds one member session and no intake. */
function portal(scaffolded = false, booked: readonly Record<string, unknown>[] = []) {
  const statements: string[] = [];
  const appointmentQueries: unknown[][] = [];
  const handle = createMemberPortalHttp({
    origin,
    now: () => at,
    authenticateMember: async (value) =>
      value === binding ? { tenantId: tenant, sessionId: sessionRow.session_id } : null,
    transaction: (_tenant, operation) =>
      operation({
        query: async (sql: string, params: unknown[] = []) => {
          statements.push(sql.trim().split(/\s+/).slice(0, 3).join(' '));
          if (sql.includes('FROM sched.appointment')) {
            // The modeled table holds only booked rows; the SQL must ask for exactly those.
            if (!sql.includes("state='booked'")) throw Error('unfiltered appointment read');
            appointmentQueries.push(params);
            return { rows: [...booked] };
          }
          if (sql.includes('FROM identity.auth_session')) return { rows: [sessionRow] };
          if (sql.startsWith('UPDATE identity.auth_session')) return { rows: [], rowCount: 1 };
          if (sql.includes('FROM portal_intake.intake_submission')) return { rows: [] };
          if (sql.includes('FROM audit_evidence.audit_event')) return { rows: [] };
          if (sql.includes('INSERT INTO audit_evidence.audit_event'))
            return { rows: [], rowCount: 1 };
          throw Error('unexpected SQL: ' + sql);
        },
      }),
    loadPresentation: async () => null,
    enrolledCookie: () => binding,
    frontDeskOwner: async () => 'np-morgan-lee',
    loadGrants: async () =>
      scaffolded
        ? grants.map((grant) =>
            grant.capabilityId === 'portal.intake'
              ? { ...grant, state: 'scaffolded' as const }
              : grant,
          )
        : grants,
  });
  const send = (path: string, body?: string, headers: Record<string, string> = {}) =>
    handle(
      new Request(origin + path, {
        ...(body === undefined ? {} : { method: 'POST', body }),
        headers: {
          cookie: 'ph_member=' + binding,
          ...(body === undefined
            ? {}
            : { origin, 'content-type': 'application/x-www-form-urlencoded' }),
          ...headers,
        },
      }),
    );
  return { send, statements, appointmentQueries };
}

const form = 'requestId=r-1&contactEmail=alex%40synthetic.test&urgency=routine&healthGoal=sleep';

it('accepts only the listed form fields, so a form cannot name a patient', () => {
  expect(parseMemberIntakeForm(form + '&consent=yes')).toEqual({
    requestId: 'r-1',
    contactEmail: 'alex@synthetic.test',
    urgency: 'routine',
    healthGoal: 'sleep',
    consent: true,
  });
  expect(parseMemberIntakeForm(form + '&patient=np-casey-rivera')).toBeNull();
});

it('signs the enrolled member in with a same-origin POST only', async () => {
  const { send } = portal();
  const signedIn = await send('/member/session', '', { cookie: '' });
  expect(signedIn.status).toBe(303);
  expect(signedIn.headers.get('location')).toBe('/member/intake');
  expect(signedIn.headers.get('set-cookie')).toBe(
    `ph_member=${binding}; HttpOnly; SameSite=Strict; Path=/member`,
  );
  expect((await send('/member/session', '', { origin: 'http://127.0.0.1:9' })).status).toBe(403);
  const anonymous = await send('/member/intake', undefined, { cookie: '' });
  expect([anonymous.status, anonymous.headers.get('location')]).toEqual([303, '/member']);
});

// what_bug_this_catches: the list read for a person the form or URL names, or for past visits.
it("lists the signed-in member's own upcoming appointments, and says so when there are none", async () => {
  const none = await portal().send('/member/intake');
  expect(await none.text()).toContain('<p>You have no upcoming appointments.</p>');

  const { send, appointmentQueries } = portal(false, [
    {
      appointment_id: 'appt-1',
      provider_id: 'provider-synthetic-1',
      starts_at: new Date('2031-03-04T09:00:00Z'),
    },
  ]);
  const response = await send('/member/intake');
  expect(response.status).toBe(200);
  expect(await response.text()).toContain(
    '<ul><li>2031-03-04 at 09:00 with provider-synthetic-1</li></ul>',
  );
  // Asked for the session's person from the session's clock; nothing comes from the request.
  expect(appointmentQueries).toEqual([[tenant, 'np-alex-rivera', at]]);
});

it('saves nothing when the member does not consent', async () => {
  const { send, statements } = portal();
  const response = await send('/member/intake', form);
  expect(response.status).toBe(200);
  expect(await response.text()).toContain('Nothing was saved, because consent was not given.');
  expect(statements.filter((sql) => sql.startsWith('INSERT'))).toEqual([]);
});

it('refuses a submit when portal.intake is switched off, and records only that refusal', async () => {
  const { send, statements } = portal(true);
  const response = await send('/member/intake', form + '&consent=yes');
  expect(response.status).toBe(403);
  expect(statements.filter((sql) => sql.startsWith('INSERT'))).toEqual([
    'INSERT INTO audit_evidence.audit_event',
  ]);
});
