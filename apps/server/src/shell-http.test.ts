import { describe, expect, it } from 'vitest';

import { createShell, type ShellConnection, type ShellState } from './shell-http.js';
import { parseStaffMainConfig, shellConnections } from './staff-main.js';

const origin = 'http://127.0.0.1:20031';
const now = '2026-12-05T10:00:00Z';
const restricted = {
  current_role: 'practicehub_app',
  login_role: 'practicehub_app',
  row_security: 'on',
  ...Object.fromEntries(
    ['super', 'bypass', 'create_role', 'create_db', 'replication'].flatMap((name) => [
      [`current_${name}`, false],
      [`login_${name}`, false],
    ]),
  ),
};

/** Answers the session, name and activity statements for the sessions it was given. */
function pool(live: readonly string[]) {
  return {
    async connect() {
      return {
        release() {},
        async query(text: string, params: readonly unknown[] = []) {
          if (text.includes('session_user')) return { rows: [restricted] };
          const tenant = String(params[0]);
          if (text.includes('FROM identity.auth_session') && live.includes(String(params[1]))) {
            const person = tenant === 'riverbend-synthetic' ? 'rb-sam-ortiz' : 'np-morgan-lee';
            return {
              rows: [
                {
                  tenant_id: tenant,
                  session_id: params[1],
                  person_id: person,
                  principal: 'staff',
                  staff_account_id: 'account',
                  device_id: 'device',
                  assurance: 'aal2',
                  status: 'active',
                  created_at: now,
                  last_activity_at: now,
                  step_up_at: null,
                  synthetic: true,
                  device_status: 'active',
                  device_person_id: person,
                  staff_status: 'active',
                  staff_person_id: person,
                },
              ],
            };
          }
          if (text.startsWith('UPDATE identity.auth_session')) return { rows: [], rowCount: 1 };
          if (text.includes('display_name'))
            return { rows: [{ display_name: `Practice ${tenant}`, person: `Person ${tenant}` }] };
          return { rows: [] };
        },
      };
    },
  };
}

const connections: ShellConnection[] = [
  {
    key: 'front-desk',
    label: 'Front desk',
    role: 'front-desk',
    tenantId: 'northwind-synthetic',
    sessionId: 'nsn-front',
    pages: [{ label: 'Intake and documents', href: '/front-desk' }],
  },
  {
    key: 'second-practice',
    label: 'Second practice front desk',
    role: 'front-desk',
    tenantId: 'riverbend-synthetic',
    sessionId: 'rsn-front',
    pages: [],
  },
];

function shell(live: readonly string[]) {
  return createShell({ origin, pool: pool(live), now: () => now, connections, mounts: [] });
}

function connectRequest(key: string, headers: Record<string, string> = { origin }) {
  return new Request(origin + '/api/shell/connect', {
    method: 'POST',
    headers,
    body: JSON.stringify({ connection: key }),
  });
}

describe('shell connections', () => {
  it('connects as the chosen person and the cookie then selects that practice only', async () => {
    const app = shell(['nsn-front', 'rsn-front']);
    const response = await app.handle(connectRequest('second-practice'));
    const state = (await response.json()) as ShellState;
    expect(state.connected).toMatchObject({
      key: 'second-practice',
      practice: 'Practice riverbend-synthetic',
      person: 'Person riverbend-synthetic',
    });
    const cookie = response.headers.getSetCookie()[0]?.split(';')[0] ?? '';
    expect(cookie).not.toContain('rsn-front');
    const next = new Request(origin + '/api/shell', { headers: { cookie } });
    expect(app.selected(next)?.sessionId).toBe('rsn-front');
    expect((await app.connect(next))?.connection.session.tenantId).toBe('riverbend-synthetic');
    expect(app.selected(new Request(origin + '/api/shell'))).toBeUndefined();
    expect(
      app.selected(new Request(origin + '/api/shell', { headers: { cookie: 'ph_shell=old' } })),
    ).toBeNull();
  });

  it('refuses an ended session, an unknown connection and a request from another origin', async () => {
    const app = shell(['nsn-front']);
    expect((await app.handle(connectRequest('second-practice'))).status).toBe(401);
    expect((await app.handle(connectRequest('nobody'))).status).toBe(400);
    // A session row that belongs to someone other than the enrolled person is not that person.
    const other = createShell({
      origin,
      pool: pool(['nsn-front']),
      now: () => now,
      connections: connections
        .slice(0, 1)
        .map((entry) => ({ ...entry, role: 'administrator', personId: 'np-riley-chen' })),
      mounts: [],
    });
    expect((await other.handle(connectRequest('front-desk'))).status).toBe(401);
    expect((await app.handle(connectRequest('front-desk', {}))).status).toBe(403);
    const state = (await (
      await app.handle(new Request(origin + '/api/shell'))
    ).json()) as ShellState;
    expect(state.connected).toBeNull();
    expect(state.connections.map((door) => door.key)).toEqual(['front-desk', 'second-practice']);
  });
});

describe('launch connections', () => {
  const base = {
    port: 20031,
    sessionId: 'nsn-front',
    tenantId: 'northwind-synthetic',
    subjectPersonId: 'np-alex-rivera',
    subjectEndpointId: 'nce-alex-portal-email',
    webRoot: 'dist',
    database: {
      host: '127.0.0.1',
      port: 20030,
      database: 'practicehub',
      user: 'practicehub_app',
      password: 'synthetic',
    },
    objectStore: { synthetic: true },
  };
  const parse = (connections: unknown) =>
    parseStaffMainConfig(JSON.stringify({ ...base, connections }));

  it('accepts a clinician in this practice and a front desk in another, and nothing else', () => {
    const config = parse([
      { key: 'clinician', tenantId: 'northwind-synthetic', sessionId: 'nsn-clinician' },
      { key: 'second-practice', tenantId: 'riverbend-synthetic', sessionId: 'rsn-front' },
    ]);
    expect(
      shellConnections(config).map((entry) => [entry.key, entry.role, entry.tenantId]),
    ).toEqual([
      ['front-desk', 'front-desk', 'northwind-synthetic'],
      ['clinician', 'clinician', 'northwind-synthetic'],
      ['second-practice', 'front-desk', 'riverbend-synthetic'],
    ]);
    expect(() =>
      parse([{ key: 'clinician', tenantId: 'riverbend-synthetic', sessionId: 'rsn-c' }]),
    ).toThrow();
    expect(() =>
      parse([{ key: 'second-practice', tenantId: 'northwind-synthetic', sessionId: 'nsn-x' }]),
    ).toThrow();
    expect(() =>
      parse([{ key: 'clinician', tenantId: 'northwind-synthetic', sessionId: 'nsn-front' }]),
    ).toThrow();
  });
});
