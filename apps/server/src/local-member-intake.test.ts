import { beforeEach, expect, it, vi } from 'vitest';
import type * as NodeHttp from 'node:http';

const { createServerMock } = vi.hoisted(() => ({ createServerMock: vi.fn() }));
vi.mock('node:http', async (importOriginal) => ({
  ...(await importOriginal<typeof NodeHttp>()),
  createServer: createServerMock,
}));

import { startLocalStaffApplication } from './local.js';
import { harness } from './portal-intake-synthetic-http.fixture.js';
import type { StaffJourneyService } from './staff-journey.js';

// The real local ingress, the real staff handler and the real member handler on its modeled
// SQL. Only the socket (node:http createServer) and the staff service are stand-ins.
type Listener = (incoming: unknown, outgoing: unknown) => void;
const memberCookie = 'ph_member=synthetic-member-binding';

function fixture(registered = true) {
  const member = harness();
  const port = Number(new URL(member.origin).port);
  let listener: Listener | undefined;
  createServerMock.mockImplementation((callback: Listener) => {
    listener = callback;
    const server = { listen: () => server };
    return server;
  });
  const service = { status: vi.fn(async () => ({ mode: 'synthetic-simulated' })) };
  startLocalStaffApplication({
    port,
    sessionId: 'nsn-ordinary-staff',
    webRoot: 'unused',
    service: service as unknown as StaffJourneyService,
    ...(registered ? { memberIntake: member.handle } : {}),
  });
  function send(target: string, headers: Record<string, string> = {}, method = 'GET') {
    return new Promise<{ status: number; headers: Record<string, string>; body: string }>(
      (resolve) => {
        let status = 0;
        let sent: Record<string, string> = {};
        const outgoing = {
          headersSent: false,
          writeHead(code: number, values: Record<string, string> = {}) {
            status = code;
            sent = values;
            outgoing.headersSent = true;
          },
          end(data?: Buffer | string) {
            resolve({ status, headers: sent, body: data === undefined ? '' : data.toString() });
          },
        };
        listener?.(
          {
            url: target,
            method,
            headers: { host: `127.0.0.1:${port}`, ...headers },
            socket: { remoteAddress: '127.0.0.1' },
            async *[Symbol.asyncIterator]() {},
          },
          outgoing,
        );
      },
    );
  }
  const page = (subject: string = member.patient) =>
    `/member/intake?intake=intake-command-001&patient=${subject}`;
  return { ...member, send, service, page };
}

beforeEach(() => {
  createServerMock.mockReset();
});

it('serves the patient view to a valid member session, ahead of the staff fallback', async () => {
  const { send, row, patient, page, service, activityUpdates } = fixture();
  row.person_id = patient;
  row.device_person_id = patient;
  const reply = await send(page(), { cookie: memberCookie });
  expect(reply.status).toBe(200);
  expect(reply.headers['cache-control']).toBe('private, no-store');
  expect(reply.body).toContain('lang="ar" dir="rtl"');
  expect(reply.body).toContain('<h1>Accessible intake</h1>');
  // A patient sees fields beyond the two a scheduling-only proxy is allowed.
  expect((reply.body.match(/<li>/g) ?? []).length).toBeGreaterThan(2);
  expect(activityUpdates).toHaveLength(1);
  // The staff handler was never entered: it would have revalidated the staff session.
  expect(service.status).not.toHaveBeenCalled();
});

it('gives a proxy only the fields its authority covers', async () => {
  const { send, page } = fixture();
  const reply = await send(page(), { cookie: memberCookie });
  expect(reply.status).toBe(200);
  expect(reply.body.match(/<li>.*?<\/li>/g)).toEqual([
    '<li>location</li>',
    '<li>service interest</li>',
  ]);
});

it('answers 401 to a staff or unknown session, with no activity update and no audit row', async () => {
  const { send, row, page, origin, audits, activityUpdates } = fixture();
  // A live ordinary staff session, as the browser would hold it.
  const session = await send('/api/session', { origin }, 'POST');
  expect(session.status).toBe(200);
  const staffCookie = /ph_staff=[0-9a-f]{64}/.exec(session.headers['set-cookie'] ?? '')?.[0];
  expect(staffCookie).toBeDefined();
  for (const cookie of [String(staffCookie), 'ph_member=unknown', '']) {
    const reply = await send(page(), cookie === '' ? {} : { cookie });
    expect(reply.status).toBe(401);
    expect(reply.body).toBe('');
  }
  // The member cookie resolves, but to a session whose principal is staff.
  Object.assign(row, {
    principal: 'staff',
    assurance: 'aal2',
    staff_account_id: 'staff-synthetic',
    staff_status: 'active',
    staff_person_id: row.person_id,
  });
  expect((await send(page(), { cookie: memberCookie })).status).toBe(401);
  expect(activityUpdates).toHaveLength(0);
  expect(audits).toHaveLength(0);
});

it('refuses the member namespace when no member handler is registered', async () => {
  const { send, page, service, activityUpdates } = fixture(false);
  for (const target of [page(), '/member', '/member/intake']) {
    const reply = await send(target, { cookie: memberCookie });
    expect(reply.status).toBe(404);
    expect(reply.body).toBe('Not found');
  }
  expect(service.status).not.toHaveBeenCalled();
  expect(activityUpdates).toHaveLength(0);
});
