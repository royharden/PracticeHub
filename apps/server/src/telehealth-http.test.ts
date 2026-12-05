import { describe, expect, it, vi } from 'vitest';

import { createStaffHttp } from './http.js';
import { isTelehealthEnrollment } from './telehealth-enrollment.js';
import {
  createTelehealthRoutes,
  type TelehealthRouteService,
  type TelehealthVisitView,
} from './telehealth-http.js';
import type { StaffJourneyService } from './staff-journey.js';

// The real staff HTTP boundary with telehealth routes on an injected visit service. No listener,
// no database and no telehealth module: the service is a stand-in that records its calls.
const origin = 'http://127.0.0.1:20166';
const visitPath = '/api/telehealth/visits/visit-seed-telehealth-0001';
const view: TelehealthVisitView = {
  visitId: 'visit-seed-telehealth-0001',
  state: 'ready',
  version: 2,
};
const body = { expectedVersion: 1, idempotencyKey: 'idem-key-0001' };

function named(name: string, code?: string) {
  return Object.assign(new Error(name), { name, ...(code === undefined ? {} : { code }) });
}

function fixture(enrolled = true) {
  const status = vi.fn(async () => ({
    mode: 'synthetic-simulated' as const,
    tenantId: 'northwind-synthetic',
    actorRef: 'synthetic-staff',
    identity: 'verified' as const,
    persistence: { database: 'postgres' as const, blobs: 'volatile' as const },
  }));
  const service = {
    status,
    submit: vi.fn(),
    document: vi.fn(),
    consent: vi.fn(),
    file: vi.fn(),
    sign: vi.fn(),
    queue: vi.fn(async () => []),
    audit: vi.fn(async () => []),
  } as unknown as StaffJourneyService;
  const visits = {
    view: vi.fn<TelehealthRouteService['view']>(async () => view),
    act: vi.fn<TelehealthRouteService['act']>(async () => ({ ...view, version: 3 })),
  };
  const handle = createStaffHttp({
    origin,
    sessionId: 'server-only-session',
    service,
    asset: async () => new Response('staff app'),
    ...(enrolled ? { telehealth: createTelehealthRoutes(visits) } : {}),
  });
  const request = (path: string, init: RequestInit = {}) =>
    handle(new Request(origin + path, init));
  async function login() {
    const result = await request('/api/session', { method: 'POST', headers: { origin } });
    const value = (await result.json()) as { csrf: string };
    return {
      cookie: (result.headers.get('set-cookie') ?? '').split(';')[0] ?? '',
      'x-staff-csrf': value.csrf,
      origin,
      'content-type': 'application/json',
    };
  }
  const post = (path: string, headers: Record<string, string>, value: unknown = body) =>
    request(path, { method: 'POST', headers, body: JSON.stringify(value) });
  return { request, post, login, visits, status };
}

describe('telehealth routes behind the staff session', () => {
  // what_bug_this_catches: the telehealth namespace answering when no telehealth was enrolled.
  it('answers 404 for every telehealth path when no telehealth is enrolled, before any credential', async () => {
    const { request, post, login, status } = fixture(false);
    const headers = await login();
    const before = status.mock.calls.length;
    expect((await request(visitPath)).status).toBe(404);
    expect((await request(visitPath, { headers })).status).toBe(404);
    expect((await post(visitPath + '/start', headers)).status).toBe(404);
    expect(status.mock.calls.length).toBe(before);
  });

  it('requires the staff cookie, and CSRF and same origin on POST, before the visit service', async () => {
    const { request, post, login, visits } = fixture();
    expect((await request(visitPath)).status).toBe(401);
    const headers = await login();
    expect((await post(visitPath + '/start', { ...headers, 'x-staff-csrf': 'x' })).status).toBe(
      403,
    );
    expect(
      (await post(visitPath + '/start', { ...headers, origin: 'http://evil.test' })).status,
    ).toBe(403);
    expect(visits.view).not.toHaveBeenCalled();
    expect(visits.act).not.toHaveBeenCalled();
  });

  it('reads a visit and runs each action as the server-selected session', async () => {
    const { request, post, login, visits } = fixture();
    const headers = await login();
    const read = await request(visitPath, { headers });
    expect(read.status).toBe(200);
    expect(await read.json()).toEqual(view);
    expect(visits.view).toHaveBeenCalledWith('server-only-session', 'visit-seed-telehealth-0001');

    const located = await post(visitPath + '/confirm-location', headers, {
      ...body,
      stateCode: 'NV',
    });
    expect(located.status).toBe(200);
    expect(visits.act).toHaveBeenLastCalledWith(
      'server-only-session',
      'visit-seed-telehealth-0001',
      'confirm-location',
      { ...body, stateCode: 'NV' },
    );
    for (const action of ['start', 'media-failure', 'rejoin', 'resume-phone', 'fail'] as const) {
      const reply = await post(`${visitPath}/${action}`, headers);
      expect(reply.status).toBe(200);
      expect(((await reply.json()) as TelehealthVisitView).version).toBe(3);
      expect(visits.act).toHaveBeenLastCalledWith(
        'server-only-session',
        'visit-seed-telehealth-0001',
        action,
        body,
      );
    }
  });

  // what_bug_this_catches: a malformed body or path reaching the workflow.
  it('refuses unknown paths, wrong methods and malformed bodies without calling the service', async () => {
    const { request, post, login, visits } = fixture();
    const headers = await login();
    for (const path of [
      '/api/telehealth/visits',
      '/api/telehealth/visits/Visit-Upper',
      `${visitPath}/teleport`,
      `${visitPath}/start/again`,
    ]) {
      expect((await request(path, { headers })).status).toBe(404);
    }
    expect((await request(visitPath + '/start', { headers })).status).toBe(405);
    expect((await post(visitPath, headers)).status).toBe(405);
    for (const bad of [
      {},
      { expectedVersion: 0, idempotencyKey: 'idem-key-0001' },
      { expectedVersion: 1.5, idempotencyKey: 'idem-key-0001' },
      { expectedVersion: 1, idempotencyKey: 'short' },
      { ...body, extra: true },
      { ...body, stateCode: 'NV' },
    ]) {
      expect((await post(visitPath + '/start', headers, bad)).status).toBe(400);
    }
    for (const bad of [body, { ...body, stateCode: 'nv' }, { ...body, stateCode: 'NVX' }]) {
      expect((await post(visitPath + '/confirm-location', headers, bad)).status).toBe(400);
    }
    expect(visits.view).not.toHaveBeenCalled();
    expect(visits.act).not.toHaveBeenCalled();
  });

  it('answers 409 with the visit when the service reports a committed refusal', async () => {
    const { post, login, visits } = fixture();
    const headers = await login();
    visits.act.mockResolvedValueOnce({
      ...view,
      state: 'paused-media-failure',
      refused: { code: 'manual-outreach', workItemRef: 'wi-0001' },
    });
    const reply = await post(visitPath + '/resume-phone', headers);
    expect(reply.status).toBe(409);
    expect(await reply.json()).toMatchObject({
      state: 'paused-media-failure',
      refused: { code: 'manual-outreach', workItemRef: 'wi-0001' },
    });
  });

  it('maps workflow refusals to 404, 409 and 403, and anything else to 503', async () => {
    const { post, login, visits } = fixture();
    const headers = await login();
    for (const [error, status, code] of [
      [named('TelehealthError', 'NOT_FOUND'), 404, 'NOT_FOUND'],
      [named('TelehealthError', 'STALE_VERSION'), 409, 'STALE_VERSION'],
      [named('TelehealthError', 'DECISION_NOT_PERMITTED'), 409, 'DECISION_NOT_PERMITTED'],
      [named('TelehealthError', 'IDEMPOTENCY_CONFLICT'), 409, 'IDEMPOTENCY_CONFLICT'],
      [named('CapabilityDeniedError'), 403, 'capability-denied'],
      [new Error('connection lost'), 503, 'dependency-unavailable'],
    ] as const) {
      visits.act.mockRejectedValueOnce(error);
      const reply = await post(visitPath + '/start', headers);
      expect(reply.status).toBe(status);
      expect(((await reply.json()) as { error: { code: string } }).error.code).toBe(code);
    }
  });
});

describe('telehealth enrollment', () => {
  it('accepts only the synthetic block with a seed reference', () => {
    expect(isTelehealthEnrollment({ synthetic: true, tenantSeed: 'northwind-synthetic' })).toBe(
      true,
    );
    for (const bad of [
      undefined,
      null,
      'synthetic',
      { synthetic: true },
      { synthetic: false, tenantSeed: 'northwind-synthetic' },
      { synthetic: true, tenantSeed: 'Northwind' },
      { synthetic: true, tenantSeed: 'northwind-synthetic', provider: 'live' },
    ]) {
      expect(isTelehealthEnrollment(bad)).toBe(false);
    }
  });
});
