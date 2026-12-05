import { expect, it, vi } from 'vitest';
import type {
  ActivationConsoleTransitionRequestV1,
  ActivationConsoleTransitionResultV1,
} from '../../../modules/platform-core/src/activation-console-read-model.js';
import {
  createSyntheticActivationHttp,
  adminAuditTrailPath,
  adminSnapshotPath,
  adminTransitionPath,
} from './activation-console-synthetic-http.js';

const origin = 'http://127.0.0.1:20999';
const sessionId = 'dedicated-synthetic-admin';
const adminCookie = 'a'.repeat(64),
  adminCsrf = 'b'.repeat(64);
const headers = {
  'content-type': 'application/json',
  origin,
  cookie: 'ph_activation_admin=' + adminCookie,
  'x-activation-admin-csrf': adminCsrf,
};
const dto = {
  tenantId: 'northwind-synthetic',
  moduleId: 'documents.intake',
  targetState: 'simulated',
  approvalIds: ['approval'],
  evidenceIds: ['receipt'],
};
function fixture() {
  let currentState = 'scaffolded';
  const port = {
    requestTransition: vi.fn<
      (
        session: string,
        request: ActivationConsoleTransitionRequestV1,
      ) => Promise<ActivationConsoleTransitionResultV1>
    >(async () => {
      currentState = 'simulated';
      return { status: 'accepted', reasons: [] };
    }),
    loadSnapshot: vi.fn(async (_session: string, tenantId: string) => ({
      tenantId,
      modules: [{ moduleId: dto.moduleId, currentState, allowedTransitions: [] }],
    })),
  };
  return {
    port,
    handle: createSyntheticActivationHttp({ origin, sessionId, adminCookie, adminCsrf, port }),
  };
}
function mutation(
  changed: Record<string, string> = {},
  body = JSON.stringify(dto),
  path = adminTransitionPath,
) {
  const values = new Headers({ ...headers, ...changed });
  for (const [key, v] of Object.entries(changed)) if (v === '') values.delete(key);
  return new Request(origin + path, { method: 'POST', headers: values, body });
}
it('uses the enrolled session for the transition and a distinct fresh snapshot read', async () => {
  const { handle, port } = fixture();
  const read = async () => {
    const r = await handle(
      new Request(origin + adminSnapshotPath, { headers: { cookie: headers.cookie } }),
    );
    expect(r.status).toBe(200);
    return r.json();
  };
  expect(await read()).toMatchObject({ modules: [{ currentState: 'scaffolded' }] });
  const result = await handle(mutation());
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({ status: 'accepted', reasons: [] });
  expect(port.requestTransition).toHaveBeenCalledWith(sessionId, dto);
  expect(await read()).toMatchObject({
    tenantId: dto.tenantId,
    modules: [{ currentState: 'simulated' }],
  });
  expect(port.loadSnapshot.mock.calls).toEqual([
    [sessionId, dto.tenantId],
    [sessionId, dto.tenantId],
  ]);
});
it.each([
  ['staff cookie', { cookie: 'ph_staff=' + adminCookie }, 401],
  ['absent cookie', { cookie: '' }, 401],
  ['duplicate cookie', { cookie: headers.cookie + '; ' + headers.cookie }, 401],
  ['mismatched cookie', { cookie: 'ph_activation_admin=' + 'c'.repeat(64) }, 401],
  ['wrong origin', { origin: 'http://127.0.0.1:21000' }, 403],
  ['missing origin', { origin: '' }, 403],
  ['wrong Host', { host: 'other.invalid' }, 403],
  ['cross-site fetch', { 'sec-fetch-site': 'cross-site' }, 403],
  ['missing admin CSRF', { 'x-activation-admin-csrf': '' }, 403],
  ['staff CSRF', { 'x-activation-admin-csrf': '', 'x-staff-csrf': adminCsrf }, 403],
  ['wrong CSRF', { 'x-activation-admin-csrf': adminCookie }, 403],
  ['wrong media type', { 'content-type': 'text/plain' }, 415],
] as [string, Record<string, string>, number][])(
  'refuses %s before a host call',
  async (_case, changes, status) => {
    const { port, handle } = fixture();
    expect((await handle(mutation(changes))).status).toBe(status);
    expect(port.requestTransition).not.toHaveBeenCalled();
    expect(port.loadSnapshot).not.toHaveBeenCalled();
  },
);
it('rejects wrong paths, methods, origin, altered scope and overlong input before dispatch', async () => {
  const { handle, port } = fixture();
  for (const [req, status] of [
    [new Request(origin + adminTransitionPath, { headers }), 405],
    [mutation({}, JSON.stringify(dto), adminSnapshotPath), 405],
    [
      new Request(origin + adminSnapshotPath, { headers: { cookie: 'ph_staff=' + adminCookie } }),
      401,
    ],
    [new Request('http://127.0.0.1:21000' + adminSnapshotPath, { headers }), 403],
    [mutation({}, '{}', '/api/activation-admin/session'), 404],
    [mutation({}, '{}', adminTransitionPath + '?session=x'), 404],
    [mutation({}, JSON.stringify({ ...dto, sessionId })), 400],
    [mutation({}, JSON.stringify({ ...dto, tenantId: 'elsewhere' })), 400],
    [mutation({}, JSON.stringify({ ...dto, evidenceIds: [3] })), 400],
    [mutation({}, 'x'.repeat(32769)), 400],
  ] as const)
    expect((await handle(req)).status).toBe(status);
  expect(port.requestTransition).not.toHaveBeenCalled();
  expect(port.loadSnapshot).not.toHaveBeenCalled();
});
it('preserves a governed refusal and reports a lost commit reply as unconfirmed', async () => {
  const { handle, port } = fixture();
  port.requestTransition.mockResolvedValueOnce({ status: 'refused', reasons: ['revoked-proof'] });
  const refused = await handle(mutation());
  expect(refused.status).toBe(403);
  expect(await refused.json()).toEqual({ status: 'refused', reasons: ['revoked-proof'] });
  port.requestTransition.mockRejectedValueOnce(new Error('lost commit reply'));
  const uncertain = await handle(mutation());
  expect(uncertain.status).toBe(503);
  expect(await uncertain.json()).toEqual({ error: 'transition-unconfirmed' });
  expect(port.loadSnapshot).not.toHaveBeenCalled();
});

it('serves the audit trail to the administrator cookie only, and accepts the switch-off target', async () => {
  const { port } = fixture();
  const entries = [
    {
      auditId: 'deny-1',
      when: '2026-12-05T10:00:00Z',
      who: 'np-morgan-lee',
      what: 'capability-check',
      about: 'documents.intake',
      patient: null,
      outcome: 'deny',
    },
  ];
  const auditTrail = vi.fn(async () => entries);
  const handle = createSyntheticActivationHttp({
    origin,
    sessionId,
    adminCookie,
    adminCsrf,
    port,
    auditTrail,
  });
  const get = (cookie: string) =>
    handle(new Request(origin + adminAuditTrailPath, { headers: { cookie } }));
  // An ordinary staff browser holds only its own cookie.
  expect((await get('ph_staff=' + 'c'.repeat(64))).status).toBe(401);
  expect(auditTrail).not.toHaveBeenCalled();
  const answer = await get(headers.cookie);
  expect(answer.status).toBe(200);
  expect(await answer.json()).toEqual({ entries });
  expect(auditTrail).toHaveBeenCalledWith(sessionId);

  const off = { ...dto, targetState: 'scaffolded' };
  expect((await handle(mutation({}, JSON.stringify(off)))).status).toBe(200);
  expect(port.requestTransition).toHaveBeenCalledWith(sessionId, off);
});
