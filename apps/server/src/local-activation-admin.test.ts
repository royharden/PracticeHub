import { beforeEach, expect, it, vi } from 'vitest';
import type * as NodeHttp from 'node:http';

const { createServerMock } = vi.hoisted(() => ({ createServerMock: vi.fn() }));
vi.mock('node:http', async (importOriginal) => ({
  ...(await importOriginal<typeof NodeHttp>()),
  createServer: createServerMock,
}));

import {
  adminConsolePath,
  adminCsrfPlaceholder,
  adminSnapshotPath,
  adminTransitionPath,
  createSyntheticActivationHttp,
} from './activation-console-synthetic-http.js';
import { startLocalStaffApplication } from './local.js';
import type { StaffJourneyService } from './staff-journey.js';

// The real local ingress, the real staff handler and the real admin handler. Only the socket
// (node:http createServer) and the two services behind the handlers are stand-ins.
const port = 20998;
const origin = `http://127.0.0.1:${port}`;
const adminCookie = 'a'.repeat(64);
const adminCsrf = 'b'.repeat(64);
const pageTemplate =
  '<!doctype html><html lang="en"><head>' + adminCsrfPlaceholder + '</head></html>';
const dto = JSON.stringify({
  tenantId: 'northwind-synthetic',
  moduleId: 'documents.intake',
  targetState: 'simulated',
  approvalIds: ['approval'],
  evidenceIds: ['receipt'],
});

type Listener = (incoming: unknown, outgoing: unknown) => void;
interface Reply {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: string;
}

function fixture(enrolled = true) {
  let listener: Listener | undefined;
  createServerMock.mockImplementation((callback: Listener) => {
    listener = callback;
    const server = { listen: () => server };
    return server;
  });
  const service = {
    status: vi.fn(async () => ({ mode: 'synthetic-simulated' })),
    queue: vi.fn(async () => []),
    audit: vi.fn(async () => []),
  };
  const host = {
    loadSnapshot: vi.fn(async (_session: string, tenantId: string) => ({ tenantId, modules: [] })),
    requestTransition: vi.fn(async () => ({ status: 'accepted' as const, reasons: [] })),
  };
  startLocalStaffApplication({
    port,
    sessionId: 'nsn-ordinary-staff',
    webRoot: 'unused',
    service: service as unknown as StaffJourneyService,
    ...(enrolled
      ? {
          activationAdmin: createSyntheticActivationHttp({
            origin,
            sessionId: 'nsn-dedicated-admin',
            adminCookie,
            adminCsrf,
            port: host,
            consolePage: async () => pageTemplate,
          }),
        }
      : {}),
  });
  function send(
    target: string,
    init: { method?: string; headers?: Record<string, string>; body?: Buffer | string } = {},
  ): Promise<Reply> {
    return new Promise((resolve) => {
      let status = 0;
      let headers: Record<string, string> = {};
      const outgoing = {
        headersSent: false,
        writeHead(code: number, values: Record<string, string> = {}) {
          status = code;
          headers = values;
          outgoing.headersSent = true;
        },
        end(data?: Buffer | string) {
          resolve({ status, headers, body: data === undefined ? '' : data.toString() });
        },
      };
      listener?.(
        {
          url: target,
          method: init.method ?? 'GET',
          headers: { host: `127.0.0.1:${port}`, ...init.headers },
          socket: { remoteAddress: '127.0.0.1' },
          async *[Symbol.asyncIterator]() {
            if (init.body !== undefined) yield Buffer.from(init.body);
          },
        },
        outgoing,
      );
    });
  }
  async function staffSession() {
    const reply = await send('/api/session', { method: 'POST', headers: { origin } });
    expect(reply.status).toBe(200);
    const cookie = /ph_staff=([0-9a-f]{64})/.exec(reply.headers['set-cookie'] ?? '')?.[1];
    const { csrf } = JSON.parse(reply.body) as { csrf: string };
    if (cookie === undefined) throw new Error('The staff handler set no session cookie.');
    return { cookie, csrf };
  }
  const hostCalls = () =>
    host.loadSnapshot.mock.calls.length + host.requestTransition.mock.calls.length;
  return { send, service, host, staffSession, hostCalls };
}

const adminHeaders = {
  origin,
  cookie: `ph_activation_admin=${adminCookie}`,
  'x-activation-admin-csrf': adminCsrf,
  'content-type': 'application/json',
};

beforeEach(() => {
  createServerMock.mockReset();
});

it('an ordinary staff session cannot read or change the activation console', async () => {
  const { send, service, staffSession, hostCalls } = fixture();
  const staff = await staffSession();
  const staffHeaders = { origin, cookie: `ph_staff=${staff.cookie}`, 'x-staff-csrf': staff.csrf };
  // Its own routes work, so the credential is live when the admin routes refuse it.
  expect((await send('/api/queue', { headers: staffHeaders })).status).toBe(200);
  const activityBefore = service.status.mock.calls.length;

  for (const [target, init] of [
    [adminSnapshotPath, { headers: staffHeaders }],
    [
      adminTransitionPath,
      {
        method: 'POST',
        headers: { ...staffHeaders, 'content-type': 'application/json' },
        body: dto,
      },
    ],
    // The staff secrets replayed under the admin names are still not the admin enrollment.
    [
      adminTransitionPath,
      {
        method: 'POST',
        headers: {
          origin,
          cookie: `ph_activation_admin=${staff.cookie}`,
          'x-activation-admin-csrf': staff.csrf,
          'content-type': 'application/json',
        },
        body: dto,
      },
    ],
  ] as const) {
    const reply = await send(target, init);
    expect(reply.status).toBe(401);
    expect(JSON.parse(reply.body)).toEqual({ error: 'admin-session-required' });
  }
  expect(hostCalls()).toBe(0);
  // No staff-session revalidation either: the refusals never entered the staff handler.
  expect(service.status.mock.calls.length).toBe(activityBefore);
});

it('the administrator enrollment does not open ordinary staff routes', async () => {
  const { send, service, hostCalls } = fixture();
  const reply = await send('/api/queue', { headers: adminHeaders });
  expect(reply.status).toBe(401);
  expect(service.queue).not.toHaveBeenCalled();
  expect(service.status).not.toHaveBeenCalled();
  expect(hostCalls()).toBe(0);
});

it('only the exact admin paths reach the admin handler', async () => {
  const { send, service, host, hostCalls } = fixture();
  for (const target of [
    '/api/activation-admin',
    '/api/activation-admin/',
    '/api/activation-admin/session',
    '/api/activation-admin/./snapshot',
    '/api/ignored/../activation-admin/snapshot',
    `${adminSnapshotPath}?copy=1`,
    `${adminTransitionPath}/`,
    `${adminConsolePath}/`,
    `${adminConsolePath}?copy=1`,
    `${adminConsolePath}.html`,
  ]) {
    expect((await send(target, { headers: adminHeaders })).status).toBe(404);
  }
  expect(hostCalls()).toBe(0);
  expect(service.status).not.toHaveBeenCalled();

  const snapshot = await send(adminSnapshotPath, { headers: adminHeaders });
  expect(snapshot.status).toBe(200);
  expect(JSON.parse(snapshot.body)).toMatchObject({ tenantId: 'northwind-synthetic' });
  const accepted = await send(adminTransitionPath, {
    method: 'POST',
    headers: adminHeaders,
    body: dto,
  });
  expect(accepted.status).toBe(200);
  expect(host.loadSnapshot).toHaveBeenCalledWith('nsn-dedicated-admin', 'northwind-synthetic');
  expect(host.requestTransition).toHaveBeenCalledWith('nsn-dedicated-admin', JSON.parse(dto));
  expect(service.status).not.toHaveBeenCalled();
});

it('keeps the request bytes, so malformed UTF-8 is refused before the admin host', async () => {
  const { send, hostCalls } = fixture();
  const malformed = Buffer.from(dto);
  malformed[malformed.indexOf('approval')] = 0xff;
  const reply = await send(adminTransitionPath, {
    method: 'POST',
    headers: adminHeaders,
    body: malformed,
  });
  expect(reply.status).toBe(400);
  expect(hostCalls()).toBe(0);
});

it('refuses every admin path when no administrator was enrolled', async () => {
  const { send, service, staffSession } = fixture(false);
  const staff = await staffSession();
  const activityBefore = service.status.mock.calls.length;
  for (const headers of [
    adminHeaders,
    { origin, cookie: `ph_staff=${staff.cookie}`, 'x-staff-csrf': staff.csrf },
  ]) {
    expect((await send(adminSnapshotPath, { headers })).status).toBe(404);
    expect((await send(adminConsolePath, { headers })).status).toBe(404);
    expect((await send(adminTransitionPath, { method: 'POST', headers, body: dto })).status).toBe(
      404,
    );
  }
  expect(service.status.mock.calls.length).toBe(activityBefore);
});

// what_bug_this_catches: the matrix page, which carries the CSRF value, served to ordinary staff.
it('serves the matrix page with the CSRF value to the administrator cookie only', async () => {
  const { send, service, staffSession, hostCalls } = fixture();
  const staff = await staffSession();
  const activityBefore = service.status.mock.calls.length;
  for (const headers of [
    {},
    { cookie: `ph_staff=${staff.cookie}` },
    { cookie: `ph_activation_admin=${staff.cookie}` },
    { cookie: `ph_activation_admin=${adminCsrf}` },
  ]) {
    const refused = await send(adminConsolePath, { headers });
    expect(refused.status).toBe(401);
    expect(refused.body).not.toContain(adminCsrf);
  }
  expect(
    (await send(adminConsolePath, { method: 'POST', headers: adminHeaders, body: dto })).status,
  ).toBe(405);

  const page = await send(adminConsolePath, {
    headers: { cookie: `ph_activation_admin=${adminCookie}` },
  });
  expect(page.status).toBe(200);
  expect(page.body).toContain(`<meta name="ph-activation-admin-csrf" content="${adminCsrf}" />`);
  expect(page.body).not.toContain(adminCookie);
  expect(page.headers['content-type']).toBe('text/html; charset=utf-8');
  expect(page.headers['cache-control']).toBe('no-store');
  expect(page.headers['content-security-policy']).toContain("script-src 'self';");
  expect(page.headers['content-security-policy']).toContain("frame-ancestors 'none'");
  // The page itself reads nothing: no console call and no staff-session activity.
  expect(hostCalls()).toBe(0);
  expect(service.status.mock.calls.length).toBe(activityBefore);
});
